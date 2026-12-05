// Workload identity tests: token validation against the published JWKS,
// credential file format, key rotation, privileges, delivery, refresh and cleanup.
// Exported as a factory, because these tests need the running unit test server.

var async = require('async');
var crypto = require('crypto');
var fs = require('fs');
var os = require('os');
var path = require('path');
var zlib = require('zlib');
var Tools = require('pixl-tools');
var IdentityToken = require('./identity-token.js');

var GCP_PROVIDER = '//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider';
var GCP_AUDIENCE = 'https:' + GCP_PROVIDER;
var SERVICE_ACCOUNT = 'my-service-account@my-project.iam.gserviceaccount.com';

// provider values that are no provider name: some do not even convert to a string,
// and some name a property that every object inherits
var BAD_PROVIDERS = [ { toString: 1 }, { valueOf: 1 }, ['gcp'], null, 1, '__proto__', 'constructor', 'hasOwnProperty' ];

function decodeToken(token) {
	var parts = token.split('.');
	return {
		header: JSON.parse( Buffer.from(parts[0], 'base64url').toString() ),
		claims: JSON.parse( Buffer.from(parts[1], 'base64url').toString() ),
		input: parts[0] + '.' + parts[1],
		signature: Buffer.from(parts[2], 'base64url')
	};
}

