// Cronicle API Layer - Plugins
// Copyright (c) 2015 Joseph Huckaby
// Released under the MIT License

var fs = require('fs');
var sqparse = require('shell-quote').parse;

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var PluginParamEnv = require('../plugin-param-env.js');

module.exports = Class.create({
	
	//
	// Plugins:
	//
	
	api_get_plugins: function(args, callback) {
		// get list of plugins (with pagination)
		var self = this;
		var params = args.params;
		if (!this.requireValidPaging(params, callback)) return;
		if (!this.requireMaster(args, callback)) return;
		
		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireValidUser(session, user, callback)) return;
			
			self.storage.listGet( 'global/plugins', parseInt(params.offset || 0), parseInt(params.limit || 0), function(err, items, list) {
				if (err) {
					// no plugins found, not an error for this API
					return callback({ code: 0, rows: [], list: { length: 0 } });
				}
				
				// success, return plugins and list header
				callback({ code: 0, rows: self.getPluginsForUser(user, items), list: list });
			} ); // got plugin list
		} ); // loaded session
	},
	
	api_create_plugin: function(args, callback) {
		// add new plugin
		var self = this;
		var plugin = args.params;
		if (!this.requireMaster(args, callback)) return;
		
		if (!this.requireParams(plugin, {
			title: /\S/,
			command: /\S/
		}, callback)) return;
		
		if (!this.validateOptionalParams(plugin, {
			title: [ 'string', /.*/ ], 
			command: [ 'string', /.*/ ], 
			enabled: [ 'number', /^[1|0]$/ ], 
			cwd: [ 'string', /^[\w\s\-\/\.]*$/ ], 
			uid: [ 'string', /^[\w\-\.]*$/ ], 
			gid: [ 'string', /^[\w\-\.]*$/ ]
		}, callback)) return;
		
		// make sure title doesn't contain HTML metacharacters
		if (plugin.title && plugin.title.match(/[<>]/)) {
			return this.doError('api', "Malformed title parameter: Cannot contain HTML metacharacters", callback);
		}
		
		if (!this.requireValidPluginCommand(plugin.command, callback)) return;
		if (!this.requireValidPluginParams(plugin.params, callback)) return;
		
		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireAdmin(session, user, callback)) return;
			
			args.user = user;
			args.session = session;
			
			if (plugin.id) plugin.id = plugin.id.toString().toLowerCase().replace(/\W+/g, '');
			if (!plugin.id) plugin.id = self.getUniqueID('p');
			
			plugin.params = plugin.params || [];
			plugin.username = user.username;
			plugin.created = plugin.modified = Tools.timeNow(true);
			
			self.logDebug(6, "Creating new plugin: " + plugin.title, plugin);
			
			self.storage.listUnshift( 'global/plugins', plugin, function(err) {
				if (err) {
					return self.doError('plugin', "Failed to create plugin: " + err, callback);
				}
				
				self.logDebug(6, "Successfully created plugin: " + plugin.title, plugin);
				self.logTransaction('plugin_create', plugin.title, self.getClientInfo(args, { plugin: plugin }));
				self.logActivity('plugin_create', { plugin: plugin }, args);
				
				callback({ code: 0, id: plugin.id });
				
				// broadcast update to all websocket clients
				self.updateClientData( 'plugins' );
			} ); // list insert
		} ); // load session
	},
	
	api_update_plugin: function(args, callback) {
		// update existing plugin
		var self = this;
		var params = args.params;
		if (!this.requireMaster(args, callback)) return;
		
		if (!this.requireParams(params, {
			id: /^\w+$/
		}, callback)) return;
		
		if (!this.validateOptionalParams(params, {
			title: [ 'string', /.*/ ], 
			command: [ 'string', /.*/ ], 
			enabled: [ 'number', /^[1|0]$/ ], 
			cwd: [ 'string', /^[\w\s\-\/\.]*$/ ], 
			uid: [ 'string', /^[\w\-\.]*$/ ], 
			gid: [ 'string', /^[\w\-\.]*$/ ]
		}, callback)) return;
		
		// make sure title doesn't contain HTML metacharacters
		if (params.title && params.title.match(/[<>]/)) {
			return this.doError('api', "Malformed title parameter: Cannot contain HTML metacharacters", callback);
		}
		
		if (params.command) {
			if (!this.requireValidPluginCommand(params.command, callback)) return;
		}
		if (params.params) {
			if (!this.requireValidPluginParams(params.params, callback)) return;
		}
		
		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireAdmin(session, user, callback)) return;
			
			args.user = user;
			args.session = session;
			
			self.storage.listFind( 'global/plugins', { id: params.id }, function(err, plugin) {
				if (err || !plugin) {
					return self.doError('event', "Failed to locate plugin: " + params.id, callback);
				}
				
				self.requireIdentityPluginUser( plugin, params, callback, function() {
					params.modified = Tools.timeNow(true);
					
					self.logDebug(6, "Updating plugin: " + plugin.title, params);
					
					// pull abort flag out of event object, for use later
					var abort_jobs = 0;
					if (params.abort_jobs) {
						abort_jobs = params.abort_jobs;
						delete params.abort_jobs;
					}
					
					self.storage.listFindUpdate( 'global/plugins', { id: params.id }, params, function(err) {
						if (err) {
							return self.doError('plugin', "Failed to update plugin: " + err, callback);
						}
						
						// merge params into plugin, just so we have the full updated record
						for (var key in params) plugin[key] = params[key];
						
						self.logDebug(6, "Successfully updated plugin: " + plugin.title, params);
						self.logTransaction('plugin_update', plugin.title, self.getClientInfo(args, { plugin: params }));
						self.logActivity('plugin_update', { plugin: params }, args);
						
						callback({ code: 0 });
						
						// broadcast update to all websocket clients
						self.updateClientData( 'plugins' );
						
						// if plugin is disabled, abort all applicable jobs
						if (!plugin.enabled && abort_jobs) {
							var all_jobs = self.getAllActiveJobs(true);
							for (var key in all_jobs) {
								var job = all_jobs[key];
								if ((job.plugin == plugin.id) && !job.detached) {
									var msg = "Plugin '" + plugin.title + "' has been disabled.";
									self.logDebug(4, "Job " + job.id + " is being aborted: " + msg);
									self.abortJob({ id: job.id, reason: msg });
								} // matches plugin
							} // foreach job
						} // plugin disabled
						
						// if plugin is being enabled, force scheduler to re-tick the minute
						var dargs = Tools.getDateArgs( new Date() );
						if (params.enabled && !self.schedulerGraceTimer && !self.schedulerTicking && (dargs.sec != 59)) {
							self.schedulerMinuteTick( null, true );
						}
						
					} ); // update plugin
				} ); // identity events
			} ); // find plugin
		} ); // load session
	},
	
	api_delete_plugin: function(args, callback) {
		// delete existing plugin
		var self = this;
		var params = args.params;
		if (!this.requireMaster(args, callback)) return;
		
		if (!this.requireParams(params, {
			id: /^\w+$/
		}, callback)) return;
		
		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireAdmin(session, user, callback)) return;
			
			args.user = user;
			args.session = session;
			
			// Do not allow deleting plugin if any matching events in schedule
			self.storage.listFind( 'global/schedule', { plugin: params.id }, function(err, item) {
				if (item) {
					return self.doError('plugin', "Failed to delete plugin: Still assigned to one or more events.", callback);
				}
				
				self.logDebug(6, "Deleting plugin: " + params.id);
				
				// Okay to delete
				self.storage.listFindDelete( 'global/plugins', { id: params.id }, function(err, plugin) {
					if (err) {
						return self.doError('plugin', "Failed to delete plugin: " + err, callback);
					}
					
					self.logDebug(6, "Successfully deleted plugin: " + plugin.title, plugin);
					self.logTransaction('plugin_delete', plugin.title, self.getClientInfo(args, { plugin: plugin }));
					self.logActivity('plugin_delete', { plugin: plugin }, args);
					
					callback({ code: 0 });
					
					// broadcast update to all websocket clients
					self.updateClientData( 'plugins' );
					
				} ); // listFindDelete
			} ); // listFind
		} ); // load session
	},
	
	requireIdentityPluginUser: function(plugin, updates, callback, next) {
		// A Plugin used by Events with a workload identity cannot be moved to the daemon's
		// user (see launchLocalJob), and no user may run jobs with and without an identity
		// (see getIdentityUserConflict).
		var self = this;
		if (!('uid' in updates) || (this.getUserKey(updates.uid) === this.getUserKey(plugin.uid))) return next();
		
		this.storage.listGet( 'global/schedule', 0, 0, function(err, events) {
			if (err && (err.code != 'NoSuchKey')) {
				return self.doError('plugin', "Failed to update plugin: " + err, callback);
			}
			var own = (events || []).filter( function(event) { return event.plugin === plugin.id; } );
			var identity = own.filter( function(event) { return !!event.identity; } );
			var names = function(items) {
				return items.map( function(item) { return item.title + " (" + item.id + ")"; } ).join(', ');
			};
			
			if (identity.length && self.isDaemonUser(updates.uid)) {
				return self.doError('plugin', "Failed to update plugin: Jobs of events with a workload identity cannot run as the user that Cronice runs as, " + 
					"so 'Run as User (UID)' must name a dedicated system account while these events use the plugin: " + names(identity), callback);
			}
			
			self.getIdentityUsers( function(err, users) {
				if (err) return self.doError('plugin', "Failed to update plugin: " + err, callback);
				var user = users[ self.getUserKey(updates.uid) ] || { identity: [], other: [] };
				var conflicts = [];
				if (identity.length) conflicts = conflicts.concat( user.other );
				if (identity.length < own.length) conflicts = conflicts.concat( user.identity );
				if (conflicts.length) {
					return self.doError('plugin', "Failed to update plugin: Jobs with and without a workload identity cannot run as the same user, as the others could read the tokens. " + 
						"The events of this plugin would run jobs as the user of: " + names(conflicts), callback);
				}
				next();
			} );
		} );
	},
	
	requireValidPluginCommand: function(command, callback) {
		// make sure plugin command is valid
		if (command.match(/\s+(.+)$/)) {
			var cargs_raw = RegExp.$1;
			var cargs = sqparse( cargs_raw, {} );
			
			for (var idx = 0, len = cargs.length; idx < len; idx++) {
				var carg = cargs[idx];
				if (typeof(carg) == 'object') {
					return this.doError('plugin', "Plugin executable cannot contain any shell redirects or pipes.", callback);
				}
			}
		}
		
		return true;
	},
	
	requireValidPluginParams: function(params, callback) {
		// validate all plugin params
		if (!params) return this.doError('plugin', "Plugin params object not present.", callback);
		if (!Tools.isaArray(params)) return this.doError('plugin', "Plugin params is not an array.", callback);
		
		for (var idx = 0, len = params.length; idx < len; idx++) {
			var param = params[idx];
			if (!Tools.isaHash(param)) return this.doError('plugin', "Plugin Parameter is not an object.", callback);
			if (!param.id || (typeof(param.id) != 'string') || !param.id.match(/^\w+$/)) {
				return this.doError('plugin', "Plugin Parameter ID is invalid (must be alphanumeric).", callback);
			}
			// the ID names an environment variable of the job (see launchLocalJob)
			var env_error = PluginParamEnv.getParamIdError(param.id);
			if (env_error) return this.doError('plugin', env_error, callback);
			if (!param.type || (typeof(param.type) != 'string') || !param.type.match(/^\w+$/)) {
				return this.doError('plugin', "Plugin Parameter Type is invalid (must be alphanumeric).", callback);
			}
			if (!param.title) return this.doError('plugin', "Plugin Parameter Title is missing.", callback);
			if (typeof(param.title) != 'string') return this.doError('plugin', "Plugin Parameter Title is not a string.", callback);
			if (param.title.match(/[<>]/)) return this.doError('plugin', "Plugin Parameter Title contains HTML metacharacters.", callback);
			
			switch (param.type) {
				case 'text':
					// size, value
					if (!param.size || (typeof(param.size) != 'number')) return this.doError('plugin', "Plugin Parameter size is not a number.", callback);
					if (param.size < 1) return this.doError('plugin', "Plugin Parameter size must be a positive number.", callback);
					if (!('value' in param) || (typeof(param.value) != 'string')) return this.doError('plugin', "Plugin Parameter value is invalid.", callback);
					if (param.value.match(/[<>]/)) return this.doError('plugin', "Plugin Parameter text value contains HTML metacharacters.", callback);
				break;
				
				case 'textarea':
					// rows, value
					if (!param.rows || (typeof(param.rows) != 'number')) return this.doError('plugin', "Plugin Parameter rows is not a number.", callback);
					if (param.rows < 1) return this.doError('plugin', "Plugin Parameter rows must be a positive number.", callback);
					// `value` is allowed to have any characters for textareas, as it can be a full script source in any language
				break;
				
				case 'checkbox':
					// value
					if (!('value' in param) || (typeof(param.value) != 'number') || !param.value.toString().match(/^(1|0)$/)) {
						return this.doError('plugin', "Plugin Parameter checkbox value is invalid (must be 1 or 0).", callback);
					}
				break;
				
				case 'hidden':
					// value
					if (!('value' in param) || (typeof(param.value) != 'string')) return this.doError('plugin', "Plugin Parameter value is invalid.", callback);
					if (param.value.match(/[<>]/)) return this.doError('plugin', "Plugin Parameter text value contains HTML metacharacters.", callback);
				break;
				
				case 'select':
					// items (array), value
					if (!param.items || !Tools.isaArray(param.items)) return this.doError('plugin', "Plugin param select items is not an array.", callback);
					if (!param.items.length) return this.doError('plugin', "Plugin param select items is empty.", callback);
					
					for (var idy = 0, ley = param.items.length; idy < ley; idy++) {
						var item = param.items[idy];
						if (!item || (typeof(item) != 'string')) return this.doError('plugin', "Plugin param select item entry is invalid (must be string).", callback);
						if (item.match(/[<>]/)) return this.doError('plugin', "Plugin Parameter select item entry contains HTML metacharacters.", callback);
					}
					
					if (!('value' in param) || (typeof(param.value) != 'string')) return this.doError('plugin', "Plugin Parameter select value is invalid (must be string).", callback);
					if (param.value.match(/[<>]/)) return this.doError('plugin', "Plugin Parameter select value contains HTML metacharacters.", callback);
				break;
			}
		}
		
		return true;
	}
	
} );
