// Cronicle API Layer
// Copyright (c) 2015 Joseph Huckaby
// Released under the MIT License

var fs = require('fs');
var assert = require("assert");
var async = require('async');
var moment = require('moment-timezone');

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var IdentityToken = require('./identity-token.js');
var PluginParamEnv = require('./plugin-param-env.js');
var EVENT_KEYS = require('./event-keys.js');

// What a user may send about their own account, by API call of the user module.  It saves
// everything it gets into the account, such as another password hash or a flag.
var ACCOUNT_KEYS = {
	api_create: ['username', 'full_name', 'email', 'password'],
	api_update: ['username', 'full_name', 'email', 'old_password', 'new_password', 'session_id'],
	api_delete: ['username', 'password', 'session_id']
};

module.exports = Class.create({
	
	__mixins: [
		require('./api/config.js'),
		require('./api/category.js'),
		require('./api/group.js'),
		require('./api/plugin.js'),
		require('./api/event.js'),
		require('./api/job.js'),
		require('./api/admin.js'),
		require('./api/apikey.js'),
		require('./api/oidc.js'),
		require('./api/identity.js'),
		require('./api/apply.js'),
		require('./api/managed.js'),
		require('./api/privacy.js')
	],
	
	getAPINamespace: function() {
		// The API component calls handlers without catching what they throw, and an
		// uncaught exception shuts the whole daemon down.  Register wrapped handlers
		// instead, so that a handler which throws fails only its own request.  They are
		// looked up on each request, so handlers added after startup are found as well.
		var self = this;
		var isHandler = function(key) {
			return (typeof(key) == 'string') && !!key.match(/^api_\w+$/) && (typeof(self[key]) == 'function');
		};
		return new Proxy( {}, {
			has: function(target, key) { return isHandler(key); },
			get: function(target, key) { return isHandler(key) ? self.wrapAPIHandler(key) : undefined; }
		} );
	},
	
	wrapAPIHandler: function(name) {
		// Only exceptions thrown before the handler returns are caught here.  Those thrown
		// later, in callbacks of storage or other asynchronous calls, still end the daemon
		// (see emergencyShutdown), as the request they belong to is no longer known.
		var self = this;
		return function(args, callback) {
			var responded = false;
			var respond = function() {
				responded = true;
				return callback.apply( null, arguments );
			};
			try {
				return self[name]( args, respond );
			}
			catch (err) {
				var api_name = name.replace(/^api_/, '');
				self.logError('api', "Uncaught exception in API " + api_name + ": " + err, { stack: err && err.stack });
				if (responded) return;
				respond( "500 Internal Server Error", { 'Content-Type': 'application/json' }, JSON.stringify({
					code: 'api',
					description: "Internal Server Error in API: " + api_name
				}) );
			}
		};
	},
	
	api_ping: function(args, callback) {
		// hello
		callback({ code: 0 });
	},
	
	api_check_user_exists: function(args, callback) {
		// checks if username is taken (used for showing green checkmark on form)
		var self = this;
		var params = args.params;
		var path = 'users/' + this.usermgr.normalizeUsername(params.username);
		
		if (!this.requireParams(params, {
			username: this.usermgr.usernameMatch
		}, callback)) return;
		
		// do not cache this API response
		this.forceNoCacheResponse(args);
		
		// if we are using the `free_accounts` feature, we can skip the auth check
		if (this.usermgr.config.get('free_accounts')) {
			this.storage.get(path, function(err, user) {
				callback({ code: 0, user_exists: !!user });
			} );
			return;
		}
		
		// perform auth check before username check
		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireValidUser(session, user, callback)) return;
			
			self.storage.get(path, function(err, user) {
				callback({ code: 0, user_exists: !!user });
			} );
		}); // loaded session
	},
	
	api_status: function(args, callback) {
		// simple status, used by monitoring tools
		// do not cache this API response
		this.forceNoCacheResponse(args);
		
		// Restrict runtime details to the web server's default ACL.  Check every
		// client and proxy IP, so a forwarded header cannot bypass the socket IP.
		// Public monitoring tools and cluster peers must be added to the ACL.
		if (!this.web.defaultACL.checkAll(args.ips)) {
			return callback( "403 Forbidden", { 'Content-Type': "text/plain" }, "403 Forbidden: ACL disallowed request.\n" );
		}
		
		var tick_age = 0;
		var now = Tools.timeNow();
		if (this.lastTick) tick_age = now - this.lastTick;
		
		var data = {
			code: 0,
			version: this.server.__version,
			node: process.version,
			hostname: this.server.hostname,
			ip: this.server.ip,
			pid: process.pid,
			now: now,
			uptime: Math.floor( now - (this.server.started || now) ),
			last_tick: this.lastTick || now,
			tick_age: tick_age,
			cpu: process.cpuUsage(),
			mem: process.memoryUsage()
		};
		
		callback(data);
		
		// self-check: if tick_age is over 60 seconds, log a level 1 debug alert
		if (tick_age > 60) {
			var msg = "EMERGENCY: Tick age is over 60 seconds (" + Math.floor(tick_age) + "s) -- Server should be restarted immediately.";
			this.logDebug(1, msg, data);
			
			// JH 2018-08-28 Commenting this out for now, because an unsecured API should not have the power to cause an internal restart.
			// This kind of thing should be handled by external monitoring tools.
			// this.restartLocalServer({ reason: msg });
		}
	},
	
	forceNoCacheResponse: function(args) {
		// make sure this response isn't cached, ever
		args.response.setHeader( 'Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate' );
		args.response.setHeader( 'Expires', 'Thu, 01 Jan 1970 00:00:00 GMT' );
	},
	
	getServerBaseAPIURL: function(hostname, ip) {
		// construct fully-qualified URL to API on specified hostname
		// use proper protocol and ports as needed
		var api_url = '';
		
		if (ip && !this.server.config.get('server_comm_use_hostnames')) hostname = ip;
		
		if (this.web.config.get('https') && this.web.config.get('https_force')) {
			api_url = 'https://' + hostname;
			if (this.web.config.get('https_port') != 443) api_url += ':' + this.web.config.get('https_port');
		}
		else {
			api_url = 'http://' + hostname;
			if (this.web.config.get('http_port') != 80) api_url += ':' + this.web.config.get('http_port');
		}
		api_url += this.api.config.get('base_uri');
		
		return api_url;
	},
	
	getWorkerServerBaseAPIURL: function(hostname, ip) {
		// construct fully-qualified URL to API on specified worker server hostname
		// use proper protocol and ports as needed
		var api_url = '';
		
		if (ip && !this.server.config.get('server_comm_use_hostnames')) hostname = ip;
		
		if (this.web.config.get('https') && this.web.config.get('https_force')) {
			api_url = 'https://' + hostname;
			var port = this.server.config.get('remote_server_port') || this.web.config.get('https_port');
			if (port != 443) api_url += ':' + port;
		}
		else {
			api_url = 'http://' + hostname;
			var port = this.server.config.get('remote_server_port') || this.web.config.get('http_port');
			if (port != 80) api_url += ':' + port;
		}
		api_url += this.api.config.get('base_uri');
		
		return api_url;
	},
	
	validateOptionalParams: function(params, rules, callback) {
		// vaildate optional params given rule set
		assert( arguments.length == 3, "Wrong number of arguments to validateOptionalParams" );
		
		for (var key in rules) {
			if (key in params) {
				var rule = rules[key];
				var type_regexp = rule[0];
				if (typeof(type_regexp) == 'string') type_regexp = new RegExp('^' + type_regexp + '$');
				var value_regexp = rule[1];
				var value = params[key];
				var type_value = typeof(value);
				
				if (!type_value.match(type_regexp)) {
					this.doError('api', "Malformed parameter type: " + key + " (" + type_value + ")", callback);
					return false;
				}
				else if (!value.toString().match(value_regexp)) {
					this.doError('api', "Malformed parameter value: " + key, callback);
					return false;
				}
			}
		}
		
		return true;
	},
	
	deleteUnknownEventKeys: function(event) {
		// Event data from a client: keep only what a client may set (see event-keys.js).  An Event
		// becomes the start of a job and of the e-mails and web hooks about it, so anything else
		// saved in it could pass for a result of the job, an attachment, or an update of the Event
		// that only the output of a job may ask for.
		for (var key in event) {
			if (!EVENT_KEYS.includes(key)) delete event[key];
		}
		return event;
	},
	
	requireValidStateDir: function(event, callback) {
		// The persistent directory of an Event belongs to the temporary user of its running job
		// (see prepareIsolatedJob).  Takes the complete Event, as an update may hold only a part.
		if (!event.keep_state) return true;
		if (!event.isolated) {
			return this.doError('event', "Only an isolated event can have a persistent directory (keep_state): turn on isolated as well.", callback);
		}
		if (event.max_children > 1) {
			return this.doError('event', "An event with a persistent directory (keep_state) runs one job at a time, so max_children cannot be more than 1.", callback);
		}
		return true;
	},
	
	requireValidEventData: function(event, callback) {
		// make sure params contains valid event data (optional params)
		// otherwise throw an API error and return false
		// used by create_event, update_event, run_event and update_job APIs
		var RE_TYPE_STRING = /^(string)$/,
			RE_TYPE_BOOL = /^(boolean|number)$/,
			RE_TYPE_NUM = /^(number)$/,
			RE_ALPHANUM = /^\w+$/, 
			RE_POS_INT = /^\d+$/, 
			RE_BOOL = /^(\d+|true|false)$/;
		
		var rules = {
			algo: [RE_TYPE_STRING, RE_ALPHANUM],
			api_key: [RE_TYPE_STRING, RE_ALPHANUM],
			catch_up: [RE_TYPE_BOOL, RE_BOOL],
			category: [RE_TYPE_STRING, RE_ALPHANUM],
			chain: [RE_TYPE_STRING, /^\w*$/],
			chain_error: [RE_TYPE_STRING, /^\w*$/],
			cpu_limit: [RE_TYPE_NUM, RE_POS_INT],
			cpu_sustain: [RE_TYPE_NUM, RE_POS_INT],
			created: [RE_TYPE_NUM, RE_POS_INT],
			detached: [RE_TYPE_BOOL, RE_BOOL],
			enabled: [RE_TYPE_BOOL, RE_BOOL],
			id: [RE_TYPE_STRING, RE_ALPHANUM],
			isolated: [RE_TYPE_BOOL, RE_BOOL],
			keep_state: [RE_TYPE_BOOL, RE_BOOL],
			log_max_size: [RE_TYPE_NUM, RE_POS_INT],
			max_children: [RE_TYPE_NUM, RE_POS_INT],
			memory_limit: [RE_TYPE_NUM, RE_POS_INT],
			memory_sustain: [RE_TYPE_NUM, RE_POS_INT],
			modified: [RE_TYPE_NUM, RE_POS_INT],
			multiplex: [RE_TYPE_BOOL, RE_BOOL],
			notes: [RE_TYPE_STRING, /.*/],
			notify_success: [ 'string', /^[\w\-\@\.\,\s]*$/ ], 
			notify_fail: [ 'string', /^[\w\-\@\.\,\s]*$/ ], 
			now: [RE_TYPE_NUM, RE_POS_INT],
			plugin: [RE_TYPE_STRING, RE_ALPHANUM],
			queue: [RE_TYPE_BOOL, RE_BOOL],
			queue_max: [RE_TYPE_NUM, RE_POS_INT],
			retries: [RE_TYPE_NUM, RE_POS_INT],
			retry_delay: [RE_TYPE_NUM, RE_POS_INT],
			stagger: [RE_TYPE_NUM, RE_POS_INT],
			target: [RE_TYPE_STRING, /^[\w\-\.]+$/],
			timeout: [RE_TYPE_NUM, RE_POS_INT],
			timezone: [RE_TYPE_STRING, /.*/],
			title: [RE_TYPE_STRING, /\S/],
			username: [RE_TYPE_STRING, /^[\w\-\.]+$/],
			web_hook: [RE_TYPE_STRING, /(^$|https?\:\/\/\S+)$/i]
		};
		if (!this.validateOptionalParams(event, rules, callback)) return false;
		
		// systemd-run waits for an isolated job, which a detached job must outlive
		if (event.isolated && event.detached) {
			this.doError('event', "An isolated event cannot be detached.", callback);
			return false;
		}
		
		// Launch-context fields are admin-only Plugin controls.
		// Strip event/API copies here so they cannot be persisted or used as run overrides.
		delete event.cwd;
		delete event.uid;
		delete event.gid;
		delete event.env;
		
		// The manager of an Event is set by apply_config, and by create_event and update_event
		// for the API Key of that manager (see takeManagedBy), not by jobs or run overrides.
		delete event.managed_by;
		
		// make sure title doesn't contain HTML metacharacters
		if (event.title && event.title.match(/[<>]/)) {
			this.doError('api', "Malformed title parameter: Cannot contain HTML metacharacters", callback);
			return false;
		}
		if (event.notes && event.notes.match(/[<>]/)) {
			this.doError('api', "Malformed notes parameter: Cannot contain HTML metacharacters", callback);
			return false;
		}
		
		// release source (falsy means none)
		if (event.release) {
			var release_error = this.getReleaseSourceError(event.release);
			if (release_error) {
				this.doError('api', "Malformed event parameter: release: " + release_error, callback);
				return false;
			}
		}
		
		// params
		if (("params" in event) && (typeof(event.params) != 'object')) {
			this.doError('api', "Malformed event parameter: params (must be object)", callback);
			return false;
		}
		
		// job-driven Event update (can be falsey, or object)
		// (it becomes Event data, so the same rules apply to its fields)
		if (event.update_event) {
			if (!Tools.isaHash(event.update_event)) {
				this.doError('api', "Malformed event parameter: update_event (must be object)", callback);
				return false;
			}
			// An update that sets another update has no use, and checking nested updates
			// without a limit would let a deeply nested request overflow the stack.
			if ("update_event" in event.update_event) {
				this.doError('api', "Malformed event parameter: update_event (cannot be nested)", callback);
				return false;
			}
			if (!this.requireValidEventData(event.update_event, callback)) return false;
			
			// how a job was started is not Event data (see jobStartKeys)
			this.deleteJobStartKeys(event.update_event);
		}
		
		// workload identity (falsey, or object with provider settings)
		if ("identity" in event) {
			var identity = IdentityToken.normalizeIdentity( event.identity );
			if (identity.error) {
				this.doError('api', identity.error, callback);
				return false;
			}
			event.identity = identity.identity;
		}
		
		// timing (can be falsey, or object)
		if (event.timing) {
			if (typeof(event.timing) != 'object') {
				this.doError('api', "Malformed event parameter: timing (must be object)", callback);
				return false;
			}
			
			// check timing keys, should all be arrays of ints
			var timing = event.timing;
			for (var key in timing) {
				if (!key.match(/^(years|months|days|weekdays|hours|minutes)$/)) {
					this.doError('api', "Unknown event timing parameter: " + key, callback);
					return false;
				}
				var values = timing[key];
				if (!Tools.isaArray(values)) {
					this.doError('api', "Malformed event timing parameter: " + key + " (must be array)", callback);
					return false;
				}
				for (var idx = 0, len = values.length; idx < len; idx++) {
					var value = values[idx];
					if (typeof(value) != 'number') {
						this.doError('api', "Malformed event timing parameter: " + key + " (must be array of numbers)", callback);
						return false;
					}
					if ((key == 'years') && (value < 1)) {
						this.doError('api', "Malformed event timing parameter: " + key + " (value out of range: " + value + ")", callback);
						return false;
					}
					if ((key == 'months') && ((value < 1) || (value > 12))) {
						this.doError('api', "Malformed event timing parameter: " + key + " (value out of range: " + value + ")", callback);
						return false;
					}
					if ((key == 'days') && ((value < 1) || (value > 31))) {
						this.doError('api', "Malformed event timing parameter: " + key + " (value out of range: " + value + ")", callback);
						return false;
					}
					if ((key == 'weekdays') && ((value < 0) || (value > 6))) {
						this.doError('api', "Malformed event timing parameter: " + key + " (value out of range: " + value + ")", callback);
						return false;
					}
					if ((key == 'hours') && ((value < 0) || (value > 23))) {
						this.doError('api', "Malformed event timing parameter: " + key + " (value out of range: " + value + ")", callback);
						return false;
					}
					if ((key == 'minutes') && ((value < 0) || (value > 59))) {
						this.doError('api', "Malformed event timing parameter: " + key + " (value out of range: " + value + ")", callback);
						return false;
					}
				}
			}
		} // timing
		
		// timezone must be one of the supported moment timezones
		if (event.timezone) {
			var zones = moment.tz.names();
			if (!zones.includes(event.timezone)) {
				this.doError('api', "Malformed or unknown timezone: " + event.timezone, callback);
				return false;
			}
		}
		
		return true;
	},
	
	requireValidEventParams: function(params, plugin, callback) {
		// Only allow Event params that are defined by the admin-controlled Plugin.
		// This prevents arbitrary param keys from becoming child environment variables.
		var allowed_params = Object.create(null);
		if (plugin.params) plugin.params.forEach( function(param) {
			allowed_params[ param.id ] = true;
		} );
		
		for (var key in params) {
			if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
			if (!allowed_params[key]) {
				this.doError('event', "Unknown Plugin parameter: " + key, callback);
				return false;
			}
			// Plugins saved before the names were checked may still define such a parameter.
			var env_error = PluginParamEnv.getParamEnvError(key);
			if (env_error) {
				this.doError('event', env_error, callback);
				return false;
			}
		}

		// Values that would stop every job of the Event (see launchJob)
		var malformed = this.getMalformedPluginParam( plugin, params );
		if (malformed) {
			this.doError('event', "Malformed Plugin parameter: " + malformed + " (cannot be an object or array)", callback);
			return false;
		}

		return true;
	},
	
	requireValidUser: function(session, user, callback) {
		// make sure user and session are valid
		// otherwise throw an API error and return false
		
		if (session && (session.type == 'api')) {
			// session is simulated, created by API key
			if (!user) {
				return this.doError('api', "Invalid API Key", callback);
			}
			if (!user.active) {
				return this.doError('api', "API Key is disabled", callback);
			}
			return true;
		} // api key
		
		if (!session) {
			return this.doError('session', "Session has expired or is invalid.", callback);
		}
		if (!user) {
			return this.doError('user', "User not found: " + session.username, callback);
		}
		if (!user.active) {
			return this.doError('user', "User account is disabled: " + session.username, callback);
		}
		var oidc_err = this.checkOIDCSession(session, user);
		if (oidc_err) {
			this.endOIDCSession(session, oidc_err);
			return this.doError('session', "Session has expired or is invalid.", callback);
		}
		return true;
	},
	
	requireAdmin: function(session, user, callback) {
		// make sure user and session are valid, and user is an admin
		// otherwise throw an API error and return false
		if (!this.requireValidUser(session, user, callback)) return false;
		
		if (!user.privileges.admin) {
			return this.doError('user', "User is not an administrator: " + session.username, callback);
		}
		
		return true;
	},
	
	hasPrivilege: function(user, priv_id) {
		// return true if user has privilege, false otherwise
		if (user.privileges.admin) return true; // admins can do everything
		if (user.privileges[priv_id]) return true;
		return false;
	},
	
	isChainRestricted: function(user) {
		// Administrators are unrestricted, even if old allowlist settings remain.
		// Either enabled limit disables chaining, regardless of the list contents.
		return !user.privileges.admin && !!(user.privileges.cat_limit || user.privileges.grp_limit);
	},
	
	prepareChainData: function(user, existing, updates, callback) {
		// chain_disabled is server-owned and monotonic.  Never write a client
		// value, including false, null or a storage increment string.  Omitting
		// the field also preserves a concurrent update that sets it to true.
		delete updates.chain_disabled;
		delete updates.chain_admin;
		var disabled = existing.chain_disabled || this.isChainRestricted(user);
		var nested = Tools.isaHash(updates.update_event) ? updates.update_event : {};
		delete nested.chain_disabled;
		delete nested.chain_admin;
		
		if (disabled) {
			// Empty values may clear old settings.  Check nested job-driven Event
			// updates too, so they cannot defer a forbidden change until completion.
			if (updates.chain || updates.chain_error || Tools.numKeys(updates.chain_params || {}) ||
				nested.chain || nested.chain_error || Tools.numKeys(nested.chain_params || {})) {
				return this.doError('event', "Chain reactions are disabled for restricted users and permanently flagged events or jobs. Clear chain, chain_error and chain_params to continue.", callback);
			}
			updates.chain_disabled = true;
			if (Tools.isaHash(updates.update_event)) nested.chain_disabled = true;
		}
		return true;
	},
	
	requireChainTargetPrivilege: function(args, user, existing, updates, callback, next) {
		// A chain reaction runs its target, so only an Event that the user may run can be
		// a new target: one in a Category and Server Group the user has access to, with the
		// run_events privilege.  A target with a workload identity takes an administrator.
		// This covers the chains of the Event and those of its saved update_event.  Targets
		// that are already set may stay, as the event editor resends them with every save.
		var self = this;
		var is_admin = this.hasPrivilege(user, 'admin');
		var nested = Tools.isaHash(updates.update_event) ? updates.update_event : {};
		var old_nested = Tools.isaHash(existing.update_event) ? existing.update_event : {};
		var targets = [];
		
		['chain', 'chain_error'].forEach( function(key) {
			if (updates[key] && (updates[key] !== existing[key])) targets.push( updates[key] );
			if (nested[key] && (nested[key] !== old_nested[key])) targets.push( nested[key] );
		} );
		
		// chain_admin is server-owned (see prepareChainData): it holds the chain and chain_error
		// targets that an administrator set on the Event, so that a target which got an identity
		// later runs only if one did (see chainReaction).  Only a target that the administrator
		// changes counts: the event editor resends the targets with every save, and saving the
		// Event for another reason must not approve a target that someone else set.
		if (is_admin) {
			var approved = Tools.isaHash(existing.chain_admin) ? Tools.copyHash(existing.chain_admin) : {};
			var changed = false;
			['chain', 'chain_error'].forEach( function(key) {
				if (!(key in updates) || (updates[key] === existing[key])) return;
				if (updates[key]) approved[key] = updates[key];
				else delete approved[key];
				changed = true;
			} );
			if (changed) updates.chain_admin = approved;
			return next();
		}
		if (!targets.length) return next();
		if (!this.requirePrivilege(user, "run_events", callback)) return;
		
		async.eachSeries( targets, function(target_id, callback) {
			self.storage.listFind( 'global/schedule', { id: target_id }, function(err, target) {
				if (err || !target) return callback( new Error("Chain reaction event not found: " + target_id) );
				if (target.identity) {
					return callback( new Error("Only administrators can chain to an event with a workload identity: " + target_id) );
				}
				if (!self.hasCategoryPrivilege(user, target.category) || !self.hasGroupPrivilege(args, user, target.target)) {
					return callback( new Error("You do not have access to the chain reaction event: " + target_id) );
				}
				callback();
			} );
		},
		function(err) {
			if (err) return self.doError('event', err.message, callback);
			next();
		} );
	},
	
	requireIdentityPrivilege: function(user, existing, updates, callback) {
		// A workload identity grants cloud access to whatever the Event runs.  Only
		// administrators may set it, or change what runs with it, where, and where its
		// output goes.  The release source picks the code that runs, just like the
		// script in the params.
		if (this.hasPrivilege(user, 'admin')) return true;
		
		var changed = ('identity' in updates) && !IdentityToken.isSameIdentity(existing.identity, updates.identity);
		var keys = existing.identity ? ['plugin', 'params', 'target', 'release'] : [];
		for (var idx = 0; !changed && (idx < keys.length); idx++) {
			var key = keys[idx];
			if (!(key in updates)) continue;
			try {
				changed = IdentityToken.stableStringify(updates[key]) !== IdentityToken.stableStringify(existing[key]);
			}
			catch (err) {
				// only too deeply nested values throw, before they could overflow the stack
				return this.doError('event', "Malformed event parameter: " + key + " (" + err.message + ")", callback);
			}
		}
		// The editor sends the switch with every save, so only a new value counts.
		if (existing.identity && ('isolated' in updates) && (!!updates.isolated !== !!existing.isolated)) changed = true;
		if (changed) {
			return this.doError('event', "Only administrators can change the workload identity of an event, or the plugin, parameters, target, isolation or release source of an event with an identity.", callback);
		}
		
		var output = existing.identity ? this.getChangedOutputKeys(existing, updates) : [];
		if (output.length) {
			return this.doError('event', "Only administrators can change the web hook, notifications or chain reactions of an event with a workload identity: " + output.join(', '), callback);
		}
		return true;
	},

	requireIdentityUser: function(existing, updates, plugin, callback) {
		// An Event that gets an identity, or another Plugin while it has one, must run
		// its jobs as a user of their own.  Events saved before are left as they are:
		// their jobs fail at launch (see launchLocalJob) until an administrator fixes them.
		// An isolated Event runs its jobs as a temporary user instead.
		var identity = ('identity' in updates) ? updates.identity : existing.identity;
		var isolated = ('isolated' in updates) ? updates.isolated : existing.isolated;
		if (!identity || isolated) return true;
		if (IdentityToken.isSameIdentity(existing.identity, identity) && (plugin.id === existing.plugin) && !existing.isolated) return true;

		var error = this.getIdentityUserError(plugin);
		if (error) return this.doError('event', error, callback);
		return true;
	},

	findEventPlugin: function(plugin_id, callback) {
		// the Plugin of an Event to save, and the users of Events and jobs (see getIdentityUsers)
		var self = this;
		this.storage.listFind( 'global/plugins', { id: plugin_id }, function(err, plugin) {
			if (err || !plugin) return callback( err, null );
			self.getIdentityUsers( function(err, users) {
				callback( null, plugin, err ? null : users );
			} );
		} );
	},
	
	requireSeparateIdentityUser: function(users, event, plugin, callback) {
		// Jobs with and without an identity do not share a user (see getIdentityUserConflict).
		// This applies to administrators too, and a job that starts checks it again.
		if (!users) return this.doError('event', "Failed to save event: Could not read the users of other events and jobs.", callback);
		var error = this.getIdentityUserConflict( users, plugin, event );
		if (error) return this.doError('event', error, callback);
		return true;
	},
	
	getEventUpdateCriteria: function(user, existing, updates) {
		// Criteria for saving an update that requireIdentityPrivilege checked against
		// existing.  listFind calls test() on criteria values while listFindUpdate
		// holds its lock, so the update is saved only if no administrator changed
		// the identity, or the code that runs with it, since that check (see
		// updateEventFromJob).
		var criteria = { id: existing.id };
		if (this.hasPrivilege(user, 'admin')) return criteria;
		var keys = ['identity', 'plugin', 'params', 'target', 'release', 'isolated'].concat( this.identityOutputKeys );
		if (!keys.some( function(key) { return key in updates; } )) return criteria;
		
		var stringify = function(value) {
			// only too deeply nested values throw, and those never match
			try { return IdentityToken.stableStringify(value); }
			catch (err) { return null; }
		};
		var sameAs = function(value) {
			var checked = stringify( value );
			return {
				test: function(current) {
					return (checked !== null) && (stringify(current) === checked);
				}
			};
		};
		criteria.identity = sameAs( existing.identity );

		// The code of an Event with an identity is what requireIdentityPrivilege let through
		// unchanged, so an update that sends it again must not restore a value that an
		// administrator replaced since then.
		if (existing.identity) ['plugin', 'params', 'target', 'release'].forEach( function(key) {
			if (key in updates) criteria[key] = sameAs( updates[key] );
		} );
		if (existing.identity && ('isolated' in updates)) {
			var isolated = !!updates.isolated;
			criteria.isolated = { test: function(current) { return !!current === isolated; } };
		}
		return criteria;
	},
	
	// Where the output of a job with a workload identity goes is for administrators
	// to decide, as the output may carry data obtained with the identity.  A chain
	// reaction passes the chain_data of the job to the next Event.
	identityOutputKeys: ['web_hook', 'notify_success', 'notify_fail', 'chain', 'chain_error'],
	
	getChangedOutputKeys: function(existing, updates) {
		// Removing a destination is allowed, and so is resending the current one, as
		// the event editor and the Watch setting send these fields with every save.
		return this.identityOutputKeys.filter( function(key) {
			return updates[key] && (updates[key] !== existing[key]);
		} );
	},
	
	requireJobOutputPrivilege: function(user, job, updates, callback) {
		// for update_job and update_jobs (run_event ignores these overrides instead)
		if (!job.identity || this.hasPrivilege(user, 'admin')) return true;
		
		var changed = this.getChangedOutputKeys(job, updates);
		if (changed.length) {
			return this.doError('job', "Only administrators can change the web hook, notifications or chain reactions of a job with a workload identity: " + changed.join(', '), callback);
		}
		return true;
	},
	
	hasCategoryPrivilege: function(user, cat_id) {
		// Check category access without emitting an API error.  This form is
		// useful when filtering collections before they cross a client boundary.
		if (user.privileges.admin) return true;
		if (!user.privileges.cat_limit) return true;
		return this.hasPrivilege(user, 'cat_' + cat_id);
	},
	
	hasGroupPrivilege: function(args, user, grp_id) {
		// Check group access without emitting an API error.  Targets may be a
		// Server Group ID or an individual hostname covered by an allowed group.
		if (user.privileges.admin) return true;
		if (!user.privileges.grp_limit) return true;
		if (this.hasPrivilege(user, 'grp_' + grp_id)) return true;
		if (!args.server_groups) return false;
		
		var groups = args.server_groups.filter( function(group) {
			return grp_id.match( group.regexp );
		} );
		for (var idx = 0, len = groups.length; idx < len; idx++) {
			if (this.hasPrivilege(user, 'grp_' + groups[idx].id)) return true;
		}
		return false;
	},
	
	filterScheduleForUser: function(args, user, schedule) {
		// Return only Events whose Category and target are both visible to the
		// authenticated principal.  Always return a new array for safe emission.
		var self = this;
		return (schedule || []).filter( function(event) {
			return self.hasCategoryPrivilege(user, event.category) &&
				self.hasGroupPrivilege(args, user, event.target);
		} ).map( function(event) { return self.getItemForUser(user, event); } );
	},
	
	filterActiveJobsForUser: function(args, user, jobs) {
		// Return only active Jobs whose Category and target are both visible to
		// the authenticated principal.  Preserve the Job ID keyed hash shape.
		var filtered_jobs = {};
		for (var id in (jobs || {})) {
			var job = jobs[id];
			if (this.hasCategoryPrivilege(user, job.category) && this.hasGroupPrivilege(args, user, job.target)) {
				filtered_jobs[id] = this.getItemForUser(user, job);
			}
		}
		return filtered_jobs;
	},
	
	requirePrivilege: function(user, priv_id, callback) {
		// make sure user has the specified privilege
		// otherwise throw an API error and return false
		if (this.hasPrivilege(user, priv_id)) return true;
		
		if (user.key) {
			return this.doError('api', "API Key ('"+user.title+"') does not have the required privileges to perform this action ("+priv_id+").", callback);
		}
		else {
			return this.doError('user', "User '"+user.username+"' does not have the required account privileges to perform this action ("+priv_id+").", callback);
		}
	},
	
	requireCategoryPrivilege: function(user, cat_id, callback) {
		// make sure user has the specified category privilege
		// otherwise throw an API error and return false
		if (this.hasCategoryPrivilege(user, cat_id)) return true;
		
		var priv_id = 'cat_' + cat_id;
		return this.requirePrivilege(user, priv_id, callback);
	},
	
	requireGroupPrivilege: function(args, user, grp_id, callback) {
		// make sure user has the specified server group privilege
		// otherwise throw an API error and return false
		var priv_id = 'grp_' + grp_id;
		if (this.hasGroupPrivilege(args, user, grp_id)) return true;
		
		// user does not have group privilege
		if (user.key) {
			return this.doError('api', "API Key ('"+user.title+"') does not have the required privileges to perform this action ("+priv_id+").", callback);
		}
		else {
			return this.doError('user', "User '"+user.username+"' does not have the required account privileges to perform this action ("+priv_id+").", callback);
		}
	},
	
	requireMaster: function(args, callback) {
		// make sure we are the master server
		// otherwise throw an API error and return false
		if (this.multi.master) return true;
		
		var status = "200 OK";
		var headers = {};
		
		if (this.multi.masterHostname) {
			// we know who master is, so let's give the client a hint
			status = "302 Found";
			
			var url = '';
			if (this.web.config.get('https') && this.web.config.get('https_force')) {
				url = 'https://' + (this.server.config.get('server_comm_use_hostnames') ? this.multi.masterHostname : this.multi.masterIP);
				if (this.web.config.get('https_port') != 443) url += ':' + this.web.config.get('https_port');
			}
			else {
				url = 'http://' + (this.server.config.get('server_comm_use_hostnames') ? this.multi.masterHostname : this.multi.masterIP);
				if (this.web.config.get('http_port') != 80) url += ':' + this.web.config.get('http_port');
			}
			url += args.request.url;
			
			headers['Location'] = url;
		}
		
		var msg = "This API call can only be invoked on the master server.";
		// this.logError( 'master', msg );
		callback( { code: 'master', description: msg }, status, headers );
		return false;
	},
	
	getClientInfo: function(args, params) {
		// proxy over to user module
		// var info = this.usermgr.getClientInfo(args, params);
		var info = null;
		if (params) info = Tools.copyHash(params, true);
		else info = {};
		
		info.ips = args.ips;
		info.headers = this.getSafeRequestHeaders(args);
		
		// augment with our own additions
		if (args.admin_user) info.username = args.admin_user.username;
		else if (args.user) {
			if (args.user.key) {
				// API Key
				info.api_key_id = args.user.id;
				info.api_title = args.user.title;
			}
			else {
				info.username = args.user.username;
			}
		}
		
		return info;
	},
	
	getSafeRequestHeaders: function(args) {
		// Keep useful audit headers without copying authentication credentials.
		return Tools.copyHashRemoveKeys(args.request.headers, {
			'x-api-key': 1, 'x-session-id': 1, 'cookie': 1,
			'authorization': 1, 'proxy-authorization': 1
		});
	},
	
	stripLegacyAPIKey: function(item) {
		// Older versions stored bearer keys as object attribution.  Redact only
		// this top-level metadata, preserving Plugin parameters and cached data.
		return Tools.copyHashRemoveKeys(item, { api_key: 1 });
	},
	
	loadSession: function(args, callback) {
		// Load user session or validate API Key
		// A session ID is not taken from the query string, where access logs and the Referer header
		// would keep it.  The web UI sends it in the request body, and API clients use API Keys.
		var self = this;
		var session_id = args.cookies['session_id'] || args.request.headers['x-session-id'] || args.params.session_id;
		var api_key = args.request.headers['x-api-key'] || args.params.api_key || args.query.api_key;
		
		// Capture credentials first, then always remove them from object data.
		// A user session may accompany an API key, and still takes precedence.
		delete args.params.api_key;
		delete args.query.api_key;
		delete args.request.headers['x-api-key'];
		delete args.params.session_id;
		delete args.query.session_id;
		
		if (session_id) {
			// A request body may hold any JSON value, and one that does not convert to a string throws.
			if (typeof(session_id) != 'string') return callback( new Error("Session ID is invalid"), null, null );
			
			this.storage.get('sessions/' + session_id, function(err, session) {
				if (err) return callback(err, null, null);
				
				// also load user
				self.storage.get('users/' + self.usermgr.normalizeUsername(session.username), function(err, user) {
					if (err) return callback(err, null, null);
					
					// set type to discern this from API Key sessions
					session.type = 'user';
					
					// Older versions let users save properties of an API Key into their account,
					// which would pass for the API Key that made a change.
					user = Tools.copyHashRemoveKeys( user, { key: 1, manages: 1, id: 1 } );
					
					// pass both session and user to callback
					callback(null, session, user);
				} );
			} );
			return;
		}
		
		// no session found, look for API Key
		if (!api_key) return callback( new Error("No Session ID or API Key could be found"), null, null );
		
		// A request body may hold any JSON value, and listFind treats one with a test property as a matcher.
		if (typeof(api_key) != 'string') return callback( new Error("API Key is invalid"), null, null );
		
		this.storage.listFind( 'global/api_keys', { key: api_key }, function(err, item) {
			if (err || !item) return callback(new Error("API Key is invalid"), null, null);
			
			// create simulated session and user objects
			var session = {
				type: 'api'
			};
			var user = item;
			
			// pass both "session" and "user" to callback
			callback(null, session, user);
		} );
		return;
	},
	
	guardUserInput: function() {
		// The user module converts required parameters, usernames and the session ID to strings
		// before it checks them, and a JSON object whose own toString or valueOf is not a function
		// throws there, which stops the server.  Refuse such values first, both for the API
		// calls here (which use these methods) and for its own user/* API calls.
		var usermgr = this.usermgr;
		var requireParams = usermgr.requireParams;
		var loadSession = usermgr.loadSession;
		var normalizeUsername = usermgr.normalizeUsername;
		
		usermgr.requireParams = function(params, rules, callback) {
			for (var key in rules) {
				if (params[key] && (typeof(params[key]) == 'object')) {
					this.doError('api', "Malformed parameter: " + key, callback);
					return false;
				}
			}
			return requireParams.apply( this, arguments );
		};
		
		usermgr.loadSession = function(args, callback) {
			var session_id = args.cookies['session_id'] || args.request.headers['x-session-id'] || args.params.session_id;
			if (session_id && (typeof(session_id) != 'string')) return callback( "NO_SESSION" );
			return loadSession.apply( this, arguments );
		};
		
		// (callers check the username with requireParams right after, which refuses the object)
		usermgr.normalizeUsername = function(username) {
			if (username && (typeof(username) == 'object')) return '';
			return normalizeUsername.apply( this, arguments );
		};

		// A user creating, changing or deleting their own account sends strings only.  These calls compare and
		// convert them without checking, and user/update saves any other value into the account, where
		// a later login converts it again (such as salt).  Privileges and roles are never used here.
		Object.keys(ACCOUNT_KEYS).forEach( function(name) {
			var handler = usermgr[name];
			usermgr[name] = function(args, callback) {
				for (var key in args.params) {
					var value = args.params[key];
					if (value && (typeof(value) == 'object') && !key.match(/^(privileges|roles)$/)) {
						return this.doError('api', "Malformed parameter: " + key, callback);
					}
					if (!ACCOUNT_KEYS[name].includes(key)) delete args.params[key];
				}
				return handler.apply( this, arguments );
			};
		} );
	},

	requireValidPaging: function(params, callback) {
		// offset and limit are converted with parseInt, which throws on a value that does not
		// convert to a string (a missing, null or false one means the default page, as before)
		var keys = [ 'offset', 'limit' ];
		for (var idx = 0, len = keys.length; idx < len; idx++) {
			var type = typeof(params[ keys[idx] ]);
			if (params[ keys[idx] ] && (type != 'number') && (type != 'string')) {
				this.doError('api', "Malformed parameter type: " + keys[idx] + " (" + type + ")", callback);
				return false;
			}
		}
		return true;
	},
	
	requireParams: function(params, rules, callback) {
		// proxy over to user module
		assert( arguments.length == 3, "Wrong number of arguments to requireParams" );
		return this.usermgr.requireParams(params, rules, callback);
	},
	
	doError: function(code, msg, callback) {
		// proxy over to user module
		assert( arguments.length == 3, "Wrong number of arguments to doError" );
		return this.usermgr.doError( code, msg, callback );
	}
	
});
