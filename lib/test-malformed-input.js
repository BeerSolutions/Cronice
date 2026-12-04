// Malformed input tests: values from requests, job output or saved Events that would
// crash the master.  listFind treats any criteria value with a test property as a
// matcher and calls it, so such values must be strings before they reach a lookup,
// and deeply nested job output would overflow the stack when the job is serialized.
// Exported as a factory, because these tests need the running unit test server.

var async = require('async');
var fs = require('fs');
var os = require('os');
var path = require('path');
var Tools = require('pixl-tools');
var moment = require('moment-timezone');

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

	var MATCHER = { test: 1, length: 1 };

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

	var checkAlive = function(test, label) {
		var c = ctx();
		test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running (" + label + ")" );
	};

	var shellEvent = function(id, output) {
		// an Event whose job prints the given Plugin output
		return {
			id: id, title: 'Malformed Input Test ' + id, enabled: 1, category: 'general',
			target: 'maingrp', plugin: 'shellplug', timing: false,
			params: { annotate: 0, json: 1, script: "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify(output) + "'\n" }
		};
	};

	return [

		function testUnauthenticatedMalformedValues(test) {
			// values are checked before the session is, so a request without one must be refused
			// cleanly when a value does not convert to a string (an object whose own toString or
			// valueOf is not a function), or is not the type the check expects
			var c = ctx();
			var cases = [];
			[ { toString: 1 }, { valueOf: 1 }, [ 1 ], null ].forEach( function(value) {
				cases.push( [ 'app/create_server_group', { title: 'Group', regexp: '.+', max_jobs: value } ] );
				cases.push( [ 'app/update_server_group', { id: 'maingrp', max_jobs: value } ] );
			} );
			cases.push(
				[ 'app/update_server_group', { id: { toString: 1 } } ],
				// an array converts to a string by converting each of its elements
				[ 'app/update_server_group', { id: [ { toString: 1 } ] } ],
				[ 'app/check_user_exists', { username: [ { toString: 1 } ] } ],
				[ 'user/login', { username: [ { toString: 1 } ], password: 'x' } ],
				[ 'app/create_server_group', { title: 1, regexp: '.+' } ],
				[ 'app/update_server_group', { id: 'maingrp', title: 1 } ],
				[ 'app/get_schedule', { session_id: { toString: 1 } } ],
				[ 'app/add_server', { hostname: 1 } ],
				[ 'app/remove_server', { hostname: 1 } ],
				[ 'app/create_api_key', { title: 1, key: 'abc', active: 1 } ],
				[ 'app/update_api_key', { id: 'abc', description: 1 } ],
				[ 'app/create_category', { title: 1, max_children: 0 } ],
				[ 'app/update_category', { id: 'general', title: 1 } ],
				[ 'app/create_plugin', { title: 'Plugin', command: 1 } ],
				[ 'app/update_plugin', { id: 'shellplug', title: 1 } ],
				// Plugin params are checked before the session too
				[ 'app/create_plugin', { title: 'Plugin', command: 'bin/shell-plugin.js', params: [ null ] } ],
				[ 'app/update_plugin', { id: 'shellplug', params: [ null ] } ],
				[ 'app/check_user_exists', { username: { toString: 1 } } ],
				[ 'user/login', { username: { toString: 1 }, password: 'x' } ],
				[ 'user/create', { username: { toString: 1 } } ],
				[ 'user/admin_create', { username: { toString: 1 } } ],
				[ 'user/admin_update', { username: { toString: 1 } } ],
				[ 'user/admin_delete', { username: { toString: 1 } } ],
				// a session ID that is not a string is no session at all, which this call answers without a user
				[ 'user/resume_session', { session_id: { toString: 1 } }, true ]
			);

			async.eachSeries( cases, function(item, callback) {
				var label = item[0] + ' ' + JSON.stringify(item[1]);
				c.request.json( c.api_url + '/' + item[0], item[1], function(err, resp, data) {
					var refused = data && (item[2] ? ((data.code == 0) && !data.user) : (data.code != 0));
					test.ok( !err && refused, "Refused: " + label + ": " + (data && data.description) );
					checkAlive( test, label );
					c.request.json( c.api_url + '/app/ping', {}, function(err, resp, data) {
						test.ok( !err && data && (data.code == 0), "Master answers after " + label );
						callback();
					} );
				} );
			},
			function() {
				test.done();
			} );
		},

		function testRequiredParameterArray(test) {
			// a required parameter is a single value, so an array is refused even when its
			// elements are strings that would pass the check once joined
			api( 'update_server_group', { id: [ 'maingrp' ], title: 'Changed' }, function(err, data) {
				test.ok( data.code && data.description.match(/Malformed parameter: id/), "Array ID is refused: " + data.description );

				ctx().storage.listFind( 'global/server_groups', { id: 'maingrp' }, function(err, group) {
					test.ok( group && (group.title != 'Changed'), "Server group is unchanged" );
					test.done();
				} );
			} );
		},

		function testUserSessionMalformedValues(test) {
			// a user without any privileges may still call these: the account calls before their
			// own checks (user/update saves the other values, and user/login converts salt), and
			// the list calls convert offset and limit with parseInt
			var c = ctx();
			var call = function(name, params, callback) {
				c.request.json( c.api_url + '/' + name, params, function(err, resp, data) {
					callback( err, data || {} );
				} );
			};
			var login = function(callback) {
				call( 'user/login', { username: 'unitmalformed', password: 'unitpw' }, function(err, data) {
					test.ok( data.code == 0, "Plain user logs in: " + (data.description || 'ok') );
					callback( data.session_id );
				} );
			};
			var cases = [];
			[ 'username', 'old_password', 'new_password', 'email', 'full_name', 'icon', 'salt' ].forEach( function(key) {
				[ { toString: 1 }, [ { toString: 1 } ] ].forEach( function(value) {
					var params = { username: 'unitmalformed', old_password: 'unitpw' };
					params[key] = value;
					cases.push( [ 'user/update', params ] );
				} );
			} );
			[ 'username', 'password' ].forEach( function(key) {
				var params = { username: 'unitmalformed', password: 'unitpw' };
				params[key] = { toString: 1 };
				cases.push( [ 'user/delete', params ] );
			} );
			[ 'get_schedule', 'get_event_history', 'get_history', 'get_categories', 'get_plugins', 'get_activity' ].forEach( function(name) {
				[ 'offset', 'limit' ].forEach( function(key) {
					[ { toString: 1 }, [ { toString: 1 } ], true ].forEach( function(value) {
						var params = { id: 'unitmalformed' };
						params[key] = value;
						cases.push( [ 'app/' + name, params ] );
					} );
				} );
			} );

			call( 'user/admin_create', {
				session_id: c.session_id, username: 'unitmalformed', password: 'unitpw', full_name: 'Plain User',
				email: 'plain@example.com', active: 1, privileges: { admin: 0 }
			}, function(err, data) {
				test.ok( data.code == 0, "Plain user created: " + (data.description || 'ok') );

				login( function(user_session_id) {
					async.eachSeries( cases, function(item, callback) {
						var label = item[0] + ' ' + JSON.stringify(item[1]);
						call( item[0], Tools.mergeHashes( item[1], { session_id: user_session_id } ), function(err, data) {
							test.ok( !err && data.code && data.description.match(/Malformed parameter/), "Refused: " + label + ": " + data.description );
							checkAlive( test, label );
							callback();
						} );
					},
					function() {
						// the refused updates changed nothing, so the password still works
						login( function(user_session_id) {
							call( 'app/get_schedule', { session_id: user_session_id, offset: '0', limit: 1 }, function(err, data) {
								test.ok( data.code == 0, "Paging with a string and a number still works: " + (data.description || 'ok') );
								call( 'app/get_schedule', { session_id: user_session_id, offset: null, limit: null }, function(err, data) {
									test.ok( data.code == 0, "Paging with null means the default page, as before: " + (data.description || 'ok') );
									call( 'user/delete', { session_id: user_session_id, username: 'unitmalformed', password: 'unitpw' }, function(err, data) {
										test.ok( data.code == 0, "Plain user deletes the account: " + (data.description || 'ok') );
										test.done();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testUnauthenticatedSocketMalformedValues(test) {
			// anyone may connect to socket.io and send authenticate before authenticating
			var c = ctx();
			var io = require('socket.io-client');
			var values = [
				null, 'x', 1, [ 'x' ],
				{ token: { toString: 1 } },
				{ token: [ { toString: 1 } ] },
				{ master_hostname: { toString: 1 }, now: 1, token: 'x' },
				{ master_hostname: 'h', now: 1, token: { toString: 1 } },
				{ master_hostname: 'h', now: { toString: 1 }, token: 'x' },
				{ master_hostname: [ 'h' ], now: 1, token: 'x' },
				{ master_hostname: 'h', now: '1', token: 'x' }
			];

			async.eachSeries( values, function(value, callback) {
				var label = JSON.stringify(value);
				var socket = io( c.server.config.get('base_app_url'), { transports: [ 'websocket' ], reconnection: false, forceNew: true } );
				var finish = function(failure) {
					if (!socket) return;
					clearTimeout( timer );
					socket.close();
					socket = null;
					test.ok( failure && (failure.description == "Malformed authentication."), "Refused: " + label + ": " + (failure && failure.description) );
					checkAlive( test, 'authenticate ' + label );
					c.request.json( c.api_url + '/app/ping', {}, function(err, resp, data) {
						test.ok( !err && data && (data.code == 0), "Master answers after authenticate " + label );
						callback();
					} );
				};
				var timer = setTimeout( function() { finish(null); }, 5000 );

				socket.on( 'connect', function() { socket.emit( 'authenticate', value ); } );
				socket.on( 'auth_failure', finish );
				socket.on( 'connect_error', function() { finish(null); } );
			},
			function() {
				test.done();
			} );
		},

		function testSocketMessageFailure(test) {
			// anyone may connect to socket.io and send any event with any value, error included;
			// a handler that throws is logged, and the server keeps running
			var c = ctx();
			var io = require('socket.io-client');
			var original_log_error = c.cronicle.logError;
			var failed = {};
			var socket = io( c.server.config.get('base_app_url'), { transports: [ 'websocket' ], reconnection: false, forceNew: true } );
			
			c.cronicle.logError = function(code, msg) {
				var matches = String(msg).match(/sent a message that failed: (\w+)/);
				if (matches) failed[ matches[1] ] = (failed[ matches[1] ] || 0) + 1;
				return original_log_error.apply( this, arguments );
			};
			var finish = function() {
				c.cronicle.logError = original_log_error;
				socket.close();
				c.request.json( c.api_url + '/app/ping', {}, function(err, resp, data) {
					test.ok( !err && data && (data.code == 0), "Master answers after the socket messages" );
					test.done();
				} );
			};
			
			socket.on( 'connect', function() {
				// a handler of our own on the server side of this socket, which always throws
				c.cronicle.sockets[ socket.id ].on( 'unit_throw', function() { throw new Error("Unit test handler failure"); } );
				socket.emit( 'error', { toString: 1 } );
				socket.emit( 'error', [ { toString: 1 } ] );
				socket.emit( 'error', { message: { toString: 1 } } );
				socket.emit( 'unit_throw', { toString: 1 } );
				
				poll( function() { return failed.unit_throw; }, function() {
					test.ok( failed.unit_throw == 1, "The failing handler is logged: " + JSON.stringify(failed) );
					test.ok( !failed.error, "The error event is logged without failing: " + JSON.stringify(failed) );
					checkAlive( test, 'socket messages' );
					finish();
				} );
			} );
			socket.on( 'connect_error', function(err) {
				test.ok( false, "Socket connects: " + err.message );
				finish();
			} );
		},

		function testMalformedPluginParams(test) {
			// Plugin params become environment variables of the job, and whoever edits or runs an
			// Event may supply them: saved with it, or for one run (also as params/name).  An
			// object or array is refused where it is saved, and a run with one fails at once,
			// also on an Event that queues its runs, as no later attempt could start it.
			var c = ctx();
			var event = shellEvent( 'unitmalformedparams', {} );
			event.queue = 1;
			var malformed = Tools.copyHash( event, true );
			malformed.params.annotate = { toString: 1 };
			var saves = [
				[ 'create_event', malformed, 'annotate' ],
				[ 'update_event', { id: event.id, params: { annotate: [ 1 ] } }, 'annotate' ],
				[ 'update_event', { id: event.id, params: { script: { toString: 1 } } }, 'script' ]
			];
			var runs = [
				[ 'saved', { id: event.id } ],
				[ 'run override', { id: event.id, params: { annotate: { toString: 1 } } } ],
				[ 'run override (params/name)', { id: event.id, 'params/annotate': [ { toString: 1 } ] } ]
			];
			
			async.eachSeries( saves, function(save, callback) {
				api( save[0], save[1], function(err, data) {
					test.ok( data.code && data.description.match(new RegExp('Malformed Plugin parameter: ' + save[2])), "Refused (" + save[0] + " " + save[2] + "): " + data.description );
					if (save[0] != 'create_event') return callback();
					api( 'create_event', event, function(err, data) {
						test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
						callback();
					} );
				} );
			},
			function() {
				c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
					test.ok( saved && (saved.params.annotate === 0) && (typeof(saved.params.script) == 'string'), "Saved params are unchanged" );
					
					// as an older version may have saved it
					c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { params: { annotate: { toString: 1 }, json: 1, script: event.params.script } }, function() {
						async.eachSeries( runs, function(run, callback) {
							api( 'run_event', run[1], function(err, data) {
								test.ok( data.code && data.description.match(/Malformed Plugin parameter: annotate/), "Refused (" + run[0] + "): " + data.description );
								test.ok( !c.cronicle.eventQueue[event.id], "Not queued (" + run[0] + ")" );
								checkAlive( test, run[0] );
								if (run[0] == 'saved') {
									// later runs use a valid saved value, so only the override is malformed
									return c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { params: event.params }, function() { callback(); } );
								}
								callback();
							} );
						},
						function() {
							c.storage.listGet( 'global/event_queue/' + event.id, 0, 0, function(err, items) {
								test.ok( !items || !items.length, "The event queue is empty" );
								api( 'delete_event', { id: event.id }, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testMalformedQueuedRun(test) {
			// A run queued with a malformed Plugin param (such as by an older version) can never
			// start, so it is removed from the queue and the runs behind it start.
			var c = ctx();
			var event = shellEvent( 'unitmalformedqueue', {} );
			event.queue = 1;
			var list_path = 'global/event_queue/' + event.id;
			var original_log_error = c.cronicle.logError;
			var removed = 0;
			
			c.cronicle.logError = function(code, msg) {
				if (String(msg).match(/Removed a job that cannot start from the queue of event: unitmalformedqueue: Malformed Plugin parameter: annotate/)) removed++;
				return original_log_error.apply( this, arguments );
			};
			var finish = function() {
				c.cronicle.logError = original_log_error;
				api( 'delete_event', { id: event.id }, function() { test.done(); } );
			};
			
			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
					var run = c.cronicle.copyEventForJob( saved );
					var poisoned = Tools.copyHash( run, true );
					poisoned.params.annotate = { a: 1 };
					
					c.storage.listPush( list_path, [ poisoned, poisoned, run ], function(err) {
						test.ok( !err, "Runs queued" );
						c.cronicle.eventQueue[event.id] = 3;
						c.cronicle.checkEventQueues( event.id );
						
						poll( function() { return !c.cronicle.eventQueue[event.id]; }, function() {
							test.ok( !c.cronicle.eventQueue[event.id], "Queue count is zero: " + c.cronicle.eventQueue[event.id] );
							test.ok( removed == 2, "Each malformed run is removed and logged: " + removed );
							c.storage.listGet( 'logs/events/' + event.id, 0, 1, function(err, jobs) {
								var job_id = jobs && jobs[0] ? jobs[0].id : '';
								var launched = function(callback) {
									if (job_id) return callback();
									// the valid run may still be running
									var active = Tools.hashValuesToArray( c.cronicle.getAllActiveJobs(true) ).filter( function(job) { return job.event == event.id; } );
									job_id = active.length ? active[0].id : '';
									callback();
								};
								launched( function() {
									test.ok( !!job_id, "The run behind the malformed ones started" );
									waitJobStored( job_id, function(err, job) {
										test.ok( !err && (job.code == 0), "It completed: " + (job ? job.code : err) );
										c.storage.listGet( list_path, 0, 0, function(err, items) {
											test.ok( !items || !items.length, "The event queue is empty" );
											finish();
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testMalformedChainParams(test) {
			// chain_params from the output of a job may hold an object, which fails the chain
			// reaction at once, without queueing it
			var c = ctx();
			var event = shellEvent( 'unitmalformedchain', {} );
			event.queue = 1;
			var original_log_error = c.cronicle.logError;
			var failed = '';
			
			c.cronicle.logError = function(code, msg) {
				if (String(msg).match(/^Failed to launch chain reaction/)) failed = String(msg);
				return original_log_error.apply( this, arguments );
			};
			
			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				c.cronicle.chainReaction( {
					id: 'unitmalformedchainjob', event: event.id, event_title: event.title, code: 0,
					chain_params: { annotate: { a: 1 } }
				}, event.id );
				
				poll( function() { return !!failed; }, function() {
					c.cronicle.logError = original_log_error;
					test.ok( failed.match(/Malformed Plugin parameter: annotate/), "Chain reaction failed: " + failed );
					test.ok( !c.cronicle.eventQueue[event.id], "Not queued" );
					checkAlive( test, 'chain_params' );
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			} );
		},

		function testMalformedJobEventUpdate(test) {
			// a job-driven Event update follows the rule of update_event: params with an object
			// are ignored, the other fields of the update are saved
			var c = ctx();
			var event = shellEvent( 'unitmalformedjobupdate', {} );
			var original_log_error = c.cronicle.logError;
			var ignored = 0;
			var job = function(updates) {
				return { id: 'unitmalformedjobupdatejob', event: event.id, event_title: event.title, plugin: 'shellplug', update_event: updates };
			};
			var waitSaved = function(check, callback, tries) {
				// call back with the saved Event once check() is true for it, or after about 15 seconds
				tries = tries || 0;
				c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
					saved = saved || {};
					if (check(saved) || (tries > 150)) return callback(saved);
					setTimeout( function() { waitSaved(check, callback, tries + 1); }, 100 );
				} );
			};
			
			c.cronicle.logError = function(code, msg) {
				if (String(msg).match(/Ignored the params update from job: unitmalformedjobupdatejob: Malformed Plugin parameter: annotate/)) ignored++;
				return original_log_error.apply( this, arguments );
			};
			
			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				c.cronicle.updateEventFromJob( job({ notes: 'From job', params: { annotate: [ 1 ], json: 1, script: 'echo changed' } }) );
				
				waitSaved( function(saved) { return saved.notes == 'From job'; }, function(saved) {
					test.ok( ignored == 1, "Malformed params update is logged: " + ignored );
					test.ok( saved.params && (saved.params.annotate === 0) && (saved.params.script == event.params.script), "Saved params are unchanged" );
					test.ok( saved.notes == 'From job', "Other fields of the update are saved" );
					
					// a valid params update is saved
					c.cronicle.updateEventFromJob( job({ params: { annotate: 1, json: 1, script: 'echo changed' } }) );
					waitSaved( function(saved) { return saved.params && (saved.params.script == 'echo changed'); }, function(saved) {
						c.cronicle.logError = original_log_error;
						test.ok( saved.params && (saved.params.annotate === 1) && (saved.params.script == 'echo changed'), "Valid params update is saved" );
						api( 'delete_event', { id: event.id }, function() { test.done(); } );
					} );
				} );
			} );
		},

		function testMalformedJobOutput(test) {
			// a job may print any JSON, and these values are shown and sent as text
			var c = ctx();
			var original_log_error = c.cronicle.logError;
			var ignored = 0;
			var runs = [
				[ 'text values', [
					{ progress: { toString: 1 }, label: [ { toString: 1 } ], html: { title: 'Report', content: { toString: 1 } } },
					{ complete: 1, code: 0, description: { toString: 1 }, notify_success: { toString: 1 } }
				], 0 ],
				[ 'code', [ { complete: 1, code: { toString: 1 }, perf: [ { toString: 1 } ], notify_fail: [ { toString: 1 } ] } ], 1 ]
			];
			
			c.cronicle.logError = function(code, msg) {
				if (String(msg).match(/Ignored malformed values in a job update/)) ignored++;
				return original_log_error.apply( this, arguments );
			};
			
			async.eachSeries( runs, function(run, callback) {
				var event = shellEvent( 'unitmalformedoutput', {} );
				var before = ignored;
				event.notify_fail = 'unit@example.com'; // (the email shows perf)
				event.params.script = "#!/bin/sh\n" + run[1].map( function(output) {
					return "printf '%s\\n' '" + JSON.stringify(output) + "'\n";
				} ).join('');
				
				api( 'create_event', event, function(err, data) {
					test.ok( data.code == 0, "Event created (" + run[0] + "): " + (data.description || 'ok') );
					
					api( 'run_event', { id: event.id }, function(err, data) {
						test.ok( data.code == 0, "Job launched (" + run[0] + "): " + (data.description || 'ok') );
						waitJobStored( data.ids ? data.ids[0] : '', function(err, job) {
							test.ok( !err && (job.code == run[2]), "Job completed with code " + run[2] + " (" + run[0] + "): " + (job ? job.code : err) );
							test.ok( !err && (typeof(job.description) != 'object') && !job.label && !job.html && !Array.isArray(job.perf), "Malformed values are not kept (" + run[0] + ")" );
							test.ok( ignored - before == run[1].length, "Each malformed update is logged (" + run[0] + "): " + (ignored - before) );
							checkAlive( test, run[0] );
							api( 'delete_event', { id: event.id }, function() { callback(); } );
						} );
					} );
				} );
			},
			function() {
				c.cronicle.logError = original_log_error;
				test.done();
			} );
		},

		function testSavedEventJobValues(test) {
			// a job copies only the settings of its Event (see eventJobKeys), and an Event may hold any
			// other value, also under the names of the job's own state and results: when (the time a
			// delayed job starts), abort_reason (added to the description when the job ends), or perf,
			// cpu, mem and log_file_size (in the notification email)
			var c = ctx();
			var saved = {
				when: { toString: 1 }, perf: [ { toString: 1 } ], label: [ { toString: 1 } ],
				abort_reason: { toString: 1 }, special_shutdown: { toString: 1 },
				cpu: { count: 1, total: { toString: 1 }, max: 1, current: { toString: 1 } },
				mem: { count: 1, total: { toString: 1 }, max: 1, current: { toString: 1 } },
				log_file_size: { toString: 1 }, elapsed: { toString: 1 }, time_end: { toString: 1 },
				something_custom: 'not an Event setting'
			};
			var runs = [
				[ 'success', { complete: 1, code: 0 }, 0, 'notify_success' ],
				[ 'failure', { complete: 1, code: 1, description: 'Failed' }, 1, 'notify_fail' ]
			];
			var number = function(value) { return typeof(value) == 'number'; };
			
			async.eachSeries( runs, function(run, callback) {
				var event = Tools.mergeHashes( shellEvent( 'unitsavedjobvalues', run[1] ), saved );
				event[ run[3] ] = 'unit@example.com';
				
				api( 'create_event', event, function(err, data) {
					test.ok( data.code == 0, "Event created (" + run[0] + "): " + (data.description || 'ok') );
					
					api( 'run_event', { id: event.id }, function(err, data) {
						test.ok( data.code == 0, "Job launched (" + run[0] + "): " + (data.description || 'ok') );
						waitJobStored( data.ids ? data.ids[0] : '', function(err, job) {
							test.ok( !err && (job.code == run[2]), "Job completed at once with code " + run[2] + " (" + run[0] + "): " + ((job && job.description) || err || 'ok') );
							test.ok( !err && !job.perf && !job.label && !job.abort_reason && !job.special_shutdown && !job.something_custom, "The values of the Event are not kept (" + run[0] + ")" );
							test.ok( !err && number(job.elapsed) && number(job.time_end) && number(job.log_file_size), "The job has its own results (" + run[0] + ")" );
							test.ok( !err && [ job.cpu, job.mem ].every( function(stats) { return !stats || number(stats.total); } ), "The job has its own resource usage (" + run[0] + ")" );
							checkAlive( test, run[0] );
							api( 'delete_event', { id: event.id }, function() { callback(); } );
						} );
					} );
				} );
			},
			function() { test.done(); } );
		},
		
		function testEventJobKeys(test) {
			// what starts a job (run_event, a chain reaction, a rerun) adds data to the Event it launches,
			// and the job keeps that data and the settings of the Event
			var c = ctx();
			var event = shellEvent( 'unitjobkeys', { complete: 1, code: 0 } );
			event.timeout = 300;
			event.retries = 0;
			event.notes = 'Unit notes';
			event.timezone = 'UTC';
			var added = {
				now: Tools.timeNow(true) - 60, post_data: { value: 1 }, source: 'Chain Reaction (Unit)',
				source_event: 'unitsource', source_job: 'junitsource', chain_data: { value: 42 },
				chain_code: 1, chain_description: 'Unit failure'
			};

			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );

				c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
					c.cronicle.launchOrQueueJob( Tools.mergeHashes( Tools.copyHash(saved, true), added ), function(err, jobs) {
						var job = (jobs && jobs[0]) || {};
						test.ok( !err && job.id, "Job launched: " + (err ? err.message : 'ok') );
						test.ok( Object.keys(added).every( function(key) { return JSON.stringify(job[key]) == JSON.stringify(added[key]); } ), "The job keeps what started it", job );
						test.ok( [ 'category', 'plugin', 'target', 'timeout', 'retries', 'notes', 'timezone' ].every( function(key) { return job[key] === saved[key]; } ), "The job keeps the settings of its Event", job );
						waitJobStored( job.id, function() {
							api( 'delete_event', { id: event.id }, function() { test.done(); } );
						} );
					} );
				} );
			} );
		},

		function testSavedEventStartKeys(test) {
			// what started a job (see jobStartKeys) comes from what starts it, never from the saved Event:
			// the web UI shows the source of a job, and a user who may edit an Event could save any value
			var c = ctx();
			var start = {
				post_data: { value: 1 }, source: 'Chain Reaction <b>saved</b>', source_event: 'unitsaved',
				source_job: '"><b>saved</b>', chain_data: { value: 'saved' }, chain_code: 1, chain_description: 'Saved'
			};
			var start_keys = Object.keys(start);
			var hasStartKey = function(item) {
				return start_keys.filter( function(key) { return key in item; } );
			};

			// a minute of yesterday, which neither the running scheduler nor a catch_up Event reaches
			var epoch = Tools.normalizeTime( Tools.timeNow(true) - 86400, { sec: 0 } );
			var margs = moment.tz( epoch * 1000, c.cronicle.tz );
			var event = Tools.mergeHashes( shellEvent( 'unitstartkeys', { complete: 1, code: 0 } ), start );
			event.timezone = c.cronicle.tz;
			event.timing = {
				years: [ margs.year() ], months: [ margs.month() + 1 ], days: [ margs.date() ],
				hours: [ margs.hour() ], minutes: [ margs.minute() ]
			};
			event.update_event = Tools.mergeHashes( start, { notes: 'Unit update' } );
			var chain_event = shellEvent( 'unitstartkeyschain', { complete: 1, code: 0 } );

			// launches are captured where the job is built, then run as usual
			var original_launch_job = c.cronicle.launchJob;
			var original_time_now = Tools.timeNow;
			var launched = null;
			var launched_id = '';
			c.cronicle.launchJob = function(item, callback) {
				return original_launch_job.call( this, item, function(err, jobs) {
					if ((item.id == launched_id) && launched) launched( err, (jobs && jobs[0]) || {} );
					callback.apply( null, arguments );
				} );
			};
			var expectLaunch = function(label, check, callback, event_id) {
				launched_id = event_id || event.id;
				launched = function(err, job) {
					launched = null;
					test.ok( !err && job.id, "Job launched (" + label + "): " + (err ? err.message : 'ok') );
					check( job );
					waitJobStored( job.id, function() { callback(); } );
				};
			};

			async.series([
				function(callback) {
					api( 'create_event', event, function(err, data) {
						test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
						c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
							test.ok( !hasStartKey(saved).length, "Start values are not saved with the Event", saved );
							test.ok( !hasStartKey(saved.update_event).length && (saved.update_event.notes == 'Unit update'), "Start values are not saved with its job-driven update", saved.update_event );
							callback();
						} );
					} );
				},
				function(callback) {
					api( 'update_event', Tools.mergeHashes( start, { id: event.id, update_event: false } ), function(err, data) {
						test.ok( data.code == 0, "Event updated: " + (data.description || 'ok') );
						c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
							test.ok( !hasStartKey(saved).length, "Start values are not saved with an update", saved );

							// as saved by an older version
							c.storage.listFindUpdate( 'global/schedule', { id: event.id }, start, callback );
						} );
					} );
				},
				function(callback) {
					expectLaunch( 'scheduler', function(job) {
						test.ok( !hasStartKey(job).length, "A scheduled job has no start values", job );
					}, callback );
					c.cronicle.schedulerMinuteTick( Tools.getDateArgs(epoch) );
				},
				function(callback) {
					expectLaunch( 'run_event', function(job) {
						test.ok( /^Manual \(/.test(job.source), "run_event sets the source: " + job.source );
						test.ok( hasStartKey(job).join() == 'source', "run_event sets no other start values", job );
					}, callback );
					api( 'run_event', { id: event.id }, function(err, data) {
						test.ok( data.code == 0, "Event run: " + (data.description || 'ok') );
					} );
				},
				function(callback) {
					expectLaunch( 'chain reaction', function(job) {
						test.ok( (job.source == 'Chain Reaction (Unit Source)') && (job.source_event == event.id) && (job.source_job == 'junitchainsource'), "The chain reaction sets the source", job );
						test.ok( (job.chain_data.value == 'chained') && (job.chain_code === 0) && (job.chain_description === ''), "The chain reaction passes the data of its job", job );
						test.ok( !('post_data' in job), "The chain reaction has no post_data", job );
					}, callback );
					c.cronicle.chainReaction( {
						id: 'junitchainsource', event: event.id, event_title: 'Unit Source', code: 0,
						chain_data: { value: 'chained' }
					}, event.id );
				},
				function(callback) {
					api( 'create_event', chain_event, function(err, data) {
						test.ok( data.code == 0, "Chain target created: " + (data.description || 'ok') );
						
						// a scheduled job that cannot start runs the chain_error Event, which gets the
						// error of the launch, and nothing of the saved Event (the scheduler does this
						// only for the current minute, so the clock stops at the minute of the test)
						c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { target: 'missing.example.com', chain_error: chain_event.id }, function() {
							Tools.timeNow = function() { return epoch; };
							expectLaunch( 'launch failure chain', function(job) {
								Tools.timeNow = original_time_now;
								test.ok( (job.source == 'Chain Reaction (' + event.title + ')') && (job.source_event == event.id) && (job.chain_code == 'job_launch_failure'), "The chain reaction of a launch failure sets the source", job );
								test.ok( !('post_data' in job) && (JSON.stringify(job.chain_data) == '{}'), "The chain reaction of a launch failure has no data of the saved Event", job );
							}, function() {
								c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { target: 'maingrp', chain_error: '' }, callback );
							}, chain_event.id );
							c.cronicle.schedulerMinuteTick( Tools.getDateArgs(epoch) );
						} );
					} );
				},
				function(callback) {
					expectLaunch( 'rerun', function(job) {
						test.ok( job.source == 'Rerun Source', "The rerun keeps the source of its job: " + job.source );
						test.ok( hasStartKey(job).join() == 'source', "The rerun sets no other start values", job );
					}, callback );
					c.cronicle.runJobAgain( {
						id: 'junitrerunsource', event: event.id, params: {}, now: Tools.timeNow(true), source: 'Rerun Source'
					} );
				}
			],
			function() {
				c.cronicle.launchJob = original_launch_job;
				Tools.timeNow = original_time_now;
				checkAlive( test, 'start keys' );
				api( 'delete_event', { id: event.id }, function() {
					api( 'delete_event', { id: chain_event.id }, function() { test.done(); } );
				} );
			} );
		},

		function testEventNow(test) {
			// now is the time a job runs for, which a caller may give for one run, and aborting a job of
			// a catch_up Event rewinds the Event to the minute before it (rewindJob), so it is a number
			var c = ctx();
			var event = shellEvent( 'unitjobnow', {} );
			event.params.script = "#!/bin/sh\nsleep 30\n";
			event.catch_up = 1;
			var job_now = Tools.timeNow(true) - 3600;
			var original_rewind_job = c.cronicle.rewindJob;
			var rewound = [];
			c.cronicle.rewindJob = function(job) {
				var result = original_rewind_job.apply( this, arguments );
				if (job.event == event.id) rewound.push( this.state.cursors[ job.event ] );
				return result;
			};
			var active = function() {
				return Tools.findObjects( Tools.hashValuesToArray(c.cronicle.getAllActiveJobs(true)), { event: event.id } )[0];
			};
			var runAndAbort = function(run, label, check, callback) {
				api( 'run_event', run, function(err, data) {
					test.ok( data.code == 0, "Job launched (" + label + "): " + (data.description || 'ok') );
					var job_id = data.ids ? data.ids[0] : '';
					poll( active, function() {
						var job = active();
						test.ok( job && check(job.now), "Job runs for a time in seconds (" + label + "): " + (job ? job.now : 'no job') );
						api( 'abort_jobs', { event: event.id }, function(err, data) {
							test.ok( (data.code == 0) && (data.count == 1), "Job aborted with a rewind (" + label + "): " + (data.description || data.count) );
							checkAlive( test, label );
							waitJobStored( job_id, function() { callback(); } );
						} );
					} );
				} );
			};
			
			async.eachSeries( [ { toString: 1 }, 1.5, -60 ], function(now, callback) {
				api( 'create_event', Tools.mergeHashes( event, { now: now } ), function(err, data) {
					test.ok( data.code && data.description.match(/Malformed parameter (type|value): now/), "Refused saved now " + JSON.stringify(now) + ": " + data.description );
					callback();
				} );
			},
			function() {
				api( 'create_event', event, function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					
					async.eachSeries( [ { toString: 1 }, [ 1 ], 1.5 ], function(now, callback) {
						api( 'run_event', { id: event.id, now: now }, function(err, data) {
							test.ok( data.code && data.description.match(/Malformed parameter (type|value): now/), "Refused run override now " + JSON.stringify(now) + ": " + data.description );
							checkAlive( test, 'run override now' );
							callback();
						} );
					},
					function() {
						runAndAbort( { id: event.id, now: job_now }, 'run override', function(now) { return now === job_now; }, function() {
							test.ok( rewound[0] === Tools.normalizeTime( job_now - 60, { sec: 0 } ), "Event rewound to the minute before the job: " + rewound[0] );
							
							// (an Event saved by an older version may hold any value)
							c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { now: { toString: 1 } }, function() {
								runAndAbort( { id: event.id }, 'saved by an older version', Number.isInteger, function() {
									test.ok( (rewound.length == 2) && Number.isInteger(rewound[1]), "Event rewound to a time in seconds: " + rewound[1] );
									c.cronicle.rewindJob = original_rewind_job;
									api( 'delete_event', { id: event.id }, function() { test.done(); } );
								} );
							} );
						} );
					} );
				} );
			} );
		},
		
		function testActiveJobCriteriaObject(test) {
			// update_jobs and abort_jobs compare their parameters with each active job
			var c = ctx();
			var event = shellEvent( 'unitjobcriteria', {} );
			event.params.script = "#!/bin/sh\nsleep 30\n";
			event.retries = 0;
			var active = function() {
				return Tools.findObjects( Tools.hashValuesToArray(c.cronicle.getAllActiveJobs(true)), { event: event.id } ).length > 0;
			};

			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );

				// (whoever runs the Event may give the job any post_data, and params is always an object)
				api( 'run_event', { id: event.id, post_data: { toString: 1 } }, function(err, data) {
					test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
					var job_id = data.ids ? data.ids[0] : '';

					poll( active, function() {
						test.ok( active(), "Job is active" );
						async.eachSeries( [
							[ 'update_jobs', { event: { toString: 1 }, updates: { timeout: 3600 } } ],
							[ 'update_jobs', { event: [ { toString: 1 } ], updates: { timeout: 3600 } } ],
							[ 'abort_jobs', { event: { toString: 1 } } ],
							[ 'abort_jobs', { event: [ { toString: 1 } ] } ]
						], function(item, callback) {
							var label = item[0] + ' ' + JSON.stringify(item[1]);
							api( item[0], item[1], function(err, data) {
								test.ok( data.code && data.description.match(/Malformed parameter: event/), "Refused: " + label + ": " + data.description );
								checkAlive( test, label );
								callback();
							} );
						},
						function() {
							async.eachSeries( [
								[ 'update_jobs', { event: event.id, post_data: 'x', updates: { timeout: 3600 } } ],
								[ 'update_jobs', { event: event.id, params: 1, updates: { timeout: 3600 } } ],
								[ 'abort_jobs', { event: event.id, post_data: 'x' } ],
								[ 'abort_jobs', { event: event.id, post_data: 1 } ],
								[ 'abort_jobs', { event: event.id, params: 'x' } ]
							], function(item, callback) {
								var label = item[0] + ' ' + JSON.stringify(item[1]);
								api( item[0], item[1], function(err, data) {
									test.ok( (data.code == 0) && (data.count == 0), "An object in the job matches nothing: " + label + ": " + (data.description || data.count) );
									checkAlive( test, label );
									callback();
								} );
							},
							function() {
								test.ok( active(), "Job is still active" );
								// (a plain value matches as in v1, where a request may send a number as a string)
								api( 'update_jobs', { event: event.id, retries: '0', updates: { timeout: 3600 } }, function(err, data) {
									test.ok( (data.code == 0) && (data.count == 1), "A string matches an equal number: " + (data.description || data.count) );
									api( 'abort_jobs', { event: event.id }, function(err, data) {
										test.ok( (data.code == 0) && (data.count == 1), "Job aborted by event ID: " + (data.description || data.count) );
										waitJobStored( job_id, function() {
											api( 'delete_event', { id: event.id }, function() { test.done(); } );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testSavedMalformedGroupMaxJobs(test) {
			// a per-server job limit saved without the API counts as unlimited, and does not
			// stop the job launch
			var c = ctx();
			var event = shellEvent( 'unitsavedmaxjobs', { complete: 1, code: 0 } );

			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );

				async.eachSeries( [ { toString: 1 }, { valueOf: 1 } ], function(value, callback) {
					var label = JSON.stringify(value);
					c.storage.listFindUpdate( 'global/server_groups', { id: 'maingrp' }, { max_jobs: value }, function(err) {
						test.ok( !err, "Malformed max_jobs saved directly: " + label );

						api( 'run_event', { id: event.id }, function(err, data) {
							test.ok( data.code == 0, "Job launched with saved max_jobs " + label + ": " + (data.description || 'ok') );
							checkAlive( test, 'saved max_jobs ' + label );
							waitJobStored( data.ids ? data.ids[0] : '', function() { callback(); } );
						} );
					} );
				},
				function() {
					c.storage.listFindUpdate( 'global/server_groups', { id: 'maingrp' }, { max_jobs: 0 }, function() {
						api( 'delete_event', { id: event.id }, function() { test.done(); } );
					} );
				} );
			} );
		},

		function testLookupAPIKeyObject(test) {
			// the API Key comes from the request before any session check
			var c = ctx();
			var params = {
				title: 'Lookup Test Key', key: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', active: '1',
				privileges: { admin: 0 }
			};

			api( 'create_api_key', params, function(err, data) {
				test.ok( data.code == 0, "API Key created: " + (data.description || 'ok') );
				var key_id = data.id;

				c.request.json( c.api_url + '/app/get_schedule', { api_key: Tools.copyHash(MATCHER) }, function(err, resp, data) {
					test.ok( !err && data && (data.code == 'session'), "Object API Key is refused: " + (data && data.description) );
					checkAlive( test, 'api_key' );
					api( 'delete_api_key', { id: key_id }, function() { test.done(); } );
				} );
			} );
		},

		function testLookupEventCriteriaObject(test) {
			// get_event looks the Event up by ID or title straight from the request
			var event = shellEvent( 'unitlookupcriteria', { complete: 1, code: 0 } );

			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );

				async.eachSeries( ['id', 'title'], function(key, callback) {
					var params = {};
					params[key] = Tools.copyHash(MATCHER);
					api( 'get_event', params, function(err, data) {
						test.ok( data.code && data.description.match(key), "Object " + key + " is refused: " + data.description );
						checkAlive( test, key );
						callback();
					} );
				},
				function() {
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			} );
		},

		function testLookupSavedEventValues(test) {
			// update_event looks up the saved Plugin and category when none is supplied,
			// and older versions saved job-driven Event updates unchecked
			var c = ctx();
			var event = shellEvent( 'unitlookupsaved', { complete: 1, code: 0 } );

			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );

				async.eachSeries( ['plugin', 'category'], function(key, callback) {
					var malformed = {};
					malformed[key] = Tools.copyHash(MATCHER);
					c.storage.listFindUpdate( 'global/schedule', { id: event.id }, malformed, function(err) {
						test.ok( !err, "Object " + key + " saved directly" );

						api( 'update_event', { id: event.id, notes: 'Changed' }, function(err, data) {
							test.ok( data.code && data.description.match('Malformed saved parameter: ' + key), "Update without a new " + key + " is refused: " + data.description );
							checkAlive( test, key );

							var repair = { id: event.id };
							repair[key] = event[key];
							api( 'update_event', repair, function(err, data) {
								test.ok( data.code == 0, "Update with a new " + key + " repairs the Event: " + (data.description || 'ok') );
								callback();
							} );
						} );
					} );
				},
				function() {
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			} );
		},

		function testDeepJobOutput(test) {
			// job output is logged, stored and sent to clients, all of which serialize it
			// (a Plugin of its own prints it, since the shell Plugin serializes JSON again)
			var c = ctx();
			var config = c.server.config;
			var allow_updates = config.get('allow_event_updates_from_jobs');
			var dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-unit-') );
			var command = path.join( dir, 'deep-output.sh' );
			var event = shellEvent( 'unitdeepoutput', {} );
			event.notes = 'Unchanged';
			delete event.params;
			fs.writeFileSync( command, [
				"#!/bin/sh",
				"read -r job",
				"deep() {",
				"\ti=0; while [ $i -lt 5000 ]; do printf '{\"update_event\":'; i=$((i+1)); done; printf '{}'",
				"\ti=0; while [ $i -lt 5000 ]; do printf '}'; i=$((i+1)); done",
				"}",
				"printf '{\"chain_data\":'; deep; printf '}\\n'",
				"printf '{\"update_event\":{\"notes\":\"Changed\",\"update_event\":'; deep; printf '}}\\n'",
				"printf '%s\\n' '" + JSON.stringify({ complete: 1, code: 0 }) + "'",
				""
			].join("\n"), { mode: 0o755 } );
			var original_log_error = c.cronicle.logError;
			var ignored = 0;
			
			c.cronicle.logError = function(code, msg) {
				if (String(msg).match(/Ignored a job update nested too deeply/)) ignored++;
				return original_log_error.apply( this, arguments );
			};
			var finish = function() {
				config.set( 'allow_event_updates_from_jobs', allow_updates );
				c.cronicle.logError = original_log_error;
				fs.rmSync( dir, { recursive: true, force: true } );
				api( 'delete_event', { id: event.id }, function() {
					api( 'delete_plugin', { id: event.plugin }, function() { test.done(); } );
				} );
			};
			
			api( 'create_plugin', { title: 'Deep Output', command: command, enabled: 1, params: [] }, function(err, data) {
				test.ok( data.code == 0, "Plugin created: " + (data.description || 'ok') );
				event.plugin = data.id;
				
				api( 'create_event', event, function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					config.set( 'allow_event_updates_from_jobs', true );
					
					api( 'run_event', { id: event.id }, function(err, data) {
						test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
						waitJobStored( data.ids ? data.ids[0] : '', function(err, job) {
							test.ok( !err && (job.code == 0), "Job completed: " + ((job && job.description) || err) );
							test.ok( ignored == 2, "Both nested updates are ignored with a log entry: " + ignored );
							checkAlive( test, 'job output' );
							
							c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
								test.ok( saved && (saved.notes == 'Unchanged') && !saved.update_event, "Event is unchanged" );
								finish();
							} );
						} );
					} );
				} );
			} );
		},

		function testDeepDetachedJobUpdate(test) {
			// a detached job sends its updates through the queue directory, and they are
			// logged at debug level 9 (as in these tests) before they reach handleChildResponse
			// (dispatched the way the queue does it: a parsed file without its action)
			var c = ctx();
			var deep = '{"a":'.repeat(5000) + '{}' + '}'.repeat(5000);
			var task = JSON.parse( '{"action":"detachedJobUpdate","id":"junitdetacheddeep","in_progress":1,"chain_data":' + deep + '}' );
			var original_log_error = c.cronicle.logError;
			var ignored = 0;

			c.cronicle.logError = function(code, msg) {
				if (String(msg).match(/Ignored a detached job update nested too deeply/)) ignored++;
				return original_log_error.apply( this, arguments );
			};
			delete task.action;
			c.cronicle.detachedJobUpdate( task );
			c.cronicle.logError = original_log_error;

			test.ok( ignored == 1, "Deep detached update is ignored with a log entry: " + ignored );
			checkAlive( test, 'detached job update' );
			test.done();
		},

		function testLookupChainFromJob(test) {
			// chain and chain_error come from job output (always allowed) and from saved
			// Events, and the chain reaction looks the target up by them
			var c = ctx();
			var original_log_error = c.cronicle.logError;
			var ignored = 0;
			var runs = [
				[ 'job output chain', { complete: 1, code: 0, chain: MATCHER }, null ],
				[ 'job output chain_error', { complete: 1, code: 1, description: 'Failed', chain_error: MATCHER }, null ],
				[ 'saved chain', { complete: 1, code: 0 }, { chain: MATCHER } ]
			];

			c.cronicle.logError = function(code, msg) {
				if (String(msg).match(/Ignored a malformed chain reaction/)) ignored++;
				return original_log_error.apply( this, arguments );
			};
			var finish = function() {
				c.cronicle.logError = original_log_error;
				test.done();
			};

			async.eachSeries( runs, function(run, callback) {
				var event = shellEvent( 'unitlookupchain', run[1] );
				var before = ignored;

				api( 'create_event', event, function(err, data) {
					test.ok( data.code == 0, "Event created (" + run[0] + "): " + (data.description || 'ok') );

					var launch = function() {
						api( 'run_event', { id: event.id }, function(err, data) {
							test.ok( data.code == 0, "Job launched (" + run[0] + "): " + (data.description || 'ok') );
							waitJobStored( data.ids ? data.ids[0] : '', function(err, job) {
								test.ok( !err && (job.code == run[1].code), "Job completed (" + run[0] + "): " + ((job && job.description) || err || 'ok') );
								poll( function() { return ignored > before; }, function() {
									test.ok( ignored > before, "Chain reaction is ignored with a log entry (" + run[0] + ")" );
									checkAlive( test, run[0] );
									api( 'delete_event', { id: event.id }, function() { callback(); } );
								} );
							} );
						} );
					};

					if (!run[2]) return launch();
					c.storage.listFindUpdate( 'global/schedule', { id: event.id }, Tools.copyHash(run[2], true), function(err) {
						test.ok( !err, "Object chain saved directly" );
						launch();
					} );
				} );
			},
			function() {
				// the scheduler also chains from a saved Event whose launch failed
				var before = ignored;
				c.cronicle.chainReaction( { id: '', event: Tools.copyHash(MATCHER), event_title: 'Launch Failure', code: 'job_launch_failure' }, 'unitlookupchain' );
				test.ok( ignored > before, "Chain reaction from a malformed source is ignored" );
				// whose title comes from the same storage, and may not convert to a string
				c.cronicle.chainReaction( { id: '', event: 'unitlookupchain', event_title: { toString: 1 }, code: 'job_launch_failure' }, Tools.copyHash(MATCHER) );
				test.ok( ignored > before + 1, "Chain reaction with a malformed source title is ignored" );
				checkAlive( test, 'saved source' );
				finish();
			} );
		}

	];
};