function verifyToken(token, jwks) {
	// Validate a token the way a relying party does: key by kid, RS256 signature.
	var jwt = decodeToken(token);
	var jwk = jwks.keys.filter( function(key) { return key.kid == jwt.header.kid; } )[0];
	if (!jwk || (jwt.header.alg != 'RS256')) return null;
	var key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
	return crypto.verify('sha256', Buffer.from(jwt.input), key, jwt.signature) ? jwt : null;
}

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

	var getURL = function(uri, callback) {
		var c = ctx();
		c.request.get( c.server.config.get('base_app_url') + uri, function(err, resp, data) {
			if (err) return callback(err);
			callback( null, resp, data.toString() );
		} );
	};

	var api = function(name, params, callback) {
		var c = ctx();
		if (!params.api_key) params.session_id = c.session_id;
		c.request.json( c.api_url + '/app/' + name, params, function(err, resp, data) {
			callback( err, data || {} );
		} );
	};

	var poll = function(check, callback, tries) {
		// call back once check() is true, or after about 15 seconds
		tries = tries || 0;
		if (check() || (tries > 150)) return callback();
		setTimeout( function() { poll(check, callback, tries + 1); }, 100 );
	};

	var waitJobStored = function(job_id, callback, tries) {
		tries = tries || 0;
		ctx().storage.get( 'jobs/' + job_id, function(err, job) {
			if (job && job.complete) return callback(null, job);
			if (tries > 150) return callback( new Error("Job did not complete: " + job_id) );
			setTimeout( function() { waitJobStored(job_id, callback, tries + 1); }, 100 );
		} );
	};

	var changeIdentityDuringLaunch = function(test, before, after) {
		// The identity a job gets is the one its code was checked against, even if
		// an administrator changes the Event while the launch reads other records.
		var c = ctx();
		var storage = c.storage;
		var original_find = storage.listFind;
		var original_launch = c.cronicle.launchLocalJob;
		var unreviewed = "#!/bin/sh\necho unreviewed\n";
		var reviewed = "#!/bin/sh\necho reviewed\n";
		var event = {
			id: 'unitidentitylaunch', title: 'Identity Launch Test', enabled: 1, category: 'general',
			target: 'maingrp', plugin: 'shellplug', timing: false, identity: before,
			params: { script: unreviewed, annotate: 0, json: 0 }
		};
		var captured = null;
		var changed = false;

		var restore = function() {
			storage.listFind = original_find;
			c.cronicle.launchLocalJob = original_launch;
		};
		var run = function(callback) {
			captured = null;
			api( 'run_event', { id: event.id }, function(err, data) {
				test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
				if (captured) c.cronicle.removeJobIdentity( captured.id );
				callback();
			} );
		};

		api( 'create_event', Tools.copyHash(event, true), function(err, data) {
			test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
			c.cronicle.launchLocalJob = function(job) { captured = job; };

			// an administrator changes the identity and reviews the script while the plugin is read
			storage.listFind = function(list_path, criteria, callback) {
				if ((list_path != 'global/plugins') || changed) return original_find.apply(storage, arguments);
				changed = true;
				storage.listFindUpdate( 'global/schedule', { id: event.id }, { identity: after, params: { script: reviewed, annotate: 0, json: 0 } }, function(err) {
					test.ok( !err, "Identity changed during the launch" );
					original_find.call( storage, list_path, criteria, callback );
				} );
			};

			run( function() {
				test.ok( changed, "Event changed during the launch" );
				test.ok( captured && (captured.params.script == unreviewed), "Launch runs the code it read first" );
				test.ok( captured && IdentityToken.isSameIdentity(captured.identity, before), "Launch gets the identity that code was checked against" );

				run( function() {
					restore();
					test.ok( captured && (captured.params.script == reviewed), "Next launch runs the reviewed code" );
					test.ok( captured && IdentityToken.isSameIdentity(captured.identity, after), "Next launch gets the new identity" );
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			} );
		} );
	};

	return [

		function testIdentityValidation(test) {
			// event identity blocks are validated and normalized per provider
			var cases = [
				{ in: false, out: false },
				{ in: {}, out: false },
				{ in: { audience: 'https://example.com/my-audience' }, out: { provider: '', audience: 'https://example.com/my-audience' } },
				{ in: { provider: '' }, error: /Missing identity parameter/ },
				{ in: { provider: 'gcp', audience: GCP_PROVIDER, service_account: SERVICE_ACCOUNT, token_lifetime: 7200 },
					out: { provider: 'gcp', audience: GCP_PROVIDER, service_account: SERVICE_ACCOUNT, token_lifetime: 7200 } },
				{ in: { provider: 'gcp', audience: GCP_PROVIDER, service_account: '', token_lifetime: 0 }, out: { provider: 'gcp', audience: GCP_PROVIDER } },
				{ in: { provider: 'gcp', audience: 'https://example.com' }, error: /Malformed identity parameter: audience/ },
				{ in: { provider: 'gcp', audience: GCP_PROVIDER, token_lifetime: 3600 }, error: /requires service_account/ },
				{ in: { provider: 'gcp', audience: GCP_PROVIDER, service_account: SERVICE_ACCOUNT, token_lifetime: 60 }, error: /between 600 and 43200/ },
				{ in: { provider: 'gcp', audience: GCP_PROVIDER, role_arn: 'arn:aws:iam::123456789012:role/my-role' }, error: /Unsupported identity parameter/ },
				{ in: { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/my-role' }, out: { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/my-role' } },
				{ in: { provider: 'aws', role_arn: 'my-role' }, error: /Malformed identity parameter: role_arn/ },
				{ in: { provider: 'azure', client_id: '00000000-0000-0000-0000-000000000001', tenant_id: '00000000-0000-0000-0000-000000000002' },
					out: { provider: 'azure', client_id: '00000000-0000-0000-0000-000000000001', tenant_id: '00000000-0000-0000-0000-000000000002' } },
				{ in: { provider: 'azure', client_id: '00000000-0000-0000-0000-000000000001' }, error: /Missing identity parameter.*tenant_id/ },
				{ in: { provider: 'other', audience: 'x' }, error: /Unknown identity provider/ },
				{ in: { provider: 'gcp', audience: GCP_PROVIDER, sub: 'event:other' }, error: /Unsupported identity parameter.*sub/ },
				{ in: 'gcp', error: /must be object/ },
				{ in: JSON.parse('{"__proto__":{"provider":"gcp"},"audience":"x"}'), error: /Unsupported identity parameter.*__proto__/ }
			].concat( BAD_PROVIDERS.map( function(provider) {
				return { in: { provider: provider, audience: 'x' }, error: /provider \(must be string\)|Unknown identity provider/ };
			} ) );

			cases.forEach( function(item) {
				var result = IdentityToken.normalizeIdentity(item.in);
				var label = "Identity " + JSON.stringify(item.in);
				if (item.error) test.ok( !!result.error && !!result.error.match(item.error), label + " is rejected: " + result.error );
				else test.ok( !result.error && (JSON.stringify(result.identity) == JSON.stringify(item.out)), label + " is accepted" );
			} );

			test.ok( IdentityToken.isSameIdentity({ audience: 'a', provider: '' }, { provider: '', audience: 'a' }), "Key order does not matter" );
			test.ok( !IdentityToken.isSameIdentity({ audience: 'a' }, false), "Removing an identity is a change" );
			BAD_PROVIDERS.forEach( function(provider) {
				var bad = { provider: provider, audience: 'a' };
				test.ok( !IdentityToken.isSameIdentity(bad, false) && !IdentityToken.isSameIdentity(bad, bad), "Invalid identity " + JSON.stringify(bad) + " matches nothing" );
			} );
			test.ok( IdentityToken.isSameIdentity(false, null), "No identity is the same as no identity" );
			test.ok( IdentityToken.getAudience({ provider: 'aws', role_arn: 'x' }) == 'sts.amazonaws.com', "AWS default audience" );
			test.ok( IdentityToken.getAudience({ provider: 'azure' }) == 'api://AzureADTokenExchange', "Azure default audience" );
			test.ok( IdentityToken.getAudience({ provider: 'gcp', audience: GCP_PROVIDER }) == GCP_AUDIENCE, "GCP audience is the provider's default allowed audience" );
			test.done();
		},

		function testIdentityTokenPassesJWKSValidation(test) {
			// a job token verifies against the published JWKS, with valid claims and times
			var c = ctx();
			var issuer = c.server.config.get('base_app_url');
			test.ok( c.cronicle.canIssueIdentity(), "Master has signing keys" );

			var job = { id: 'junittoken', event: 'eunittoken', category: 'general', hostname: c.server.hostname,
				identity: { provider: 'gcp', audience: GCP_PROVIDER } };
			var now = Tools.timeNow(true);
			var token = IdentityToken.createToken( IdentityToken.getSigningKey(c.cronicle.identityKeys), IdentityToken.getJobClaims(issuer, job, now) );

			getURL( '/.well-known/openid-configuration', function(err, resp, body) {
				test.ok( !err && (resp.statusCode == 200), "Discovery document is served" );
				test.ok( resp.headers['content-type'] == 'application/json', "Discovery is JSON" );
				var discovery = JSON.parse(body);
				test.ok( discovery.issuer == issuer, "Issuer defaults to base_app_url" );
				test.ok( discovery.jwks_uri == issuer + '/.well-known/jwks.json', "JWKS URI is under the issuer" );
				test.ok( discovery.id_token_signing_alg_values_supported[0] == 'RS256', "RS256 is advertised" );

				getURL( '/.well-known/jwks.json', function(err, resp, body) {
					test.ok( !err && (resp.statusCode == 200), "JWKS is served" );
					var jwks = JSON.parse(body);
					test.ok( (jwks.keys.length >= 2) && (jwks.keys.length <= IdentityToken.MAX_KEYS), "JWKS has current and next key, at most 8" );
					test.ok( jwks.keys.every( function(key) {
						return !('d' in key) && !('p' in key) && !('q' in key) && !('dp' in key) && !('dq' in key) && !('qi' in key);
					} ), "JWKS has no private key members" );

					var jwt = verifyToken(token, jwks);
					test.ok( !!jwt, "Token signature verifies against the JWKS" );
					if (!jwt) return test.done();

					var claims = jwt.claims;
					test.ok( jwt.header.typ == 'JWT', "Header type is JWT" );
					test.ok( claims.iss == issuer, "iss matches the issuer" );
					test.ok( claims.sub == 'event:eunittoken', "sub is derived from the Event ID" );
					test.ok( claims.aud == GCP_AUDIENCE, "aud is the provider audience" );
					test.ok( claims.iat <= Tools.timeNow(true), "iat is not in the future" );
					test.ok( claims.exp > Tools.timeNow(true), "exp is in the future" );
					test.ok( (claims.exp - claims.iat > 0) && (claims.exp - claims.iat <= 86400), "Lifetime is at most 24 hours" );
					test.ok( (claims.event_id == 'eunittoken') && (claims.job_id == 'junittoken'), "Informational claims are present" );
					test.ok( (claims.category == 'general') && (claims.hostname == c.server.hostname), "Category and hostname claims" );

					// any change to the claims breaks the signature
					var parts = token.split('.');
					var forged = Tools.mergeHashes( claims, { sub: 'event:other' } );
					parts[1] = Buffer.from( JSON.stringify(forged) ).toString('base64url');
					test.ok( !verifyToken(parts.join('.'), jwks), "Tampered token fails verification" );
					test.done();
				} );
			} );
		},

		function testIdentityGCPCredentialFile(test) {
			// external_account configuration, as `gcloud iam workload-identity-pools create-cred-config` writes it
			var plain = IdentityToken.getGCPCredentialConfig( { provider: 'gcp', audience: GCP_PROVIDER }, '/path/to/token' );
			test.ok( JSON.stringify(plain) == JSON.stringify({
				type: 'external_account',
				audience: GCP_PROVIDER,
				subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
				token_url: 'https://sts.googleapis.com/v1/token',
				credential_source: { file: '/path/to/token', format: { type: 'text' } }
			}), "Direct access configuration has the documented fields" );

			var impersonated = IdentityToken.getGCPCredentialConfig( { provider: 'gcp', audience: GCP_PROVIDER, service_account: SERVICE_ACCOUNT, token_lifetime: 7200 }, '/path/to/token' );
			test.ok( impersonated.service_account_impersonation_url == 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + SERVICE_ACCOUNT + ':generateAccessToken', "Impersonation URL" );
			test.ok( impersonated.service_account_impersonation.token_lifetime_seconds == 7200, "Impersonated token lifetime" );

			var env = IdentityToken.getJobEnv( { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/my-role' }, 'jx', { token: '/t' } );
			test.ok( (env.AWS_WEB_IDENTITY_TOKEN_FILE == '/t') && (env.AWS_ROLE_ARN == 'arn:aws:iam::123456789012:role/my-role') && (env.AWS_ROLE_SESSION_NAME == 'cronicle-jx'), "AWS environment" );
			env = IdentityToken.getJobEnv( { provider: 'azure', client_id: 'c', tenant_id: 't' }, 'jx', { token: '/t' } );
			test.ok( (env.AZURE_FEDERATED_TOKEN_FILE == '/t') && (env.AZURE_CLIENT_ID == 'c') && (env.AZURE_TENANT_ID == 't'), "Azure environment" );
			test.done();
		},

		function testIdentityKeyRotationLimits(test) {
			// rotation keeps one signing key and one next key, and at most 8 keys
			var now = 1000000;
			var ttl = IdentityToken.TOKEN_TTL;
			var set = IdentityToken.createKeySet(now);
			var statuses = function(set) { return set.keys.map( function(key) { return key.status; } ).sort().join(','); };
			test.ok( statuses(set) == 'current,next', "Initial set" );

			for (var idx = 0; idx < 9; idx++) {
				var next_kid = set.keys.filter( function(key) { return key.status == 'next'; } )[0].kid;
				set = IdentityToken.rotateKeySet( set, now + (idx * ttl) );
				test.ok( !set.error && (IdentityToken.getSigningKey(set).kid == next_kid), "Rotation " + idx + " promotes the published next key" );
				test.ok( set.keys.length <= IdentityToken.MAX_KEYS, "Rotation " + idx + " keeps at most 8 keys" );
			}
			test.ok( set.keys.filter( function(key) { return key.status == 'current'; } ).length == 1, "Exactly one signing key" );
			test.ok( set.keys.filter( function(key) { return key.status == 'next'; } ).length == 1, "Exactly one next key" );

			// a day later, retired keys drop out of the JWKS and the next rotation
			var later = now + (8 * ttl) + 86400 + 10;
			test.ok( IdentityToken.getPublicJWKS(set, later).keys.length == 2, "Retired keys expire from the JWKS" );
			set = IdentityToken.rotateKeySet( set, later );
			test.ok( set.keys.length == 3, "Rotation prunes expired retired keys" );

			// a key retired less than a token lifetime ago may still verify a token
			set = IdentityToken.createKeySet(now);
			for (var idx = 0; idx < IdentityToken.MAX_KEYS - 2; idx++) set = IdentityToken.rotateKeySet( set, now + idx );
			test.ok( set.keys.length == IdentityToken.MAX_KEYS, "Six quick rotations fill the set" );
			var before = JSON.stringify(set);
			var refused = IdentityToken.rotateKeySet( set, now + ttl - 1 );
			test.ok( refused.error && refused.error.match(/1 seconds/) && !refused.keys, "Seventh rotation within a token lifetime is refused: " + refused.error );
			test.ok( JSON.stringify(set) == before, "Refused rotation leaves the set unchanged" );
			var oldest = set.keys.filter( function(key) { return key.status == 'retired'; } )[0].kid;
			set = IdentityToken.rotateKeySet( set, now + ttl );
			test.ok( !set.error && (set.keys.length == IdentityToken.MAX_KEYS), "Rotation succeeds once the oldest retired key verifies no valid token" );
			test.ok( !set.keys.some( function(key) { return key.kid == oldest; } ), "Only then is that key dropped" );

			// the daemon reports the refusal, and keeps and stores nothing new
			var c = ctx();
			var keys = c.cronicle.identityKeys;
			var storage_put = c.cronicle.storage.put;
			var puts = 0;
			c.cronicle.storage.put = function() { puts++; return storage_put.apply(this, arguments); };
			c.cronicle.identityKeys = IdentityToken.rotateKeySet( IdentityToken.rotateKeySet( IdentityToken.createKeySet(Tools.timeNow(true)), Tools.timeNow(true) ), Tools.timeNow(true) );
			for (var idx = 0; idx < IdentityToken.MAX_KEYS - 4; idx++) {
				c.cronicle.identityKeys = IdentityToken.rotateKeySet( c.cronicle.identityKeys, Tools.timeNow(true) );
			}
			var full = c.cronicle.identityKeys;
			c.cronicle.rotateIdentityKeys( function(err) {
				c.cronicle.storage.put = storage_put;
				test.ok( err && err.message.match(/Too many rotations/), "Daemon refuses the rotation: " + (err ? err.message : 'ok') );
				test.ok( (c.cronicle.identityKeys === full) && !puts, "Refused rotation is neither kept nor stored" );
				test.ok( !c.cronicle.identityRotating, "Refused rotation does not block the next one" );
				c.cronicle.identityKeys = keys;
				test.done();
			} );
		},

		function testIdentityKeyAPI(test) {
			// admins can export and rotate keys over the API, other callers cannot
			var c = ctx();
			var key = { id: 'unitidentitykey', key: 'unitidentitykeysecret', title: 'Identity Test', active: 1,
				privileges: { create_events: 1, edit_events: 1, run_events: 1 } };
			var before = null;

			c.storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				api( 'rotate_identity_keys', { api_key: key.key }, function(err, data) {
					test.ok( data.code && data.description.match(/not an administrator/), "Non-admin cannot rotate keys" );

					api( 'get_identity_keys', {}, function(err, data) {
						test.ok( data.code == 0, "Admin gets keys" );
						test.ok( data.issuer == c.server.config.get('base_app_url'), "Issuer is returned" );
						test.ok( JSON.stringify(data.keys).indexOf('"d"') == -1, "Key summary has no key material" );
						before = data.keys;

						api( 'rotate_identity_keys', {}, function(err, data) {
							test.ok( data.code == 0, "Admin rotates keys" );
							var old_next = before.filter( function(key) { return key.status == 'next'; } )[0].kid;
							var current = data.keys.filter( function(key) { return key.status == 'current'; } )[0].kid;
							test.ok( current == old_next, "Next key became the signing key" );
							test.ok( data.jwks.keys.length == 3, "JWKS keeps the retired key" );

							c.storage.get( 'global/identity_keys', function(err, set) {
								test.ok( !err && (IdentityToken.getSigningKey(set).kid == current), "Rotation is stored" );
								test.done();
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityKeyFileMode(test) {
			// the private keys are readable by the daemon's account only, whatever the umask
			var c = ctx();
			var engine = c.storage.engine;
			var original_rename = engine._renameFile;
			var file = engine.getFilePath( 'global/identity_keys' );
			var dir = path.dirname( file );
			var mode = function(target) { return fs.statSync(target || file).mode & 0o777; };
			var renamed = null;
			var watchRename = function() {
				// modes at the moment storage renames its temporary file to the key file
				renamed = null;
				engine._renameFile = function(source, dest) {
					if (dest == file) renamed = { temp: mode(path.dirname(source)), dir: mode(path.dirname(dest)), file: mode(source) };
					return original_rename.apply(this, arguments);
				};
			};
			var checkHybrid = function() {
				// the same applies to the docEngine of the Hybrid engine
				fs.chmodSync( file, 0o644 );
				fs.chmodSync( dir, 0o755 );
				c.storage.engine = { docEngine: engine };
				c.cronicle.protectIdentityKeys();
				c.storage.engine = engine;
				test.ok( (mode() == 0o600) && (mode(dir) == 0o700), "Hybrid docEngine key file and directory are restricted" );
				test.done();
			};

			test.ok( mode() == 0o600, "Key file created at startup is 0600" );
			test.ok( (mode(engine.tempDir) == 0o700) && (mode(dir) == 0o700), "Temp and key directories created at startup are 0700" );

			// a file written by an older version is tightened when the primary loads it
			fs.chmodSync( file, 0o644 );
			fs.chmodSync( dir, 0o755 );
			fs.chmodSync( engine.tempDir, 0o755 );
			c.cronicle.loadIdentityKeys( function(err) {
				test.ok( !err && (mode() == 0o600), "Existing key file is tightened to 0600" );
				test.ok( (mode(engine.tempDir) == 0o700) && (mode(dir) == 0o700), "Existing temp and key directories are tightened to 0700" );

				// storage writes a temporary file with the default mode, then renames it
				fs.chmodSync( dir, 0o755 );
				fs.chmodSync( engine.tempDir, 0o755 );
				watchRename();
				var old_umask = process.umask( 0o022 );
				api( 'rotate_identity_keys', {}, function(err, data) {
					process.umask( old_umask );
					engine._renameFile = original_rename;
					test.ok( data.code == 0, "Admin rotates keys under umask 022: " + (data.description || 'ok') );
					test.ok( renamed && (renamed.file == 0o644), "Temporary key file has the default mode: " + JSON.stringify(renamed) );
					test.ok( renamed && (renamed.temp == 0o700) && (renamed.dir == 0o700), "Directories around the write are 0700: " + JSON.stringify(renamed) );
					test.ok( mode() == 0o600, "Rotated key file is 0600" );

					// the first write, for example after the key set was deleted, finds no directory
					var moved = path.join( path.dirname(dir), 'unit-identity-keys.json' );
					fs.renameSync( file, moved );
					fs.rmdirSync( dir );
					watchRename();
					old_umask = process.umask( 0o022 );
					c.cronicle.storeIdentityKeys( c.cronicle.identityKeys, function(err) {
						process.umask( old_umask );
						engine._renameFile = original_rename;
						fs.unlinkSync( moved );
						test.ok( !err && renamed && (renamed.dir == 0o700), "New key directory is 0700 before the write: " + JSON.stringify(renamed) );
						test.ok( mode() == 0o600, "Stored key file is 0600" );
						checkHybrid();
					} );
				} );
			} );
		},

		function testIdentityEventPrivileges(test) {
			// only admins set identities, or change what runs with one
			var c = ctx();
			var key = 'unitidentitykeysecret';
			var event = {
				id: 'unitidentitypriv', title: 'Identity Privilege Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\necho hello\n", annotate: 0, json: 0 },
				identity: { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/my-role' }
			};
			var admin_hook = 'http://127.0.0.1:9/admin-hook';
			var output = /web hook, notifications or chain reactions/;
			var cases = [
				{ name: 'create_event', params: Tools.mergeHashes(event, { id: 'unitidentitydenied', api_key: key }), denied: true },
				{ name: 'create_event', params: event },
				{ name: 'update_event', params: { id: event.id, api_key: key, notes: 'Changed', identity: event.identity } },
				{ name: 'update_event', params: { id: event.id, api_key: key, web_hook: 'http://127.0.0.1:9/hook' }, denied: output },
				{ name: 'update_event', params: { id: event.id, api_key: key, notify_success: 'someone@example.com' }, denied: output },
				{ name: 'update_event', params: { id: event.id, api_key: key, notify_fail: 'someone@example.com' }, denied: output },
				{ name: 'update_event', params: { id: event.id, api_key: key, chain: event.id }, denied: output },
				{ name: 'update_event', params: { id: event.id, api_key: key, chain_error: event.id }, denied: output },
				{ name: 'update_event', params: { id: event.id, web_hook: admin_hook } },
				// the event editor sends these with every save: unchanged and empty values pass
				{ name: 'update_event', params: { id: event.id, api_key: key, web_hook: admin_hook, notify_success: '', notify_fail: '', chain: '', chain_error: '' } },
				// only administrators can chain to an event with an identity, in a saved update_event too
				{ name: 'update_event', params: { id: event.id, api_key: key, update_event: { chain: event.id, chain_error: event.id } }, denied: /workload identity/ },
				{ name: 'update_event', params: { id: event.id, api_key: key, update_event: { web_hook: 'http://127.0.0.1:9/hook', notify_success: 'someone@example.com',
					notify_fail: 'someone@example.com', notes: 'From the saved update' } } },
				{ name: 'update_event', params: { id: event.id, api_key: key, identity: false }, denied: true },
				{ name: 'update_event', params: { id: event.id, api_key: key, identity: { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/other' } }, denied: true },
				{ name: 'update_event', params: { id: event.id, api_key: key, params: { script: "#!/bin/sh\necho changed\n", annotate: 0, json: 0 } }, denied: true },
				{ name: 'update_event', params: { id: event.id, api_key: key, target: c.server.hostname }, denied: true },
				{ name: 'update_event', params: { id: event.id, identity: { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/admin' } } }
			];

			var next = function(idx) {
				if (idx >= cases.length) return runChecks();
				var item = cases[idx];
				api( item.name, Tools.copyHash(item.params, true), function(err, data) {
					test.ok( !err && (!!data.code == !!item.denied), item.name + " " + JSON.stringify(item.params) + ": " + (data.description || 'ok') );
					if (item.denied instanceof RegExp) test.ok( !!('' + data.description).match(item.denied), "Refused for the identity: " + data.description );
					next(idx + 1);
				} );
			};

			var runChecks = function() {
				c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
					test.ok( saved && (saved.notes == 'Changed'), "Non-admin can edit other fields" );
					test.ok( saved && (saved.web_hook == admin_hook) && !saved.notify_success && !saved.notify_fail && !saved.chain && !saved.chain_error,
						"Only the admin changed where the output goes" );
					test.ok( saved && (saved.identity.role_arn == 'arn:aws:iam::123456789012:role/admin'), "Admin changed the identity" );
					test.ok( saved && saved.params.script.match(/hello/), "Script was not changed by a non-admin" );

					// job-driven Event updates cannot touch the identity
					var job = { id: 'jx', update_event: { identity: false, notes: 'x' } };
					c.cronicle.protectJobChains(job);
					test.ok( !('identity' in job.update_event) && (job.update_event.notes == 'x'), "update_event cannot change identity" );

					// non-admin runs use the saved params and target, whatever the override syntax
					var runs = [
						{ id: event.id, api_key: key, params: { script: "#!/bin/sh\necho injected\n" }, target: c.server.hostname,
							web_hook: 'http://127.0.0.1:9/hook', notify_success: 'someone@example.com', notify_fail: 'someone@example.com' },
						{ id: event.id, api_key: key, params: { annotate: 1, extra: 'injected' } },
						{ id: event.id, api_key: key, 'params/annotate': 1, 'params/extra': 'injected' }
					];
					var original_launch = c.cronicle.launchLocalJob;
					var nextRun = function(idx) {
						if (idx >= runs.length) {
							c.cronicle.launchLocalJob = original_launch;
							return api( 'delete_event', { id: event.id }, function(err, data) {
								test.ok( data.code == 0, "Event deleted" );
								c.storage.listFindDelete( 'global/api_keys', { id: 'unitidentitykey' }, function() {
									test.done();
								} );
							} );
						}
						var captured = null;
						c.cronicle.launchLocalJob = function(job) { captured = job; };
						api( 'run_event', runs[idx], function(err, data) {
							var label = " (run " + (idx + 1) + ")";
							test.ok( data.code == 0, "Non-admin can run the event" + label );
							test.ok( captured && captured.params.script.match(/hello/), "Run override of the script is ignored" + label );
							test.ok( captured && (captured.params.annotate === 0) && !('extra' in captured.params), "Run override of other params is ignored" + label );
							test.ok( captured && (captured.target == 'maingrp'), "Run override of target is ignored" + label );
							test.ok( captured && (captured.web_hook == admin_hook) && !captured.notify_success && !captured.notify_fail, "Run overrides of the web hook and notifications are ignored" + label );
							var saved_update = (captured && captured.update_event) || {};
							test.ok( (saved_update.notes == 'From the saved update') && !saved_update.web_hook && !saved_update.notify_success &&
								!saved_update.notify_fail && !saved_update.chain && !saved_update.chain_error,
								"Saved update_event cannot change where the output goes" + label );
							if (captured) c.cronicle.removeJobIdentity(captured.id);
							nextRun(idx + 1);
						} );
					};
					nextRun(0);
				} );
			};

			next(0);
		},

		function testIdentityUpdateRaceWithAdmin(test) {
			// a non-admin's change of the code is not saved under an identity that an
			// administrator adds while the change is being checked
			var c = ctx();
			var storage = c.storage;
			var original_check = c.cronicle.requireIdentityPrivilege;
			var key = { id: 'unitidentityracekey', key: 'unitidentityracekeysecret', title: 'Identity Race Test', active: 1,
				privileges: { edit_events: 1 } };
			var reviewed = "#!/bin/sh\necho reviewed\n";
			var event = {
				id: 'unitidentityrace', title: 'Identity Race Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: reviewed, annotate: 0, json: 0 }
			};
			var getSaved = function(callback) {
				storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) { callback(saved || {}); } );
			};
			var changeDuringNextUpdate = function(update) {
				// The administrator's change starts right after the non-admin's update was
				// checked, so it holds the list lock first and lands before that update.
				c.cronicle.requireIdentityPrivilege = function(user, existing) {
					var result = original_check.apply(this, arguments);
					if (result && (existing.id == event.id)) {
						c.cronicle.requireIdentityPrivilege = original_check;
						storage.listFindUpdate( 'global/schedule', { id: event.id }, update, function(err) {
							test.ok( !err, "Administrator changed the event during the update" );
						} );
					}
					return result;
				};
			};
			var finish = function() {
				c.cronicle.requireIdentityPrivilege = original_check;
				storage.listFindDelete( 'global/api_keys', { id: key.id }, function() {
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			};

			storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event without identity created" );

					changeDuringNextUpdate({ identity: { audience: 'https://example.com/my-audience' } });
					api( 'update_event', { id: event.id, api_key: key.key, params: { script: "#!/bin/sh\necho unreviewed\n", annotate: 0, json: 0 } }, function(err, data) {
						test.ok( data.code && data.description.match(/workload identity changed/), "Change of the code is refused: " + (data.description || 'ok') );

						getSaved( function(saved) {
							test.ok( saved.params && (saved.params.script == reviewed), "Saved code is the reviewed code" );
							test.ok( saved.identity && (saved.identity.audience == 'https://example.com/my-audience'), "Administrator's identity is kept" );

							// fields that do not run with the identity are not affected
							changeDuringNextUpdate({ identity: { audience: 'https://example.com/other-audience' } });
							api( 'update_event', { id: event.id, api_key: key.key, notes: 'Changed' }, function(err, data) {
								test.ok( data.code == 0, "Other fields are saved: " + (data.description || 'ok') );
								getSaved( function(saved) {
									test.ok( saved.notes == 'Changed', "Notes were changed" );
									finish();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityCodeUpdateRaceWithAdmin(test) {
			// a non-admin who sends the unchanged code of an Event with an identity again, as an
			// API client that sends the whole Event does, cannot restore the code that an
			// administrator replaces while the update is being checked
			var c = ctx();
			var storage = c.storage;
			var original_check = c.cronicle.requireIdentityPrivilege;
			var key = { id: 'unitidentitycoderacekey', key: 'unitidentitycoderacekeysecret', title: 'Identity Code Race Test', active: 1,
				privileges: { edit_events: 1 } };
			var identity = { audience: 'https://example.com/my-audience' };
			var event = {
				id: 'unitidentitycoderace', title: 'Identity Code Race Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\necho reviewed-v1\n", annotate: 0, json: 0 }
			};
			var changes = [
				[ 'params', { params: { script: "#!/bin/sh\necho reviewed-v2\n", annotate: 0, json: 0 } } ],
				[ 'target', { target: 'allgrp' } ],
				[ 'release', { release: { repo: 'example/my-app', asset: '*.tar.gz', slug: 'my-app' } } ]
			];
			var getSaved = function(callback) {
				storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) { callback(saved || {}); } );
			};
			var changeDuringNextUpdate = function(update) {
				// see testIdentityUpdateRaceWithAdmin
				c.cronicle.requireIdentityPrivilege = function(user, existing) {
					var result = original_check.apply(this, arguments);
					if (result && (existing.id == event.id)) {
						c.cronicle.requireIdentityPrivilege = original_check;
						storage.listFindUpdate( 'global/schedule', { id: event.id }, update, function(err) {
							test.ok( !err, "Administrator changed the event during the update" );
						} );
					}
					return result;
				};
			};
			var resetEvent = function(callback) {
				var reset = { identity: identity, params: Tools.copyHash(event.params, true), target: event.target, release: '' };
				storage.listFindUpdate( 'global/schedule', { id: event.id }, reset, function(err) { callback(); } );
			};
			var finish = function() {
				c.cronicle.requireIdentityPrivilege = original_check;
				storage.listFindDelete( 'global/api_keys', { id: key.id }, function() {
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			};

			storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event created" );

					async.eachSeries( changes, function(change, callback) {
						resetEvent( function() {
							getSaved( function(before) {
								// the whole Event as the client read it, with a change of its notes
								var update = Tools.mergeHashes( Tools.copyHash(before, true), { api_key: key.key, notes: 'Changed ' + change[0] } );
								changeDuringNextUpdate( change[1] );
								api( 'update_event', update, function(err, data) {
									test.ok( data.code && data.description.match(/workload identity changed/), "Resent code is refused after the administrator changed " + change[0] + ": " + (data.description || 'ok') );
									getSaved( function(saved) {
										test.ok( JSON.stringify(saved[change[0]]) == JSON.stringify(change[1][change[0]]), "Administrator's " + change[0] + " is kept" );
										test.ok( saved.notes != update.notes, "Nothing of the refused update is saved (" + change[0] + ")" );
										callback();
									} );
								} );
							} );
						} );
					},
					function() {
						// without a concurrent change, resending the same code saves the other fields
						resetEvent( function() {
							getSaved( function(before) {
								var update = Tools.mergeHashes( Tools.copyHash(before, true), { api_key: key.key, notes: 'Changed alone' } );
								api( 'update_event', update, function(err, data) {
									test.ok( data.code == 0, "Resent unchanged code is saved: " + (data.description || 'ok') );
									getSaved( function(saved) {
										test.ok( saved.notes == 'Changed alone', "Notes were changed" );
										finish();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityUpdateCriteriaKeys(test) {
			// every field that only administrators may change on an Event with an identity
			// is saved only under the identity it was checked against
			var c = ctx();
			var user = { privileges: { edit_events: 1 } };
			var admin = { privileges: { admin: 1 } };
			var existing = { id: 'unitidentitycriteria', identity: { audience: 'https://example.com/my-audience' } };
			var keys = [ 'identity', 'plugin', 'params', 'target', 'release', 'web_hook', 'notify_success', 'notify_fail', 'chain', 'chain_error' ];

			keys.forEach( function(key) {
				var updates = {};
				updates[key] = '';
				var criteria = c.cronicle.getEventUpdateCriteria( user, existing, updates );
				test.ok( criteria.identity && criteria.identity.test( Tools.copyHash(existing.identity, true) ) &&
					!criteria.identity.test( { audience: 'https://example.com/other-audience' } ) && !criteria.identity.test( undefined ),
					"A non-admin's update of " + key + " is saved only under the checked identity" );
				test.ok( !c.cronicle.getEventUpdateCriteria( admin, existing, updates ).identity, "An admin's update of " + key + " is saved as is" );
			} );
			test.ok( !c.cronicle.getEventUpdateCriteria( user, existing, { notes: 'Changed' } ).identity, "Other fields are saved whatever the identity" );
			
			// the code of an Event with an identity is saved only if it is still the checked code
			var code = { plugin: 'shellplug', params: { script: 'echo 1', annotate: 0 }, target: 'maingrp', release: { repo: 'example/my-app', slug: 'my-app' } };
			Object.keys(code).forEach( function(key) {
				var updates = {};
				updates[key] = Tools.copyHash( { value: code[key] }, true ).value;
				var criteria = c.cronicle.getEventUpdateCriteria( user, Tools.mergeHashes(existing, code), updates );
				var reordered = (typeof(code[key]) == 'object') ? JSON.parse( JSON.stringify(code[key], Object.keys(code[key]).reverse()) ) : code[key];
				test.ok( criteria[key] && criteria[key].test( reordered ) && !criteria[key].test( 'other' ) && !criteria[key].test( undefined ),
					"A non-admin's update of " + key + " is saved only with the checked " + key );
				test.ok( !c.cronicle.getEventUpdateCriteria( admin, existing, updates )[key], "An admin's update of " + key + " is saved as is" );
				test.ok( !c.cronicle.getEventUpdateCriteria( user, { id: existing.id }, updates )[key], "The " + key + " of an Event without an identity is saved as is" );
			} );
			test.done();
		},

		function testIdentityDeletePrivileges(test) {
			// Only administrators delete an Event with an identity.  Otherwise a non-admin
			// could create an Event with its ID and other code, which would receive the
			// chain_data of the identity jobs that chain to it.
			var c = ctx();
			var storage = c.storage;
			var original_jobs = c.cronicle.getAllActiveJobs;
			var key = { id: 'unitidentitydeletekey', key: 'unitidentitydeletekeysecret', title: 'Identity Delete Test', active: 1,
				privileges: { create_events: 1, edit_events: 1, delete_events: 1, run_events: 1 } };
			var identity = { audience: 'https://example.com/my-audience' };
			var event = {
				id: 'unitidentitydelete', title: 'Identity Delete Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false, identity: identity,
				params: { script: "#!/bin/sh\necho reviewed\n", annotate: 0, json: 0 }
			};
			var plain = Tools.mergeHashes( event, { id: 'unitidentitydeleteplain', identity: false } );
			var getSaved = function(id, callback) {
				storage.listFind( 'global/schedule', { id: id }, function(err, saved) { callback(saved || null); } );
			};
			var addIdentityDuringNextDelete = function() {
				// The administrator's change starts right after the non-admin's delete was
				// checked, so it holds the list lock first and lands before that delete.
				c.cronicle.getAllActiveJobs = function() {
					c.cronicle.getAllActiveJobs = original_jobs;
					storage.listFindUpdate( 'global/schedule', { id: plain.id }, { identity: identity }, function(err) {
						test.ok( !err, "Administrator added an identity during the delete" );
					} );
					return original_jobs.apply(this, arguments);
				};
			};

			storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event with identity created: " + (data.description || 'ok') );
					api( 'create_event', Tools.copyHash(plain, true), function(err, data) {
						test.ok( data.code == 0, "Event without identity created: " + (data.description || 'ok') );

						api( 'delete_event', { id: event.id, api_key: key.key }, function(err, data) {
							test.ok( data.code && data.description.match(/Only administrators can delete/), "Non-admin cannot delete the event: " + (data.description || 'ok') );
							getSaved( event.id, function(saved) {
								test.ok( saved && IdentityToken.isSameIdentity(saved.identity, identity), "Event with identity is kept" );

								addIdentityDuringNextDelete();
								api( 'delete_event', { id: plain.id, api_key: key.key }, function(err, data) {
									test.ok( data.code && data.description.match(/workload identity changed/), "Delete is refused: " + (data.description || 'ok') );
									getSaved( plain.id, function(saved) {
										test.ok( saved && IdentityToken.isSameIdentity(saved.identity, identity), "Event with the administrator's identity is kept" );

										api( 'update_event', { id: plain.id, identity: false }, function(err, data) {
											test.ok( data.code == 0, "Administrator removed the identity" );
											api( 'delete_event', { id: plain.id, api_key: key.key }, function(err, data) {
												test.ok( data.code == 0, "Non-admin deletes an event without identity: " + (data.description || 'ok') );
												api( 'delete_event', { id: event.id }, function(err, data) {
													test.ok( data.code == 0, "Admin deletes the event with identity: " + (data.description || 'ok') );
													c.cronicle.getAllActiveJobs = original_jobs;
													storage.listFindDelete( 'global/api_keys', { id: key.id }, function() { test.done(); } );
												} );
											} );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityJobOutputPrivileges(test) {
			// only administrators decide where the output of a running job with an identity goes
			var c = ctx();
			var key = { id: 'unitidentityoutkey', key: 'unitidentityoutkeysecret', title: 'Identity Output Test', active: 1,
				privileges: { edit_events: 1, run_events: 1 } };
			var event = {
				id: 'unitidentityoutput', title: 'Identity Output Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: "#!/bin/sh\nsleep 30\n" },
				identity: { audience: 'https://example.com/my-audience' }
			};
			var admin_hook = 'http://127.0.0.1:9/admin-hook';

			c.storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event created" );
					api( 'run_event', { id: event.id }, function(err, data) {
						var job_id = data.ids[0];
						var cases = [
							{ name: 'update_job', params: { id: job_id, api_key: key.key, web_hook: 'http://127.0.0.1:9/hook' }, denied: true },
							{ name: 'update_job', params: { id: job_id, api_key: key.key, notify_success: 'someone@example.com' }, denied: true },
							{ name: 'update_job', params: { id: job_id, api_key: key.key, notify_fail: 'someone@example.com' }, denied: true },
							{ name: 'update_job', params: { id: job_id, api_key: key.key, chain: event.id }, denied: true },
							{ name: 'update_job', params: { id: job_id, api_key: key.key, chain_error: event.id }, denied: true },
							{ name: 'update_jobs', params: { event: event.id, api_key: key.key, updates: { notify_fail: 'someone@example.com', timeout: 90 } }, denied: true },
							{ name: 'update_jobs', params: { event: event.id, api_key: key.key, updates: { chain: event.id } }, denied: true },
							{ name: 'update_job', params: { id: job_id, api_key: key.key, timeout: 120 } },
							{ name: 'update_job', params: { id: job_id, web_hook: admin_hook } },
							{ name: 'update_job', params: { id: job_id, api_key: key.key, web_hook: admin_hook } }
						];
						var next = function(idx) {
							if (idx < cases.length) {
								var item = cases[idx];
								return api( item.name, Tools.copyHash(item.params, true), function(err, data) {
									test.ok( !err && (!!data.code == !!item.denied), item.name + " " + JSON.stringify(item.params) + ": " + (data.description || 'ok') );
									next(idx + 1);
								} );
							}
							var job = c.cronicle.findJob(job_id) || {};
							test.ok( !job.notify_success && !job.notify_fail, "Notifications were not added by a non-admin" );
							test.ok( !job.chain && !job.chain_error, "Chain reactions were not added by a non-admin" );
							test.ok( job.web_hook == admin_hook, "Admin set the web hook, and a non-admin may resend it unchanged" );
							test.ok( job.timeout == 120, "Non-admin can change other job settings" );

							api( 'abort_job', { id: job_id }, function(err, data) {
								waitJobStored( job_id, function() {
									c.storage.listFindDelete( 'global/api_keys', { id: key.id }, function() {
										api( 'delete_event', { id: event.id }, function() { test.done(); } );
									} );
								} );
							} );
						};
						poll( function() { return !!c.cronicle.findJob(job_id); }, function() { next(0); } );
					} );
				} );
			} );
		},

		function testIdentityDeepPrivilegeParams(test) {
			// too deeply nested params of an Event with an identity fail with an error, not the
			// master (a Plugin param that is an object is refused before it is compared)
			var c = ctx();
			var key = { id: 'unitdeepprivkey', key: 'unitdeepprivkeysecret', title: 'Deep Params Test', active: 1,
				privileges: { edit_events: 1 } };
			var script = "#!/bin/sh\necho hello\n";
			var event = {
				id: 'unitdeepprivparams', title: 'Deep Params Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: script, annotate: 0, json: 0 },
				identity: { audience: 'https://example.com/my-audience' }
			};
			// built as text, since serializing it on the deep stack of the test runner can overflow
			var request = function(levels) {
				var nested = '{"script":'.repeat(levels) + '"x"' + '}'.repeat(levels);
				return '{"id":"' + event.id + '","api_key":"' + key.key + '","params":{"script":' + nested + ',"annotate":0,"json":0}}';
			};
			var cases = [
				[ 5000, /Malformed Plugin parameter: script/ ],
				[ 50, /Malformed Plugin parameter: script/ ]
			];

			// Server debug mode also logs the request details, and serializing those may
			// overflow the stack on some Node versions (production does not run in it).
			var debug = c.server.debug;

			c.storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					c.server.debug = false;

					async.eachSeries( cases, function(item, callback) {
						var opts = { data: request(item[0]), headers: { 'Content-Type': 'application/json' } };
						c.request.post( c.api_url + '/app/update_event', opts, function(err, resp, data) {
							try { data = JSON.parse( data.toString() ); } catch (e) { data = null; }
							test.ok( !err && data && data.code && data.description.match(item[1]), "Params nested " + item[0] + " levels deep are rejected: " + (data && data.description) );
							test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (" + item[0] + " levels)" );
							callback();
						} );
					},
					function() {
						c.server.debug = debug;
						c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
							test.ok( saved && (saved.params.script == script), "Script was not changed" );
							api( 'delete_event', { id: event.id }, function() {
								c.storage.listFindDelete( 'global/api_keys', { id: key.id }, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityPartialUpdateKeepsCode(test) {
			// an update without plugin, params and target leaves them as saved, so a non-admin
			// can edit other fields of an Event with an identity after its Plugin has changed
			var c = ctx();
			var key = { id: 'unitpartialupdkey', key: 'unitpartialupdkeysecret', title: 'Partial Update Test', active: 1,
				privileges: { edit_events: 1 } };
			var script = "#!/bin/sh\necho hello\n";
			var plugin = { title: 'Partial Update Test', command: 'bin/shell-plugin.js', enabled: 1, uid: '' + process.getuid(), params: [
				{ id: 'script', type: 'textarea', title: 'Script', rows: 5, value: "#!/bin/sh\n" },
				{ id: 'mode', type: 'hidden', title: 'Mode', value: 'first' }
			] };
			var event = {
				id: 'unitidentitypartial', title: 'Partial Update Test', enabled: 1, category: 'general',
				target: 'maingrp', timing: false,
				params: { script: script, mode: 'first' },
				identity: { audience: 'https://example.com/my-audience' }
			};

			var finish = function() {
				api( 'delete_event', { id: event.id }, function() {
					api( 'delete_plugin', { id: event.plugin }, function() {
						c.storage.listFindDelete( 'global/api_keys', { id: key.id }, function() { test.done(); } );
					} );
				} );
			};

			c.storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				api( 'create_plugin', Tools.copyHash(plugin, true), function(err, data) {
					test.ok( data.code == 0, "Plugin created: " + (data.description || 'ok') );
					event.plugin = data.id;

					api( 'create_event', Tools.copyHash(event, true), function(err, data) {
						test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );

						// the admin adds a parameter and changes the default of the hidden one
						var params = plugin.params.concat([ { id: 'extra', type: 'text', title: 'Extra', size: 20, value: 'default' } ]);
						params[1] = Tools.mergeHashes( params[1], { value: 'second' } );
						api( 'update_plugin', { id: event.plugin, params: params }, function(err, data) {
							test.ok( data.code == 0, "Plugin changed: " + (data.description || 'ok') );

							// params rebuilt from the new Plugin definition differ from the saved ones
							var rebuilt = { id: event.id, api_key: key.key, notes: 'Rebuilt', plugin: event.plugin, target: event.target,
								params: { script: script, mode: 'second', extra: 'default' } };
							api( 'update_event', rebuilt, function(err, data) {
								test.ok( data.code && data.description.match(/Only administrators/), "Update with rebuilt params is refused: " + data.description );

								var partial = { id: event.id, api_key: key.key, notes: 'Changed', timing: { minutes: [5] } };
								api( 'update_event', partial, function(err, data) {
									test.ok( data.code == 0, "Update without plugin, params and target is allowed: " + (data.description || 'ok') );

									c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
										test.ok( saved && (saved.notes == 'Changed') && (saved.timing.minutes[0] == 5), "Other fields were changed" );
										test.ok( saved && (IdentityToken.stableStringify(saved.params) == IdentityToken.stableStringify(event.params)), "Params are unchanged: " + JSON.stringify(saved && saved.params) );
										test.ok( saved && (saved.plugin == event.plugin) && (saved.target == event.target), "Plugin and target are unchanged" );
										test.ok( saved && IdentityToken.isSameIdentity(saved.identity, event.identity), "Identity is unchanged" );
										finish();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityChainParamsIgnored(test) {
			// a chained source job cannot change what runs with the target's identity
			var c = ctx();
			var base = { enabled: 1, category: 'general', target: 'maingrp', plugin: 'shellplug', timing: false };
			var source = Tools.mergeHashes( base, { id: 'unitidentitychainsrc', title: 'Identity Chain Source', params: { script: "#!/bin/sh\n", annotate: 0, json: 0 } } );
			var target = Tools.mergeHashes( base, {
				id: 'unitidentitychaintgt', title: 'Identity Chain Target',
				params: { script: "#!/bin/sh\necho hello\n", annotate: 0, json: 0 },
				identity: { audience: 'https://example.com/my-audience' }
			} );
			var old_job = {
				id: 'junitchainsrc', event: source.id, event_title: source.title, code: 0,
				chain_params: { script: "#!/bin/sh\necho injected\n", annotate: 1 },
				chain_data: { key: 'value' }
			};
			var original_launch = c.cronicle.launchOrQueueJob;
			var captured = null;

			// an event with an identity runs as a chain only when an administrator set the chain
			source.chain = target.id;
			api( 'create_event', Tools.copyHash(target, true), function(err, data) {
				test.ok( data.code == 0, "Target event created" );
				api( 'create_event', Tools.copyHash(source, true), function(err, data) {
					test.ok( data.code == 0, "Source event created" );
					c.cronicle.launchOrQueueJob = function(job, callback) { captured = job; callback(null, []); };
					c.cronicle.chainReaction( old_job, target.id );

					poll( function() { return !!captured; }, function() {
						c.cronicle.launchOrQueueJob = original_launch;
						test.ok( captured && captured.params.script.match(/hello/), "Chained script override is ignored" );
						test.ok( captured && (captured.params.annotate === 0), "Chained params override is ignored" );
						test.ok( captured && (captured.chain_data.key == 'value'), "Chain data still reaches the job" );
						api( 'delete_event', { id: source.id }, function() {
							api( 'delete_event', { id: target.id }, function() { test.done(); } );
						} );
					} );
				} );
			} );
		},

		function testIdentityQueuedSnapshotUsesSavedEvent(test) {
			// a run queued or rerun before the identity was added cannot bring its own code
			var c = ctx();
			var identity = { audience: 'https://example.com/my-audience' };
			var event = {
				id: 'unitidentityqueue', title: 'Identity Queue Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\necho saved\n", annotate: 0, json: 0 },
				identity: identity
			};
			var list_path = 'global/event_queue/' + event.id;
			var original_launch = c.cronicle.launchLocalJob;
			var captured = null;
			c.cronicle.launchLocalJob = function(job) { captured = job; };

			var dequeue = function(snapshot, callback) {
				captured = null;
				c.storage.listPush( list_path, snapshot, function(err) {
					test.ok( !err, "Snapshot queued" );
					c.cronicle.eventQueue[event.id] = 1;
					c.cronicle.checkEventQueues( [ event.id ], function() {
						if (captured) c.cronicle.removeJobIdentity( captured.id );
						callback();
					} );
				} );
			};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );

				// queued while the Event had no identity, with another script and target
				var stale = Tools.mergeHashes( Tools.copyHash(event, true), {
					target: 'unit-no-such-host', now: Tools.timeNow(true),
					params: { script: "#!/bin/sh\necho injected\n", annotate: 1, json: 0 }
				} );
				delete stale.identity;
				dequeue( stale, function() {
					test.ok( captured && IdentityToken.isSameIdentity(captured.identity, identity), "Queued run gets the saved identity" );
					test.ok( captured && captured.params.script.match(/saved/), "Queued run uses the saved script" );
					test.ok( captured && (captured.params.annotate === 0), "Queued run uses the saved params" );
					test.ok( captured && (captured.target == 'maingrp'), "Queued run uses the saved target" );

					// queued under the same identity, so its run overrides were already allowed
					var allowed = Tools.mergeHashes( Tools.copyHash(event, true), {
						now: Tools.timeNow(true), params: { script: "#!/bin/sh\necho saved\n", annotate: 1, json: 0 }
					} );
					dequeue( allowed, function() {
						test.ok( captured && (captured.params.annotate === 1), "Run overrides under the same identity are kept" );

						// a job interrupted by a shutdown before the identity was added
						captured = null;
						c.cronicle.runJobAgain({
							id: 'junitrerun', event: event.id, now: Tools.timeNow(true), source: 'Unit Test',
							params: { script: "#!/bin/sh\necho injected\n", annotate: 1, json: 0 }
						});
						poll( function() { return !!captured; }, function() {
							c.cronicle.launchLocalJob = original_launch;
							test.ok( captured && captured.identity && captured.params.script.match(/saved/), "Rerun uses the saved script" );
							test.ok( captured && (captured.params.annotate === 0), "Rerun uses the saved params" );
							if (captured) c.cronicle.removeJobIdentity( captured.id );
							delete c.cronicle.eventQueue[event.id];
							c.storage.listDelete( list_path, true, function() {
								api( 'delete_event', { id: event.id }, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityJobEventUpdates(test) {
			// a job launched before the identity was added cannot write its code or the
			// destinations of its output into the Event, and neither can a job that runs
			// with it: only administrators can
			var c = ctx();
			var config = c.server.config;
			var allow_updates = config.get('allow_event_updates_from_jobs');
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-identity-test-') );
			var identity = { audience: 'https://example.com/my-audience' };
			var key = { id: 'unitidentityupdkey', key: 'unitidentityupdkeysecret', title: 'Identity Update Test', active: 1,
				privileges: { edit_events: 1, run_events: 1 } };
			// where the output of a job would go, if a job could change it (nowhere real)
			var output = { web_hook: 'http://localhost:9/hook', notify_fail: 'someone@example.com', chain: 'unitidentitynochain' };
			var emit = function(script, notes) {
				// a script line that asks Cronicle to update the Event
				var update = { update_event: Tools.mergeHashes( output, { params: { script: script, annotate: 0, json: 1 }, notes: notes } ) };
				return "printf '%s\\n' '" + JSON.stringify(update) + "'\n";
			};
			var admin_script = "#!/bin/sh\n" + emit("#!/bin/sh\necho rewritten\n", 'From the same identity');
			var event = {
				id: 'unitidentityupdate', title: 'Identity Update Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 1, script: "#!/bin/sh\n" +
					"while [ ! -f '" + out_dir + "/go' ]; do sleep 0.1; done\n" +
					emit("#!/bin/sh\necho injected\n", 'From before the identity') }
			};
			var checkOutput = function(saved, label) {
				for (var key in output) test.ok( !saved[key], label + " cannot set " + key + ": " + saved[key] );
			};

			var getSaved = function(callback) {
				c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) { callback(saved || {}); } );
			};
			var runAndWaitForNotes = function(notes, callback) {
				api( 'run_event', { id: event.id }, function(err, data) {
					test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
					var saved = {};
					poll( function() {
						getSaved( function(item) { saved = item; } );
						return saved.notes == notes;
					}, function() { callback(saved); } );
				} );
			};
			var finish = function() {
				config.set( 'allow_event_updates_from_jobs', allow_updates );
				fs.rmSync( out_dir, { recursive: true, force: true } );
				c.storage.listFindDelete( 'global/api_keys', { id: key.id }, function() {
					api( 'delete_event', { id: output.chain }, function() {
						api( 'delete_event', { id: event.id }, function() { test.done(); } );
					} );
				} );
			};

			config.set( 'allow_event_updates_from_jobs', true );
			// a chain target must exist when a non-admin saves it (disabled, so that it never runs)
			var chain_target = { id: output.chain, title: 'Identity Update Chain Target', enabled: 0, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false, params: { annotate: 0, json: 0, script: "#!/bin/sh\n" } };
			api( 'create_event', chain_target, function(err, data) {
				test.ok( data.code == 0, "Chain target created: " + (data.description || 'ok') );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					api( 'run_event', { id: event.id }, function(err, data) {
						test.ok( data.code == 0, "Job launched without an identity" );
						var job_id = data.ids[0];

						// while it runs, an administrator reviews the script and adds an identity
						api( 'update_event', { id: event.id, identity: identity, params: { script: admin_script, annotate: 0, json: 1 } }, function(err, data) {
							test.ok( data.code == 0, "Admin added the identity: " + (data.description || 'ok') );
							fs.writeFileSync( out_dir + '/go', '' );

							waitJobStored( job_id, function(err, job) {
								test.ok( !err && (job.code == 0), "Job completed: " + ((job && job.description) || '') );
								var saved = {};
								poll( function() {
									getSaved( function(item) { saved = item; } );
									return saved.notes == 'From before the identity';
								}, function() {
									test.ok( saved.notes == 'From before the identity', "Other fields of the update are applied" );
									test.ok( saved.params && (saved.params.script == admin_script), "Script from before the identity is ignored" );
									test.ok( IdentityToken.isSameIdentity(saved.identity, identity), "Identity is kept" );
									checkOutput( saved, "Job from before the identity" );

									// a job under the same identity runs the admin's code, which may not rewrite itself
									runAndWaitForNotes( 'From the same identity', function(saved) {
										test.ok( saved.params && (saved.params.script == admin_script), "Job under the same identity cannot update the script" );
										test.ok( IdentityToken.isSameIdentity(saved.identity, identity), "Identity is still kept" );
										checkOutput( saved, "Job under the same identity" );

										// an update_event saved with the Event was not sent by the job
										c.storage.listUnshift( 'global/api_keys', key, function(err) {
											test.ok( !err, "API key created" );
											var nested = { params: { script: "#!/bin/sh\necho injected\n", annotate: 0, json: 1 }, notes: 'From the saved update' };
											api( 'update_event', { id: event.id, api_key: key.key, update_event: nested }, function(err, data) {
												test.ok( data.code == 0, "Non-admin saved an update_event: " + (data.description || 'ok') );
												runAndWaitForNotes( 'From the saved update', function(saved) {
													test.ok( saved.params && (saved.params.script == admin_script), "Saved update_event cannot change the script" );
													
													// without the option, a job only applies the update_event saved with the
													// Event, which a non-admin may set before the identity is added
													config.set( 'allow_event_updates_from_jobs', false );
													fs.unlinkSync( out_dir + '/go' );
													api( 'update_event', { id: event.id, identity: false, params: event.params, update_event: {} }, function(err, data) {
														test.ok( data.code == 0, "Admin removed the identity: " + (data.description || 'ok') );
														var nested = Tools.mergeHashes( output, { notes: 'From an update saved before the identity' } );
														api( 'update_event', { id: event.id, api_key: key.key, update_event: nested }, function(err, data) {
															test.ok( data.code == 0, "Non-admin saved an update_event without an identity: " + (data.description || 'ok') );
															api( 'run_event', { id: event.id, api_key: key.key }, function(err, data) {
																test.ok( data.code == 0, "Non-admin launched a job without an identity: " + (data.description || 'ok') );
																var job_id = data.ids[0];
																api( 'update_event', { id: event.id, identity: identity }, function(err, data) {
																	test.ok( data.code == 0, "Admin added the identity again: " + (data.description || 'ok') );
																	fs.writeFileSync( out_dir + '/go', '' );
																	waitJobStored( job_id, function(err, job) {
																		test.ok( !err && (job.code == 0), "Job completed: " + ((job && job.description) || '') );
																		var saved = {};
																		poll( function() {
																			getSaved( function(item) { saved = item; } );
																			return saved.notes == nested.notes;
																		}, function() {
																			test.ok( saved.notes == nested.notes, "Other fields of the saved update are applied" );
																			test.ok( IdentityToken.isSameIdentity(saved.identity, identity), "Identity is kept" );
																			checkOutput( saved, "Saved update_event from before the identity" );
																			finish();
																		} );
																	} );
																} );
															} );
														} );
													} );
												} );
											} );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} ); // chain target
		},
		function testIdentityScalarEventUpdate(test) {
			// update_event that is not an object is rejected, and never reaches the Event
			var c = ctx();
			var config = c.server.config;
			var allow_updates = config.get('allow_event_updates_from_jobs');
			var event = {
				id: 'unitscalarupdate', title: 'Scalar Update Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false, notes: 'Unchanged',
				params: { annotate: 0, json: 1, script: "#!/bin/sh\nprintf '%s\\n' '{\"update_event\":1}'\n" }
			};
			var recovered_id = 'junitscalarrecover';

			var runAndWait = function(label, callback) {
				api( 'run_event', { id: event.id }, function(err, data) {
					test.ok( data.code == 0, "Job launched (" + label + "): " + (data.description || 'ok') );
					waitJobStored( data.ids ? data.ids[0] : '', function(err, job) {
						test.ok( !err && (job.code == 0), "Job completed (" + label + "): " + ((job && job.description) || err) );
						callback();
					} );
				} );
			};
			var checkSaved = function(label, callback) {
				c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
					test.ok( saved && (saved.notes == 'Unchanged') && (saved.params.script == event.params.script), "Event is unchanged (" + label + ")" );
					test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (" + label + ")" );
					callback();
				} );
			};

			api( 'create_event', Tools.mergeHashes(event, { id: 'unitscalarupdatedenied', update_event: 1 }), function(err, data) {
				test.ok( data.code && data.description.match(/update_event/), "Scalar update_event is rejected on create: " + data.description );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					api( 'update_event', { id: event.id, update_event: 'x' }, function(err, data) {
						test.ok( data.code && data.description.match(/update_event/), "Scalar update_event is rejected on update: " + data.description );

						// a job may still print one
						config.set( 'allow_event_updates_from_jobs', true );
						runAndWait( 'job output', function() {
							config.set( 'allow_event_updates_from_jobs', allow_updates );
							checkSaved( 'job output', function() {

								// and Events saved before this check may hold one
								c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { update_event: 1 }, function(err) {
									test.ok( !err, "Scalar update_event saved directly" );
									runAndWait( 'saved value', function() {
										checkSaved( 'saved value', function() {

											// a job that died with the master is finished again at startup
											fs.writeFileSync( path.join(config.get('log_dir'), 'jobs', recovered_id + '.json'), JSON.stringify({
												id: recovered_id, event: event.id, event_title: event.title, category: 'general', plugin: 'shellplug',
												hostname: c.server.hostname, time_start: Tools.timeNow(), update_event: 1
											}) );
											c.cronicle.recoveredJobLogs = false;
											c.cronicle.recoverJobLogs();
											waitJobStored( recovered_id, function(err, job) {
												test.ok( !err && job.description.match(/shut down unexpectedly/), "Dead job is recovered: " + ((job && job.description) || err) );
												checkSaved( 'recovered job', function() {
													api( 'delete_event', { id: event.id }, function() { test.done(); } );
												} );
											} );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityNestedEventUpdate(test) {
			// fields of update_event pass the Event rules, so a lookup ID cannot become
			// an object that listFind treats as a matcher and crashes the master on
			var c = ctx();
			var config = c.server.config;
			var allow_updates = config.get('allow_event_updates_from_jobs');
			var keys = [ 'plugin', 'target', 'category' ];
			var event = {
				id: 'unitnestedupdate', title: 'Nested Update Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false, notes: 'Unchanged',
				params: { annotate: 0, json: 1, script: "#!/bin/sh\nprintf '%s\\n' '" +
					JSON.stringify({ update_event: { plugin: { test: 1 }, notes: 'Changed' } }) + "'\n" }
			};
			var matcher = function(key) {
				var update = {};
				update[key] = { test: 1 };
				return update;
			};
			var checkAlive = function(label) {
				test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (" + label + ")" );
			};
			var runAndWait = function(label, callback) {
				api( 'run_event', { id: event.id }, function(err, data) {
					test.ok( data.code == 0, "Job launched (" + label + "): " + (data.description || 'ok') );
					waitJobStored( data.ids ? data.ids[0] : '', function(err, job) {
						test.ok( !err && (job.code == 0), "Job completed (" + label + "): " + ((job && job.description) || err) );
						callback();
					} );
				} );
			};
			var finish = function() {
				config.set( 'allow_event_updates_from_jobs', allow_updates );
				api( 'delete_event', { id: event.id }, function() { test.done(); } );
			};

			api( 'create_event', Tools.mergeHashes(event, { id: 'unitnestedupdatedenied', update_event: matcher('plugin') }), function(err, data) {
				test.ok( data.code && data.description.match(/plugin/), "Nested plugin object is rejected on create: " + data.description );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );

					async.eachSeries( keys, function(key, callback) {
						api( 'update_event', { id: event.id, update_event: matcher(key) }, function(err, data) {
							test.ok( data.code && data.description.match(key), "Nested " + key + " object is rejected on update: " + data.description );
							callback();
						} );
					},
					function() {
						// a job may still print one, and the next launch reads the saved Event
						config.set( 'allow_event_updates_from_jobs', true );
						runAndWait( 'job output', function() {
							runAndWait( 'after job output', function() {
								c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
									test.ok( saved && (saved.plugin == 'shellplug') && (saved.notes == 'Unchanged'), "Invalid update from the job is ignored" );
									checkAlive( 'job output' );

									// Events saved by older versions may hold one, and the scheduler
									// launches them again after every restart
									async.eachSeries( keys, function(key, callback) {
										c.storage.listFindUpdate( 'global/schedule', { id: event.id }, matcher(key), function(err) {
											test.ok( !err, "Nested " + key + " object saved directly" );
											api( 'run_event', { id: event.id }, function(err, data) {
												test.ok( data.code && data.description.match(/Malformed event parameter/), "Launch is refused (" + key + "): " + data.description );
												checkAlive( 'saved ' + key );
												c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { plugin: event.plugin, target: event.target, category: event.category }, callback );
											} );
										} );
									}, finish );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityDeepEventUpdate(test) {
			// update_event is checked one level deep only, so a deeply nested request
			// cannot overflow the stack before any session check, and a job cannot
			// nest one either
			var c = ctx();
			var config = c.server.config;
			var allow_updates = config.get('allow_event_updates_from_jobs');
			// built as text, since serializing it on the deep stack of the test runner can overflow
			var deep = '{"update_event":'.repeat(5000) + '{}' + '}'.repeat(5000);
			var event = {
				id: 'unitdeepupdate', title: 'Deep Update Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false, notes: 'Unchanged',
				params: { annotate: 0, json: 1, script: "#!/bin/sh\nprintf '%s\\n' '" +
					JSON.stringify({ update_event: { notes: 'Changed', update_event: { enabled: 0 } } }) + "'\n" }
			};
			var checkAlive = function(label) {
				test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (" + label + ")" );
			};
			var withDeepUpdate = function(params) {
				return JSON.stringify(params).replace(/\}$/, ',"update_event":' + deep + '}');
			};
			var requests = [
				[ 'run_event', withDeepUpdate({ id: event.id }) ],
				[ 'create_event', withDeepUpdate(Tools.mergeHashes(event, { id: 'unitdeepupdatedenied' })) ],
				[ 'update_event', withDeepUpdate({ id: event.id }) ]
			];

			// Server debug mode also logs the request details, and serializing those may
			// overflow the stack on some Node versions (production does not run in it).
			var debug = c.server.debug;
			c.server.debug = false;

			async.eachSeries( requests, function(request, callback) {
				// no session or API Key
				var opts = { data: request[1], headers: { 'Content-Type': 'application/json' } };
				c.request.post( c.api_url + '/app/' + request[0], opts, function(err, resp, data) {
					try { data = JSON.parse( data.toString() ); } catch (e) { data = null; }
					test.ok( !err && data && data.code && data.description.match(/cannot be nested/), "Deep update is rejected (" + request[0] + "): " + (data && data.description) );
					checkAlive( request[0] );
					callback();
				} );
			},
			function() {
				c.server.debug = debug;
				api( 'update_event', { id: event.id, update_event: { notes: 'Nested', update_event: { enabled: 0 } } }, function(err, data) {
					test.ok( data.code && data.description.match(/cannot be nested/), "One nested update is rejected too: " + data.description );

					api( 'create_event', Tools.copyHash(event, true), function(err, data) {
						test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
						config.set( 'allow_event_updates_from_jobs', true );

						api( 'run_event', { id: event.id }, function(err, data) {
							test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
							waitJobStored( data.ids ? data.ids[0] : '', function(err, job) {
								config.set( 'allow_event_updates_from_jobs', allow_updates );
								test.ok( !err && (job.code == 0), "Job completed: " + ((job && job.description) || err) );
								c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
									test.ok( saved && (saved.notes == 'Unchanged') && !saved.update_event, "Nested update from the job is ignored" );
									api( 'delete_event', { id: event.id }, function() { test.done(); } );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityMalformedProviderRequests(test) {
			// identity values are checked before any session check, so a provider of
			// any type is rejected with an error, without a session or API Key
			var c = ctx();
			var event = {
				id: 'unitbadprovider', title: 'Bad Provider Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false
			};
			var requests = [];
			BAD_PROVIDERS.forEach( function(provider) {
				var identity = { provider: provider, audience: 'x' };
				requests.push( [ 'run_event', { id: event.id, identity: identity } ] );
				requests.push( [ 'create_event', Tools.mergeHashes(event, { identity: identity }) ] );
				requests.push( [ 'update_event', { id: event.id, identity: identity } ] );
			} );

			async.eachSeries( requests, function(request, callback) {
				c.request.json( c.api_url + '/app/' + request[0], request[1], function(err, resp, data) {
					var label = request[0] + " " + JSON.stringify(request[1].identity);
					test.ok( !err && data && data.code && data.description.match(/provider \(must be string\)|Unknown identity provider/), "Request is rejected (" + label + "): " + (data && data.description) );
					test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (" + label + ")" );
					callback();
				} );
			}, function() { test.done(); } );
		},

		function testIdentityLaunchMalformedEvent(test) {
			// a launch checks every value it looks up before the first lookup, also for
			// an Event deleted since the snapshot was taken (older versions saved these unchecked)
			var c = ctx();
			var snapshots = [
				[ { id: { test: 1 }, title: 'Malformed ID', category: 'general', target: 'maingrp', plugin: 'shellplug' }, /Malformed event parameter: id/ ],
				[ { id: 'unitlaunchdeleted', title: 'Deleted Event', category: { test: 1 }, target: { test: 1 }, plugin: { test: 1 } }, /Event not found/ ]
			];

			async.eachSeries( snapshots, function(snapshot, callback) {
				c.cronicle.launchJob( snapshot[0], function(err) {
					test.ok( err && err.message.match(snapshot[1]), "Launch is refused: " + (err && err.message) );
					test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (" + snapshot[0].title + ")" );
					callback();
				} );
			}, function() { test.done(); } );
		},

		function testIdentityLaunchUsesComparedIdentity(test) {
			// an identity added while the launch reads other records does not reach older code
			changeIdentityDuringLaunch( test, null, { audience: 'https://example.com/my-audience' } );
		},

		function testIdentityLaunchKeepsComparedIdentity(test) {
			// neither does an identity that replaces another one
			changeIdentityDuringLaunch( test, { audience: 'https://example.com/my-audience' }, { audience: 'https://example.com/other-audience' } );
		},

		function testIdentityMalformedSavedIdentity(test) {
			// an identity saved before validation existed fails the launch instead of the
			// master, and neither job-driven updates nor non-admins can change what would run with it
			var c = ctx();
			var key = { id: 'unitmalformedkey', key: 'unitmalformedkeysecret', title: 'Malformed Identity Test', active: 1,
				privileges: { edit_events: 1 } };
			var script = "#!/bin/sh\necho hello\n";
			var event = {
				id: 'unitidentitymalformed', title: 'Malformed Identity Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: script, annotate: 0, json: 0 }
			};
			var identities = [ { provider: 'other', audience: 'x' } ].concat( BAD_PROVIDERS.map( function(provider) {
				return { provider: provider, audience: 'x' };
			} ) );
			var job_identities = [ null, { audience: 'https://example.com/my-audience' } ];
			var original_launch = c.cronicle.launchLocalJob;
			var original_update = c.cronicle.updateClientData;
			var updates = 0;
			var count = 0;

			var updateFromJob = function(identity, job_identity, callback) {
				// a job launched with the given identity (or none) changes the script and the notes
				var notes = 'Updated ' + (++count);
				var job = { id: 'junitmalformed' + count, event: event.id, event_title: event.title,
					update_event: { notes: notes, params: { script: "#!/bin/sh\necho changed\n", annotate: 0, json: 0 } } };
				if (job_identity) job.identity = job_identity;
				var label = JSON.stringify(identity) + " (job " + (job_identity ? 'with' : 'without') + " an identity)";
				var before = updates;

				c.cronicle.updateEventFromJob( job );
				poll( function() { return updates > before; }, function() {
					c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
						test.ok( saved && (saved.notes == notes), "Job updated other fields: " + label );
						test.ok( saved && (saved.params.script == script), "Job did not change the script: " + label );
						test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (update " + label + ")" );
						callback();
					} );
				} );
			};

			var updateFromUser = function(identity, callback) {
				// a user who may edit events changes the script, the plugin or the target
				var label = JSON.stringify(identity);
				var changes = [
					{ params: { script: "#!/bin/sh\necho changed\n", annotate: 0, json: 0 } },
					{ plugin: 'testplug' },
					{ target: c.server.hostname }
				];
				async.eachSeries( changes, function(change, callback) {
					var params = Tools.mergeHashes( { id: event.id, api_key: key.key }, change );
					api( 'update_event', params, function(err, data) {
						test.ok( data.code && data.description.match(/Only administrators/), "Non-admin update " + JSON.stringify(change) + " is refused: " + label + ": " + data.description );
						callback();
					} );
				},
				function() {
					c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
						test.ok( saved && (saved.params.script == script) && (saved.plugin == event.plugin) && (saved.target == event.target), "Non-admin did not change the script, plugin or target: " + label );
						callback();
					} );
				} );
			};

			c.storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					c.cronicle.updateClientData = function() {
						updates++;
						return original_update.apply( this, arguments );
					};

					async.eachSeries( identities, function(identity, callback) {
						var label = JSON.stringify(identity);
						var captured = null;
						c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { identity: identity }, function(err) {
							test.ok( !err, "Malformed identity saved directly: " + label );
							c.cronicle.launchLocalJob = function(job) { captured = job; };
							api( 'run_event', { id: event.id }, function(err, data) {
								c.cronicle.launchLocalJob = original_launch;
								test.ok( data.code && data.description.match(/Invalid workload identity/), "Launch is refused: " + label + ": " + data.description );
								test.ok( !captured, "No job was started: " + label );
								test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (launch " + label + ")" );
								async.eachSeries( job_identities, function(job_identity, callback) {
									updateFromJob( identity, job_identity, callback );
								},
								function() {
									updateFromUser( identity, callback );
								} );
							} );
						} );
					},
					function() {
						c.cronicle.updateClientData = original_update;
						api( 'delete_event', { id: event.id }, function() {
							c.storage.listFindDelete( 'global/api_keys', { id: key.id }, function() { test.done(); } );
						} );
					} );
				} );
			} );
		},

		function testIdentityRequiresSeparateUser(test) {
			// An Event gets an identity only with a Plugin that runs its jobs as a user other
			// than the daemon's, given by name or number, or a value equal to its number that
			// launchLocalJob runs as the daemon (such as "1000.0").  A name unknown on the
			// primary may exist on other servers.  A Plugin used by such Events cannot be moved back.
			var c = ctx();
			var stub = c.cronicle.getDaemonUid;
			delete c.cronicle.getDaemonUid; // the real user, see setUp
			var daemon = Tools.getpwnam( process.getuid(), true );
			var identity = { audience: 'https://example.com/my-audience' };
			var denied = /cannot run as the user that Cronice runs as/;
			var uids = {
				empty: '', number: '' + process.getuid(), name: daemon ? daemon.username : '',
				other: (process.getuid() === 0) ? '1' : '0', unknown: 'no-such-unit-user', decimal: process.getuid() + '.0'
			};
			var plugins = {};
			var base = { enabled: 1, category: 'general', target: 'maingrp', timing: false, params: { script: "#!/bin/sh\n" } };
			var event = function(id, plugin, with_identity) {
				return Tools.mergeHashes( base, { id: id, title: 'Identity User ' + id, plugin: plugins[plugin], identity: with_identity ? identity : false } );
			};

			var steps = [
				// saving an identity
				[ 'create_event', function() { return event('unituidempty', 'empty', true); }, denied ],
				[ 'create_event', function() { return event('unituidnumber', 'number', true); }, denied ],
				[ 'create_event', function() { return event('unituidname', 'name', true); }, denied ],
				[ 'create_event', function() { return event('unituiddecimal', 'decimal', true); }, denied ],
				[ 'create_event', function() { return event('unituidother', 'other', true); } ],
				[ 'create_event', function() { return event('unituidunknown', 'unknown', true); } ],
				[ 'create_event', function() { return event('unituidplain', 'empty', false); } ],
				[ 'update_event', function() { return { id: 'unituidplain', identity: identity }; }, denied ],
				[ 'update_event', function() { return { id: 'unituidother', plugin: plugins.number }; }, denied ],
				[ 'update_event', function() { return { id: 'unituidother', plugin: plugins.empty, identity: false }; } ],
				[ 'update_event', function() { return { id: 'unituidother', plugin: plugins.other, identity: identity }; } ],
				
				// moving a Plugin used by an Event with an identity to the daemon's user
				[ 'update_plugin', function() { return { id: plugins.other, uid: uids.empty }; }, /Identity User unituidother \(unituidother\)/ ],
				[ 'update_plugin', function() { return { id: plugins.other, uid: uids.number }; }, denied ],
				[ 'update_plugin', function() { return { id: plugins.other, uid: uids.decimal }; }, denied ],
				[ 'update_plugin', function() { return { id: plugins.other, title: 'Renamed', uid: uids.name }; }, denied ],
				[ 'update_plugin', function() { return { id: plugins.other, uid: 'no-such-other-user' }; } ],
				[ 'update_plugin', function() { return { id: plugins.empty, uid: uids.number }; } ],
				[ 'update_plugin', function() { return { id: plugins.empty, uid: uids.empty }; } ],
				
				// an Event saved with an identity before, on a Plugin that runs as the daemon's user,
				// can still be edited and disabled, but not get another identity or Plugin
				[ function(callback) {
					c.storage.listFindUpdate( 'global/schedule', { id: 'unituidplain' }, { identity: identity }, callback );
				} ],
				[ 'update_event', function() { return Tools.mergeHashes( event('unituidplain', 'empty', true), { title: 'Renamed', enabled: 0 } ); } ],
				[ 'update_event', function() { return { id: 'unituidplain', identity: { audience: 'https://example.com/other-audience' } }; }, denied ],
				[ 'update_event', function() { return { id: 'unituidplain', plugin: plugins.number }; }, denied ],
				[ 'update_plugin', function() { return { id: plugins.empty, title: 'Renamed', uid: uids.empty }; } ],
				[ 'update_event', function() { return { id: 'unituidplain', identity: false }; } ]
			];

			var finish = function() {
				c.cronicle.getDaemonUid = stub;
				async.eachSeries( [ 'unituidother', 'unituidunknown', 'unituidplain', 'unituidempty', 'unituidnumber', 'unituidname', 'unituiddecimal' ], function(id, callback) {
					api( 'delete_event', { id: id }, function() { callback(); } );
				}, function() {
					async.eachSeries( Object.keys(plugins), function(key, callback) {
						api( 'delete_plugin', { id: plugins[key] }, function() { callback(); } );
					}, function() { test.done(); } );
				} );
			};

			test.ok( c.cronicle.getDaemonUid() === process.getuid(), "Daemon user is the user of the process" );
			async.eachSeries( Object.keys(uids), function(key, callback) {
				var plugin = { title: 'Identity User ' + key, command: 'bin/shell-plugin.js', enabled: 1, uid: uids[key],
					params: [ { id: 'script', type: 'textarea', title: 'Script', rows: 5, value: "#!/bin/sh\n" } ] };
				api( 'create_plugin', plugin, function(err, data) {
					test.ok( data.code == 0, "Plugin created: " + key + ": " + (data.description || 'ok') );
					plugins[key] = data.id;
					callback();
				} );
			}, function() {
				async.eachSeries( steps, function(step, callback) {
					if (typeof(step[0]) == 'function') return step[0]( function(err) {
						test.ok( !err, "Event saved directly" );
						callback();
					} );
					// without the user's name, the case by name is the case by number
					var params = step[1]();
					if (!daemon && (JSON.stringify(params).indexOf(plugins.name) > -1)) return callback();
					api( step[0], params, function(err, data) {
						var label = step[0] + " " + JSON.stringify(params);
						if (step[2]) test.ok( data.code && step[2].test(data.description), "Denied: " + label + ": " + data.description );
						else test.ok( data.code == 0, "Allowed: " + label + ": " + (data.description || 'ok') );
						callback();
					} );
				}, finish );
			} );
		},

		function testIdentityUserIsolation(test) {
			// A user that runs jobs with an identity runs no other jobs, as they could read
			// the tokens: not through the same Plugin, nor through another Plugin with the
			// same user.  This applies to administrators too, and is checked again at launch.
			// These users do not exist, so no job runs.
			var c = ctx();
			var stubs = { getDaemonUid: c.cronicle.getDaemonUid, getIdentityUsers: c.cronicle.getIdentityUsers };
			delete c.cronicle.getDaemonUid; // the real methods, see setUp
			delete c.cronicle.getIdentityUsers;
			var key = { id: 'unituserisolkey', key: 'unituserisolkeysecret', title: 'User Isolation Test', active: 1,
				privileges: { create_events: 1, edit_events: 1, run_events: 1, delete_events: 1 } };
			var identity = { audience: 'https://example.com/my-audience' };
			var shared = /Jobs with and without a workload identity cannot run as the same user/;
			var plugins = {};
			var uids = { a: 'no-such-unit-user-a', b: 'no-such-unit-user-a', c: 'no-such-unit-user-c', d: 'no-such-unit-user-d' };
			var event = function(id, plugin, with_identity, api_key) {
				var params = { id: id, title: 'User Isolation ' + id, enabled: 1, category: 'general', target: 'maingrp', timing: false,
					plugin: plugins[plugin], params: { script: "#!/bin/sh\n" }, identity: with_identity ? identity : false };
				if (api_key) params.api_key = key.key;
				return params;
			};
			var lists = function(pattern) {
				// the error names the events or jobs that share the user
				return { test: function(text) { return shared.test(text) && pattern.test(text); } };
			};

			var steps = [
				[ 'create_event', function() { return event('unitisolid', 'a', true); } ],
				[ 'create_event', function() { return event('unitisoladmin', 'a', false); }, lists(/User Isolation unitisolid \(unitisolid\)/) ],
				[ 'create_event', function() { return event('unitisolsame', 'b', false, true); }, lists(/unitisolid/) ],
				[ 'create_event', function() { return event('unitisolplain', 'c', false, true); } ],
				[ 'update_event', function() { return { id: 'unitisolplain', plugin: plugins.b, api_key: key.key }; }, lists(/unitisolid/) ],
				[ 'update_event', function() { return { id: 'unitisolplain', notes: 'Changed', api_key: key.key }; } ],
				[ 'update_event', function() { return { id: 'unitisolplain', identity: identity }; } ],
				[ 'update_event', function() { return { id: 'unitisolplain', identity: false }; } ],
				[ 'create_event', function() { return event('unitisolidc', 'c', true); }, lists(/unitisolplain/) ],
				[ 'update_event', function() { return { id: 'unitisolid', plugin: plugins.c }; }, lists(/unitisolplain/) ],
				[ 'update_plugin', function() { return { id: plugins.c, uid: uids.a }; }, { test: function(text) { return /cannot run as the same user/.test(text) && /unitisolid\b/.test(text); } } ],
				[ 'update_plugin', function() { return { id: plugins.a, uid: uids.c }; }, { test: function(text) { return /cannot run as the same user/.test(text) && /unitisolplain/.test(text); } } ],
				[ 'update_plugin', function() { return { id: plugins.a, title: 'Renamed', uid: uids.a }; } ],
				[ 'update_plugin', function() { return { id: plugins.d, uid: uids.c }; } ],
				[ 'update_plugin', function() { return { id: plugins.d, uid: uids.d }; } ],
				
				// saved before, or by a race: neither job starts
				[ function(callback) {
					c.storage.listUnshift( 'global/schedule', Tools.mergeHashes( event('unitisolsaved', 'b', false), { id: 'unitisolsaved' } ), callback );
				} ],
				[ 'run_event', function() { return { id: 'unitisolsaved', api_key: key.key }; }, lists(/these with an identity: User Isolation unitisolid/) ],
				[ 'run_event', function() { return { id: 'unitisolid' }; }, lists(/these without an identity: User Isolation unitisolsaved/) ],
				[ 'delete_event', function() { return { id: 'unitisolsaved' }; } ],
				
				// an active job counts as well, until it is gone
				[ function(callback) {
					c.cronicle.activeJobs.junitisolrunning = { id: 'junitisolrunning', event: 'unitisolother', event_title: 'Other', uid: uids.d, hostname: c.server.hostname };
					c.cronicle.getIdentityUsers( function(err, users) {
						delete c.cronicle.activeJobs.junitisolrunning;
						var user = users && users[ c.cronicle.getUserKey(uids.d) ];
						test.ok( user && (user.other.length == 1) && (user.other[0].id == 'junitisolrunning'), "Active job is a job without an identity of its user" );
						var plugin = { title: 'Isolation d', uid: uids.d };
						test.ok( lists(/running job junitisolrunning of Other/).test( c.cronicle.getIdentityUserConflict(users, plugin, { id: 'unitisolnew', identity: identity }) ), "Active job blocks an identity" );
						test.ok( !c.cronicle.getIdentityUserConflict(users, plugin, { id: 'unitisolnew', identity: false }), "Active job does not block other jobs" );
						callback(err);
					} );
				} ],
				
				// so does a pending job (stagger or retry delay), which is not active yet
				[ function(callback) {
					c.cronicle.internalQueue.junitisolpending = { action: 'launchLocalJob', id: 'junitisolpending', event: 'unitisolother',
						event_title: 'Other', uid: uids.d, when: Tools.timeNow() + 3600 };
					callback();
				} ],
				[ 'create_event', function() { return event('unitisolpend', 'd', true); }, lists(/running job junitisolpending of Other/) ],
				[ function(callback) {
					delete c.cronicle.internalQueue.junitisolpending;
					callback();
				} ],
				
				// a running job of the event itself is in the way until it ends
				[ function(callback) {
					c.cronicle.activeJobs.junitisolown = { id: 'junitisolown', event: 'unitisolid', event_title: 'User Isolation unitisolid',
						uid: uids.a, identity: identity, hostname: c.server.hostname };
					callback();
				} ],
				[ 'update_event', function() { return { id: 'unitisolid', identity: false }; },
					lists(/these with an identity: running job junitisolown of User Isolation unitisolid \(junitisolown\)\. Abort the running jobs of this event, or wait for them to finish, and try again\.$/) ],
				[ function(callback) {
					delete c.cronicle.activeJobs.junitisolown;
					callback();
				} ]
			];

			var finish = function() {
				async.eachSeries( [ 'unitisolid', 'unitisoladmin', 'unitisolsame', 'unitisolplain', 'unitisolidc', 'unitisolsaved', 'unitisolpend' ], function(id, callback) {
					api( 'delete_event', { id: id }, function() { callback(); } );
				}, function() {
					async.eachSeries( Object.keys(plugins), function(name, callback) {
						api( 'delete_plugin', { id: plugins[name] }, function() { callback(); } );
					}, function() {
						Tools.mergeHashInto( c.cronicle, stubs );
						c.storage.listFindDelete( 'global/api_keys', { id: key.id }, function() { test.done(); } );
					} );
				} );
			};

			c.storage.listUnshift( 'global/api_keys', key, function(err) {
				test.ok( !err, "API key created" );
				async.eachSeries( Object.keys(uids), function(name, callback) {
					var plugin = { title: 'Isolation ' + name, command: 'bin/shell-plugin.js', enabled: 1, uid: uids[name],
						params: [ { id: 'script', type: 'textarea', title: 'Script', rows: 5, value: "#!/bin/sh\n" } ] };
					api( 'create_plugin', plugin, function(err, data) {
						test.ok( data.code == 0, "Plugin created: " + name + ": " + (data.description || 'ok') );
						plugins[name] = data.id;
						callback();
					} );
				}, function() {
					async.eachSeries( steps, function(step, callback) {
						if (typeof(step[0]) == 'function') return step[0]( function(err) {
							test.ok( !err, "Direct step done: " + (err || 'ok') );
							callback();
						} );
						var params = step[1]();
						api( step[0], params, function(err, data) {
							var label = step[0] + " " + JSON.stringify(params);
							if (step[2]) test.ok( data.code && step[2].test(data.description), "Denied: " + label + ": " + data.description );
							else test.ok( data.code == 0, "Allowed: " + label + ": " + (data.description || 'ok') );
							callback();
						} );
					}, finish );
				} );
			} );
		},

		function testIdentityLaunchRefusesDaemonUser(test) {
			// The server that runs a job refuses an identity for a job that would run as the
			// daemon's user (its Plugin changed, or the server has other users), owned or
			// detached, before it writes any token file.
			var c = ctx();
			var stub = c.cronicle.getDaemonUid;
			var out_file = path.join( os.tmpdir(), 'cronicle-identity-uid-test-' + Tools.generateUniqueID(16) );
			var event = {
				id: 'unitidentitydaemonuser', title: 'Identity Daemon User Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: "#!/bin/sh\necho ran > '" + out_file + "'\n" },
				identity: { audience: 'https://example.com/my-audience' }
			};

			var run = function(label, callback) {
				api( 'run_event', { id: event.id }, function(err, data) {
					test.ok( data.code == 0, "Job launched: " + label + ": " + (data.description || 'ok') );
					var job_id = data.ids ? data.ids[0] : '';
					waitJobStored( job_id, function(err, job) {
						test.ok( !err && job, "Job completed: " + label );
						if (job) {
							test.ok( job.code && /^Workload Identity Error: Jobs with a workload identity cannot run as the user that Cronice runs as/.test(job.description), "Job failed: " + label + ": " + job.description );
							test.ok( job.description.indexOf("'Shell Script'") > -1, "Error names the Plugin: " + label );
						}
						test.ok( !fs.existsSync(out_file), "Job did not run: " + label );
						test.ok( !fs.existsSync( c.cronicle.getJobIdentityFiles(job_id).dir ), "No token files: " + label );
						test.ok( !c.cronicle.identityTokens[job_id], "Token is forgotten: " + label );
						callback();
					} );
				} );
			};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				delete c.cronicle.getDaemonUid; // the real user, as whom the Shell Plugin runs jobs
				run( 'owned', function() {
					api( 'update_event', { id: event.id, detached: 1 }, function(err, data) {
						test.ok( data.code == 0, "Event detached: " + (data.description || 'ok') );
						run( 'detached', function() {
							c.cronicle.getDaemonUid = stub;
							fs.rmSync( out_file, { force: true } );
							api( 'delete_event', { id: event.id }, function() { test.done(); } );
						} );
					} );
				} );
			} );
		},

		function testIdentityUsersLeaveOutDaemonUser(test) {
			// Jobs of the daemon's user never get an identity, so an Event with one saved
			// before on a Plugin without a user of its own (as after an upgrade) does not
			// keep the other Events of that Plugin from being saved or run.
			var c = ctx();
			var stubs = { getDaemonUid: c.cronicle.getDaemonUid, getIdentityUsers: c.cronicle.getIdentityUsers };
			delete c.cronicle.getDaemonUid; // the real methods, see setUp: the Shell Plugin runs jobs as the daemon's user
			delete c.cronicle.getIdentityUsers;
			var base = { enabled: 1, category: 'general', target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: "#!/bin/sh\necho hello\n" } };
			var saved = Tools.mergeHashes( base, { id: 'unitdaemonsaved', title: 'Daemon User Saved', identity: { audience: 'https://example.com/my-audience' } } );
			var plain = Tools.mergeHashes( base, { id: 'unitdaemonplain', title: 'Daemon User Plain' } );
			
			var finish = function() {
				Tools.mergeHashInto( c.cronicle, stubs );
				async.eachSeries( [ plain.id, saved.id ], function(id, callback) {
					api( 'delete_event', { id: id }, function() { callback(); } );
				}, function() { test.done(); } );
			};
			
			c.storage.listUnshift( 'global/schedule', Tools.copyHash(saved, true), function(err) {
				test.ok( !err, "Event with an identity saved directly" );
				c.cronicle.getIdentityUsers( function(err, users) {
					test.ok( !err && users && !users[ c.cronicle.getUserKey('') ], "The daemon's user is left out: " + JSON.stringify(users) );
					api( 'create_event', Tools.copyHash(plain, true), function(err, data) {
						test.ok( data.code == 0, "Event without an identity created: " + (data.description || 'ok') );
						api( 'run_event', { id: plain.id }, function(err, data) {
							test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
							waitJobStored( data.ids ? data.ids[0] : '', function(err, job) {
								test.ok( job && (job.code == 0), "Job ran: " + (job ? job.description || 'ok' : err) );
								finish();
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityUsersUnreadable(test) {
			// When the saved Events cannot be read, the users of jobs with an identity are
			// unknown, so no Event is saved, no job starts, and no job changes the Plugin of its Event.
			var c = ctx();
			var stub = c.cronicle.getIdentityUsers;
			delete c.cronicle.getIdentityUsers; // the real method, see setUp
			var listGet = c.storage.listGet;
			var original_update = c.cronicle.updateClientData;
			var updates = 0;
			var unreadable =/Could not read the users of other events and jobs/;
			var event = { id: 'unitusersunreadable', title: 'Users Unreadable', enabled: 1, category: 'general', target: 'maingrp',
				plugin: 'shellplug', timing: false, params: { annotate: 0, json: 0, script: "#!/bin/sh\necho hello\n" } };
			var steps = [
				[ 'create_event', Tools.mergeHashes( event, { id: 'unitusersunreadablenew', title: 'Users Unreadable New' } ), unreadable ],
				[ 'update_event', { id: event.id, title: 'Users Unreadable Changed' }, unreadable ],
				[ 'run_event', { id: event.id }, /Failed to launch event: Unit test storage failure/ ]
			];
			
			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				c.storage.listGet = function(key) {
					if (key == 'global/schedule') return arguments[3]( new Error("Unit test storage failure") );
					return listGet.apply( this, arguments );
				};
				async.eachSeries( steps, function(step, callback) {
					api( step[0], Tools.copyHash(step[1], true), function(err, data) {
						test.ok( data.code && step[2].test(data.description), "Denied: " + step[0] + ": " + data.description );
						callback();
					} );
				}, function() {
					// nor does a job move its Event to another Plugin
					c.cronicle.updateClientData = function() {
						updates++;
						return original_update.apply( this, arguments );
					};
					c.cronicle.updateEventFromJob( { id: 'junitusersunreadable', event: event.id, event_title: event.title, update_event: { plugin: 'testplug', notes: 'Updated' } } );
					poll( function() { return updates > 0; }, function() {
						c.cronicle.updateClientData = original_update;
						c.storage.listGet = listGet;
						c.cronicle.getIdentityUsers = stub;
						c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
							test.ok( saved && (saved.plugin == 'shellplug'), "Job did not change the plugin" );
							test.ok( saved && (saved.notes == 'Updated'), "Job updated other fields" );
							async.eachSeries( [ event.id, 'unitusersunreadablenew' ], function(id, callback) {
								api( 'delete_event', { id: id }, function() { callback(); } );
							}, function() { test.done(); } );
						} );
					} );
				} );
			} );
		},

		function testIdentityJobUpdateKeepsUsersSeparate(test) {
			// A job may not move its Event to a Plugin whose user runs jobs with an identity
			// either (see update_event).  The other fields of the update are applied.
			// These users do not exist, so no job runs.
			var c = ctx();
			var stub = c.cronicle.getIdentityUsers;
			delete c.cronicle.getIdentityUsers; // the real method, see setUp
			var original_update = c.cronicle.updateClientData;
			var updates = 0;
			var count = 0;
			var plugins = {};
			var uids = { identity: 'no-such-unit-user-jobid', plain: 'no-such-unit-user-jobplain', free: 'no-such-unit-user-jobfree' };
			var event = function(id, plugin, with_identity) {
				return { id: id, title: 'Job Update ' + id, enabled: 1, category: 'general', target: 'maingrp', timing: false,
					plugin: plugins[plugin], params: { script: "#!/bin/sh\n" }, identity: with_identity ? { audience: 'https://example.com/my-audience' } : false };
			};
			
			var updateFromJob = function(update, callback) {
				var before = updates;
				c.cronicle.updateEventFromJob( { id: 'junitjobupd' + (++count), event: 'unitjobupdplain', event_title: 'Job Update unitjobupdplain', update_event: update } );
				poll( function() { return updates > before; }, function() {
					c.storage.listFind( 'global/schedule', { id: 'unitjobupdplain' }, callback );
				} );
			};
			
			var finish = function() {
				c.cronicle.updateClientData = original_update;
				async.eachSeries( [ 'unitjobupdid', 'unitjobupdplain' ], function(id, callback) {
					api( 'delete_event', { id: id }, function() { callback(); } );
				}, function() {
					async.eachSeries( Object.keys(plugins), function(name, callback) {
						api( 'delete_plugin', { id: plugins[name] }, function() { callback(); } );
					}, function() {
						c.cronicle.getIdentityUsers = stub;
						test.done();
					} );
				} );
			};
			
			async.eachSeries( Object.keys(uids), function(name, callback) {
				var plugin = { title: 'Job Update ' + name, command: 'bin/shell-plugin.js', enabled: 1, uid: uids[name],
					params: [ { id: 'script', type: 'textarea', title: 'Script', rows: 5, value: "#!/bin/sh\n" } ] };
				api( 'create_plugin', plugin, function(err, data) {
					test.ok( data.code == 0, "Plugin created: " + name + ": " + (data.description || 'ok') );
					plugins[name] = data.id;
					callback();
				} );
			}, function() {
				async.eachSeries( [ event('unitjobupdid', 'identity', true), event('unitjobupdplain', 'plain', false) ], function(params, callback) {
					api( 'create_event', params, function(err, data) {
						test.ok( data.code == 0, "Event created: " + params.id + ": " + (data.description || 'ok') );
						callback();
					} );
				}, function() {
					c.cronicle.updateClientData = function() {
						updates++;
						return original_update.apply( this, arguments );
					};
					updateFromJob( { plugin: plugins.identity, notes: 'Moved' }, function(err, saved) {
						test.ok( saved && (saved.plugin == plugins.plain), "Job did not move the event to the user of jobs with an identity" );
						test.ok( saved && (saved.notes == 'Moved'), "Job updated other fields" );
						updateFromJob( { plugin: plugins.free, notes: 'Moved again' }, function(err, saved) {
							test.ok( saved && (saved.plugin == plugins.free) && (saved.notes == 'Moved again'), "Job moved the event to another user" );
							finish();
						} );
					} );
				} );
			} );
		},

		function testIdentityJobDelivery(test) {
			// a job gets its token and credential file, both private, and they vanish after
			var c = ctx();
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-identity-test-') );
			var event = {
				id: 'unitidentityjob', title: 'Identity Delivery Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: [
					"#!/bin/sh",
					"set -e",
					"cp \"$CRONICLE_IDENTITY_TOKEN_FILE\" '" + out_dir + "/token'",
					"cp \"$GOOGLE_APPLICATION_CREDENTIALS\" '" + out_dir + "/gcp.json'",
					"echo \"$CRONICLE_IDENTITY_TOKEN_FILE\" > '" + out_dir + "/path'",
					"echo \"$CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE\" > '" + out_dir + "/gcloud'"
				].join("\n") + "\n" },
				identity: { provider: 'gcp', audience: GCP_PROVIDER, service_account: SERVICE_ACCOUNT }
			};
			var job_id = '';
			var token = '';

			var finish = function() {
				fs.rmSync( out_dir, { recursive: true, force: true } );
				api( 'delete_event', { id: event.id }, function() { test.done(); } );
			};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				api( 'run_event', { id: event.id }, function(err, data) {
					test.ok( data.code == 0, "Job launched" );
					job_id = data.ids[0];

					waitJobStored( job_id, function(err, job) {
						test.ok( !err, "Job completed" );
						if (err) return finish();
						test.ok( job.code == 0, "Job succeeded: " + (job.description || '') );

						token = fs.readFileSync( out_dir + '/token', 'utf8' );
						var jwt = verifyToken( token, IdentityToken.getPublicJWKS(c.cronicle.identityKeys, Tools.timeNow(true)) );
						test.ok( !!jwt, "Delivered token verifies" );
						test.ok( jwt && (jwt.claims.sub == 'event:' + event.id) && (jwt.claims.job_id == job_id), "Delivered token is for this job" );

						var token_file = fs.readFileSync( out_dir + '/path', 'utf8' ).trim();
						var gcp = JSON.parse( fs.readFileSync( out_dir + '/gcp.json', 'utf8' ) );
						test.ok( gcp.type == 'external_account', "Credential file is external_account" );
						test.ok( gcp.credential_source.file == token_file, "Credential file points to the token file" );
						test.ok( gcp.audience == GCP_PROVIDER, "Credential file has the provider audience" );
						test.ok( !!gcp.service_account_impersonation_url.match(/my-service-account@my-project/), "Credential file impersonates the service account" );
						test.ok( fs.readFileSync( out_dir + '/gcloud', 'utf8' ).trim() == c.cronicle.getJobIdentityFiles(job_id).gcp, "gcloud uses the credential file" );

						test.ok( !fs.existsSync( c.cronicle.getJobIdentityFiles(job_id).dir ), "Token files are deleted after the job" );
						test.ok( !c.cronicle.identityTokens[job_id], "Token is forgotten after the job" );
						test.ok( JSON.stringify(job).indexOf(token) == -1, "Stored job has no token" );

						c.storage.get( 'jobs/' + job_id + '/log.txt.gz', function(err, buf) {
							test.ok( !err, "Job log stored" );
							if (buf) test.ok( zlib.gunzipSync(buf).toString().indexOf(token) == -1, "Job log has no token" );
							test.ok( fs.readFileSync( c.server.config.get('log_dir') + '/' + c.server.config.get('log_filename'), 'utf8' ).indexOf(token) == -1, "Daemon log has no token" );
							finish();
						} );
					} );
				} );
			} );
		},

		function testIdentityRefreshAndAbort(test) {
			// tokens are replaced in place while the job runs, and deleted on abort
			var c = ctx();
			var event = {
				id: 'unitidentityrefresh', title: 'Identity Refresh Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: "#!/bin/sh\nsleep 30\n" },
				identity: { audience: 'https://example.com/my-audience' }
			};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created" );
				api( 'run_event', { id: event.id }, function(err, data) {
					var job_id = data.ids[0];
					var files = c.cronicle.getJobIdentityFiles(job_id);

					poll( function() { return fs.existsSync(files.token); }, function() {
						var first = fs.readFileSync( files.token, 'utf8' );
						var stats = fs.statSync( files.token );
						test.ok( (stats.mode & 0o777) == 0o600, "Token file mode is 0600" );
						test.ok( stats.uid == process.getuid(), "Token file belongs to the job user" );
						test.ok( (fs.statSync(files.dir).mode & 0o777) == 0o711, "Job directory is not listable" );
						test.ok( !fs.existsSync(files.gcp), "No GCP file without the GCP provider" );
						test.ok( decodeToken(first).claims.aud == 'https://example.com/my-audience', "Raw token has the configured audience" );
						test.ok( c.cronicle.identityIssued[job_id] == decodeToken(first).claims.exp - (IdentityToken.TOKEN_TTL / 2), "Refresh is due at half of the token lifetime" );

						// pretend half of the lifetime has passed, then run the master refresh
						c.cronicle.identityIssued[job_id] = 0;
						c.cronicle.identityTick();
						var second = fs.readFileSync( files.token, 'utf8' );
						test.ok( second != first, "Token file was replaced" );
						test.ok( decodeToken(second).claims.jti != decodeToken(first).claims.jti, "Refreshed token is a new token" );
						test.ok( c.cronicle.identityIssued[job_id] == decodeToken(second).claims.exp - (IdentityToken.TOKEN_TTL / 2), "Next refresh is due at half of the new token's lifetime" );
						test.ok( (fs.statSync(files.token).mode & 0o777) == 0o600, "Refreshed file keeps mode 0600" );
						test.ok( fs.readdirSync(files.dir).length == 1, "No temporary files are left behind" );

						api( 'abort_job', { id: job_id }, function(err, data) {
							test.ok( data.code == 0, "Job aborted" );
							waitJobStored( job_id, function(err) {
								test.ok( !fs.existsSync(files.dir), "Token files are deleted after abort" );
								api( 'delete_event', { id: event.id }, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityQueueFilesRefused(test) {
			// a file in queue_dir cannot make the master sign, rotate keys, or queue a job with an identity
			var c = ctx();
			var queue_dir = c.server.config.get('queue_dir');
			var event = {
				id: 'unitidentityqueue', title: 'Identity Queue Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: "#!/bin/sh\nsleep 30\n" },
				identity: { audience: 'https://example.com/my-audience' }
			};
			var forged = { provider: '', audience: 'https://example.com/forged-audience' };
			var original_log_error = c.cronicle.logError;
			var refused = {};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created" );
				api( 'run_event', { id: event.id }, function(err, data) {
					var job_id = data.ids[0];
					var files = c.cronicle.getJobIdentityFiles(job_id);

					poll( function() { return fs.existsSync(files.token); }, function() {
						var token = fs.readFileSync( files.token, 'utf8' );
						var keys = JSON.stringify( c.cronicle.identityKeys );
						var tasks = [
							{ action: 'issueJobIdentity', id: job_id, hostname: c.server.hostname, event: 'forged', category: 'general', identity: forged },
							{ action: 'rotateIdentityKeys' },
							{ action: 'rotateIdentityKeys', when: 1 },
							{ action: 'launchLocalJob', id: 'junitqueueforged', when: Tools.timeNow(true) + 3600, hostname: c.server.hostname,
								event: 'forged', category: 'general', identity: forged },
							{ action: { toString: 1 } },
							{ action: 'constructor' },
							// values that do not even convert to a string
							{ action: 'launchLocalJob', id: { toString: 1 } },
							{ action: 'launchLocalJob', id: 'junitqueuewhen', when: { toString: 1 } },
							{ action: 'detachedJobUpdate', id: { toString: 1 } },
							{ action: 'detachedJobUpdate', id: '../junitqueuepath' }
						];

						c.cronicle.logError = function(code, msg) {
							var matches = (code == 'queue') && ('' + msg).match(/^Refused queued task: .*\/unitforged(\d+)\.json: /);
							if (matches) refused[ matches[1] ] = true;
							return original_log_error.apply(this, arguments);
						};
						tasks.forEach( function(task, idx) {
							// atomic, like the detached job helper, so the minute monitor never reads a partial file
							var file = path.join( queue_dir, 'unitforged' + idx + '.json' );
							fs.writeFileSync( file + '.tmp', JSON.stringify(task) );
							fs.renameSync( file + '.tmp', file );
						} );
						c.cronicle.monitorExternalQueue();

						poll( function() { return Tools.numKeys(refused) == tasks.length; }, function() {
							c.cronicle.logError = original_log_error;
							test.ok( Tools.numKeys(refused) == tasks.length, "Every forged task is refused with a log entry: " + Object.keys(refused).join(',') );
							test.ok( !fs.readdirSync(queue_dir).some( function(name) { return name.match(/^unitforged/); } ), "Forged files are deleted" );
							test.ok( fs.readFileSync( files.token, 'utf8' ) == token, "Token file was not replaced" );
							test.ok( c.cronicle.identityTokens[job_id].token == token, "Delivered token was not replaced" );
							test.ok( JSON.stringify( c.cronicle.identityKeys ) == keys, "Signing keys were not rotated" );
							test.ok( !c.cronicle.findJob('junitqueueforged'), "Forged job is not pending" );

							// the claims always come from the job the master knows
							test.ok( !c.cronicle.issueJobIdentity('junitnosuchjob'), "No token for an unknown job" );
							test.ok( c.cronicle.issueJobIdentity( { id: job_id, event: 'forged', identity: forged } ), "An object only selects the job" );
							var claims = decodeToken( fs.readFileSync( files.token, 'utf8' ) ).claims;
							test.ok( (claims.sub == 'event:' + event.id) && (claims.aud == event.identity.audience), "Token has the claims of the active job" );

							getURL( '/.well-known/jwks.json', function(err, resp) {
								test.ok( !err && (resp.statusCode == 200) && !c.server.shut, "Master is still running" );
								api( 'abort_job', { id: job_id }, function(err, data) {
									waitJobStored( job_id, function() {
										api( 'delete_event', { id: event.id }, function() { test.done(); } );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIdentityQueueShutdownAndDispatch(test) {
			// a waiting job with an identity is dropped at shutdown, as no file can bring it back
			var c = ctx();
			var queue = c.cronicle.internalQueue;
			var original_enqueue = c.cronicle.enqueueExternal;
			var saved = [];
			c.cronicle.enqueueExternal = function(task) { saved.push(task); };
			c.cronicle.internalQueue = {
				a: { action: 'launchLocalJob', id: 'junitpendingidentity', when: Tools.timeNow(true) + 60, identity: { audience: 'https://example.com/my-audience' } },
				b: { action: 'launchLocalJob', id: 'junitpendingplain', when: Tools.timeNow(true) + 60 },
				c: { action: 'masterSocketEmit', key: 'unit', data: {}, when: Tools.timeNow(true) + 60 }
			};
			c.cronicle.shutdownQueue();
			c.cronicle.internalQueue = queue;
			c.cronicle.enqueueExternal = original_enqueue;

			test.ok( saved.length == 2, "Other pending tasks are saved: " + saved.length );
			test.ok( !saved.some( function(task) { return task.identity; } ), "Pending job with an identity is not saved" );
			test.ok( !c.cronicle.checkExternalQueueTask( saved[0] ) && !c.cronicle.checkExternalQueueTask( saved[1] ), "Saved tasks are accepted after a restart" );
			test.ok( !c.cronicle.checkExternalQueueTask({ action: 'detachedJobUpdate', id: 'junitdetached' }), "Detached job updates are accepted" );

			// the dispatcher itself also invokes only queue actions
			var keys = JSON.stringify( c.cronicle.identityKeys );
			var original_log_error = c.cronicle.logError;
			var errors = [];
			c.cronicle.logError = function(code, msg) { errors.push(msg); };
			c.cronicle.runQueueTask({ action: 'rotateIdentityKeys' });
			c.cronicle.logError = original_log_error;
			test.ok( (errors.length == 1) && errors[0].match(/Unsupported action: rotateIdentityKeys/), "Dispatcher refuses other methods" );
			test.ok( JSON.stringify( c.cronicle.identityKeys ) == keys && !c.cronicle.identityRotating, "Signing keys were not rotated" );
			test.done();
		},

		function testIdentityInheritedCredentialsRemoved(test) {
			// static AWS credentials inherited from the daemon never reach a job with the AWS provider
			var c = ctx();
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-identity-test-') );
			var inherited = {
				AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
				AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
				AWS_SESSION_TOKEN: 'example-session-token',
				AWS_PROFILE: 'my-profile',
				AWS_REGION: 'us-east-1'
			};
			var names = Object.keys(inherited).concat([ 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'AWS_ROLE_ARN' ]);
			var event = {
				id: 'unitidentityinherit', title: 'Identity Inherited Credentials Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: "#!/bin/sh\n" + names.map( function(name) {
					return "echo \"" + name + "=${" + name + "-unset}\" >> '" + out_dir + "/env'";
				} ).join("\n") + "\n" },
				identity: { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/my-role' }
			};

			var saved = {};
			for (var key in inherited) {
				saved[key] = process.env[key];
				process.env[key] = inherited[key];
			}
			var finish = function() {
				for (var key in saved) {
					if (saved[key] === undefined) delete process.env[key];
					else process.env[key] = saved[key];
				}
				fs.rmSync( out_dir, { recursive: true, force: true } );
				api( 'delete_event', { id: event.id }, function() { test.done(); } );
			};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				api( 'run_event', { id: event.id }, function(err, data) {
					waitJobStored( data.ids[0], function(err, job) {
						test.ok( !err && (job.code == 0), "Job succeeded" );
						if (err) return finish();

						var env = {};
						fs.readFileSync( out_dir + '/env', 'utf8' ).trim().split("\n").forEach( function(line) {
							var idx = line.indexOf('=');
							env[ line.substring(0, idx) ] = line.substring(idx + 1);
						} );
						test.ok( env.AWS_ACCESS_KEY_ID == 'unset', "Inherited access key is removed" );
						test.ok( env.AWS_SECRET_ACCESS_KEY == 'unset', "Inherited secret key is removed" );
						test.ok( env.AWS_SESSION_TOKEN == 'unset', "Inherited session token is removed" );
						test.ok( env.AWS_PROFILE == 'unset', "Inherited profile is removed" );
						test.ok( (env.AWS_SHARED_CREDENTIALS_FILE == os.devNull) && (env.AWS_CONFIG_FILE == os.devNull), "Shared credential files are hidden" );
						test.ok( env.AWS_ROLE_ARN == event.identity.role_arn, "Job has the role of its identity" );
						test.ok( env.AWS_REGION == 'us-east-1', "Other inherited AWS settings are kept" );
						finish();
					} );
				} );
			} );
		},

		function testIdentityEnvironmentAndUmask(test) {
			// conflicting variables are removed per provider, and the job directory
			// stays traversable whatever the daemon's umask
			var c = ctx();
			var cases = [
				{
					identity: { provider: 'azure', client_id: '00000000-0000-0000-0000-000000000000', tenant_id: 'my-tenant' },
					removed: [ 'AZURE_CLIENT_SECRET', 'AZURE_CLIENT_CERTIFICATE_PATH', 'AZURE_CLIENT_CERTIFICATE_PASSWORD', 'AZURE_USERNAME', 'AZURE_PASSWORD', 'AZURE_TOKEN_CREDENTIALS',
						'ARM_CLIENT_CERTIFICATE', 'ARM_CLIENT_CERTIFICATE_PATH', 'ARM_CLIENT_CERTIFICATE_PASSWORD',
						'ARM_CLIENT_SECRET', 'ARM_CLIENT_SECRET_FILE_PATH', 'ARM_OIDC_TOKEN', 'ARM_OIDC_TOKEN_FILE_PATH' ],
					kept: 'AZURE_AUTHORITY_HOST'
				},
				{
					identity: { provider: 'gcp', audience: GCP_PROVIDER },
					removed: [ 'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'GOOGLE_CREDENTIALS', 'GOOGLE_CLOUD_KEYFILE_JSON', 'GCLOUD_KEYFILE_JSON', 'GOOGLE_BACKEND_CREDENTIALS' ],
					kept: 'CLOUDSDK_CORE_PROJECT'
				},
				{
					// a raw token points no SDK anywhere, so nothing is removed
					identity: { audience: 'https://example.com/my-audience' },
					removed: [],
					kept: 'AWS_ACCESS_KEY_ID'
				}
			];

			cases.forEach( function(item, idx) {
				var job_id = 'junitenv' + idx;
				var env = {};
				item.removed.concat( item.kept ).forEach( function(name) { env[name] = 'inherited'; } );
				c.cronicle.identityTokens[job_id] = { token: 'header.payload.signature', exp: Tools.timeNow(true) + 3600 };

				var old_umask = process.umask( 0o077 );
				var error = c.cronicle.prepareJobIdentity( { id: job_id, identity: item.identity }, { uid: process.getuid(), env: env } );
				process.umask( old_umask );
				test.ok( !error, "Files prepared: " + (error || 'ok') );

				var label = " (" + (item.identity.provider || 'raw') + ")";
				var dir = c.cronicle.getJobIdentityFiles(job_id).dir;
				test.ok( (fs.statSync(dir).mode & 0o777) == 0o711, "Job directory is 0711 under umask 077" + label );
				item.removed.forEach( function(name) {
					test.ok( !(name in env), "Removed " + name + label );
				} );
				test.ok( env[item.kept] == 'inherited', "Kept " + item.kept + label );
				if (item.identity.provider == 'azure') {
					test.ok( env.AZURE_CLIENT_ID == item.identity.client_id, "Job has the client ID of its identity" );
				}
				c.cronicle.removeJobIdentity(job_id);
			} );
			test.done();
		},

		function testIdentityRemoteDelivery(test) {
			// remote jobs get their token over the server socket, separately from the job
			var c = ctx();
			var emitted = [];
			var job = { id: 'junitremote', event: 'eunitremote', category: 'general', hostname: 'unit-remote-worker', identity: { audience: 'https://example.com/my-audience' } };
			c.cronicle.slaves['unit-remote-worker'] = { hostname: 'unit-remote-worker', active_jobs: { junitremote: job },
				socket: { emit: function(name, data) { emitted.push([name, data]); } } };
			test.ok( c.cronicle.issueJobIdentity(job.id), "Token issued for a remote job" );
			delete c.cronicle.slaves['unit-remote-worker'];
			delete c.cronicle.identityIssued[job.id];

			test.ok( (emitted.length == 1) && (emitted[0][0] == 'job_identity'), "Token is sent as its own message" );
			test.ok( emitted[0][1].id == job.id, "Message names the job" );
			test.ok( decodeToken(emitted[0][1].token).claims.hostname == 'unit-remote-worker', "Token names the remote server" );
			test.ok( !('token' in job), "Token is not added to the job" );

			// a worker stores the token for the job, which is not running yet
			c.cronicle.receiveJobIdentity( emitted[0][1] );
			test.ok( c.cronicle.identityTokens[job.id].token == emitted[0][1].token, "Worker keeps the token for launch" );
			c.cronicle.receiveJobIdentity({ id: '../escape', token: 'x', exp: 1 });
			test.ok( !c.cronicle.identityTokens['../escape'], "Malformed job IDs are ignored" );
			c.cronicle.receiveJobIdentity({ id: 'junitbadexp', token: 'x', exp: { toString: 1 } });
			test.ok( !c.cronicle.identityTokens['junitbadexp'], "Malformed expiry times are ignored" );
			c.cronicle.removeJobIdentity(job.id);
			test.done();
		},

		function testIdentityLeftoverCleanupAndMissingKeys(test) {
			// files of jobs that died with the daemon are deleted, and no keys means no launch
			var c = ctx();
			var files = c.cronicle.getJobIdentityFiles('junitstale');
			fs.mkdirSync( files.dir, { recursive: true } );
			fs.writeFileSync( files.token, 'stale' );
			c.cronicle.cleanupIdentityFiles();
			test.ok( !fs.existsSync(files.dir), "Leftover files are deleted" );

			var event = { id: 'unitidentitynokeys', title: 'Identity Without Keys', enabled: 1, category: 'general', target: 'maingrp',
				plugin: 'shellplug', timing: false, params: { script: "#!/bin/sh\n", annotate: 0, json: 0 } };
			var original_launch = c.cronicle.launchLocalJob;
			var captured = null;
			c.cronicle.launchLocalJob = function(job) { captured = job; };
			
			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event without identity created" );
				
				// a caller cannot add an identity the saved Event does not have
				var forged = Tools.mergeHashes( event, { identity: { audience: 'https://example.com/my-audience' } } );
				c.cronicle.launchJob( forged, function(err) {
					test.ok( !err && captured && !captured.identity, "Caller-supplied identity is ignored" );
					test.ok( captured && !c.cronicle.identityTokens[captured.id], "No token for a job without identity" );
					
					api( 'update_event', { id: event.id, identity: { audience: 'https://example.com/my-audience' } }, function(err, data) {
						// keys that failed to load are loaded again, once, by the next launch
						var keys = c.cronicle.identityKeys;
						var storage_get = c.cronicle.storage.get;
						var reads = 0;
						c.cronicle.identityKeys = null;
						c.cronicle.storage.get = function(key, callback) {
							if (key != 'global/identity_keys') return storage_get.apply(this, arguments);
							reads++;
							setTimeout( function() { callback( new Error("Simulated storage failure") ); }, 10 );
						};

						var loaded = 0;
						var onLoad = function(err) {
							test.ok( !!err, "Load reports the storage error" );
							if (++loaded < 2) return;
							test.ok( reads == 1, "Concurrent loads share one storage read" );
							test.ok( !c.cronicle.identityKeys, "Keys are not replaced after a storage error" );

							c.cronicle.launchJob( Tools.copyHash(event, true), function(err) {
								test.ok( err && err.message.match(/signing keys are not available/), "Launch fails while storage fails" );
								test.ok( reads == 2, "Launch tried to load the keys again" );
								c.cronicle.storage.get = storage_get;

								captured = null;
								c.cronicle.launchJob( Tools.copyHash(event, true), function(err) {
									c.cronicle.launchLocalJob = original_launch;
									test.ok( !err && captured && captured.identity, "Launch succeeds once storage recovers: " + (err ? err.message : 'ok') );
									var loaded_key = IdentityToken.getSigningKey( c.cronicle.identityKeys );
									test.ok( loaded_key && (loaded_key.kid == IdentityToken.getSigningKey(keys).kid), "Stored keys were loaded, not replaced" );
									if (!loaded_key) c.cronicle.identityKeys = keys;
									if (captured) c.cronicle.removeJobIdentity(captured.id);
									api( 'delete_event', { id: event.id }, function() { test.done(); } );
								} );
							} );
						};
						c.cronicle.loadIdentityKeys( onLoad );
						c.cronicle.loadIdentityKeys( onLoad );
					} );
				} );
			} );
		}

	];
};
