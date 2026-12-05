// Job state file tests: the files that keep running jobs in the jobs log directory are
// trusted at the next start only if the daemon wrote them, a job read back from them runs
// with its saved Event, and a detached job is resumed only under the PID of its runner.
// Exported as a factory, because these tests need the running unit test server.

var cp = require('child_process');
var Class = require('pixl-class');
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

	var startedRunner = function(pid) {
		// A spawned process has no command line of its own until it has started its program,
		// which a busy machine may delay past the next check.
		try { return /run-detached\.js/.test( fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8') ); }
		catch (err) { return true; }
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
			var log_stats = fs.statSync( path.dirname(jobsDir()) );
			test.ok( !(log_stats.mode & 0o022) || !!(log_stats.mode & 0o1000), "Log directory is not open to other accounts: " + (log_stats.mode & 0o7777).toString(8) );
			test.done();
		},

		function testSecureLogDir(test) {
			// the jobs log directory cannot be replaced or written to by another account,
			// through it or through the log directory around it, and no entry that another
			// account planted in the log directory is used
			var c = ctx();
			var cronicle = c.cronicle;
			var daemon = process.getuid();
			var group = process.getgid();
			var base = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-log-dir-test-') );
			var log_dir = path.join( base, 'logs' );
			var jobs_dir = path.join( log_dir, 'jobs' );
			var victim = path.join( base, 'victim' );
			var mode = function(file) { return fs.lstatSync(file).mode & 0o7777; };
			var setup = function(log_mode) {
				fs.rmSync( log_dir, { recursive: true, force: true } );
				fs.mkdirSync( jobs_dir, { recursive: true } );
				fs.chmodSync( jobs_dir, 0o777 );
				fs.writeFileSync( path.join(log_dir, 'Cronicle.log'), '', { mode: 0o644 } );
				fs.chmodSync( log_dir, log_mode );
			};
			var secure = function(owner_uid, owner_gid) {
				// as at startup, with the log directory of this test
				var get = c.server.config.get;
				c.server.config.get = function(key) { return (key == 'log_dir') ? log_dir : get.apply(this, arguments); };
				try { cronicle.secureLogDir( owner_uid, (owner_gid === undefined) ? group : owner_gid ); return null; }
				catch (err) { return err; }
				finally { c.server.config.get = get; }
			};
			var err = null;

			try {
				fs.mkdirSync( victim, { mode: 0o700 } );

				// as the installer and older versions left it
				setup( 0o777 );
				test.ok( !secure(daemon), "Log directory open to all is accepted" );
				test.ok( mode(log_dir) === 0o755, "Log directory open to all is restricted to its owner: " + mode(log_dir).toString(8) );
				test.ok( mode(jobs_dir) === 0o755, "Jobs log directory is 0755: " + mode(jobs_dir).toString(8) );

				setup( 0o775 );
				test.ok( !secure(daemon) && (mode(log_dir) === 0o755), "Log directory open to the daemon's group is restricted to its owner" );

				setup( 0o2777 );
				test.ok( !secure(daemon) && (mode(log_dir) === 0o2755), "Restricting the log directory keeps its other mode bits" );

				// a shared directory like /tmp: other accounts cannot rename the jobs directory,
				// but can add entries at any time
				setup( 0o1777 );
				err = secure( daemon );
				test.ok( err && err.message.match(/every account/), "Log directory with the sticky bit open to all is refused: " + err );
				test.ok( mode(log_dir) === 0o1777, "Log directory with the sticky bit keeps its mode" );

				// a directory that members of another group write to keeps its mode
				setup( 0o775 );
				err = secure( daemon, group + 1 );
				test.ok( err && err.message.match(/group/), "Log directory of another group is refused: " + err );
				test.ok( mode(log_dir) === 0o775, "Log directory of another group keeps its mode" );

				// but one open to all is restricted all the same, which takes the write access of
				// that group away too
				setup( 0o777 );
				err = secure( daemon, group + 1 );
				test.ok( !err && (mode(log_dir) === 0o755), "Log directory of another group open to all is restricted to its owner: " + err + ", " + mode(log_dir).toString(8) );

				// with the setgid bit, the files and directories created in it would get that
				// group, and its write access with a umask such as 002, also once the log
				// directory is restricted
				setup( 0o2777 );
				err = secure( daemon, group + 1 );
				test.ok( err && err.message.match(/setgid.*chmod -R g-s on it/) && (mode(log_dir) === 0o2777), "Log directory of another group with the setgid bit is refused, and keeps its mode: " + err + ", " + mode(log_dir).toString(8) );

				setup( 0o2755 );
				err = secure( daemon, group + 1 );
				test.ok( err && err.message.match(/setgid.*chmod -R g-s on it/), "Log directory of another group with the setgid bit is refused, also when that group may not write to it: " + err );

				// root counts as the group of the daemon account, for the log directory and its
				// entries alike (a daemon that ran as root with a umask such as 002)
				setup( 0o2775 );
				var root_group = function(file, test_fn) {
					var statSync = fs.statSync, lstatSync = fs.lstatSync;
					var asRoot = function(orig) {
						return function(name) {
							var stats = orig.apply( fs, arguments );
							if (name === file) stats.gid = 0;
							return stats;
						};
					};
					fs.statSync = asRoot( statSync );
					fs.lstatSync = asRoot( lstatSync );
					try { return test_fn(); }
					finally { fs.statSync = statSync; fs.lstatSync = lstatSync; }
				};
				err = root_group( log_dir, function() { return secure( daemon, group + 1 ); } );
				test.ok( !err && (mode(log_dir) === 0o2755), "Log directory of group root is restricted to its owner, and keeps the setgid bit: " + err + ", " + mode(log_dir).toString(8) );

				setup( 0o755 );
				var root_log = path.join( log_dir, 'Error.log' );
				fs.writeFileSync( root_log, '', { mode: 0o664 } );
				fs.chmodSync( root_log, 0o664 );
				err = root_group( root_log, function() { return secure( daemon, group + 1 ); } );
				test.ok( !err, "Entry of group root open to its group in the log directory is accepted: " + err );

				// a daemon that switched to `uid` keeps the group of root, and the directory may
				// belong to the group of that account
				setup( 0o775 );
				var getgid = process.getgid;
				process.getgid = function() { return getgid.call(process) + 1; };
				try { err = secure( daemon, group ); }
				finally { process.getgid = getgid; }
				test.ok( !err && (mode(log_dir) === 0o755), "Log directory of the group of the daemon account is restricted to its owner: " + err );

				// a log directory of root (which cannot be made here without root), checked by a
				// daemon that runs as root and switches to `uid`, or by one that does not
				var secureRootDir = function(as_root) {
					var chowned = [];
					var chownSync = fs.chownSync, statSync = fs.statSync, getuid = process.getuid;
					fs.chownSync = function(file, uid) { chowned.push( [file, uid] ); };
					fs.statSync = function(file) {
						var stats = statSync.apply( fs, arguments );
						if (file === log_dir) stats.uid = 0;
						return stats;
					};
					if (as_root) process.getuid = function() { return 0; };
					try { return { err: secure(daemon), chowned: chowned }; }
					finally { fs.chownSync = chownSync; fs.statSync = statSync; process.getuid = getuid; }
				};
				var result = null;

				// one that only root may write to, as the installer makes it, is given to the
				// account the daemon switches to
				setup( 0o755 );
				result = secureRootDir( true );
				test.ok( !result.err && (result.chowned.length == 1) && (result.chowned[0][0] === log_dir) && (result.chowned[0][1] === daemon), "Log directory of root is given to the daemon account: " + result.err + ", " + JSON.stringify(result.chowned) );
				test.ok( mode(log_dir) === 0o755, "Log directory of root keeps its mode" );

				// but not before its entries pass, so a refused start leaves a directory given by
				// mistake (such as a system log directory) to root
				setup( 0o755 );
				var foreign = path.join( log_dir, 'foreign.log' );
				fs.writeFileSync( foreign, '' );
				var lstatSync = fs.lstatSync;
				fs.lstatSync = function(file) {
					var stats = lstatSync.apply( fs, arguments );
					if (file === foreign) stats.uid = daemon + 1;
					return stats;
				};
				try { result = secureRootDir( true ); }
				finally { fs.lstatSync = lstatSync; }
				test.ok( result.err && result.err.message.match(/another account/), "Log directory of root with an entry of another account is refused: " + result.err );
				test.ok( result.chowned.length == 0, "Log directory of root is not given to the daemon account when refused: " + JSON.stringify(result.chowned) );

				// nor is a shared one with the sticky bit, which is refused when every account
				// may write to it (they can add entries at any time, also after the start)
				setup( 0o1777 );
				result = secureRootDir( true );
				test.ok( result.err && result.err.message.match(/every account/), "Log directory of root with the sticky bit open to all is refused: " + result.err );
				test.ok( (result.chowned.length == 0) && (mode(log_dir) === 0o1777), "Shared log directory keeps its owner and mode: " + JSON.stringify(result.chowned) + ", " + mode(log_dir).toString(8) );

				setup( 0o1775 );
				result = secureRootDir( true );
				test.ok( !result.err && (result.chowned.length == 0) && (mode(log_dir) === 0o1775), "Log directory of root with the sticky bit open to the daemon's group is kept as it is: " + result.err + ", " + JSON.stringify(result.chowned) + ", " + mode(log_dir).toString(8) );

				// a daemon that does not run as root changes neither, and writes through the
				// group of its account if root lets it
				setup( 0o775 );
				result = secureRootDir( false );
				test.ok( !result.err && (result.chowned.length == 0) && (mode(log_dir) === 0o775), "Log directory of root open to the daemon's group is kept as it is by a daemon that is not root: " + result.err + ", " + JSON.stringify(result.chowned) + ", " + mode(log_dir).toString(8) );

				setup( 0o777 );
				result = secureRootDir( false );
				test.ok( result.err && result.err.message.match(/every account/) && (mode(log_dir) === 0o777), "Log directory of root open to all is refused by a daemon that is not root: " + result.err );

				// directories of other accounts (which cannot be made here without root)
				setup( 0o755 );
				err = secure( daemon + 1 );
				test.ok( err && err.message.match(/Log directory must be/), "Log directory of another account is refused: " + err );
				var fstat = fs.fstatSync;
				fs.fstatSync = function(fd) {
					var stats = fstat.apply( fs, arguments );
					if (stats.isDirectory()) stats.uid = daemon + 1;
					return stats;
				};
				try { err = secure(daemon); }
				finally { fs.fstatSync = fstat; }
				test.ok( err && err.message.match(/belongs to another account/), "Jobs log directory of another account is refused: " + err );

				// one of root, as a daemon that ran as root left it, is given to the account that
				// the daemon switches to, through the directory it opened
				setup( 0o755 );
				var fchowned = [];
				var fchownSync = fs.fchownSync;
				fs.fchownSync = function(fd, uid) { fchowned.push( uid ); };
				fs.fstatSync = function(fd) {
					var stats = fstat.apply( fs, arguments );
					if (stats.isDirectory()) stats.uid = 0;
					return stats;
				};
				try { err = secure(daemon); }
				finally { fs.fstatSync = fstat; fs.fchownSync = fchownSync; }
				test.ok( !err && (fchowned.length == 1) && (fchowned[0] === daemon), "Jobs log directory of root is given to the daemon account: " + err + ", " + JSON.stringify(fchowned) );

				// entries that another account planted while the log directory was open to all
				setup( 0o777 );
				fs.rmSync( jobs_dir, { recursive: true } );
				fs.symlinkSync( victim, jobs_dir );
				err = secure( daemon );
				test.ok( err && err.message.match(/symlink/), "Jobs log directory that is a symlink is refused: " + err );
				test.ok( mode(victim) === 0o700, "Target of the symlink keeps its mode: " + mode(victim).toString(8) );

				setup( 0o777 );
				var planted = path.join( log_dir, 'planted.log' );
				fs.symlinkSync( path.join(victim, 'secret'), planted );
				err = secure( daemon );
				test.ok( err && err.message.match(/symlink/) && (err.message.indexOf(planted) > -1), "Symlink in the log directory is refused: " + err );

				setup( 0o777 );
				fs.writeFileSync( planted, '' );
				var lstat = fs.lstatSync;
				fs.lstatSync = function(file) {
					var stats = lstat.apply( fs, arguments );
					if (file === planted) stats.uid = daemon + 1;
					return stats;
				};
				try { err = secure(daemon); }
				finally { fs.lstatSync = lstat; }
				test.ok( err && err.message.match(/another account/) && (err.message.indexOf(planted) > -1), "Entry of another account in the log directory is refused: " + err );

				// entries of the daemon or root that other accounts may write to, such as the jobs
				// directory of an older version renamed by another account, or a job log of root
				// renamed over the PID file; jobs and identity are restricted in place instead
				var archives = path.join( log_dir, 'archives' );
				var pid_file = path.join( log_dir, 'cronicled.pid' );
				setup( 0o777 );
				fs.mkdirSync( archives );
				fs.chmodSync( archives, 0o777 );
				err = secure( daemon );
				test.ok( err && err.message.match(/other accounts may write/) && (err.message.indexOf(archives) > -1), "Directory open to all in the log directory is refused: " + err );
				// chmod go-w would leave the entries that another account made in it
				test.ok( err && err.message.match(/move it out of the log directory/) && !err.message.match(/chmod/), "Directory open to all in the log directory is to be moved away, not restricted: " + err );

				setup( 0o777 );
				fs.writeFileSync( pid_file, '' );
				fs.chmodSync( pid_file, 0o666 );
				err = secure( daemon );
				test.ok( err && err.message.match(/other accounts may write/) && (err.message.indexOf(pid_file) > -1), "File open to all in the log directory is refused: " + err );
				// chmod go-w would leave it open to another account that holds it open already
				test.ok( err && err.message.match(/remove it/) && !err.message.match(/chmod/), "File open to all in the log directory is to be removed, not restricted: " + err );

				setup( 0o777 );
				fs.writeFileSync( pid_file, '' );
				fs.chmodSync( pid_file, 0o664 );
				test.ok( !secure(daemon), "File open to the daemon's group in the log directory is accepted" );
				err = secure( daemon, group + 1 );
				test.ok( err && err.message.match(/other accounts may write/) && (err.message.indexOf(pid_file) > -1), "File open to another group in the log directory is refused: " + err );

				setup( 0o777 );
				fs.mkdirSync( path.join(log_dir, 'identity'), { mode: 0o777 } );
				fs.chmodSync( path.join(log_dir, 'identity'), 0o777 );
				test.ok( !secure(daemon) && (mode(jobs_dir) === 0o755), "Jobs and identity directories open to all are left to be restricted in place" );

				// the jobs directory itself, checked after the entries: never a symlink target
				fs.rmSync( log_dir, { recursive: true } );
				fs.mkdirSync( log_dir );
				fs.symlinkSync( victim, jobs_dir );
				var dir_err = null;
				try { cronicle.secureLogSubdir( jobs_dir, daemon, 0o755 ); }
				catch (e) { dir_err = e; }
				test.ok( dir_err && dir_err.message.match(/symlink/), "Directory in the log directory that is a symlink is refused: " + dir_err );
				test.ok( mode(victim) === 0o700, "Target of that symlink keeps its mode: " + mode(victim).toString(8) );

				fs.rmSync( log_dir, { recursive: true } );
				fs.writeFileSync( log_dir, '' );
				err = secure( daemon );
				test.ok( err && err.message.match(/Log directory must be/), "Log directory that is a file is refused: " + err );
			}
			finally {
				fs.rmSync( base, { recursive: true, force: true } );
			}
			test.done();
		},

		function testSecureIdentityDir(test) {
			// the directory of the identity files of jobs is created, or checked and restricted,
			// like the jobs log directory, never through a symlink
			var daemon = process.getuid();
			var base = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-identity-dir-test-') );
			var log_dir = path.join( base, 'logs' );
			var identity_dir = path.join( log_dir, 'identity' );
			var victim = path.join( base, 'victim' );
			var mode = function(file) { return fs.lstatSync(file).mode & 0o7777; };
			var App = Class.create({ __mixins: [ require('./job.js'), require('./identity.js') ] });
			var setup = function(owner_uid) {
				// the startup of the identity layer, with the log directory of this test
				var app = new App();
				app.server = { config: { get: function(key) { return (key == 'log_dir') ? log_dir : null; } }, on: function() {} };
				app.web = { addURIHandler: function() {} };
				try { app.setupIdentity( owner_uid ); return null; }
				catch (err) { return err; }
			};
			var err = null;

			try {
				fs.mkdirSync( log_dir );
				fs.mkdirSync( victim, { mode: 0o700 } );

				test.ok( !setup(daemon) && (mode(identity_dir) === 0o711), "Identity directory is created with mode 0711: " + mode(identity_dir).toString(8) );
				test.ok( fs.statSync(identity_dir).uid === daemon, "Identity directory belongs to the daemon" );

				fs.chmodSync( identity_dir, 0o777 );
				test.ok( !setup(daemon) && (mode(identity_dir) === 0o711), "Identity directory open to all is restricted: " + mode(identity_dir).toString(8) );

				// another account replaced it with a symlink while the log directory was open to all
				fs.rmSync( identity_dir, { recursive: true } );
				fs.symlinkSync( victim, identity_dir );
				err = setup( daemon );
				test.ok( err && err.message.match(/symlink/), "Identity directory that is a symlink is refused: " + err );
				test.ok( mode(victim) === 0o700, "Target of the symlink keeps its mode: " + mode(victim).toString(8) );

				// a directory of another account (which cannot be made here without root)
				fs.rmSync( identity_dir );
				fs.mkdirSync( identity_dir, { mode: 0o777 } );
				fs.chmodSync( identity_dir, 0o777 );
				var fstat = fs.fstatSync;
				fs.fstatSync = function(fd) {
					var stats = fstat.apply( fs, arguments );
					if (stats.isDirectory()) stats.uid = daemon + 1;
					return stats;
				};
				try { err = setup(daemon); }
				finally { fs.fstatSync = fstat; }
				test.ok( err && err.message.match(/another account/), "Identity directory of another account is refused: " + err );
				test.ok( mode(identity_dir) === 0o777, "Identity directory of another account is left alone" );
			}
			finally {
				fs.rmSync( base, { recursive: true, force: true } );
			}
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
			// identity comes from the saved Event only, and so do the plugin, params, target
			// and release of a job that started with one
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
									test.ok( (plain.plugin == 'unitotherplug') && (plain.target == 'unitotherhost'), "Job without an identity keeps the Plugin and target of its run" );
									test.ok( plain.params.script == injected_script, "Job without an identity keeps the params of its run" );
									test.ok( plain.release && (plain.release.repo == 'my-org/other-repo'), "Job without an identity keeps the release source of its run" );
									test.ok( (changed.plugin == 'shellplug') && (changed.params.script == saved_script), "Job that lost its identity gets the Plugin and params of the Event" );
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

			var job_json = JSON.stringify({
				job: { id: 'junitrunner', command: 'sleep 30', log_file: path.join(dir, 'job.log'), queue_dir: dir },
				child_opts: { cwd: dir, env: { PATH: process.env.PATH }, detached: true }
			});
			fs.writeFileSync( job_file, job_json, { mode: 0o600 } );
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

			// a runner from the directory of an install that has since been replaced
			fs.mkdirSync( path.join(dir, 'bin') );
			fs.symlinkSync( path.resolve("bin/run-detached.js"), path.join(dir, 'bin', 'run-detached.js') );
			var moved_file = path.join( dir, 'moved.json' );
			fs.writeFileSync( moved_file, job_json, { mode: 0o600 } );
			var moved = cp.spawn( process.execPath, [path.join(dir, 'bin', 'run-detached.js'), "detached", moved_file], { detached: true, stdio: 'ignore' } );
			var moved_start = ProcessGroup.startTimeOf( moved.pid );

			poll( function() { return startedRunner(runner.pid) && startedRunner(moved.pid); }, function() {
				test.ok( cronicle.isDetachedRunner({ pid: runner.pid, pid_start: runner_start }), "Runner with its start time is recognized" );
				test.ok( cronicle.isDetachedRunner({ pid: runner.pid }), "Runner of an older version (no start time) is recognized" );
				test.ok( !cronicle.isDetachedRunner({ pid: runner.pid, pid_start: '1' }), "Process started at another time is not the runner" );
				test.ok( !cronicle.isDetachedRunner({ pid: sleeper.pid }), "Another process under the PID is not the runner" );
				test.ok( !cronicle.isDetachedRunner({ pid: '' + runner.pid }), "PID that is no number is refused" );

				test.ok( cronicle.isDetachedRunner({ pid: moved.pid, pid_start: moved_start }), "Runner from another install directory is recognized by its start time" );
				test.ok( !cronicle.isDetachedRunner({ pid: moved.pid }), "Runner from another install directory without a start time is not recognized" );
				try { process.kill( -moved.pid, 'SIGKILL' ); } catch (e) {;}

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
			} );
		},

		function testDetachedJobUpdateFromDisk(test) {
			// An update for a detached job that the daemon no longer has in memory recovers the
			// job from its state file as a restart does: from a file of the daemon only, with
			// the identity and code of its saved Event, and without the PID of its runner,
			// which has finished and whose PID may belong to another process by now.
			var c = ctx();
			var cronicle = c.cronicle;
			var event = identityEvent( 'unitjobstatedetachedupdate' );
			var original_response = cronicle.handleChildResponse;
			var responses = {};
			var sleeper = cp.spawn( 'sleep', ['30'], { detached: true, stdio: 'ignore' } );
			var ids = [ 'junitupdateforged', 'junitupdatetrusted', 'junitupdatecomplete' ];
			var stateFile = function(id) { return path.join( jobsDir(), id + '-detached.json' ); };
			var complete_file = path.join( c.server.config.get('queue_dir'), 'junitupdatecomplete-complete.json' );
			var stale = function(id) {
				return {
					id: id, event: event.id, detached: 1, pid: sleeper.pid, pid_start: ProcessGroup.startTimeOf(sleeper.pid) || '1',
					hostname: c.server.hostname, time_start: Tools.timeNow(), plugin: 'unitotherplug', target: 'unitotherhost',
					identity: Tools.copyHash(identity, true), params: { script: injected_script, annotate: 1, json: 0 }
				};
			};

			var finish = function() {
				cronicle.handleChildResponse = original_response;
				ids.forEach( function(id) {
					delete cronicle.activeJobs[id];
					cronicle.removeJobIdentity( id );
					fs.rmSync( stateFile(id), { force: true } );
				} );
				fs.rmSync( complete_file, { force: true } );
				try { process.kill( -sleeper.pid, 'SIGKILL' ); } catch (e) {;}
				api( 'delete_event', { id: event.id }, function() { test.done(); } );
			};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				cronicle.handleChildResponse = function(job, worker, update) {
					responses[ job.id ] = { job: job, worker: worker, update: update };
				};

				writeJobFile( stateFile('junitupdateforged'), stale('junitupdateforged'), 0o646 );
				writeJobFile( stateFile('junitupdatetrusted'), stale('junitupdatetrusted') );
				cronicle.detachedJobUpdate({ id: 'junitupdateforged', complete: 1, code: 0 });
				cronicle.detachedJobUpdate({ id: 'junitupdatetrusted', complete: 1, code: 0 });

				poll( function() { return !!responses['junitupdatetrusted']; }, function() {
					var trusted = responses['junitupdatetrusted'];
					test.ok( !responses['junitupdateforged'] && !cronicle.activeJobs['junitupdateforged'], "Update recovers no job from an untrusted file" );
					test.ok( !!trusted, "Update recovers the job from the file of the daemon" );
					test.ok( trusted && trusted.update.complete && trusted.worker.child_exited, "Recovered job gets the update" );
					test.ok( trusted && (trusted.job.pid === 0), "Recovered job keeps no PID of its finished runner" );
					test.ok( !cronicle.kids[ sleeper.pid ], "Process under the PID of the finished runner is not tracked" );
					test.ok( trusted && IdentityToken.isSameIdentity(trusted.job.identity, identity), "Recovered job keeps the identity of its Event" );
					test.ok( trusted && (trusted.job.plugin == 'shellplug') && (trusted.job.params.script == saved_script), "Recovered job with an identity gets the code of its Event" );

					// at startup: the runner finished while the daemon was stopped
					writeJobFile( stateFile('junitupdatecomplete'), stale('junitupdatecomplete') );
					fs.writeFileSync( complete_file, JSON.stringify({ action: 'detachedJobUpdate', id: 'junitupdatecomplete', complete: 1, code: 0 }) );
					cronicle.recoveredJobLogs = false;
					cronicle.recoverJobLogs();
					poll( function() { return !!cronicle.activeJobs['junitupdatecomplete']; }, function() {
						var job = cronicle.activeJobs['junitupdatecomplete'];
						test.ok( !!job, "Job whose runner finished while stopped is recovered" );
						test.ok( job && (job.pid === 0), "Job whose runner finished while stopped keeps no PID" );
						test.ok( !cronicle.kids[ sleeper.pid ], "Process under the PID of that runner is not tracked" );
						test.ok( isAlive(sleeper.pid), "Process under the PID of that runner is left alone" );
						finish();
					} );
				} );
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
