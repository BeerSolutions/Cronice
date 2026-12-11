// OpenID Connect single sign-on tests.
// A mock identity provider (discovery, JWKS, token and logout endpoint) runs on an
// ephemeral local port.  All keys are generated per run, no real secrets.

var crypto = require('crypto');
var http = require('http');
var fs = require('fs');
var os = require('os');
var path = require('path');
var async = require('async');
var Tools = require('pixl-tools');
var bcrypt = require('bcryptjs');
var OIDCToken = require('./oidc-token.js');
var PasswordPool = require('./password-pool.js');

var CLIENT_ID = 'cronicle-test-client';
var CLIENT_SECRET = 'test-only-client-secret';

function makeKey(kid, type) {
	var pair = (type == 'ec') ?
		crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) :
		crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	var jwk = pair.publicKey.export({ format: 'jwk' });
	jwk.kid = kid;
	jwk.use = 'sig';
	return { kid: kid, alg: (type == 'ec') ? 'ES256' : 'RS256', privateKey: pair.privateKey, jwk: jwk };
}

function signToken(key, claims, header) {
	header = Tools.mergeHashes({ alg: key.alg, typ: 'JWT', kid: key.kid }, header || {});
	var input = Buffer.from(JSON.stringify(header)).toString('base64url') + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
	var opts = { key: key.privateKey };
	if (key.alg == 'ES256') opts.dsaEncoding = 'ieee-p1363';
	return input + '.' + crypto.sign('sha256', Buffer.from(input), opts).toString('base64url');
}

function getSetCookie(resp, name) {
	// return the value of a cookie from a response, or null if not set
	var headers = resp.headers['set-cookie'] || [];
	if (!Array.isArray(headers)) headers = [headers];
	for (var idx = 0, len = headers.length; idx < len; idx++) {
		var match = headers[idx].match(/^([^=]+)=([^;]*)/);
		if (match && (match[1] == name)) return decodeURIComponent(match[2]);
	}
	return null;
}

function getSetCookieHeader(resp, name) {
	// return the whole Set-Cookie header of a cookie from a response, or an empty string if not set
	var headers = resp.headers['set-cookie'] || [];
	if (!Array.isArray(headers)) headers = [headers];
	return headers.filter( function(header) { return header.indexOf(name + '=') === 0; } )[0] || '';
}

