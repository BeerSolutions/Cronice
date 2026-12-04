// Job state file tests: the files that keep running jobs in the jobs log directory are
// trusted at the next start only if the daemon wrote them, a job read back from them runs
// with its saved Event, and a detached job is resumed only under the PID of its runner.
// Exported as a factory, because these tests need the running unit test server.

var cp = require('child_process');
var fs = require('fs');
var os = require('os');
var path = require('path');
var Tools = require('pixl-tools');
var IdentityToken = require('./identity-token.js');
var ProcessGroup = require('./process-group.js');

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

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

	var isAlive = function(pid) {
		try { process.kill( pid, 0 ); return true; }
		catch (err) { return false; }
	};

	var jobsDir = function() {
		return path.resolve( ctx().server.config.get('log_dir'), 'jobs' );
	};

	var writeJobFile = function(file, job, mode) {
		fs.writeFileSync( file, JSON.stringify(job), { mode: 0o600 } );
		fs.chmodSync( file, mode || 0o600 );
	};

	var recover = function(files, callback) {
		// run the startup recovery again, and wait until it has removed the given files
		var c = ctx();
		c.cronicle.recoveredJobLogs = false;
		c.cronicle.recoverJobLogs();
		poll( function() {
			return files.every( function(file) { return !fs.existsSync(file); } );
		}, function() {
			// the rest of the recovery (log uploads) runs on
			setTimeout( callback, 500 );
		} );
	};

	var identity = { audience: 'https://example.com/my-audience' };
	var saved_script = "#!/bin/sh\necho saved\n";
	var injected_script = "#!/bin/sh\necho injected\n";
	var identityEvent = function(id) {
		return {
			id: id, title: 'Job State Test', enabled: 1, category: 'general', catch_up: 1,
			target: 'maingrp', plugin: 'shellplug', timing: false, identity: identity,
			params: { script: saved_script, annotate: 0, json: 0 }
		};
	};

	return [

		function testJobStateDirectory(test) {
			// only the daemon may write to the directory of the job state files
			var stats = fs.statSync( jobsDir() );
			test.ok( (stats.mode & 0o777) === 0o755, "Jobs log directory is 0755: " + (stats.mode & 0o777).toString(8) );
			test.ok( stats.uid === process.getuid(), "Jobs log directory belongs to the daemon" );
			test.done();
		},

		function testJobStateFileTrust(test) {
			// a state file is read only if the daemon alone may have written it
			var c = ctx();
			var cronicle = c.cronicle;
			var dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-job-state-test-') );
			var file = path.join( dir, 'junitstate.json' );
			var job = { id: 'junitstate', event: 'unitnoevent' };
			var refused = function(name, job_id, label) {
				try { cronicle.readJobStateFile( path.join(dir, name), job_id ); }
				catch (err) { return true; }
				test.ok( false, "File is refused: " + label );
				return false;
			};

			try {
				writeJobFile( file, job );
				test.ok( cronicle.readJobStateFile(file, 'junitstate').event == 'unitnoevent', "File of the daemon is read" );

				writeJobFile( file, job, 0o644 );
				test.ok( !!cronicle.readJobStateFile(file, 'junitstate'), "File of an older version (0644) is read" );

				writeJobFile( file, job, 0o646 );
				test.ok( refused('junitstate.json', 'junitstate', 'world writable'), "World writable file is refused" );
				writeJobFile( file, job, 0o660 );
				test.ok( refused('junitstate.json', 'junitstate', 'group writable'), "Group writable file is refused" );
				writeJobFile( file, job );

				fs.symlinkSync( file, path.join(dir, 'junitlink.json') );
				test.ok( refused('junitlink.json', 'junitstate', 'symlink'), "Symlink is refused" );

				fs.linkSync( file, path.join(dir, 'junithard.json') );
				test.ok( refused('junithard.json', 'junitstate', 'hard link'), "Hard link is refused" );
				test.ok( refused('junitstate.json', 'junitstate', 'linked file'), "File with another link is refused" );
				fs.unlinkSync( path.join(dir, 'junithard.json') );

				cp.execFileSync( 'mkfifo', [ path.join(dir, 'junitfifo.json') ] );
				test.ok( refused('junitfifo.json', 'junitfifo', 'FIFO'), "FIFO is refused without blocking" );

				test.ok( refused('junitstate.json', 'junitother', 'another job'), "File of another job is refused" );
				fs.writeFileSync( path.join(dir, 'junitnull.json'), 'null', { mode: 0o600 } );
				test.ok( refused('junitnull.json', 'junitnull', 'no job'), "File without a job is refused" );

				fs.chmodSync( dir, 0o777 );
				test.ok( refused('junitstate.json', 'junitstate', 'open directory'), "File in a directory writable by all is refused" );
				fs.chmodSync( dir, 0o700 );
				test.ok( !!cronicle.readJobStateFile(file, 'junitstate'), "File is read again in a private directory" );

				// owners: files of other accounts cannot be made here without root
				var daemon = process.getuid();
				test.ok( cronicle.isTrustedJobState({ uid: daemon, mode: 0o100600 }), "Daemon's file is trusted" );
				test.ok( cronicle.isTrustedJobState({ uid: 0, mode: 0o100644 }), "Root's file is trusted" );
				test.ok( !cronicle.isTrustedJobState({ uid: daemon + 1, mode: 0o100600 }), "File of another account is not trusted" );
				test.ok( !cronicle.isTrustedJobState({ uid: daemon, mode: 0o100602 }), "World writable file is not trusted" );
				test.ok( !cronicle.isTrustedJobState({ uid: daemon, mode: 0o100620 }), "Group writable file is not trusted" );
			}
			finally {
				fs.chmodSync( dir, 0o700 );
				fs.rmSync( dir, { recursive: true, force: true } );
			}
			test.done();
		},

		function testRecoveryIgnoresUntrustedJobFiles(test) {
			// A file that another account may have written does not get a rerun with the
			// identity of an Event, nor an adoption as a running job with its tokens.
			var c = ctx();
			var cronicle = c.cronicle;
			var event = identityEvent( 'unitjobstateforged' );
			var original_launch = cronicle.launchLocalJob;
			var captured = null;
			var sleeper = cp.spawn( 'sleep', ['30'], { detached: true, stdio: 'ignore' } );
			var rerun_file = path.join( jobsDir(), 'junitforgedrerun.json' );
			var adopt_file = path.join( jobsDir(), 'junitforgedadopt-detached.json' );

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				cronicle.launchLocalJob = function(job) { captured = job; };

				writeJobFile( rerun_file, {
					id: 'junitforgedrerun', event: event.id, event_title: event.title, category: 'general', plugin: 'shellplug',
					target: 'maingrp', hostname: c.server.hostname, catch_up: 1, source: 'Scheduler', now: Tools.timeNow(true),
					identity: identity, params: { script: injected_script, annotate: 0, json: 0 }, time_start: Tools.timeNow()
				}, 0o646 );
				writeJobFile( adopt_file, {
					id: 'junitforgedadopt', event: event.id, detached: 1, pid: sleeper.pid, hostname: c.server.hostname,
					identity: { audience: 'https://example.com/another-audience' }, time_start: Tools.timeNow()
				}, 0o646 );

				recover( [rerun_file, adopt_file], function() {
					cronicle.launchLocalJob = original_launch;
					test.ok( !fs.existsSync(rerun_file) && !fs.existsSync(adopt_file), "Untrusted files are removed" );
					test.ok( !captured, "Untrusted file reruns nothing" );
					test.ok( !cronicle.activeJobs['junitforgedrerun'] && !cronicle.activeJobs['junitforgedadopt'], "Untrusted files add no active job" );
					test.ok( isAlive(sleeper.pid), "Process named in an untrusted file is left alone" );
					if (captured) cronicle.removeJobIdentity( captured.id );
					try { process.kill( -sleeper.pid, 'SIGKILL' ); } catch (e) {;}
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			} );
		},

		function testRecoveredRerunUsesSavedEvent(test) {
			// a job interrupted by a shutdown runs again with the script of its saved Event,
			// not with the params of its file, even under the same identity
			var c = ctx();
			var cronicle = c.cronicle;
			var event = identityEvent( 'unitjobstaterecover' );
			var original_launch = cronicle.launchLocalJob;
			var captured = null;
			var file = path.join( jobsDir(), 'junitrecoverrerun.json' );

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				cronicle.launchLocalJob = function(job) { captured = job; };

				writeJobFile( file, {
					id: 'junitrecoverrerun', event: event.id, event_title: event.title, category: 'general', plugin: 'shellplug',
					target: 'maingrp', hostname: c.server.hostname, catch_up: 1, source: 'Scheduler', now: Tools.timeNow(true),
					identity: identity, params: { script: injected_script, annotate: 1, json: 0 }, time_start: Tools.timeNow()
				} );

				recover( [file], function() {
					poll( function() { return !!captured; }, function() {
						test.ok( !!captured, "Interrupted job runs again" );
						test.ok( captured && captured.params.script.match(/saved/), "Rerun uses the saved script" );
						test.ok( captured && (captured.params.annotate === 0), "Rerun uses the saved params" );
						test.ok( captured && IdentityToken.isSameIdentity(captured.identity, identity), "Rerun gets the saved identity" );
						if (captured) cronicle.removeJobIdentity( captured.id );

						// the rerun itself takes nothing from the interrupted job either
						captured = null;
						cronicle.runJobAgain({
							id: 'junitrecoverrerun2', event: event.id, now: Tools.timeNow(true), source: 'Scheduler',
							identity: identity, params: { script: injected_script, annotate: 1, json: 0 }
						});
						poll( function() { return !!captured; }, function() {
							cronicle.launchLocalJob = original_launch;
							test.ok( captured && captured.params.script.match(/saved/), "Rerun of an interrupted job uses the saved script" );
							test.ok( captured && (captured.params.annotate === 0), "Rerun of an interrupted job uses the saved params" );
							if (captured) cronicle.removeJobIdentity( captured.id );
							api( 'delete_event', { id: event.id }, function() { test.done(); } );
						} );
					} );
				} );
			} );
		},

		function testReconcileRecoveredJob(test) {
			// identity, plugin, params, target and release come from the saved Event only
			var c = ctx();
			var cronicle = c.cronicle;
			var event = identityEvent( 'unitjobstatereconcile' );
			var release = { repo: 'my-org/my-repo', asset: 'my-asset.tar.gz', version: 'latest' };

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				// saved directly: the API checks a release source against configured sources
				c.storage.listFindUpdate( 'global/schedule', { id: event.id }, { release: release }, function(err) {
					test.ok( !err, "Release source saved" );
					var stale = function(job_identity) {
						return {
							id: 'junitreconcile', event: event.id, identity: job_identity, plugin: 'unitotherplug', target: 'unitotherhost',
							params: { script: injected_script }, release: { repo: 'my-org/other-repo', asset: 'other.tar.gz', version: 'latest' }
						};
					};

					var same = stale( Tools.copyHash(identity, true) );
					var changed = stale( { audience: 'https://example.com/another-audience' } );
					var orphan = stale( Tools.copyHash(identity, true) );
					orphan.event = 'unitjobstatenosuchevent';
					var plain = stale( null );
					delete plain.identity;

					cronicle.reconcileRecoveredJob( same, function() {
						test.ok( IdentityToken.isSameIdentity(same.identity, identity), "Same identity is kept" );
						test.ok( (same.plugin == 'shellplug') && (same.target == 'maingrp'), "Plugin and target come from the Event" );
						test.ok( same.params.script == saved_script, "Params come from the Event" );
						test.ok( same.release && (same.release.repo == 'my-org/my-repo'), "Release source comes from the Event" );

						cronicle.reconcileRecoveredJob( changed, function() {
							test.ok( !changed.identity, "Identity that the Event does not have is dropped" );

							cronicle.reconcileRecoveredJob( orphan, function() {
								test.ok( !orphan.identity, "Identity of a job without a saved Event is dropped" );

								cronicle.reconcileRecoveredJob( plain, function() {
									test.ok( !plain.identity, "Job without an identity gets none" );
									api( 'delete_event', { id: event.id }, function() { test.done(); } );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testDetachedRunnerCheck(test) {
			// a detached job is resumed only while its PID still belongs to its runner
			var c = ctx();
			var cronicle = c.cronicle;
			var dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-job-state-test-') );
			var job_file = path.join( dir, 'job.json' );
			var sleeper = cp.spawn( 'sleep', ['30'], { detached: true, stdio: 'ignore' } );

			fs.writeFileSync( job_file, JSON.stringify({
				job: { id: 'junitrunner', command: 'sleep 30', log_file: path.join(dir, 'job.log'), queue_dir: dir },
				child_opts: { cwd: dir, env: { PATH: process.env.PATH }, detached: true }
			}), { mode: 0o600 } );
			var runner = cp.spawn( process.execPath, [path.resolve("bin/run-detached.js"), "detached", job_file], { detached: true, stdio: 'ignore' } );
			var runner_start = ProcessGroup.startTimeOf( runner.pid );
			var adopt_file = path.join( jobsDir(), 'junitreusedpid-detached.json' );

			var finish = function() {
				try { process.kill( -runner.pid, 'SIGKILL' ); } catch (e) {;}
				try { process.kill( -sleeper.pid, 'SIGKILL' ); } catch (e) {;}
				setTimeout( function() {
					fs.rmSync( dir, { recursive: true, force: true } );
					test.done();
				}, 250 );
			};

			if (!runner_start) {
				// without /proc no detached job is resumed at all
				test.ok( !cronicle.isDetachedRunner({ pid: runner.pid }), "Without /proc a runner is not recognized" );
				return finish();
			}

			test.ok( cronicle.isDetachedRunner({ pid: runner.pid, pid_start: runner_start }), "Runner with its start time is recognized" );
			test.ok( cronicle.isDetachedRunner({ pid: runner.pid }), "Runner of an older version (no start time) is recognized" );
			test.ok( !cronicle.isDetachedRunner({ pid: runner.pid, pid_start: '1' }), "Process started at another time is not the runner" );
			test.ok( !cronicle.isDetachedRunner({ pid: sleeper.pid }), "Another process under the PID is not the runner" );
			test.ok( !cronicle.isDetachedRunner({ pid: '' + runner.pid }), "PID that is no number is refused" );

			// a runner of another account (processes of other accounts cannot be started here)
			var getuid = process.getuid;
			process.getuid = function() { return getuid.call(process) + 1; };
			var foreign = cronicle.isDetachedRunner({ pid: runner.pid, pid_start: runner_start });
			process.getuid = getuid;
			test.ok( !foreign, "Runner of another account is not the runner" );
			test.ok( !cronicle.isDetachedRunner({ pid: 0 }), "No PID is refused" );

			// a trusted file whose PID is another process's by now: the job ends as interrupted
			writeJobFile( adopt_file, {
				id: 'junitreusedpid', event: 'unitjobstatenosuchevent', detached: 1, pid: sleeper.pid, pid_start: runner_start,
				hostname: c.server.hostname, time_start: Tools.timeNow()
			} );
			recover( [adopt_file], function() {
				test.ok( !cronicle.activeJobs['junitreusedpid'], "Job under a reused PID is not resumed" );
				test.ok( !cronicle.kids[ sleeper.pid ], "Process under a reused PID is not tracked" );
				test.ok( isAlive(sleeper.pid), "Process under a reused PID is left alone" );
				finish();
			} );
		},

		function testSignalOnlyProcessGroup(test) {
			// with its group gone, the PID of the leader may belong to another process
			var c = ctx();
			var other = cp.spawn( 'sleep', ['30'], { stdio: 'ignore' } );
			c.cronicle.signalProcessGroup( other.pid, 'SIGKILL' );
			setTimeout( function() {
				test.ok( isAlive(other.pid), "Process that leads no group is not signaled" );
				other.kill( 'SIGKILL' );
				test.done();
			}, 250 );
		},

		function testJobStateFileModes(test) {
			// only the daemon and the job's user may read the state and log of a job
			var c = ctx();
			var event = {
				id: 'unitjobstatemodes', title: 'Job State Modes Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false, detached: 1,
				params: { script: "#!/bin/sh\nsleep 3\n", annotate: 0, json: 0 }
			};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				api( 'run_event', { id: event.id }, function(err, data) {
					test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
					var job_id = (data.ids || [])[0];
					var base = path.join( jobsDir(), job_id + '-detached' );
					var job = null;

					poll( function() {
						job = c.cronicle.activeJobs[job_id];
						return job && job.pid && fs.existsSync(base + '.json') && fs.existsSync(base + '.log');
					}, function() {
						var mode = function(file) {
							try { return fs.statSync(file).mode & 0o777; } catch (err) { return -1; }
						};
						test.ok( mode(base + '.json') === 0o600, "Job state file is 0600: " + mode(base + '.json').toString(8) );
						test.ok( mode(base + '.log') === 0o600, "Job log is 0600: " + mode(base + '.log').toString(8) );
						if (ProcessGroup.startTimeOf(process.pid)) {
							test.ok( job && (job.pid_start === ProcessGroup.startTimeOf(job.pid)), "Detached job keeps the start time of its runner" );
						}

						poll( function() { return !c.cronicle.activeJobs[job_id]; }, function() {
							api( 'delete_event', { id: event.id }, function() { test.done(); } );
						} );
					} );
				} );
			} );
		}

	];
};
