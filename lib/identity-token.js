// Workload Identity helpers: signing keys, JWT tokens, JWKS and credential files.
// Pure functions without engine state, so the CLI and the unit tests can use them.

var crypto = require('crypto');
var os = require('os');

// Tokens are signed with RS256, the one algorithm accepted by GCP, AWS and Azure.
var ALGORITHM = 'RS256';

// Token lifetime in seconds.  The daemon replaces the token file at half-life,
// so a job always reads a token with at least half of its lifetime left.
var TOKEN_TTL = 3600;

// GCP accepts at most 8 uploaded keys.  Retired keys stay published for 24 hours,
// far longer than any token they signed remains valid (TOKEN_TTL), and equal
// to the longest token lifetime (exp - iat) that GCP accepts.
var MAX_KEYS = 8;
var RETIRED_KEY_TTL = 86400;

// Inherited variables that cloud SDKs would use instead of the workload identity,
// because their credential chains check them first.  Removed from the job's
// environment, so a job never silently runs with other, static credentials.
var CONFLICTING_ENV = {
	'gcp': [
		// gcloud prefers an access token file over the credential file override
		'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE',
		// the Terraform Google provider prefers these over Application Default Credentials
		'GOOGLE_OAUTH_ACCESS_TOKEN', 'GOOGLE_CREDENTIALS', 'GOOGLE_CLOUD_KEYFILE_JSON', 'GCLOUD_KEYFILE_JSON',
		// the Terraform gcs backend prefers this one over Application Default Credentials
		'GOOGLE_BACKEND_CREDENTIALS'
	],
	'aws': [
		// static credentials, including legacy names, and profile selection
		'AWS_ACCESS_KEY_ID', 'AWS_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY', 'AWS_SECRET_KEY',
		'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN', 'AWS_CREDENTIAL_EXPIRATION', 'AWS_CREDENTIAL_SCOPE',
		'AWS_PROFILE', 'AWS_DEFAULT_PROFILE'
	],
	'azure': [
		// EnvironmentCredential comes first in DefaultAzureCredential, and would
		// combine these with the client and tenant IDs of the identity
		'AZURE_CLIENT_SECRET', 'AZURE_CLIENT_CERTIFICATE_PATH', 'AZURE_CLIENT_CERTIFICATE_PASSWORD',
		'AZURE_CLIENT_SEND_CERTIFICATE_CHAIN', 'AZURE_USERNAME', 'AZURE_PASSWORD',
		// may restrict DefaultAzureCredential to a credential other than workload identity
		'AZURE_TOKEN_CREDENTIALS',
		// the Terraform azurerm provider prefers a client certificate or secret over
		// OIDC, and an inherited OIDC token would replace or conflict with the job's
		'ARM_CLIENT_CERTIFICATE', 'ARM_CLIENT_CERTIFICATE_PATH', 'ARM_CLIENT_CERTIFICATE_PASSWORD',
		'ARM_CLIENT_SECRET', 'ARM_CLIENT_SECRET_FILE_PATH', 'ARM_OIDC_TOKEN', 'ARM_OIDC_TOKEN_FILE_PATH'
	]
};

// Event identity providers, with their default token audiences.
var PROVIDERS = {
	'': { title: 'Raw Token' },
	'gcp': { title: 'Google Cloud' },
	'aws': { title: 'AWS', audience: 'sts.amazonaws.com' },
	'azure': { title: 'Azure', audience: 'api://AzureADTokenExchange' }
};

// Allowed identity keys per provider, with their validation patterns.
var RE_GCP_PROVIDER = /^\/\/iam\.googleapis\.com\/projects\/[\w\-]+\/locations\/[\w\-]+\/workloadIdentityPools\/[\w\-]+\/providers\/[\w\-]+$/;
var RE_EMAIL = /^[\w\.\+\-]+@[\w\-]+(\.[\w\-]+)+$/;
var RE_AWS_ROLE = /^arn:aws[\w\-]*:iam::\d{12}:role\/[\w\+\=\,\.\@\/\-]{1,512}$/;
var RE_GUID = /^[0-9a-fA-F]{8}\-[0-9a-fA-F]{4}\-[0-9a-fA-F]{4}\-[0-9a-fA-F]{4}\-[0-9a-fA-F]{12}$/;
var RE_TENANT = /^[\w\-\.]{1,253}$/;
var RE_AUDIENCE = /^[\x21-\x7e]{1,512}$/;

