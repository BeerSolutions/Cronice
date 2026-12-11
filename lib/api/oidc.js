// Cronicle API Layer - OpenID Connect single sign-on for the web UI
// Released under the MIT License

var crypto = require('crypto');
var async = require('async');
var bcrypt = require('bcryptjs');

var Class = require("pixl-class");
var Tools = require("pixl-tools");

var OIDCToken = require('../oidc-token.js');
var PasswordPool = require('../password-pool.js');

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
var LOGOUT_COOKIE = 'cronicle_oidc_logout';
// Each cookie is only sent to the call that reads it.
var COOKIE_PATHS = {};
COOKIE_PATHS[STATE_COOKIE] = '/app/oidc_callback';
COOKIE_PATHS[HANDOFF_COOKIE] = '/app/oidc_session';
COOKIE_PATHS[LOGOUT_COOKIE] = '/app/oidc_logout_callback';
var LOGIN_WINDOW_SEC = 600;
var HANDOFF_WINDOW_SEC = 60;
var DISCOVERY_TTL_SEC = 86400;
var JWKS_TTL_SEC = 3600;
var JWKS_MIN_REFRESH_SEC = 60;

// User record fields that single sign-on relies on, which users cannot set on their own account:
// the link, the privilege mapping, the single sign-on only mark, and the creation time that
// pins the identity link to the account.
var PROTECTED_USER_FIELDS = ['oidc_subject', 'oidc_privileges', 'oidc_only', 'created'];

// Wrong passwords of existing accounts are counted exactly, per account, in a window of one hour
// from the first one, and only these counts lock password login.  The answers to wrong passwords
// slow down from 250 ms, doubling up to 4 seconds, by a count of the refusals of each username,
// existing or not, kept in a count-min sketch: a fixed table of small counters, indexed by a hash
// keyed with a random secret of the process, in which a username can only be counted too high.
// The sketch covers the current hour and the one before it.  With 4 rows of 2^18 counters (1 MiB
// an hour) a username is counted too high in about 0.1% of the cases at a million refusals an
// hour, and a flood of more only makes wrong passwords of other usernames wait longer.
var LOGIN_FAILURE_WINDOW_MS = 3600 * 1000;
var LOGIN_DELAY_MIN_MS = 250;
var LOGIN_DELAY_MAX_MS = 4000;
var LOGIN_SKETCH_ROWS = 4;
var LOGIN_SKETCH_WIDTH = 1 << 18;

// The bcrypt work of password checks runs in a pool of threads, never on the event loop.  One
// check at the cost the user module hashes with (10) takes about 60 ms of one core, so 2 threads
// check about 30 passwords a second, far more than people log in, and a flood of logins takes at
// most 2 cores from the jobs while the server itself keeps running.  Up to 32 checks wait for a
// thread, which is about a second of work: a deeper queue would only make every answer wait longer
// in a flood.  One username has at most 8 checks in the pool, waiting or running: more than the
// wrong passwords sent at once that the default limit (5) checks before the account locks, and a
// quarter of the pool, so that a flood of one username leaves the rest of the pool to the others.
// A login that does not fit is refused at once, as a locked account is.
var PASSWORD_THREADS = 2;
var PASSWORD_QUEUE_LIMIT = 32;
var PASSWORD_KEY_LIMIT = 8;

