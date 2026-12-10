// OpenID Connect helpers for single sign-on: PKCE, sealed login state,
// ID token verification and access policy.  No external dependencies.
var crypto = require('crypto');

// Asymmetric signature algorithms accepted for ID tokens.  Symmetric (HS*)
// algorithms and "none" are rejected by design.
var ALGORITHMS = {
	RS256: { kty: 'RSA', hash: 'sha256' },
	RS384: { kty: 'RSA', hash: 'sha384' },
	RS512: { kty: 'RSA', hash: 'sha512' },
	PS256: { kty: 'RSA', hash: 'sha256', pss: 32 },
	PS384: { kty: 'RSA', hash: 'sha384', pss: 48 },
	PS512: { kty: 'RSA', hash: 'sha512', pss: 64 },
	ES256: { kty: 'EC', hash: 'sha256', crv: 'P-256' },
	ES384: { kty: 'EC', hash: 'sha384', crv: 'P-384' },
	ES512: { kty: 'EC', hash: 'sha512', crv: 'P-521' }
};

// Tolerated clock difference between Cronicle and the identity provider.
var CLOCK_SKEW_SEC = 60;

function tokenError(code, msg) {
	var err = new Error(msg);
	err.code = code;
	return err;
}

function randomString(bytes) {
	return crypto.randomBytes(bytes).toString('base64url');
}

function parseSegment(segment) {
	try { return JSON.parse( Buffer.from(segment, 'base64url').toString('utf8') ); }
	catch (e) { return null; }
}

function sealKey(secret) {
	// Derive a dedicated key, so the state cookie never shares key material with other features.
	return Buffer.from( crypto.hkdfSync('sha256', String(secret), Buffer.alloc(0), 'cronicle-oidc-state-v1', 32) );
}

