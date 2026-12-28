// Tests for what a client may save in an Event or an account, and for what users who are not
// administrators may see of Plugins, Events, jobs and history.  Exported as a factory, because
// these tests need the running unit test server.

var async = require('async');
var fs = require('fs');
var http = require('http');
var vm = require('vm');
var PixlMail = require('pixl-mail');
var Tools = require('pixl-tools');

// a value that only administrators may see
var SECRET = 'unit-hidden-value';

var PLUGIN = {
	id: 'unitcdplug', title: 'Client Data Plugin', enabled: 1, command: 'bin/shell-plugin.js',
	cwd: process.cwd(), env: { UNIT_SECRET: SECRET },
	params: [
		{ id: 'script', type: 'textarea', title: 'Script', rows: 5, value: '' },
		{ id: 'annotate', type: 'checkbox', title: 'Annotate', value: 0 },
		{ id: 'json', type: 'checkbox', title: 'JSON', value: 0 },
		{ id: 'token', type: 'hidden', title: 'Token', value: SECRET }
	]
};

var EVENT = {
	id: 'unitcdevent', title: 'Client Data Event', enabled: 1, category: 'general', target: 'maingrp',
	plugin: PLUGIN.id, timing: false,
	params: { script: "#!/bin/sh\necho done\n", annotate: 0, json: 0, token: SECRET }
};