// A bcrypt hash that bcryptjs can check, as the user module writes them.
var BCRYPT_HASH = /^\$2[aby]\$\d\d\$[.\/A-Za-z0-9]{53}$/;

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
			conf.allowed_roles = OIDCToken.normalizeList( conf.allowed_roles, 'allowed_roles' );
			if (!conf.allowed_domains.length && !conf.allowed_users.length && !conf.allowed_roles.length) {
				errors.push( "no allowed_domains, allowed_users or allowed_roles configured" );
			}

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

		// role names are matched in lower case, and roles need the claim that carries them
		var role_privileges = conf.role_privileges || {};
		conf.role_privileges = {};
		if ((typeof(role_privileges) != 'object') || Array.isArray(role_privileges)) {
			errors.push( "role_privileges must be an object of role names" );
		}
		else for (var role in role_privileges) {
			var value = role_privileges[role];
			var key = role.trim().toLowerCase();
			if (!value || (typeof(value) != 'object') || Array.isArray(value)) errors.push( "role_privileges of " + role + " must be an object" );
			else if (Object.prototype.hasOwnProperty.call(conf.role_privileges, key)) errors.push( "role_privileges name the role " + key + " more than once" );
			else conf.role_privileges[key] = value;
		}
		if (conf.role_claim && (typeof(conf.role_claim) != 'string')) errors.push( "role_claim must be a claim name" );
		if (!conf.role_claim && (Tools.numKeys(conf.role_privileges) || (conf.allowed_roles && conf.allowed_roles.length))) {
			errors.push( "allowed_roles and role_privileges require role_claim" );
		}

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
	
	getOIDCLogoutRedirectURI: function() {
		// Where the provider sends the browser back after a logout (post_logout_redirect_uri).
		return this.getOIDCBaseURL() + this.api.config.get('base_uri') + '/app/oidc_logout_callback';
	},
	
	isOIDCEndpoint: function(conf, value) {
		// A provider endpoint from discovery: an absolute URL, https only for an https issuer, so
		// that neither the browser nor the code or the client secret are sent over plain http.
		return (typeof(value) == 'string') && !!value.match( conf.issuer.match(/^https:/i) ? /^https:\/\//i : /^https?:\/\//i );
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
			var endpoints = ['authorization_endpoint', 'token_endpoint', 'jwks_uri'];
			for (var idx = 0, len = endpoints.length; idx < len; idx++) {
				if (!self.isOIDCEndpoint( conf, meta[ endpoints[idx] ] )) {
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

			// Account privileges from config are authoritative for mapped accounts: the privileges
			// of the account's roles, in the order of role_privileges, then those of its e-mail
			// address.  When an account loses its mapping, it falls back to the default privileges.
			var defaults = self.usermgr.config.get('default_privileges') || {};
			var roles = OIDCToken.getRoles( claims, conf.role_claim );
			var mapped = null;
			for (var role in conf.role_privileges) {
				if (roles.indexOf(role) > -1) mapped = Tools.mergeHashes( mapped || {}, conf.role_privileges[role] );
			}
			if (conf.user_privileges[email]) mapped = Tools.mergeHashes( mapped || {}, conf.user_privileges[email] );
			if (mapped) {
				user.privileges = Tools.mergeHashes( defaults, mapped );
				user.oidc_privileges = 1;
			}
			else if (user.oidc_privileges) {
				user.privileges = Tools.copyHash( defaults );
				delete user.oidc_privileges;
			}

			// The provider has just confirmed the identity, so the lock of password login after too many
			// wrong passwords (max_failed_logins_per_hour) is lifted, as is a lock that an earlier
			// version left until a password reset, which accounts linked to single sign-on cannot use.
			self.clearPasswordLoginFailures( user.username );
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
			path: this.api.config.get('base_uri') + COOKIE_PATHS[name],
			maxAge: max_age,
			secure: 'auto',
			httpOnly: true,
			// the login and logout state cookies must survive the cross-site redirect back from the provider
			sameSite: (name == HANDOFF_COOKIE) ? 'Strict' : 'Lax'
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
		var id_token = '';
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
				self.exchangeOIDCCode( conf, provider, query.code, login.verifier, function(err, token) {
					if (err) return callback(err);
					id_token = token;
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
			if (conf.role_claim) identity.claims[ conf.role_claim ] = OIDCToken.getRoles( claims, conf.role_claim );
			// and the ID token, which the logout gives the provider to say whose session it ends
			identity.id_token = id_token;
			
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
	
	startOIDCLogout: function(args, callback) {
		// Before a logout deletes a single sign-on session, prepare the logout at the provider
		// (OpenID Connect RP-Initiated Logout 1.0): the answer to the logout gives the web UI the
		// provider's end_session_endpoint to go to, with the ID token of the sign-in as
		// id_token_hint, so that the provider ends its own session without asking, and the next
		// sign-in shows its login page again.  The provider sends the browser back to
		// oidc_logout_callback with the state, which a cookie ties to this browser.  The logout
		// stays local, as for password sessions, when the session has no ID token (it was created
		// by an earlier version), its issuer is no longer the configured one, the discovery document
		// has no end_session_endpoint, or the provider cannot be reached: a logout never fails
		// because of the provider.
		var self = this;
		var session = args.session;
		var conf = this.getOIDCConfig();
		if (!session.oidc || !session.oidc.id_token || !conf || conf.error || (session.oidc.issuer !== conf.issuer)) return callback(null);
		
		this.getOIDCProvider( conf, function(err, provider) {
			if (err) {
				self.logError('oidc', "Failed to load OIDC provider metadata, logging out locally: " + err.message);
				return callback(null);
			}
			var endpoint = provider.meta.end_session_endpoint;
			if (endpoint === undefined) return callback(null);
			if (!self.isOIDCEndpoint( conf, endpoint )) {
				self.logError('oidc', "Discovery document has an invalid end_session_endpoint, logging out locally");
				return callback(null);
			}
			
			var logout = { state: crypto.randomBytes(24).toString('base64url'), expires: Tools.timeNow(true) + LOGIN_WINDOW_SEC };
			self.setOIDCCookie( args, LOGOUT_COOKIE, OIDCToken.seal(self.server.config.get('secret_key'), logout), LOGIN_WINDOW_SEC );
			
			var query = new URLSearchParams({
				id_token_hint: session.oidc.id_token,
				client_id: conf.client_id,
				post_logout_redirect_uri: self.getOIDCLogoutRedirectURI(),
				state: logout.state
			}).toString();
			args.resp = { location: endpoint + (endpoint.match(/\?/) ? '&' : '?') + query };
			callback(null);
		} );
	},
	
	api_oidc_logout_callback: function(args, callback) {
		// The provider sends the browser back here after the logout.  The login page says that the
		// logout is done only when the state is the one this browser left with.
		var query = args.query || {};
		var logout = OIDCToken.unseal( this.server.config.get('secret_key'), args.cookies[LOGOUT_COOKIE] );
		
		// the logout state cookie is single use
		this.setOIDCCookie( args, LOGOUT_COOKIE, '', 0 );
		
		var done = !!logout && (typeof(logout.expires) == 'number') && (logout.expires >= Tools.timeNow(true)) &&
			OIDCToken.safeEqual(query.state, logout.state);
		this.oidcRedirect( this.getOIDCBaseURL() + '/#Login' + (done ? '?oidc_logout=1' : ''), callback );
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

	guardPasswordLogin: function() {
		// Password logins are checked here, and only those with the right password reach the user
		// module.  The user module would lock an account after too many wrong
		// passwords (max_failed_logins_per_hour) until its password is reset, refusing the resume
		// of its sessions as well, so anyone who knows a username could cut its user off.  Instead,
		// once the limit is passed, password login of that account is refused until an hour after
		// its first wrong password, while its sessions go on.  Only the wrong passwords of an
		// existing account count towards its lock, so logins with made-up usernames never lock a
		// real account, however many there are.  Every refusal gets the answer for a wrong
		// password, after a delay that grows with the refusals of the username, and that answer and
		// delay are the same for missing accounts, single sign-on only accounts and accounts with a
		// password, locked or not.  Every login also makes the same bcrypt check in the password
		// pool, off the event loop: missing, single sign-on only and locked accounts are checked
		// against a dummy hash of the same cost.  So neither the answer, nor its time, nor the load
		// of the server (such as the latency of other requests at the same time) tells which
		// accounts exist.  When the pool is full, a login is refused at once as a locked account
		// is, and not counted, as its password was not checked: a flood of logins can then refuse
		// the logins of others (see PASSWORD_QUEUE_LIMIT), but never blocks the server or locks
		// an account.
		// The parameters are checked first, exactly as the user module checks them, so that a
		// malformed request gets the same answer for every account.  With `local_login` false every
		// password login is refused at once, and nothing is counted or checked.
		var self = this;
		var usermgr = this.usermgr;
		var login = usermgr.api_login;
		// wrong passwords of existing accounts, by username, in the order their windows start
		this.passwordLoginFailures = new Map();
		// password logins being checked, by username
		this.passwordLoginsPending = new Map();
		// refusals of every username, for the delay of the answers
		this.passwordLoginSketch = {
			key: crypto.randomBytes(32),
			start: Date.now(),
			current: new Uint8Array( LOGIN_SKETCH_ROWS * LOGIN_SKETCH_WIDTH ),
			previous: new Uint8Array( LOGIN_SKETCH_ROWS * LOGIN_SKETCH_WIDTH )
		};
		// bcrypt work of password checks, and the hash that accounts without one are checked
		// against, made as the user module makes hashes, so at the same cost (SHA-256 hashes, with
		// `use_bcrypt` off, are fast and checked on the event loop as before)
		if (usermgr.config.get('use_bcrypt')) {
			this.passwordPool = new PasswordPool( PASSWORD_THREADS, PASSWORD_QUEUE_LIMIT, PASSWORD_KEY_LIMIT, function(msg) {
				self.logError( 'password', msg );
			} );
			this.passwordDummyHash = bcrypt.hashSync( crypto.randomBytes(32).toString('hex') );
		}

		usermgr.api_login = function(args, callback) {
			var started = Date.now();
			var params = args.params || {};
			if (!usermgr.requirePost(args, callback)) return;
			if (!usermgr.requireParams(params, { username: usermgr.usernameMatch, password: /.+/ }, callback)) return;

			var conf = self.getOIDCConfig();
			if (conf && !conf.local_login) return usermgr.doError( 'login', "Username or password incorrect.", callback );

			var key = usermgr.normalizeUsername( params.username );
			var pending = self.passwordLoginsPending;
			var refuse = function() {
				// The delay runs from the start of the request, which also hides the password check.
				var delay = started + self.getPasswordLoginDelay( self.countPasswordLoginRefusal(key, started) ) - Date.now();
				setTimeout( function() {
					usermgr.doError( 'login', "Username or password incorrect.", callback );
				}, Math.max(0, delay) );
			};

			// Passwords that are being checked count as wrong ones until they are, so that parallel
			// attempts cannot pass the limit.  A locked account is checked against the dummy hash.
			if (self.getPasswordLoginFailures(key, started) + (pending.get(key) || 0) > usermgr.config.get('max_failed_logins_per_hour')) {
				return self.checkPassword( key, params.password, null, function() { refuse(); } );
			}
			pending.set( key, (pending.get(key) || 0) + 1 );

			self.storage.get( 'users/' + key, function(err, user) {
				args.perf.begin('compare');
				self.checkPassword( key, params.password, user, function(err, result) {
					args.perf.end('compare');

					var count = pending.get(key) - 1;
					if (count) pending.set( key, count );
					else pending.delete(key);

					// A password the pool did not check is neither right nor wrong.
					if (err) {
						if (err != PasswordPool.BUSY) self.logError( 'login', "Password check failed: " + err );
						return refuse();
					}

					// A lock that an earlier version left until a password reset (force_password_reset)
					// refuses the right password as a wrong one too, so that it reveals nothing either.
					if (!result || user.force_password_reset || (conf && user.oidc_only)) {
						if (user) self.addPasswordLoginFailure( key, started );
						return refuse();
					}

					// The user module compares the password again: it gets the result of this check.
					var checked = self.getPasswordProxy( args, callback, null, { password: params.password, hash: user.password, salt: user.salt, result: result } );
					login.call( checked, args, callback );
				} );
			} );
		};
	},

	guardPasswordChecks: function() {
		// The user module checks and hashes passwords on the event loop in its account calls too:
		// a user checking their password to change it or to delete their account, a new account,
		// a password reset, and the user editor of administrators.  With bcrypt these calls run on a
		// copy of the module that checks and hashes passwords in the password pool, and they answer
		// that there are too many password checks when the pool is full.
		var self = this;
		var usermgr = this.usermgr;
		var calls = {
			api_create: null, api_update: 'old_password', api_delete: 'password',
			api_reset_password: null, api_admin_create: null, api_admin_update: null
		};
		Object.keys(calls).forEach( function(name) {
			var handler = usermgr[name];
			usermgr[name] = function(args, callback) {
				if (!self.passwordPool) return handler.apply( this, arguments );
				handler.call( self.getPasswordProxy(args, callback, calls[name], null), args, callback );
			};
		} );
	},

	checkPassword: function(key, password, user, callback) {
		// Check a password of a user record, or of none, in the password pool: callback(err, matches).
		// A record without a bcrypt hash (no account, a single sign-on account with a random value in
		// place of a password) is checked against the dummy hash, and never matches, so that every
		// check takes the same work.  Checks are limited by key (a username) in the pool.
		var usermgr = this.usermgr;
		if (!this.passwordPool) {
			return setImmediate( callback, null, !!user && usermgr.comparePasswords(password, user.password, user.salt) );
		}
		var valid = !!user && BCRYPT_HASH.test(user.password);
		this.passwordPool.compare( key, password + (valid ? user.salt : ''), valid ? user.password : this.passwordDummyHash, function(err, result) {
			callback( err, valid && !err && result );
		} );
	},

	getPasswordProxy: function(args, callback, field, known) {
		// A copy of the user module for one call, whose password work runs in the password pool.  The
		// user module checks and hashes passwords with synchronous methods, so:
		// - a check of the given password field is made when the call loads the session, before the
		//   call checks the password of the user (or one already made is given as `known`), and the
		//   module gets its result;
		// - a hash stands in for the new password until the account is saved, and is made then.
		var self = this;
		var usermgr = this.usermgr;
		var storage = usermgr.storage;
		var checks = known ? [ known ] : [];
		var hashes = new Map();
		var proxy = Object.create( usermgr );
		var busy = "Too many password checks at the moment, please try again.";

		proxy.comparePasswords = function(password, hash, salt) {
			for (var idx = 0, len = checks.length; idx < len; idx++) {
				var check = checks[idx];
				if ((check.password === password) && (check.hash === hash) && (check.salt === salt)) return check.result;
			}
			// never checked on the event loop: a password that was not checked in advance is wrong
			usermgr.logError( 'login', "Password was not checked in advance" );
			return false;
		};

		if (field) proxy.loadSession = function(load_args, load_callback) {
			usermgr.loadSession( load_args, function(err, session, user) {
				if (!session || !user) return load_callback( err, session, user );
				var password = args.params[field];
				self.checkPassword( usermgr.normalizeUsername(user.username), password, user, function(err, result) {
					if (err == PasswordPool.BUSY) return usermgr.doError( 'user', busy, callback );
					if (err) usermgr.logError( 'login', "Password check failed: " + err );
					checks.push({ password: password, hash: user.password, salt: user.salt, result: !!result });
					load_callback( null, session, user );
				} );
			} );
		};

		// without bcrypt, hashes are fast and made as before
		if (!this.passwordPool) return proxy;

		proxy.generatePasswordHash = function(password, salt) {
			var stand_in = 'pending-' + Tools.generateUniqueID(32);
			hashes.set( stand_in, password + salt );
			return stand_in;
		};
		var put = function(key, value, put_callback) {
			if (!value || !hashes.has(value.password)) return storage.put.apply( storage, arguments );
			self.passwordPool.hash( key, hashes.get(value.password), function(err, hash) {
				if (err) return put_callback( (err == PasswordPool.BUSY) ? busy : err );
				value.password = hash;
				storage.put( key, value, put_callback );
			} );
		};
		// the storage, with its other methods called on itself
		proxy.storage = new Proxy( storage, {
			get: function(target, prop) {
				if (prop == 'put') return put;
				return (typeof(target[prop]) == 'function') ? target[prop].bind(target) : target[prop];
			}
		} );

		return proxy;
	},

	getPasswordLoginFailures: function(key, now) {
		// How many wrong passwords an existing account has had in its current window.  Windows are
		// kept in the order they start, so the ended ones are at the front.
		var failures = this.passwordLoginFailures;
		var oldest;
		while ((oldest = failures.entries().next().value) && (now - oldest[1].start >= LOGIN_FAILURE_WINDOW_MS)) {
			failures.delete( oldest[0] );
		}
		var entry = failures.get(key);
		return (entry && (now - entry.start < LOGIN_FAILURE_WINDOW_MS)) ? entry.count : 0;
	},

	addPasswordLoginFailure: function(key, now) {
		// Count a wrong password of an existing account, starting a new window if its last one ended.
		var failures = this.passwordLoginFailures;
		var entry = failures.get(key);
		if (!entry || (now - entry.start >= LOGIN_FAILURE_WINDOW_MS)) {
			failures.delete(key);
			entry = { count: 0, start: now };
			failures.set( key, entry );
		}
		entry.count++;
	},

	countPasswordLoginRefusal: function(key, now) {
		// Count a refusal of a username, existing or not, in the sketch, and return how many
		// refusals of it the sketch holds for the current hour and the one before.  That is never
		// fewer than there were, and more only when other usernames share all its counters.  The
		// sketch is never cleared for a username, as its counters are shared.
		var sketch = this.passwordLoginSketch;
		var windows = Math.floor( (now - sketch.start) / LOGIN_FAILURE_WINDOW_MS );
		if (windows > 0) {
			var spare = sketch.previous.fill(0);
			if (windows == 1) {
				sketch.previous = sketch.current;
				sketch.current = spare;
			}
			else sketch.current.fill(0);
			sketch.start += windows * LOGIN_FAILURE_WINDOW_MS;
		}

		var hash = crypto.createHmac( 'sha256', sketch.key ).update( key ).digest();
		var count = Infinity;
		for (var row = 0; row < LOGIN_SKETCH_ROWS; row++) {
			var idx = (row * LOGIN_SKETCH_WIDTH) + (hash.readUInt32LE(row * 4) & (LOGIN_SKETCH_WIDTH - 1));
			if (sketch.current[idx] < 255) sketch.current[idx]++;
			count = Math.min( count, sketch.current[idx] + sketch.previous[idx] );
		}
		return count;
	},

	getPasswordLoginDelay: function(count) {
		// How long the answer to the given refusal of a username takes.
		return Math.min( LOGIN_DELAY_MAX_MS, LOGIN_DELAY_MIN_MS * Math.pow(2, Math.max(0, count - 1)) );
	},

	clearPasswordLoginFailures: function(username) {
		// Lift the lock of an account, when its identity has been confirmed or its password set.
		// Its wrong passwords are still answered after the delay that the sketch gives.
		this.passwordLoginFailures.delete( this.usermgr.normalizeUsername(username) );
	}

} );
