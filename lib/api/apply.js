// Cronice API Layer - Declarative configuration (apply_config)
// Released under the MIT License

var async = require('async');

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var IdentityToken = require('../identity-token.js');
var Releases = require('../releases.js');

// The properties that a configuration may set on an Event or a Category (see
// docs/ApplyConfig.md and docs/apply-config.schema.json).  Anything else is refused, so
// that a typo in the source fails instead of being ignored.  Cronice sets the others.
var EVENT_KEYS = [
	'id', 'title', 'enabled', 'category', 'target', 'plugin', 'params', 'timing', 'timezone',
	'algo', 'multiplex', 'stagger', 'max_children', 'timeout', 'catch_up', 'detached', 'queue',
	'queue_max', 'chain', 'chain_error', 'chain_params', 'notify_success', 'notify_fail',
	'web_hook', 'cpu_limit', 'cpu_sustain', 'memory_limit', 'memory_sustain', 'log_max_size',
	'retries', 'retry_delay', 'notes', 'identity', 'release', 'isolated'
];
var EVENT_REQUIRED = ['id', 'title', 'enabled', 'category', 'target', 'plugin'];

var CATEGORY_KEYS = [
	'id', 'title', 'description', 'enabled', 'max_children', 'notify_success', 'notify_fail',
	'web_hook', 'cpu_limit', 'cpu_sustain', 'memory_limit', 'memory_sustain', 'log_max_size', 'color'
];
var CATEGORY_REQUIRED = ['id', 'title', 'enabled'];

// the same rules as create_category and update_category
var CATEGORY_RULES = {
	title: [ 'string', /\S/ ],
	description: [ 'string', /.*/ ],
	enabled: [ 'number', /^[1|0]$/ ],
	max_children: [ 'number', /^\d+$/ ],
	notify_success: [ 'string', /^[\w\-\@\.\,\s]*$/ ],
	notify_fail: [ 'string', /^[\w\-\@\.\,\s]*$/ ],
	web_hook: [ 'string', /(^$|https?\:\/\/\S+)$/i ],
	cpu_limit: [ 'number', /^\d+$/ ],
	cpu_sustain: [ 'number', /^\d+$/ ],
	memory_limit: [ 'number', /^\d+$/ ],
	memory_sustain: [ 'number', /^\d+$/ ],
	log_max_size: [ 'number', /^\d+$/ ],
	color: [ 'string', /^\w+$/ ]
};

// Switches are saved as 1 or 0, as the web UI saves them, so that a configuration that
// says true does not differ from an Event that someone switched off and on again.
var SWITCH_KEYS = ['enabled', 'multiplex', 'catch_up', 'detached', 'queue', 'isolated'];

// What Cronice keeps when it replaces a managed object: who created it and when, and the
// permanent chain restriction (see prepareChainData), which nothing may clear.
var KEPT_KEYS = ['created', 'username', 'api_key_id', 'api_title', 'chain_disabled'];

// The name of a source is shown in the web UI and written into each object it manages.
var RE_SOURCE = /^[A-Za-z0-9][\w\-\.\/]{0,99}$/;

// IDs as create_event and create_category save them
var RE_ID = /^[a-z0-9_]+$/;

var stringify = function(value) {
	// null for values nested too deeply to compare (they are refused)
	try { return IdentityToken.stableStringify(value); }
	catch (err) { return null; }
};