module.exports = {

	ALGORITHMS: ALGORITHMS,
	
	createLoginState: function() {
		// Values for one authorization request: state, nonce and PKCE verifier (RFC 7636).
		return { state: randomString(32), nonce: randomString(32), verifier: randomString(32) };
	},
	
	pkceChallenge: function(verifier) {
		return crypto.createHash('sha256').update(verifier).digest('base64url');
	},
	
	seal: function(secret, data) {
		// Encrypt and authenticate login state for a browser cookie (AES-256-GCM).
		var iv = crypto.randomBytes(12);
		var cipher = crypto.createCipheriv('aes-256-gcm', sealKey(secret), iv);
		var body = Buffer.concat([ cipher.update(JSON.stringify(data), 'utf8'), cipher.final() ]);
		return Buffer.concat([ iv, cipher.getAuthTag(), body ]).toString('base64url');
	},
	
	unseal: function(secret, sealed) {
		// Return the sealed object, or null if the value was tampered with or is malformed.
		if ((typeof(sealed) != 'string') || (sealed.length > 4096) || !sealed.match(/^[A-Za-z0-9_-]+$/)) return null;
		var raw = Buffer.from(sealed, 'base64url');
		if (raw.length < 29) return null;
		try {
			var decipher = crypto.createDecipheriv('aes-256-gcm', sealKey(secret), raw.subarray(0, 12));
			decipher.setAuthTag( raw.subarray(12, 28) );
			var text = Buffer.concat([ decipher.update(raw.subarray(28)), decipher.final() ]).toString('utf8');
			return JSON.parse(text);
		}
		catch (e) { return null; }
	},
	
	safeEqual: function(a, b) {
		// Constant time comparison for strings of any length.
		if ((typeof(a) != 'string') || (typeof(b) != 'string')) return false;
		var ha = crypto.createHash('sha256').update(a).digest();
		var hb = crypto.createHash('sha256').update(b).digest();
		return crypto.timingSafeEqual(ha, hb) && (a.length == b.length);
	},
	
	decode: function(token) {
		// Split a compact JWS without trusting it.  Returns null if malformed.
		if ((typeof(token) != 'string') || (token.length > 16384)) return null;
		var parts = token.match(/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
		if (!parts) return null;
		var header = parseSegment(parts[1]);
		var claims = parseSegment(parts[2]);
		if (!header || !claims || (typeof(header) != 'object') || (typeof(claims) != 'object')) return null;
		return { header: header, claims: claims, input: parts[1] + '.' + parts[2], signature: Buffer.from(parts[3], 'base64url') };
	},
	
	findKey: function(jwks, header) {
		// Select the JWK for a token header.  Returns null if no usable key matches,
		// so the caller can refresh the key set once (provider key rotation).
		var alg = ALGORITHMS[header.alg];
		var keys = (jwks && Array.isArray(jwks.keys)) ? jwks.keys : [];
		var usable = keys.filter( function(key) {
			if (!key || (key.kty != alg.kty)) return false;
			if (key.use && (key.use != 'sig')) return false;
			if (key.alg && (key.alg != header.alg)) return false;
			if (alg.crv && (key.crv != alg.crv)) return false;
			return true;
		} );
		if (header.kid) usable = usable.filter( function(key) { return key.kid === header.kid; } );
		else if (usable.length != 1) return null;
		return usable[0] || null;
	},
	
	verifySignature: function(decoded, jwk) {
		var alg = ALGORITHMS[decoded.header.alg];
		var key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
		var opts = { key: key };
		if (alg.pss) {
			opts.padding = crypto.constants.RSA_PKCS1_PSS_PADDING;
			opts.saltLength = alg.pss;
		}
		if (alg.kty == 'EC') opts.dsaEncoding = 'ieee-p1363';
		return crypto.verify( alg.hash, Buffer.from(decoded.input), opts, decoded.signature );
	},
	
	verifyIdToken: function(token, jwks, opts) {
		// Verify signature and standard claims of an OpenID Connect ID token.
		// opts: { issuers: [...], client_id, nonce, now (epoch seconds, optional) }
		// Throws an Error with a `code` property on failure, returns the claims on success.
		var decoded = this.decode(token);
		if (!decoded) throw tokenError('malformed', "ID token is malformed");
		
		var header = decoded.header;
		if (!ALGORITHMS.hasOwnProperty(header.alg)) throw tokenError('alg', "ID token algorithm is not allowed: " + header.alg);
		
		var jwk = this.findKey(jwks, header);
		if (!jwk) throw tokenError('unknown_key', "No matching signing key for ID token (kid: " + (header.kid || 'none') + ")");
		
		var valid = false;
		try { valid = this.verifySignature(decoded, jwk); }
		catch (e) { throw tokenError('signature', "ID token signature check failed: " + e.message); }
		if (!valid) throw tokenError('signature', "ID token signature is invalid");
		
		var claims = decoded.claims;
		var now = opts.now || Math.floor(Date.now() / 1000);
		
		if (opts.issuers.indexOf(claims.iss) == -1) throw tokenError('iss', "ID token issuer mismatch: " + claims.iss);
		
		var aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
		if (aud.indexOf(opts.client_id) == -1) throw tokenError('aud', "ID token audience mismatch");
		if (((aud.length > 1) || ('azp' in claims)) && (claims.azp !== opts.client_id)) {
			throw tokenError('aud', "ID token authorized party mismatch");
		}
		
		if ((typeof(claims.exp) != 'number') || (now > claims.exp + CLOCK_SKEW_SEC)) throw tokenError('exp', "ID token has expired");
		if ((typeof(claims.iat) != 'number') || (claims.iat > now + CLOCK_SKEW_SEC)) throw tokenError('iat', "ID token issue time is invalid");
		if (!this.safeEqual(claims.nonce, opts.nonce)) throw tokenError('nonce', "ID token nonce mismatch");
		if ((typeof(claims.sub) != 'string') || !claims.sub.length) throw tokenError('sub', "ID token has no subject");
		
		return claims;
	},
	
	normalizeList: function(value, name) {
		// Normalize an allow list to lower case entries.  A string (as set by an environment
		// variable override) is read as a comma separated list.  Any other type is refused,
		// so a malformed list can never silently turn into "no restriction".
		if ((value === undefined) || (value === null) || (value === '')) return [];
		if (typeof(value) == 'string') value = value.split(/,/);
		if (!Array.isArray(value)) throw tokenError('policy', name + " must be a list or a comma separated string");
		return value.map( function(item) { return String(item).trim().toLowerCase(); } ).filter( function(item) { return !!item; } );
	},
	
	getRoles: function(claims, role_claim) {
		// The roles of an account, in lower case, from the claim named by `role_claim`: a list of
		// strings (as identity providers send roles) or a single string.  Anything else is no role.
		var value = role_claim ? claims[role_claim] : null;
		if (typeof(value) == 'string') value = [value];
		if (!Array.isArray(value)) return [];
		var roles = [];
		value.forEach( function(role) {
			if (typeof(role) != 'string') return;
			role = role.trim().toLowerCase();
			if (role && (roles.indexOf(role) == -1)) roles.push(role);
		} );
		return roles;
	},
	
	authorize: function(claims, policy) {
		// Apply the access policy to verified claims.  Returns the normalized e-mail address.
		// policy: { allowed_domains: [...], allowed_users: [...], allowed_roles: [...],
		//   domain_claim: 'hd' (optional), role_claim: (required with allowed_roles) }
		// Every configured list narrows access: the domain must be allowed, the address must be
		// on allowed_users, and the account must have one of allowed_roles.  With no list
		// configured nobody is allowed (fail closed).
		var email = (typeof(claims.email) == 'string') ? claims.email.trim().toLowerCase() : '';
		if (!email.match(/^[^@\s]+@[^@\s]+$/)) throw tokenError('email', "ID token has no e-mail address");
		if ((claims.email_verified !== true) && (claims.email_verified !== 'true')) {
			throw tokenError('email_verified', "E-mail address is not verified: " + email);
		}
		
		var domains = this.normalizeList(policy.allowed_domains, 'allowed_domains');
		var users = this.normalizeList(policy.allowed_users, 'allowed_users');
		var allowed_roles = this.normalizeList(policy.allowed_roles, 'allowed_roles');
		if (!domains.length && !users.length && !allowed_roles.length) {
			throw tokenError('policy', "No allowed_domains, allowed_users or allowed_roles configured");
		}
		
		if (domains.length) {
			// A provider specific claim (e.g. Google's `hd`) identifies the organization that
			// manages the account.  The e-mail suffix alone does not prove that.
			var domain = policy.domain_claim ? claims[policy.domain_claim] : email.replace(/^.+@/, '');
			domain = (typeof(domain) == 'string') ? domain.toLowerCase() : '';
			if (!domain || (domains.indexOf(domain) == -1)) throw tokenError('domain', "Domain is not allowed for: " + email);
		}
		if (users.length && (users.indexOf(email) == -1)) throw tokenError('user', "Account is not allowed: " + email);
		if (allowed_roles.length) {
			if (!policy.role_claim) throw tokenError('policy', "allowed_roles requires role_claim");
			var roles = this.getRoles(claims, policy.role_claim);
			if (!roles.some( function(role) { return allowed_roles.indexOf(role) > -1; } )) {
				throw tokenError('role', "Account has none of the allowed roles: " + email);
			}
		}
		
		return email;
	}

};
