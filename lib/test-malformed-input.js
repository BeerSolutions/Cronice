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