module.exports = Class.create({
	
	// Event and Category properties that only apply_config may change on the objects it
	// manages.  Others may still switch them on and off, run their jobs and abort them.
	managedChangeKeys: { id: 1, enabled: 1, abort_jobs: 1, reset_cursor: 1 },
	
	getManagedChangeError: function(type, existing, updates) {
		// update_event and update_category: an error message if the update changes an
		// object that apply_config manages in another way than allowed above.  Unchanged
		// values pass, as the web UI sends some of them with every change.
		if (!existing.managed_by) return '';
		var self = this;
		var changed = Object.keys(updates).filter( function(key) {
			if (Object.prototype.hasOwnProperty.call(self.managedChangeKeys, key)) return false;
			var value = stringify( updates[key] );
			return (value === null) || (value !== stringify(existing[key]));
		} );
		if (!changed.length) return '';
		return "This " + type + " is managed by the configuration source '" + existing.managed_by + "' (apply_config), so it can only be changed there: " +
			changed.join(', ') + ". Here it can only be enabled or disabled" + ((type == 'event') ? ", run, and its jobs aborted." : ".");
	},
	
	getManagedCriteria: function(managed_by) {
		// listFind criteria that match only an object of this owner (falsy: an object that
		// apply_config does not manage), so that a change checked against an object is not
		// saved after apply_config replaced or deleted it.
		return { test: function(value) { return managed_by ? (value === managed_by) : !value; } };
	},
	
	api_apply_config: function(args, callback) {
		// Make the Events (and optionally the Categories) of a configuration source match the
		// complete list given: create, change and delete only the objects of that source.
		var self = this;
		var params = args.params;
		if (!this.requireMaster(args, callback)) return;
		
		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireValidUser(session, user, callback)) return;
			// A plan shows no more than any user can read, so a dry run takes no privilege.
			// Pull request checks can then plan with a key that cannot change anything.
			if ((params.dry_run !== true) && !self.requirePrivilege(user, "apply_config", callback)) return;
			
			// (loadSession took the credentials out of the request)
			var error = self.getApplyRequestError(params);
			if (error) return self.doError('apply', error, callback);
			
			// A configuration decides what its Events run, and with which workload identity.
			// Limits to some Categories or Server Groups cannot hold for that.
			if (self.isChainRestricted(user)) {
				return self.doError('apply', "apply_config cannot be used with category or server group limits.", callback);
			}
			
			args.user = user;
			args.session = session;
			
			// one apply at a time, so a plan is never computed from a state that another changes
			var lock_key = 'cronicle/apply_config';
			self.storage.lock( lock_key, true, function() {
				var done = function(resp) {
					self.storage.unlock( lock_key );
					callback( resp );
				};
				
				self.loadApplyState( function(err, state) {
					if (err) return self.doError('apply', "Failed to read the current configuration: " + err, done);
					
					var result = self.planApplyConfig( args, params, state );
					if (result.errors.length) {
						self.logError('apply', "Configuration from source " + params.source + " refused: " + result.errors.join('; '));
						return done({
							code: 'apply',
							description: "The configuration is invalid (" + result.errors.length + " errors): " + result.errors.join('; '),
							errors: result.errors
						});
					}
					
					var resp = { code: 0, dry_run: !!params.dry_run, plan: result.plan, text: self.getApplyPlanText(result.plan) };
					if (params.dry_run || !result.ops.length) return done(resp);
					
					self.runApplyOps( args, params.source, result.ops, function(err, count) {
						if (err) {
							return done({
								code: 'apply',
								description: "Failed to apply the configuration after " + count + " of " + result.ops.length + " changes: " + err.message,
								plan: result.plan
							});
						}
						done(resp);
					} );
				} );
			} );
		} );
	},
	
	getApplyRequestError: function(params) {
		// the shape of the request, before anything else is read
		var allowed = ['source', 'dry_run', 'events', 'categories'];
		var unknown = Object.keys(params).filter( function(key) { return allowed.indexOf(key) == -1; } );
		if (unknown.length) return "Unknown parameter: " + unknown.join(', ');
		if ((typeof(params.source) != 'string') || !params.source.match(RE_SOURCE)) {
			return "Malformed or missing parameter: source (1 to 100 letters, digits and _ - . /, starting with a letter or digit)";
		}
		if (('dry_run' in params) && (typeof(params.dry_run) != 'boolean')) return "Malformed parameter: dry_run (must be true or false)";
		if (!Tools.isaArray(params.events)) return "Malformed or missing parameter: events (must be an array, empty to delete all events of the source)";
		if (('categories' in params) && !Tools.isaArray(params.categories)) return "Malformed parameter: categories (must be an array)";
		return '';
	},
	
	loadApplyState: function(callback) {
		// everything a plan is computed from
		var self = this;
		var state = {};
		async.eachSeries( ['schedule', 'categories', 'plugins'], function(name, callback) {
			self.storage.listGet( 'global/' + name, 0, 0, function(err, items) {
				if (err && (err.code != 'NoSuchKey')) return callback(err);
				state[name] = items || [];
				callback();
			} );
		},
		function(err) {
			callback( err, state );
		} );
	},
	
	planApplyConfig: function(args, params, state) {
		// Validate the configuration against the current state, and work out the changes.
		// Returns { errors, plan, ops }.
		var self = this;
		var source = params.source;
		var errors = [];
		var ops = [];
		var plan = { source: source, events: { create: [], update: [], delete: [], unchanged: 0 } };
		var manage_categories = ('categories' in params);
		if (manage_categories) plan.categories = { create: [], update: [], delete: [], unchanged: 0 };
		
		var byID = function(items) {
			var map = Object.create(null);
			items.forEach( function(item) { if (item && (typeof(item.id) == 'string')) map[item.id] = item; } );
			return map;
		};
		var old_events = byID( state.schedule );
		var old_cats = byID( state.categories );
		var plugins = byID( state.plugins );
		
		var cats = manage_categories ? this.getApplyObjects('category', params.categories, errors) : [];
		var events = this.getApplyObjects('event', params.events, errors);
		
		// objects of another source, or of none, that the configuration names: a source
		// never takes over an object that it did not create
		var checkOwner = function(type, item, existing) {
			if (!existing || (existing.managed_by === source)) return;
			if (existing.managed_by) {
				errors.push( type + " " + item.id + ": managed by another configuration source: " + existing.managed_by );
			}
			else {
				errors.push( type + " " + item.id + ": already exists without a configuration source, and a source does not take over existing objects. Delete it first, or choose another ID." );
			}
		};
		cats.forEach( function(cat) { checkOwner('category', cat, old_cats[cat.id]); } );
		events.forEach( function(event) { checkOwner('event', event, old_events[event.id]); } );
		
		// what the source had and no longer has
		var new_events = byID( events );
		var new_cats = byID( cats );
		var gone_events = state.schedule.filter( function(event) { return (event.managed_by === source) && !new_events[event.id]; } );
		var gone_cats = !manage_categories ? [] : state.categories.filter( function(cat) { return (cat.managed_by === source) && !new_cats[cat.id]; } );
		
		// the state after the changes
		var final_events = Object.create(null);
		var final_cats = Object.create(null);
		state.schedule.forEach( function(event) { final_events[event.id] = event; } );
		state.categories.forEach( function(cat) { final_cats[cat.id] = cat; } );
		gone_events.forEach( function(event) { delete final_events[event.id]; } );
		gone_cats.forEach( function(cat) { delete final_cats[cat.id]; } );
		events.forEach( function(event) { final_events[event.id] = event; } );
		cats.forEach( function(cat) { final_cats[cat.id] = cat; } );
		
		var active_jobs = Tools.hashValuesToArray( this.getAllActiveJobs(true) );
		gone_events.forEach( function(event) {
			if (active_jobs.some( function(job) { return job.event == event.id; } )) {
				errors.push( "event " + event.id + ": cannot be deleted while it has running jobs" );
			}
		} );
		gone_cats.forEach( function(cat) {
			var users = Object.keys(final_events).filter( function(id) { return final_events[id].category == cat.id; } );
			if (users.length) errors.push( "category " + cat.id + ": cannot be deleted while events use it: " + users.join(', ') );
		} );
		
		// users of jobs with and without an identity after the changes (see getIdentityUsers)
		var identity_users = this.collectIdentityUsers( Tools.hashValuesToArray(final_events), state.plugins );
		
		events.forEach( function(event) {
			var existing = old_events[event.id];
			var label = "event " + event.id + ": ";
			var fail = function(resp) { errors.push( label + resp.description ); };
			
			if (!final_cats[event.category]) errors.push( label + "category not found: " + event.category );
			
			var plugin = plugins[event.plugin];
			if (!plugin) errors.push( label + "plugin not found: " + event.plugin );
			else if (self.requireValidEventParams(event.params, plugin, fail) &&
				self.requireIdentityUser(existing || {}, { identity: event.identity || false, isolated: event.isolated || 0 }, plugin, fail)) {
				// only what changes is checked: a conflict that is already there blocks the jobs, not the apply
				if (!existing || !IdentityToken.isSameIdentity(existing.identity, event.identity) || (existing.plugin !== event.plugin) || (!!existing.isolated !== !!event.isolated)) {
					var conflict = self.getIdentityUserConflict( identity_users, plugin, event );
					if (conflict) errors.push( label + conflict );
				}
			}
			
			['chain', 'chain_error'].forEach( function(key) {
				if (event[key] && !final_events[event[key]]) errors.push( label + key + " event not found: " + event[key] );
			} );
			if (existing && existing.chain_disabled && (event.chain || event.chain_error || Tools.numKeys(event.chain_params || {}))) {
				errors.push( label + "chain reactions are permanently disabled for this event (it was saved by a restricted user), so chain, chain_error and chain_params must be empty" );
			}
			
			// as requireReleaseSource: an unchanged source passes when the feature is off
			if (event.release && !self.releaseConfig && !(existing && (stringify(existing.release) === stringify(event.release)))) {
				errors.push( label + "release sources are not enabled on this server (set releases.base_dir in the configuration)" );
			}
			if (event.release) {
				var other = Object.keys(final_events).filter( function(id) {
					var item = final_events[id];
					return (id != event.id) && item.release && (item.release.slug == event.release.slug) && !Releases.isSameRelease(item.release, event.release);
				} )[0];
				if (other) errors.push( label + "release directory " + event.release.slug + " is already used by event " + other + " with a different repository or asset pattern" );
			}
		} );
		
		if (errors.length) return { errors: errors, plan: plan, ops: [] };
		
		// the objects to save, and the changes
		var now = Tools.timeNow(true);
		var user = args.user;
		var compare = function(type, list, desired, existing) {
			var item = self.getApplyRecord( type, desired, existing, source, user, now );
			if (!existing) {
				list.create.push({ id: desired.id, title: desired.title });
				ops.push({ action: 'create', type: type, item: item });
				return;
			}
			var keys = Object.keys( Tools.mergeHashes(existing, item) ).filter( function(key) {
				return (key != 'modified') && (stringify(existing[key]) !== stringify(item[key]));
			} ).sort();
			if (!keys.length) { list.unchanged++; return; }
			var change = { id: desired.id, title: desired.title, changes: keys };
			list.update.push( change );
			ops.push({ action: 'update', type: type, item: item });
		};
		
		cats.forEach( function(cat) { compare( 'category', plan.categories, cat, old_cats[cat.id] ); } );
		events.forEach( function(event) { compare( 'event', plan.events, event, old_events[event.id] ); } );
		gone_events.forEach( function(event) {
			plan.events.delete.push({ id: event.id, title: event.title });
			ops.push({ action: 'delete', type: 'event', item: event });
		} );
		gone_cats.forEach( function(cat) {
			plan.categories.delete.push({ id: cat.id, title: cat.title });
			ops.push({ action: 'delete', type: 'category', item: cat });
		} );
		
		// Categories first, as Events need theirs, and they go last, once no Event uses them.
		var order = { 'category/create': 0, 'category/update': 1, 'event/create': 2, 'event/update': 3, 'event/delete': 4, 'category/delete': 5 };
		ops = ops.map( function(op, idx) { op.idx = idx; return op; } ).sort( function(a, b) {
			return (order[a.type + '/' + a.action] - order[b.type + '/' + b.action]) || (a.idx - b.idx);
		} );
		
		return { errors: errors, plan: plan, ops: ops };
	},
	
	getApplyObjects: function(type, items, errors) {
		// Validate and normalize the objects of the configuration that do not depend on the
		// state: known properties only, the required ones, and the rules of the API.
		var self = this;
		var keys = (type == 'event') ? EVENT_KEYS : CATEGORY_KEYS;
		var required = (type == 'event') ? EVENT_REQUIRED : CATEGORY_REQUIRED;
		var seen = Object.create(null);
		var objects = [];
		
		items.forEach( function(item, idx) {
			var label = type + " " + ((item && (typeof(item.id) == 'string')) ? item.id : '#' + (idx + 1)) + ": ";
			var fail = function(resp) { errors.push( label + resp.description ); };
			if (!Tools.isaHash(item)) return errors.push( label + "must be an object" );
			
			var unknown = Object.keys(item).filter( function(key) { return keys.indexOf(key) == -1; } );
			if (unknown.length) return errors.push( label + "unknown properties: " + unknown.join(', ') );
			var missing = required.filter( function(key) { return !(key in item); } );
			if (missing.length) return errors.push( label + "missing properties: " + missing.join(', ') );
			if ((typeof(item.id) != 'string') || !item.id.match(RE_ID)) {
				return errors.push( label + "malformed id (lowercase letters, digits and underscores)" );
			}
			if (seen[item.id]) return errors.push( label + "listed more than once" );
			seen[item.id] = true;
			
			// nested values are compared by their JSON (see stableStringify)
			if (stringify(item) === null) return errors.push( label + "nested too deeply" );
			
			var obj = Tools.copyHash( item, true );
			SWITCH_KEYS.forEach( function(key) {
				if (typeof(obj[key]) == 'boolean') obj[key] = obj[key] ? 1 : 0;
			} );
			
			if (type == 'category') {
				if (!self.validateOptionalParams(obj, CATEGORY_RULES, fail)) return;
				if (obj.title.match(/[<>]/) || (obj.description && obj.description.match(/[<>]/))) {
					return errors.push( label + "title and description cannot contain HTML metacharacters" );
				}
				if (!('max_children' in obj)) obj.max_children = 0;
			}
			else {
				if (!self.requireValidEventData(obj, fail)) return;
				if (('params' in obj) && !Tools.isaHash(obj.params)) return errors.push( label + "params must be an object" );
				if (('chain_params' in obj) && !Tools.isaHash(obj.chain_params)) return errors.push( label + "chain_params must be an object" );
				
				// the defaults of create_event
				if (!obj.max_children) obj.max_children = 0;
				if (!obj.timeout) obj.timeout = 0;
				if (!obj.timezone) obj.timezone = self.tz;
				if (!obj.params) obj.params = {};
				if (!obj.identity) delete obj.identity;
				if (!obj.release) delete obj.release;
			}
			objects.push( obj );
		} );
		
		return objects;
	},
	
	getApplyRecord: function(type, desired, existing, source, user, now) {
		// The object to save: the configuration, what Cronice keeps of the existing object,
		// and the owner.
		var item = Tools.copyHash( desired, true );
		if (existing) {
			KEPT_KEYS.forEach( function(key) { if (key in existing) item[key] = existing[key]; } );
			item.modified = existing.modified;
		}
		else {
			item.created = item.modified = now;
			if (user.key) {
				// Attribute the object to a non-secret key ID, never the bearer token.
				item.api_key_id = user.id;
				item.api_title = user.title;
			}
			else item.username = user.username;
		}
		item.managed_by = source;
		
		if (type == 'event') {
			// Whoever may apply the configuration sets the workload identities, so the chain
			// reactions it sets count as set by an administrator (see chainReaction).
			var approved = {};
			['chain', 'chain_error'].forEach( function(key) { if (item[key]) approved[key] = item[key]; } );
			item.chain_admin = approved;
		}
		return item;
	},
	
	runApplyOps: function(args, source, ops, callback) {
		// Save the changes in order.  Stops at the first that fails, and calls back with
		// the number of changes saved.
		var self = this;
		var count = 0;
		var touched = {};
		
		async.eachSeries( ops, function(op, callback) {
			var item = op.item;
			var list = (op.type == 'event') ? 'global/schedule' : 'global/categories';
			var label = op.type + " " + item.id + ": ";
			var finish = function(err) {
				if (err) return callback( new Error(label + (err.message || err)) );
				count++;
				touched[op.type] = true;
				self.logApplyOp( args, op );
				callback();
			};
			
			if (op.action != 'create') item.modified = Tools.timeNow(true);
			
			if ((op.type == 'event') && (op.action == 'create')) {
				return self.insertNewEvent( item, function(err) {
					if (!err) self.state.cursors[ item.id ] = Tools.normalizeTime( Tools.timeNow(), { sec: 0 } );
					finish(err);
				} );
			}
			if (op.action == 'create') {
				return self.storage.listFind( list, { id: item.id }, function(err, existing) {
					if (existing) return finish( new Error("created by someone else in the meantime") );
					self.storage.listUnshift( list, item, finish );
				} );
			}
			if (op.action == 'update') {
				return self.storage.listFindReplace( list, { id: item.id, managed_by: self.getManagedCriteria(source) }, item, function(err) {
					if (err) return finish( new Error("changed by someone else in the meantime (" + err.message + ")") );
					if ((op.type == 'event') && self.eventQueue[item.id]) {
						if (item.queue) self.checkEventQueues( item.id );
						else self.deleteEventQueues( item.id );
					}
					finish();
				} );
			}
			
			// delete (checked again, as jobs may have started and events changed since the plan)
			var remove = function() {
				self.storage.listFindDelete( list, { id: item.id, managed_by: self.getManagedCriteria(source) }, function(err) {
					if (err) return finish(err);
					if (op.type == 'event') {
						self.storage.expire( 'logs/events/' + item.id, Tools.timeNow(true) + 86400 );
						delete self.state.cursors[ item.id ];
						if (self.state.robins) delete self.state.robins[ item.id ];
						if (self.state.jobCodes) delete self.state.jobCodes[ item.id ];
						if (self.eventQueue[item.id]) self.deleteEventQueues( item.id );
					}
					finish();
				} );
			};
			if (op.type == 'category') {
				return self.storage.listFind( 'global/schedule', { category: item.id }, function(err, event) {
					if (event) return finish( new Error("cannot be deleted while events use it: " + event.id) );
					remove();
				} );
			}
			if (Tools.hashValuesToArray( self.getAllActiveJobs(true) ).some( function(job) { return job.event == item.id; } )) {
				return finish( new Error("cannot be deleted while it has running jobs") );
			}
			remove();
		},
		function(err) {
			if (touched.category) self.updateClientData( 'categories' );
			if (touched.event) {
				self.updateClientData( 'schedule' );
				self.authSocketEmit( 'update', { state: self.state } );
			}
			callback( err || null, count );
		} );
	},
	
	logApplyOp: function(args, op) {
		// the same transaction and activity records as the API calls that change one object
		var item = op.item;
		var prefix = (op.type == 'event') ? 'event_' : 'cat_';
		var key = (op.type == 'event') ? 'event' : 'cat';
		var data = {};
		data[key] = item;
		this.logDebug(6, "apply_config: " + op.action + " " + op.type + ": " + item.id + " (" + item.title + ")");
		this.logTransaction( prefix + op.action, item.title, this.getClientInfo(args, data) );
		this.logActivity( prefix + op.action, data, args );
	},
	
	getApplyPlanText: function(plan) {
		// the plan as text, for a pull request comment or a terminal
		var lines = [];
		var add = function(type, list) {
			if (!list) return;
			list.create.forEach( function(item) { lines.push( "+ " + type + " " + item.id + " (" + item.title + ")" ); } );
			list.update.forEach( function(item) {
				lines.push( "~ " + type + " " + item.id + " (" + item.title + "): " + item.changes.join(', ') );
			} );
			list.delete.forEach( function(item) { lines.push( "- " + type + " " + item.id + " (" + item.title + ")" ); } );
		};
		var count = function(key) {
			return plan.events[key].length + (plan.categories ? plan.categories[key].length : 0);
		};
		var unchanged = plan.events.unchanged + (plan.categories ? plan.categories.unchanged : 0);
		add( 'category', plan.categories );
		add( 'event', plan.events );
		lines.unshift( "Source " + plan.source + ": " + count('create') + " to create, " + count('update') + " to change, " +
			count('delete') + " to delete, " + unchanged + " unchanged." );
		return lines.join("\n") + "\n";
	}

} );

module.exports.EVENT_KEYS = EVENT_KEYS;
module.exports.CATEGORY_KEYS = CATEGORY_KEYS;
