// Cronicle API Layer - OpenID Connect single sign-on for the web UI
// Released under the MIT License

var crypto = require('crypto');
var async = require('async');

var Class = require("pixl-class");
var Tools = require("pixl-tools");

var OIDCToken = require('../oidc-token.js');

// Provider presets, merged under the `oidc` config object.
var PRESETS = {
	google: {
		issuer: "https://accounts.google.com",
		// Google ID tokens may carry the issuer with or without the scheme.
		issuer_aliases: ["accounts.google.com"],
		title: "Google",
		domain_claim: "hd"
	}
};

var STATE_COOKIE = 'cronicle_oidc_state';
var HANDOFF_COOKIE = 'cronicle_oidc_session';
var LOGIN_WINDOW_SEC = 600;
var HANDOFF_WINDOW_SEC = 60;
var DISCOVERY_TTL_SEC = 86400;
var JWKS_TTL_SEC = 3600;
var JWKS_MIN_REFRESH_SEC = 60;

// User record fields that single sign-on relies on, which users cannot set on their own account:
// the link, the privilege mapping, the single sign-on only mark, and the creation time that
// pins the identity link to the account.
var PROTECTED_USER_FIELDS = ['oidc_subject', 'oidc_privileges', 'oidc_only', 'created'];

// An empty value in the single sign-on settings is the same as no value.
var isEmptySetting = function(value) {
	return (value === null) || (value === undefined) || (value === '') || ((typeof(value) == 'object') && !Tools.numKeys(value));
};

