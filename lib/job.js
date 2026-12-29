// Cronicle Server Job Manager
// Copyright (c) 2015 Joseph Huckaby
// Released under the MIT License

var async = require('async');
var cp = require('child_process');
var fs = require('fs');
var os = require('os');
var path = require('path');
var sqparse = require('shell-quote').parse;
var zlib = require('zlib');
var sanitizeHtml = require('sanitize-html');

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var LogToken = require('./log-token');
var JSONStream = require("pixl-json-stream");
var PixlMail = require('pixl-mail');
var IdentityToken = require('./identity-token.js');
var ProcessGroup = require('./process-group.js');
var PluginParamEnv = require('./plugin-param-env.js');
var EVENT_KEYS = require('./event-keys.js');

// Event properties that decide which accounts have access to it.
var eventScopeKeys = ['category', 'target'];

// Job output nested deeper than any job needs would overflow the stack wherever
// the job is serialized (logs, storage, clients), so such an update is ignored.
var MAX_UPDATE_DEPTH = 100;

// Inline styles kept in the custom HTML report of a job (see handleChildResponse).
// Only formatting that stays in the normal flow of the report: no positioning,
// stacking, transforms, negative offsets or url() values, so job output cannot
// lay anything over the rest of the page.
var CSS_LENGTH = '((\\d+(\\.\\d+)?|\\.\\d+)(px|em|rem|ex|ch|pt|%)?)'; // (no sign, so never negative)
var CSS_COLOR = '(#[0-9a-f]{3,8}|[a-z]+|(rgb|rgba|hsl|hsla)\\([\\d\\s.,%/]*\\))';
var CSS_KEYWORD = '[a-z]+(-[a-z]+)*';
var cssValues = function(token, max) {
	// one to max tokens separated by whitespace
	return [ new RegExp('^' + token + '(\\s+' + token + '){0,' + (max - 1) + '}$', 'i') ];
};
var HTML_REPORT_STYLE = (function() {
	var keyword = cssValues( CSS_KEYWORD, 1 );
	var color = cssValues( CSS_COLOR, 1 );
	var length = cssValues( '(' + CSS_LENGTH + '|' + CSS_KEYWORD + ')', 1 );
	var box = cssValues( '(' + CSS_LENGTH + '|auto)', 4 );
	var border = cssValues( '(' + CSS_LENGTH + '|' + CSS_COLOR + ')', 4 );
	var styles = {
		"color": color, "background": color, "background-color": color, "border-color": cssValues( CSS_COLOR, 4 ),
		"font-family": [ /^[\w\s,'"-]+$/ ], "font-size": length, "font-style": keyword, "font-weight": cssValues( '([a-z]+|\\d{3})', 1 ),
		"line-height": length, "letter-spacing": length, "word-spacing": length,
		"text-align": keyword, "text-decoration": cssValues( '(' + CSS_KEYWORD + '|' + CSS_COLOR + ')', 3 ), "text-transform": keyword,
		"text-indent": length, "vertical-align": keyword, "white-space": keyword, "word-break": keyword, "overflow-wrap": keyword,
		"display": keyword, "width": length, "min-width": length, "max-width": length, "height": length, "min-height": length, "max-height": length,
		"margin": box, "padding": box, "border": border, "border-style": cssValues( CSS_KEYWORD, 4 ), "border-width": cssValues( '(' + CSS_LENGTH + '|' + CSS_KEYWORD + ')', 4 ),
		"border-radius": cssValues( CSS_LENGTH, 4 ), "border-collapse": keyword, "border-spacing": cssValues( CSS_LENGTH, 2 )
	};
	['top', 'right', 'bottom', 'left'].forEach( function(side) {
		styles['margin-' + side] = cssValues( '(' + CSS_LENGTH + '|auto)', 1 );
		styles['padding-' + side] = cssValues( CSS_LENGTH, 1 );
		styles['border-' + side] = border;
	} );
	return { "*": styles };
})();

module.exports = Class.create({
	
	launchOrQueueJob: function(event, callback) {
		// launch job, or queue upon failure (if event desires)
		var self = this;
		
		// Queued Events may come from storage written by an older release.
		event = this.stripLegacyAPIKey(event);
		
		// must be master to do this
		if (!this.multi.master) return callback( new Error("Only a master server can launch jobs.") );
		
		this.launchJob(event, function(err, jobs) {
			// an invalid job cannot start later either (see invalidJobError)
			if (err && event.queue && !err.invalid_job) {
				// event supports queuing
				var queue_max = event.queue_max || 0;
				if (!self.eventQueue[event.id]) self.eventQueue[event.id] = 0;
				
				if (!queue_max || (self.eventQueue[event.id] < queue_max)) {
					// queue has room for one more
					self.eventQueue[event.id]++;
					self.authSocketEmit( 'update', { eventQueue: self.eventQueue } );
					
					// special 0-job response denotes an enqueue occurred
					err = null;
					jobs = [];
					
					// add now time if not already set
					if (!event.now) event.now = Tools.timeNow(true);
					
					// add job to actual queue in storage, async
					self.storage.listPush( 'global/event_queue/' + event.id, event, function(err) {
						if (err) {
							self.logError('queue', "Failed to push job onto event queue: " + err);
						}
					} );
				}
				else {
					// queue is full, change error message
					err = new Error( "Job could not be queued: Event queue reached max of " + queue_max + " items" );
				}
			}
			callback(err, jobs);
		});
	},
	
	// A new job copies only these properties from its Event: the settings an Event may hold, and what
	// the caller that starts the job adds (run_event, a chain reaction, a rerun).  The state and results
	// of a job come from running it, so a value saved in the Event under such a name (such as
	// abort_reason, cpu, mem or when) never reaches the job, where it may not even convert to text.
	// Launch-context fields (cwd, uid, gid, env) come from the admin-controlled Plugin only, and the
	// job gets its own ID, title and start time.
	eventJobKeys: [
		'algo', 'api_key_id', 'api_title', 'catch_up', 'category', 'chain', 'chain_disabled',
		'chain_error', 'chain_params', 'cpu_limit', 'cpu_sustain', 'detached', 'identity', 'isolated',
		'keep_state', 'log_max_size', 'memory_limit', 'memory_sustain', 'multiplex', 'notes', 'notify_fail',
		'notify_success', 'params', 'plugin', 'queue', 'queue_max', 'release', 'retries',
		'retry_delay', 'stagger', 'target', 'timeout', 'timezone', 'web_hook',
		'post_data', 'source', 'source_event', 'source_job', 'chain_data', 'chain_code', 'chain_description'
	],

	// The keys above that describe how a job was started.  Only the code that starts the job sets
	// them (run_event, a chain reaction, a rerun), so copies of a saved Event drop them first: a
	// user who may edit an Event could otherwise save any value there, which the web UI shows.
	jobStartKeys: ['post_data', 'source', 'source_event', 'source_job', 'chain_data', 'chain_code', 'chain_description'],

	deleteJobStartKeys: function(event) {
		// remove the start keys from Event data (see jobStartKeys)
		this.jobStartKeys.forEach( function(key) { delete event[key]; } );
		return event;
	},

	copyEventForJob: function(event) {
		// deep copy of a saved Event to start a job from
		return this.deleteJobStartKeys( Tools.copyHash(event, true) );
	},

	invalidJobError: function(message) {
		// An error in the values of the job itself rather than in the state of the servers, the
		// Event or its limits.  No later attempt can start the job, so it is not queued, and a
		// queued one is removed (see launchOrQueueJob and checkEventQueues).
		var err = new Error(message);
		err.invalid_job = true;
		return err;
	},
	
	getMalformedPluginParam: function(plugin, params) {
		// Plugin params become environment variables of the job, as text.  Whoever runs or edits
		// the Event may supply them (saved, run_event, chain_params, update_event), and an object
		// or array has no text form there, while one whose own toString is not a function throws
		// when it is converted.  Jobs always get the Plugin's own value of a hidden param.
		// Returns the ID of the first such param, or null.
		params = Tools.isaHash(params) ? params : {};
		var malformed = (plugin.params || []).find( function(param) {
			var value = Object.prototype.hasOwnProperty.call(params, param.id) ? params[param.id] : null;
			return (param.type != 'hidden') && value && (typeof(value) == 'object');
		} );
		return malformed ? malformed.id : null;
	},
	
	launchJob: function(event, callback) {
		// locate suitable server and launch job
		var self = this;
		var orig_event = null;
		var launch_identity = null;
		var server_group = null;
		var plugin = null;
		var category = null;
		var servers = [];
		
		// must be master to do this
		if (!this.multi.master) return callback( new Error("Only a master server can launch jobs.") );
		
		async.series([
			function(callback) {
				// Older versions saved job-driven Event updates unchecked, and listFind treats
				// any criteria value with a test property as a matcher (and throws on null),
				// so each Event value used as criteria below must be a string.
				if (typeof(event.id) != 'string') return callback( self.invalidJobError("Malformed event parameter: id") );
				
				self.storage.listFind( 'global/schedule', { id: event.id }, function(err, item) {
					// stop here, so the values of a deleted Event never reach listFind below
					if (err || !item) return callback( err || new Error("Event not found: " + event.id) );
					orig_event = item;
					
					// The saved Event is a live object that an administrator may change during
					// the reads below, so keep the identity that its code is checked against.
					var norm = IdentityToken.normalizeIdentity( orig_event.identity );
					if (norm.error) return callback( new Error("Invalid workload identity for event: " + event.id + ": " + norm.error) );
					launch_identity = norm.identity || null;
					
					if (launch_identity && !IdentityToken.isSameIdentity(event.identity, launch_identity)) {
						// A queued snapshot or rerun from before the current identity may carry
						// code that nobody reviewed with it, so the saved Event decides what runs.
						// Snapshots taken under the same identity passed the same checks.
						self.logDebug(5, "Using the saved plugin, params, target and release source for a launch under a new workload identity: " + event.id);
						event.plugin = orig_event.plugin;
						event.params = Tools.copyHash( orig_event.params || {}, true );
						event.target = orig_event.target;
						if (orig_event.release) event.release = Tools.copyHash( orig_event.release, true );
						else delete event.release;
					}
					
					// checked after the reset above, which may take them from the saved Event
					var malformed = ['target', 'plugin', 'category'].filter( function(key) {
						return typeof(event[key]) != 'string';
					} );
					if (malformed.length) return callback( self.invalidJobError("Malformed event parameter: " + malformed.join(', ') + ": " + event.id) );
					callback();
				} );
			},
			function(callback) {
				// event target may refer to server group OR hostname
				var slave = self.slaves[ event.target ] || null;
				if (slave && !slave.disabled) {
					servers.push( slave );
					return callback();
				}
				
				self.storage.listFind( 'global/server_groups', { id: event.target }, function(err, item) {
					server_group = item;
					callback(err);
				} );
			},
			function(callback) {
				self.storage.listFind( 'global/plugins', { id: event.plugin }, function(err, item) {
					plugin = item;
					callback(err);
				} );
			},
			function(callback) {
				// A user that runs jobs with an identity runs no other jobs, whatever was
				// saved before or is running now (see getIdentityUserConflict).  Isolated
				// jobs run as a temporary user of their own instead.
				if (!plugin || orig_event.isolated) return callback();
				self.getIdentityUsers( function(err, users) {
					if (err) return callback(err);
					var error = self.getIdentityUserConflict( users, plugin, { id: event.id, identity: launch_identity } );
					callback( error ? new Error(error) : null );
				} );
			},
			function(callback) {
				self.storage.listFind( 'global/categories', { id: event.category }, function(err, item) {
					category = item;
					callback(err);
				} );
			},
			function(callback) {
				// The scheduler may run before the signing keys finish loading, and a
				// storage error may have left them unloaded, so try to load them now.
				if (!launch_identity || self.canIssueIdentity()) return callback();
				self.loadIdentityKeys( function() { callback(); } );
			}
		],
		function(err) {
			// all resources loaded
			if (err) return callback(err);
			if (!server_group && !servers.length) return callback( new Error("Server or Server Group not found: " + event.target) );
			if (!plugin) return callback( new Error("Plugin not found: " + event.plugin) );
			if (!category) return callback( new Error("Category not found: " + event.category) );
			
			var malformed_param = self.getMalformedPluginParam( plugin, event.params );
			if (malformed_param) return callback( self.invalidJobError("Malformed Plugin parameter: " + malformed_param) );
			
			// Recheck the current Event, since queued snapshots may predate a
			// restricted edit.  A job-only restriction must survive as well.
			if (orig_event.chain_disabled) event.chain_disabled = true;
			
			// The identity always comes from the saved Event, so queued snapshots
			// and other callers can neither add nor change it (see above for the
			// plugin, params and target of a snapshot taken under another identity).
			// It is the copy taken with the code check, not a later admin change.
			if (launch_identity) event.identity = launch_identity;
			else delete event.identity;
			
			// Isolation also comes from the saved Event, so no caller can turn it off for a run.
			if (orig_event.isolated) event.isolated = 1;
			else delete event.isolated;
			
			// So does the persistent directory, which only one job may use at a time: systemd
			// gives it to the temporary user of the job that started last.
			if (orig_event.keep_state) event.keep_state = 1;
			else delete event.keep_state;
			var max_children = orig_event.keep_state ? 1 : orig_event.max_children;
			
			var all_jobs = self.getAllActiveJobs(true); // include pending jobs
			var job_list = Tools.hashValuesToArray( all_jobs );
			
			// check running jobs vs. max children
			if (max_children) {
				var event_jobs = Tools.findObjectsIdx( job_list, { 'event': event.id } );
				if (event_jobs.length >= max_children) {
					// too many event children running
					return callback( new Error("Maximum of "+max_children+" "+Tools.pluralize("job", max_children)+" already running for event: " + event.title) );
				}
			}
			
			if (category.max_children) {
				var cat_jobs = Tools.findObjectsIdx( job_list, { 'category': event.category } );
				if (cat_jobs.length >= category.max_children) {
					// too many category children running
					return callback( new Error("Maximum of "+category.max_children+" "+Tools.pluralize("job", category.max_children)+" already running for category: " + category.title) );
				}
			}
			
			var max_jobs = self.server.config.get('max_jobs') || 0;
			if (max_jobs && (job_list.length >= max_jobs)) {
				return callback( new Error("Global maximum of " + max_jobs + " " + Tools.pluralize("job", max_jobs) + " already running.") );
			}
			
			if (!category.enabled) {
				return callback( new Error("Category '" + category.title + "' is disabled.") );
			}
			if (!plugin.enabled) {
				return callback( new Error("Plugin '" + plugin.title + "' is disabled.") );
			}
			if (event.identity && !self.canIssueIdentity()) {
				return callback( new Error("Workload identity signing keys are not available.") );
			}
			
			// automatically pick server if needed
			if (!servers.length && server_group) {
				var candidates = [];
				var regex = new RegExp( server_group.regexp );
				
				for (var hostname in self.slaves) {
					var slave = self.slaves[hostname];
					
					// only consider slaves that match the group hostname pattern, and are not disabled
					if (hostname.match(regex) && !slave.disabled) {
						candidates.push( self.slaves[hostname] );
					}
				}
				
				if (!candidates.length) {
					return callback( new Error("Could not find any servers for group: " + server_group.title) );
				}
				
				// respect the group's per-server job limit
				// (the API stores a whole number, any other saved value but a string of digits counts as
				// unlimited, as an object may not convert to a number)
				var group_max_jobs = server_group.max_jobs;
				if ((typeof(group_max_jobs) == 'string') && group_max_jobs.match(/^\d+$/)) group_max_jobs = parseInt( group_max_jobs, 10 );
				if (!Number.isInteger(group_max_jobs)) group_max_jobs = 0;
				if (group_max_jobs > 0) {
					var limit_text = "the maximum of " + group_max_jobs + " " + Tools.pluralize("job", group_max_jobs) + " per server";
					var is_full = function(server) {
						return Tools.findObjectsIdx( job_list, { 'hostname': server.hostname } ).length >= group_max_jobs;
					};
					
					if (event.multiplex) {
						// a multiplexed event runs on every server in the group or on none of them
						var full_server = candidates.filter( is_full ).shift();
						if (full_server) {
							return callback( new Error("Server " + full_server.hostname + " in group " + server_group.title + " is already running " + limit_text + ".") );
						}
					}
					else {
						candidates = candidates.filter( function(server) { return !is_full(server); } );
						if (!candidates.length) {
							return callback( new Error("All servers in group " + server_group.title + " are already running " + limit_text + ".") );
						}
					}
				}
				
				// sort the candidates by hostname ascending
				candidates = candidates.sort( function(a, b) {
					return a.hostname.localeCompare( b.hostname );
				} );
				
				if (event.multiplex) {
					// run on ALL servers in group simultaneously (multiplex)
					servers = candidates;
				}
				else {
					// run on one server in group, chosen by custom algo
					servers.push( self.chooseServer(candidates, event) );
				}
			} // find slave
			
			if (!servers.length) {
				// event was targetting server that is no longer with us
				return callback( new Error("Target server is not available: " + event.target) );
			}
			
			var jobs = [];
			
			// loop through each matched server, launching job on each
			for (var idx = 0, len = servers.length; idx < len; idx++) {
				var slave = servers[idx];
				
				// construct job object based on event (see eventJobKeys)
				var job = {};
				self.eventJobKeys.forEach( function(key) {
					if (Object.prototype.hasOwnProperty.call(event, key)) job[key] = event[key];
				} );
				job = Tools.copyHash( job, true );
				self.protectJobChains(job);
				
				job.id = self.getUniqueID('j');
				job.time_start = Tools.timeNow();
				job.hostname = slave.hostname;
				job.event = event.id;
				// (a saved or queued Event may hold a now from before requireValidEventData checked it)
				job.now = (Number.isInteger(event.now) && (event.now > 0)) ? event.now : Tools.timeNow(true);
				job.event_title = event.title;
				job.plugin_title = plugin.title;
				job.category_title = category.title;
				job.nice_target = server_group ? server_group.title : event.target;
				self.getReleaseJobInfo(job);
				
				// pull in properties from plugin
				self.trackPluginParams(plugin);
				job.command = plugin.command;
				if (plugin.cwd) job.cwd = plugin.cwd;
				// an isolated job runs as a temporary user instead (see prepareIsolatedJob)
				if (plugin.uid && !job.isolated) job.uid = plugin.uid;
				if (plugin.gid && !job.isolated) job.gid = plugin.gid;
				if (plugin.env) job.env = plugin.env;
				
				// Only allow params defined by the admin-controlled Plugin schema,
				// so arbitrary Event / API keys cannot become child environment variables.
				var supplied_params = Tools.isaHash(event.params) ? event.params : {};
				job.params = {};
				
				// Plugin params may have changed outside of the Event, so recopy
				// missing values, and always use the trusted value for hidden params.
				if (plugin.params) plugin.params.forEach( function(param) {
					if (
						(param.type != 'hidden') &&
						Object.prototype.hasOwnProperty.call(supplied_params, param.id)
					) {
						job.params[ param.id ] = supplied_params[ param.id ];
					}
					else {
						job.params[ param.id ] = param.value;
					}
				} );
				
				// pull in defaults from category
				if (!job.notify_success && category.notify_success) job.notify_success = category.notify_success;
				if (!job.notify_fail && category.notify_fail) job.notify_fail = category.notify_fail;
				if (!job.web_hook && category.web_hook) job.web_hook = category.web_hook;
				if (!job.memory_limit && category.memory_limit) {
					job.memory_limit = category.memory_limit;
					job.memory_sustain = category.memory_sustain || 0;
				}
				if (!job.cpu_limit && category.cpu_limit) {
					job.cpu_limit = category.cpu_limit;
					job.cpu_sustain = category.cpu_sustain || 0;
				}
				
				// multiplex stagger if desired
				if (event.multiplex && event.stagger && (idx > 0)) {
					// delay job by N seconds, based on stagger and host position in group
					job.when = Tools.timeNow() + (event.stagger * idx);
					job.time_start = job.when;
				}
				
				// the token reaches the server before the job, over the same socket
				if (job.identity) {
					self.identityLaunches[ job.id ] = job;
					self.issueJobIdentity( job.id );
					delete self.identityLaunches[ job.id ];
				}
				
				// send remote or run local
				if (slave.master) {
					// run the event here
					self.launchLocalJob( job );
				}
				else if (slave.socket) {
					// send the job to remote slave server
					self.logDebug(6, "Sending remote job to: " + slave.hostname, job);
					slave.socket.emit( 'launch_job', job );
					
					// Pre-insert job into slave's active_jobs, so something will show in getAllActiveJobs() right away.
					// Important for when the scheduler is catching up, and may try to launch a bunch of jobs in a row.
					if (!slave.active_jobs) slave.active_jobs = {};
					slave.active_jobs[ job.id ] = job;
				}
				
				// fire web hook
				// (whoever edits the Event picks its URL, so it gets no secrets of the Plugin)
				var hook_data = Tools.mergeHashes( self.hideJobSecrets(job), { action: 'job_start' } );
				
				// prepare nice text summary (compatible with Slack Incoming WebHooks)
				hook_data.base_app_url = self.server.config.get('base_app_url');
				hook_data.job_details_url = self.server.config.get('base_app_url') + '/#JobDetails?id=' + job.id;
				hook_data.edit_event_url = self.server.config.get('base_app_url') + '/#Schedule?sub=edit_event&id=' + job.event;
				
				var hook_text_templates = self.server.config.get('web_hook_text_templates') || self.defaultWebHookTextTemplates;
				
				if (hook_text_templates[hook_data.action]) {
					hook_data.text = hook_data.content = hook_data.message = Tools.sub( hook_text_templates[hook_data.action], hook_data );
					
					// include web_hook_config_keys if configured
					if (self.server.config.get('web_hook_config_keys')) {
						var web_hook_config_keys = self.server.config.get('web_hook_config_keys');
						for (var idy = 0, ley = web_hook_config_keys.length; idy < ley; idy++) {
							var key = web_hook_config_keys[idy];
							hook_data[key] = self.server.config.get(key);
						}
					}
					
					// include web_hook_custom_data if configured
					if (self.server.config.get('web_hook_custom_data')) {
						var web_hook_custom_data = self.server.config.get('web_hook_custom_data');
						for (var key in web_hook_custom_data) hook_data[key] = web_hook_custom_data[key];
					}
					
					// custom http options for web hook
					var hook_opts = self.server.config.get('web_hook_custom_opts') || {};
					
					if (job.web_hook) {
						self.logDebug(9, "Firing web hook for job start: " + job.id + ": " + job.web_hook);
						self.request.json( job.web_hook, hook_data, hook_opts, function(err, resp, data) {
							// log response
							if (err) self.logDebug(9, "Web Hook Error: " + job.web_hook + ": " + err);
							else self.logDebug(9, "Web Hook Response: " + job.web_hook + ": HTTP " + resp.statusCode + " " + resp.statusMessage);
						} );
					}
					if (self.server.config.get('universal_web_hook')) {
						self.logDebug(9, "Firing universal web hook for job start: " + self.server.config.get('universal_web_hook'));
						self.request.json( self.server.config.get('universal_web_hook'), hook_data, hook_opts, function(err, resp, data) {
							// log response
							if (err) self.logDebug(9, "Universal Web Hook Error: " + err);
							else self.logDebug(9, "Universal Web Hook Response: HTTP " + resp.statusCode + " " + resp.statusMessage);
						} );
					}
				} // yes fire hook
				
				jobs.push( job );
			} // foreach slave
			
			// no error
			callback( null, jobs );
		});
	},
	
	chooseServer: function(candidates, event) {
		// choose server for event, based on algo
		var server = null;
		
		var hostnames = [];
		for (var idx = 0, len = candidates.length; idx < len; idx++) {
			hostnames.push( candidates[idx].hostname );
		}
		this.logDebug(9, "Choosing server for event using algo: " + (event.algo || 'random'), hostnames);
		
		switch (event.algo || 'random') {
			case "random":
				// random server from group
				server = Tools.randArray( candidates );
			break;
			
			case "round_robin":
				// pick each server in sequence, repeat
				if (!this.state.robins) this.state.robins = {};
				var robin = this.state.robins[ event.id ] || 0;
				if (robin >= candidates.length) robin = 0;
				server = candidates[robin];
				this.state.robins[ event.id ] = robin + 1;
			break;
			
			case "least_cpu":
				// pick server with least CPU in use
				var cpus = {};
				var servers = this.getAllServers();
				for (var hostname in servers) {
					cpus[hostname] = 0;
					if (servers[hostname] && servers[hostname].data && servers[hostname].data.cpu) {
						cpus[hostname] = servers[hostname].data.cpu;
					}
				}
				var jobs = this.getAllActiveJobs();
				for (var job_id in jobs) {
					var job = jobs[job_id];
					if (job.cpu && job.cpu.current) {
						if (!cpus[job.hostname]) cpus[job.hostname] = 0;
						cpus[job.hostname] += job.cpu.current;
					}
				}
				var least_value = -1;
				var least_hostname = '';
				for (var idx = 0, len = candidates.length; idx < len; idx++) {
					var hostname = candidates[idx].hostname;
					if ((least_value == -1) || (cpus[hostname] < least_value)) {
						least_value = cpus[hostname];
						least_hostname = hostname;
					}
				}
				this.logDebug(9, "CPU Snapshot:", cpus);
				server = Tools.findObject( candidates, { hostname: least_hostname } );
			break;
			
			case "least_mem":
				// pick server with least memory in use
				var mems = {};
				var servers = this.getAllServers();
				for (var hostname in servers) {
					mems[hostname] = 0;
					if (servers[hostname] && servers[hostname].data && servers[hostname].data.mem) {
						mems[hostname] = servers[hostname].data.mem;
					}
				}
				var jobs = this.getAllActiveJobs();
				for (var job_id in jobs) {
					var job = jobs[job_id];
					if (job.mem && job.mem.current) {
						if (!mems[job.hostname]) mems[job.hostname] = 0;
						mems[job.hostname] += job.mem.current;
					}
				}
				var least_value = -1;
				var least_hostname = '';
				for (var idx = 0, len = candidates.length; idx < len; idx++) {
					var hostname = candidates[idx].hostname;
					if ((least_value == -1) || (mems[hostname] < least_value)) {
						least_value = mems[hostname];
						least_hostname = hostname;
					}
				}
				this.logDebug(9, "Mem Snapshot:", mems);
				server = Tools.findObject( candidates, { hostname: least_hostname } );
			break;
			
			case "prefer_first":
				// pick server towards top of sorted list
				server = candidates[0];
			break;
			
			case "prefer_last":
				// pick server towards bottom of sorted list
				server = candidates[ candidates.length - 1 ];
			break;
		} // switch event.algo
		
		this.logDebug(9, "Chose server: " + server.hostname + " via algo: " + (event.algo || "random") );
		return server;
	},
	
	launchLocalJob: function(job) {
		// launch job as a local child process
		var self = this;
		var child = null;
		var worker = null;
		
		// check for job delay request (multiplex stagger)
		if (job.when && (job.when > Tools.timeNow())) {
			this.logDebug(6, "Job " + job.id + " will be delayed for " + 
				Tools.getTextFromSeconds( job.when - Tools.timeNow() ));
			
			job.action = 'launchLocalJob';
			this.enqueueInternal(job);
			return;
		}
		
		// construct fully qualified path to job log file
		job.log_file = path.resolve( path.join( 
			this.server.config.get('log_dir'), 'jobs', 
			job.id + (job.detached ? '-detached' : '') + '.log' 
		) );
		
		this.logDebug(6, "Launching local job", job);
		
		// if we are the master server or job is detached, 
		// save copy of job file to disk next to log (for crash recovery)
		if (this.multi.master || job.detached) {
			fs.writeFile( job.log_file.replace(/\.log$/, '.json'), JSON.stringify(job), { mode: 0o600 }, function(err) {
				if (err) self.logError('job', "Failed to write JSON job file: " + job.log_file.replace(/\.log$/, '.json') + ": " + err);
			} );
		}
		
		// setup environment for child
		// The daemon's own CRONICLE_* variables are configuration overrides (see pixl-server),
		// which can carry secrets such as CRONICLE_secret_key or CRONICLE_oidc__client_secret,
		// so jobs do not inherit them.  An isolated job gets only what it needs to run
		// (see isIsolatedJobDaemonEnv).
		var daemon_env = {};
		for (var key in process.env) {
			if (key.match(/^CRONICLE_./)) continue;
			if (job.isolated && !this.isIsolatedJobDaemonEnv(key)) continue;
			daemon_env[key] = process.env[key];
		}
		// An isolated job gets its user from systemd (see prepareIsolatedJob).
		if (job.isolated) { delete job.uid; delete job.gid; }
		var child_opts = {
			cwd: job.cwd || process.cwd(),
			uid: job.uid || process.getuid(),
			gid: process.getgid(),
			env: Tools.mergeHashes(
				this.server.config.get('job_env') || {},
				Tools.mergeHashes( daemon_env, job.env || {} )
			)
		};
		
		child_opts.env['CRONICLE'] = this.server.__version;
		child_opts.env['JOB_ID'] = job.id;
		child_opts.env['JOB_LOG'] = job.log_file;
		child_opts.env['JOB_NOW'] = job.now;
		child_opts.env['PWD'] = child_opts.cwd;
		
		// directory of the release version this job was started with
		var release_dir = this.getReleaseJobDir(job);
		if (release_dir) {
			child_opts.env['CRONICLE_RELEASE_DIR'] = release_dir;
			child_opts.env['CRONICLE_RELEASE_VERSION'] = job.release_version;
		}
		
		// persistent directory of the Event, which systemd creates (see prepareIsolatedJob)
		if (job.isolated && job.keep_state) child_opts.env['CRONICLE_STATE_DIR'] = this.getStateDir(job.event);
		
		// copy all top-level job keys into child env, if number/string/boolean
		for (var key in job) {
			switch (typeof(job[key])) {
				case 'string': 
				case 'number':
					child_opts.env['JOB_' + key.toUpperCase()] = '' + job[key]; 
				break;
				
				case 'boolean':
					child_opts.env['JOB_' + key.toUpperCase()] = job[key] ? 1 : 0;
				break;
			}
		}
		
		// get uid / gid info for child env vars
		var user_info = Tools.getpwnam( child_opts.uid, true );
		if (user_info) {
			child_opts.uid = user_info.uid;
			child_opts.gid = user_info.gid;
			child_opts.env.USER = child_opts.env.USERNAME = user_info.username;
			child_opts.env.HOME = user_info.dir;
			child_opts.env.SHELL = user_info.shell;
		}
		else if (child_opts.uid != process.getuid()) {
			// user not found
			job.pid = 0;
			job.code = 1;
			job.description = "Plugin Error: User does not exist: " + child_opts.uid;
			this.logError("child", job.description);
			this.activeJobs[ job.id ] = job;
			this.finishLocalJob( job );
			return;
		}
		
		if (job.gid) {
			var grp_info = Tools.getgrnam( job.gid, true );
			if (grp_info) {
				child_opts.gid = grp_info.gid;
			}
			else {
				// group not found
				job.pid = 0;
				job.code = 1;
				job.description = "Plugin Error: Group does not exist: " + job.gid;
				this.logError("child", job.description);
				this.activeJobs[ job.id ] = job;
				this.finishLocalJob( job );
				return;
			}
		}
		
		child_opts.uid = parseInt( child_opts.uid );
		child_opts.gid = parseInt( child_opts.gid );
		
		// Plugins saved before parameter IDs were checked may still define one that names
		// a variable of Cronicle, or one that changes what the job loads or runs.
		var param_env_error = '';
		for (var key in (job.params || {})) {
			param_env_error = param_env_error || PluginParamEnv.getParamEnvError(key);
		}
		if (param_env_error) {
			job.pid = 0;
			job.code = 1;
			job.description = "Plugin Error: " + param_env_error;
			this.logError("child", job.description);
			this.activeJobs[ job.id ] = job;
			this.finishLocalJob( job );
			return;
		}
		
		// add plugin params as env vars, expand $INLINE vars (unless escaped)
		if (job.params) {
			for (var key in job.params) {
				child_opts.env[key.toUpperCase()] = 
					(''+job.params[key]).replace(/(\\?)\$(\w+)/g, function(m_all, m_g1, m_g2) {
					return m_g1 ? ('$' + m_g2) : ((m_g2 in child_opts.env) ? child_opts.env[m_g2] : ''); 
				});
			}
		}
		
		// Plugin params may refer to the release variables above, but not replace them,
		// just like the workload identity variables below.
		if (release_dir) {
			child_opts.env['CRONICLE_RELEASE_DIR'] = release_dir;
			child_opts.env['CRONICLE_RELEASE_VERSION'] = job.release_version;
		}
		
		// An isolated job needs a server that can start it, before its token files are written.
		var isolation_error = !job.isolated ? '' : (job.detached ? "Isolated jobs cannot be detached." : this.getIsolationError());
		if (isolation_error) {
			job.pid = 0;
			job.code = 1;
			job.description = "Isolation Error: " + isolation_error;
			this.logError("child", job.description);
			this.activeJobs[ job.id ] = job;
			this.finishLocalJob( job );
			return;
		}
		
		// workload identity files, written for the job's user; inherited credentials that would win are removed
		if (job.identity) {
			// The Plugin may have changed since the Event was saved, and every server
			// has its own users, so the job's user is checked where the job runs.
			var identity_error = ((child_opts.uid === this.getDaemonUid()) && !job.isolated) ?
				"Jobs with a workload identity cannot run as the user that Cronice runs as. Set 'Run as User (UID)' of Plugin '" + (job.plugin_title || job.plugin) + "' to a dedicated system account." :
				this.prepareJobIdentity( job, child_opts );
			if (identity_error) {
				job.pid = 0;
				job.code = 1;
				job.description = "Workload Identity Error: " + identity_error;
				this.logError("child", job.description);
				this.activeJobs[ job.id ] = job;
				this.finishLocalJob( job );
				return;
			}
		}
		
		this.logDebug(9, "Child spawn options:", child_opts);
		
		// create log file, write header to it
		var dargs = Tools.getDateArgs( new Date() );
		
		fs.appendFileSync( job.log_file, [
			"# Job ID: " + job.id,
			"# Event Title: " + job.event_title,
			"# Hostname: " + this.server.hostname,
			"# Date/Time: " + dargs.yyyy_mm_dd + ' ' + dargs.hh_mi_ss + ' (' + dargs.tz + ')'
		].join("\n") + "\n\n", { mode: 0o600 });
		
		// The job's user may write to its log (see JOB_LOG), and no other account may read it.
		// The detached job runner writes to it as the daemon's user.
		fs.chmodSync( job.log_file, 0o600 );
		if ((child_opts.uid !== process.getuid()) && (process.getuid() === 0)) {
			fs.chownSync( job.log_file, child_opts.uid, child_opts.gid );
		}
		
		if (job.detached) {
			// The detached helper retains the daemon identity to write to its private
			// queue.  Only the plugin receives the requested UID, GID and environment.
			var temp_file = path.join( os.tmpdir(), 'cronicle-job-temp-' + Tools.generateUniqueID(32) + '.json' );
			
			// tell child where the queue dir is
			job.queue_dir = path.resolve( this.server.config.get('queue_dir') );
			
			// Do not let another account replace the helper's job or spawn options.
			// Exclusive creation also refuses a preexisting file or symlink.
			fs.writeFileSync( temp_file, JSON.stringify({ job: job, child_opts: child_opts }), { mode: 0o600, flag: 'wx' } );
			this.logDebug(9, "Job temp file: " + temp_file );
			
			// Start the helper with the daemon's own Node executable, working directory
			// and environment.  Plugin PATH or NODE_OPTIONS must not affect the helper.
			var detached_opts = { detached: true, stdio: ['ignore', 'ignore', 'ignore'] };
			
			try {
				child = cp.spawn( process.execPath, [path.resolve("bin/run-detached.js"), "detached", temp_file], detached_opts );
			}
			catch (err) {
				job.pid = 0;
				job.code = 1;
				job.description = "Child process error: " + Tools.getErrorDescription(err);
				this.logError("child", job.description);
				this.activeJobs[ job.id ] = job;
				this.finishLocalJob( job );
				return;
			}
			
			job.pid = child.pid || 0;
			
			// tells the runner from a process that gets its PID later (see isDetachedRunner)
			var pid_start = ProcessGroup.startTimeOf( job.pid );
			if (pid_start) job.pid_start = pid_start;
			
			this.logDebug(3, "Spawned detached process: " + job.pid + " for job: " + job.id, job.command);
			
			worker = {
				pid: job.pid
			};
			
			child.unref();
		}
		else {
			// spawn child normally
			var child_cmd = job.command;
			var child_args = [];
			
			// if command has cli args, parse using shell-quote
			if (child_cmd.match(/\s+(.+)$/)) {
				var cargs_raw = RegExp.$1;
				child_cmd = child_cmd.replace(/\s+(.+)$/, '');
				child_args = sqparse( cargs_raw, child_opts.env );
			}
			
			if (job.isolated) {
				var isolated = this.prepareIsolatedJob( job, child_opts, child_cmd, child_args );
				if (isolated.error) {
					job.pid = 0;
					job.code = 1;
					job.description = "Isolation Error: " + isolated.error;
					this.logError("child", job.description);
					this.activeJobs[ job.id ] = job;
					this.finishLocalJob( job );
					return;
				}
				child_cmd = isolated.cmd;
				child_args = isolated.args;
			}
			
			worker = {};
			
			// attach streams
			worker.log_fd = fs.openSync(job.log_file, 'a');
			child_opts.stdio = ['pipe', 'pipe', worker.log_fd];
			
			// The plugin leads a process group of its own, which everything it starts
			// joins, so an abort can signal all of them (see abortLocalJob)
			child_opts.detached = true;
			
			// spawn child
			try {
				child = cp.spawn( child_cmd, child_args, child_opts );
				if (!child || !child.pid || !child.stdin || !child.stdout) {
					throw new Error("Child process failed to spawn (Check executable location, permissions, or EOL format?)");
				}
			}
			catch (err) {
				if (child) child.on('error', function() {}); // prevent crash
				if (worker.log_fd) { fs.close(worker.log_fd, function() {}); worker.log_fd = null; }
				job.pid = 0;
				job.code = 1;
				job.description = "Child spawn error: " + Tools.getErrorDescription(err);
				this.logError("child", job.description + ": " + child_cmd); // only administrators see the command
				this.activeJobs[ job.id ] = job;
				this.finishLocalJob( job );
				return;
			}
			job.pid = child.pid || 0;
			
			this.logDebug(3, "Spawned child process: " + job.pid + " for job: " + job.id, child_cmd);
			
			// connect json stream to child's stdio
			// order reversed deliberately (out, in)
			var stream = new JSONStream( child.stdout, child.stdin );
			stream.recordRegExp = /^\s*\{.+\}\s*$/;
			
			worker.pid = job.pid;
			worker.child = child;
			worker.stream = stream;
			
			stream.on('json', function(data) {
				// received data from child
				self.handleChildResponse(job, worker, data);
			} );
			
			stream.on('text', function(line) {
				// received non-json text from child, log it
				fs.appendFileSync(job.log_file, line);
			} );
			
			stream.on('error', function(err, text) {
				// Probably a JSON parse error (child emitting garbage)
				self.logError('job', "Child stream error: Job ID " + job.id + ": PID " + job.pid + ": " + err);
				if (text) fs.appendFileSync(job.log_file, text + "\n");
			} );
			
			child.on('error', function (err) {
				// child error
				if (worker.log_fd) { fs.close(worker.log_fd, function() {}); worker.log_fd = null; }
				job.code = 1;
				job.description = "Child process error: " + Tools.getErrorDescription(err);
				worker.child_exited = true;
				self.logError("child", job.description);
				self.finishLocalJob( job );
			} );
			
			child.on('exit', function (code, signal) {
				// child exited
				self.logDebug(3, "Child " + job.pid + " exited with code: " + (code || signal || 0));
				worker.child_exited = true;
				
				if (job.complete) {
					// child already reported completion, so finish job now
					if (worker.log_fd) { fs.close(worker.log_fd, function() {}); worker.log_fd = null; }
					self.finishLocalJob( job );
				}
				else {
					// job is not complete but process exited (could be coming in next tick)
					// set timeout just in case something went wrong
					worker.complete_timer = setTimeout( function() {
						if (worker.log_fd) { fs.close(worker.log_fd, function() {}); worker.log_fd = null; }
						job.code = code || 1;
						job.description = code ? 
							("Child " + job.pid + " crashed with code: " + (code || signal)) : 
							("Process exited without reporting job completion.");
						if (!code) job.unknown = 1;
						self.finishLocalJob( job );
					}, 1000 );
				}
			} ); // on exit
			
			// send initial job + params
			stream.write( job );
			
			// we're done writing to the child -- don't hold open its stdin
			worker.child.stdin.end();
		} // spawn normally
		
		// track job in our own hash
		this.activeJobs[ job.id ] = job;
		this.kids[ job.pid ] = worker;
	},
	
	protectJobChains: function(job) {
		// All plugin responses, job updates and completion paths share this guard.
		// Job-driven Event updates may never clear a saved restriction, even when
		// the job began before the Event was flagged by a later restricted edit.
		if (Tools.isaHash(job.update_event)) {
			// An update must not rename its source to shadow another Event's ID.
			delete job.update_event.id;
			// Only administrators may change an Event's workload identity, and no job
			// may change whether the jobs of its Event are isolated or keep a persistent directory.
			delete job.update_event.identity;
			delete job.update_event.isolated;
			delete job.update_event.keep_state;
			// The release source picks the code that runs, and only the API checks that
			// its directory is not used by another Event's source.
			if ('release' in job.update_event) {
				this.logError('event', "Ignored a release source change from job or event: " + (job.id || job.title));
				delete job.update_event.release;
			}
			delete job.update_event.chain_disabled;
			if (job.chain_disabled) job.update_event.chain_disabled = true;
			// A chain that a job sets on its Event was not set by an administrator, so it keeps
			// the targets they approved (see requireChainTargetPrivilege and chainReaction).
			delete job.update_event.chain_admin;
		}
		
		if (!job.chain_disabled) return;
		job.chain_disabled = true;
		var attempted = job.chain || job.chain_error || Tools.numKeys(job.chain_params || {});
		var nested = Tools.isaHash(job.update_event) ? job.update_event : {};
		attempted = attempted || nested.chain || nested.chain_error || Tools.numKeys(nested.chain_params || {});
		if (attempted) {
			this.logError('chain', "Blocked chain reaction settings on permanently restricted job: " + (job.id || job.title));
		}
		
		// Clear any settings already present when a running job becomes restricted.
		// Empty nested values also remove older saved chains at job completion.
		delete job.chain;
		delete job.chain_error;
		delete job.chain_params;
		if (Tools.isaHash(job.update_event)) {
			nested.chain = '';
			nested.chain_error = '';
			nested.chain_params = {};
		}
	},
	
	handleChildResponse: function(job, worker, data) {
		// child sent us some datas (progress or completion)
		
		// checked before anything serializes it (see MAX_UPDATE_DEPTH)
		if (this.isNestedTooDeep(data, MAX_UPDATE_DEPTH)) {
			this.logError('job', "Ignored a job update nested too deeply: " + job.id);
			return;
		}
		
		this.logDebug(10, "Got job update from child: " + job.pid, data);
		
		// These values are shown and sent as text (job details, notification emails, web hooks),
		// where an object or array has no use and one whose own toString is not a function throws,
		// as does sanitizing HTML that is not a string.  The job may print anything, so ignore them
		// (and count a code that cannot be read as a failure).
		var malformed = [ 'progress', 'complete', 'code', 'description', 'label', 'notify_success', 'notify_fail' ].filter( function(key) {
			return data[key] && (typeof(data[key]) == 'object');
		} );
		if (Array.isArray(data.perf)) malformed.push( 'perf' ); // (metrics may be an object, which is sent as JSON)
		if (data.html && data.html.content && (typeof(data.html.content) != 'string')) malformed.push( 'html' );
		if (malformed.length) {
			this.logError('job', "Ignored malformed values in a job update: " + job.id + ": " + malformed.join(', '));
			malformed.forEach( function(key) { delete data[key]; } );
			if (malformed.includes('code')) data.code = 1;
		}
		
		// sanity check -- disallow updates after job completion
		if (job.complete) {
			this.logDebug(10, "Job update received after completion -- ignoring");
			return;
		}
		
		// disallow update_event unless specifically enabled in config
		if (data.update_event && !this.server.config.get('allow_event_updates_from_jobs')) {
			delete data.update_event;
		}
		
		if (job.isolated) this.limitIsolatedJobOutput( job, data );
		
		// prevent xss in custom html report
		if (data.html && data.html.content) {
			data.html.content = sanitizeHtml( data.html.content, this.server.config.get('sanitize_html_config') || {
				"allowedTags": [ 
					"address", "article", "aside", "footer", "header", "h1", "h2", "h3", "h4",
					"h5", "h6", "hgroup", "main", "nav", "section", "blockquote", "dd", "div",
					"dl", "dt", "figcaption", "figure", "hr", "li", "main", "ol", "p", "pre",
					"ul", "a", "abbr", "b", "bdi", "bdo", "br", "cite", "code", "data", "dfn",
					"em", "i", "kbd", "mark", "q", "rb", "rp", "rt", "rtc", "ruby", "s", "samp",
					"small", "span", "strong", "sub", "sup", "time", "u", "var", "wbr", "caption",
					"col", "colgroup", "table", "tbody", "td", "tfoot", "th", "thead", "tr" 
				],
				"allowedAttributes": {
					"*": [ "style" ],
					"a": [ "href", "target" ],
					"div": [ "class" ],
					"pre": [ "class" ],
					"code": [ "class" ]
				},
				"allowedStyles": HTML_REPORT_STYLE
			} );
		}
		
		// only pull in properties we recognize
		['progress', 'complete', 'code', 'description', 'perf', 'update_event', 'table', 'html', 'chain', 'chain_data', 'chain_params', 'chain_error', 'notify_success', 'notify_fail', 'label'].forEach( function(key) {
			if (key in data) job[key] = data[key];
		} );
		this.protectJobChains(job);
		
		// assume success if complete but no code specified
		if (job.complete && !job.code) job.code = 0;
		
		if (job.complete && worker.child_exited) {
			// in case this update came in after child exited
			this.finishLocalJob( job );
		}
	},
	
	isNestedTooDeep: function(value, max_depth) {
		// check without recursion, so the check itself cannot overflow the stack
		var stack = [ [value, 0] ];
		while (stack.length) {
			var item = stack.pop();
			if (!item[0] || (typeof(item[0]) != 'object')) continue;
			if (item[1] >= max_depth) return true;
			for (var key in item[0]) stack.push( [item[0][key], item[1] + 1] );
		}
		return false;
	},
	
	isTrustedJobState: function(stats) {
		// Job state files decide what a restarted daemon resumes or runs again, and for
		// which jobs it signs workload identity tokens, so only the daemon may have written
		// them: owned by its user (or root), and writable by no group or other account.
		return ((stats.uid === process.getuid()) || (stats.uid === 0)) && !(stats.mode & 0o022);
	},
	
	readJobStateFile: function(file, job_id) {
		// Read the state file of a job from the jobs log directory, which an older version
		// left writable by every account.  Returns the job, or throws with the reason the
		// file cannot be trusted.
		var dir_stats = fs.statSync( path.dirname(file) );
		if (!dir_stats.isDirectory() || !this.isTrustedJobState(dir_stats)) {
			throw new Error("Directory may be written by other accounts than the daemon's (owner " + dir_stats.uid + ", mode " + (dir_stats.mode & 0o7777).toString(8) + ")");
		}
		
		// no symlink, and no FIFO that would block the daemon
		var fd = fs.openSync( file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK );
		var job = null;
		try {
			var stats = fs.fstatSync( fd );
			if (!stats.isFile() || (stats.nlink !== 1) || !this.isTrustedJobState(stats)) {
				throw new Error("Not a file that only the daemon may have written (owner " + stats.uid + ", mode " + (stats.mode & 0o7777).toString(8) + ", links " + stats.nlink + ")");
			}
			job = JSON.parse( fs.readFileSync(fd, 'utf8') );
		}
		finally {
			fs.closeSync( fd );
		}
		
		if (!Tools.isaHash(job) || (job.id !== job_id)) throw new Error("File does not hold job " + job_id);
		return job;
	},
	
	secureLogDir: function(owner_uid, owner_gid) {
		// The state files of running jobs are trusted at the next start (see recoverJobLogs),
		// and the identity directory holds the credentials of jobs, so only the daemon account
		// may write to their directories, or replace them through their parent, the log
		// directory.  Plugins only append to their own logs, which they get open or own (see
		// launchLocalJob), and nothing else writes to the log directory but the daemon and the
		// tools of the administrator.  The installer and older versions left the log directory
		// writable by every account, so it is tightened here, and the entries that another
		// account may have planted in it meanwhile are refused.  The owner_gid is the group of
		// the daemon account, which keeps the group of root when the daemon switches to `uid`.
		// Throws when the log directory cannot be made safe, before it changes its owner.
		var log_dir = this.server.config.get('log_dir');
		var as_root = (process.getuid() === 0);
		var isOwner = function(uid) { return (uid === owner_uid) || (uid === 0); };
		var foreignGroup = function(stats) { return (stats.gid !== owner_gid) && (stats.gid !== 0); };
		var otherGroup = function(stats) { return !!(stats.mode & 0o020) && foreignGroup(stats); };
		var describe = function(stats) {
			return "owner " + stats.uid + ", group " + stats.gid + ", mode " + (stats.mode & 0o7777).toString(8);
		};
		
		var stats = fs.statSync( log_dir );
		if (!stats.isDirectory() || !isOwner(stats.uid)) {
			throw new Error("FATAL ERROR: Log directory must be a directory of the daemon account or root (" + describe(stats) + "): " + log_dir);
		}
		
		// A directory that members of another group write to (such as a system log directory)
		// keeps its mode.  So does a shared one with the sticky bit (such as /tmp): other
		// accounts cannot rename entries there, but can still add their own at any time.  And a
		// daemon that does not run as root cannot change a directory of root.
		var sticky = !!(stats.mode & 0o1000);
		if (otherGroup(stats) && !(stats.mode & 0o002)) {
			throw new Error("FATAL ERROR: Log directory may be written by members of group " + stats.gid + " (" + describe(stats) + "), so they could replace the job state files: " + log_dir);
		}
		if ((stats.mode & 0o002) && (sticky || (!as_root && (stats.uid !== owner_uid)))) {
			throw new Error("FATAL ERROR: Log directory may be written by every account (" + describe(stats) + "), so they could replace the job state files; give Cronicle a directory of its own, or run chmod o-w on it: " + log_dir);
		}
		
		// With the setgid bit, the files and directories that the daemon and its logger create
		// here (such as archives) get the group of the log directory, and with a umask such as
		// 002 also its write access, whatever the mode of the log directory itself.  The
		// installer never sets it.
		if ((stats.mode & 0o2000) && foreignGroup(stats)) {
			throw new Error("FATAL ERROR: Log directory has the setgid bit with group " + stats.gid + " (" + describe(stats) + "), so the files and directories created in it would belong to that group; run chmod -R g-s on it, as the directories already created in it (such as archives) carry the bit too: " + log_dir);
		}
		if ((stats.mode & 0o022) && !sticky && (as_root || (stats.uid === owner_uid))) {
			try { fs.chmodSync( log_dir, stats.mode & 0o7755 ); }
			catch (err) {
				throw new Error("FATAL ERROR: Log directory could not be restricted to the daemon account (" + describe(stats) + "): " + log_dir + ": " + err.message);
			}
			this.logDebug(2, "Restricted the log directory to the daemon account: " + log_dir + " (was " + describe(stats) + ")");
		}
		
		// No other account can add entries from here on.  Root writes the PID file and the
		// logs, and archives them as it rotates them, so an entry planted while every account
		// could write here could make it write or read files of its choice, and so could one
		// that other accounts may still write to.  The jobs and identity directories are
		// restricted in place instead (see secureLogSubdir).
		fs.readdirSync( log_dir ).forEach( function(name) {
			var file = path.join( log_dir, name );
			var entry = fs.lstatSync( file );
			if (entry.isSymbolicLink()) {
				throw new Error("FATAL ERROR: Log directory holds a symlink, which another account may have planted; check and remove it: " + file);
			}
			if (!isOwner(entry.uid)) {
				throw new Error("FATAL ERROR: Log directory holds an entry of another account, which it may have planted (" + describe(entry) + "); check and remove it: " + file);
			}
			// chmod go-w would not do: another account may own entries in a directory, or hold
			// a file open, from before
			if (((name != 'jobs') && (name != 'identity')) && ((entry.mode & 0o002) || otherGroup(entry))) {
				if (entry.isDirectory()) {
					throw new Error("FATAL ERROR: Log directory holds a directory that other accounts may write to, which another account may have put there, with entries of its own (" + describe(entry) + "); move it out of the log directory and check what it holds (see Migrating from Cronicle v1 in the README): " + file);
				}
				throw new Error("FATAL ERROR: Log directory holds a file that other accounts may write to, which another account may have put there, and may hold open (" + describe(entry) + "); check it and remove it (the daemon creates its logs and PID file again): " + file);
			}
		} );
		
		// A daemon that switches to `uid` must still write its logs, also in a directory of
		// root that only root may write to, as the installer makes it.  A shared directory is
		// never given to it, nor is one that has failed the checks above.
		if (as_root && !sticky && (stats.uid !== owner_uid)) {
			try { fs.chownSync( log_dir, owner_uid, process.getgid() ); }
			catch (err) {
				throw new Error("FATAL ERROR: Log directory could not be given to the daemon account (" + describe(stats) + "): " + log_dir + ": " + err.message);
			}
			this.logDebug(2, "Gave the log directory to the daemon account: " + log_dir + " (was " + describe(stats) + ")");
		}
		
		this.secureLogSubdir( path.join(log_dir, 'jobs'), owner_uid, 0o755 );
	},
	
	secureLogSubdir: function(dir, owner_uid, mode) {
		// Create, or check and restrict, a directory of the daemon in the log directory.
		// Another account may have replaced it while the log directory was open to all, so this
		// changes the directory that is there, never the target of a symlink.
		try { fs.mkdirSync( dir, { mode: mode } ); }
		catch (err) { if (err.code != 'EEXIST') throw err; }
		
		var fd = null;
		try { fd = fs.openSync( dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW ); }
		catch (err) {
			throw new Error("FATAL ERROR: Not a directory (another account may have replaced it with a symlink); check and remove it: " + dir + ": " + err.message);
		}
		try {
			var stats = fs.fstatSync( fd );
			if ((stats.uid !== owner_uid) && (stats.uid !== 0)) {
				throw new Error("FATAL ERROR: Directory belongs to another account, which may have replaced it (owner " + stats.uid + ", mode " + (stats.mode & 0o7777).toString(8) + "); check and remove it: " + dir);
			}
			if (stats.uid !== owner_uid) fs.fchownSync( fd, owner_uid, process.getgid() );
			fs.fchmodSync( fd, mode );
		}
		finally {
			fs.closeSync( fd );
		}
	},
	
	isDetachedRunner: function(job) {
		// Whether the PID saved for a detached job still belongs to the job runner that this
		// daemon started.  After a reboot, or a long stop, it may belong to any other process,
		// which must get no signal and no token.  Only Linux shows this in /proc, so elsewhere
		// a detached job is not resumed after a restart.
		var pid = job.pid;
		if ((typeof(pid) != 'number') || (pid != Math.floor(pid)) || (pid < 2)) return false;
		
		var stats = null;
		var cmdline = null;
		try {
			stats = fs.statSync( '/proc/' + pid );
			cmdline = fs.readFileSync( '/proc/' + pid + '/cmdline', 'utf8' ).split("\0");
		}
		catch (err) { return false; }
		
		// the runner keeps the daemon's user (see launchLocalJob)
		if (stats.uid !== process.getuid()) return false;
		if ((path.basename(cmdline[1] || '') !== 'run-detached.js') || (cmdline[2] !== 'detached')) return false;
		
		// A process that took over the PID started later.  The start time alone tells the
		// runner apart, also when it runs from the directory of an install that has since
		// been replaced (such as a release switched by a symlink).  Runners started by an
		// older version have no start time saved, so their command line must be that of
		// this install.
		if (job.pid_start) return (ProcessGroup.startTimeOf(pid) === job.pid_start);
		return (cmdline[1] === path.resolve("bin/run-detached.js"));
	},
	
	reconcileRecoveredJob: function(job, callback) {
		// A job read back from disk keeps the identity of its saved Event, never the one in
		// the file, and loses an identity that the Event no longer has, or has changed since:
		// its code was checked against the identity it started with only (see launchJob).
		// A job that started with an identity also gets the plugin, params, target and
		// release source of the Event, as a job under the daemon's user can write a trusted
		// file too.  Other jobs keep those of their run, such as the params of Run Now:
		// they get no tokens, and a job that can write the file runs as the daemon anyway.
		var self = this;
		
		var finish = function(event) {
			var had_identity = !!job.identity;
			var norm = IdentityToken.normalizeIdentity( event ? event.identity : null );
			if (job.identity) {
				if (!norm.error && norm.identity && IdentityToken.isSameIdentity(job.identity, norm.identity)) {
					job.identity = norm.identity;
				}
				else {
					self.logError('job', "Recovered job runs without the workload identity it started with, which its saved Event does not have: " + job.id + ": " + job.event);
					delete job.identity;
				}
			}
			
			if (event && had_identity) {
				job.plugin = event.plugin;
				job.params = Tools.copyHash( event.params || {}, true );
				job.target = event.target;
				if (event.release) job.release = Tools.copyHash( event.release, true );
				else delete job.release;
			}
			callback();
		};
		
		if (!job) return callback();
		if (typeof(job.event) != 'string') return finish( null );
		this.storage.listFind( 'global/schedule', { id: job.event }, function(err, event) {
			if (err || !event) self.logError('job', "Saved Event of recovered job not found: " + job.id + ": " + job.event + (err ? (": " + err) : ''));
			finish( err ? null : event );
		} );
	},
	
	detachedJobUpdate: function(data) {
		// receive update from detached child via queue system
		var self = this;
		var id = data.id;
		delete data.id;
		
		var in_progress = data.in_progress || false;
		delete data.in_progress;
		
		// checked before the debug log below serializes it (see MAX_UPDATE_DEPTH)
		if (this.isNestedTooDeep(data, MAX_UPDATE_DEPTH)) {
			this.logError('job', "Ignored a detached job update nested too deeply: " + id);
			return;
		}
		
		this.logDebug(9, "Received update from detached job: " + id, data);
		
		var job = this.activeJobs[id];
		if (job) {
			// delegate to handleChildResponse, but create a temp fake worker object
			// with child_exited set to true, so detached job can complete normally
			this.handleChildResponse(job, { child_exited: true }, data);
			return;
		}
		
		// if this is an in-progress update, we can just silently skip (queue files arrived out of order)
		if (in_progress) return;
		
		// service may have restarted - try to recover job from temp file
		if ((typeof(id) != 'string') || !id.match(/^\w+$/)) {
			this.logError('job', "Failed to locate active job for update: " + id, data);
			return;
		}
		var job_file = this.server.config.get('log_dir') + '/jobs/' + id + '-detached' + '.json';
		this.logDebug(6, "Detached job is not in memory: " + id + ": Attempting to recover from disk", job_file);
		
		// okay to use sync here, as this should be a very rare event
		try { job = this.readJobStateFile( job_file, id ); }
		catch (err) {
			this.logError('job', "Failed to read detached job file: " + job_file + ": " + err.message);
			this.logError('job', "Failed to locate active job for update: " + id, data);
			return;
		}
		
		this.reconcileRecoveredJob( job, function() {
			// an update for the same job may have recovered it in the meantime
			if (self.activeJobs[id]) return self.handleChildResponse(self.activeJobs[id], { child_exited: true }, data);
			
			self.logDebug(6, "Recovered job data from disk: " + job_file, job);
			
			// the runner has finished, and its PID may belong to another process by now
			if (!self.isDetachedRunner(job)) job.pid = 0;
			self.activeJobs[id] = job;
			if (job.pid) self.kids[ job.pid ] = { pid: job.pid };
			
			self.handleChildResponse(job, { child_exited: true }, data);
		} );
	},
	
	rewindJob: function(job) {
		// reset cursor state to minute before job started (use 'now' property in case start was delayed)
		// only do this if job has catch_up, and is not multiplexed
		if (!this.multi.master) return;
		
		// Note: manually started jobs will now be included in the rewind, as per GH #757
		
		if (job.catch_up && !job.multiplex) {
			var new_start = Tools.normalizeTime( job.now - 60, { sec: 0 } );
			this.state.cursors[ job.event ] = new_start;
			
			var dargs = Tools.getDateArgs( new_start );
			this.logDebug(5, "Reset event " + job.event + " cursor to: " + dargs.yyyy_mm_dd + " " + dargs.hh + ":" + dargs.mi + ":00" );
		}
	},
	
	findJob: function(stub) {
		// find active or pending job
		// stub should have: id
		if (!this.multi.master) return false;
		if (typeof(stub) == 'string') stub = { id: stub };
		
		// check all jobs, local, remote and pending
		var all_jobs = this.getAllActiveJobs( true );
		var job = all_jobs[stub.id];
		if (!job) {
			// check pending jobs (they have separate IDs)
			for (var key in all_jobs) {
				if (all_jobs[key].id == stub.id) {
					job = all_jobs[key];
					break;
				}
			}
		}
		
		return job || false;
	},
	
	// Only these properties may change on an existing job.  Share the list
	// with the API validators so local, pending and remote jobs agree.
	jobUpdateKeys: [
		'title', 'timeout', 'retries', 'retry_delay', 'chain', 'chain_error',
		'notify_success', 'notify_fail', 'web_hook', 'cpu_limit', 'cpu_sustain',
		'memory_limit', 'memory_sustain', 'log_max_size'
	],
	
	updateJob: function(stub) {
		// update active job
		// stub should have: id
		if (!this.multi.master) return false;
		var job = this.findJob(stub);
		
		if (!job) {
			// should never happen
			this.logDebug(1, "Could not locate job: " + stub.id);
			return false;
		}
		
		if (job.hostname == this.server.hostname) {
			// local job
			this.updateLocalJob(stub);
		}
		else {
			// remote job
			var slave = this.slaves[ job.hostname ];
			if (!slave) {
				// should never happen
				this.logDebug(1, "Could not locate slave: " + job.hostname);
				return false;
			}
			
			// Remember the restriction on the master before forwarding it.  A
			// worker may already have sent its completion (or an older status), so
			// that snapshot must not undo a newly accepted job restriction.
			if (stub.chain_disabled === true) {
				if (!this.state.chainDisabledJobs) this.state.chainDisabledJobs = {};
				this.state.chainDisabledJobs[job.id] = true;
				job.chain_disabled = true;
			}
			
			this.logDebug(6, "Sending job update command to: " + slave.hostname, stub);
			slave.socket.emit( 'update_job', stub );
		}
		
		return true;
	},
	
	updateLocalJob: function(stub) {
		// update local job properties
		var job = this.activeJobs[ stub.id ];
		if (!job) {
			// must be a pending job
			if (this.internalQueue) {
				for (var key in this.internalQueue) {
					var task = this.internalQueue[key];
					if ((task.action == 'launchLocalJob') && (task.id == stub.id)) {
						job = task;
						break;
					}
				}
			}
			if (!job) {
				// should never happen
				this.logDebug(1, "Could not locate job: " + stub.id);
				return false;
			}
		}
		
		this.logDebug(4, "Updating local job: " + stub.id, stub);
		
		// Copy only supported properties, including for updates from the master.
		for (var key of this.jobUpdateKeys) {
			if (Object.prototype.hasOwnProperty.call(stub, key)) job[key] = stub[key];
		}
		
		// Only the server may set the flag, and it can never remove it.
		if (stub.chain_disabled === true) job.chain_disabled = true;
		this.protectJobChains(job);
		
		return true;
	},
	
	abortJob: function(stub) {
		// abort active job
		// stub should have: id, reason
		if (!this.multi.master) return false;
		
		// check all jobs, local, remote and pending
		var all_jobs = this.getAllActiveJobs( true );
		var job = all_jobs[stub.id];
		if (!job) {
			// check pending jobs (they have separate IDs)
			for (var key in all_jobs) {
				if (all_jobs[key].id == stub.id) {
					job = all_jobs[key];
					break;
				}
			}
		}
		if (!job) {
			// should never happen
			this.logDebug(1, "Could not locate job: " + stub.id);
			return false;
		}
		
		if (job.hostname == this.server.hostname) {
			// local job
			this.abortLocalJob(stub);
		}
		else {
			// remote job
			var slave = this.slaves[ job.hostname ];
			if (!slave) {
				// should never happen
				this.logDebug(1, "Could not locate slave: " + job.hostname);
				return false;
			}
			
			this.logDebug(6, "Sending job abort command to: " + slave.hostname, stub);
			slave.socket.emit( 'abort_job', stub );
		}
		
		// rewind cursor if needed
		if (!stub.no_rewind) this.rewindJob(job);
		
		if (job.pending && !job.log_file) {
			// job is pre-launch, so log activity
			this.logActivity( 'error', { description: "Pending job #"+stub.id+" ("+(job.event_title || 'Unknown')+") was aborted pre-launch: " + stub.reason } );
		}
		
		return true;
	},
	
	abortLocalPendingJob: function(stub) {
		// abort job currently in pending queue
		var job = null;
		
		if (this.internalQueue) {
			for (var key in this.internalQueue) {
				var task = this.internalQueue[key];
				if ((task.action == 'launchLocalJob') && (task.id == stub.id)) {
					job = task;
					delete this.internalQueue[key];
					break;
				}
			}
		}
		
		if (!job) {
			// should never happen
			this.logDebug(1, "Could not locate pending job to abort: " + stub.id);
			return;
		}
		
		this.logDebug(4, "Aborting local pending job: " + stub.id + ": " + stub.reason, job);
		job.abort_reason = stub.reason;
		
		// determine if job needs to be 'finished' (i.e. aborted in retry delay)
		// or hasn't actually launched yet (i.e. multiplex stagger)
		if (job.log_file) {
			this.activeJobs[ job.id ] = job; // trick it into acceptance
			this.finishLocalJob( job );
		}
	},
	
	abortLocalJob: function(stub) {
		// abort locally running job on this server
		// stub should have: id, reason
		var self = this;
		var job = this.activeJobs[ stub.id ];
		if (!job) {
			// must be a pending job
			this.abortLocalPendingJob(stub);
			return;
		}
		
		var worker = this.kids[ job.pid ] || {};
		
		this.logDebug(4, "Aborting local job: " + stub.id + ": " + stub.reason, job);
		job.abort_reason = stub.reason;
		
		// already aborting, the timers below are running
		if (worker.kill_group) return;
		
		// close our copy of an owned process's log
		if (worker.log_fd) { fs.close(worker.log_fd, function() {}); worker.log_fd = null; }
		
		if (job.pid) {
			// Both the plugin and the detached job runner lead their own process group,
			// which gets SIGKILL as a whole: processes a job started must not outlive it.
			// The job stays active until the group is gone (see finishLocalJob).
			var kill_timeout = this.server.config.get('child_kill_timeout') * 1000;
			worker.kill_group = job.pid;
			
			worker.kill_timer = setTimeout( function() {
				// processes didn't die, kill with prejudice
				self.logDebug(3, "Job processes did not exit, killing harder: " + job.pid);
				if (job.isolated) self.signalIsolatedJob( job, 'SIGKILL' );
				self.signalProcessGroup( job.pid, 'SIGKILL' );
				
				// do not wait forever for processes that even SIGKILL cannot end
				worker.kill_timer = setTimeout( function() {
					// with a short timeout the job may just not have finished yet
					if (self.isProcessGroupAlive(job.pid)) {
						self.logError('job', "Processes of aborted job " + job.id + " are still running in process group: " + job.pid);
					}
					delete worker.kill_group;
					self.finishLocalJob( job );
				}, kill_timeout );
			}, kill_timeout );
			
			// Try killing nicely first.  SIGTERM goes to the leader of the group, as in Cronicle v1.
			// The Shell Script Plugin passes it on to its whole group, so the script and everything
			// it started get it once, also when it is sent to the job's PID by hand.  The detached
			// job runner passes it on to its plugin, and to the rest of its group once the plugin
			// has exited.  Once the leader is gone, the rest of the group gets it from us (see
			// finishLocalJob).
			// An isolated job runs in its systemd unit, and systemd-run exits when the unit stops.
			if (job.isolated) this.signalIsolatedJob( job, 'SIGTERM' );
			else try { process.kill( job.pid, 'SIGTERM' ); }
			catch (err) { this.termLeaderlessGroup( job, worker ); }
		}
		
		// an owned process finishes the job when it exits, a detached one has no exit event
		if (!worker.child) this.finishLocalJob(job);
	},
	
	termLeaderlessGroup: function(job, worker) {
		// the rest of an aborted job's group gets SIGTERM once, after its leader has gone
		if (worker.group_termed) return;
		worker.group_termed = true;
		try { process.kill( -job.pid, 'SIGTERM' ); } catch (err) {;}
	},
	
	signalProcessGroup: function(pid, signal) {
		// Signal the process group led by pid.  Jobs always lead a group of their own, so
		// with no group left the leader has gone too, and its PID may be another process's.
		try { process.kill( -pid, signal ); } catch (err) {;}
	},
	
	isProcessGroupAlive: function(pgid) {
		// EPERM means members we may not signal, which are alive all the same
		try { process.kill( -pgid, 0 ); }
		catch (err) { return err.code == 'EPERM'; }
		
		// The group also exists while all its members are zombies: they have exited, but
		// nothing reaps them, as with Cronicle as PID 1 in a container without an init.
		// Linux shows them in /proc, elsewhere (or if /proc lists none) trust the signal.
		var members = ProcessGroup.countMembers( pgid );
		return !members || (members.live > 0);
	},
	
	finishLocalJob: function(job) {
		// complete job, remove from tracking, update history
		var self = this;
		
		// job may already be removed
		if (!this.activeJobs[ job.id ]) return;
		
		// an aborted job stays active until every process in its group has exited
		var worker = this.kids[ job.pid ] || {};
		if (worker.kill_group && this.isProcessGroupAlive(worker.kill_group)) {
			// the leader has gone without ending the rest of its group (see abortLocalJob)
			var leader_alive = true;
			try { process.kill( job.pid, 0 ); } catch (err) { leader_alive = (err.code == 'EPERM'); }
			if (!leader_alive) this.termLeaderlessGroup( job, worker );
			
			if (!worker.group_timer) worker.group_timer = setTimeout( function() {
				delete worker.group_timer;
				self.finishLocalJob( job );
			}, 250 );
			return;
		}
		
		// an isolated job that systemd killed at its memory limit fails as other jobs do
		var isolation_reason = (job.isolated && !job.abort_reason) ? this.getIsolatedJobAbortReason(job) : '';
		if (isolation_reason) job.abort_reason = isolation_reason;

		// if aborted, copy in those params
		if (job.abort_reason) {
			job.code = 1;
			job.description = "Job Aborted: " + job.abort_reason;
			job.retries = 0;
		}
		
		job.complete = 1;
		
		this.logDebug(5, "Job completed " + (job.code ? "with error" : "successfully"), job);
		
		// kill completion timer, if set
		if (worker.complete_timer) {
			clearTimeout( worker.complete_timer );
			delete worker.complete_timer;
		}
		if (worker.kill_timer) {
			clearTimeout( worker.kill_timer );
			delete worker.kill_timer;
		}
		if (worker.log_fd) { 
			fs.close(worker.log_fd, function() {});
			delete worker.log_fd;
		}
		
		// retry on failure
		if ((job.code != 0) && job.retries && !this.server.shut) {
			this.logError('job', "Job failed: " + job.id + " (" + job.retries + " retries remain)");
			
			// add blurb to job log
			var blurb = "\n# Job failed with error";
			if (job.code != 1) blurb += ' ' + job.code;
			blurb += ": " + (job.description || 'Unknown Error') + "\n";
			blurb += "# " + job.retries + " retries remain";
			if (job.retry_delay) blurb += " (" + Tools.getTextFromSeconds(job.retry_delay, true, false) + " delay)";
			blurb += "\n\n";
			
			fs.appendFileSync( job.log_file, blurb);
			
			var old_pid = job.pid;
			job.retries--;
			
			delete job.complete;
			delete job.pid;
			delete job.code;
			delete job.description;
			delete job.perf;
			delete job.progress;
			delete job.cpu;
			delete job.mem;
			
			delete this.activeJobs[ job.id ];
			if (old_pid) delete this.kids[ old_pid ];
			
			// optional retry delay
			if (job.retry_delay) {
				job.when = Tools.timeNow() + job.retry_delay;
			}
			
			this.launchLocalJob(job);
			return;
		} // retry
		
		// the job is over, so its token files must go, even during shutdown
		if (job.identity) this.removeJobIdentity( job.id );
		if (job.isolated) this.removeIsolationFiles( job.id );
		
		// if non-zero code, we expect a string description
		if (job.code != 0) {
			if (!job.description) job.description = "Unknown Error (no description provided)";
		}
		if (job.description) {
			job.description = '' + job.description;
		}
		
		// upload job debug log and finish job
		var dargs = Tools.getDateArgs( new Date() );
		var nice_date_time = dargs.yyyy_mm_dd + ' ' + dargs.hh_mi_ss + ' (' + dargs.tz + ')';
		
		var footer = "\n";
		if (job.code) {
			footer += "# Job failed at " + nice_date_time + ".\n";
			footer += "# Error";
			if (job.code != 1) footer += " " + job.code;
			footer += ": " + job.description.trim() + "\n";
		}
		else {
			footer += "# Job completed successfully at " + nice_date_time + ".\n";
			if (job.description) footer += "# Description: " + job.description.trim() + "\n";
		}
		footer += "# End of log.\n";
		
		// append footer to log
		try { fs.appendFileSync(job.log_file, footer); }
		catch (err) {
			self.logError('job', "Failed to append to job log file: " + job.log_file + ": " + err);
		}
		
		// next, get job log file size
		var stats = null;
		try { stats = fs.statSync( job.log_file ); }
		catch (err) {
			self.logError('job', "Failed to stat job log file: " + job.log_file + ": " + err);
		}
		
		// grab job log size, for e-mail
		job.log_file_size = stats ? stats.size : 0;
		
		// only proceed if server isn't shutting down
		if (!self.server.shut) {
			// upload job log file async
			self.uploadJobLog( job );
			
			if (self.multi.master) {
				// we're master, finish the job locally
				self.finishJob(job);
			} // master
			else {
				// we're a slave, signal master to finish job via websockets
				// (this can happen parallel to job log upload)
				// self.io.emit('finish_job', job);
				self.masterSocketEmit('finish_job', job);
			} // slave
			
			// delete job json file (only created on master or for detached jobs)
			fs.unlink( job.log_file.replace(/\.log$/, '.json'), function(err) {;} );
		}
		else if (self.multi.master) {
			// server is shutting down and is master
			// rewrite job json for recovery (so it gets pid and log_file_size)
			fs.writeFileSync( job.log_file.replace(/\.log$/, '.json'), JSON.stringify(job), { mode: 0o600 } );
		}
		
		delete self.activeJobs[ job.id ];
		if (job.pid) delete self.kids[ job.pid ];
	},
	
	uploadJobLog: function(job, callback) {
		// upload local job log file
		// or send to storage directly if we're master
		var self = this;
		var path = 'jobs/' + job.id + '/log.txt.gz';
		
		// if we're master, upload directly to storage
		if (this.multi.master) {
			// call storage directly
			
			this.logDebug(6, "Storing job log: " + job.log_file + ": " + path);
			
			fs.stat( job.log_file, function(err, stats) {
				// data will be a stream
				if (err) {
					var data = Buffer.from("(Empty log file)\n");
					fs.writeFileSync( job.log_file, data );
				}
				
				// get read stream and prepare to compress it
				var stream = fs.createReadStream( job.log_file );
				var gzip = zlib.createGzip( self.server.config.get('gzip_opts') || {} );
				var temp_file = job.log_file + '.gz';
				var temp_stream = fs.createWriteStream( temp_file );
				
				stream.pipe( gzip ).pipe( temp_stream ).on("finish", function() {
					var new_stream = fs.createReadStream( temp_file );
					
					self.storage.putStream( path, new_stream, function(err) {
						fs.unlink( temp_file, function(err) {;} );
						if (err) {
							self.logError('storage', "Failed to store job log: " + path + ": " + err);
							if (callback) callback(err);
							return;
						}
						
						self.logDebug(9, "Job log stored successfully: " + path);
						
						// delete or move local log file
						if (self.server.config.get('copy_job_logs_to')) {
							var dargs = Tools.getDateArgs( Tools.timeNow() );
							var dest_path = self.server.config.get('copy_job_logs_to').replace(/\/$/, '') + '/';
							if (job.event_title) dest_path += job.event_title.replace(/\W+/g, '') + '.';
							dest_path += job.id + '.' + (dargs.yyyy_mm_dd + '-' + dargs.hh_mi_ss).replace(/\W+/g, '-');
							dest_path += '.log';
							
							self.logDebug(9, "Moving local file: " + job.log_file + " to: " + dest_path);
							
							self.logger.rotate( job.log_file, dest_path, function(err) {
								if (err) {
									self.logError('file', "Failed to move local job log file: " + job.log_file + ": " + err);
									fs.unlink( job.log_file, function(err) {;} );
								}
								else {
									self.logDebug(9, "Successfully moved local job log file: " + job.log_file + ": " + dest_path);
								}
								if (callback) callback();
							} );
						}
						else {
							self.logDebug(9, "Deleting local file: " + job.log_file);
							fs.unlink( job.log_file, function(err) {
								// all done
								if (err) {
									self.logError('file', "Failed to delete local job log file: " + job.log_file + ": " + err);
								}
								else {
									self.logDebug(9, "Successfully deleted local job log file: " + job.log_file);
								}
								if (callback) callback();
								
							} ); // fs.unlink
						} // delete
					} ); // storage put
				}); // stream pipe
			} ); // read file
		} // master
		else {
			// we're a slave, so tell master via websockets to come get log
			// this.io.emit('fetch_job_log', job);
			if (!this.server.shut) this.masterSocketEmit('fetch_job_log', job);
			if (callback) callback();
		} // slave
	},
	
	fetchStoreJobLog: function(job) {
		// fetch remote job log from slave, and then store in storage
		var self = this;
		if (!this.multi.master) return;
				
		var slave = this.slaves[ job.hostname ];
		if (!slave) {
			this.logError('job', "Failed to locate slave: " + job.hostname + " for job: " + job.id);
			slave = { hostname: job.hostname }; // hail mary
		}
		
		// Keep credentials out of URLs and logs.  Every transfer gets a fresh
		// single-use token bound to the remote host and original log path.
		var api_url = this.getWorkerServerBaseAPIURL( slave.hostname, slave.ip ) + '/app/fetch_delete_job_log';
		var remote_path = job.log_file;
		var token = LogToken.create(this.server.config.get('secret_key'), 'fetch_delete_job_log', remote_path, job.hostname);
		
		this.logDebug(6, "Fetching remote job log via HTTP POST: " + api_url);
		
		// just in case remote server has different base dir than master
		job.log_file = this.server.config.get('log_dir') + '/jobs/' + path.basename(job.log_file);
		
		this.request.post( api_url, {
			data: { path: remote_path },
			headers: { Authorization: 'Bearer ' + token },
			download: job.log_file,
			// A retry must mint a new token; never replay or redirect credentials.
			retries: 0,
			follow: false
		}, function(err, resp) {
			// check for error
			if (err) {
				var err_msg = "Failed to fetch job log file: " + api_url + ": " + err;
				self.logError('job', err_msg);
			}
			else if (resp.statusCode != 200) {
				var err_msg = "Failed to fetch job log file: " + api_url + ": HTTP " + resp.statusCode + " " + resp.statusMessage;
				self.logError('job', err_msg );
			}
			else {
				// success
				self.logDebug(5, "Job log was fetched successfully", api_url);
				
				// then call uploadJobLog again to store it (this also deletes the file)
				self.uploadJobLog(job);
			} // http success
		} ); // request.get
	},
	
	finishJob: function(job) {
		// finish cleaning up job
		var self = this;
		if (this.state.chainDisabledJobs && this.state.chainDisabledJobs[job.id]) {
			job.chain_disabled = true;
			delete this.state.chainDisabledJobs[job.id];
		}
		this.protectJobChains(job);
		
		if (!job.time_end) job.time_end = Tools.timeNow();
		job.elapsed = Math.max(0, job.time_end - job.time_start);
		
		var dargs = Tools.getDateArgs( job.time_end );
		
		// log success or failure
		if (job.code == 0) {
			this.logTransaction('job', "Job completed successfully: " + job.id, job);
		}
		else {
			this.logError('job', "Job failed: " + job.id, job);
		}
		
		// store latest job result in event state
		if (!this.state.jobCodes) this.state.jobCodes = {};
		this.state.jobCodes[ job.event ] = job.code;
		
		// add to global activity, event log, and completed events
		var data = Tools.copyHash(job);
		
		// add special 'type' property for storage custom maint delete
		data.type = 'cronicle_job';
		
		// store job in its own record
		this.storage.enqueue( function(task, callback) {
			self.storage.put( 'jobs/' + job.id, data, callback );
		});
		this.storage.expire( 'jobs/' + job.id, Tools.timeNow(true) + (86400 * (job.log_expire_days || this.server.config.get('job_data_expire_days'))) );
		
		// create stub containing a small subset of the job data, for lists
		var stub = {
			id: job.id,
			code: job.code,
			event: job.event,
			category: job.category,
			target: job.target,
			plugin: job.plugin,
			hostname: job.hostname,
			time_start: job.time_start,
			elapsed: job.elapsed,
			perf: job.perf || '',
			cpu: job.cpu || {},
			mem: job.mem || {},
			log_file_size: job.log_file_size || 0,
			action: 'job_complete',
			epoch: Tools.timeNow(true),
			
			event_title: job.event_title,
			category_title: job.category_title,
			plugin_title: job.plugin_title
		};
		if (job.code) stub.description = job.description || 'Unknown Error';
		if (job.label) stub.label = job.label;
		
		// only store in activity log if job failed
		if (job.code != 0) {
			this.storage.enqueue( function(task, callback) {
				self.storage.listUnshift( 'logs/activity', stub, callback );
			});
		}
		
		// store stub in log storage
		this.storage.enqueue( function(task, callback) {
			self.storage.listUnshift( 'logs/events/' + job.event, stub, callback );
		});
		this.storage.enqueue( function(task, callback) {
			self.storage.listUnshift( 'logs/completed', stub, callback );
		});
		
		// notify people
		var email_template = '';
		var to = '';
		if (job.notify_success && (job.code == 0)) {
			email_template = "conf/emails/job_success.txt";
			to = job.notify_success;
		}
		else if (job.notify_fail && (job.code != 0)) {
			email_template = "conf/emails/job_fail.txt";
			to = job.notify_fail;
			
			// if job was aborted manually, do not email (unless specifically configured to do so)
			if (job.abort_reason && job.abort_reason.match(/^Manually\s+/) && !this.config.get('email_on_manual_abort')) {
				email_template = '';
				to = '';
			}
		}
		
		if (email_template) {
			// Populate e-mail data with strings for template placeholders
			// (the mailer attaches the files that attachments lists)
			var email_data = Tools.copyHash(data);
			delete email_data.attachments;
			
			email_data.env = process.env;
			email_data.config = this.server.config.get();
			email_data.job_log_url = 'n/a';
			email_data.edit_event_url = this.server.config.get('base_app_url') + '/#Schedule?sub=edit_event&id=' + job.event;
			email_data.job_details_url = this.server.config.get('base_app_url') + '/#JobDetails?id=' + job.id;
			email_data.nice_date_time = dargs.yyyy_mm_dd + ' ' + dargs.hh_mi_ss + ' (' + dargs.tz + ')';
			email_data.nice_elapsed = Tools.getTextFromSeconds( data.elapsed, false, false );
			email_data.perf = data.perf || '(No metrics provided)';
			email_data.description = (data.description || '(No description provided)').trim();
			email_data.notes = (data.notes || '(None)').trim();
			email_data.nice_log_size = Tools.getTextFromBytes( data.log_file_size || 0 );
			email_data.pid = data.pid || '(Unknown)';
			
			// compose nice mem/cpu usage info
			email_data.nice_mem = '(Unknown)';
			if (data.mem && data.mem.count) {
				var mem_avg = Math.floor( data.mem.total / data.mem.count );
				email_data.nice_mem = Tools.getTextFromBytes( mem_avg );
				email_data.nice_mem += ' (Peak: ' + Tools.getTextFromBytes( data.mem.max ) + ')';
			}
			email_data.nice_cpu = '(Unknown)';
			if (data.cpu && data.cpu.count) {
				var cpu_avg = Tools.shortFloat( data.cpu.total / data.cpu.count );
				email_data.nice_cpu = '' + cpu_avg + '%';
				email_data.nice_cpu += ' (Peak: ' + Tools.shortFloat( data.cpu.max ) + '%)';
			}
			
			// perf may be an object
			if (Tools.isaHash(email_data.perf)) email_data.perf = JSON.stringify(email_data.perf);
			
			// construct mailer
			var mail = new PixlMail( this.server.config.get('smtp_hostname'), this.server.config.get('smtp_port') || 25 );
			mail.setOptions( this.server.config.get('mail_options') || {} );
			
			// send it
			var max_emails_per_day = this.server.config.get('max_emails_per_day') || 0;
			if (max_emails_per_day && this.state.stats.emails_sent && (this.state.stats.emails_sent >= max_emails_per_day)) {
				var err_msg = "Failed to send e-mail for job: " + job.id + ": " + to + ": " + `Maximum limit has been reached for today (${max_emails_per_day})`;
				this.logError( 'mail', err_msg );
				this.logActivity( 'error', { description: err_msg } );
			}
			else {
				mail.send( email_template, email_data, function(err, raw_email) {
					if (err) {
						var err_msg = "Failed to send e-mail for job: " + job.id + ": " + to + ": " + err;
						self.logError( 'mail', err_msg, { text: raw_email } );
						self.logActivity( 'error', { description: err_msg } );
					}
					else {
						self.logDebug(5, "Email sent successfully for job: " + job.id, { text: raw_email } );
						self.state.stats.emails_sent = (self.state.stats.emails_sent || 0) + 1;
					}
				} );
			}
		} // mail
		
		// fire web hook
		var hook_data = Tools.mergeHashes( this.hideJobSecrets(data), { action: 'job_complete' } );
		
		// prepare nice text summary (compatible with Slack Incoming WebHooks)
		hook_data.base_app_url = this.server.config.get('base_app_url');
		hook_data.job_details_url = this.server.config.get('base_app_url') + '/#JobDetails?id=' + job.id;
		hook_data.edit_event_url = this.server.config.get('base_app_url') + '/#Schedule?sub=edit_event&id=' + job.event;
		
		var hook_text_templates = this.server.config.get('web_hook_text_templates') || this.defaultWebHookTextTemplates;
		var hook_action = hook_data.action;
		if (job.code != 0) hook_action = 'job_failure';
		
		if (hook_text_templates[hook_action]) {
			hook_data.text = hook_data.content = hook_data.message = Tools.sub( hook_text_templates[hook_action], hook_data );
			
			// include web_hook_config_keys if configured
			if (this.server.config.get('web_hook_config_keys')) {
				var web_hook_config_keys = this.server.config.get('web_hook_config_keys');
				for (var idy = 0, ley = web_hook_config_keys.length; idy < ley; idy++) {
					var key = web_hook_config_keys[idy];
					hook_data[key] = this.server.config.get(key);
				}
			}
			
			// include web_hook_custom_data if configured
			if (this.server.config.get('web_hook_custom_data')) {
				var web_hook_custom_data = this.server.config.get('web_hook_custom_data');
				for (var key in web_hook_custom_data) hook_data[key] = web_hook_custom_data[key];
			}
			
			// custom http options for web hook
			var hook_opts = this.server.config.get('web_hook_custom_opts') || {};
			
			if (job.web_hook) {
				this.logDebug(9, "Firing web hook for job complete: " + job.id + ": " + job.web_hook);
				this.request.json( job.web_hook, hook_data, hook_opts, function(err, resp, data) {
					// log response
					if (err) self.logDebug(9, "Web Hook Error: " + job.web_hook + ": " + err);
					else self.logDebug(9, "Web Hook Response: " + job.web_hook + ": HTTP " + resp.statusCode + " " + resp.statusMessage);
				} );
			}
			if (this.server.config.get('universal_web_hook')) {
				this.logDebug(9, "Firing universal web hook for job complete: " + job.id + ": " + this.server.config.get('universal_web_hook'));
				this.request.json( this.server.config.get('universal_web_hook'), hook_data, hook_opts, function(err, resp, data) {
					// log response
					if (err) self.logDebug(9, "Universal Web Hook Error: " + err);
					else self.logDebug(9, "Universal Web Hook Response: HTTP " + resp.statusCode + " " + resp.statusMessage);
				} );
			}
		} // yes fire hook
		
		// delete from slave job hash, if applicable
		var slave = this.slaves[ job.hostname ];
		if (slave && slave.active_jobs && slave.active_jobs[job.id]) {
			delete slave.active_jobs[job.id];
		}
		
		// just in case job was in limbo, we can remove it now
		delete this.deadJobs[ job.id ];
		
		// we can clear high mem/cpu flags too, if applicable
		if (this.state.flagged_jobs) {
			delete this.state.flagged_jobs[ job.id ];
		}
		
		// update daemon stats (reset every day)
		var stats = this.state.stats;
		
		if (!stats.jobs_completed) stats.jobs_completed = 1;
		else stats.jobs_completed++;
		
		if (job.code != 0) {
			if (!stats.jobs_failed) stats.jobs_failed = 1;
			else stats.jobs_failed++;
		}
		
		if (!stats.jobs_elapsed) stats.jobs_elapsed = job.elapsed;
		else stats.jobs_elapsed += job.elapsed;
		
		if (!stats.jobs_log_size) stats.jobs_log_size = job.log_file_size || 0;
		else stats.jobs_log_size += (job.log_file_size || 0);
		
		// send updated stats to clients
		this.authSocketEmit( 'update', { state: this.state } );
		
		// if event is catch_up, tickle scheduler (after some safety checks)
		// (in case it needs to launch another job right away)
		if (job.catch_up && !this.schedulerGraceTimer && !this.schedulerTicking && (dargs.sec != 59) && !job.update_event) {
			this.schedulerMinuteTick( null, true );
		}
		
		// chain reaction (success or error)
		if (job.chain && job.chain.length && (job.code == 0)) {
			this.chainReaction( job, job.chain );
		}
		else if (job.chain_error && job.chain_error.length && (job.code != 0) && (!job.abort_reason || job.abort_reason.match(/^Exceeded\s+/))) {
			// only fire error chain reaction if job was not manually aborted (job.abort_reason)
			this.chainReaction( job, job.chain_error );
		}
		
		// job can optionally update event
		// (a job may hold any value, but only an object is an update)
		if (Tools.isaHash(job.update_event)) {
			if (this.server.config.get('allow_event_updates_from_jobs')) this.updateEventFromJob( job );
			else this.logError('event', "Ignored an event update from job: " + job.id + ": allow_event_updates_from_jobs is off on this server");
		}
		
		// check event queue if applicable
		if (job.queue) this.checkEventQueues( job.event );
		
		// check for special server shutdown situation
		if (job.special_shutdown && job.catch_up && job.source) this.runJobAgain(job);
	},
	
	updateEventFromJob: function(job) {
		// Apply a job's update_event to its saved Event.  Only administrators approve
		// the plugin, params and target that run with a workload identity, and decide
		// where the output of its jobs goes, so a job may not change them on an Event
		// with one: not under the same identity, and not when the job started before
		// the Event got it (see requireIdentityPrivilege).
		var self = this;
		// the update becomes Event data, so it must pass the same rules as an
		// update_event sent to the API (which cannot hold another update_event)
		var invalid = '';
		if (!this.requireValidEventData( { update_event: job.update_event }, function(resp) { invalid = resp.description; } )) {
			this.logError('event', "Ignored an invalid event update from job: " + job.id + ": " + invalid);
			return;
		}
		
		var updates = {};
		
		// Only what a client may set on an Event (see event-keys.js), and the restriction from
		// protectJobChains.  Limited accounts shape what the jobs of an Event with that flag
		// write, so those cannot move it to a category or target outside of their limits.
		var restricted = !!job.chain_disabled || !!job.update_event.chain_disabled;
		EVENT_KEYS.forEach( function(key) {
			if (!Object.prototype.hasOwnProperty.call(job.update_event, key)) return;
			if (restricted && eventScopeKeys.includes(key)) {
				self.logError('event', "Ignored the " + key + " update from a job of a restricted event: " + job.id);
			}
			else updates[key] = job.update_event[key];
		} );
		if (restricted) updates.chain_disabled = true;
		if (!Tools.numKeys(updates)) return;
		
		// The params must fit the Plugin that the Event runs after the update (the check above
		// makes updates.plugin a string, while a stored job may hold any value).
		var plugin_id = ('plugin' in updates) ? updates.plugin : job.plugin;
		if (('plugin' in updates) || (('params' in updates) && (typeof(plugin_id) == 'string'))) {
			return this.findEventPlugin( plugin_id, function(err, plugin, users) {
				if ('plugin' in updates) {
					// A job may not move its Event to a user that runs jobs of the other kind
					// either (see requireSeparateIdentityUser).  Only an Event without an
					// identity takes a Plugin from a job, as below.
					var error = err ? ('' + err) : (!plugin ? '' : (!users ? "Could not read the users of other events and jobs." :
						self.getIdentityUserConflict( users, plugin, { id: job.event, identity: false, isolated: job.isolated } )));
					if (error) {
						updates = Tools.copyHash( updates, true );
						self.logError('event', "Ignored the plugin update from job: " + job.id + ": " + error);
						delete updates.plugin;
					}
				}

				// the same rule as for an update_event sent to the API (see requireValidEventParams)
				var malformed_param = (plugin && ('params' in updates)) ? self.getMalformedPluginParam( plugin, updates.params ) : null;
				if (malformed_param) {
					updates = Tools.copyHash( updates, true );
					self.logError('event', "Ignored the params update from job: " + job.id + ": Malformed Plugin parameter: " + malformed_param);
					delete updates.params;
				}
				self.saveEventUpdateFromJob( job, updates );
			} );
		}
		this.saveEventUpdateFromJob( job, updates );
	},
	
	saveEventUpdateFromJob: function(job, updates) {
		// see updateEventFromJob
		var self = this;
		var has = function(key) { return key in updates; };
		// An Event that apply_config manages changes only there (see getManagedChangeError).
		var unmanaged = this.getManagedCriteria('');
		
		// keys that a job may update only while its Event does not have this property
		var guards = [
			{ flag: 'chain_disabled', keys: eventScopeKeys.filter(has) },
			{ flag: 'identity', keys: ['plugin', 'params', 'target'].concat( this.identityOutputKeys ).filter(has) },
			// such an Event runs one job at a time (see requireValidStateDir)
			{ flag: 'keep_state', keys: (updates.max_children > 1) ? ['max_children'] : [] }
		].filter( function(guard) { return guard.keys.length; } );
		
		var finish = function(err) {
			if (err) {
				self.logError('event', "Failed to update event: " + job.event + " (not found, or managed by a configuration source): " + err);
				return;
			}
			
			var event_stub = Tools.mergeHashes( updates, { id: job.event, title: job.event_title } );
			
			self.logDebug(6, "Successfully updated event: " + job.event + " (" + job.event_title + ")", updates);
			self.logTransaction('event_update', job.event_title, event_stub);
			self.logActivity('event_update', { event: event_stub });
			
			// broadcast update to all websocket clients
			self.updateClientData( 'schedule' );
		};
		
		// Try the whole update first, then without the keys of one guard, of two, and of all of them.
		var attempts = guards.reduce( function(sets, guard) {
			return sets.concat( sets.map( function(set) { return set.concat(guard); } ) );
		}, [ [] ] ).sort( function(a, b) { return a.length - b.length; } );
		
		var attempt = function() {
			var dropped = attempts.shift();
			var allowed = Tools.copyHash( updates );
			dropped.forEach( function(guard) {
				guard.keys.forEach( function(key) { delete allowed[key]; } );
			} );
			
			// listFind calls test() on criteria values (as with a RegExp) while
			// listFindUpdate holds its lock, so a property added by somebody else
			// cannot slip in between this check and the update.
			var criteria = { id: job.event, managed_by: unmanaged };
			guards.forEach( function(guard) {
				if (!dropped.includes(guard)) criteria[guard.flag] = { test: function(value) { return !value; } };
			} );
			
			self.storage.listFindUpdate( 'global/schedule', criteria, allowed, function(err) {
				if (err && attempts.length) return attempt();
				if (!err) {
					updates = allowed;
					dropped.forEach( function(guard) {
						self.logDebug(5, "Ignored the " + guard.keys.join(', ') + " update from a job of an event with " + guard.flag + ": " + job.event);
					} );
				}
				finish(err);
			} );
		};
		attempt();
	},

	runJobAgain: function(old_job) {
		// Launch a new job for one that a shutdown interrupted, which was read back from
		// disk (see recoverJobLogs).  It runs with the params and identity of the saved
		// Event, as a job launched from the Event: never with those in the file.
		var self = this;
		
		this.storage.listFind( 'global/schedule', { id: old_job.event }, function(err, event) {
			if (err || !event) {
				var err_msg = "Failed to rerun job: Event not found: " + old_job.event;
				self.logError('scheduler', err_msg);
				self.logActivity( 'warning', { description: err_msg } );
				if (old_job.notify_fail) {
					self.sendEventErrorEmail( old_job, { description: err_msg } );
				}
				return;
			}
			
			var job = Tools.mergeHashes( self.copyEventForJob(event), {
				now: old_job.now,
				source: old_job.source
			} );
			
			delete job.api_key; // Do not propagate legacy bearer-key attribution.

			if (old_job.chain_disabled) job.chain_disabled = true;
			if (old_job.api_key_id) job.api_key_id = old_job.api_key_id;
			if (old_job.api_title) job.api_title = old_job.api_title;
			if (old_job.username) job.username = old_job.username;
			if (old_job.chain_data) {
				job.chain_data = old_job.chain_data;
				job.chain_code = old_job.code || 0;
				job.chain_description = old_job.description || '';
				job.source_event = old_job.event;
			}
			
			self.logDebug(6, "Rerunning job: " + job.title, job);
			
			self.launchOrQueueJob( job, function(err, jobs_launched) {
				if (err) {
					var err_msg = "Failed to rerun job: " + job.title + ": " + err.message;
					self.logError('scheduler', err_msg);
					self.logActivity( 'warning', { description: err_msg } );
					if (job.notify_fail) {
						self.sendEventErrorEmail( job, { description: err_msg } );
					}
					else if (old_job.notify_fail) {
						self.sendEventErrorEmail( old_job, { description: err_msg } );
					}
					return;
				}
				
				// multiple jobs may have been launched (multiplex)
				for (var idx = 0, len = jobs_launched.length; idx < len; idx++) {
					var job_temp = jobs_launched[idx];
					var stub = { id: job_temp.id, event: job_temp.event, chain_reaction: 1, source_event: old_job.event };
					self.logTransaction('job_run', job_temp.event_title, stub);
				}
				
			} ); // launch job
		} ); // find event
	},
	
	getAllActiveJobs: function(inc_pending) {
		// gather all active jobs, local and remote
		var jobs = Tools.copyHash( this.activeJobs );
		
		// include pending jobs (i.e. stagger or retry delay) from internal queues
		if (inc_pending && this.internalQueue) {
			for (var key in this.internalQueue) {
				var task = this.internalQueue[key];
				if ((task.action == 'launchLocalJob') && task.id && !jobs[task.id]) {
					jobs[key] = Tools.mergeHashes( task, { pending: 1 } );
				} // is pending job
			} // foreach queue item
		} // internalQueue
		
		for (var hostname in this.slaves) {
			var slave = this.slaves[hostname];
			if (slave.active_jobs) {
				Tools.mergeHashInto( jobs, slave.active_jobs );
			}
			
			if (inc_pending && slave.queue) {
				for (var key in slave.queue) {
					var task = slave.queue[key];
					if ((task.action == 'launchLocalJob') && task.id && !jobs[task.id]) {
						jobs[key] = Tools.mergeHashes( task, { pending: 1 } );
					} // is pending job
				} // foreach queue item
			} // has queue
		} // foreach slave		
		
		return jobs;
	},
	
	abortAllLocalJobs: function() {
		// abort all locally running jobs for server shutdown
		// omit detached jobs
		for (var id in this.activeJobs) {
			var job = this.activeJobs[id];
			if (!job.detached) {
				job.special_shutdown = true;
				this.abortLocalJob({ id: id, reason: "Shutting down server" });
				
				// Rewind event cursor here
				this.rewindJob(job);
			}
			else {
				// detached job, update JSON job file on disk for recovery (now with PID)
				this.logDebug(5, "Detached job is still running in the background: " + job.id + ": PID " + job.pid);
				try {
					fs.writeFileSync( job.log_file.replace(/\.log$/, '.json'), JSON.stringify(job), { mode: 0o600 } );
				}
				catch (err) {
					this.logError('job', "Failed to write JSON job file: " + job.log_file.replace(/\.log$/, '.json') + ": " + err);
				}
			}
		}
	},
	
	monitorAllActiveJobs: function() {
		// monitor all active jobs, local and remote (called once per minute)
		// only a master server should do this
		if (!this.multi.master) return;
		
		var all_jobs = this.getAllActiveJobs();
		var now = Tools.timeNow();
		
		// keep flagged jobs in state, so will be saved periodically
		if (!this.state.flagged_jobs) this.state.flagged_jobs = {};
		var flagged_jobs = this.state.flagged_jobs;
		
		// iterate over all jobs
		for (var id in all_jobs) {
			var job = all_jobs[id];
			
			var job_memory_max = job.memory_limit || this.server.config.get('job_memory_max');
			var job_memory_sustain = job.memory_sustain || this.server.config.get('job_memory_sustain');
			var job_cpu_max = job.cpu_limit || this.server.config.get('job_cpu_max');
			var job_cpu_sustain = job.cpu_sustain || this.server.config.get('job_cpu_sustain');
			var job_log_max_size = job.log_max_size || this.server.config.get('job_log_max_size');
			
			// check for max run time
			if (job.timeout && (now - job.time_start >= job.timeout)) {
				this.logDebug(4, "Job has exceeded max run time and will be aborted: " + id + " (" + job.timeout + " sec)");
				
				// JH 2021-01-23 Setting no_rewind to 1 for timeout aborts, as per GH #369
				var nice_timeout = Tools.getTextFromSeconds( job.timeout, false, false );
				this.abortJob({ id: id, reason: "Exceeded maximum run time ("+nice_timeout+")", no_rewind: 1 });
				continue;
			} // timed out
			
			// monitor mem for threshold limits
			if (job_memory_max && job.mem) {
				var current = job.mem.current || 0;
				if (current > job_memory_max) {
					// job is currently exceeding memory limits
					if (!flagged_jobs[id]) flagged_jobs[id] = {};
					if (!flagged_jobs[id].mem) {
						this.logDebug(6, "Job has exceeded memory usage limit: " + id, job.mem);
						flagged_jobs[id].mem = now;
					}
					if ((now - flagged_jobs[id].mem) >= job_memory_sustain) {
						// job has exceeded memory for too long -- abort it
						var msg = "Exceeded memory limit of " + Tools.getTextFromBytes(job_memory_max);
						if (job_memory_sustain) msg += " for over " + Tools.getTextFromSeconds(job_memory_sustain, false, true);
						
						this.logDebug(4, "Job " + id + " is being aborted: " + msg);
						this.abortJob({ id: id, reason: msg });
						continue;
					}
				}
				else {
					// job mem is within limits - remove flag, if applicable
					if (flagged_jobs[id] && flagged_jobs[id].mem) {
						this.logDebug(6, "Job is now under the memory usage limit: " + id, job.mem);
						delete flagged_jobs[id].mem;
					}
					if (!Tools.numKeys(flagged_jobs[id])) delete flagged_jobs[id];
				}
			} // mem check
			
			// monitor cpu for threshold limits
			if (job_cpu_max && job.cpu) {
				var current = job.cpu.current || 0;
				if (current > job_cpu_max) {
					// job is currently exceeding cpu limits
					if (!flagged_jobs[id]) flagged_jobs[id] = {};
					if (!flagged_jobs[id].cpu) {
						this.logDebug(6, "Job has exceeded CPU usage limit: " + id, job.cpu);
						flagged_jobs[id].cpu = now;
					}
					if ((now - flagged_jobs[id].cpu) >= job_cpu_sustain) {
						// job has exceeded cpu for too long -- abort it
						var msg = "Exceeded CPU limit of " + job_cpu_max + "%";
						if (job_cpu_sustain) msg += " for over " + Tools.getTextFromSeconds(job_cpu_sustain, false, true);
						
						this.logDebug(4, "Job " + id + " is being aborted: " + msg);
						this.abortJob({ id: id, reason: msg });
						continue;
					}
				}
				else {
					// job cpu is within limits - remove flag, if applicable
					if (flagged_jobs[id] && flagged_jobs[id].cpu) {
						this.logDebug(6, "Job is now under the CPU usage limit: " + id, job.cpu);
						delete flagged_jobs[id].cpu;
					}
					if (!Tools.numKeys(flagged_jobs[id])) delete flagged_jobs[id];
				}
			} // cpu check
			
			// monitor job log file sizes
			if (job_log_max_size && job.log_file_size && (job.log_file_size > job_log_max_size)) {
				// job has exceeded log file size limit -- abort it
				var msg = "Exceeded log file size limit of " + Tools.getTextFromBytes(job_log_max_size);
				this.logDebug(4, "Job " + id + " is being aborted: " + msg);
				this.abortJob({ id: id, reason: msg });
				continue;
			}
		} // foreach job
		
		// monitor jobs in limbo (i.e. caused by dead servers)
		// jobs stuck in limbo for N seconds are auto-aborted
		var dead_job_timeout = this.server.config.get('dead_job_timeout');
		for (var id in this.deadJobs) {
			var job = this.deadJobs[id];
			if (now - job.time_dead >= dead_job_timeout) {
				job.complete = 1;
				job.code = 1;
				job.description = "Aborted Job: Server '" + job.hostname + "' shut down unexpectedly.";
				job.special_shutdown = true;
				this.finishJob(job);
				
				// Rewind cursor here too
				this.rewindJob(job);
			}
		} // foreach dead job
	},
	
	monitorServerResources: function(callback) {
		// monitor local CPU and memory for all active jobs (once per minute)
		// shell exec to get running process cpu and memory usage
		// this works on at least: OS X, Fedora, Ubuntu and CentOS
		var self = this;
		var now = Tools.timeNow();
		
		var cmd = this.server.config.get('ps_monitor_cmd');
		// FreeBSD's ps uses BSD flags to select all processes, including those without a terminal.
		if (!cmd) cmd = (process.platform == 'freebsd') ?
			'/bin/ps -ax -o "ppid pid %cpu rss"' : '/bin/ps -eo "ppid pid %cpu rss"';
		var job_startup_grace = this.server.config.get('job_startup_grace') || 5;
		
		this.logDebug(10, "Checking server resources: " + cmd);
		
		var finish = function(err, stdout, stderr) {
			if (err) {
				self.logError('job', "Failed to exec ps: " + err);
				if (callback) { callback(); callback = null; }
				return;
			}
			var lines = stdout.split(/\n/);
			var pids = {};
			
			// process each line from ps response
			for (var idx = 0, len = lines.length; idx < len; idx++) {
				var line = lines[idx];
				if (line.match(/(\d+)\s+(\d+)\s+([\d\.]+)\s+(\d+)/)) {
					var ppid = parseInt( RegExp.$1 );
					var pid = parseInt( RegExp.$2 );
					var cpu = parseFloat( RegExp.$3 );
					var mem = parseInt( RegExp.$4 ) * 1024; // k to bytes
					pids[ pid ] = { ppid: ppid, cpu: cpu, mem: mem };
				} // good line
			} // foreach line
			
			self.logDebug(10, "Raw process data:", pids);
			
			// match up pids with jobs
			for (var id in self.activeJobs) {
				var job = self.activeJobs[id];
				
				// only match jobs that have been running for more than N seconds
				// this way we don't record cpu/mem for a process that is just starting up
				if (pids[ job.pid ] && (now - job.time_start >= job_startup_grace)) {
					var info = pids[ job.pid ];
					var cpu = info.cpu;
					var mem = info.mem;
					
					// also consider children of the child (up to 100 generations deep)
					// walk each generation explicitly, so we don't mutate the list we're scanning
					var levels = 0;
					var family = [ job.pid ];
					var seen = {};
					seen[ job.pid ] = 1;
					
					while (family.length && (++levels <= 100)) {
						var next_family = [];
						for (var fidx = 0, flen = family.length; fidx < flen; fidx++) {
							var fpid = family[fidx];
							for (var cpid in pids) {
								if ((pids[cpid].ppid == fpid) && !seen[cpid]) {
									seen[cpid] = 1;
									next_family.push(cpid);
									cpu += pids[cpid].cpu;
									mem += pids[cpid].mem;
								} // matched
							} // cpid loop
						} // fidx loop
						family = next_family;
					} // while
					
					if (job.cpu) {
						if (cpu < job.cpu.min) job.cpu.min = cpu;
						if (cpu > job.cpu.max) job.cpu.max = cpu;
						job.cpu.total += cpu;
						job.cpu.count++;
						job.cpu.current = cpu;
					}
					else {
						job.cpu = { min: cpu, max: cpu, total: cpu, count: 1, current: cpu };
					}
					
					if (job.mem) {
						if (mem < job.mem.min) job.mem.min = mem;
						if (mem > job.mem.max) job.mem.max = mem;
						job.mem.total += mem;
						job.mem.count++;
						job.mem.current = mem;
					}
					else {
						job.mem = { min: mem, max: mem, total: mem, count: 1, current: mem };
					}
					
					if (self.debugLevel(10)) {
						self.logDebug(10, "Active Job: " + job.pid + ": CPU: " + cpu + "%, Mem: " + Tools.getTextFromBytes(mem));
					}
				} // matched job with pid
			} // foreach job
			
			// grab stats for daemon pid as well
			// store in multi.data to be shared with cluster
			if (pids[ process.pid ]) {
				var info = pids[ process.pid ];
				self.multi.data.cpu = info.cpu;
				self.multi.data.mem = info.mem;
			}
			
			// monitor all active job log sizes
			async.eachOfSeries( self.activeJobs,
				function(job, id, callback) {
					if (job && job.log_file) {
						fs.stat( job.log_file, function(err, stats) {
							if (stats && stats.size) job.log_file_size = stats.size;
							callback();
						} );
					}
					else callback();
				},
				function() {
					if (callback) { callback(); callback = null; }
				}
			); // eachOfSeries
		}; // finish
		
		var child = null;
		try {
			child = cp.exec( cmd, { timeout: 5 * 1000 }, finish );
		}
		catch(err) {
			self.logError('job', "Failed to exec ps: " + err);
			if (callback) { callback(); callback = null; }
		}
		if (child && child.pid && child.on) child.on('error', function (err) {
			self.logError('job', "Failed to exec ps: " + err);
			if (callback) { callback(); callback = null; }
		});
	},
	
	watchJobLog: function(args, socket) {
		// websocket request to watch live job log
		var self = this;
		var ip = socket.request.connection.remoteAddress || 'Unknown';
		if (!args || (typeof(args.id) != 'string') || !/^\w+$/.test(args.id)) return;
		
		// allow active or pending jobs (retry delay)
		var job = this.activeJobs[args.id];
		if (!job && this.internalQueue) {
			for (var key in this.internalQueue) {
				var task = this.internalQueue[key];
				if ((task.action == 'launchLocalJob') && (task.id == args.id)) {
					job = task;
					break;
				}
			}
		}
		
		if (!job) {
			// logging this as a debug (non-error) because it can happen naturally
			// if #JobDetails page is loaded just as job is completing
			self.logDebug(2, "watchJobLog: Could not locate active job: " + args.id + ", canceling watch");
			return;
		}
		// Consume before opening the file.  A watch credential grants no other
		// socket privileges, and expiration does not interrupt an established watch.
		if (!LogToken.verify(this.server.config.get('secret_key'), args.token, 'watch_job_log', args.id, this.server.hostname)) {
			self.logError('watchJobLog', "Invalid, expired or reused authentication token");
			return;
		}
		
		// prepare to log watch
		var log_file = job.log_file;
		var log_fd = null;
		var log_stats = null;
		var log_chunk_size = 32678;
		var log_buffer = Buffer.alloc(log_chunk_size);
		var log_pos = 0;
		var closeLogFile = function() {
			// setup can fail after fs.open(), so make sure we never leave a fd behind
			if (typeof(log_fd) == 'number') {
				fs.close(log_fd, function() {});
				log_fd = null;
			}
		};
		
		self.logDebug(5, "Socket client " + socket.id + " (IP: " + ip + ") now watching job log file: " + log_file);
		
		// open log file and locate ideal position to start from
		// (~32K from end, aligned to line boundary)
		async.series([
			function(callback) {
				fs.open(log_file, 'r', function(err, fd) {
					if (!err) log_fd = fd;
					callback(err);
				} );
			},
			function(callback) {
				fs.fstat(log_fd, function(err, stats) {
					log_stats = stats;
					callback(err);
				} );
			},
			function(callback) {
				log_pos = Math.max(0, log_stats.size - log_chunk_size);
				fs.read(log_fd, log_buffer, 0, log_chunk_size, log_pos, function(err, bytesRead, buffer) {
					if (err) return callback(err);
					
					if (bytesRead > 0) {
						var slice = buffer.slice( 0, bytesRead );
						var text = slice.toString();
						var lines = text.split(/\n/);
						if (bytesRead == log_chunk_size) {
							// remove first line, as it is likely partial
							var line = lines.shift();
							log_pos += line.length + 1;
						}
					}
					
					callback();
				} );
			}
		],
		function(err) {
			if (err) {
				self.logError('socket', "Could not watch job log file: " + log_file + ": " + err);
				closeLogFile();
				return;
			}
			
			socket._pixl_log_watcher = setInterval( function() {
				// monitor log size
				if (socket._pixl_disconnected) {
					closeLogFile();
					clearTimeout( socket._pixl_log_watcher );
					return;
				}
				
				fs.fstat(log_fd, function(err, stats) {
					if (stats && (stats.size > log_pos)) {
						// log grew, read new chunk
						fs.read(log_fd, log_buffer, 0, log_chunk_size, log_pos, function(err, bytesRead, buffer) {
							if (err) {
								self.logError('socket', "Could not read job log file: " + log_file + ": " + err);
								closeLogFile();
								clearTimeout( socket._pixl_log_watcher );
								return;
							}
							
							if (bytesRead > 0) {
								var slice = buffer.slice( 0, bytesRead );
								var text = slice.toString();
								var lines = text.split(/\n/);
								log_pos += text.length;
								
								if (!text.match(/\n$/)) {
									// last line is partial, must compensate
									var line = lines.pop();
									log_pos -= line.length;
									
									// tricky situation: single log line longer than 32K
									// in this case we gotta split it up
									if (!lines.length && (bytesRead == log_chunk_size)) {
										lines.push( line );
										log_pos += line.length;
									}
								}
								
								// emit lines to client
								if (lines.length && !socket._pixl_disconnected) {
									socket.emit('log_data', lines);
								}
							} // bytesRead
						} ); // fs.read
					} // log grew
				} ); // fs.fstat
			}, 250 ); // setInterval
		} ); // async.series
	}
	
});