module.exports = function(env) {
	// env() returns { server, cronicle, storage, request, api_url } once the test server is up
	var mock = null;
	var key1 = makeKey('k1', 'rsa');
	var key2 = makeKey('k2', 'rsa');
	var ec_key = makeKey('e1', 'ec');
	
	var claimsFor = function(nonce, overrides) {
		var now = Math.floor(Date.now() / 1000);
		return Tools.mergeHashes({
			iss: mock.issuer, aud: CLIENT_ID, sub: 'sub-alice', iat: now, exp: now + 300, nonce: nonce,
			email: 'alice@example.com', email_verified: true, hd: 'example.com', name: 'Alice Example'
		}, overrides || {});
	};
	
	var setPolicy = function(overrides) {
		env().server.config.set( 'oidc', Tools.mergeHashes({
			issuer: mock.issuer,
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			title: 'Example IdP',
			domain_claim: 'hd',
			allowed_domains: ['example.com']
		}, overrides || {}) );
	};
	
	var login = function(opts, callback) {
		// Drive the full browser flow: start, "authenticate" at the mock provider, callback.
		// opts: { claims: {...}, key, state, skip_cookie, provider_error, edit_state }
		var e = env();
		e.request.get( e.api_url + '/app/oidc_login', {}, function(err, resp) {
			if (err) return callback(err);
			if (resp.statusCode != 302) return callback( new Error("oidc_login did not redirect: " + resp.statusCode) );

			var location = new URL(resp.headers['location']);
			var state_cookie = getSetCookie(resp, 'cronicle_oidc_state');
			if (opts.edit_state) {
				// change the sealed login state, as only the server can
				var secret_key = e.server.config.get('secret_key');
				var state = OIDCToken.unseal( secret_key, state_cookie );
				opts.edit_state( state );
				state_cookie = OIDCToken.seal( secret_key, state );
			}
			var query = location.searchParams;
			var code = 'code-' + crypto.randomBytes(8).toString('hex');
			
			mock.codes[code] = {
				challenge: query.get('code_challenge'),
				redirect_uri: query.get('redirect_uri'),
				id_token: signToken( opts.key || key1, claimsFor(query.get('nonce'), opts.claims) )
			};
			
			var params = opts.provider_error ? 'error=access_denied' : ('code=' + code + '&state=' + encodeURIComponent(opts.state || query.get('state')));
			var headers = opts.skip_cookie ? {} : { Cookie: 'cronicle_oidc_state=' + encodeURIComponent(state_cookie) };
			
			e.request.get( e.api_url + '/app/oidc_callback?' + params, { headers: headers }, function(err, resp) {
				if (err) return callback(err);
				var back = resp.headers['location'] || '';
				var error = back.match(/[\?&]oidc_error=([^&]*)$/);
				callback( null, {
					auth_location: location,
					status: resp.statusCode,
					location: back,
					error: error ? error[1] : '',
					state_cleared: getSetCookie(resp, 'cronicle_oidc_state') === '',
					handoff: getSetCookie(resp, 'cronicle_oidc_session'),
					response: resp
				} );
			} );
		} );
	};
	
	var expectDenied = function(test, opts, label, callback, code) {
		// code: the expected error code (default 'denied'), the only thing passed to the UI
		login( opts, function(err, result) {
			test.ok( !err, label + ": no request error" );
			test.ok( result && (result.status == 302), label + ": redirected back" );
			test.ok( result && (result.error == (code || 'denied')), label + ": error code " + (code || 'denied') + " (got " + (result && result.error) + ")" );
			test.ok( result && !result.handoff, label + ": no session handed out" );
			callback();
		} );
	};

	var handoff = function(session_id, callback) {
		var e = env();
		e.request.json( e.api_url + '/app/oidc_session', {}, { headers: { Cookie: 'cronicle_oidc_session=' + session_id } }, function(err, resp, data) {
			callback( data || {} );
		} );
	};

	var resume = function(session_id, callback) {
		var e = env();
		e.request.json( e.api_url + '/user/resume_session', { session_id: session_id }, function(err, resp, data) {
			callback( data || {} );
		} );
	};

	var putUser = function(user, callback) {
		// store a local account and add it to the user list
		var e = env();
		var now = Tools.timeNow(true);
		user = Tools.mergeHashes({ full_name: user.username, active: 1, created: now, modified: now, salt: 'salt', password: 'unused', privileges: {} }, user);
		e.storage.put( 'users/' + user.username, user, function(err) {
			e.storage.listPush( 'global/users', { username: user.username }, function(err) { callback(); } );
		} );
	};
	
	var newSession = function(callback) {
		// sign in and take the handed out session
		login( {}, function(err, result) {
			handoff( result.handoff, function(data) { callback(data.session_id); } );
		} );
	};

	var sessionGone = function(test, session_id, label, callback) {
		// session deletion runs alongside the response
		setTimeout( function() {
			env().storage.get( 'sessions/' + session_id, function(err, session) {
				test.ok( !session, label );
				callback();
			} );
		}, 100 );
	};

	var api = function(path, params, callback) {
		var e = env();
		e.request.json( e.api_url + '/' + path, params, function(err, resp, data) {
			callback( data || {} );
		} );
	};

	var passwordLogin = function(username, password, callback) {
		api( 'user/login', { username: username, password: password }, callback );
	};

	var timedLogin = function(username, password, callback) {
		// a password login, with the time its answer took
		var started = Date.now();
		passwordLogin( username, password, function(data) { callback( data, Date.now() - started ); } );
	};

	var wrongPasswords = function(username, count, callback) {
		// wrong passwords sent all at once
		async.times( count, function(idx, callback) {
			passwordLogin( username, 'wrong-' + idx, function(data) { callback( null, data ); } );
		}, function(err, answers) { callback( answers ); } );
	};

	var waitFor = function(condition, ms, callback) {
		// callback(true) once condition() holds, or callback(false) after ms
		var started = Date.now();
		var timer = setInterval( function() {
			var met = condition();
			if (!met && (Date.now() - started < ms)) return;
			clearInterval( timer );
			callback( met );
		}, 20 );
	};

	var stopPoolWithTest = function(test, pool) {
		// stop the pool of a test when the test ends, also when it runs out of time, so that its
		// threads and their work never outlive it
		var done = test.done;
		test.done = function() {
			pool.shutdown();
			return done.apply( test, arguments );
		};
		return pool;
	};

	var workerFileFor = function(code) {
		// a thread file that runs code, in which WORKER is the path of the real thread file (removed at exit)
		var dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-worker-') );
		var file = path.join( dir, 'worker.js' );
		fs.writeFileSync( file, code.replace('WORKER', JSON.stringify(PasswordPool.prototype.workerFile)) );
		process.on( 'exit', function() { fs.rmSync( dir, { recursive: true, force: true } ); } );
		return file;
	};

	var putLocalUser = function(username, email, password, privileges, callback) {
		// a local account with a working password, as created before single sign-on
		var e = env();
		var salt = 'salt-' + username;
		putUser( {
			username: username, email: email, salt: salt,
			password: e.server.User.generatePasswordHash(password, salt), privileges: privileges
		}, callback );
	};

	var userByEmail = function(email, callback) {
		env().cronicle.findUsersByEmail( email, function(err, users) { callback(users); } );
	};
	
	return [
	
		function testOIDCTokenVerification(test) {
			// Pure ID token checks: signature, algorithm, issuer, audience, expiry, nonce.
			var now = Math.floor(Date.now() / 1000);
			var jwks = { keys: [key1.jwk, ec_key.jwk] };
			var opts = { issuers: ['https://idp.example.com'], client_id: CLIENT_ID, nonce: 'n1' };
			var base = { iss: 'https://idp.example.com', aud: CLIENT_ID, sub: 's1', iat: now, exp: now + 60, nonce: 'n1' };
			var claims = function(overrides) { return Tools.mergeHashes(base, overrides || {}); };
			var fails = function(token, code, label) {
				try { OIDCToken.verifyIdToken(token, jwks, opts); test.ok( false, label + ": should fail" ); }
				catch (e) { test.ok( e.code == code, label + ": rejected with " + code + " (got " + e.code + ")" ); }
			};
			
			test.ok( OIDCToken.verifyIdToken(signToken(key1, claims()), jwks, opts).sub == 's1', "RS256 token accepted" );
			test.ok( OIDCToken.verifyIdToken(signToken(ec_key, claims()), jwks, opts).sub == 's1', "ES256 token accepted" );
			test.ok( OIDCToken.verifyIdToken(signToken(key1, claims({ aud: [CLIENT_ID, 'other'], azp: CLIENT_ID })), jwks, opts), "Multiple audiences with azp accepted" );
			
			var parts = signToken(key1, claims()).split('.');
			fails( Buffer.from('{"alg":"none"}').toString('base64url') + '.' + parts[1] + '.' + parts[2], 'alg', "alg none" );
			fails( signToken(key1, claims(), { alg: 'HS256' }), 'alg', "HS256" );
			fails( parts[0] + '.' + Buffer.from(JSON.stringify(claims({ sub: 'evil' }))).toString('base64url') + '.' + parts[2], 'signature', "Tampered payload" );
			fails( signToken(key2, claims()), 'unknown_key', "Unknown kid" );
			fails( signToken(key1, claims({ iss: 'https://evil.example.com' })), 'iss', "Wrong issuer" );
			fails( signToken(key1, claims({ aud: 'other-client' })), 'aud', "Wrong audience" );
			fails( signToken(key1, claims({ aud: [CLIENT_ID, 'other'] })), 'aud', "Multiple audiences without azp" );
			fails( signToken(key1, claims({ exp: now - 600 })), 'exp', "Expired token" );
			fails( signToken(key1, claims({ iat: now + 600 })), 'iat', "Token from the future" );
			fails( signToken(key1, claims({ nonce: 'n2' })), 'nonce', "Wrong nonce" );
			fails( 'not.a.token', 'malformed', "Malformed token" );

			// without a kid, the key must be the only usable one in the set
			var no_kid = signToken(key1, claims(), { kid: undefined });
			test.ok( OIDCToken.verifyIdToken(no_kid, { keys: [key1.jwk] }, opts).sub == 's1', "Token without kid accepted with a single key" );
			jwks = { keys: [key1.jwk, key2.jwk] };
			fails( no_kid, 'unknown_key', "Token without kid and several keys" );

			// an EC key on another curve does not match the algorithm, even with the same hash
			var pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' });
			var p384 = { kid: 'e384', alg: 'ES256', privateKey: pair.privateKey, jwk: Tools.mergeHashes(pair.publicKey.export({ format: 'jwk' }), { kid: 'e384', use: 'sig' }) };
			jwks = { keys: [p384.jwk] };
			fails( signToken(p384, claims()), 'unknown_key', "ES256 token with a P-384 key" );
			test.done();
		},
		
		function testOIDCAccessPolicy(test) {
			// Domain and account lists both narrow access, and the domain comes from the configured claim.
			var allowed = function(claims, policy) {
				try { return OIDCToken.authorize(Tools.mergeHashes({ email_verified: true }, claims), policy); }
				catch (e) { return false; }
			};
			var google = { domain_claim: 'hd', allowed_domains: ['example.com'] };
			
			test.ok( allowed({ email: 'Alice@Example.com', hd: 'example.com' }, google) === 'alice@example.com', "Domain member allowed" );
			test.ok( !allowed({ email: 'alice@example.com' }, google), "E-mail suffix without hd claim refused" );
			test.ok( !allowed({ email: 'alice@example.com', hd: 'other.example' }, google), "Other hosted domain refused" );
			test.ok( !allowed({ email: 'alice@example.com', hd: 'example.com', email_verified: false }, google), "Unverified e-mail refused" );
			test.ok( allowed({ email: 'bob@example.com' }, { allowed_domains: ['example.com'] }), "Generic provider uses verified e-mail domain" );
			test.ok( !allowed({ email: 'bob@example.com' }, {}), "Nothing allowed without lists (fail closed)" );
			
			var listed = Tools.mergeHashes(google, { allowed_users: ['alice@example.com'] });
			test.ok( allowed({ email: 'alice@example.com', hd: 'example.com' }, listed), "Listed account in allowed domain accepted" );
			test.ok( !allowed({ email: 'bob@example.com', hd: 'example.com' }, listed), "Allowed domain but unlisted account refused" );
			test.ok( allowed({ email: 'carol@other.example' }, { allowed_users: ['carol@other.example'] }), "Account list alone is enough" );

			// a string (as set by an environment override) is a comma separated list, not "no list"
			var env_style = { domain_claim: 'hd', allowed_domains: 'example.com', allowed_users: ['alice@example.com'] };
			test.ok( !allowed({ email: 'alice@example.com' }, env_style), "Domain string still requires the hd claim" );
			test.ok( allowed({ email: 'alice@example.com', hd: 'example.com' }, env_style), "Domain string accepted" );
			test.ok( allowed({ email: 'bob@example.org', hd: 'example.org' }, { domain_claim: 'hd', allowed_domains: ' Example.com , example.org ' }), "Comma separated domains" );
			test.ok( !allowed({ email: 'bob@example.org', hd: 'example.org' }, { domain_claim: 'hd', allowed_domains: 'example.com', allowed_users: 'alice@example.com' }), "User string narrows access" );
			test.ok( !allowed({ email: 'alice@example.com', hd: 'example.com' }, { domain_claim: 'hd', allowed_domains: { 'example.com': 1 } }), "Other list types refused" );
			test.ok( !allowed({ email: 'alice@example.com', hd: 'example.com' }, { domain_claim: 'hd', allowed_domains: 42, allowed_users: ['alice@example.com'] }), "Invalid domain list refused even with a user list" );

			// roles come from a claim named in the config: a list of strings or a single string
			var role_claim = 'https://example.com/roles';
			var by_role = { role_claim: role_claim, allowed_roles: ['Admin'] };
			var withRoles = function(roles, extra) {
				var claims = Tools.mergeHashes({ email: 'dana@example.net' }, extra || {});
				claims[role_claim] = roles;
				return claims;
			};
			test.ok( allowed(withRoles(['viewer', 'admin']), by_role) === 'dana@example.net', "Role list alone is enough" );
			test.ok( allowed(withRoles('ADMIN'), by_role), "Single role string, any letter case" );
			test.ok( !allowed(withRoles(['viewer']), by_role), "Account without an allowed role refused" );
			test.ok( !allowed({ email: 'dana@example.net' }, by_role), "Account without the role claim refused" );
			test.ok( !allowed(withRoles({ admin: true }), by_role), "Role claim of another type refused" );
			test.ok( !allowed(withRoles([['admin'], 1]), by_role), "Roles that are not strings ignored" );
			test.ok( !allowed(withRoles(['admin']), { allowed_roles: ['admin'] }), "Allowed roles without a role claim refused" );
			test.ok( allowed(withRoles('viewer'), { role_claim: role_claim, allowed_roles: 'auditor, Viewer' }), "Comma separated roles" );
			test.ok( !allowed(withRoles(['admin']), Tools.mergeHashes(by_role, { allowed_users: ['erin@example.net'] })), "Account list narrows role access" );
			test.ok( !allowed(withRoles(['admin']), Tools.mergeHashes(by_role, { allowed_domains: ['example.com'] })), "Domain list narrows role access" );
			test.ok( allowed(withRoles(['admin']), Tools.mergeHashes(by_role, { allowed_domains: ['example.net'] })), "Allowed domain and role accepted" );
			test.ok( !allowed(withRoles(['admin'], { email_verified: false }), by_role), "Unverified e-mail refused with roles too" );
			test.done();
		},
		
		function testOIDCSealedState(test) {
			var sealed = OIDCToken.seal('secret-a', { state: 'x', expires: 1 });
			test.ok( OIDCToken.unseal('secret-a', sealed).state == 'x', "State round trip" );
			test.ok( OIDCToken.unseal('secret-b', sealed) === null, "Other secret cannot open state" );
			var raw = Buffer.from(sealed, 'base64url');
			raw[raw.length - 1] ^= 1;
			test.ok( OIDCToken.unseal('secret-a', raw.toString('base64url')) === null, "Tampered state refused" );
			test.ok( OIDCToken.unseal('secret-a', 'garbage!') === null, "Malformed state refused" );
			test.done();
		},
		
		function testOIDCMockProviderStart(test) {
			// Start the mock identity provider and point Cronicle at it.
			mock = { codes: {}, keys: [key1.jwk], jwks_fetches: 0, token_requests: [] };
			
			mock.server = http.createServer( function(req, res) {
				var body = '';
				req.on('data', function(chunk) { body += chunk; });
				req.on('end', function() {
					var send = function(code, data) {
						res.writeHead(code, { 'Content-Type': 'application/json' });
						res.end(JSON.stringify(data));
					};
					if (req.url == '/.well-known/openid-configuration') {
						if (mock.unavailable) return send(503, { error: 'unavailable' });
						return send(200, {
							issuer: mock.issuer,
							authorization_endpoint: mock.issuer + '/authorize',
							token_endpoint: mock.issuer + '/token',
							jwks_uri: mock.issuer + '/jwks',
							end_session_endpoint: mock.end_session_endpoint,
							token_endpoint_auth_methods_supported: mock.auth_methods
						});
					}
					if (req.url == '/jwks') {
						mock.jwks_fetches++;
						return send(200, { keys: mock.keys });
					}
					if ((req.url == '/token') && (req.method == 'POST')) {
						var form = new URLSearchParams(body);
						var grant = mock.codes[ form.get('code') ];
						delete mock.codes[ form.get('code') ];
						var auth = 'Basic ' + Buffer.from(CLIENT_ID + ':' + CLIENT_SECRET).toString('base64');
						var basic = (req.headers['authorization'] == auth);
						var post = (form.get('client_secret') == CLIENT_SECRET);
						var client_ok = (mock.auth_methods && (mock.auth_methods.indexOf('client_secret_basic') == -1)) ?
							(post && !req.headers['authorization']) : (basic && !form.get('client_secret'));
						mock.token_requests.push({ auth: basic, post: post, form: form });
						if (!grant || !client_ok || (form.get('grant_type') != 'authorization_code') ||
							(form.get('redirect_uri') != grant.redirect_uri) ||
							(OIDCToken.pkceChallenge(form.get('code_verifier') || '') != grant.challenge)) {
							return send(400, { error: 'invalid_grant' });
						}
						return send(200, { access_token: 'unused', token_type: 'Bearer', expires_in: 300, id_token: grant.id_token });
					}
					send(404, { error: 'not_found' });
				});
			});
			
			mock.server.listen(0, '127.0.0.1', function() {
				mock.issuer = 'http://127.0.0.1:' + mock.server.address().port;
				mock.end_session_endpoint = mock.issuer + '/logout?tenant=t1';
				delete env().cronicle.oidcCache;
				setPolicy();
				test.done();
			});
		},
		
		function testOIDCClientConfig(test) {
			// The UI learns about single sign-on, but never sees the client secret.
			var e = env();
			e.request.get( e.api_url + '/app/config', {}, function(err, resp, data) {
				var text = data ? data.toString() : '';
				test.ok( !err && (resp.statusCode == 200), "Config API responded" );
				test.ok( text.indexOf('"oidc_login":{"title":"Example IdP","url":"http://localhost:4012/api/app/oidc_login"}') > -1, "Login button configured" );
				test.ok( text.indexOf(CLIENT_SECRET) == -1, "Client secret is not exposed" );
				test.done();
			} );
		},
		
		function testOIDCLoginCreatesUser(test) {
			var e = env();
			login( {}, function(err, result) {
				test.ok( !err, "No error during login flow" );
				var auth = result.auth_location.searchParams;
				test.ok( auth.get('response_type') == 'code', "Authorization code flow" );
				test.ok( auth.get('code_challenge_method') == 'S256', "PKCE S256 used" );
				test.ok( auth.get('scope') == 'openid email profile', "Scopes requested" );
				test.ok( auth.get('redirect_uri') == 'http://localhost:4012/api/app/oidc_callback', "Redirect URI derived from base_app_url" );
				test.ok( mock.token_requests[ mock.token_requests.length - 1 ].auth, "Client authenticated with client_secret_basic" );
				test.ok( result.location == 'http://localhost:4012/#Login?oidc=1', "Redirected to UI after login" );
				test.ok( !!result.handoff, "Session handoff cookie set" );
				
				e.request.json( e.api_url + '/app/oidc_session', {}, { headers: { Cookie: 'cronicle_oidc_session=' + result.handoff } }, function(err, resp, data) {
					test.ok( data && (data.code == 0) && (data.session_id == result.handoff), "Session handed to the UI" );
					
					e.request.json( e.api_url + '/user/resume_session', { session_id: data.session_id }, function(err, resp, data) {
						test.ok( data && (data.code == 0), "Session is valid" );
						test.ok( data && (data.username == 'alice'), "User created from e-mail: " + (data && data.username) );
						test.ok( data && data.user && (data.user.email == 'alice@example.com'), "E-mail stored" );
						test.ok( data && data.user && !data.user.privileges.admin && data.user.privileges.create_events, "Default privileges applied" );
						
						// second login maps to the same account
						login( {}, function(err, result) {
							test.ok( !!result.handoff, "Second login succeeded" );
							userByEmail( 'alice@example.com', function(users) {
								test.ok( users.length == 1, "No duplicate account created" );
								test.done();
							} );
						} );
					} );
				} );
			} );
		},
		
		function testOIDCSessionHandoffRequiresCookie(test) {
			var e = env();
			e.request.json( e.api_url + '/app/oidc_session', {}, function(err, resp, data) {
				test.ok( data && (data.code == 'oidc'), "Handoff without cookie refused" );
				test.done();
			} );
		},
		
		function testOIDCRejections(test) {
			async.series([
				function(cb) { expectDenied( test, { claims: { hd: 'other.example', email: 'mallory@other.example' } }, "Wrong domain", cb ); },
				function(cb) { expectDenied( test, { claims: { email: 'mallory@example.com', hd: undefined, sub: 'sub-mallory' } }, "Domain e-mail without hd claim", cb ); },
				function(cb) { expectDenied( test, { claims: { aud: 'other-client' } }, "Wrong audience", cb, 'failed' ); },
				function(cb) { expectDenied( test, { claims: { nonce: 'replayed-nonce' } }, "Wrong nonce", cb, 'failed' ); },
				function(cb) {
					var now = Math.floor(Date.now() / 1000);
					expectDenied( test, { claims: { iat: now - 7200, exp: now - 3600 } }, "Expired token", cb, 'failed' );
				},
				function(cb) { expectDenied( test, { claims: { email_verified: false } }, "Unverified e-mail", cb ); },
				function(cb) { expectDenied( test, { state: 'forged-state' }, "Wrong state", cb, 'invalid' ); },
				function(cb) { expectDenied( test, { skip_cookie: true }, "Missing state cookie", cb, 'expired' ); },
				function(cb) { expectDenied( test, { provider_error: true }, "Provider error", cb, 'cancelled' ); },
				function(cb) {
					// account list narrows the domain: a domain member who is not listed is refused
					setPolicy({ allowed_users: ['alice@example.com'] });
					expectDenied( test, { claims: { sub: 'sub-bob2', email: 'bob2@example.com' } }, "Allowed domain, unlisted account", function() {
						login( {}, function(err, result) {
							test.ok( !!result.handoff, "Listed account still allowed" );
							setPolicy();
							cb();
						} );
					} );
				}
			],
			function() {
				userByEmail( 'mallory@other.example', function(users) {
					test.ok( !users.length, "No account created for refused logins" );
					test.done();
				} );
			} );
		},
		
		function testOIDCLinkExistingAccount(test) {
			// An existing local account is linked by verified e-mail, once, to one identity.
			var e = env();
			var now = Tools.timeNow(true);
			var user = {
				username: 'bob', full_name: 'Bob', email: 'Bob@Example.com', active: 1, created: now, modified: now,
				salt: 'salt', password: 'unused', privileges: { admin: 0, run_events: 1 }
			};
			e.storage.put( 'users/bob', user, function(err) {
				e.storage.listPush( 'global/users', { username: 'bob' }, function(err) {
					login( { claims: { sub: 'sub-bob', email: 'bob@example.com' } }, function(err, result) {
						test.ok( !!result.handoff, "Login linked to existing account" );
						e.storage.get( 'sessions/' + result.handoff, function(err, session) {
							test.ok( session && (session.username == 'bob'), "Session belongs to the existing account" );
							e.storage.get( 'users/bob', function(err, user) {
								test.ok( user.privileges.run_events && !user.privileges.create_events, "Existing privileges kept" );
								
								// a second identity claiming the same e-mail cannot take the account over
								expectDenied( test, { claims: { sub: 'sub-impostor', email: 'bob@example.com' } }, "Second identity, same e-mail", function() {
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},
		
		function testOIDCKeyRotation(test) {
			// A token signed by a key that is not cached yet triggers one JWKS refresh.
			var cache = env().cronicle.oidcCache;
			mock.keys = [key1.jwk, key2.jwk];
			cache.jwks_time -= 120; // older than the minimum refresh interval, still within the TTL
			var fetches = mock.jwks_fetches;
			
			login( { key: key2 }, function(err, result) {
				test.ok( !!result.handoff, "Token with rotated key accepted" );
				test.ok( mock.jwks_fetches == fetches + 1, "Keys refreshed once" );
				
				// and an unknown key right after a refresh does not hammer the provider
				var stranger = makeKey('k9', 'rsa');
				expectDenied( test, { key: stranger }, "Unknown key", function() {
					test.ok( mock.jwks_fetches == fetches + 1, "No refresh within the minimum interval" );
					test.done();
				}, 'failed' );
			} );
		},
		
		function testOIDCConfiguredPrivileges(test) {
			// e-mail keys are matched case insensitively, and removing a key revokes the privileges
			var carol = { claims: { sub: 'sub-carol', email: 'carol@example.com', name: 'Carol' } };
			setPolicy({ user_privileges: { 'Carol@Example.com': { admin: 1 } } });
			login( carol, function(err, result) {
				test.ok( !!result.handoff, "Mapped account logged in" );
				env().storage.get( 'users/carol', function(err, user) {
					test.ok( user && (user.privileges.admin == 1), "Privileges from config applied" );
					test.ok( user && (user.full_name == 'Carol'), "Name taken from ID token" );

					setPolicy();
					login( carol, function(err, result) {
						test.ok( !!result.handoff, "Unmapped account logged in" );
						env().storage.get( 'users/carol', function(err, user) {
							test.ok( user && !user.privileges.admin && user.privileges.create_events, "Privileges back to defaults after removal from config" );
							test.done();
						} );
					} );
				} );
			} );
		},
		
		function testOIDCRoleAccess(test) {
			// Access and privileges by the roles in a namespaced claim: roles are mapped to privileges
			// at every login, in the order of role_privileges, and the e-mail mapping comes last.
			var e = env();
			var role_claim = 'https://example.com/roles';
			var wren = function(roles) {
				var claims = { sub: 'sub-wren', email: 'wren@example.net', hd: null, name: 'Wren' };
				if (roles !== undefined) claims[role_claim] = roles;
				return { claims: claims };
			};
			var policy = function(extra) {
				setPolicy( Tools.mergeHashes({
					domain_claim: null, allowed_domains: [], role_claim: role_claim, allowed_roles: ['Admin', 'Operator'],
					role_privileges: { Operator: { run_events: 1, abort_events: 1 }, ADMIN: { admin: 1, run_events: 0 } }
				}, extra || {}) );
			};
			var privileges = function(callback) {
				e.storage.get( 'users/wren', function(err, user) { callback( (user && user.privileges) || {} ); } );
			};

			policy();
			expectDenied( test, wren(), "No role claim", function() {
				expectDenied( test, wren(['viewer']), "No allowed role", function() {
					userByEmail( 'wren@example.net', function(users) {
						test.ok( !users.length, "No account created for refused logins" );

						login( wren(['admin', 'operator']), function(err, result) {
							test.ok( !!result.handoff, "Account with an allowed role logged in" );
							privileges( function(priv) {
								test.ok( (priv.admin == 1) && (priv.abort_events == 1), "Privileges of all roles applied" );
								test.ok( priv.run_events == 0, "Later role in role_privileges wins" );
								test.ok( priv.create_events == 1, "Default privileges kept under the roles" );

								policy({ user_privileges: { 'wren@example.net': { abort_events: 0 } } });
								login( wren('Operator'), function(err, result) {
									test.ok( !!result.handoff, "Single role string accepted" );
									privileges( function(priv) {
										test.ok( !priv.admin && (priv.run_events == 1), "Lost role loses its privileges" );
										test.ok( priv.abort_events == 0, "E-mail privileges applied after the roles" );

										policy({ allowed_roles: ['operator', 'auditor'] });
										login( wren(['auditor']), function(err, result) {
											handoff( result.handoff, function(data) {
												test.ok( !!data.session_id, "Account with an unmapped role logged in" );
												privileges( function(priv) {
													test.ok( !priv.admin && !priv.abort_events && !priv.run_events && priv.create_events, "Privileges back to defaults without a mapped role" );

													// the roles of the sign-in are checked again against the current policy
													resume( data.session_id, function(resp) {
														test.ok( resp.code == 0, "Session valid while its role is allowed" );
														policy({ allowed_roles: ['operator'] });
														resume( data.session_id, function(resp) {
															test.ok( resp.code != 0, "Session ends when its role is no longer allowed" );
															sessionGone( test, data.session_id, "Session of a removed role deleted", function() {
																setPolicy();
																test.done();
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
		},

		function testOIDCSingleUseStateAndHandoff(test) {
			// The callback always clears the state cookie, and a session can be handed out only once.
			setPolicy();
			login( {}, function(err, result) {
				test.ok( result.state_cleared, "State cookie cleared after a successful callback" );
				handoff( result.handoff, function(data) {
					test.ok( (data.code == 0) && (data.session_id == result.handoff), "First handoff succeeds" );
					handoff( result.handoff, function(data) {
						test.ok( data.code == 'oidc', "Second handoff of the same session refused" );
						resume( result.handoff, function(data) {
							test.ok( data.code == 0, "Handed out session stays valid" );
							login( { provider_error: true }, function(err, result) {
								test.ok( result.state_cleared, "State cookie cleared after a failed callback" );
								test.done();
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCSeveralAccountsSameEmail(test) {
			// Two local accounts with the same address are ambiguous: neither is linked.
			var e = env();
			putUser( { username: 'eve1', email: 'eve@example.com' }, function() {
				putUser( { username: 'eve2', email: 'Eve@Example.com' }, function() {
					expectDenied( test, { claims: { sub: 'sub-eve', email: 'eve@example.com' } }, "Several accounts with the same e-mail", function() {
						e.storage.get( 'users/eve1', function(err, eve1) {
							e.storage.get( 'users/eve2', function(err, eve2) {
								test.ok( !eve1.oidc_subject && !eve2.oidc_subject, "Neither account linked" );
								userByEmail( 'eve@example.com', function(users) {
									test.ok( users.length == 2, "No extra account created" );
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCStaleLinkAfterRecreate(test) {
			// A link to an account that was deleted and recreated under the same username is ignored.
			var e = env();
			var frank = { claims: { sub: 'sub-frank', email: 'frank@example.com' } };
			login( frank, function(err, result) {
				test.ok( !!result.handoff, "Identity linked to new account" );
				e.storage.get( 'users/frank', function(err, user) {
					var recreated = Tools.mergeHashes( user, { created: user.created - 1000, email: 'frank@example.org' } );
					delete recreated.oidc_subject;
					e.storage.put( 'users/frank', recreated, function() {
						login( frank, function(err, result) {
							test.ok( !!result.handoff, "Identity signed in again" );
							e.storage.get( 'sessions/' + result.handoff, function(err, session) {
								test.ok( session && (session.username == 'frank2'), "Stale link not followed to the recreated account: " + (session && session.username) );
								e.storage.get( 'users/frank', function(err, user) {
									test.ok( !user.oidc_subject && (user.email == 'frank@example.org'), "Recreated account untouched" );
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCDisabledAccount(test) {
			// A disabled account cannot sign in, and nothing is written to it.
			var e = env();
			setPolicy({ user_privileges: { 'gina@example.com': { admin: 1 } } });
			putUser( { username: 'gina', email: 'gina@example.com', active: 0, privileges: { admin: 0 } }, function() {
				expectDenied( test, { claims: { sub: 'sub-gina', email: 'gina@example.com' } }, "Disabled account", function() {
					e.storage.get( 'users/gina', function(err, user) {
						test.ok( !user.oidc_subject && !user.privileges.admin, "Disabled account left untouched" );
						setPolicy();
						test.done();
					} );
				}, 'disabled' );
			} );
		},

		function testOIDCClientSecretPost(test) {
			// A provider that only supports client_secret_post gets the secret in the form body.
			var e = env();
			mock.auth_methods = ['client_secret_post'];
			delete e.cronicle.oidcCache;
			login( {}, function(err, result) {
				var req = mock.token_requests[ mock.token_requests.length - 1 ];
				test.ok( !!result.handoff, "Login with client_secret_post" );
				test.ok( req.post && !req.auth, "Secret sent in the form, not in the header" );
				delete mock.auth_methods;
				delete e.cronicle.oidcCache;
				test.done();
			} );
		},

		function testOIDCIssuerAlias(test) {
			// Tokens may carry an issuer alias (as Google does), but no other issuer.
			setPolicy({ issuer_aliases: ['idp-alias.example.com'] });
			login( { claims: { iss: 'idp-alias.example.com' } }, function(err, result) {
				test.ok( !!result.handoff, "Token with issuer alias accepted" );
				expectDenied( test, { claims: { iss: 'other-idp.example.com' } }, "Unknown issuer", function() {
					setPolicy();
					test.done();
				}, 'failed' );
			} );
		},

		function testOIDCEnvironmentOverrideList(test) {
			// An environment override turns allowed_domains into a string, which must keep the hd check.
			var e = env();
			setPolicy({ allowed_domains: null, allowed_users: ['alice@example.com'] });
			process.env.CRONICLE_oidc__allowed_domains = 'example.com';
			e.server.applyConfigOverrides();
			delete process.env.CRONICLE_oidc__allowed_domains;
			test.ok( e.server.config.get('oidc').allowed_domains === 'example.com', "Override set a string" );

			expectDenied( test, { claims: { sub: 'sub-alice-personal', hd: undefined } }, "Account without hd claim", function() {
				login( {}, function(err, result) {
					test.ok( !!result.handoff, "Account with hd claim accepted" );
					setPolicy();
					test.done();
				} );
			} );
		},

		function testOIDCConfigErrors(test) {
			// A broken setup is reported and refuses single sign-on, instead of loosening anything.
			var e = env();
			var errorFor = function(conf) {
				e.server.config.set( 'oidc', Tools.mergeHashes({ client_id: CLIENT_ID }, conf) );
				return e.cronicle.getOIDCConfig().error || '';
			};
			test.ok( errorFor({ preset: 'google', allowed_users: ['alice@example.com'] }).match(/google preset requires allowed_domains/), "Google preset requires allowed_domains" );
			test.ok( !errorFor({ preset: 'google', allowed_domains: 'example.com' }), "Google preset with a domain string is valid" );
			test.ok( errorFor({ preset: 'gogle', allowed_domains: ['example.com'] }).match(/unknown preset/), "Unknown preset reported" );
			test.ok( errorFor({ allowed_domains: ['example.com'] }).match(/no issuer/), "Missing issuer reported" );
			test.ok( errorFor({ issuer: mock.issuer, allowed_domains: 7 }).match(/allowed_domains must be a list/), "Invalid list type reported" );
			test.ok( errorFor({ issuer: mock.issuer }).match(/no allowed_domains, allowed_users or allowed_roles/), "Missing lists reported" );
			test.ok( !errorFor({ issuer: mock.issuer, role_claim: 'roles', allowed_roles: 'admin' }), "Allowed roles alone are valid" );
			test.ok( errorFor({ issuer: mock.issuer, allowed_roles: ['admin'] }).match(/require role_claim/), "Allowed roles without a role claim reported" );
			test.ok( errorFor({ issuer: mock.issuer, allowed_domains: ['example.com'], role_privileges: { admin: { admin: 1 } } }).match(/require role_claim/), "Role privileges without a role claim reported" );
			test.ok( errorFor({ issuer: mock.issuer, allowed_domains: ['example.com'], role_claim: 'roles', role_privileges: 'admin' }).match(/role_privileges must be an object/), "Invalid role privileges reported" );
			test.ok( errorFor({ issuer: mock.issuer, allowed_domains: ['example.com'], role_claim: 'roles', role_privileges: { admin: 1 } }).match(/role_privileges of admin must be an object/), "Invalid privileges of a role reported" );
			test.ok( errorFor({ issuer: mock.issuer, allowed_domains: ['example.com'], role_claim: 'roles', role_privileges: { Admin: { admin: 1 }, 'admin ': { admin: 0 } } }).match(/name the role admin more than once/), "Role privileges of the same role in lower case reported" );
			test.ok( errorFor({ issuer: mock.issuer, role_claim: ['roles'], allowed_roles: ['admin'] }).match(/role_claim must be a claim name/), "Invalid role claim reported" );

			errorFor({ preset: 'google', allowed_users: ['alice@example.com'] });
			e.request.get( e.api_url + '/app/oidc_login', {}, function(err, resp) {
				test.ok( resp.headers['location'].match(/#Login\?oidc_error=misconfigured$/), "Login refused with a fixed error code" );
				test.ok( getSetCookie(resp, 'cronicle_oidc_state') === null, "No login started" );
				setPolicy();
				test.done();
			} );
		},

		function testOIDCSessionPolicyRecheck(test) {
			// Existing sessions follow the current policy: removal from the lists ends them.
			var e = env();
			var gone = function(session_id, label, callback) { sessionGone( test, session_id, label, callback ); };

			setPolicy();
			newSession( function(session_id) {
				resume( session_id, function(data) {
					test.ok( data.code == 0, "Session valid while allowed" );

					setPolicy({ allowed_users: ['someone@example.com'] });
					e.request.json( e.api_url + '/app/check_user_exists', { username: 'alice', session_id: session_id }, function(err, resp, data) {
						test.ok( data && (data.code == 'session'), "API call refused after removal from allowed_users" );
						gone( session_id, "Session deleted by API check", function() {

							setPolicy();
							newSession( function(session_id) {
								setPolicy({ allowed_domains: ['example.org'] });
								resume( session_id, function(data) {
									test.ok( data.code != 0, "Session resume refused after domain removal" );
									gone( session_id, "Session deleted on resume", function() {

										setPolicy();
										newSession( function(session_id) {
											e.server.config.set( 'oidc', { preset: 'gogle', client_id: CLIENT_ID, allowed_domains: ['example.com'] } );
											resume( session_id, function(data) {
												test.ok( data.code != 0, "Misconfigured single sign-on ends sessions" );
												setPolicy();
												test.done();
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

		function testOIDCSessionEndsOnConfigChange(test) {
			// A new issuer, or a config error that leaves the issuer and the lists intact, ends sessions.
			var e = env();
			setPolicy();
			newSession( function(session_id) {
				setPolicy({ issuer: 'https://other-idp.example.com' });
				test.ok( !e.cronicle.getOIDCConfig().error, "Config with the new issuer is valid" );
				resume( session_id, function(data) {
					test.ok( data.code != 0, "Session resume refused after the issuer changed" );
					sessionGone( test, session_id, "Session of the old issuer deleted", function() {

						setPolicy();
						newSession( function(session_id) {
							// the google preset without allowed_domains is an error, while the account list still admits alice
							setPolicy({ preset: 'google', allowed_domains: null, allowed_users: ['alice@example.com'] });
							var conf = e.cronicle.getOIDCConfig();
							test.ok( conf.error && (conf.issuer == mock.issuer), "Config error with the issuer unchanged" );
							resume( session_id, function(data) {
								test.ok( data.code != 0, "Session resume refused while the config is broken" );
								sessionGone( test, session_id, "Session deleted while the config is broken", function() {
									setPolicy();
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCLoginStateExpiry(test) {
			// The sealed login state carries its own deadline, which the server enforces.
			setPolicy();
			var now = Tools.timeNow(true);
			login( { edit_state: function(state) { state.expires = now + 5; } }, function(err, result) {
				test.ok( !!result.handoff, "Login state resealed with a later deadline accepted" );
				expectDenied( test, { edit_state: function(state) { state.expires = now - 1; } }, "Login state past its deadline", function() {
					test.done();
				}, 'expired' );
			} );
		},

		function testOIDCSessionHandoffLimits(test) {
			// The handoff needs a POST, and the server refuses it once its window has passed.
			var e = env();
			setPolicy();
			login( {}, function(err, result) {
				var session_id = result.handoff;
				e.request.get( e.api_url + '/app/oidc_session', { headers: { Cookie: 'cronicle_oidc_session=' + session_id } }, function(err, resp) {
					test.ok( resp && (resp.statusCode == 405), "Handoff through GET refused (got " + (resp && resp.statusCode) + ")" );
					handoff( session_id, function(data) {
						test.ok( (data.code == 0) && (data.session_id == session_id), "Refused GET did not use up the handoff" );

						login( {}, function(err, result) {
							var session_id = result.handoff;
							e.storage.get( 'sessions/' + session_id, function(err, session) {
								session.oidc.handoff = Tools.timeNow(true) - 1;
								e.storage.put( 'sessions/' + session_id, session, function() {
									handoff( session_id, function(data) {
										test.ok( data.code == 'oidc', "Handoff refused after its window" );
										test.done();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCSocketPolicyRecheck(test) {
			// The real-time connection of the web UI applies the same policy as API calls.
			var e = env();
			var sockets = [];
			var connect = function(session_id, callback) {
				var handlers = {};
				var socket = {
					id: 'unit-oidc-socket-' + sockets.length,
					emitted: {},
					request: { connection: { remoteAddress: '127.0.0.1' } },
					client: { conn: { remoteAddress: '127.0.0.1' } },
					on: function(name, handler) { handlers[name] = handler; },
					emit: function(name, data) { socket.emitted[name] = data; },
					disconnect: function() { socket.closed = true; }
				};
				sockets.push( handlers );
				e.cronicle.handleNewSocket( socket );
				handlers.authenticate({ token: session_id });
				setTimeout( function() { callback(socket); }, 100 );
			};
			var disconnect = function() {
				sockets.forEach( function(handlers) { handlers.disconnect(); } );
			};

			setPolicy();
			newSession( function(session_id) {
				connect( session_id, function(open_socket) {
					test.ok( open_socket._pixl_auth && !open_socket.emitted.auth_failure, "Socket authenticated while allowed" );

					setPolicy({ allowed_users: ['someone@example.com'] });
					connect( session_id, function(socket) {
						test.ok( !socket._pixl_auth && !socket._pixl_user, "Socket refused after removal from allowed_users" );
						test.ok( socket.emitted.auth_failure && socket.emitted.auth_failure.description.match(/single sign-on access has ended/), "Socket told why" );
						test.ok( open_socket.closed && !open_socket._pixl_auth, "Open socket of the ended session disconnected" );
						sessionGone( test, session_id, "Session deleted by socket check", function() {

							// a password session that the policy ends is told so
							e.server.config.set( 'oidc', null );
							putLocalUser( 'sam', 'sam@other.example', 'sampass', {}, function() {
								passwordLogin( 'sam', 'sampass', function(data) {
									setPolicy();
									connect( data.session_id, function(socket) {
										test.ok( !socket._pixl_auth, "Socket of a non-admin password session refused" );
										test.ok( socket.emitted.auth_failure && socket.emitted.auth_failure.description.match(/password session has ended/), "Password session told why: " + JSON.stringify(socket.emitted.auth_failure) );
										disconnect();
										test.done();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCPasswordResetBlocked(test) {
			// Accounts linked to single sign-on cannot set a password through the e-mail reset flow,
			// and asking for a recovery e-mail does not tell them apart from unknown accounts.
			var e = env();
			var key = crypto.randomBytes(32).toString('hex');
			var forgot = function(username, email, callback) {
				e.request.json( e.api_url + '/user/forgot_password', { username: username, email: email }, function(err, resp, data) {
					callback({ status: resp && resp.statusCode, data: data });
				} );
			};
			e.storage.get( 'users/alice', function(err, alice) {
				test.ok( !!alice.oidc_subject, "Account is linked" );
				forgot( 'nobody', 'nobody@example.com', function(unknown) {
					forgot( 'alice', 'alice@example.com', function(linked) {
						test.ok( unknown.data && (unknown.data.code == 0), "Unknown account gets the usual answer" );
						test.ok( JSON.stringify(linked) == JSON.stringify(unknown), "Linked account gets the same answer: " + JSON.stringify(linked) );
						
						e.storage.put( 'password_recovery/' + key, { key: key, username: 'alice' }, function() {
							e.request.json( e.api_url + '/user/reset_password', { username: 'alice', new_password: 'chosen-password', key: key }, function(err, resp, data) {
								test.ok( data && (data.code != 0), "Password reset refused" );
								e.storage.get( 'users/alice', function(err, user) {
									test.ok( user.password === alice.password, "Password unchanged" );
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCNoSelfRegistration(test) {
			// With `free_accounts`, anyone could register an account under somebody else's e-mail
			// address, which a later single sign-on login of that person would link to.
			var e = env();
			var usermgr_config = e.cronicle.usermgr.config;
			var oscar = { username: 'oscar', full_name: 'Oscar', email: 'harry@example.com', password: 'oscarpass' };
			usermgr_config.set( 'free_accounts', 1 );
			setPolicy();
			api( 'user/create', oscar, function(data) {
				test.ok( (data.code != 0) && String(data.description).match(/single sign-on/), "Self-registration refused: " + JSON.stringify(data) );
				e.storage.get( 'users/oscar', function(err, user) {
					test.ok( !user, "No account created" );

					// administrators still create accounts
					passwordLogin( 'admin', 'admin', function(data) {
						api( 'user/admin_create', Tools.mergeHashes(oscar, { username: 'oscar2', email: 'oscar2@example.org', session_id: data.session_id }), function(data) {
							test.ok( data.code == 0, "Administrator creates an account: " + JSON.stringify(data) );

							// without single sign-on, self-registration works as configured
							e.server.config.set( 'oidc', null );
							api( 'user/create', Tools.mergeHashes(oscar, { username: 'oscar3', email: 'oscar3@example.org' }), function(data) {
								test.ok( data.code == 0, "Self-registration unaffected without OIDC config" );
								usermgr_config.set( 'free_accounts', 0 );
								setPolicy();
								test.done();
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCProtectedUserFields(test) {
			// A local user cannot move their account to somebody else's e-mail address, nor set the
			// fields single sign-on relies on, through their own account settings.
			var e = env();
			e.server.config.set( 'oidc', null );
			putLocalUser( 'peggy', 'peggy@example.org', 'peggypass', { admin: 0 }, function() {
				passwordLogin( 'peggy', 'peggypass', function(data) {
					var session_id = data.session_id;
					var update = function(params, callback) {
						api( 'user/update', Tools.mergeHashes({ username: 'peggy', old_password: 'peggypass', session_id: session_id }, params), callback );
					};
					test.ok( !!session_id, "Password session from before single sign-on" );

					setPolicy({ user_privileges: { 'iris@example.com': { admin: 1 } } });
					update( { email: 'Iris@Example.com' }, function(data) {
						test.ok( (data.code != 0) && String(data.description).match(/e-mail address/), "E-mail change refused: " + JSON.stringify(data) );
						update( { email: ' PEGGY@example.org ', full_name: 'Peggy Example', oidc_subject: 'forged', oidc_privileges: 1, oidc_only: 0, created: 1 }, function(data) {
							test.ok( data.code == 0, "Other changes accepted: " + JSON.stringify(data) );
							e.storage.get( 'users/peggy', function(err, user) {
								test.ok( user.full_name == 'Peggy Example', "Allowed field changed" );
								test.ok( !('oidc_subject' in user) && !('oidc_privileges' in user) && !('oidc_only' in user), "Single sign-on fields not set" );
								test.ok( user.created > 1, "Creation time unchanged" );

								// the identity that owns the address gets an account of its own
								login( { claims: { sub: 'sub-iris', email: 'iris@example.com' } }, function(err, result) {
									e.storage.get( 'sessions/' + result.handoff, function(err, session) {
										test.ok( session && (session.username != 'peggy'), "Identity not linked to the local account" );
										e.storage.get( 'users/peggy', function(err, user) {
											test.ok( !user.oidc_subject && !user.privileges.admin, "Local account unchanged" );
											test.done();
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCLinkedAccountLosesPassword(test) {
			// An e-mail address put on a local account before single sign-on was enabled: the link
			// makes the account single sign-on only, so whoever knew its password is out.
			var e = env();
			e.server.config.set( 'oidc', null );
			putLocalUser( 'trent', 'judy@example.com', 'trentpass', { admin: 0 }, function() {
				passwordLogin( 'trent', 'trentpass', function(data) {
					var old_session = data.session_id;
					test.ok( !!old_session, "Password session from before single sign-on" );

					setPolicy({ user_privileges: { 'judy@example.com': { admin: 1 } } });
					login( { claims: { sub: 'sub-judy', email: 'judy@example.com' } }, function(err, result) {
						handoff( result.handoff, function(data) {
							var sso_session = data.session_id;
							e.storage.get( 'users/trent', function(err, user) {
								test.ok( user.oidc_subject && user.privileges.admin, "Identity linked to the account, with its privileges" );
								test.ok( user.oidc_only, "Account is single sign-on only" );

								api( 'user/admin_get_users', { session_id: old_session }, function(data) {
									test.ok( data.code != 0, "Old session has no privileges in the user editor API: " + JSON.stringify(data) );
									resume( old_session, function(data) {
										test.ok( data.code != 0, "Old session refused on resume" );
										sessionGone( test, old_session, "Old session deleted", function() {
											resume( sso_session, function(data) {
												test.ok( (data.code == 0) && (data.username == 'trent'), "Single sign-on session works" );

												// an administrator may set a password, but admin rights from
												// single sign-on never open password login
												api( 'user/admin_update', { username: 'trent', new_password: 'newpass', session_id: sso_session }, function(data) {
													test.ok( data.code == 0, "Password set by an administrator" );
													passwordLogin( 'trent', 'newpass', function(data) {
														test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Password login refused as a wrong password: " + JSON.stringify(data) );
														passwordLogin( 'trent', 'trentpass', function(data) {
															test.ok( data.code != 0, "Old password refused" );
															test.done();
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
		},

		function testOIDCLinkedPasswordInvalidated(test) {
			// The old password stops working even when single sign-on is turned off again.
			var e = env();
			e.server.config.set( 'oidc', null );
			putLocalUser( 'kate', 'kate@example.com', 'katepass', { admin: 0 }, function() {
				setPolicy();
				login( { claims: { sub: 'sub-kate', email: 'kate@example.com' } }, function(err, result) {
					test.ok( !!result.handoff, "Identity linked" );
					e.server.config.set( 'oidc', null );
					passwordLogin( 'kate', 'katepass', function(data) {
						test.ok( data.code != 0, "Old password invalidated: " + JSON.stringify(data) );
						setPolicy();

						// accounts created by single sign-on are single sign-on only, even when the
						// default privileges make them administrators
						var usermgr_config = e.cronicle.usermgr.config;
						var defaults = usermgr_config.get('default_privileges');
						usermgr_config.set( 'default_privileges', Tools.mergeHashes(defaults, { admin: 1 }) );
						login( { claims: { sub: 'sub-uma', email: 'uma@example.com' } }, function(err, result) {
							usermgr_config.set( 'default_privileges', defaults );
							e.storage.get( 'users/uma', function(err, user) {
								test.ok( user && user.privileges.admin && user.oidc_only, "New administrator account is single sign-on only" );
								test.done();
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCLinkedLocalAdminKeepsPassword(test) {
			// A local administrator linked by e-mail keeps break-glass password login.
			var e = env();
			e.server.config.set( 'oidc', null );
			putLocalUser( 'victor', 'victor@example.com', 'victorpass', { admin: 1 }, function() {
				passwordLogin( 'victor', 'victorpass', function(data) {
					var old_session = data.session_id;
					setPolicy();
					login( { claims: { sub: 'sub-victor', email: 'victor@example.com' } }, function(err, result) {
						e.storage.get( 'users/victor', function(err, user) {
							test.ok( user.oidc_subject && !user.oidc_only, "Linked, not single sign-on only" );
							passwordLogin( 'victor', 'victorpass', function(data) {
								test.ok( data.code == 0, "Break-glass password login still works" );
								resume( old_session, function(data) {
									test.ok( data.code == 0, "Password session kept" );
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCPasswordSessionEndsWhenSSOReturns(test) {
			// A single sign-on account that got a password from an administrator while single
			// sign-on was off: its password session ends once single sign-on is back.
			var e = env();
			setPolicy();
			login( { claims: { sub: 'sub-wendy', email: 'wendy@example.com' } }, function(err, result) {
				test.ok( !!result.handoff, "Account created by single sign-on" );
				e.storage.get( 'users/wendy', function(err, user) {
					// date the link back, so the password session below is newer than it
					user.oidc_only -= 60;
					e.storage.put( 'users/wendy', user, function() {
						e.server.config.set( 'oidc', null );
						passwordLogin( 'admin', 'admin', function(data) {
							api( 'user/admin_update', { username: 'wendy', new_password: 'wendypass', session_id: data.session_id }, function(data) {
								test.ok( data.code == 0, "Password set by an administrator" );
								passwordLogin( 'wendy', 'wendypass', function(data) {
									var session_id = data.session_id;
									test.ok( !!session_id, "Password login without single sign-on: " + JSON.stringify(data) );
									resume( session_id, function(data) {
										test.ok( data.code == 0, "Password session works without single sign-on" );

										setPolicy();
										resume( session_id, function(data) {
											test.ok( data.code != 0, "Password session refused once single sign-on is back" );
											sessionGone( test, session_id, "Password session deleted", function() {
												test.done();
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

		function testOIDCOldSessionEndsWithoutSSO(test) {
			// A password session from before the link stays ended after single sign-on is removed
			// from the config, so it never gets the privileges mapped to the identity.
			var e = env();
			e.server.config.set( 'oidc', null );
			putLocalUser( 'nadia', 'nadia@example.com', 'nadiapass', { admin: 0 }, function() {
				passwordLogin( 'nadia', 'nadiapass', function(data) {
					var old_session = data.session_id;
					test.ok( !!old_session, "Password session from before single sign-on" );

					setPolicy({ user_privileges: { 'nadia@example.com': { admin: 1 } } });
					login( { claims: { sub: 'sub-nadia', email: 'nadia@example.com' } }, function(err, result) {
						e.storage.get( 'users/nadia', function(err, user) {
							test.ok( user.oidc_only && user.privileges.admin, "Linked with administrator privileges" );

							e.server.config.set( 'oidc', null );
							api( 'user/admin_get_users', { session_id: old_session }, function(data) {
								test.ok( data.code != 0, "Old session has no privileges in the user editor API: " + JSON.stringify(data) );
								resume( old_session, function(data) {
									test.ok( data.code != 0, "Old session refused on resume" );
									sessionGone( test, old_session, "Old session deleted", function() {
										setPolicy();
										test.done();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCAdminChangesEmail(test) {
			// Administrators may change the e-mail address of any account while single sign-on is on.
			var e = env();
			setPolicy();
			putLocalUser( 'quinn', 'quinn@example.org', 'quinnpass', { admin: 0 }, function() {
				passwordLogin( 'admin', 'admin', function(data) {
					api( 'user/admin_update', { username: 'quinn', email: 'quinn@example.com', session_id: data.session_id }, function(data) {
						test.ok( data.code == 0, "Administrator changes the e-mail address: " + JSON.stringify(data) );
						e.storage.get( 'users/quinn', function(err, user) {
							test.ok( user.email == 'quinn@example.com', "E-mail address changed" );
							test.done();
						} );
					} );
				} );
			} );
		},

		function testOIDCLocalLoginPolicy(test) {
			// Password login stays available for administrators only, unless disabled.
			var e = env();
			var salt = 'unit-salt';
			var dave = {
				username: 'dave', full_name: 'Dave', email: 'dave@example.org', active: 1,
				created: Tools.timeNow(true), modified: Tools.timeNow(true), salt: salt,
				password: e.server.User.generatePasswordHash('davepass', salt), privileges: { admin: 0 }
			};
			e.storage.put( 'users/dave', dave, function() {
				passwordLogin( 'admin', 'admin', function(data) {
					test.ok( data.code == 0, "Administrator can use password login (break-glass)" );
					passwordLogin( 'dave', 'davepass', function(data) {
						test.ok( (data.code != 0) && data.description.match(/limited to administrators/), "Non-admin password login refused" );
						
						setPolicy({ local_login: false });
						passwordLogin( 'admin', 'admin', function(data) {
							test.ok( (data.code != 0) && data.description.match(/incorrect/), "Password login disabled entirely, answered as a wrong password" );

							// a broken single sign-on config never opens password login (fail closed)
							e.server.config.set( 'oidc', { preset: 'gogle', client_id: CLIENT_ID, allowed_domains: ['example.com'], local_login: false } );
							passwordLogin( 'admin', 'admin', function(data) {
								test.ok( (data.code != 0) && data.description.match(/incorrect/), "Unknown preset keeps password login disabled" );

								e.server.config.set( 'oidc', { client_id: CLIENT_ID, allowed_domains: ['example.com'] } );
								passwordLogin( 'dave', 'davepass', function(data) {
									test.ok( (data.code != 0) && data.description.match(/limited to administrators/), "Missing issuer keeps password login limited" );

									// without single sign-on everything is back to normal
									e.server.config.set( 'oidc', null );
									passwordLogin( 'dave', 'davepass', function(data) {
										test.ok( data.code == 0, "Password login unaffected without OIDC config" );
										test.done();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},
		
		function testOIDCMissingClientID(test) {
			// Settings without a client ID (a misspelled key, for example) are a configuration error,
			// which keeps password login closed, as is an `oidc` that is not an object, while an empty
			// `oidc` or one with nothing but empty values is no setup.
			var e = env();
			var configFor = function(conf) {
				e.server.config.set( 'oidc', conf );
				return e.cronicle.getOIDCConfig();
			};
			test.ok( configFor({}) === null, "Empty object is not a single sign-on setup" );
			test.ok( configFor({ client_id: '', client_secret: null, allowed_domains: [], user_privileges: {} }) === null, "Empty values are not a single sign-on setup" );
			[ null, '', [], false, 0 ].forEach( function(value) {
				test.ok( configFor(value) === null, "Empty or false oidc is not a single sign-on setup: " + JSON.stringify(value) );
			} );
			test.ok( configFor({ local_login: false }).error.match(/no client_id/), "A setting without client_id is reported" );
			[ 'x', 'false', true, 1, ['example.com'] ].forEach( function(value) {
				var conf = configFor(value);
				test.ok( conf && conf.error.match(/oidc is not an object/) && conf.local_login, "oidc that is not an object is reported: " + JSON.stringify(value) );
			} );

			var typo = { preset: 'google', clientid: CLIENT_ID, client_secret: CLIENT_SECRET, allowed_domains: ['example.com'], local_login: false };
			test.ok( configFor(typo).error.match(/no client_id/), "Misspelled client_id is reported" );
			putLocalUser( 'tess', 'tess@example.org', 'tesspass', { admin: 0 }, function() {
				passwordLogin( 'tess', 'tesspass', function(data) {
					test.ok( (data.code != 0) && data.description.match(/incorrect/), "Misspelled client_id keeps password login disabled: " + JSON.stringify(data) );

					configFor({ clientid: CLIENT_ID, allowed_domains: ['example.com'] });
					passwordLogin( 'tess', 'tesspass', function(data) {
						test.ok( (data.code != 0) && data.description.match(/limited to administrators/), "Misspelled client_id keeps password login limited" );
						passwordLogin( 'admin', 'admin', function(data) {
							test.ok( data.code == 0, "Administrators keep password login (break-glass)" );
							e.request.get( e.api_url + '/app/oidc_login', {}, function(err, resp) {
								test.ok( resp.headers['location'].match(/#Login\?oidc_error=misconfigured$/), "Single sign-on refused with a fixed error code" );

								configFor('x');
								passwordLogin( 'tess', 'tesspass', function(data) {
									test.ok( (data.code != 0) && data.description.match(/limited to administrators/), "oidc that is not an object keeps password login limited" );
									setPolicy();
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCPasswordSessionFromBeforeSSO(test) {
			// Password sessions opened before single sign-on was configured follow the password
			// login policy as soon as it is: administrators keep them for break-glass access,
			// other accounts lose them, and with local_login false nobody keeps one.
			var e = env();
			e.server.config.set( 'oidc', null );
			putLocalUser( 'carol', 'carol@other.example', 'carolpass', { create_events: 1, edit_events: 1, run_events: 1 }, function() {
				passwordLogin( 'carol', 'carolpass', function(data) {
					var carol_resume = data.session_id;
					passwordLogin( 'carol', 'carolpass', function(data) {
						var carol_api = data.session_id;
						passwordLogin( 'admin', 'admin', function(data) {
							var admin_session = data.session_id;
							test.ok( carol_resume && carol_api && admin_session, "Password sessions from before single sign-on" );

							setPolicy();
							resume( admin_session, function(data) {
								test.ok( data.code == 0, "Administrator session kept (break-glass)" );
								resume( carol_resume, function(data) {
									test.ok( data.code != 0, "Non-admin session refused on resume" );
									test.ok( data.description.match(/password session has ended/), "Told that the password session ended: " + data.description );
									sessionGone( test, carol_resume, "Non-admin session deleted", function() {

										setPolicy({ local_login: false });
										var event = {
											session_id: carol_api, title: 'Event From An Old Session', enabled: 1, category: 'general',
											plugin: 'shellplug', target: 'allgrp', timing: false, params: { script: "#!/bin/sh\necho hi\n" }
										};
										api( 'app/create_event', event, function(data) {
											test.ok( data.code == 'session', "Old non-admin session cannot create events: " + JSON.stringify(data) );
											resume( admin_session, function(data) {
												test.ok( data.code != 0, "Administrator session refused with local_login false" );
												sessionGone( test, admin_session, "Administrator session deleted", function() {
													setPolicy();
													test.done();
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

		function testOIDCSessionOfDeletedAccount(test) {
			// A single sign-on session ends with its account, and never carries over to a later
			// account that single sign-on creates under the same username for someone else.
			setPolicy({ allowed_domains: ['example.com', 'example.org'] });
			putUser( { username: 'olga', email: 'olga@example.com', created: Tools.timeNow(true) - 60 }, function() {
				login( { claims: { sub: 'sub-olga-com', email: 'olga@example.com', hd: 'example.com' } }, function(err, result) {
					var old_session = result.handoff;
					resume( old_session, function(data) {
						test.ok( (data.code == 0) && (data.username == 'olga'), "First person signed in to the existing account" );
						passwordLogin( 'admin', 'admin', function(data) {
							api( 'user/admin_delete', { username: 'olga', session_id: data.session_id }, function(data) {
								test.ok( data.code == 0, "Account deleted: " + JSON.stringify(data) );
								login( { claims: { sub: 'sub-olga-org', email: 'olga@example.org', hd: 'example.org' } }, function(err, result) {
									resume( result.handoff, function(data) {
										test.ok( (data.code == 0) && (data.username == 'olga') && (data.user.email == 'olga@example.org'), "Second person got a new account with the same username" );
										resume( old_session, function(data) {
											test.ok( data.code != 0, "Session of the deleted account refused: " + JSON.stringify(data.user || data) );
											sessionGone( test, old_session, "Session of the deleted account deleted", function() {
												setPolicy();
												test.done();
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

		function testOIDCCookieAttributes(test) {
			// Both cookies are hidden from scripts.  The state cookie must come back with the
			// cross-site redirect from the provider (Lax), the session handoff never does (Strict).
			var e = env();
			setPolicy();
			e.request.get( e.api_url + '/app/oidc_login', {}, function(err, resp) {
				var state = getSetCookieHeader( resp, 'cronicle_oidc_state' );
				test.ok( state.match(/;\s*HttpOnly(;|$)/i), "State cookie is HttpOnly: " + state );
				test.ok( state.match(/;\s*SameSite=Lax(;|$)/i), "State cookie is SameSite=Lax: " + state );

				login( {}, function(err, result) {
					var handoff = getSetCookieHeader( result.response, 'cronicle_oidc_session' );
					test.ok( !!result.handoff, "Session handoff cookie set" );
					test.ok( handoff.match(/;\s*HttpOnly(;|$)/i), "Session handoff cookie is HttpOnly: " + handoff );
					test.ok( handoff.match(/;\s*SameSite=Strict(;|$)/i), "Session handoff cookie is SameSite=Strict: " + handoff );
					test.done();
				} );
			} );
		},

		function testOIDCLogoutAtProvider(test) {
			// The logout of a single sign-on session sends the browser to the provider's
			// end_session_endpoint (RP-Initiated Logout), which sends it back with the state.
			var e = env();
			setPolicy();
			delete e.cronicle.oidcCache;
			newSession( function(session_id) {
				// the address the provider sends the browser back to comes from base_app_url, never from the request
				e.request.json( e.api_url + '/user/logout', { session_id: session_id }, { headers: { Host: 'other.example.com' } }, function(err, resp, data) {
					test.ok( data && (data.code == 0), "Logged out" );
					var location = new URL( (data && data.location) || 'http://invalid/' );
					var params = location.searchParams;
					var hint = OIDCToken.decode( params.get('id_token_hint') );
					test.ok( location.origin + location.pathname == mock.issuer + '/logout', "Sent to end_session_endpoint: " + location );
					test.ok( params.get('tenant') == 't1', "Query of end_session_endpoint kept" );
					test.ok( hint && (hint.claims.aud == CLIENT_ID) && (hint.claims.sub == 'sub-alice') && (hint.claims.iss == mock.issuer), "id_token_hint is the ID token of the sign-in" );
					test.ok( params.get('client_id') == CLIENT_ID, "client_id sent" );
					test.ok( params.get('post_logout_redirect_uri') == 'http://localhost:4012/api/app/oidc_logout_callback', "post_logout_redirect_uri derived from base_app_url" );
					var state = params.get('state') || '';
					test.ok( state.length >= 32, "Random state sent" );

					var cookie = getSetCookieHeader( resp, 'cronicle_oidc_logout' );
					test.ok( cookie.match(/;\s*Path=\/api\/app\/oidc_logout_callback(;|$)/i), "Logout state cookie only for the logout callback: " + cookie );
					test.ok( cookie.match(/;\s*HttpOnly(;|$)/i), "Logout state cookie is HttpOnly" );
					test.ok( cookie.match(/;\s*SameSite=Lax(;|$)/i), "Logout state cookie survives the redirect back from the provider" );
					var sealed = getSetCookie( resp, 'cronicle_oidc_logout' );

					var back = function(query, cookie, callback) {
						var headers = cookie ? { Cookie: 'cronicle_oidc_logout=' + encodeURIComponent(cookie) } : {};
						e.request.get( e.api_url + '/app/oidc_logout_callback' + query, { headers: headers }, function(err, resp) {
							callback( resp.statusCode, resp.headers['location'], getSetCookie(resp, 'cronicle_oidc_logout') === '' );
						} );
					};
					sessionGone( test, session_id, "Session deleted", function() {
						back( '?state=' + encodeURIComponent(state), sealed, function(status, location, cleared) {
							test.ok( (status == 302) && (location == 'http://localhost:4012/#Login?oidc_logout=1'), "Back with the state: logout confirmed (" + location + ")" );
							test.ok( cleared, "Logout state cookie is single use" );
							back( '?state=other', sealed, function(status, location) {
								test.ok( location == 'http://localhost:4012/#Login', "Another state: login page only (" + location + ")" );
								back( '?state=' + encodeURIComponent(state), '', function(status, location) {
									test.ok( location == 'http://localhost:4012/#Login', "No cookie: login page only (" + location + ")" );
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testOIDCLogoutStaysLocal(test) {
			// Without everything the logout at the provider needs, the logout is local, as in
			// Cronicle v1, and never fails because of the provider.
			var e = env();
			var cases = [
				{ label: "Password session", password: true },
				{ label: "No end_session_endpoint in discovery", before: function() { mock.end_session_endpoint = undefined; } },
				{ label: "Provider unavailable", before: function() { mock.unavailable = true; } },
				{ label: "Session from an earlier version, without an ID token", session: function(session) { delete session.oidc.id_token; } },
				{ label: "Session of another issuer", session: function(session) { session.oidc.issuer = 'https://other.example.com'; } }
			];
			setPolicy();
			putLocalUser( 'logan', 'logan@example.com', 'loganpass', { admin: 1 }, function() {
				async.eachSeries( cases, function(row, callback) {
					var start = function(callback) {
						if (row.password) return passwordLogin( 'logan', 'loganpass', function(data) { callback(data.session_id); } );
						newSession( function(session_id) {
							if (!row.session) return callback(session_id);
							e.storage.get( 'sessions/' + session_id, function(err, session) {
								row.session( session );
								e.storage.put( 'sessions/' + session_id, session, function() { callback(session_id); } );
							} );
						} );
					};
					start( function(session_id) {
						test.ok( !!session_id, row.label + ": signed in" );
						if (row.before) row.before();
						delete e.cronicle.oidcCache;
						e.request.json( e.api_url + '/user/logout', { session_id: session_id }, function(err, resp, data) {
							test.ok( data && (data.code == 0) && !data.location, row.label + ": logged out locally (" + JSON.stringify(data) + ")" );
							test.ok( getSetCookie(resp, 'cronicle_oidc_logout') === null, row.label + ": no logout state cookie" );
							mock.end_session_endpoint = mock.issuer + '/logout?tenant=t1';
							mock.unavailable = false;
							delete e.cronicle.oidcCache;
							sessionGone( test, session_id, row.label + ": session deleted", callback );
						} );
					} );
				},
				function() { test.done(); } );
			} );
		},

		function testOIDCDiscoveryEndpointScheme(test) {
			// An https issuer cannot send the browser, the code or the client secret over plain http.
			var e = env();
			var issuer = 'https://idp.example.com';
			var discovery = null;
			var request_json = e.cronicle.oidcRequestJSON;
			e.cronicle.oidcRequestJSON = function(url, options, callback) { callback( null, discovery ); };

			var endpoints = function() {
				return { issuer: issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks' };
			};
			var load = function(meta, callback) {
				delete e.cronicle.oidcCache;
				discovery = meta;
				e.cronicle.getOIDCProvider( { issuer: issuer }, function(err) { callback( err ? err.message : '' ); } );
			};
			load( endpoints(), function(error) {
				test.ok( !error, "https endpoints accepted: " + error );
				async.eachSeries( ['authorization_endpoint', 'token_endpoint', 'jwks_uri'], function(name, callback) {
					var meta = endpoints();
					meta[name] = meta[name].replace(/^https:/, 'http:');
					load( meta, function(error) {
						test.ok( error.indexOf('invalid ' + name) > -1, "http " + name + " refused: " + error );
						callback();
					} );
				},
				function() {
					// the end_session_endpoint is optional, and only used by the logout, which sends the
					// browser there with the ID token: an http one is refused there, and the logout stays local
					setPolicy({ issuer: issuer });
					var logout = function(endpoint, callback) {
						delete e.cronicle.oidcCache;
						discovery = Tools.mergeHashes( endpoints(), { end_session_endpoint: endpoint } );
						var args = { session: { oidc: { issuer: issuer, id_token: 'unused' } }, setCookie: function() {} };
						e.cronicle.startOIDCLogout( args, function() { callback( args.resp ? args.resp.location : '' ); } );
					};
					logout( issuer + '/logout', function(location) {
						test.ok( location.indexOf(issuer + '/logout?') === 0, "https end_session_endpoint used: " + location );
						logout( 'http://idp.example.com/logout', function(location) {
							test.ok( !location, "http end_session_endpoint refused: " + location );
							e.cronicle.oidcRequestJSON = request_json;
							delete e.cronicle.oidcCache;
							setPolicy();
							test.done();
						} );
					} );
				} );
			} );
		},

		function testOIDCPasswordLoginSameAnswer(test) {
			// A password login that the user module would refuse as malformed gets that answer for
			// every account, so it does not reveal which accounts are single sign-on only.
			var e = env();
			var cases = [
				{ suffix: '!', password: 'some-password' },
				{ suffix: '', password: "\n" }
			];
			setPolicy();
			login( { claims: { sub: 'sub-yara', email: 'yara@example.com' } }, function(err, result) {
				test.ok( !result.error, "Single sign-on account created: " + result.error );
				async.eachSeries( cases, function(item, callback) {
					// yara: single sign-on only, admin: password account, nobody: missing
					async.mapSeries( ['yara', 'admin', 'nobody'], function(username, callback) {
						passwordLogin( username + item.suffix, item.password, function(data) { callback( null, data ); } );
					}, function(err, answers) {
						test.ok( answers[0].code != 0, "Malformed login refused: " + JSON.stringify(answers[0]) );
						test.ok( (answers[0].code == answers[1].code) && (answers[0].description == answers[1].description) && (answers[0].code == answers[2].code) && (answers[0].description == answers[2].description), "Same answer for every account: " + JSON.stringify(answers) );
						callback();
					} );
				}, function() { test.done(); } );
			} );
		},

		function testOIDCLocalLoginOffNotCounted(test) {
			// With `local_login` false nobody logs in with a password, so wrong passwords are not
			// counted and anyone who knows the name of a linked administrator cannot lock it.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			setPolicy({ local_login: false });
			async.timesSeries( max + 1, function(idx, callback) {
				passwordLogin( 'admin', 'wrong-' + idx, function(data) {
					test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Password login refused as a wrong password: " + JSON.stringify(data) );
					callback();
				} );
			}, function() {
				setPolicy();
				passwordLogin( 'admin', 'admin', function(data) {
					test.ok( data.code == 0, "Break-glass password login works once local_login is back on: " + JSON.stringify(data) );
					test.done();
				} );
			} );
		},

		function testOIDCLoginLiftsLockout(test) {
			// Too many wrong passwords lock password login of an account for a while, without ending
			// its sessions.  A single sign-on login lifts that lock, as the provider has just confirmed
			// the identity, and also a lock that an earlier version left until a password reset,
			// which accounts linked to single sign-on cannot use.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			test.ok( max > 0, "Wrong passwords are limited per hour" );
			var wanda = { claims: { sub: 'sub-wanda', email: 'wanda@example.com' } };
			e.server.config.set( 'oidc', null );
			putLocalUser( 'wanda', 'wanda@example.com', 'wandapass', { admin: 1 }, function() {
				setPolicy();
				login( wanda, function(err, result) {
					handoff( result.handoff, function(data) {
						var old_session = data.session_id;
						wrongPasswords( 'wanda', max + 1, function() {
							passwordLogin( 'wanda', 'wandapass', function(data) {
								test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Password login of the administrator locked: " + JSON.stringify(data) );
								resume( old_session, function(data) {
									test.ok( (data.code == 0) && (data.username == 'wanda'), "The lock does not end sessions: " + JSON.stringify(data) );
									login( wanda, function(err, result) {
										handoff( result.handoff, function(data) {
											test.ok( !!data.session_id, "Single sign-on works while password login is locked: " + JSON.stringify(data) );
											passwordLogin( 'wanda', 'wandapass', function(data) {
												test.ok( data.code == 0, "Single sign-on lifts the lock: " + JSON.stringify(data) );

												// a lock left by an earlier version, until a password reset
												e.storage.get( 'users/wanda', function(err, user) {
													user.force_password_reset = 1;
													user.fl_count = max + 1;
													user.fl_date_code = Math.floor( Tools.timeNow() / 3600 );
													e.storage.put( 'users/wanda', user, function() {
														passwordLogin( 'wanda', 'wandapass', function(data) {
															test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Earlier lock refuses the right password as a wrong one: " + JSON.stringify(data) );
															login( wanda, function(err, result) {
																handoff( result.handoff, function(data) {
																	e.storage.get( 'users/wanda', function(err, user) {
																		test.ok( !user.force_password_reset && !user.fl_count && !user.fl_date_code, "Single sign-on clears the earlier lock" );
																		passwordLogin( 'wanda', 'wandapass', function(data) {
																			test.ok( data.code == 0, "Break-glass password login works again" );

																			login( { claims: { sub: 'sub-xena', email: 'xena@example.com' } }, function(err, result) {
																				handoff( result.handoff, function(data) {
																					var sso_session = data.session_id;
																					wrongPasswords( 'xena', max + 1, function() {
																						passwordLogin( 'xena', 'wrong', function(data) {
																							test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Single sign-on only account answers as a wrong password: " + JSON.stringify(data) );
																							e.storage.get( 'users/xena', function(err, user) {
																								test.ok( user.oidc_only && !user.force_password_reset && !user.fl_count, "Nothing stored in a single sign-on only account" );
																								resume( sso_session, function(data) {
																									test.ok( (data.code == 0) && (data.username == 'xena'), "Single sign-on session still resumes: " + JSON.stringify(data) );
																									test.done();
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
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testPasswordLockIsTemporary(test) {
			// Too many wrong passwords lock password login of an account until an hour after the
			// first one.  Answers slow down with each wrong password up to a ceiling, the right
			// password is refused while locked, the sessions of the account go on, and the lock ends
			// by itself.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			var times = [];
			e.server.config.set( 'oidc', null );
			putLocalUser( 'lena', 'lena@example.org', 'lenapass', {}, function() {
				passwordLogin( 'lena', 'lenapass', function(data) {
					test.ok( data.code == 0, "Password login works: " + JSON.stringify(data) );
					var session_id = data.session_id;
					async.timesSeries( max + 1, function(idx, callback) {
						timedLogin( 'lena', 'wrong-' + idx, function(data, ms) {
							test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Wrong password refused: " + JSON.stringify(data) );
							times.push( ms );
							callback();
						} );
					}, function() {
						test.ok( times[0] >= 230, "The first wrong password is answered after a delay: " + times[0] + " ms" );
						for (var idx = 1; idx < times.length; idx++) {
							test.ok( times[idx] >= times[idx - 1] - 50, "The delay does not shrink: " + times.join(', ') + " ms" );
						}
						test.ok( times[max - 1] > times[0] + 1000, "The delay grows: " + times.join(', ') + " ms" );
						test.ok( times[max] < 5000, "The delay has a ceiling: " + times.join(', ') + " ms" );

						timedLogin( 'lena', 'lenapass', function(data, ms) {
							test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Right password refused as a wrong one while locked: " + JSON.stringify(data) );
							test.ok( ms >= 3900, "Locked answer is delayed: " + ms + " ms" );
							resume( session_id, function(data) {
								test.ok( (data.code == 0) && (data.username == 'lena'), "Session resumes while locked: " + JSON.stringify(data) );
								e.storage.get( 'users/lena', function(err, user) {
									test.ok( !user.force_password_reset && !user.fl_count, "Nothing stored in the account" );

									// an hour after the first wrong password, and two hours of the delays
									var failures = e.cronicle.passwordLoginFailures && e.cronicle.passwordLoginFailures.get('lena');
									test.ok( !!failures, "Wrong passwords counted" );
									if (failures) failures.start -= 3600 * 1000;
									e.cronicle.passwordLoginSketch.start -= 2 * 3600 * 1000;
									passwordLogin( 'lena', 'lenapass', function(data) {
										test.ok( data.code == 0, "Lock ends by itself: " + JSON.stringify(data) );
										timedLogin( 'lena', 'wrong', function(data, ms) {
											test.ok( (data.code != 0) && (ms < 1000), "Counting starts over: " + ms + " ms" );
											test.done();
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testPasswordLockSameAnswer(test) {
			// A locked account answers like a missing account and like a single sign-on only account,
			// with the right password too, with single sign-on configured or not.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			var names = ['mona', 'nadia', 'ghost'];
			var compare = function(label, callback) {
				async.map( names, function(username, callback) {
					timedLogin( username, username + 'pass', function(data, ms) { callback( null, { data: data, ms: ms } ); } );
				}, function(err, answers) {
					var texts = answers.map( function(answer) { return JSON.stringify(answer.data); } );
					var times = answers.map( function(answer) { return answer.ms; } );
					test.ok( (answers[0].data.code != 0) && String(answers[0].data.description).match(/incorrect/), label + ": refused as a wrong password: " + texts[0] );
					test.ok( (texts[0] == texts[1]) && (texts[0] == texts[2]), label + ": same answer for every account: " + texts.join(' ') );
					test.ok( (Math.min.apply(Math, times) >= 3900) && (Math.max.apply(Math, times) - Math.min.apply(Math, times) < 500), label + ": same delay for every account: " + times.join(', ') + " ms" );
					callback();
				} );
			};
			e.server.config.set( 'oidc', null );
			putLocalUser( 'mona', 'mona@example.com', 'monapass', { admin: 1 }, function() {
				setPolicy();
				login( { claims: { sub: 'sub-nadia', email: 'nadia@example.com' } }, function(err, result) {
					test.ok( !result.error, "Single sign-on account created: " + result.error );
					// mona: password account, nadia: single sign-on only, ghost: missing
					async.each( names, function(username, callback) {
						wrongPasswords( username, max + 1, function() { callback(); } );
					}, function() {
						compare( "Single sign-on on", function() {
							e.server.config.set( 'oidc', null );
							compare( "Single sign-on off", function() {
								setPolicy();
								test.done();
							} );
						} );
					} );
				} );
			} );
		},

		function testPasswordLockParallelAttempts(test) {
			// Wrong passwords sent all at once are counted before any of them is checked, so no more
			// passwords are tried than the limit allows, and the account is locked after them.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			var pool = e.cronicle.passwordPool;
			var compare = pool.compare;
			var compared = 0;
			pool.compare = function(key, input, hash) {
				if (hash !== e.cronicle.passwordDummyHash) compared++;
				return compare.apply( pool, arguments );
			};
			// slow storage, so that all attempts are in flight together (and the attempts refused as
			// locked meanwhile have finished their checks against the dummy hash)
			var get = e.storage.get;
			e.storage.get = function(key, callback) {
				if (key != 'users/pam') return get.apply( e.storage, arguments );
				get.call( e.storage, key, function() {
					var args = arguments;
					setTimeout( function() { callback.apply( null, args ); }, 1000 );
				} );
			};
			e.server.config.set( 'oidc', null );
			putLocalUser( 'pam', 'pam@example.org', 'pampass', {}, function() {
				wrongPasswords( 'pam', 3 * (max + 1), function(answers) {
					pool.compare = compare;
					e.storage.get = get;
					test.ok( answers.every( function(data) { return (data.code != 0) && String(data.description).match(/incorrect/); } ), "All refused as wrong passwords" );
					test.ok( compared == max + 1, "Passwords checked: " + compared + " of " + answers.length );
					test.ok( !e.cronicle.passwordLoginsPending.has('pam'), "No login left in flight" );
					passwordLogin( 'pam', 'pampass', function(data) {
						test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Account locked after them: " + JSON.stringify(data) );
						setPolicy();
						test.done();
					} );
				} );
			} );
		},

		function testPasswordLockLiftedByNewPassword(test) {
			// A password set by an administrator or through the e-mail reset lifts the lock.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			var key = crypto.randomBytes(32).toString('hex');
			e.server.config.set( 'oidc', null );
			putLocalUser( 'sven', 'sven@example.org', 'svenpass', {}, function() {
				putLocalUser( 'rhea', 'rhea@example.org', 'rheapass', {}, function() {
					async.each( ['sven', 'rhea'], function(username, callback) {
						wrongPasswords( username, max + 1, function() { callback(); } );
					}, function() {
						passwordLogin( 'admin', 'admin', function(data) {
							api( 'user/admin_update', { username: 'sven', new_password: 'svennew', session_id: data.session_id }, function(data) {
								test.ok( data.code == 0, "Administrator sets a password: " + JSON.stringify(data) );
								passwordLogin( 'sven', 'svennew', function(data) {
									test.ok( data.code == 0, "Password set by an administrator lifts the lock: " + JSON.stringify(data) );
									e.storage.put( 'password_recovery/' + key, { key: key, username: 'rhea' }, function() {
										api( 'user/reset_password', { username: 'rhea', new_password: 'rheanew', key: key }, function(data) {
											test.ok( data.code == 0, "Password reset by e-mail: " + JSON.stringify(data) );
											passwordLogin( 'rhea', 'rheanew', function(data) {
												test.ok( data.code == 0, "Password reset by e-mail lifts the lock: " + JSON.stringify(data) );
												setPolicy();
												test.done();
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

		function testPasswordLockLiftedByUnlock(test) {
			// An administrator's unlock, and a new password that users set in their own account,
			// lift the lock.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			e.server.config.set( 'oidc', null );
			putLocalUser( 'tess', 'tess@example.org', 'tesspass', {}, function() {
				putLocalUser( 'umar', 'umar@example.org', 'umarpass', {}, function() {
					passwordLogin( 'tess', 'tesspass', function(data) {
						test.ok( data.code == 0, "Password login works: " + JSON.stringify(data) );
						var session_id = data.session_id;
						async.each( ['tess', 'umar'], function(username, callback) {
							wrongPasswords( username, max + 1, function() { callback(); } );
						}, function() {
							passwordLogin( 'umar', 'umarpass', function(data) {
								test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "Password login locked: " + JSON.stringify(data) );
								passwordLogin( 'admin', 'admin', function(data) {
									api( 'user/admin_update', { username: 'umar', unlock: 1, session_id: data.session_id }, function(data) {
										test.ok( data.code == 0, "Administrator unlocks the account: " + JSON.stringify(data) );
										passwordLogin( 'umar', 'umarpass', function(data) {
											test.ok( data.code == 0, "Unlock lifts the lock: " + JSON.stringify(data) );
											api( 'user/update', { username: 'tess', old_password: 'tesspass', new_password: 'tessnew', session_id: session_id }, function(data) {
												test.ok( data.code == 0, "User sets a new password: " + JSON.stringify(data) );
												passwordLogin( 'tess', 'tessnew', function(data) {
													test.ok( data.code == 0, "A new password set by the user lifts the lock: " + JSON.stringify(data) );
													setPolicy();
													test.done();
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

		function testPasswordLockLegacyFlag(test) {
			// An account that an earlier version locked until a password reset (force_password_reset)
			// answers the right password as a wrong one, after the same delay as a missing account,
			// and the attempt counts as a wrong password.
			var e = env();
			e.server.config.set( 'oidc', null );
			putLocalUser( 'olga', 'olga@example.org', 'olgapass', {}, function() {
				e.storage.get( 'users/olga', function(err, user) {
					user.force_password_reset = 1;
					e.storage.put( 'users/olga', user, function() {
						var attempts = [ ['olga', 'olgapass'], ['olga', 'wrong'], ['olga-missing', 'olgapass'], ['olga-missing', 'wrong'] ];
						async.mapSeries( attempts, function(attempt, callback) {
							timedLogin( attempt[0], attempt[1], function(data, ms) { callback( null, { text: JSON.stringify(data), ms: ms } ); } );
						}, function(err, answers) {
							test.ok( answers[0].text.match(/incorrect/), "Right password refused as a wrong one: " + answers[0].text );
							test.ok( answers.every( function(answer) { return answer.text == answers[0].text; } ), "Same answer as a wrong password and a missing account: " + answers.map( function(answer) { return answer.text; } ).join(' ') );
							test.ok( (answers[0].ms >= 230) && (Math.abs(answers[0].ms - answers[2].ms) < 100) && (Math.abs(answers[1].ms - answers[3].ms) < 100), "Same delays as a missing account: " + answers.map( function(answer) { return answer.ms; } ).join(', ') + " ms" );
							var failures = e.cronicle.passwordLoginFailures.get('olga');
							test.ok( failures && (failures.count == 2), "Both attempts counted: " + JSON.stringify(failures) );
							setPolicy();
							test.done();
						} );
					} );
				} );
			} );
		},

		function testPasswordLoginDelayHidesCheck(test) {
			// The delay of a refusal runs from the start of the request, so the first wrong password
			// of an account with a password, whose check takes longer here, is answered as soon as that
			// of a missing account.
			var e = env();
			var pool = e.cronicle.passwordPool;
			var compare = pool.compare;
			pool.compare = function(key, input, hash, callback) {
				// a slow check of the account only
				if (key !== 'pia') return compare.apply( pool, arguments );
				compare.call( pool, key, input, hash, function() {
					var args = arguments;
					setTimeout( function() { callback.apply( null, args ); }, 200 );
				} );
			};
			e.server.config.set( 'oidc', null );
			putLocalUser( 'pia', 'pia@example.org', 'piapass', {}, function() {
				timedLogin( 'pia', 'wrong', function(data, ms) {
					timedLogin( 'pia-missing', 'wrong', function(other, other_ms) {
						pool.compare = compare;
						test.ok( String(data.description).match(/incorrect/) && (JSON.stringify(data) == JSON.stringify(other)), "Same answer: " + JSON.stringify(data) + " " + JSON.stringify(other) );
						test.ok( (ms >= 230) && (Math.abs(ms - other_ms) < 50), "Same delay despite the slow check: " + ms + ", " + other_ms + " ms" );
						setPolicy();
						test.done();
					} );
				} );
			} );
		},

		function testPasswordLoginComparesOnce(test) {
			// A login with the right password hashes it once, in the pool: the user module gets the
			// result of the check made before it.
			var e = env();
			var usermgr = e.server.User;
			var pool = e.cronicle.passwordPool;
			var compare = usermgr.comparePasswords;
			var pool_compare = pool.compare;
			var compared = 0;
			var checked = 0;
			usermgr.comparePasswords = function() {
				compared++;
				return compare.apply( usermgr, arguments );
			};
			pool.compare = function() {
				checked++;
				return pool_compare.apply( pool, arguments );
			};
			e.server.config.set( 'oidc', null );
			putLocalUser( 'yara', 'yara@example.org', 'yarapass', {}, function() {
				passwordLogin( 'yara', 'yarapass', function(data) {
					usermgr.comparePasswords = compare;
					pool.compare = pool_compare;
					test.ok( data.code == 0, "Password login works: " + JSON.stringify(data) );
					test.ok( (checked == 1) && (compared == 0), "Password hashed once, in the pool: " + checked + ", on the event loop: " + compared );
					setPolicy();
					test.done();
				} );
			} );
		},

		function testPasswordCheckOffEventLoop(test) {
			// Password checks run in the password pool, so the server goes on with other work while
			// they run.  The account here has a hash of a higher cost, whose check on the event loop
			// would stop the server for about half a second.
			var e = env();
			var salt = 'salt-ivo';
			e.server.config.set( 'oidc', null );
			putUser( { username: 'ivo', email: 'ivo@example.org', salt: salt, password: bcrypt.hashSync('ivopass' + salt, 13), privileges: {} }, function() {
				var gap = 0;
				var last = Date.now();
				var timer = setInterval( function() {
					var now = Date.now();
					gap = Math.max( gap, now - last );
					last = now;
				}, 5 );
				passwordLogin( 'ivo', 'wrong', function(wrong) {
					passwordLogin( 'ivo', 'ivopass', function(right) {
						clearInterval( timer );
						test.ok( String(wrong.description).match(/incorrect/), "Wrong password refused: " + JSON.stringify(wrong) );
						test.ok( right.code == 0, "Right password logs in: " + JSON.stringify(right) );
						test.ok( gap < 150, "Server not stopped by the checks: longest gap between timers " + gap + " ms" );
						setPolicy();
						test.done();
					} );
				} );
			} );
		},

		function testPasswordCheckSameWork(test) {
			// Every password login makes one bcrypt check of the same cost in the pool, and none on the
			// event loop, whether the account has a password, is locked, was locked by an earlier
			// version, is single sign-on only, or does not exist.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			var usermgr = e.server.User;
			var pool = e.cronicle.passwordPool;
			var compare = usermgr.comparePasswords;
			var pool_compare = pool.compare;
			var sync = 0;
			var checks = {};
			e.server.config.set( 'oidc', null );
			putLocalUser( 'kai', 'kai@example.org', 'kaipass', {}, function() {
				putLocalUser( 'kurt', 'kurt@example.org', 'kurtpass', {}, function() {
					putLocalUser( 'lars', 'lars@example.org', 'larspass', {}, function() {
						e.storage.get( 'users/lars', function(err, user) {
							user.force_password_reset = 1;
							e.storage.put( 'users/lars', user, function() {
								putUser( { username: 'mia', email: 'mia@example.org', oidc_only: 1, oidc_subject: 'sub-mia', password: Tools.generateUniqueID(64) }, function() {
									wrongPasswords( 'kurt', max + 1, function() {
										usermgr.comparePasswords = function() {
											sync++;
											return compare.apply( usermgr, arguments );
										};
										pool.compare = function(key, input, hash) {
											(checks[key] = checks[key] || []).push( hash );
											return pool_compare.apply( pool, arguments );
										};
										var attempts = { kai: 'wrong', kurt: 'kurtpass', lars: 'larspass', mia: 'any', kaighost: 'any' };
										async.each( Object.keys(attempts), function(username, callback) {
											passwordLogin( username, attempts[username], function(data) {
												test.ok( String(data.description).match(/incorrect/), username + ": refused: " + JSON.stringify(data) );
												callback();
											} );
										}, function() {
											usermgr.comparePasswords = compare;
											pool.compare = pool_compare;
											var dummy = e.cronicle.passwordDummyHash;
											var expect = { kai: false, kurt: true, lars: false, mia: true, kaighost: true };
											Object.keys(expect).forEach( function(username) {
												var hashes = checks[username] || [];
												test.ok( (hashes.length == 1) && String(hashes[0]).match(/^\$2[aby]\$10\$/), username + ": one check of the same cost in the pool: " + hashes.length );
												test.ok( (hashes[0] === dummy) === expect[username], username + ": " + (expect[username] ? "checked against the dummy hash" : "checked against its own hash") );
											} );
											test.ok( sync == 0, "No check on the event loop: " + sync );
											setPolicy();
											test.done();
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testPasswordPoolLimits(test) {
			// The pool refuses a check at once when its queue is full or when its key has as many
			// checks in the pool as a key may have, and checks the others.
			var pool = new PasswordPool( 1, 2, 2 );
			var hash = bcrypt.hashSync( 'right', 4 );
			var answers = {};
			var check = function(name, key, input) {
				pool.compare( key, input, hash, function(err, result) {
					answers[name] = err || result;
					if (Object.keys(answers).length == 5) done();
				} );
			};
			var done = function() {
				test.ok( (answers.a1 === true) && (answers.a2 === false) && (answers.b1 === true), "Checks that fit are made: " + JSON.stringify(answers) );
				test.ok( answers.a3 == PasswordPool.BUSY, "A key over its limit is refused: " + answers.a3 );
				test.ok( answers.c1 == PasswordPool.BUSY, "A check over the queue is refused: " + answers.c1 );
				test.ok( !pool.keys.size && !pool.queue.length, "Nothing left in the pool" );
				pool.hash( 'd', 'new' + 'salt', function(err, result) {
					test.ok( !err && bcrypt.compareSync('newsalt', result), "Hash made in the pool: " + err );
					pool.shutdown();
					pool.compare( 'e', 'right', hash, function(err) {
						test.ok( err == PasswordPool.BUSY, "A stopped pool refuses checks: " + err );
						test.done();
					} );
				} );
			};
			// one thread: a1 runs, a2 and b1 wait, a3 is over the limit of its key, c1 over the queue
			check( 'a1', 'a', 'right' );
			check( 'a2', 'a', 'wrong' );
			check( 'a3', 'a', 'right' );
			check( 'b1', 'b', 'right' );
			check( 'c1', 'c', 'right' );
		},

		function testPasswordPoolThreadStops(test) {
			// A thread that stops during a check is logged and replaced, and the check gets an error
			// instead of no answer, so the pool keeps its threads and goes on checking.
			test.timeout( 10000 );
			var lines = [];
			var pool = stopPoolWithTest( test, new PasswordPool( 1, 2, 2, function(msg) { lines.push( msg ); } ) );
			// the thread counts as one that ran from its start, so it is replaced at once, not after a delay
			pool.startTime = 0;
			var hash = bcrypt.hashSync( 'right', 4 );
			// a hash of a higher cost (13, about half a second), which only has to be well formed
			var slow = '$2b$13$' + 'a'.repeat(53);
			pool.compare( 'a', 'right', hash, function(err, result) {
				test.ok( !err && (result === true), "Thread checks: " + err );
				pool.compare( 'a', 'any', slow, function(err, result) {
					test.ok( err && (err != PasswordPool.BUSY), "Check on the stopped thread gets an error: " + err );
					test.ok( !pool.keys.size, "Nothing left in the pool" );
					test.ok( pool.workers.length == 1, "Stopped thread replaced: " + pool.workers.length + " threads" );
					test.ok( (lines.length == 1) && /^Password thread stopped, starting a new one: exit code/.test(lines[0]), "Logged once: " + JSON.stringify(lines) );
					pool.compare( 'a', 'right', hash, function(err, result) {
						test.ok( !err && (result === true), "New thread checks: " + err );
						pool.shutdown();
						waitFor( function() { return !pool.workers.length; }, 5000, function(stopped) {
							test.ok( stopped && (lines.length == 1), "Shutdown not logged: " + JSON.stringify(lines) );
							test.done();
						} );
					} );
				} );
				setTimeout( function() { pool.workers[0].terminate(); }, 50 );
			} );
		},

		function testPasswordPoolThreadsCannotStart(test) {
			// Threads that cannot start (their file is missing) are logged once each and started again
			// only after a delay, and meanwhile the pool, out of threads, refuses checks at once.
			test.timeout( 15000 );
			var lines = [];
			var file = PasswordPool.prototype.workerFile;
			PasswordPool.prototype.workerFile = file.replace( /\.js$/, '-missing.js' );
			var pool = stopPoolWithTest( test, new PasswordPool( 2, 2, 2, function(msg) { lines.push( msg ); } ) );
			PasswordPool.prototype.workerFile = file;
			pool.compare( 'a', 'any', bcrypt.hashSync( 'any', 4 ), function(err) {
				test.ok( err, "Check made meanwhile gets an error: " + err );
				waitFor( function() { return !pool.workers.length; }, 5000, function(empty) {
					test.ok( empty, "Pool out of threads: " + pool.workers.length );
					// time for a thread started again, if any, to stop too
					setTimeout( function() {
						var failed = lines.filter( function(line) { return /^Password thread could not start, trying again in 60 s: .*Cannot find module/.test(line); } );
						var empty = lines.filter( function(line) { return /^No password threads left/.test(line); } );
						test.ok( (failed.length == 2) && (empty.length == 1) && (lines.length == 3), "Each thread and the empty pool logged once: " + JSON.stringify(lines) );
						test.ok( !pool.workers.length && (pool.retries.size == 2), "No thread started again before the delay: " + pool.workers.length + " threads, " + pool.retries.size + " waiting" );
						pool.compare( 'a', 'any', 'none', function(err) {
							test.ok( err == PasswordPool.BUSY, "Pool without threads refuses checks: " + err );
							test.ok( lines.length == 3, "Refusals not logged: " + lines.length );
							pool.shutdown();
							test.ok( !pool.retries.size, "Stopped pool starts no thread again: " + pool.retries.size );
							test.done();
						} );
					}, 500 );
				} );
			} );
		},

		function testPasswordPoolErrorsLogged(test) {
			// A thread of the server's pool that cannot start is logged in the error log of the server.
			var e = env();
			var pool = e.cronicle.passwordPool;
			var size = pool.workers.length;
			var log_error = e.cronicle.logError;
			var errors = [];
			e.cronicle.logError = function(code, msg) {
				errors.push( code + ": " + msg );
				return log_error.apply( this, arguments );
			};
			pool.workerFile = PasswordPool.prototype.workerFile.replace( /\.js$/, '-missing.js' );
			pool.addWorker();
			delete pool.workerFile;
			var logged = function() {
				return errors.some( function(line) { return /^password: Password thread could not start, trying again in 60 s: .*Cannot find module/.test(line); } );
			};
			waitFor( logged, 5000, function(found) {
				e.cronicle.logError = log_error;
				// the added thread is not started again, so the pool keeps its size for the other tests
				test.ok( pool.retries.size == 1, "Thread to start again: " + pool.retries.size );
				pool.retries.forEach( function(timer) { clearTimeout( timer ); } );
				pool.retries.clear();
				test.ok( found, "Logged: " + JSON.stringify(errors) );
				test.ok( pool.workers.length == size, "Other threads kept: " + pool.workers.length );
				test.done();
			} );
		},

		function testPasswordPoolThreadsStartAgain(test) {
			// Threads that could not start for a while are started again after a delay, without a log
			// line, and the pool, out of threads in between, checks again.  When it runs out of
			// threads once more, that is logged again.
			test.timeout( 15000 );
			var lines = [];
			var file = PasswordPool.prototype.workerFile;
			PasswordPool.prototype.workerFile = file.replace( /\.js$/, '-missing.js' );
			var pool = stopPoolWithTest( test, new PasswordPool( 2, 2, 2, function(msg) { lines.push( msg ); } ) );
			PasswordPool.prototype.workerFile = file;
			pool.retryDelay = 200;
			var running = function() {
				return (pool.workers.length == 2) && pool.workers.every( function(worker) { return worker.started; } );
			};
			waitFor( running, 5000, function(ok) {
				test.ok( ok, "Both threads started again: " + pool.workers.length + ", " + JSON.stringify(lines) );
				var failed = lines.filter( function(line) { return /^Password thread could not start, trying again in 0.2 s: .*Cannot find module/.test(line); } );
				test.ok( (failed.length == 2) && /^No password threads left/.test(lines[2]) && (lines.length == 3), "Failed starts logged, the new start not: " + JSON.stringify(lines) );
				test.ok( !pool.retries.size, "No thread left to start again: " + pool.retries.size );
				pool.compare( 'a', 'right', bcrypt.hashSync( 'right', 4 ), function(err, result) {
					test.ok( !err && (result === true), "Pool checks again: " + err );
					// the threads ran (at once here), stop, and their replacements cannot start
					pool.startTime = 0;
					pool.workerFile = file.replace( /\.js$/, '-missing.js' );
					pool.workers.forEach( function(worker) { worker.terminate(); } );
					var empty = function() {
						return lines.filter( function(line) { return /^No password threads left/.test(line); } ).length;
					};
					waitFor( function() { return empty() == 2; }, 5000, function(ok) {
						test.ok( ok && (lines.length == 8), "Pool out of threads logged again: " + JSON.stringify(lines) );
						test.done();
					} );
				} );
			} );
		},

		function testPasswordPoolStartDelay(test) {
			// A thread that keeps failing to start is started again after a delay that doubles each
			// time up to a limit, with one log line each time, and the pool running out of threads is
			// logged once, until the thread starts and the pool checks again.
			test.timeout( 15000 );
			var lines = [], times = [];
			var file = PasswordPool.prototype.workerFile;
			var missing = file.replace( /\.js$/, '-missing.js' );
			PasswordPool.prototype.workerFile = missing;
			var pool = stopPoolWithTest( test, new PasswordPool( 1, 2, 2, function(msg) { lines.push( msg ); times.push( Date.now() ); } ) );
			PasswordPool.prototype.workerFile = file;
			pool.workerFile = missing;
			pool.retryDelay = 50;
			pool.retryDelayMax = 200;
			var failures = function() {
				return lines.filter( function(line) { return /^Password thread could not start/.test(line); } );
			};
			waitFor( function() { return failures().length >= 6; }, 5000, function(ok) {
				var logged = lines.slice();
				delete pool.workerFile;
				var delays = failures().map( function(line) { return parseFloat( line.replace(/^.* in ([\d.]+) s: .*$/, '$1') ); } );
				test.ok( ok && (JSON.stringify(delays.slice(0, 6)) == '[0.05,0.1,0.2,0.2,0.2,0.2]'), "Delay doubles up to its limit: " + JSON.stringify(delays) );
				var empty = logged.filter( function(line) { return /^No password threads left/.test(line); } );
				test.ok( (empty.length == 1) && (logged.length == failures().length + 1), "One line per failed start, and one for the empty pool: " + JSON.stringify(logged) );
				// each start comes after the delay that was logged for it, not at once
				var starts = times.filter( function(time, idx) { return /^Password thread could not start/.test(lines[idx]); } );
				var early = starts.slice(1, 6).filter( function(time, idx) { return time - starts[idx] < delays[idx] * 1000 - 2; } );
				test.ok( !early.length, "Each start after its delay: " + JSON.stringify(starts) );
				waitFor( function() { return pool.workers.length && pool.workers[0].started; }, 5000, function(ok) {
					test.ok( ok, "Thread starts once its file is back" );
					pool.compare( 'a', 'right', bcrypt.hashSync( 'right', 4 ), function(err, result) {
						test.ok( !err && (result === true), "Pool checks again: " + err );
						test.done();
					} );
				} );
			} );
		},

		function testPasswordPoolThreadStopsAtStart(test) {
			// A thread that stops right after it started counts as one that could not start, and is
			// started again after a delay instead of being replaced at once in a loop.
			test.timeout( 15000 );
			var lines = [];
			var file = PasswordPool.prototype.workerFile;
			var dying = workerFileFor( "require(WORKER);\nsetImmediate( function() { process.exit(3); } );\n" );
			PasswordPool.prototype.workerFile = dying;
			var pool = stopPoolWithTest( test, new PasswordPool( 1, 2, 2, function(msg) { lines.push( msg ); } ) );
			PasswordPool.prototype.workerFile = file;
			pool.workerFile = dying;
			pool.retryDelay = 50;
			setTimeout( function() {
				var logged = lines.slice();
				delete pool.workerFile;
				var failed = logged.filter( function(line) { return /^Password thread could not start, trying again in [\d.]+ s: exit code 3$/.test(line); } );
				// starts after 0, 50, 150, 350 and 750 ms, each with a delay: at most 5 in a second
				test.ok( (failed.length >= 2) && (failed.length <= 5) && (logged.length == failed.length + 1), "Stopped threads started again after a delay: " + JSON.stringify(logged) );
				waitFor( function() { return pool.workers.length && pool.workers[0].started; }, 5000, function(ok) {
					test.ok( ok, "Thread starts once it stops no more" );
					pool.compare( 'a', 'right', bcrypt.hashSync( 'right', 4 ), function(err, result) {
						test.ok( !err && (result === true), "Pool checks again: " + err );
						test.done();
					} );
				} );
			}, 1000 );
		},

		function testPasswordPoolThreadsRefused(test) {
			// Threads the system refuses (new Worker throws, as it does when the system is short of threads
			// or memory, here for a file path it does not take) are started again after a delay, also when
			// the delayed start is refused again, instead of the error ending the server, and the pool that
			// gets no thread at all is logged as out of threads.
			test.timeout( 15000 );
			var lines = [];
			var file = PasswordPool.prototype.workerFile;
			var delay = PasswordPool.prototype.retryDelay;
			PasswordPool.prototype.workerFile = 'refused-thread.js';
			PasswordPool.prototype.retryDelay = 50;
			var pool = stopPoolWithTest( test, new PasswordPool( 2, 2, 2, function(msg) { lines.push( msg ); } ) );
			PasswordPool.prototype.workerFile = file;
			PasswordPool.prototype.retryDelay = delay;
			pool.workerFile = 'refused-thread.js';
			pool.retryDelay = 50;
			var refused = function(delay) {
				return lines.filter( function(line) { return (line.indexOf('Password thread could not start, trying again in ' + delay + ' s: ') == 0) && /absolute path/.test(line); } ).length;
			};
			test.ok( (refused(0.05) == 2) && /^No password threads left/.test(lines[2]) && (lines.length == 3), "Refused threads and the empty pool logged: " + JSON.stringify(lines) );
			test.ok( !pool.workers.length && (pool.retries.size == 2), "Threads to start again: " + pool.workers.length + " threads, " + pool.retries.size + " waiting" );
			waitFor( function() { return refused(0.1) == 2; }, 5000, function(ok) {
				test.ok( ok && (lines.length == 5) && (pool.retries.size == 2), "Delayed starts refused again and logged: " + JSON.stringify(lines) );
				delete pool.workerFile;
				var running = function() {
					return (pool.workers.length == 2) && pool.workers.every( function(worker) { return worker.started; } );
				};
				waitFor( running, 5000, function(ok) {
					test.ok( ok && !pool.retries.size, "Both threads started again: " + pool.workers.length + " threads, " + pool.retries.size + " waiting" );
					pool.compare( 'a', 'right', bcrypt.hashSync( 'right', 4 ), function(err, result) {
						test.ok( !err && (result === true), "Pool checks again: " + err );
						test.done();
					} );
				} );
			} );
		},

		function testPasswordPoolReplacementRefused(test) {
			// A thread that ran and stops, whose replacement the system refuses, is started again after a
			// delay instead of the error ending the server.
			test.timeout( 15000 );
			var lines = [];
			var pool = stopPoolWithTest( test, new PasswordPool( 1, 2, 2, function(msg) { lines.push( msg ); } ) );
			// the thread counts as one that ran from its start, so it is replaced at once
			pool.startTime = 0;
			pool.retryDelay = 50;
			waitFor( function() { return pool.workers.length && pool.workers[0].started; }, 5000, function(ok) {
				test.ok( ok, "Thread started" );
				pool.workerFile = 'refused-thread.js';
				pool.workers[0].terminate();
				waitFor( function() { return lines.length >= 3; }, 5000, function() {
					test.ok( /^Password thread stopped, starting a new one: exit code/.test(lines[0]) && /^Password thread could not start, trying again in 0.05 s: .*absolute path/.test(lines[1]) && /^No password threads left/.test(lines[2]), "Refused replacement logged: " + JSON.stringify(lines) );
					delete pool.workerFile;
					waitFor( function() { return pool.workers.length && pool.workers[0].started; }, 5000, function(ok) {
						test.ok( ok && !pool.retries.size, "Thread started again: " + pool.workers.length + " threads, " + pool.retries.size + " waiting" );
						pool.compare( 'a', 'right', bcrypt.hashSync( 'right', 4 ), function(err, result) {
							test.ok( !err && (result === true), "Pool checks again: " + err );
							test.done();
						} );
					} );
				} );
			} );
		},

		function testPasswordNotCheckedInAdvance(test) {
			// The copy of the user module that account calls run on refuses a password that was not
			// checked in the pool before, even a right one, and never checks it on the event loop.
			test.timeout( 10000 );
			var e = env();
			var usermgr = e.server.User;
			var salt = 'salt-otto';
			var hash = usermgr.generatePasswordHash( 'ottopass', salt );
			var compare = usermgr.comparePasswords;
			var log_error = usermgr.logError;
			var sync = 0;
			var errors = [];
			usermgr.comparePasswords = function() { sync++; return compare.apply( usermgr, arguments ); };
			usermgr.logError = function(code, msg) { errors.push( msg ); };
			var proxy = e.cronicle.getPasswordProxy( { params: {} }, function() {}, null, { password: 'ottopass', hash: hash, salt: salt, result: true } );
			var checked = proxy.comparePasswords( 'ottopass', hash, salt );
			var other = proxy.comparePasswords( 'ottonew', hash, salt );
			var unchecked = e.cronicle.getPasswordProxy( { params: {} }, function() {}, null, null ).comparePasswords( 'ottopass', hash, salt );
			usermgr.comparePasswords = compare;
			usermgr.logError = log_error;
			test.ok( checked === true, "Password checked in advance gets its result: " + checked );
			test.ok( (other === false) && (unchecked === false), "Password not checked in advance is wrong: " + other + ", " + unchecked );
			test.ok( sync == 0, "No check on the event loop: " + sync );
			test.ok( (errors.length == 2) && errors.every( function(msg) { return /not checked in advance/.test(msg); } ), "Logged: " + JSON.stringify(errors) );
			test.done();
		},

		function testPasswordCheckErrorInAccountCalls(test) {
			// A check of the current password that fails in the pool (not a full pool) makes the
			// password wrong in a password change and an account deletion, which then change nothing.
			test.timeout( 10000 );
			var e = env();
			var usermgr = e.server.User;
			var pool = e.cronicle.passwordPool;
			var pool_compare = pool.compare;
			var self_delete = usermgr.config.get('self_delete');
			e.server.config.set( 'oidc', null );
			usermgr.config.set( 'self_delete', true );
			putLocalUser( 'hugo', 'hugo@example.org', 'hugopass', {}, function() {
				passwordLogin( 'hugo', 'hugopass', function(data) {
					var session_id = data.session_id;
					pool.compare = function(key, input, hash, callback) {
						if (key !== 'hugo') return pool_compare.apply( pool, arguments );
						setImmediate( callback, "Password thread stopped" );
					};
					api( 'user/update', { username: 'hugo', old_password: 'hugopass', new_password: 'hugonew', session_id: session_id }, function(data) {
						test.ok( String(data.description).match(/Your password is incorrect/), "Password change refused: " + JSON.stringify(data) );
						api( 'user/delete', { username: 'hugo', password: 'hugopass', session_id: session_id }, function(data) {
							test.ok( String(data.description).match(/Your password is incorrect/), "Account deletion refused: " + JSON.stringify(data) );
							pool.compare = pool_compare;
							usermgr.config.set( 'self_delete', self_delete );
							passwordLogin( 'hugo', 'hugopass', function(data) {
								test.ok( data.code == 0, "Account and password unchanged: " + JSON.stringify(data) );
								setPolicy();
								test.done();
							} );
						} );
					} );
				} );
			} );
		},

		function testPasswordPoolFull(test) {
			// While the pool is full, a password login is refused at once as a locked account is, with
			// the same answer, and not counted, as its password is not checked.  Account calls that
			// check or set a password are refused as well.  Once the pool has room, all work again.
			var e = env();
			var pool = e.cronicle.passwordPool;
			var failures = e.cronicle.passwordLoginFailures;
			// a hash of a high cost (16, a few seconds), which only has to be well formed
			var slow = '$2b$16$' + 'a'.repeat(53);
			e.server.config.set( 'oidc', null );
			putLocalUser( 'quin', 'quin@example.org', 'quinpass', {}, function() {
				passwordLogin( 'quin', 'quinpass', function(data) {
					var session_id = data.session_id;
					passwordLogin( 'admin', 'admin', function(data) {
						var admin_session_id = data.session_id;
						var left = pool.workers.length + pool.queueLimit;
						var drained = function() {
							passwordLogin( 'quin', 'quinpass', function(data) {
								test.ok( data.code == 0, "Login works once the pool has room: " + JSON.stringify(data) );
								setPolicy();
								test.done();
							} );
						};
						// fill the pool with slow checks of other usernames
						for (var idx = 0, len = left; idx < len; idx++) {
							pool.compare( 'filler-' + idx, 'any', slow, function() { if (!--left) drained(); } );
						}
						passwordLogin( 'quin', 'quinpass', function(data) {
							passwordLogin( 'quin-missing', 'quinpass', function(other) {
								test.ok( String(data.description).match(/incorrect/) && (JSON.stringify(data) == JSON.stringify(other)), "Right password refused as a wrong one: " + JSON.stringify(data) + " " + JSON.stringify(other) );
								test.ok( !failures.has('quin'), "Not counted as a wrong password" );
								api( 'user/update', { username: 'quin', old_password: 'quinpass', new_password: 'quinnew', session_id: session_id }, function(data) {
									test.ok( String(data.description).match(/Too many password checks/), "Password change refused: " + JSON.stringify(data) );
									api( 'user/admin_update', { username: 'quin', new_password: 'quinnew', session_id: admin_session_id }, function(data) {
										test.ok( String(data.description).match(/Too many password checks/), "New password refused: " + JSON.stringify(data) );
										test.ok( left > 0, "Pool still full during the calls" );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testPasswordPoolKeyLimit(test) {
			// One username takes at most a quarter of the pool, so that a flood of it leaves room for
			// the logins of others.
			var e = env();
			var pool = e.cronicle.passwordPool;
			var size = pool.workers.length + pool.queueLimit;
			// a hash of a higher cost (13, about half a second), which only has to be well formed
			var slow = '$2b$13$' + 'a'.repeat(53);
			var accepted = 0;
			var left = size + 1;
			var done = function() {
				if (--left) return;
				test.ok( accepted <= size / 4, "One username takes at most a quarter of the pool: " + accepted + " of " + size );
				setPolicy();
				test.done();
			};
			e.server.config.set( 'oidc', null );
			putLocalUser( 'rolf', 'rolf@example.org', 'rolfpass', {}, function() {
				for (var idx = 0; idx < size; idx++) {
					pool.compare( 'flooder', 'any', slow, function(err) {
						if (!err) accepted++;
						done();
					} );
				}
				passwordLogin( 'rolf', 'rolfpass', function(data) {
					test.ok( data.code == 0, "Another account logs in during a flood of one username: " + JSON.stringify(data) );
					done();
				} );
			} );
		},

		function testPasswordAccountCalls(test) {
			// The account calls of the user module check and hash passwords in the pool, never on the
			// event loop, and work as before: a new account, a user changing their password or
			// deleting their account, an administrator creating or editing an account, and a password
			// reset.
			var e = env();
			var usermgr = e.server.User;
			var pool = e.cronicle.passwordPool;
			var compare = usermgr.comparePasswords;
			var hash = usermgr.generatePasswordHash;
			var pool_compare = pool.compare;
			var pool_hash = pool.hash;
			var saved = { free_accounts: usermgr.config.get('free_accounts'), self_delete: usermgr.config.get('self_delete') };
			var sync = 0;
			var pooled = 0;
			var key = crypto.randomBytes(32).toString('hex');
			var session = {};
			usermgr.comparePasswords = function() { sync++; return compare.apply( usermgr, arguments ); };
			usermgr.generatePasswordHash = function() { sync++; return hash.apply( usermgr, arguments ); };
			pool.compare = function() { pooled++; return pool_compare.apply( pool, arguments ); };
			pool.hash = function() { pooled++; return pool_hash.apply( pool, arguments ); };
			e.server.config.set( 'oidc', null );
			usermgr.config.set( 'free_accounts', true );
			usermgr.config.set( 'self_delete', true );
			var expect = function(label, path, params, pattern) {
				// an API call, and the description its answer must have (none for success)
				return function(callback) {
					api( path, params(), function(data) {
						test.ok( pattern ? String(data.description).match(pattern) : (data.code == 0), label + ": " + JSON.stringify(data) );
						if (data.session_id) session[ params().username ] = data.session_id;
						callback();
					} );
				};
			};
			var login = function(username, password) {
				return expect( "Login of " + username + " with " + password, 'user/login', function() { return { username: username, password: password }; } );
			};
			async.series( [
				expect( "New account", 'user/create', function() { return { username: 'zeno', email: 'zeno@example.org', full_name: 'Zeno', password: 'zenopass' }; } ),
				login( 'zeno', 'zenopass' ),
				expect( "Wrong current password", 'user/update', function() { return { username: 'zeno', old_password: 'wrong', new_password: 'zenonew', session_id: session.zeno }; }, /incorrect/ ),
				expect( "New password", 'user/update', function() { return { username: 'zeno', old_password: 'zenopass', new_password: 'zenonew', session_id: session.zeno }; } ),
				login( 'zeno', 'zenonew' ),
				login( 'admin', 'admin' ),
				expect( "Account created by an administrator", 'user/admin_create', function() { return { username: 'yves', email: 'yves@example.org', full_name: 'Yves', password: 'yvespass', session_id: session.admin }; } ),
				login( 'yves', 'yvespass' ),
				expect( "Password set by an administrator", 'user/admin_update', function() { return { username: 'yves', new_password: 'yvesnew', session_id: session.admin }; } ),
				login( 'yves', 'yvesnew' ),
				function(callback) { e.storage.put( 'password_recovery/' + key, { key: key, username: 'yves' }, callback ); },
				expect( "Password reset", 'user/reset_password', function() { return { username: 'yves', new_password: 'yvesreset', key: key }; } ),
				login( 'yves', 'yvesreset' ),
				expect( "Account deletion with a wrong password", 'user/delete', function() { return { username: 'zeno', password: 'wrong', session_id: session.zeno }; }, /incorrect/ ),
				expect( "Account deletion", 'user/delete', function() { return { username: 'zeno', password: 'zenonew', session_id: session.zeno }; } )
			], function() {
				usermgr.comparePasswords = compare;
				usermgr.generatePasswordHash = hash;
				pool.compare = pool_compare;
				pool.hash = pool_hash;
				usermgr.config.set( 'free_accounts', saved.free_accounts );
				usermgr.config.set( 'self_delete', saved.self_delete );
				test.ok( sync == 0, "No check or hash on the event loop: " + sync );
				test.ok( pooled >= 15, "Checks and hashes made in the pool: " + pooled );
				setPolicy();
				test.done();
			} );
		},

		function testPasswordLockIgnoresFlood(test) {
			// Logins with made-up usernames, however many, neither lock real accounts nor lift their
			// locks: only an account's own wrong passwords count towards its lock.  They only make
			// wrong passwords wait longer.  An unlock still lifts a lock after them.
			var e = env();
			var max = e.server.User.config.get('max_failed_logins_per_hour');
			var failures = e.cronicle.passwordLoginFailures;
			var sketch = e.cronicle.passwordLoginSketch;
			var saved = { current: sketch.current, previous: sketch.previous };
			e.server.config.set( 'oidc', null );
			putLocalUser( 'vera', 'vera@example.org', 'verapass', {}, function() {
				putLocalUser( 'walt', 'walt@example.org', 'waltpass', {}, function() {
					wrongPasswords( 'vera', max + 1, function() {
						var tracked = failures.size;
						// made-up usernames, and a sketch they have filled up
						async.times( 200, function(idx, callback) {
							passwordLogin( 'flood-' + idx, 'wrong', function(data) { callback( null, data ); } );
						}, function(err, answers) {
							test.ok( answers.every( function(data) { return (data.code != 0) && String(data.description).match(/incorrect/); } ), "Made-up usernames refused as wrong passwords" );
							test.ok( (failures.size == tracked) && !failures.has('flood-0'), "Made-up usernames not counted for a lock: " + failures.size );
							sketch.current = new Uint8Array( saved.current.length ).fill( 255 );
							sketch.previous = new Uint8Array( saved.previous.length );

							passwordLogin( 'walt', 'waltpass', function(data) {
								test.ok( data.code == 0, "Account without wrong passwords logs in after the flood: " + JSON.stringify(data) );
								timedLogin( 'walt', 'wrong', function(data, ms) {
									test.ok( (data.code != 0) && (ms >= 3900), "Its wrong passwords wait longer: " + ms + " ms" );
									passwordLogin( 'vera', 'verapass', function(data) {
										test.ok( (data.code != 0) && String(data.description).match(/incorrect/), "The lock goes on: " + JSON.stringify(data) );
										passwordLogin( 'admin', 'admin', function(data) {
											test.ok( data.code == 0, "Administrator logs in after the flood: " + JSON.stringify(data) );
											api( 'user/admin_update', { username: 'vera', unlock: 1, session_id: data.session_id }, function(data) {
												test.ok( data.code == 0, "Administrator unlocks the account: " + JSON.stringify(data) );
												passwordLogin( 'vera', 'verapass', function(data) {
													test.ok( data.code == 0, "Unlock lifts the lock after the flood: " + JSON.stringify(data) );
													sketch.current = saved.current;
													sketch.previous = saved.previous;
													setPolicy();
													test.done();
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

		function testPasswordLoginSketch(test) {
			// Delays grow from 250 ms to at most 4 seconds.  Refusals of every username are counted in
			// a sketch of a fixed size, indexed by a hash keyed with a random secret, over the current
			// hour and the one before.  Wrong passwords of accounts are counted per account, in a
			// window of an hour.
			var e = env();
			var delays = [1, 2, 3, 4, 5, 6, 20, 1000].map( function(count) { return e.cronicle.getPasswordLoginDelay(count); } );
			test.ok( delays.join(',') == '250,500,1000,2000,4000,4000,4000,4000', "Delays: " + delays.join(', ') );

			var saved = e.cronicle.passwordLoginSketch;
			var size = saved.current.length;
			test.ok( Buffer.isBuffer(saved.key) && (saved.key.length == 32) && !saved.key.equals( Buffer.alloc(32) ), "Random key of 32 bytes" );
			test.ok( (size == 4 * 262144) && (saved.previous.length == size), "Fixed size: " + size );

			var now = Date.now();
			var fresh = function(key) {
				e.cronicle.passwordLoginSketch = { key: key, start: now, current: new Uint8Array(size), previous: new Uint8Array(size) };
				return e.cronicle.passwordLoginSketch;
			};
			var cells = function(key, username) {
				// the counters that a username uses with a key
				var sketch = fresh( key );
				e.cronicle.countPasswordLoginRefusal( username, now );
				var used = [];
				sketch.current.forEach( function(value, idx) { if (value) used.push(idx); } );
				return used.join(',');
			};
			var one = cells( crypto.randomBytes(32), 'kim' );
			var other = cells( crypto.randomBytes(32), 'kim' );
			test.ok( (one.split(',').length == 4) && (one != other), "Counters depend on the key: " + one + " / " + other );
			var offsets = one.split(',').map( function(idx) { return idx % 262144; } );
			test.ok( offsets.some( function(offset) { return offset != offsets[0]; } ), "Each row indexes its counters with its own part of the hash: " + offsets.join(', ') );

			fresh( saved.key );
			var counts = [];
			for (var idx = 0; idx < 3; idx++) counts.push( e.cronicle.countPasswordLoginRefusal( 'kim', now ) );
			counts.push( e.cronicle.countPasswordLoginRefusal( 'lou', now ) );
			counts.push( e.cronicle.countPasswordLoginRefusal( 'kim', now + 3600 * 1000 ) );
			counts.push( e.cronicle.countPasswordLoginRefusal( 'kim', now + 3 * 3600 * 1000 ) );
			test.ok( counts.join(',') == '1,2,3,1,4,1', "Counted per username over two hours: " + counts.join(', ') );
			for (idx = 0; idx < 300; idx++) counts.push( e.cronicle.countPasswordLoginRefusal( 'max', now + 3 * 3600 * 1000 ) );
			test.ok( counts[counts.length - 1] == 255, "Counters stop at their limit: " + counts[counts.length - 1] );
			e.cronicle.passwordLoginSketch = saved;

			var failures = e.cronicle.passwordLoginFailures;
			e.cronicle.addPasswordLoginFailure( 'nell', now );
			e.cronicle.addPasswordLoginFailure( 'nell', now + 1000 );
			test.ok( e.cronicle.getPasswordLoginFailures( 'nell', now + 1000 ) == 2, "Wrong passwords of an account counted" );
			test.ok( (e.cronicle.getPasswordLoginFailures( 'nell', now + 3600 * 1000 ) == 0) && !failures.has('nell'), "Ended windows dropped" );
			e.cronicle.addPasswordLoginFailure( 'nell', now + 3600 * 1000 );
			test.ok( e.cronicle.getPasswordLoginFailures( 'nell', now + 3600 * 1000 ) == 1, "Counting starts over" );
			failures.delete('nell');
			test.done();
		},

		function testOIDCEmailChangedBySanitize(test) {
			// The user module removes " < > : from stored e-mail addresses, so a verified address
			// with them would be saved as another account's address: such sign-ins are refused.
			var e = env();
			var emails = [ 'ca"rol@example.com', 'car:ol@example.com', '<b>carol@example.com', 'carol@exa>mple.com' ];
			async.eachSeries( emails, function(email, callback) {
				expectDenied( test, { claims: { sub: 'sub-sanitize-' + email, email: email } }, "Address " + email, callback );
			},
			function() {
				userByEmail( 'carol@example.com', function(users) {
					test.ok( !users.length, "No account with the cleaned address" );
					login( { claims: { sub: 'sub-carol', email: 'carol@example.com' } }, function(err, result) {
						test.ok( !result.error && !!result.handoff, "The owner of the address signs in: " + result.error );
						test.done();
					} );
				} );
			} );
		},

		function testOIDCMissingBaseAppURL(test) {
			// Without base_app_url single sign-on is misconfigured: logins are refused, the server keeps running.
			var e = env();
			var base_app_url = e.server.config.get('base_app_url');
			e.server.config.set( 'base_app_url', undefined );
			test.ok( (e.cronicle.getOIDCConfig().error || '').match(/no base_app_url configured/), "Missing base_app_url reported" );

			e.request.get( e.api_url + '/app/config', {}, function(err, resp, data) {
				test.ok( !err && (resp.statusCode == 200), "Config API responded" );
				test.ok( String(data).indexOf('"url":"/api/app/oidc_login"') > -1, "Login button links to the relative login URL" );
				e.request.get( e.api_url + '/app/oidc_login', {}, function(err, resp) {
					test.ok( !err && (resp.headers['location'] == '/#Login?oidc_error=misconfigured'), "Login refused: " + (resp && resp.headers['location']) );
					e.request.get( e.api_url + '/app/oidc_callback?code=x&state=y', {}, function(err, resp) {
						test.ok( !err && (resp.headers['location'] == '/#Login?oidc_error=misconfigured'), "Callback refused: " + (resp && resp.headers['location']) );
						e.server.config.set( 'base_app_url', base_app_url );
						api( 'app/ping', {}, function(data) {
							test.ok( data.code == 0, "Server still running" );
							test.ok( !e.cronicle.getOIDCConfig().error, "Valid again with base_app_url" );
							test.done();
						} );
					} );
				} );
			} );
		},

		function testOIDCMockProviderStop(test) {
			delete env().cronicle.oidcCache;
			mock.server.close( function() { test.done(); } );
		}
	
	];
};