var FIELDS = {
	'': { audience: RE_AUDIENCE },
	'gcp': { audience: RE_GCP_PROVIDER, service_account: RE_EMAIL, token_lifetime: 'int' },
	'aws': { audience: RE_AUDIENCE, role_arn: RE_AWS_ROLE },
	'azure': { audience: RE_AUDIENCE, client_id: RE_GUID, tenant_id: RE_TENANT }
};

// Values that stableStringify compares come from requests and storage, so its
// recursion stops at a fixed depth, far below the stack limit.
var MAX_DEPTH = 100;

var REQUIRED = {
	'': ['audience'],
	'gcp': ['audience'],
	'aws': ['role_arn'],
	'azure': ['client_id', 'tenant_id']
};

function base64url(buf) {
	return Buffer.from(buf).toString('base64url');
}

module.exports = {

	ALGORITHM: ALGORITHM,
	TOKEN_TTL: TOKEN_TTL,
	MAX_KEYS: MAX_KEYS,
	PROVIDERS: PROVIDERS,

	normalizeIdentity: function(identity) {
		// Validate an Event identity block.  Returns { identity } with a clean copy,
		// where false means "no identity", or { error } with a description.
		if (!identity || ((typeof(identity) == 'object') && !Object.keys(identity).length)) return { identity: false };
		if ((typeof(identity) != 'object') || Array.isArray(identity)) {
			return { error: "Malformed event parameter: identity (must be object)" };
		}

		var provider = ('provider' in identity) ? identity.provider : '';
		// a value of another type may not even convert to a string for the message
		if (typeof(provider) != 'string') return { error: "Malformed identity parameter: provider (must be string)" };
		if (!Object.prototype.hasOwnProperty.call(FIELDS, provider)) {
			return { error: "Unknown identity provider: " + provider };
		}
		var fields = FIELDS[provider];
		var clean = { provider: provider };

		for (var key in identity) {
			if (!Object.prototype.hasOwnProperty.call(identity, key) || (key == 'provider')) continue;
			var value = identity[key];

			// Empty optional values are omitted, so the UI can submit blank fields.
			if ((value === '') || (value === null) || (value === 0)) continue;

			if (!Object.prototype.hasOwnProperty.call(fields, key)) {
				return { error: "Unsupported identity parameter for provider '" + (provider || 'raw') + "': " + key };
			}
			if (fields[key] == 'int') {
				if (!Number.isSafeInteger(value)) return { error: "Malformed identity parameter: " + key + " (must be integer)" };
			}
			else if ((typeof(value) != 'string') || !value.match(fields[key])) {
				return { error: "Malformed identity parameter: " + key };
			}
			clean[key] = value;
		}

		for (var idx = 0, len = REQUIRED[provider].length; idx < len; idx++) {
			if (!(REQUIRED[provider][idx] in clean)) {
				return { error: "Missing identity parameter for provider '" + (provider || 'raw') + "': " + REQUIRED[provider][idx] };
			}
		}

		if ('token_lifetime' in clean) {
			// Same range as the generateAccessToken API.  Only impersonation uses it.
			if (!clean.service_account) return { error: "Identity parameter token_lifetime requires service_account" };
			if ((clean.token_lifetime < 600) || (clean.token_lifetime > 43200)) {
				return { error: "Identity parameter token_lifetime must be between 600 and 43200 seconds" };
			}
		}

		return { identity: clean };
	},

	isSameIdentity: function(a, b) {
		// Compare two identity blocks after normalization, ignoring key order.
		// An invalid block (e.g. saved by an older version) matches nothing, not
		// even "no identity", so it never passes for the absence of one.
		var na = this.normalizeIdentity(a);
		var nb = this.normalizeIdentity(b);
		if (na.error || nb.error) return false;
		return this.stableStringify(na.identity) === this.stableStringify(nb.identity);
	},

	stableStringify: function(value, depth) {
		// JSON with sorted object keys, for comparing stored records.
		// Throws if objects and arrays are nested deeper than MAX_DEPTH levels.
		var self = this;
		depth = depth || 0;
		if (value && (typeof(value) == 'object') && (depth >= MAX_DEPTH)) {
			throw new Error("nested deeper than " + MAX_DEPTH + " levels");
		}
		if (Array.isArray(value)) {
			return '[' + value.map( function(item) {
				return self.stableStringify(item, depth + 1);
			} ).join(',') + ']';
		}
		if (value && (typeof(value) == 'object')) {
			return '{' + Object.keys(value).sort().map( function(key) {
				return JSON.stringify(key) + ':' + self.stableStringify(value[key], depth + 1);
			} ).join(',') + '}';
		}
		return JSON.stringify(value);
	},

	getAudience: function(identity) {
		// The token audience.  For GCP this is the default allowed audience of a
		// Workload Identity Provider: its resource name with an https: prefix.
		if (identity.provider == 'gcp') return 'https:' + identity.audience;
		return identity.audience || PROVIDERS[identity.provider].audience;
	},

	getSubject: function(event_id) {
		// IAM bindings refer to this value, so its format must never change.
		return 'event:' + event_id;
	},

	generateKey: function(status, now) {
		// Generate a new RSA signing key, stored as a private JWK.
		var pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
		var jwk = pair.privateKey.export({ format: 'jwk' });
		return {
			kid: this.getThumbprint(jwk),
			status: status,
			created: now,
			jwk: jwk
		};
	},

	getThumbprint: function(jwk) {
		// RFC 7638 JWK thumbprint, used as the key ID.
		var json = JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n });
		return base64url( crypto.createHash('sha256').update(json).digest() );
	},

	createKeySet: function(now) {
		// Initial key set: one signing key, plus the next key, already published
		// so that an uploaded JWKS keeps working after the first rotation.
		return { keys: [ this.generateKey('current', now), this.generateKey('next', now) ] };
	},

	rotateKeySet: function(set, now) {
		// Promote the next key to signing, retire the signing key, and generate
		// a new next key.  Tokens signed with retired keys remain verifiable.
		// Returns { keys }, or { error } if the rotation would break that promise.
		var keys = ((set && set.keys) ? set.keys : []).map( function(key) { return Object.assign({}, key); } );
		var next = keys.filter( function(key) { return key.status == 'next'; } )[0];

		keys.forEach( function(key) {
			if (key.status == 'current') {
				key.status = 'retired';
				key.retired = now;
			}
		} );
		if (next) next.status = 'current';
		else keys.push( this.generateKey('current', now) );
		keys.push( this.generateKey('next', now) );

		// Drop retired keys older than the longest token lifetime GCP accepts,
		// then the oldest retired keys until the set fits the upload limit.  A key
		// retired less than TOKEN_TTL ago may still verify a valid token, so the
		// rotation is refused rather than dropping it.
		keys = keys.filter( function(key) {
			return (key.status != 'retired') || (now - key.retired < RETIRED_KEY_TTL);
		} );
		while (keys.length > MAX_KEYS) {
			var idx = keys.findIndex( function(key) { return key.status == 'retired'; } );
			var wait = TOKEN_TTL - (now - keys[idx].retired);
			if (wait > 0) {
				return { error: "Too many rotations: the oldest retired key may still verify tokens for " + wait + " seconds." };
			}
			keys.splice( idx, 1 );
		}

		return { keys: keys };
	},

	getSigningKey: function(set) {
		if (!set || !set.keys) return null;
		return set.keys.filter( function(key) { return key.status == 'current'; } )[0] || null;
	},

	getPublicJWKS: function(set, now) {
		// Public keys only: next, current, and retired keys still within their window.
		var keys = (set && set.keys) ? set.keys : [];
		return {
			keys: keys.filter( function(key) {
				return (key.status != 'retired') || (now - key.retired < RETIRED_KEY_TTL);
			} ).map( function(key) {
				return { kty: 'RSA', use: 'sig', alg: ALGORITHM, kid: key.kid, n: key.jwk.n, e: key.jwk.e };
			} )
		};
	},

	getKeySummary: function(set) {
		// Key metadata for the API, without key material.
		return ((set && set.keys) ? set.keys : []).map( function(key) {
			var info = { kid: key.kid, status: key.status, created: key.created };
			if (key.retired) info.retired = key.retired;
			return info;
		} );
	},

	getDiscovery: function(issuer) {
		// OpenID Provider Metadata, limited to what token consumers need.
		return {
			issuer: issuer,
			jwks_uri: issuer + '/.well-known/jwks.json',
			response_types_supported: ['id_token'],
			subject_types_supported: ['public'],
			id_token_signing_alg_values_supported: [ALGORITHM],
			claims_supported: ['iss', 'sub', 'aud', 'iat', 'exp', 'jti', 'event_id', 'job_id', 'category', 'hostname']
		};
	},

	createToken: function(key, claims) {
		// Sign a compact JWT with the given private key record.
		var header = { alg: ALGORITHM, typ: 'JWT', kid: key.kid };
		var input = base64url(JSON.stringify(header)) + '.' + base64url(JSON.stringify(claims));
		var private_key = crypto.createPrivateKey({ key: key.jwk, format: 'jwk' });
		return input + '.' + base64url( crypto.sign('sha256', Buffer.from(input), private_key) );
	},

	getJobClaims: function(issuer, job, now) {
		// Claims for a job token.  The subject is derived from the Event ID only.
		return {
			iss: issuer,
			sub: this.getSubject(job.event),
			aud: this.getAudience(job.identity),
			iat: now,
			exp: now + TOKEN_TTL,
			jti: crypto.randomBytes(16).toString('hex'),
			event_id: job.event,
			job_id: job.id,
			category: job.category,
			hostname: job.hostname
		};
	},

	getGCPCredentialConfig: function(identity, token_file) {
		// Credential configuration of type external_account, as written by
		// `gcloud iam workload-identity-pools create-cred-config`.  No secrets.
		var config = {
			type: 'external_account',
			audience: identity.audience,
			subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
			token_url: 'https://sts.googleapis.com/v1/token',
			credential_source: {
				file: token_file,
				format: { type: 'text' }
			}
		};
		if (identity.service_account) {
			config.service_account_impersonation_url = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' +
				identity.service_account + ':generateAccessToken';
			if (identity.token_lifetime) {
				config.service_account_impersonation = { token_lifetime_seconds: identity.token_lifetime };
			}
		}
		return config;
	},

	getConflictingEnv: function(provider) {
		// Names of inherited variables to remove from the job's environment.
		return CONFLICTING_ENV[provider] || [];
	},

	getJobEnv: function(identity, job_id, files) {
		// Environment variables for the job, pointing the cloud SDKs at the files.
		var env = { CRONICLE_IDENTITY_TOKEN_FILE: files.token };
		switch (identity.provider) {
			case 'gcp':
				env.GOOGLE_APPLICATION_CREDENTIALS = files.gcp;
				env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE = files.gcp;
			break;

			case 'aws':
				env.AWS_WEB_IDENTITY_TOKEN_FILE = files.token;
				env.AWS_ROLE_ARN = identity.role_arn;
				env.AWS_ROLE_SESSION_NAME = 'cronicle-' + job_id;
				// Some SDKs (e.g. JavaScript v3, Rust) read the shared credentials and
				// config files before web identity variables, so hide the user's files.
				env.AWS_SHARED_CREDENTIALS_FILE = os.devNull;
				env.AWS_CONFIG_FILE = os.devNull;
			break;

			case 'azure':
				env.AZURE_FEDERATED_TOKEN_FILE = files.token;
				env.AZURE_CLIENT_ID = identity.client_id;
				env.AZURE_TENANT_ID = identity.tenant_id;
			break;
		}
		return env;
	}

};
