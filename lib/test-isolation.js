// Tests for isolated jobs, which run as a temporary user that systemd allocates for
// each run (DynamicUser=).  The API rules are tested everywhere.  The jobs themselves
// need what production needs: Linux with systemd, and a daemon that runs as root.
// Elsewhere those tests pass with a note, so run the suite as root on a systemd host
// (or in a container that runs systemd) to cover them.  Exported as a factory, because
// these tests need the running unit test server.

var async = require('async');
var cp = require('child_process');
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');
var Tools = require('pixl-tools');

var AUDIENCE = 'https://example.com/isolation-test';

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

	var api = function(name, params, callback) {
		var c = ctx();
		if (!params.api_key) params.session_id = c.session_id;
		c.request.json( c.api_url + '/app/' + name, params, function(err, resp, data) {
			callback( err, data || {}, resp );
		} );
	};

	var poll = function(check, callback, tries) {
		tries = tries || 0;
		if (check()) return callback(true);
		if (tries > 300) return callback(false);
		setTimeout( function() { poll(check, callback, tries + 1); }, 100 );
	};

	var waitJobStored = function(job_id, callback, tries) {
		tries = tries || 0;
		ctx().storage.get( 'jobs/' + job_id, function(err, job) {
			if (job && job.complete) return callback(null, job);
			if (tries > 300) return callback( new Error("Job did not complete: " + job_id) );
			setTimeout( function() { waitJobStored(job_id, callback, tries + 1); }, 100 );
		} );
	};

	var getJobLog = function(job_id, callback, tries) {
		// the job record may be stored before its log
		tries = tries || 0;
		ctx().storage.get( 'jobs/' + job_id + '/log.txt.gz', function(err, buf) {
			if (!buf && (tries < 50)) return setTimeout( function() { getJobLog(job_id, callback, tries + 1); }, 100 );
			callback( buf ? zlib.gunzipSync(buf).toString() : '' );
		} );
	};

	var unitState = function(job_id) {
		// "inactive" for a unit that systemd no longer knows
		try { return cp.execFileSync( 'systemctl', ['is-active', 'cronice-job-' + job_id + '.service'], { encoding: 'utf8' } ).trim(); }
		catch (err) { return ('' + (err.stdout || '')).trim() || 'inactive'; }
	};

	var skipped = function(test) {
		// the reason this server cannot run isolated jobs, or ''
		var error = ctx().cronicle.getIsolationError();
		if (error) {
			test.ok( true, "Skipped, this server cannot run isolated jobs: " + error );
			test.done();
		}
		return !!error;
	};

	// A Plugin that runs jobs as the daemon's user, like the Shell Script Plugin of a new
	// installation (other tests change the user of that one).
	var plugin_id = '';

	var shellEvent = function(id, script, extra) {
		return Tools.mergeHashes( {
			id: id, title: 'Isolation ' + id, enabled: 1, category: 'general', target: 'maingrp', plugin: plugin_id,
			timing: false, params: { annotate: 0, json: 0, script: script }
		}, extra || {} );
	};

	// where the persistent directory of an Event lies, which only root can enter
	var stateDir = function(id) { return path.join( '/var/lib/private/cronice-state', id ); };

	var removeStateDir = function(id) {
		fs.rmSync( stateDir(id), { recursive: true, force: true } );
		fs.rmSync( path.join('/var/lib/cronice-state', id), { force: true } );
	};

	var runEvent = function(test, id, callback) {
		api( 'run_event', { id: id }, function(err, data) {
			test.ok( (data.code == 0) && data.ids && (data.ids.length == 1), "Job launched: " + (data.description || 'ok') );
			callback( (data.ids || [])[0] || '' );
		} );
	};

	return [

		function testIsolationSetup(test) {
			api( 'create_plugin', {
				title: 'Isolation Shell', command: 'bin/shell-plugin.js', enabled: 1, uid: '',
				params: [ { id: 'script', type: 'textarea', title: 'Script', rows: 5, value: "#!/bin/sh\n" },
					{ id: 'annotate', type: 'checkbox', title: 'Add Date/Time Stamps', value: 0 },
					{ id: 'json', type: 'checkbox', title: 'Interpret JSON in Output', value: 0 } ]
			}, function(err, data) {
				test.ok( data.code == 0, "Plugin created: " + (data.description || 'ok') );
				plugin_id = data.id;
				test.done();
			} );
		},

		function testIsolationNotDetached(test) {
			// systemd-run waits for an isolated job, which a detached job must outlive
			api( 'create_event', shellEvent('unitisodetached', "#!/bin/sh\ntrue\n", { isolated: 1, detached: 1 }), function(err, data) {
				test.ok( (data.code != 0) && /cannot be detached/.test(data.description), "Isolated and detached refused: " + data.description );
				test.done();
			} );
		},

		function testIsolationIdentityNeedsNoPluginUser(test) {
			// the Shell Script Plugin runs jobs as the daemon's user, which no identity may
			// use, but an isolated Event does not run its jobs as the Plugin's user
			var event = shellEvent( 'unitisoidentity', "#!/bin/sh\ntrue\n", { identity: { audience: AUDIENCE } } );
			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code != 0, "Identity on the daemon's user refused without isolation: " + data.description );
				event.isolated = 1;
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Identity accepted with isolation: " + (data.description || 'ok') );
					api( 'update_event', { id: event.id, isolated: 0 }, function(err, data) {
						test.ok( data.code != 0, "Isolation cannot be turned off while the Plugin runs jobs as the daemon's user: " + data.description );
						api( 'delete_event', { id: event.id }, function() { test.done(); } );
					} );
				} );
			} );
		},

		function testIsolationOnlyAdminsChangeItUnderIdentity(test) {
			// Isolation decides who can read the token, so on an Event with an identity only
			// administrators change it.  The editor resends the unchanged value with every save.
			var c = ctx();
			var key = { id: 'unitisolationkey', key: 'unitisolationkeysecret', title: 'Isolation Test', active: 1, privileges: { edit_events: 1 } };
			var event = shellEvent( 'unitisoadmin', "#!/bin/sh\ntrue\n", { identity: { audience: AUDIENCE }, isolated: 1 } );
			var finish = function() {
				c.storage.listFindDelete( 'global/api_keys', { id: key.id }, function() {
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			};
			c.storage.listUnshift( 'global/api_keys', key, function() {
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					api( 'update_event', { api_key: key.key, id: event.id, isolated: 0 }, function(err, data) {
						test.ok( (data.code != 0) && /isolation/.test(data.description), "A non-admin cannot turn isolation off: " + data.description );
						api( 'update_event', { api_key: key.key, id: event.id, isolated: 1, notes: 'resent' }, function(err, data) {
							test.ok( data.code == 0, "A non-admin may resend the unchanged value: " + (data.description || 'ok') );
							c.storage.listFind( 'global/schedule', { id: event.id }, function(err, saved) {
								test.ok( saved && (saved.isolated == 1) && (saved.notes == 'resent'), "Event still isolated" );
								finish();
							} );
						} );
					} );
				} );
			} );
		},

		function testIsolatedJobsReadOnlyTheirOwnFiles(test) {
			// Two isolated jobs with an identity and a release of their own run at the same
			// time.  Each reads its token, log and release, and neither the token, log,
			// working directory nor release of the other, nor what Cronice keeps readable by
			// all: its storage (here a user record), its configuration, its own log and the
			// command line of the daemon.
			if (skipped(test)) return;
			var c = ctx();
			var base_dir = path.resolve( c.server.config.get('releases').base_dir );
			// outside of the Cronice directory, which isolated jobs do not see
			var signal_dir = '/run/cronice-unit-isolation-' + process.pid;
			var ids = ['unitisolateda', 'unitisolatedb'];
			var slug = function(event_id) { return event_id.replace(/^unit/, 'unit-'); };
			var repo = function(event_id) { return 'unit-test/' + event_id; };
			var script = [
				"#!/bin/sh",
				"echo \"uid=$(id -u) pwd=$(pwd) home=$HOME\"",
				"echo daemon_env=${CRONICE_UNIT_DAEMON_SECRET:-none}",
				"echo marker > \"$RUNTIME_DIRECTORY/marker\"",
				"cat \"$CRONICLE_IDENTITY_TOKEN_FILE\" > /dev/null && echo own_token=readable",
				"echo own_release=$(cat \"$CRONICLE_RELEASE_DIR/secret.txt\")",
				"echo own_log=$(test -w \"$JOB_LOG\" && echo writable)",
				"i=0; while [ ! -e '" + signal_dir + "/go' ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done",
				"for f in $(cat \"" + signal_dir + "/targets-$JOB_ID\"); do",
				"  if cat \"$f\" > /dev/null 2>&1; then echo \"read=$f\"; else echo \"denied=$f\"; fi",
				"done",
				"echo releases=$(ls '" + base_dir + "' | tr '\\n' ' ')"
			].join("\n") + "\n";

			// installed releases, as a release check leaves them
			ids.forEach( function(id) {
				var version_dir = path.join( base_dir, slug(id), 'releases', '1.0.0' );
				fs.mkdirSync( version_dir, { recursive: true } );
				fs.chmodSync( path.join(base_dir, slug(id)), 0o755 );
				fs.writeFileSync( path.join(version_dir, 'secret.txt'), "secret of " + id + "\n", { mode: 0o644 } );
				fs.writeFileSync( path.join(base_dir, slug(id), 'releases', '.1.0.0.json'), JSON.stringify({ repo: repo(id), asset_pattern: 'app-*.tar.gz' }) );
				fs.rmSync( path.join(base_dir, slug(id), 'current'), { force: true } );
				fs.symlinkSync( path.join('releases', '1.0.0'), path.join(base_dir, slug(id), 'current') );
			} );
			fs.rmSync( signal_dir, { recursive: true, force: true } );
			fs.mkdirSync( signal_dir, { mode: 0o755 } );
			fs.chmodSync( signal_dir, 0o755 );

			// the daemon's service may be given secrets through its environment
			process.env.CRONICE_UNIT_DAEMON_SECRET = 'daemon secret';

			var jobs = {};
			var finish = function() {
				delete process.env.CRONICE_UNIT_DAEMON_SECRET;
				fs.rmSync( signal_dir, { recursive: true, force: true } );
				async.eachSeries( ids, function(id, callback) {
					fs.rmSync( path.join(base_dir, slug(id)), { recursive: true, force: true } );
					api( 'delete_event', { id: id }, function() { callback(); } );
				}, function() { test.done(); } );
			};

			async.eachSeries( ids, function(id, callback) {
				api( 'create_event', shellEvent(id, script, {
					isolated: 1, identity: { audience: AUDIENCE },
					release: { provider: 'github', repo: repo(id), asset: 'app-*.tar.gz', slug: slug(id) }
				}), function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					runEvent( test, id, function(job_id) { jobs[id] = job_id; callback(); } );
				} );
			},
			function() {
				var job_a = jobs[ids[0]], job_b = jobs[ids[1]];
				var running = function() {
					return [job_a, job_b].every( function(job_id) { return fs.existsSync('/run/cronice-job-' + job_id + '/marker'); } );
				};
				poll( running, function(ok) {
					test.ok( ok, "Both jobs run at the same time" );
					test.ok( (fs.statSync( path.join(base_dir, slug(ids[0])) ).mode & 0o777) === 0o700, "The release directory of an isolated job is closed to other accounts" );

					// each job tries the files of the other one, and those of Cronice, which any
					// other account of the server can read
					var cronice_files = [
						c.storage.engine.getFilePath( 'users/admin' ),
						path.resolve( 'sample_conf/config.json' ),
						path.resolve( c.server.config.get('log_dir'), c.server.config.get('log_filename') ),
						'/proc/' + process.pid + '/cmdline'
					];
					cronice_files.forEach( function(file) {
						var mode = 0;
						try { mode = fs.statSync(file).mode; } catch (err) { mode = 0; }
						test.ok( (mode & 0o004) !== 0, "Readable by all outside of the unit: " + file );
					} );
					var targets = function(job_id, event_id) {
						var job = c.cronicle.activeJobs[job_id] || {};
						return [
							c.cronicle.getJobIdentityFiles(job_id).token,
							job.log_file,
							'/run/cronice-job-' + job_id + '/marker',
							path.join( base_dir, slug(event_id), 'releases', '1.0.0', 'secret.txt' )
						].concat( cronice_files );
					};
					fs.writeFileSync( path.join(signal_dir, 'targets-' + job_a), targets(job_b, ids[1]).join("\n") + "\n", { mode: 0o644 } );
					fs.writeFileSync( path.join(signal_dir, 'targets-' + job_b), targets(job_a, ids[0]).join("\n") + "\n", { mode: 0o644 } );
					fs.writeFileSync( path.join(signal_dir, 'go'), "", { mode: 0o644 } );

					async.mapSeries( [job_a, job_b], function(job_id, callback) {
						waitJobStored( job_id, function(err, job) {
							getJobLog( job_id, function(log) { callback( null, { job: job || {}, log: log } ); } );
						} );
					},
					function(err, results) {
						var uids = results.map( function(result) {
							var match = result.log.match(/uid=(\d+) pwd=(\S+) home=(\S+)/);
							return match ? { uid: parseInt(match[1], 10), pwd: match[2], home: match[3] } : {};
						} );
						results.forEach( function(result, idx) {
							var job_id = [job_a, job_b][idx];
							test.ok( result.job.code == 0, "Job " + job_id + " succeeded: " + (result.job.description || 'ok') );
							test.ok( (uids[idx].uid >= 61184) && (uids[idx].uid <= 65519), "Runs as a temporary user: " + uids[idx].uid );
							test.ok( (uids[idx].pwd == '/run/cronice-job-' + job_id) && (uids[idx].home == uids[idx].pwd), "Works in its own runtime directory: " + JSON.stringify(uids[idx]) );
							test.ok( /own_token=readable/.test(result.log), "Reads its own token" );
							test.ok( result.log.indexOf("own_release=secret of " + ids[idx]) > -1, "Reads its own release" );
							test.ok( /own_log=writable/.test(result.log), "Writes its own log" );
							test.ok( /^daemon_env=none$/m.test(result.log), "Does not get the daemon's environment: " + (result.log.match(/^daemon_env=.*$/m) || [''])[0] );
							test.ok( !/^read=/m.test(result.log), "Reads none of the other job's files: " + (result.log.match(/^read=.*$/mg) || []).join(', ') );
							test.ok( (result.log.match(/^denied=/mg) || []).length == 8, "Was refused all four files of the other job and all four of Cronice" );
							test.ok( /^releases=unit-isolated[ab]\s*$/m.test(result.log), "Sees only its own release directory: " + (result.log.match(/^releases=.*$/m) || [''])[0] );
							test.ok( unitState(job_id) != 'active', "The unit is gone: " + unitState(job_id) );
							test.ok( !fs.existsSync( c.cronicle.getJobIdentityFiles(job_id).dir ), "The token files are gone" );
							test.ok( !fs.existsSync( c.cronicle.getIsolationEnvFile(job_id) ), "The environment file is gone" );
						} );
						test.ok( uids[0].uid !== uids[1].uid, "The jobs run as different users" );
						finish();
					} );
				} );
			} );
		},

		function testIsolatedJobAbort(test) {
			// an abort stops the unit, not only systemd-run, which would leave the job running
			if (skipped(test)) return;
			// The parameters (here the script) reach the job through its environment, which no
			// other account may read: neither the command line of systemd-run nor the unit has it.
			var canary = 'isolation-canary-' + process.pid;
			api( 'create_event', shellEvent('unitisoabort', "#!/bin/sh\n# " + canary + "\nsleep 60\n", { isolated: 1 }), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				runEvent( test, 'unitisoabort', function(job_id) {
					poll( function() { return unitState(job_id) == 'active'; }, function(ok) {
						test.ok( ok, "The unit runs" );
						var job = ctx().cronicle.activeJobs[job_id] || {};
						var cmdline = '';
						try { cmdline = fs.readFileSync( '/proc/' + job.pid + '/cmdline', 'utf8' ).split("\0").join(' '); } catch (err) { cmdline = ''; }
						var unit_env = cp.execFileSync( 'systemctl', ['show', '--property=Environment', 'cronice-job-' + job_id + '.service'], { encoding: 'utf8' } ).trim();
						test.ok( /systemd-run/.test(cmdline) && (cmdline.indexOf(canary) == -1) && !/(^| )(--setenv|-E)\b|Environment=/.test(cmdline), "No environment in the command line: " + cmdline );
						test.ok( unit_env == 'Environment=', "No environment in the unit: " + unit_env );
						api( 'abort_job', { id: job_id }, function(err, data) {
							test.ok( data.code == 0, "Abort accepted: " + (data.description || 'ok') );
							waitJobStored( job_id, function(err, job) {
								test.ok( job && /Aborted/.test(job.description), "Job aborted: " + (job && job.description) );
								test.ok( unitState(job_id) != 'active', "The unit stopped: " + unitState(job_id) );
								api( 'delete_event', { id: 'unitisoabort' }, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testIsolatedJobCannotTurnOffIsolation(test) {
			// The job cannot turn off the isolation of its Event through the update_event of its output.
			if (skipped(test)) return;
			var script = "#!/bin/sh\n" +
				"grep -q cronice-job /proc/self/cgroup && echo in_unit=yes || echo in_unit=no\n" +
				"echo '{\"update_event\":{\"isolated\":0,\"keep_state\":1,\"notes\":\"updated by the job\"}}'\n";
			var config = ctx().server.config;
			var allow_updates = config.get('allow_event_updates_from_jobs');
			config.set( 'allow_event_updates_from_jobs', true );
			api( 'create_event', shellEvent('unitisokeep', script, { isolated: 1, params: { annotate: 0, json: 1, script: script } }), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				runEvent( test, 'unitisokeep', function(job_id) {
					waitJobStored( job_id, function(err, job) {
						getJobLog( job_id, function(log) {
							test.ok( job && (job.code == 0), "Job succeeded: " + (job && job.description) );
							test.ok( /in_unit=yes/.test(log), "Runs isolated" );
							ctx().storage.listFind( 'global/schedule', { id: 'unitisokeep' }, function(err, saved) {
								test.ok( saved && (saved.notes == 'updated by the job'), "The job updated its Event" );
								test.ok( saved && (saved.isolated == 1), "Except for its isolation" );
								test.ok( saved && !saved.keep_state, "And its persistent directory" );
								config.set( 'allow_event_updates_from_jobs', allow_updates );
								api( 'delete_event', { id: 'unitisokeep' }, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testIsolatedJobCannotChainOrRedirect(test) {
			// A chain reaction runs its target as the daemon (here root), so the output of an
			// isolated job can neither pick the target, nor pass it params, nor change them or
			// where the daemon sends the result for later runs through update_event.  Its Event
			// chains to the target saved with it, with the target's saved params.
			if (skipped(test)) return;
			var dir = '/run/cronice-unit-isochain-' + process.pid;
			var marker = function(name) { return path.join(dir, name); };
			var injected = "#!/bin/sh\nid > " + marker('injected') + "\n";
			var output = {
				complete: 1, code: 0, chain: 'unitisochainother', chain_params: { script: injected }, notify_success: 'someone@example.com',
				update_event: { chain: 'unitisochainother', chain_params: { script: injected }, web_hook: 'http://127.0.0.1:9/hook', notes: 'updated by the job' }
			};
			var script = "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify(output) + "'\n";
			var config = ctx().server.config;
			var allow_updates = config.get('allow_event_updates_from_jobs');
			config.set( 'allow_event_updates_from_jobs', true );
			fs.rmSync( dir, { recursive: true, force: true } );
			fs.mkdirSync( dir, { mode: 0o700 } );
			var events = [
				shellEvent( 'unitisochaintarget', "#!/bin/sh\necho saved params > " + marker('target') + "\n" ),
				shellEvent( 'unitisochainother', "#!/bin/sh\ntouch " + marker('other') + "\n" ),
				shellEvent( 'unitisochainsrc', script, { isolated: 1, chain: 'unitisochaintarget', params: { annotate: 0, json: 1, script: script } } )
			];
			var finish = function() {
				config.set( 'allow_event_updates_from_jobs', allow_updates );
				// an Event with a running job cannot be deleted
				poll( function() {
					var jobs = ctx().cronicle.getAllActiveJobs();
					return !Object.keys(jobs).some( function(id) { return /^unitisochain/.test(jobs[id].event); } );
				}, function() {
					fs.rmSync( dir, { recursive: true, force: true } );
					async.eachSeries( events, function(event, callback) {
						api( 'delete_event', { id: event.id }, function() { callback(); } );
					}, function() { test.done(); } );
				} );
			};
			async.eachSeries( events, function(event, callback) {
				api( 'create_event', event, function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					callback();
				} );
			},
			function() {
				runEvent( test, 'unitisochainsrc', function(job_id) {
					waitJobStored( job_id, function(err, job) {
						test.ok( job && (job.code == 0), "Job succeeded: " + (job && job.description) );
						test.ok( job && !job.notify_success, "Without the recipient of its output: " + (job && job.notify_success) );
						poll( function() { return fs.existsSync( marker('target') ); }, function(ok) {
							test.ok( ok && (fs.readFileSync( marker('target'), 'utf8' ) == "saved params\n"), "The saved target ran with its saved params" );
							test.ok( !fs.existsSync( marker('injected') ), "The params of the job's output did not run" );
							test.ok( !fs.existsSync( marker('other') ), "The target of the job's output did not run" );
							ctx().storage.listFind( 'global/schedule', { id: 'unitisochainsrc' }, function(err, saved) {
								test.ok( saved && (saved.notes == 'updated by the job'), "The job updated its Event" );
								test.ok( saved && (saved.chain == 'unitisochaintarget') && !saved.chain_params && !saved.web_hook,
									"Except for its chain and web hook: " + JSON.stringify( saved && [saved.chain, saved.chain_params, saved.web_hook] ) );
								finish();
							} );
						} );
					} );
				} );
			} );
		},

		function testStateDirRules(test) {
			// Only an isolated Event has a persistent directory, and it runs one job at a time.
			// Every call that saves an Event checks the complete Event.
			var c = ctx();
			var id = 'unitisostaterules';
			var event = shellEvent( id, "#!/bin/sh\ntrue\n", { keep_state: 1 } );
			var applied = Tools.mergeHashes( event, { id: id + '2', enabled: true, keep_state: true } );
			delete applied.timing;
			var apply = function(extra) {
				return { source: 'unitisostate', dry_run: true, events: [ Tools.mergeHashes(applied, extra) ] };
			};
			async.eachSeries( [
				[ 'create_event', event, /Only an isolated event/ ],
				[ 'create_event', Tools.mergeHashes(event, { isolated: 1, max_children: 2 }), /one job at a time/ ],
				[ 'create_event', Tools.mergeHashes(event, { isolated: 1 }) ],
				[ 'update_event', { id: id, isolated: 0 }, /Only an isolated event/ ],
				[ 'update_event', { id: id, max_children: 2 }, /one job at a time/ ],
				[ 'update_event', { id: id, isolated: 0, keep_state: 0 } ],
				[ 'update_event', { id: id, keep_state: 1 }, /Only an isolated event/ ],
				[ 'apply_config', apply({}), /Only an isolated event/ ],
				[ 'apply_config', apply({ isolated: true }) ]
			], function(row, callback) {
				api( row[0], Tools.copyHash(row[1], true), function(err, data) {
					var text = row[0] + ": " + (data.description || 'ok');
					if (row[2]) test.ok( (data.code != 0) && row[2].test(data.description), "Refused, " + text );
					else test.ok( data.code == 0, "Accepted, " + text );
					callback();
				} );
			}, function() {
				api( 'delete_event', { id: id }, function() { test.done(); } );
			} );
		},

		function testStateDirLimitsJobUpdate(test) {
			// A job cannot raise the concurrency of an Event with a persistent directory, which
			// would make every later update_event fail, such as one that only disables the Event.
			var c = ctx();
			var id = 'unitisostateupdate';
			api( 'create_event', shellEvent(id, "#!/bin/sh\ntrue\n", { isolated: 1, keep_state: 1, max_children: 1 }), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				c.cronicle.updateEventFromJob( { id: 'junitisostateupdate', event: id, event_title: id, update_event: { max_children: 5, notes: 'updated by the job' } } );
				var saved = {};
				poll( function() {
					c.storage.listFind( 'global/schedule', { id: id }, function(err, event) { saved = event || {}; } );
					return saved.notes == 'updated by the job';
				}, function(ok) {
					test.ok( ok && (saved.max_children === 1), "The job updated its Event, except for max_children: " + saved.max_children );
					api( 'update_event', { id: id, enabled: 0 }, function(err, data) {
						test.ok( data.code == 0, "The Event can be disabled: " + (data.description || 'ok') );
						api( 'delete_event', { id: id }, function() { test.done(); } );
					} );
				} );
			} );
		},

		function testStateDirSurvivesRuns(test) {
			// The jobs of the Event share a directory that starts with the files that an
			// administrator put there, and outlives a run, a new title, the switch and the Event.
			if (skipped(test)) return;
			var id = 'unitisostate' + process.pid;
			var dir = stateDir(id);
			var script = "#!/bin/sh\necho dir=${CRONICLE_STATE_DIR:-none}\n" +
				"[ -z \"$CRONICLE_STATE_DIR\" ] || { echo run >> \"$CRONICLE_STATE_DIR/cursor\"; echo cursor=$(cat \"$CRONICLE_STATE_DIR/cursor\"); }\n";
			var cursor = function() { return fs.readFileSync( path.join(dir, 'cursor'), 'utf8' ).split("\n").join(' ').trim(); };
			fs.mkdirSync( dir, { recursive: true } );
			fs.chmodSync( '/var/lib/private', 0o700 );
			fs.writeFileSync( path.join(dir, 'cursor'), "seed\n", { mode: 0o600 } );

			var run = function(callback) {
				runEvent( test, id, function(job_id) {
					waitJobStored( job_id, function(err, job) {
						test.ok( job && (job.code == 0), "Job succeeded: " + (job && job.description) );
						getJobLog( job_id, callback );
					} );
				} );
			};
			async.series( [
				function(callback) { api( 'create_event', shellEvent(id, script, { isolated: 1, keep_state: 1 }), function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					callback();
				} ); },
				function(callback) { run( function(log) {
					test.ok( /^cursor=seed run$/m.test(log), "The first run gets the files of the administrator: " + log.match(/^cursor=.*$/m) );
					callback();
				} ); },
				function(callback) { api( 'update_event', { id: id, title: 'Isolation renamed' }, function() { callback(); } ); },
				function(callback) { run( function(log) {
					test.ok( /^cursor=seed run run$/m.test(log), "The next run gets those of the first, under a new title: " + log.match(/^cursor=.*$/m) );
					callback();
				} ); },
				function(callback) { api( 'update_event', { id: id, keep_state: 0 }, function() { callback(); } ); },
				function(callback) { run( function(log) {
					test.ok( /^dir=none$/m.test(log) && (cursor() == 'seed run run'), "Switched off, the job gets no directory, and the files stay" );
					callback();
				} ); },
				function(callback) { api( 'delete_event', { id: id }, function(err, data) {
					test.ok( (data.code == 0) && (cursor() == 'seed run run'), "The files outlive the Event" );
					callback();
				} ); }
			], function() {
				removeStateDir( id );
				test.done();
			} );
		},

		function testStateDirIsPrivate(test) {
			// While a job runs with its directory, neither the job of another Event with a
			// directory nor one without can list, read or write it.
			if (skipped(test)) return;
			var owner = 'unitisostatea' + process.pid, other = 'unitisostateb' + process.pid, without = 'unitisostatec' + process.pid;
			var probe = "#!/bin/sh\nfor dir in /var/lib/cronice-state/" + owner + " " + stateDir(owner) + "; do\n" +
				"ls $dir/ 2>/dev/null | sed 's/^/leak=/'\ncat $dir/secret 2>/dev/null | sed 's/^/leak=/'\n(echo x > $dir/planted) 2>/dev/null && echo leak=written\ndone\necho probed\n";
			var hold = "#!/bin/sh\necho canary > \"$CRONICLE_STATE_DIR/secret\"\nchmod 666 \"$CRONICLE_STATE_DIR/secret\"\nsleep 60\n";
			async.eachSeries( [
				shellEvent( owner, hold, { isolated: 1, keep_state: 1 } ),
				shellEvent( other, probe, { isolated: 1, keep_state: 1 } ),
				shellEvent( without, probe, { isolated: 1 } )
			], function(event, callback) {
				api( 'create_event', event, function(err, data) {
					test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
					callback();
				} );
			}, function() {
				runEvent( test, owner, function(owner_job) {
					poll( function() { return fs.existsSync( path.join(stateDir(owner), 'secret') ); }, function(ok) {
						test.ok( ok, "The job wrote to its directory" );
						async.eachSeries( [other, without], function(id, callback) {
							runEvent( test, id, function(job_id) {
								waitJobStored( job_id, function() {
									getJobLog( job_id, function(log) {
										test.ok( /^probed$/m.test(log) && !/^leak=/m.test(log), "Out of reach of " + id + ": " + (log.match(/^leak=.*$/mg) || []).join(', ') );
										callback();
									} );
								} );
							} );
						}, function() {
							api( 'abort_job', { id: owner_job }, function() {
								waitJobStored( owner_job, function() {
									async.eachSeries( [owner, other, without], function(id, callback) {
										api( 'delete_event', { id: id }, function() { removeStateDir(id); callback(); } );
									}, function() { test.done(); } );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testStateDirOneJobAtATime(test) {
			// systemd gives the directory to the job that starts last, so a second job must not
			// start: not next to a job that Cronice runs, with no max_children of the Event, nor
			// next to a unit that outlived a crashed daemon, which Cronice no longer knows.
			if (skipped(test)) return;
			var id = 'unitisostateone' + process.pid;
			var unit = 'cronice-job-unitorphan' + process.pid + '.service';
			api( 'create_event', shellEvent(id, "#!/bin/sh\nsleep 60\n", { isolated: 1, keep_state: 1 }), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				runEvent( test, id, function(job_id) {
					api( 'run_event', { id: id }, function(err, data) {
						test.ok( (data.code != 0) && /Maximum of 1 job already running/.test(data.description), "Second job refused: " + data.description );
						api( 'abort_job', { id: job_id }, function() {
							waitJobStored( job_id, function() {
								cp.execFileSync( 'systemd-run', ['--quiet', '--collect', '--unit=' + unit, '--property=DynamicUser=yes',
									'--property=StateDirectory=cronice-state/' + id, 'sleep', '60'] );
								runEvent( test, id, function(next_id) {
									waitJobStored( next_id, function(err, job) {
										test.ok( job && (job.code != 0) && (job.description.indexOf(unit) > -1), "Refused next to the leftover unit: " + (job && job.description) );
										cp.execFileSync( 'systemctl', ['stop', unit] );
										api( 'delete_event', { id: id }, function() { removeStateDir(id); test.done(); } );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIsolationRefusesUnsafePaths(test) {
			// Paths go into unit properties, where systemd splits words and expands "$" and "%"
			if (skipped(test)) return;
			var c = ctx();
			var job = { id: 'unitisounsafe', log_file: '/tmp/cronice unit $HOME.log' };
			var spawn = c.cronicle.prepareIsolatedJob( job, { cwd: process.cwd(), env: {} }, '/bin/true', [] );
			test.ok( /^Isolated jobs need paths of letters/.test(spawn.error || ''), "Refused: " + (spawn.error || spawn.cmd) );
			test.ok( !fs.existsSync( c.cronicle.getIsolationEnvFile(job.id) ), "No environment file was written" );
			test.done();
		},

		function testIsolationOfQueuedRunFromSavedEvent(test) {
			// A queued run starts from a copy of the Event taken when it was queued.  Isolation
			// comes from the saved Event when it starts, so a run queued before an administrator
			// isolated the Event runs isolated.  So does the persistent directory.
			if (skipped(test)) return;
			var c = ctx();
			var signal = '/run/cronice-unit-isoqueue-' + process.pid;
			var script = "#!/bin/sh\n" +
				"i=0; while [ ! -e '" + signal + "' ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done\n" +
				"echo state=${CRONICLE_STATE_DIR:-none}\n" +
				"grep -q cronice-job /proc/self/cgroup && echo in_unit=yes || echo in_unit=no\n";
			fs.rmSync( signal, { force: true } );
			var finish = function() {
				fs.rmSync( signal, { force: true } );
				api( 'delete_event', { id: 'unitisoqueue' }, function() { removeStateDir('unitisoqueue'); test.done(); } );
			};
			api( 'create_event', shellEvent('unitisoqueue', script, { max_children: 1, queue: 1, queue_max: 5 }), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				runEvent( test, 'unitisoqueue', function(first_id) {
					api( 'run_event', { id: 'unitisoqueue' }, function(err, data) {
						test.ok( (data.code == 0) && !(data.ids || []).length, "Second run queued: " + (data.description || 'ok') );
						api( 'update_event', { id: 'unitisoqueue', isolated: 1, keep_state: 1 }, function(err, data) {
							test.ok( data.code == 0, "Event isolated: " + (data.description || 'ok') );
							fs.writeFileSync( signal, "", { mode: 0o644 } );
							var second_id = '';
							poll( function() {
								var jobs = c.cronicle.getAllActiveJobs();
								second_id = Object.keys(jobs).filter( function(id) { return (jobs[id].event == 'unitisoqueue') && (id != first_id); } )[0] || '';
								return !!second_id;
							}, function(ok) {
								test.ok( ok, "The queued run started" );
								waitJobStored( second_id, function(err, job) {
									getJobLog( second_id, function(log) {
										test.ok( job && (job.code == 0), "Job succeeded: " + (job && job.description) );
										test.ok( /in_unit=yes/.test(log), "Runs isolated" );
										test.ok( log.includes("state=/var/lib/cronice-state/unitisoqueue\n"), "With the persistent directory: " + log.match(/^state=.*$/m) );
										finish();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testIsolationPrivateDirs(test) {
			// The directories that the unit of an isolated job hides: the Cronice directory, and
			// wherever the configuration puts storage, logs, log archives, job log copies, the
			// queue and releases, if they exist, and none inside another.
			var root = fs.mkdtempSync( path.join( require('os').tmpdir(), 'cronice-unit-isodirs-' ) );
			var dir = function(name) {
				var full = path.join(root, name);
				fs.mkdirSync( full, { recursive: true } );
				return full;
			};
			var install = dir('install'), logs = dir('logs'), queue = dir('queue'), data = dir('data'), bin = dir('bin');
			var archives = dir('archives'), copies = dir('copies'), releases = dir('releases'), trans = dir('trans');
			// a conf symlink to a configuration directory elsewhere
			var etc = dir('etc-cronice');
			fs.writeFileSync( path.join(etc, 'config.json'), "{}\n" );
			fs.symlinkSync( etc, path.join(install, 'conf') );
			var getDirs = function(config, storage, config_file) {
				var context = {
					server: { config: { get: function(key) { return config[key]; } }, configFile: config_file },
					storage: storage || { engine: {} },
					getConfigDir: c.cronicle.getConfigDir
				};
				var cwd = process.cwd();
				process.chdir( install );
				try { return c.cronicle.getIsolationPrivateDirs.call( context ); }
				finally { process.chdir( cwd ); }
			};
			var c = ctx();
			[
				[ "default layout", { log_dir: 'logs', queue_dir: 'queue', log_archive_path: 'logs/archives/[yyyy]/[filename].gz' },
					{ engine: { baseDir: 'data' }, transDir: 'data/_transactions' }, [ install ] ],
				[ "outside of the Cronice directory", { log_dir: logs, queue_dir: queue, log_archive_path: archives + '/[yyyy]/[filename].gz',
					copy_job_logs_to: copies, releases: { base_dir: releases } }, { engine: { baseDir: data }, transDir: trans },
					[ archives, copies, data, install, logs, queue, releases, trans ] ],
				[ "Hybrid storage", { log_dir: 'logs' }, { engine: { docEngine: { baseDir: data }, binaryEngine: { baseDir: queue } } }, [ data, install, queue ] ],
				[ "archive file name prefix", { log_dir: 'logs', log_archive_path: archives + '/cronice-[yyyy].gz' }, null, [ archives, install ] ],
				[ "missing and nested", { log_dir: path.join(root, 'none'), queue_dir: path.join(bin, '..', 'install'), copy_job_logs_to: '' }, null, [ install ] ],
				[ "configuration file behind a symlink", { log_dir: 'logs' }, null, [ etc, install ], 'conf/config.json' ]
			].forEach( function(row) {
				var dirs = getDirs( row[1], row[2], row[4] );
				test.ok( JSON.stringify(dirs) == JSON.stringify(row[3].slice().sort()), row[0] + ": " + JSON.stringify(dirs) );
			} );
			fs.rmSync( root, { recursive: true, force: true } );
			test.done();
		},

		function testIsolatedJobLimits(test) {
			// The memory and CPU limits of the Event hold for an isolated job, which Cronice
			// cannot watch as it does other jobs: systemd kills it at its memory limit, with
			// the abort reason of other jobs, and slows it down to its CPU limit.
			if (skipped(test)) return;
			var script = "#!/bin/sh\n" +
				"echo cpu.max=$(cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/cpu.max)\n" +
				"exec '" + process.execPath + "' -e 'var a = []; for (;;) a.push( Buffer.alloc(1 << 20, 1) );'\n";
			var event = shellEvent( 'unitisolimits', script, { isolated: 1, memory_limit: 256 * 1024 * 1024, cpu_limit: 50 } );
			api( 'create_event', event, function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				runEvent( test, 'unitisolimits', function(job_id) {
					waitJobStored( job_id, function(err, job) {
						getJobLog( job_id, function(log) {
							test.ok( job && (job.code != 0), "Job failed" );
							test.ok( job && (job.description == "Job Aborted: Exceeded memory limit of 256 MB"), "Killed at its memory limit: " + (job && job.description) );
							test.ok( /^cpu\.max=50000 100000$/m.test(log), "Limited to half a CPU: " + (log.match(/^cpu\.max=.*$/m) || [''])[0] );
							test.ok( !fs.existsSync( ctx().cronicle.getIsolationResultFile(job_id) ), "The result file is gone" );
							api( 'delete_event', { id: 'unitisolimits' }, function() { test.done(); } );
						} );
					} );
				} );
			} );
		},

		function testIsolatedJobGivesBackItsFiles(test) {
			// The job's files belong to the temporary user only while it runs: when the unit
			// stops, systemd gives them back to the daemon, also when the daemon is not there
			// to delete them (a crash), so no later owner of the UID gets them.
			if (skipped(test)) return;
			var c = ctx();
			var job = { id: 'unitisochown' + process.pid, log_file: path.resolve( c.server.config.get('log_dir'), 'jobs', 'unitisochown' + process.pid + '.log' ) };
			fs.writeFileSync( job.log_file, "", { mode: 0o600 } );
			var child_opts = { cwd: process.cwd(), env: { PATH: process.env.PATH, JOB_LOG: job.log_file } };
			var spawn = c.cronicle.prepareIsolatedJob( job, child_opts, '/bin/sh', ['-c', 'stat -c owner=%u "$JOB_LOG"'] );
			test.ok( !spawn.error, "Prepared: " + (spawn.error || 'ok') );
			var output = cp.spawnSync( spawn.cmd, spawn.args, { cwd: child_opts.cwd, env: child_opts.env, encoding: 'utf8' } ).stdout || '';
			var owner = parseInt( (output.match(/owner=(\d+)/) || [])[1], 10 );
			test.ok( (owner >= 61184) && (owner <= 65519), "The log belongs to the temporary user while the job runs: " + output.trim() );
			test.ok( fs.statSync(job.log_file).uid === process.getuid(), "And to the daemon once the unit has stopped" );
			fs.rmSync( job.log_file, { force: true } );
			c.cronicle.removeIsolationFiles( job.id );
			test.done();
		},

		function testIsolatedJobWritesOnlyItsOwn(test) {
			// The job finds nothing writable but its runtime directory, its log, and its private
			// /tmp, /var/tmp, /dev/shm and /dev/mqueue, which do not show what the server or
			// other jobs keep there, and nothing it creates outlives the unit.  Devices (/dev/null and, in a privileged container, those of the host)
			// and sockets of services are left out, as are symbolic links, which find follows to
			// check, and /proc and /sys, kernel interfaces where the job finds only its own
			// process and control group.  stat types the entries, as find may take a device
			// that a container mounts over a file for that file.
			if (skipped(test)) return;
			var c = ctx();
			var job = { id: 'unitisowrite' + process.pid, log_file: path.resolve( c.server.config.get('log_dir'), 'jobs', 'unitisowrite' + process.pid + '.log' ) };
			var unit = 'cronice-job-' + job.id;
			var runtime_dir = '/run/' + unit;
			var shared = ['/tmp', '/var/tmp', '/dev/shm', '/dev/mqueue'];
			var marker = 'cronice-unit-shared-' + process.pid;
			shared.forEach( function(dir) { fs.writeFileSync( path.join(dir, marker), "", { mode: 0o644 } ); } );
			fs.writeFileSync( job.log_file, "", { mode: 0o600 } );
			var script = [
				"for dir in " + shared.join(' ') + "; do ls -A \"$dir\" | sed \"s#^#seen=$dir/#\"; done",
				"find / \\( -path /proc -o -path /sys \\) -prune -o ! -type l -writable -exec stat -c 'writable=%F:%n' {} + 2>/dev/null",
				"find / \\( -path /proc -o -path /sys \\) -prune -o -type d -writable -print 2>/dev/null | while read -r dir; do",
				"  touch \"$dir/left-by-$JOB_ID\" 2>/dev/null && echo \"created=$dir/left-by-$JOB_ID\"",
				"done"
			].join("\n");
			var child_opts = { cwd: process.cwd(), env: { PATH: process.env.PATH, JOB_ID: job.id, JOB_LOG: job.log_file } };
			var spawn = c.cronicle.prepareIsolatedJob( job, child_opts, '/bin/sh', ['-c', script] );
			test.ok( !spawn.error, "Prepared: " + (spawn.error || 'ok') );
			var output = cp.spawnSync( spawn.cmd, spawn.args, { cwd: child_opts.cwd, env: child_opts.env, encoding: 'utf8' } ).stdout || '';

			var lines = function(key) {
				return (output.match( new RegExp('^' + key + '=.*$', 'mg') ) || []).map( function(line) { return line.slice(key.length + 1); } );
			};
			var own = [ runtime_dir, job.log_file ].concat( shared );
			var foreign = lines('writable').filter( function(entry) {
				return !own.includes( entry.replace(/^[^:]*:/, '') ) && !/^(character special file|socket):/.test(entry);
			} );
			test.ok( lines('writable').includes('directory:' + runtime_dir), "Writes its runtime directory" );
			test.ok( !foreign.length, "Writes nothing else: " + foreign.join(', ') );
			test.ok( !lines('seen').length, "Its " + shared.join(', ') + " are its own: " + lines('seen').join(', ') );
			var created = lines('created');
			test.ok( created.length >= 5, "Created files: " + created.join(', ') );
			var left = created.filter( function(file) { return fs.existsSync(file); } );
			test.ok( !left.length, "None of them outlives the unit: " + left.join(', ') );
			var private_tmp = fs.readdirSync('/tmp').concat( fs.readdirSync('/var/tmp') ).filter( function(name) { return name.indexOf(unit) > -1; } );
			test.ok( !private_tmp.length, "Its private /tmp and /var/tmp are gone: " + private_tmp.join(', ') );
			shared.forEach( function(dir) { fs.rmSync( path.join(dir, marker), { force: true } ); } );
			fs.rmSync( job.log_file, { force: true } );
			c.cronicle.removeIsolationFiles( job.id );
			test.done();
		},

		function testIsolationHostCheck(test) {
			// nss-systemd must resolve the temporary users, and a server without it refuses
			// isolated jobs with the reason
			var c = ctx();
			[
				[ "passwd: files systemd\ngroup: files systemd\n", true ],
				[ "passwd:         files systemd\ngroup:  compat [SUCCESS=merge] systemd # comment\n", true ],
				[ "passwd: files\ngroup: files systemd\n", false ],
				[ "passwd: files # systemd\ngroup: files systemd\n", false ],
				[ "passwd: files systemd\npasswd: files\ngroup: files systemd\n", false ],
				[ "passwd: files systemd-resolved\ngroup: files systemd\n", false ],
				[ "", false ]
			].forEach( function(row) {
				test.ok( !c.cronicle.getNssSystemdError(row[0]) === row[1], "nsswitch.conf " + JSON.stringify(row[0]) + ": " + (c.cronicle.getNssSystemdError(row[0]) || 'ok') );
			} );

			// Hiding the directory of the configuration file from the jobs must not hide /etc.
			// The other checks of the host come first, so this needs a host that passes them.
			if (!c.cronicle.getIsolationError()) {
				var config_dir = '/etc/cronice-unit-isohost-' + process.pid;
				fs.mkdirSync( config_dir, { recursive: true } );
				[
					[ config_dir + '.json', false ],
					[ path.join(config_dir, 'config.json'), true ]
				].forEach( function(row) {
					fs.writeFileSync( row[0], "{}\n" );
					var host = Object.create( c.cronicle );
					host.server = { configFile: row[0] };
					test.ok( !host.checkIsolationHost() === row[1], "Configuration file " + row[0] + ": " + (host.checkIsolationHost() || 'ok') );
					fs.rmSync( row[0], { force: true } );
				} );
				fs.rmSync( config_dir, { recursive: true, force: true } );
			}

			var saved = c.cronicle.isolationError;
			c.cronicle.isolationError = c.cronicle.getNssSystemdError( "passwd: files\ngroup: files\n" );
			var finish = function() {
				c.cronicle.isolationError = saved;
				api( 'delete_event', { id: 'unitisohost' }, function() { test.done(); } );
			};
			api( 'create_event', shellEvent('unitisohost', "#!/bin/sh\ntrue\n", { isolated: 1 }), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				runEvent( test, 'unitisohost', function(job_id) {
					waitJobStored( job_id, function(err, job) {
						test.ok( job && (job.description == "Isolation Error: " + c.cronicle.isolationError), "Refused with the reason: " + (job && job.description) );
						finish();
					} );
				} );
			} );
		},

		function testJobWithoutIsolationUnchanged(test) {
			// without isolation a job runs as before: as the Plugin's user (here the daemon's),
			// in the Plugin's working directory (here the daemon's), outside of any unit of its own
			if (skipped(test)) return;
			var script = "#!/bin/sh\necho \"uid=$(id -u) pwd=$(pwd)\"\ngrep -q cronice-job /proc/self/cgroup && echo in_unit=yes || echo in_unit=no\n";
			api( 'create_event', shellEvent('unitisonone', script), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				runEvent( test, 'unitisonone', function(job_id) {
					waitJobStored( job_id, function(err, job) {
						getJobLog( job_id, function(log) {
							test.ok( job && (job.code == 0), "Job succeeded" );
							test.ok( log.indexOf("uid=" + process.getuid() + " pwd=" + process.cwd()) > -1, "Runs as the daemon in its directory: " + (log.match(/uid=.*$/m) || [''])[0] );
							test.ok( /in_unit=no/.test(log), "Runs outside of an isolation unit" );
							api( 'delete_event', { id: 'unitisonone' }, function() { test.done(); } );
						} );
					} );
				} );
			} );
		},

		function testIsolationFilesOfDeadJobsCleanedUp(test) {
			// The environment file of a job that died with a previous daemon holds its params,
			// and goes within a minute, not only at the next startup.  The tests stop the ticks
			// of the server, so this runs the minute listeners of isolation as a tick would.
			var c = ctx();
			var file = c.cronicle.getIsolationEnvFile( 'unitisoleftover' + process.pid );
			fs.writeFileSync( file, "SECRET=\"of a dead job\"\n", { mode: 0o600 } );
			var listeners = c.server.listeners('minute').filter( function(fn) { return fn.name == 'bound cleanupIsolationFiles'; } );
			test.ok( listeners.length == 1, "Cleans up every minute" );
			listeners.forEach( function(fn) { fn( Tools.getDateArgs( new Date() ) ); } );
			test.ok( !fs.existsSync(file), "The leftover environment file is gone" );
			fs.rmSync( file, { force: true } );
			test.done();
		},

		function testIsolationTeardown(test) {
			api( 'delete_plugin', { id: plugin_id }, function(err, data) {
				test.ok( data.code == 0, "Plugin deleted: " + (data.description || 'ok') );
				test.done();
			} );
		}

	];
};