// an account that may do everything with Events, but is not an administrator
var KEY = {
	id: 'unitcdkey', key: 'unitcdkeysecret', title: 'Client Data Key', active: 1,
	privileges: { create_events: 1, edit_events: 1, run_events: 1, delete_events: 1, abort_events: 1 }
};

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

	var call = function(name, params, callback) {
		var c = ctx();
		c.request.json( c.api_url + '/' + name, params, function(err, resp, data) {
			callback( err, data || {} );
		} );
	};
	var asAdmin = function(name, params, callback) {
		call( 'app/' + name, Tools.mergeHashes( params, { session_id: ctx().session_id } ), callback );
	};
	var asKey = function(name, params, callback) {
		call( 'app/' + name, Tools.mergeHashes( params, { api_key: KEY.key } ), callback );
	};

	var getEvent = function(id, callback) {
		ctx().storage.listFind( 'global/schedule', { id: id }, function(err, event) { callback( event || {} ); } );
	};

	var waitJobStored = function(job_id, callback, tries) {
		tries = tries || 0;
		ctx().storage.get( 'jobs/' + job_id, function(err, job) {
			if (job && job.complete) return callback(null, job);
			if (tries > 150) return callback( new Error("Job did not complete: " + job_id), {} );
			setTimeout( function() { waitJobStored(job_id, callback, tries + 1); }, 100 );
		} );
	};

	var hasSecret = function(data) { return JSON.stringify(data).indexOf(SECRET) >= 0; };

	var loadPage = function(file) {
		// load a page of the web UI without a browser, and return its methods
		var source = fs.readFileSync( 'htdocs/js/app.js', 'utf8' ) + fs.readFileSync( 'node_modules/pixl-webapp/js/tools.js', 'utf8' );
		var page = null;
		var context = {
			app: { chart_theme_colors: { light: {} } }, Page: {},
			Class: { subclass: function(parent, name, methods) { page = methods; }, add: function() {} }
		};
		context.window = context;
		vm.createContext( context );
		[ 'str_value', 'text_value', 'encode_text' ].forEach( function(name) {
			var start = source.indexOf( 'function ' + name + '(' );
			vm.runInContext( source.substring( start, source.indexOf( '\n}', start ) + 2 ), context );
		} );
		vm.runInContext( 'function encode_entities(text) { return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }\n' +
			'function encode_attrib_entities(text) { return encode_entities(text).replace(/"/g, "&quot;").replace(/\'/g, "&#39;"); }', context );
		vm.runInContext( fs.readFileSync( 'htdocs/js/pages/' + file, 'utf8' ), context );
		return { page: page, context: context };
	};

	return [

		function testClientDataSetup(test) {
			var c = ctx();
			asAdmin( 'create_plugin', Tools.copyHash(PLUGIN, true), function(err, data) {
				test.ok( data.code == 0, "Plugin created: " + (data.description || 'ok') );
				c.storage.listUnshift( 'global/api_keys', Tools.copyHash(KEY, true), function(err) {
					test.ok( !err, "API key created" );
					asAdmin( 'create_event', Tools.copyHash(EVENT, true), function(err, data) {
						test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
						test.done();
					} );
				} );
			} );
		},

		function testEventKeepsOnlyEventKeys(test) {
			// An Event holds only its documented settings.  Other names are ignored, as the web UI
			// sends back everything it got, and the documented ones still work.
			var extra = {
				attachments: ['/unit/file'], update_event: { title: 'Changed' }, command: 'unit', env: { A: 'b' },
				uid: 0, log_file: '/unit/file', username: 'unitother', something_custom: 1
			};
			var check = function(id, title, label, callback) {
				getEvent( id, function(event) {
					test.ok( event.title === title, label + ": documented field is saved: " + event.title );
					Object.keys(extra).forEach( function(key) {
						test.ok( !(key in event) || ((key == 'username') && (event.username != 'unitother')), label + ": not saved: " + key );
					} );
					callback();
				} );
			};
			var event = Tools.mergeHashes( Tools.copyHash(EVENT, true), Tools.mergeHashes( extra, { id: 'unitcdextra', title: 'Extra Created' } ) );
			asKey( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				check( 'unitcdextra', 'Extra Created', 'create_event', function() {
					var cursor = ctx().cronicle.state.cursors.unitcdextra;
					asKey( 'update_event', Tools.mergeHashes( extra, { id: 'unitcdextra', title: 'Extra Updated', reset_cursor: 1700000040, abort_jobs: 1 } ), function(err, data) {
						test.ok( data.code == 0, "Event updated: " + (data.description || 'ok') );
						check( 'unitcdextra', 'Extra Updated', 'update_event', function() {
							getEvent( 'unitcdextra', function(event) {
								test.ok( !('reset_cursor' in event) && !('abort_jobs' in event), "The options of update_event are not saved" );
								test.ok( ctx().cronicle.state.cursors.unitcdextra !== cursor, "reset_cursor still resets the cursor" );
								asAdmin( 'delete_event', { id: 'unitcdextra' }, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testMailHasNoAttachments(test) {
			// The mailer reads attachments from the data of the message.  Neither an Event of an
			// older version nor a job supplies that list, and the message is still sent.
			var c = ctx();
			var original_send = PixlMail.prototype.send;
			var sent = [];
			PixlMail.prototype.send = function(template, args, callback) { sent.push( args ); callback( null, '' ); };
			var emails_sent = c.cronicle.state.stats.emails_sent;
			try {
				c.cronicle.sendEventErrorEmail( {
					id: EVENT.id, title: EVENT.title, notify_fail: 'unit@localhost', attachments: ['/unit/file']
				}, { description: 'Unit failure' } );
			}
			finally { PixlMail.prototype.send = original_send; }
			c.cronicle.state.stats.emails_sent = emails_sent;
			test.ok( (sent.length == 1) && (sent[0].description == 'Unit failure'), "Launch failure message is sent" );
			test.ok( sent[0] && !('attachments' in sent[0]), "Launch failure message has no attachments" );

			// the message about a finished job, whose output named attachments
			sent = [];
			var script = "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify({ attachments: ['/unit/file'], complete: 1, code: 0, description: 'Unit result' }) + "'\n";
			var event = Tools.mergeHashes( EVENT, {
				id: 'unitcdmail', title: 'Mail Event', notify_success: 'unit@localhost', params: { script: script, annotate: 0, json: 1 }
			} );
			PixlMail.prototype.send = function(template, args, callback) { sent.push( args ); callback( null, '' ); };
			asAdmin( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				asAdmin( 'run_event', { id: event.id }, function(err, data) {
					waitJobStored( data.ids ? data.ids[0] : '', function(err) {
						PixlMail.prototype.send = original_send;
						c.cronicle.state.stats.emails_sent = emails_sent;
						test.ok( !err && (sent.length == 1) && (sent[0].description == 'Unit result'), "Job message is sent: " + (err || 'ok') );
						test.ok( sent[0] && !('attachments' in sent[0]), "Job message has no attachments" );
						asAdmin( 'delete_event', { id: event.id }, function() { test.done(); } );
					} );
				} );
			} );
		},

		function testEventUpdateNeedsOption(test) {
			// Only the output of a job updates its Event, and only with allow_event_updates_from_jobs.
			// A job whose access is limited cannot move the Event to another category or target.
			var c = ctx();
			var config = c.server.config;
			var original_allow = config.get('allow_event_updates_from_jobs');
			var event = Tools.mergeHashes( EVENT, { id: 'unitcdupdate', title: 'Update Event', params: {
				script: "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify({ update_event: {
					notes: 'From job', target: 'allgrp', category: 'unitother', something_custom: 1
				} }) + "'\n", annotate: 0, json: 1
			} } );
			var run = function(callback) {
				asAdmin( 'run_event', { id: event.id }, function(err, data) {
					test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
					waitJobStored( data.ids ? data.ids[0] : '', function(err) {
						test.ok( !err, "Job completed: " + (err || 'ok') );
						// the update is saved right after the job
						setTimeout( function() { getEvent( event.id, callback ); }, 250 );
					} );
				} );
			};
			var isMoved = function(saved) { return (saved.target != event.target) || (saved.category != event.category); };

			async.series([
				function(callback) {
					asAdmin( 'create_event', Tools.copyHash(event, true), function(err, data) {
						test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
						// as an older version could save it
						c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { update_event: { notes: 'Saved update' } }, callback );
					} );
				},
				function(callback) {
					config.set( 'allow_event_updates_from_jobs', false );
					run( function(saved) {
						test.ok( !saved.notes && !isMoved(saved), "Without the option, nothing changes: " + saved.notes );
						callback();
					} );
				},
				function(callback) {
					config.set( 'allow_event_updates_from_jobs', true );
					c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { chain_disabled: true }, function() {
						run( function(saved) {
							test.ok( saved.notes == 'From job', "With the option, a limited job updates other settings: " + saved.notes );
							test.ok( !isMoved(saved), "A limited job does not move the Event: " + saved.category + ", " + saved.target );
							test.ok( saved.chain_disabled === true, "The Event stays limited" );
							callback();
						} );
					} );
				},
				function(callback) {
					c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { chain_disabled: false, notes: '' }, function() {
						run( function(saved) {
							test.ok( (saved.notes == 'From job') && (saved.target == 'allgrp') && (saved.category == 'unitother'), "With the option, a job updates its Event" );
							test.ok( !('something_custom' in saved), "Only the settings of an Event are saved" );
							callback();
						} );
					} );
				},
				function(callback) {
					// a limit that the Event got after the job started counts too
					c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { chain_disabled: true, notes: '', target: event.target, category: event.category }, function() {
						c.cronicle.updateEventFromJob( { id: 'junitcdlate', event: event.id, event_title: event.title, plugin: event.plugin, update_event: { notes: 'Late', target: 'allgrp' } } );
						setTimeout( function() {
							getEvent( event.id, function(saved) {
								test.ok( (saved.notes == 'Late') && !isMoved(saved), "A job from before the limit does not move the Event either" );
								callback();
							} );
						}, 250 );
					} );
				}
			],
			function(err) {
				test.ok( !err, "No error: " + (err || 'ok') );
				config.set( 'allow_event_updates_from_jobs', original_allow );
				asAdmin( 'delete_event', { id: event.id }, function() { test.done(); } );
			} );
		},

		function testHistoryFollowsServerGroups(test) {
			// The history of all Events shows an account only the jobs of its Server Groups, also for
			// rows without a target (from older versions, and of deleted jobs)
			var api = new (require('./api.js'))();
			var rows = [
				{ id: 'j1', event: 'e1', category: 'general', target: 'okgrp', action: 'job_complete', hostname: 'okhost' },
				{ id: 'j2', event: 'e2', category: 'general', target: 'othergrp', action: 'job_complete', hostname: 'okhost' },
				{ id: 'j3', event: 'e1', category: 'general', action: 'job_complete', hostname: 'otherhost' },
				{ id: 'j4', event: 'e2', category: 'general', action: 'job_delete' },
				{ id: 'j5', event: 'gone', category: 'general', action: 'job_complete', hostname: 'okhost' },
				{ id: 'j6', event: 'gone', category: 'general', action: 'job_complete', hostname: 'otherhost' },
				{ id: 'j7', event: 'constructor', category: 'general', action: 'job_delete' }
			];
			var lookups = 0;
			var privileges = null;
			api.getOIDCConfig = function() { return null; };
			api.requireParams = function() { return true; };
			api.loadSession = function(args, callback) { callback( null, {}, { active: 1, username: 'historyuser', privileges: privileges } ); };
			api.storage = { listGet: function(path, offset, limit, callback) {
				if (path == 'global/schedule') lookups++;
				if (path == 'global/schedule') return callback( null, [ { id: 'e1', target: 'okgrp' }, { id: 'e2', target: 'othergrp' } ] );
				callback( null, Tools.copyHash(rows, true), { length: rows.length } );
			}, listFind: function(path, criteria, callback) {
				callback( null, { id: 'e1', category: 'general', target: 'okgrp' } );
			} };
			[
				{ title: 'Limited account', privileges: { grp_limit: 1, grp_okgrp: 1 }, ids: 'j1,j3,j5' },
				{ title: 'No groups', privileges: { grp_limit: 1 }, ids: '' },
				{ title: 'Unlimited account', privileges: {}, ids: 'j1,j2,j3,j4,j5,j6,j7' },
				{ title: 'Administrator', privileges: { admin: 1, grp_limit: 1 }, ids: 'j1,j2,j3,j4,j5,j6,j7' }
			].forEach( function(item) {
				privileges = item.privileges;
				var args = { params: {}, query: {}, server_groups: [ { id: 'okgrp', regexp: '^okhost$' }, { id: 'othergrp', regexp: '^otherhost$' } ] };
				api.api_get_history( args, function(data) {
					var ids = (data.rows || []).map( function(row) { return row.id; } ).join();
					test.ok( (data.code === 0) && (ids === item.ids), item.title + ": sees its rows only: " + ids );
				} );
			} );
			test.ok( lookups == 2, "Only limited accounts need the targets of the Events: " + lookups );

			// the Event is in the group of the account now, but not all of its jobs ran there
			privileges = { grp_limit: 1, grp_okgrp: 1 };
			rows = [ rows[0], { id: 'j8', event: 'e1', category: 'general', target: 'othergrp', hostname: 'otherhost' }, rows[2] ];
			api.api_get_event_history( { params: { id: 'e1' }, query: {}, server_groups: [] }, function(data) {
				var ids = (data.rows || []).map( function(row) { return row.id; } ).join();
				test.ok( ids === 'j1,j3', "History of one Event: sees its rows only: " + ids );
			} );
			test.done();
		},

		function testPluginSecretsOnlyForAdmins(test) {
			// Hidden params and the environment of a Plugin are in no response for others, and in no
			// web hook, whose URL the Event sets.  Administrators and the job itself get them.
			var c = ctx();
			var hooks = [];
			var server = http.createServer( function(req, res) {
				var body = '';
				req.on( 'data', function(chunk) { body += chunk; } );
				req.on( 'end', function() { hooks.push( JSON.parse(body) ); res.end('{}'); } );
			} );
			var check = function(name, params, callback) {
				asKey( name, params, function(err, data) {
					test.ok( data.code == 0, name + ": " + (data.description || 'ok') );
					test.ok( !hasSecret(data), name + ": nothing hidden for a user" );
					asAdmin( name, params, function(err, admin_data) {
						test.ok( hasSecret(admin_data), name + ": complete for an administrator" );
						callback( data );
					} );
				} );
			};

			server.listen( 0, '127.0.0.1', function() {
				var url = 'http://127.0.0.1:' + server.address().port + '/hook';
				var script = "#!/bin/sh\n[ ${#UNIT_SECRET} -eq " + SECRET.length + " ] && [ ${#TOKEN} -eq " + SECRET.length + " ] || exit 1\nsleep 1\n";
				var job_id = '';
				async.series([
					function(callback) {
						asAdmin( 'update_event', { id: EVENT.id, web_hook: url, params: Tools.mergeHashes( EVENT.params, { script: script } ) }, function(err, data) {
							test.ok( data.code == 0, "Web hook set: " + (data.description || 'ok') );
							callback();
						} );
					},
					function(callback) {
						check( 'get_plugins', {}, function(data) {
							var plugin = Tools.findObject( data.rows, { id: PLUGIN.id } ) || {};
							test.ok( !('command' in plugin) && !('cwd' in plugin) && !('env' in plugin), "get_plugins: no command or environment" );
							test.ok( plugin.params && (plugin.params.length == 4) && (plugin.params[3].id == 'token'), "get_plugins: the editor gets the list of params" );
							callback();
						} );
					},
					function(callback) { check( 'get_schedule', {}, function() { callback(); } ); },
					function(callback) {
						check( 'get_event', { id: EVENT.id }, function(data) {
							test.ok( data.event && (data.event.params.script == script), "get_event: visible params stay" );
							callback();
						} );
					},
					function(callback) {
						asKey( 'run_event', { id: EVENT.id }, function(err, data) {
							test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
							job_id = data.ids ? data.ids[0] : '';
							callback();
						} );
					},
					function(callback) {
						check( 'get_job_status', { id: job_id }, function(data) {
							test.ok( data.job && !('command' in data.job) && !('env' in data.job), "get_job_status: no command or environment" );
							callback();
						} );
					},
					function(callback) {
						var user = { username: 'unitcd', privileges: KEY.privileges };
						var jobs = c.cronicle.getAllActiveJobs(true);
						test.ok( hasSecret(jobs), "The running job has the hidden values" );
						test.ok( !hasSecret( c.cronicle.filterActiveJobsForUser( {}, user, jobs ) ), "Live job updates hold nothing hidden" );

						// what a browser and a server of the cluster get when the lists change
						var original_sockets = c.cronicle.sockets;
						var received = {};
						var socket = function(name, props) {
							return Tools.mergeHashes( { _pixl_auth: true, emit: function(key, data) { received[name] = data; } }, props );
						};
						c.cronicle.sockets = {
							user: socket( 'user', { _pixl_user: user } ),
							admin: socket( 'admin', { _pixl_user: { username: 'unitcdadmin', privileges: { admin: 1 } } } ),
							master: socket( 'master', { _pixl_master: true } )
						};
						try { c.cronicle.authSocketEmit( 'update', { plugins: [ PLUGIN ] } ); }
						finally { c.cronicle.sockets = original_sockets; }
						test.ok( received.user && (received.user.plugins.length == 1) && !hasSecret(received.user), "Live Plugin updates hold nothing hidden" );
						test.ok( hasSecret(received.admin) && hasSecret(received.master), "Administrators and servers get complete Plugins" );
						callback();
					},
					function(callback) {
						waitJobStored( job_id, function(err, job) {
							test.ok( !err && (job.code == 0), "Job completed: " + (err || job.description || 'ok') );
							callback();
						} );
					},
					function(callback) { check( 'get_job_details', { id: job_id }, function() { callback(); } ); },
					function(callback) {
						var tries = 0;
						async.whilst(
							function(callback) { callback( null, (hooks.length < 2) && (tries++ < 50) ); },
							function(callback) { setTimeout( callback, 100 ); },
							callback
						);
					},
					function(callback) {
						var actions = hooks.map( function(hook) { return hook.action; } ).sort().join();
						test.ok( actions == 'job_complete,job_start', "Both web hooks fired: " + actions );
						test.ok( !hasSecret(hooks), "Web hooks hold nothing hidden" );
						hooks.forEach( function(hook) {
							test.ok( !('command' in hook) && !('env' in hook) && !('cwd' in hook), hook.action + ": no command or environment" );
							test.ok( (hook.id == job_id) && (hook.event == EVENT.id) && (hook.params.script == script), hook.action + ": the other data is there" );
						} );
						callback();
					}
				],
				function(err) {
					test.ok( !err, "No error: " + (err || 'ok') );
					server.close();
					test.done();
				} );
			} );
		},

		function testHiddenParamsSurviveUserEdit(test) {
			// The event editor of a user sends back params without the hidden ones, or with values
			// of the user, and neither changes what an administrator saved.
			asKey( 'get_event', { id: EVENT.id }, function(err, data) {
				var event = data.event || { params: {} };
				event.params.script = "#!/bin/sh\necho edited\n";
				event.web_hook = '';
				asKey( 'update_event', event, function(err, data) {
					test.ok( data.code == 0, "User saved the event: " + (data.description || 'ok') );
					getEvent( EVENT.id, function(saved) {
						test.ok( saved.params.script == event.params.script, "The edited param is saved" );
						test.ok( saved.params.token === SECRET, "The hidden param is kept" );
						event.params.token = 'from the user';
						asKey( 'update_event', event, function(err, data) {
							getEvent( EVENT.id, function(saved) {
								test.ok( saved.params.token === SECRET, "A user cannot replace the hidden param" );

								// another Plugin that shows a param of the same name
								var api = ctx().cronicle;
								var updates = { plugin: 'unitother' };
								api.keepHiddenParams( { privileges: {} }, saved, updates, { id: 'unitother', params: [ { id: 'token', type: 'text' } ] } );
								test.ok( !hasSecret(updates) && (updates.params.script == saved.params.script), "A change of the Plugin does not show the hidden param" );
								test.done();
							} );
						} );
					} );
				} );
			} );
		},

		function testAccountKeepsOnlyAccountKeys(test) {
			// Users change their own name, e-mail address and password, and nothing else
			var c = ctx();
			var user = { username: 'unitcduser', password: 'unitpw', full_name: 'Plain User', email: 'plain@example.com', active: 1, privileges: { admin: 0 } };
			var login = function(password, callback) {
				call( 'user/login', { username: user.username, password: password }, function(err, data) { callback( data ); } );
			};
			call( 'user/admin_create', Tools.mergeHashes( user, { session_id: c.session_id } ), function(err, data) {
				test.ok( data.code == 0, "User created: " + (data.description || 'ok') );
				login( 'unitpw', function(data) {
					test.ok( data.code == 0, "User logged in: " + (data.description || 'ok') );
					c.storage.get( 'users/' + user.username, function(err, before) {
						call( 'user/update', {
							session_id: data.session_id, username: user.username, old_password: 'unitpw', new_password: 'unitpw2',
							full_name: 'New Name', email: 'new@example.com',
							// none of these is for the user to set
							privileges: { admin: 1 }, active: 0, created: 1, icon: 'unit', oidc: 1, something_custom: 1, key: 'unit', salt: 'unit', password: 'unit'
						}, function(err, data) {
							test.ok( data.code == 0, "User updated the account: " + (data.description || 'ok') );
							c.storage.get( 'users/' + user.username, function(err, saved) {
								test.ok( (saved.full_name == 'New Name') && (saved.email == 'new@example.com'), "Name and address are saved" );
								test.ok( !saved.privileges.admin && (saved.active === before.active) && (saved.created === before.created), "Privileges and state are unchanged" );
								test.ok( ['icon', 'oidc', 'something_custom', 'key', 'old_password', 'new_password', 'session_id'].every( function(key) { return !(key in saved); } ), "Nothing else is saved: " + Object.keys(saved).join() );
								login( 'unitpw2', function(data) {
									test.ok( data.code == 0, "The new password works: " + (data.description || 'ok') );
									call( 'user/admin_delete', { session_id: c.session_id, username: user.username }, function() { test.done(); } );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testPagesEncodeNames(test) {
			// names of accounts and keys are text wherever a page shows them
			var base = loadPage( 'Base.class.js' ).page;
			var name = 'a"b<i>c';
			[
				base.getNiceUsername( name, true ), base.getNiceUsername( { username: name }, true ),
				base.getNiceAPIKey( { key: 'x', id: name, title: name }, true ), base.getNiceUsername( { api_title: name } )
			].forEach( function(html) {
				test.ok( (html.indexOf('<i>c') == -1) && (html.indexOf('a"b') == -1) && (html.indexOf('&lt;i&gt;c') > -1), "Name is encoded: " + html );
			} );
			test.ok( base.getNiceUsername( 'admin', true ).indexOf('username=admin">') > -1, "An ordinary name is unchanged" );
			test.done();
		},

		function testJobTableFilters(test) {
			// a table in the output of a job names only the formatting functions of the page
			var loaded = loadPage( 'JobDetails.class.js' );
			var calls = 0;
			loaded.context.commify = function(value) { return 'nice ' + value; };
			loaded.context.unitOther = function() { calls++; };
			test.ok( loaded.page.getTableFilter('commify')( 5 ) == 'nice 5', "A formatting function works" );
			[ 'unitOther', 'eval', 'constructor', '', null, ['commify'], { name: 'commify' } ].forEach( function(name) {
				test.ok( loaded.page.getTableFilter(name) === null, "Not a formatting function: " + JSON.stringify(name) );
			} );
			test.ok( calls === 0, "No other function is called" );
			test.done();
		},

		function testClientDataCleanup(test) {
			var c = ctx();
			asAdmin( 'delete_event', { id: EVENT.id }, function(err, data) {
				test.ok( data.code == 0, "Event deleted: " + (data.description || 'ok') );
				asAdmin( 'delete_plugin', { id: PLUGIN.id }, function(err, data) {
					test.ok( data.code == 0, "Plugin deleted: " + (data.description || 'ok') );
					c.storage.listFindDelete( 'global/api_keys', { id: KEY.id }, function(err) {
						test.ok( !err, "API key deleted" );
						test.done();
					} );
				} );
			} );
		}
	];
};