module.exports = Class.create({

	getOIDCConfig: function() {
		// Return the effective provider config, or null if single sign-on is not configured.
		// A configured but invalid setup comes back with `error` set: every single sign-on
		// login is then refused, and password logins keep the single sign-on policy (fail closed).
		// Any non-empty setting in the `oidc` object configures single sign-on, so a missing or
		// misspelled `client_id` is such an error, not a reason to turn single sign-on off.
		// So is an `oidc` value that is not an object (`true`, a string), except an empty value
		// or `false` and `0`, which turn single sign-on off.
		var conf = this.server.config.get('oidc');
		var errors = [];
		if (isEmptySetting(conf) || (conf === false) || (conf === 0)) return null;
		if ((typeof(conf) != 'object') || Array.isArray(conf)) {
			errors.push( "oidc is not an object" );
			conf = {};
		}
		else if (!Object.keys(conf).some( function(key) { return !isEmptySetting(conf[key]); } )) return null;

		var preset = {};
		if (!conf.client_id) errors.push( "no client_id configured" );
		if (!this.getOIDCBaseURL()) errors.push( "no base_app_url configured" );
		if (conf.preset) {
			preset = PRESETS[ String(conf.preset).toLowerCase() ] || {};
			if (!preset.issuer) errors.push( "unknown preset: " + conf.preset );
		}

		conf = Tools.mergeHashes( preset, conf );
		if (!conf.issuer) errors.push( "no issuer configured" );

		try {
			conf.allowed_domains = OIDCToken.normalizeList( conf.allowed_domains, 'allowed_domains' );
			conf.allowed_users = OIDCToken.normalizeList( conf.allowed_users, 'allowed_users' );
			if (!conf.allowed_domains.length && !conf.allowed_users.length) errors.push( "no allowed_domains or allowed_users configured" );

			// With a provider that names the organization in a claim (Google's `hd`), an account
			// list alone would also admit personal accounts that use an organization address.
			if (preset.domain_claim && !conf.allowed_domains.length) errors.push( "the " + conf.preset + " preset requires allowed_domains" );
		}
		catch (err) { errors.push( err.message ); }

		// e-mail addresses are matched in lower case
		var privileges = {};
		for (var email in (conf.user_privileges || {})) {
			privileges[ email.trim().toLowerCase() ] = conf.user_privileges[email];
		}
		conf.user_privileges = privileges;

		// The client secret lives only in the config file or in the environment
		// (CRONICLE_oidc__client_secret), never in storage reachable through the API.
		if (!('local_login' in conf)) conf.local_login = true;
		if (!conf.title) conf.title = "Single Sign-On";
		if (errors.length) conf.error = errors.join(', ');
		return conf;
	},

	checkOIDCConfig: function() {
		// Report an invalid single sign-on setup at startup.
		var conf = this.getOIDCConfig();
		if (conf && conf.error) {
			this.logError('oidc', "Single sign-on is misconfigured, all single sign-on logins will be refused: " + conf.error);
		}
	},
	
	getOIDCBaseURL: function() {
		// The web UI address without a trailing slash, or an empty string if it is not configured
		// (single sign-on then reports a configuration error, see getOIDCConfig).
		var url = this.server.config.get('base_app_url');
		return (typeof(url) == 'string') ? url.replace(/\/+$/, '') : '';
	},
	
	getOIDCRedirectURI: function() {
		return this.getOIDCBaseURL() + this.api.config.get('base_uri') + '/app/oidc_callback';
	},
	
	checkLocalLogin: function(user) {
		// Policy for password (and external API) logins while single sign-on is configured:
		// administrators only as a break-glass path, or nobody when `local_login` is false.
		var conf = this.getOIDCConfig();
		if (!conf) return false;
		if (!conf.local_login) return "Password login is disabled, please use single sign-on.";
		if (user && user.oidc_only) return "This account uses single sign-on.";
		if (!user || !user.privileges || !user.privileges.admin) {
			return "Password login is limited to administrators, please use single sign-on.";
		}
		return false;
	},
	
	checkUserCreate: function(args) {
		// While single sign-on is configured, accounts come from single sign-on or from an
		// administrator.  Self-registration (`free_accounts`) would let anyone claim an e-mail
		// address that a later single sign-on login then links to.
		if (args.admin_user || !this.getOIDCConfig()) return false;
		return "Accounts are created through single sign-on.";
	},
	
	checkUserUpdate: function(args) {
		// Users editing their own account cannot touch the fields single sign-on relies on, and
		// while it is configured they cannot change their e-mail address, which is what links an
		// identity to an existing account.  Administrators (`admin_update`) are not limited.
		if (args.admin_user) return false;
		var params = args.params || {};
		PROTECTED_USER_FIELDS.forEach( function(key) { delete params[key]; } );
		
		if (!('email' in params) || !this.getOIDCConfig()) return false;
		var update = { email: params.email };
		this.usermgr.sanitizeUser(update);
		var normalize = function(email) { return String(email || '').trim().toLowerCase(); };
		if (normalize(update.email) !== normalize(args.user && args.user.email)) {
			return "The e-mail address cannot be changed while single sign-on is enabled, please ask an administrator.";
		}
		return false;
	},
	
	oidcRequestJSON: function(url, options, callback) {
		// Fetch JSON from the identity provider, requiring an HTTP 200 response.
		var method = options.data ? 'post' : 'get';
		options.timeout = 10 * 1000;
		
		this.request[method]( url, options, function(err, resp, data) {
			if (err) return callback(err);
			var json = null;
			try { json = JSON.parse( data.toString() ); }
			catch (e) { json = null; }
			if (resp.statusCode != 200) {
				var desc = (json && (json.error_description || json.error)) || resp.statusMessage;
				return callback( new Error("HTTP " + resp.statusCode + " from " + url + ": " + desc) );
			}
			if (!json || (typeof(json) != 'object')) return callback( new Error("Invalid JSON from " + url) );
			callback(null, json);
		} );
	},
	
	getOIDCProvider: function(conf, callback) {
		// Load provider metadata via OpenID Connect discovery (cached in memory).
		var self = this;
		var now = Tools.timeNow(true);
		var cache = this.oidcCache;
		
		if (cache && (cache.issuer === conf.issuer) && (now - cache.discovery_time < DISCOVERY_TTL_SEC)) {
			return callback(null, cache);
		}
		
		var url = conf.issuer.replace(/\/+$/, '') + '/.well-known/openid-configuration';
		this.oidcRequestJSON( url, {}, function(err, meta) {
			if (err) return callback(err);
			
			if (meta.issuer !== conf.issuer) {
				return callback( new Error("Discovery issuer mismatch: " + meta.issuer) );
			}
			var https_only = !!conf.issuer.match(/^https:/i);
			var endpoints = ['authorization_endpoint', 'token_endpoint', 'jwks_uri'];
			for (var idx = 0, len = endpoints.length; idx < len; idx++) {
				var value = meta[ endpoints[idx] ];
				if ((typeof(value) != 'string') || !value.match(https_only ? /^https:\/\//i : /^https?:\/\//i)) {
					return callback( new Error("Discovery document has an invalid " + endpoints[idx]) );
				}
			}
			
			self.oidcCache = {
				issuer: conf.issuer,
				discovery_time: now,
				meta: meta,
				jwks: null,
				jwks_time: 0
			};
			callback(null, self.oidcCache);
		} );
	},
	
	getOIDCKeys: function(provider, force, callback) {
		// Load the provider signing keys, refreshing on a schedule or when a token
		// references an unknown key (rate limited, so bad tokens cannot hammer the provider).
		var now = Tools.timeNow(true);
		var age = now - provider.jwks_time;
		
		if (provider.jwks && (age < JWKS_TTL_SEC) && (!force || (age < JWKS_MIN_REFRESH_SEC))) {
			return callback(null, provider.jwks, false);
		}
		
		this.oidcRequestJSON( provider.meta.jwks_uri, {}, function(err, jwks) {
			if (err) return callback(err);
			if (!Array.isArray(jwks.keys)) return callback( new Error("JWKS response has no keys") );
			provider.jwks = jwks;
			provider.jwks_time = now;
			callback(null, jwks, true);
		} );
	},
	
	exchangeOIDCCode: function(conf, provider, code, verifier, callback) {
		// Redeem the authorization code at the token endpoint (RFC 6749 section 4.1.3).
		var form = {
			grant_type: 'authorization_code',
			code: code,
			redirect_uri: this.getOIDCRedirectURI(),
			code_verifier: verifier,
			client_id: conf.client_id
		};
		var headers = { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' };
		
		if (conf.client_secret) {
			// client_secret_basic is the default method when the provider does not list any
			var methods = provider.meta.token_endpoint_auth_methods_supported || ['client_secret_basic'];
			if ((methods.indexOf('client_secret_basic') == -1) && (methods.indexOf('client_secret_post') > -1)) {
				form.client_secret = conf.client_secret;
			}
			else {
				var basic = encodeURIComponent(conf.client_id) + ':' + encodeURIComponent(conf.client_secret);
				headers['Authorization'] = 'Basic ' + Buffer.from(basic).toString('base64');
			}
		}
		
		this.oidcRequestJSON( provider.meta.token_endpoint, {
			data: Buffer.from( new URLSearchParams(form).toString() ),
			headers: headers
		}, function(err, json) {
			if (err) return callback(err);
			if (typeof(json.id_token) != 'string') return callback( new Error("Token response contains no id_token") );
			callback(null, json.id_token);
		} );
	},
	
	verifyOIDCToken: function(conf, provider, id_token, nonce, callback) {
		// Verify the ID token, refreshing provider keys once for an unknown key ID.
		var self = this;
		var opts = {
			issuers: [conf.issuer].concat( conf.issuer_aliases || [] ),
			client_id: conf.client_id,
			nonce: nonce
		};
		
		var attempt = function(force) {
			self.getOIDCKeys( provider, force, function(err, jwks, fetched) {
				if (err) return callback(err);
				var claims = null;
				try { claims = OIDCToken.verifyIdToken( id_token, jwks, opts ); }
				catch (e) {
					if ((e.code == 'unknown_key') && !force && !fetched) return attempt(true);
					return callback(e);
				}
				callback(null, claims);
			} );
		};
		attempt(false);
	},
	
	makeOIDCUsername: function(email, callback) {
		// Derive a free username from the e-mail local part (alice, alice2, ...).
		var self = this;
		var base = email.replace(/@.*$/, '').toLowerCase().replace(/[^\w\-\.]+/g, '').replace(/^[\.\-]+|[\.\-]+$/g, '');
		if (!base) base = 'user';
		var num = 1;
		
		var next = function() {
			var username = (num > 1) ? (base + num) : base;
			if (num > 100) return callback( new Error("Could not find a free username for: " + email) );
			num++;
			if (!username.match(self.usermgr.usernameMatch) || username.match(self.usermgr.usernameBlock)) return next();
			
			self.storage.get( 'users/' + self.usermgr.normalizeUsername(username), function(err, user) {
				if (user) return next();
				callback(null, username);
			} );
		};
		next();
	},
	
	findUsersByEmail: function(email, callback) {
		// Scan all local accounts for an e-mail address (case insensitive).
		var self = this;
		this.storage.listGet( 'global/users', 0, 0, function(err, stubs) {
			if (err) stubs = [];
			async.mapLimit( stubs, 4,
				function(stub, callback) {
					self.storage.get( 'users/' + self.usermgr.normalizeUsername(stub.username), function(err, user) {
						callback(null, user || null);
					} );
				},
				function(err, users) {
					callback( null, users.filter( function(user) {
						return user && user.email && (String(user.email).trim().toLowerCase() === email);
					} ) );
				}
			);
		} );
	},
	
	resolveOIDCUser: function(conf, claims, email, args, callback) {
		// Map a verified identity to a local account.  Rules:
		// 1. A linked identity (issuer + subject) always maps to the same account, as long
		//    as that account still exists (same username and creation time).
		// 2. Otherwise exactly one existing account with the same (verified, allowed) e-mail
		//    is linked, unless that account is already linked to a different identity.
		//    Several accounts with the same e-mail are ambiguous and refused.
		// 3. Otherwise a new account is created with the default privileges.
		// The link record lives outside the user record, so no user API can forge it.
		var self = this;
		var subject = crypto.createHash('sha256').update(conf.issuer + "\n" + claims.sub).digest('hex');
		var link_path = 'oidc/subjects/' + subject;
		var new_user = false;
		
		var finish = function(err, user) {
			self.storage.unlock('oidc/provision');
			callback(err, user, new_user);
		};
		
		var save = function(user) {
			// a disabled account is left untouched: no link, no privilege changes
			if (!user.active) {
				var inactive = new Error("User account is disabled: " + user.username);
				inactive.oidc_code = 'disabled';
				return finish(inactive);
			}

			// An existing account that was not an administrator before single sign-on linked it
			// becomes a single sign-on account: its password no longer works, and its sessions
			// from before the link end (see checkOIDCSession).  Otherwise whoever had put this
			// e-mail address on a local account would keep a password login to the identity.
			// Local administrators keep their password, for break-glass login.
			var now = Tools.timeNow(true);
			if (!user.oidc_subject && !user.oidc_only && !(user.privileges && user.privileges.admin)) {
				self.logDebug(6, "Account becomes single sign-on only: " + user.username);
				user.salt = Tools.generateUniqueID(64);
				user.password = Tools.generateUniqueID(64); // unusable, as for accounts created here
				user.oidc_only = now;
			}

			// Account privileges from config are authoritative for listed accounts.  When an
			// account is removed from the list, it falls back to the default privileges.
			var defaults = self.usermgr.config.get('default_privileges') || {};
			var mapped = conf.user_privileges[email];
			if (mapped) {
				user.privileges = Tools.mergeHashes( defaults, mapped );
				user.oidc_privileges = 1;
			}
			else if (user.oidc_privileges) {
				user.privileges = Tools.copyHash( defaults );
				delete user.oidc_privileges;
			}

			// The provider has just confirmed the identity, so a lock from too many wrong passwords
			// (max_failed_logins_per_hour) is lifted.  Accounts linked to single sign-on cannot use
			// the e-mail password reset that would otherwise unlock them.
			delete user.force_password_reset;
			delete user.fl_count;
			delete user.fl_date_code;
			user.oidc_subject = subject;
			user.modified = now;
			
			self.storage.put( 'users/' + self.usermgr.normalizeUsername(user.username), user, function(err) {
				if (err) return finish(err);
				self.storage.put( link_path, { username: user.username, created: user.created }, function(err) {
					if (err) return finish(err);
					if (!new_user) return finish(null, user);
					
					var stub = { username: user.username };
					var list_done = function(err) {
						if (err) self.logError('oidc', "Failed to add user to master list: " + err);
						finish(null, user);
					};
					if (self.usermgr.config.get('sort_global_users')) {
						self.storage.listInsertSorted( 'global/users', stub, ['username', 1], list_done );
					}
					else self.storage.listUnshift( 'global/users', stub, list_done );
				} );
			} );
		};
		
		var create = function() {
			self.makeOIDCUsername( email, function(err, username) {
				if (err) return finish(err);
				var now = Tools.timeNow(true);
				var user = {
					username: username,
					full_name: claims.name || email,
					email: email,
					active: 1,
					created: now,
					modified: now,
					salt: Tools.generateUniqueID(64),
					password: Tools.generateUniqueID(64), // unusable, password login stays off for this account
					oidc_only: now,
					privileges: Tools.copyHash( self.usermgr.config.get('default_privileges') || {} )
				};
				self.usermgr.sanitizeUser(user);
				new_user = true;
				self.logDebug(6, "Creating new user from OIDC login: " + username, { email: email });
				save(user);
			} );
		};
		
		var match_email = function() {
			self.findUsersByEmail( email, function(err, users) {
				if (users.length > 1) return finish( new Error("Several accounts use the e-mail address: " + email) );
				if (!users.length) return create();
				
				var user = users[0];
				if (user.oidc_subject && (user.oidc_subject !== subject)) {
					return finish( new Error("Account " + user.username + " is linked to a different identity") );
				}
				self.logDebug(6, "Linking OIDC identity to existing account by e-mail: " + user.username);
				save(user);
			} );
		};
		
		this.storage.lock( 'oidc/provision', true, function() {
			self.storage.get( link_path, function(err, link) {
				if (!link) return match_email();
				
				self.storage.get( 'users/' + self.usermgr.normalizeUsername(link.username), function(err, user) {
					if (!user || (user.created !== link.created)) {
						// account was deleted (and possibly recreated) since the link was made
						self.logDebug(6, "Ignoring stale OIDC link for: " + link.username);
						return match_email();
					}
					save(user);
				} );
			} );
		} );
	},
	
	createOIDCSession: function(user, identity, args, callback) {
		// Create a regular Cronicle session, like pixl-server-user does for password logins,
		// marked with the identity (for later policy checks) and a short handoff window.
		var now = Tools.timeNow(true);
		var expiration_date = Tools.normalizeTime(
			now + (86400 * this.usermgr.config.get('session_expire_days')),
			{ hour: 0, min: 0, sec: 0 }
		);
		var session = {
			id: Tools.generateUniqueID(64),
			username: user.username,
			ip: args.ip,
			useragent: args.request.headers['user-agent'],
			created: now,
			modified: now,
			expires: expiration_date,
			oidc: Tools.mergeHashes( identity, { handoff: now + HANDOFF_WINDOW_SEC } )
		};
		if (this.usermgr.config.get('use_csrf')) session.csrf_token = Tools.generateUniqueID(64);
		
		var self = this;
		this.storage.put( 'sessions/' + session.id, session, function(err) {
			if (err) return callback(err);
			self.storage.expire( 'sessions/' + session.id, expiration_date );
			callback(null, session);
		} );
	},
	
	setOIDCCookie: function(args, name, value, max_age) {
		args.setCookie( name, value, {
			path: this.api.config.get('base_uri') + ((name == STATE_COOKIE) ? '/app/oidc_callback' : '/app/oidc_session'),
			maxAge: max_age,
			secure: 'auto',
			httpOnly: true,
			// the state cookie must survive the cross-site redirect back from the provider
			sameSite: (name == STATE_COOKIE) ? 'Lax' : 'Strict'
		} );
	},
	
	oidcRedirect: function(url, callback) {
		callback( "302 Found", { 'Location': url, 'Cache-Control': 'no-store' }, "" );
	},
	
	oidcLoginError: function(code, callback) {
		// Send the browser back to the login page with an error code.  The UI maps known codes
		// to fixed messages, so a crafted link cannot show arbitrary text in the application.
		var login_url = this.getOIDCBaseURL() + '/#Login';
		this.oidcRedirect( login_url + '?oidc_error=' + code, callback );
	},
	
	api_oidc_login: function(args, callback) {
		// Start the authorization code flow with PKCE: redirect the browser to the provider.
		var self = this;
		var conf = this.getOIDCConfig();
		
		if (!conf) return this.oidcLoginError( 'not_configured', callback );
		if (conf.error) {
			this.logError('oidc', "Single sign-on is misconfigured: " + conf.error, { ip: args.ip });
			return this.oidcLoginError( 'misconfigured', callback );
		}
		
		this.getOIDCProvider( conf, function(err, provider) {
			if (err) {
				self.logError('oidc', "Failed to load OIDC provider metadata: " + err.message);
				return self.oidcLoginError( 'unavailable', callback );
			}
			
			var login = OIDCToken.createLoginState();
			login.expires = Tools.timeNow(true) + LOGIN_WINDOW_SEC;
			self.setOIDCCookie( args, STATE_COOKIE, OIDCToken.seal(self.server.config.get('secret_key'), login), LOGIN_WINDOW_SEC );
			
			var query = new URLSearchParams({
				response_type: 'code',
				client_id: conf.client_id,
				redirect_uri: self.getOIDCRedirectURI(),
				scope: 'openid email profile',
				state: login.state,
				nonce: login.nonce,
				code_challenge: OIDCToken.pkceChallenge(login.verifier),
				code_challenge_method: 'S256'
			}).toString();
			
			var auth_url = provider.meta.authorization_endpoint;
			self.oidcRedirect( auth_url + (auth_url.match(/\?/) ? '&' : '?') + query, callback );
		} );
	},
	
	api_oidc_callback: function(args, callback) {
		// Finish the flow: check state, redeem the code, verify the ID token,
		// map the account and hand a new session to the browser.
		var self = this;
		var query = args.query || {};
		var conf = this.getOIDCConfig();
		var login_url = this.getOIDCBaseURL() + '/#Login';
		var login = OIDCToken.unseal( this.server.config.get('secret_key'), args.cookies[STATE_COOKIE] );
		
		// the state cookie is single use
		this.setOIDCCookie( args, STATE_COOKIE, '', 0 );
		
		var fail = function(code, detail) {
			self.logError('oidc', "OIDC login failed: " + detail, { ip: args.ip });
			self.oidcLoginError( code, callback );
		};
		
		if (!conf) return fail( 'not_configured', "Single sign-on is not configured" );
		if (conf.error) return fail( 'misconfigured', "Single sign-on is misconfigured: " + conf.error );
		if (query.error) return fail( 'cancelled', "Provider error: " + query.error );
		if (!login || (typeof(login.expires) != 'number') || (login.expires < Tools.timeNow(true))) {
			return fail( 'expired', "Missing or expired state cookie" );
		}
		if (!OIDCToken.safeEqual(query.state, login.state)) return fail( 'invalid', "State mismatch" );
		if (!query.code || (typeof(query.code) != 'string')) return fail( 'invalid', "Missing code" );
		
		var provider = null;
		var claims = null;
		var email = '';
		var user = null;
		
		async.series([
			function(callback) {
				self.getOIDCProvider( conf, function(err, data) {
					provider = data;
					callback(err);
				} );
			},
			function(callback) {
				self.exchangeOIDCCode( conf, provider, query.code, login.verifier, function(err, id_token) {
					if (err) return callback(err);
					self.verifyOIDCToken( conf, provider, id_token, login.nonce, function(err, data) {
						claims = data;
						callback(err);
					} );
				} );
			},
			function(callback) {
				try { email = OIDCToken.authorize( claims, conf ); }
				catch (err) {
					err.oidc_code = 'denied';
					return callback(err);
				}

				// Accounts are matched and privileges assigned by this address, but the user module
				// stores e-mail addresses cleaned (sanitizeUser), so an address that cleaning would
				// change is refused: it would be saved as another address.
				var clean = { email: email };
				self.usermgr.sanitizeUser( clean );
				if (clean.email !== email) {
					var invalid = new Error("E-mail address contains characters that accounts cannot store: " + email);
					invalid.oidc_code = 'denied';
					return callback(invalid);
				}
				self.resolveOIDCUser( conf, claims, email, args, function(err, data, new_user) {
					if (err) {
						if (!err.oidc_code) err.oidc_code = 'denied';
						return callback(err);
					}
					user = data;
					args.user = user;
					if (new_user) {
						self.usermgr.logTransaction( 'user_create', user.username,
							self.usermgr.getClientInfo(args, { user: Tools.copyHashRemoveKeys( user, { password: 1, salt: 1 } ) }) );
						self.afterUserChange( 'user_create', args );
					}
					callback();
				} );
			}
		],
		function(err) {
			if (err) return fail( err.oidc_code || 'failed', err.message );
			
			// remember what the access policy needs, so the session can be checked again later,
			// and the creation time of the account, which ties the session to this account
			var identity = { issuer: conf.issuer, created: user.created, claims: { email: email } };
			if (conf.domain_claim) identity.claims[ conf.domain_claim ] = claims[ conf.domain_claim ];
			
			self.createOIDCSession( user, identity, args, function(err, session) {
				if (err) return fail( 'failed', "Failed to create session: " + err );
				
				args.session = session;
				self.logDebug(6, "OIDC login: " + user.username, { email: email, ip: args.ip });
				self.usermgr.logTransaction( 'user_login', user.username, self.usermgr.getClientInfo(args) );
				self.afterUserLogin(args);
				
				self.setOIDCCookie( args, HANDOFF_COOKIE, session.id, HANDOFF_WINDOW_SEC );
				self.oidcRedirect( login_url + '?oidc=1', callback );
			} );
		} );
	},
	
	api_oidc_session: function(args, callback) {
		// Hand the session created by the callback to the web UI (single use, same origin only).
		var self = this;
		if (!this.usermgr.requirePost(args, callback)) return;
		this.forceNoCacheResponse(args);
		
		var session_id = args.cookies[HANDOFF_COOKIE] || '';
		this.setOIDCCookie( args, HANDOFF_COOKIE, '', 0 );
		if (!session_id.match(/^\w+$/)) return this.doError('oidc', "No pending single sign-on session.", callback);
		
		var path = 'sessions/' + session_id;
		this.storage.lock( path, true, function() {
			var done = function(resp) {
				self.storage.unlock( path );
				callback(resp);
			};
			self.storage.get( path, function(err, session) {
				if (err || !session || !session.oidc || !session.oidc.handoff || (session.oidc.handoff < Tools.timeNow(true))) {
					return done({ code: 'oidc', description: "No pending single sign-on session." });
				}
				
				delete session.oidc.handoff;
				self.storage.put( path, session, function(err) {
					if (err) return done({ code: 'oidc', description: "No pending single sign-on session." });
					done({ code: 0, session_id: session.id });
				} );
			} );
		} );
	},
	
	checkOIDCSession: function(session, user) {
		// Apply the current access policy again to a session created by single sign-on, so that
		// removing an account or domain from the lists also ends its existing sessions.
		// A password session follows the password login policy, including sessions from before
		// single sign-on was configured, and the session of a single sign-on account also ends
		// if it is older than the account's link.  A single sign-on session belongs to the
		// account it was created for, not to a later account under the same username.
		// Returns a reason to end the session, or false if it may continue.
		if (!session) return false;
		if (!session.oidc) {
			if (user && user.oidc_only && !(session.created > user.oidc_only)) return "Account now uses single sign-on";
			return this.checkLocalLogin(user);
		}
		if (user && (session.oidc.created !== user.created)) return "Account has changed since the sign-in";
		var conf = this.getOIDCConfig();
		if (!conf || conf.error) return "Single sign-on is not available";
		if (session.oidc.issuer !== conf.issuer) return "Identity provider has changed";
		
		try { OIDCToken.authorize( Tools.mergeHashes(session.oidc.claims || {}, { email_verified: true }), conf ); }
		catch (err) { return err.message; }
		return false;
	},
	
	getOIDCSessionEndMessage: function(session) {
		// What the user is told when the access policy ends a session.
		if (session && session.oidc) return "Your single sign-on access has ended, please sign in again.";
		return "Your password session has ended, please sign in with single sign-on.";
	},
	
	endOIDCSession: function(session, reason) {
		// Delete a session that the access policy no longer allows, and close its real-time
		// connections of the web UI.
		var self = this;
		this.logError('oidc', "Ending session of " + session.username + ": " + reason);
		this.storage.delete( 'sessions/' + session.id, function(err) {
			if (err) self.logError('oidc', "Failed to delete session: " + err);
		} );
		this.disconnectSessionSockets( session.id );
	},
	
	checkPasswordReset: function(user) {
		// Accounts linked to single sign-on cannot pick a password through the e-mail reset flow,
		// which would otherwise turn any linked mailbox into a password login.
		if (user && user.oidc_subject) return "Account uses single sign-on";
		return false;
	},

	guardOIDCPasswordLogin: function() {
		// The user module counts wrong passwords and locks the account (max_failed_logins_per_hour)
		// before any hook runs.  While single sign-on is configured, password logins that can never
		// succeed are refused before that, so nothing is counted and anyone who knows a username
		// cannot lock the account: all of them with `local_login` false, and those of single sign-on
		// only accounts otherwise.  The answer is the one for a wrong password, even for a password
		// an administrator set, so that it reveals neither the password nor which accounts use
		// single sign-on.  The parameters are checked first, exactly as the user module checks
		// them, so that a malformed request gets the same answer for every account.
		var self = this;
		var usermgr = this.usermgr;
		var login = usermgr.api_login;

		usermgr.api_login = function(args, callback) {
			var params = args.params || {};
			if (!usermgr.requirePost(args, callback)) return;
			if (!usermgr.requireParams(params, { username: usermgr.usernameMatch, password: /.+/ }, callback)) return;

			var conf = self.getOIDCConfig();
			if (!conf) return login.call( usermgr, args, callback );
			if (!conf.local_login) return usermgr.doError( 'login', "Username or password incorrect.", callback );

			self.storage.get( 'users/' + usermgr.normalizeUsername(params.username), function(err, user) {
				if (!user || !user.oidc_only) return login.call( usermgr, args, callback );

				// the same work as for a wrong password
				usermgr.comparePasswords( params.password, user.password, user.salt );
				usermgr.doError( 'login', "Username or password incorrect.", callback );
			} );
		};
	}

} );
