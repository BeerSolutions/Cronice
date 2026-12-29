// Cronice Job Isolation Layer
// Runs the jobs of an isolated Event as a temporary user, which systemd allocates
// when the job starts and releases when it ends (DynamicUser=), in a transient
// service unit.  No account is created on the server, and no two running jobs share
// a user, so they cannot read each other's tokens, logs or working directories.

var fs = require('fs');
var path = require('path');
var cp = require('child_process');

var Class = require("pixl-class");
var Tools = require("pixl-tools");

// systemd-run and systemctl run with this search path, never the one of the job
var SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

// Paths go into unit properties, where systemd splits words and expands "$" and "%",
// so they may only hold characters that need no quoting.
var RE_UNIT_PATH = /^\/[\w\/\.\-]*$/;

// names that systemd accepts in an environment file
var RE_ENV_NAME = /^[A-Za-z_]\w*$/;

// set by systemd for the temporary user, or meaningless for it
var USER_ENV = ['USER', 'USERNAME', 'LOGNAME', 'SHELL', 'HOME'];

// the persistent directories of Events, below /var/lib (StateDirectory=)
var STATE_DIR = 'cronice-state';

// states of a unit whose processes, or commands after them, may still run
var RE_UNIT_RUNNING = /^(active|activating|deactivating|reloading|refreshing)$/;

// the oldest systemd with all that isolated jobs use (systemd-run --expand-environment)
var MIN_SYSTEMD_VERSION = 254;

// what the built-in Plugins need of the Cronice directory, which is hidden from the job
var CODE_DIRS = ['bin', 'lib', 'node_modules'];

// What an isolated job gets of the daemon's environment: where programs are, and the
// language and time zone.  The rest belongs to the daemon, whose service may be given
// secrets through its environment.
var RE_DAEMON_ENV = /^(PATH|LANG|LANGUAGE|LC_\w+|TZ)$/;

// What the output of an isolated job may not set, directly or through update_event: which
// Event runs next and with what params (a chain reaction runs its target with the rights
// of the daemon, as root for a target that is not isolated), and where the daemon sends
// the job's result (web hooks and e-mails carry the daemon's own settings for them).
// These are for the users of its Event to decide, not for the code that it runs.
var ISOLATED_OUTPUT_KEYS = ['chain', 'chain_error', 'chain_params', 'web_hook', 'notify_success', 'notify_fail'];

module.exports = Class.create({

	setupIsolation: function(owner_uid) {
		// called on all servers at startup, before any job runs: the environment files
		// of isolated jobs hold their parameters, so only the daemon may read them
		this.secureLogSubdir( this.getIsolationDir(), owner_uid, 0o700 );

		// whether this server can run isolated jobs, checked once, as it rarely changes
		this.isolationError = this.checkIsolationHost();
		if (this.isolationError) {
			var msg = "Isolated jobs cannot run on this server: " + this.isolationError;
			if (process.getuid() === 0) this.logError('isolation', msg);
			else this.logDebug(2, msg);
		}

		// environment files of units that outlived a previous daemon (see cleanupIsolationFiles)
		this.server.on('minute', this.cleanupIsolationFiles.bind(this));
	},

	getIsolationDir: function() {
		return path.resolve( this.server.config.get('log_dir'), 'isolation' );
	},

	getIsolationEnvFile: function(job_id) {
		return path.join( this.getIsolationDir(), job_id + '.env' );
	},

	getIsolationResultFile: function(job_id) {
		// how the unit ended, as systemd tells it to ExecStopPost= ($SERVICE_RESULT)
		return path.join( this.getIsolationDir(), job_id + '.result' );
	},

	getIsolationUnit: function(job) {
		// The temporary user is named after the unit, and lives as long as it does.
		return 'cronice-job-' + job.id + '.service';
	},

	getStateDir: function(event_id) {
		// The persistent directory of an Event, as its job sees it.  The Event ID never
		// changes, so the directory outlives a new title.
		return path.join( '/var/lib', STATE_DIR, event_id );
	},

	getStateDirError: function(event_id) {
		// Whether a unit on this server still uses the persistent directory of an Event, such as
		// a job that outlived a crash of the daemon, which no longer counts as running.  systemd
		// would take the directory away from it.  Returns an error message, or ''.
		var units = '';
		try {
			units = cp.execFileSync( 'systemctl', ['show', '--property=Id,ActiveState,StateDirectory', 'cronice-job-*.service'],
				{ env: { PATH: SYSTEM_PATH }, encoding: 'utf8' } );
		}
		catch (err) { return "Could not check who uses the persistent directory of the event: " + err.message; }

		var user = units.split("\n\n").map( function(text) {
			var unit = {};
			text.split("\n").forEach( function(line) {
				var idx = line.indexOf('=');
				if (idx > 0) unit[ line.slice(0, idx) ] = line.slice(idx + 1);
			} );
			return unit;
		} ).find( function(unit) {
			return (unit.StateDirectory == STATE_DIR + '/' + event_id) && RE_UNIT_RUNNING.test(unit.ActiveState);
		} );
		return user ? ("An earlier job of this event still runs on this server and uses its persistent directory: " + user.Id) : '';
	},

	getIsolationError: function() {
		// Whether this server can run isolated jobs, as checked at startup.  Returns an error message.
		if (this.isolationError === undefined) this.isolationError = this.checkIsolationHost();
		return this.isolationError;
	},

	checkIsolationHost: function() {
		// Returns an error message, or '' if this server can run isolated jobs.
		if (process.platform != 'linux') return "Isolated jobs need Linux with systemd.";
		if (process.getuid() !== 0) return "Isolated jobs need Cronice to run as root, which starts them through systemd.";
		if (!fs.existsSync('/run/systemd/system')) return "Isolated jobs need systemd as the init system of the server.";

		var version = '';
		try { version = cp.execFileSync( 'systemd-run', ['--version'], { env: { PATH: SYSTEM_PATH }, encoding: 'utf8' } ); }
		catch (err) { return "Isolated jobs need systemd-run, which failed: " + err.message; }
		var match = version.match(/^systemd (\d+)/);
		if (!match || (parseInt(match[1], 10) < MIN_SYSTEMD_VERSION)) {
			return "Isolated jobs need systemd " + MIN_SYSTEMD_VERSION + " or newer, this server has: " + (version.split("\n")[0] || 'unknown');
		}

		var config_dir = this.getConfigDir();
		if (config_dir && (path.dirname(config_dir) == '/')) {
			return "Isolated jobs need the configuration file in a directory of its own, which they cannot see, not in " + config_dir;
		}

		var nsswitch = '';
		try { nsswitch = fs.readFileSync( '/etc/nsswitch.conf', 'utf8' ); }
		catch (err) { nsswitch = ''; }
		var nss_error = this.getNssSystemdError( nsswitch );
		if (nss_error) return nss_error;

		// nss-systemd always resolves root, if its library is there
		try { cp.execFileSync( 'getent', ['-s', 'systemd', 'passwd', 'root'], { env: { PATH: SYSTEM_PATH }, stdio: 'ignore' } ); }
		catch (err) {
			return "Isolated jobs need nss-systemd, which /etc/nsswitch.conf names, but which does not resolve users: " +
				"install its library (libnss_systemd.so.2, package libnss-systemd).";
		}
		return '';
	},

	getNssSystemdError: function(nsswitch) {
		// The daemon hands the job's files to the temporary user by name, which only
		// nss-systemd resolves: it must be a source of the passwd and group databases.
		var missing = ['passwd', 'group'].filter( function(db) {
			var line = nsswitch.split("\n").map( function(line) { return line.replace(/#.*$/, ''); } ).filter( function(line) {
				return line.match( new RegExp('^\\s*' + db + '\\s*:') );
			} ).pop() || '';
			return !line.replace(/^[^:]*:/, '').split(/\s+/).includes('systemd');
		} );
		if (!missing.length) return '';
		return "Isolated jobs need nss-systemd, which resolves the names of temporary users: add 'systemd' to the " +
			missing.join(' and ') + " lines of /etc/nsswitch.conf (package libnss-systemd).";
	},

	getConfigDir: function() {
		// The directory of the configuration file, wherever a symlink or --config puts it, or ''.
		if (!this.server.configFile) return '';
		try { return path.dirname( fs.realpathSync( this.server.configFile ) ); }
		catch (err) { return ''; }
	},

	getIsolationPrivateDirs: function() {
		// Directories hidden from isolated jobs: the Cronice directory, which holds the
		// configuration and by default the storage, logs and queue, the directory of the
		// configuration file, and wherever the configuration puts storage, logs, log archives,
		// job log copies, the queue and releases.  Storage writes its records readable by all,
		// and the logs of the daemon tell about every job.  Returns existing directories,
		// none inside another.
		var config = this.server.config;
		var dirs = [ process.cwd(), this.getConfigDir(), config.get('log_dir'), config.get('queue_dir'), config.get('copy_job_logs_to') ];

		var archive = (config.get('log_archive_path') || '').replace(/\[.*$/, '');
		if (archive) dirs.push( archive.match(/\/$/) ? archive : path.dirname(archive) );

		var releases = config.get('releases') || {};
		if (releases.base_dir) dirs.push( releases.base_dir );

		var engine = this.storage.engine || {};
		[ engine, engine.docEngine, engine.binaryEngine ].forEach( function(item) {
			if (item && item.baseDir) dirs.push( item.baseDir );
		} );
		if (this.storage.transDir) dirs.push( this.storage.transDir );

		dirs = dirs.filter( function(dir) {
			if (!dir) return false;
			try { return fs.statSync(dir).isDirectory(); }
			catch (err) { return false; }
		} ).map( function(dir) { return path.resolve(dir); } ).sort();

		return dirs.filter( function(dir, idx) {
			return !dirs.slice(0, idx).some( function(parent) { return (dir == parent) || dir.startsWith(parent.replace(/\/$/, '') + '/'); } );
		} );
	},

	isIsolatedJobDaemonEnv: function(key) {
		// whether an isolated job gets this variable of the daemon's environment (see RE_DAEMON_ENV)
		return RE_DAEMON_ENV.test(key);
	},

	limitIsolatedJobOutput: function(job, data) {
		// Remove from the output of an isolated job what it may not set (see ISOLATED_OUTPUT_KEYS).
		var update = Tools.isaHash(data.update_event) ? data.update_event : {};
		var ignored = ISOLATED_OUTPUT_KEYS.filter( function(key) { return (key in data) || (key in update); } );
		if (!ignored.length) return;
		this.logError('isolation', "Ignored the " + ignored.join(', ') + " set by the output of isolated job: " + job.id);
		ISOLATED_OUTPUT_KEYS.forEach( function(key) { delete data[key]; delete update[key]; } );
	},

	getIsolationMemoryLimit: function(job) {
		return job.memory_limit || this.server.config.get('job_memory_max') || 0;
	},

	getIsolationCPULimit: function(job) {
		return job.cpu_limit || this.server.config.get('job_cpu_max') || 0;
	},

	getIsolatedJobAbortReason: function(job) {
		// Why systemd stopped an isolated job that Cronice did not abort, as the abort
		// reason of the same limit of other jobs, or ''.  Consumes the result file.
		var file = this.getIsolationResultFile( job.id );
		var result = '';
		try { result = fs.readFileSync( file, 'utf8' ).trim(); fs.rmSync( file, { force: true } ); }
		catch (err) { return ''; }
		if (result != 'oom-kill') return '';
		return "Exceeded memory limit of " + Tools.getTextFromBytes( this.getIsolationMemoryLimit(job) );
	},

	prepareIsolatedJob: function(job, child_opts, child_cmd, child_args) {
		// Wrap the job's command in a transient service unit with a temporary user.
		// Returns { cmd, args } to spawn instead, with child_opts changed to suit it, or
		// { error }.  systemd-run passes its standard input, output and error on to the
		// job (--pipe), waits for it (--wait), and exits with the job's exit code.
		var error = this.getIsolationError();
		if (!error && job.keep_state) error = this.getStateDirError( job.event );
		if (error) return { error: error };

		var unit = this.getIsolationUnit(job);
		var name = unit.replace(/\.service$/, '');
		var runtime_dir = path.join( '/run', name );
		var env_file = this.getIsolationEnvFile( job.id );

		// The job's own files belong to the temporary user while it exists: systemd knows
		// its UID only once the unit starts, and gives them back to the daemon before it
		// releases the UID for another unit.
		var files = [ job.log_file ];
		var identity_dir = '';
		if (job.identity) {
			var identity_files = this.getJobIdentityFiles( job.id );
			identity_dir = identity_files.dir;
			files.push( identity_files.token );
			if (fs.existsSync(identity_files.gcp)) files.push( identity_files.gcp );
		}

		// Everything of Cronice is hidden, then the job's own files are mounted back:
		// its log, its token directory (a refresh replaces the token file there), its
		// release, the code of the built-in Plugins, and the directory of its environment
		// and result files, which only the daemon can enter.
		var private_dirs = this.getIsolationPrivateDirs();
		var code_dirs = CODE_DIRS.map( function(dir) { return path.resolve(dir); } ).filter( function(dir) { return fs.existsSync(dir); } );
		var release_dir = this.getReleaseJobDir(job);
		var isolation_dir = this.getIsolationDir();
		var result_file = this.getIsolationResultFile( job.id );

		var unsafe = files.concat( [env_file, result_file, release_dir, identity_dir, job.keep_state ? this.getStateDir(job.event) : ''], private_dirs, code_dirs ).filter( function(file) {
			return file && !RE_UNIT_PATH.test(file);
		} );
		if (unsafe.length) {
			return { error: "Isolated jobs need paths of letters, digits and the characters / . _ - only: " + unsafe.join(', ') };
		}

		// A relative command is relative to the Plugin's working directory, as for other
		// jobs, but the job itself starts in its private runtime directory.
		if (child_cmd.indexOf('/') > -1) child_cmd = path.resolve( child_opts.cwd, child_cmd );

		var env = Object.assign( {}, child_opts.env );
		USER_ENV.forEach( function(key) { delete env[key]; } );
		env.HOME = runtime_dir;
		env.PWD = runtime_dir;
		try {
			fs.writeFileSync( env_file, this.getIsolationEnvText(env), { mode: 0o600 } );
		}
		catch (err) {
			return { error: "Failed to write the environment file: " + err.message };
		}

		try { fs.rmSync( result_file, { force: true } ); }
		catch (err) {
			return { error: "Failed to delete the result file: " + err.message };
		}

		var owner = process.getuid() + ':' + process.getgid();
		var args = [
			'--quiet', '--pipe', '--wait', '--collect', '--expand-environment=no', '--service-type=exec',
			'--unit=' + unit,
			'--property=DynamicUser=yes',
			// processes of other users, the daemon's included, are not even listed
			'--property=ProtectProc=invisible',
			// ProtectProc= leaves /run/lock writable for all, where files would outlive the
			// unit, and shared memory and IPC objects are shared with the server: the job
			// gets a read-only /run/lock, and /dev/shm and IPC of its own
			'--property=ReadOnlyPaths=-/run/lock',
			'--property=TemporaryFileSystem=/dev/shm:mode=1777',
			'--property=PrivateIPC=yes',
			'--property=EnvironmentFile=' + env_file,
			'--property=RuntimeDirectory=' + name,
			'--property=RuntimeDirectoryMode=0700',
			'--property=WorkingDirectory=' + runtime_dir
		];
		// The persistent directory of the Event.  systemd creates it in /var/lib/private, which only
		// root can enter, gives it with all its files to the temporary user when the unit starts,
		// and shows the job no directory of another Event there.
		if (job.keep_state) {
			args.push( '--property=StateDirectory=' + STATE_DIR + '/' + job.event );
			args.push( '--property=StateDirectoryMode=0700' );
		}
		private_dirs.forEach( function(dir) {
			args.push( '--property=TemporaryFileSystem=' + dir + ':ro' );
		} );
		code_dirs.forEach( function(dir) {
			args.push( '--property=BindReadOnlyPaths=' + dir );
		} );
		// The whole file system is read-only for the job, apart from its own log (JOB_LOG).
		// The directory of the environment and result files, which only root can enter, is
		// writable for ExecStopPost=, and the token directory, which the daemon owns, for the
		// chown of ExecStartPre=: both run in the mounts of the unit.
		args.push( '--property=BindPaths=' + job.log_file );
		args.push( '--property=BindPaths=' + isolation_dir );
		if (identity_dir) args.push( '--property=BindPaths=' + identity_dir );
		if (release_dir) {
			// The job's own version is mounted back, so the job reaches it even though its
			// slug directory is closed to all other accounts.  A release check closes it as
			// well, but may not have run since the Event became isolated.
			this.setReleaseDirMode( job.release.slug, true );
			args.push( '--property=BindReadOnlyPaths=' + release_dir );
		}

		// The limits of the Event, its Category or the server, which Cronice enforces on
		// other jobs by watching their processes, are enforced by the kernel here: systemd
		// kills the job at its memory limit, and slows it down to its CPU limit.
		var memory_limit = this.getIsolationMemoryLimit(job);
		if (memory_limit) {
			args.push( '--property=MemoryMax=' + memory_limit );
			args.push( '--property=MemorySwapMax=0' );
		}
		var cpu_limit = this.getIsolationCPULimit(job);
		if (cpu_limit) args.push( '--property=CPUQuota=' + cpu_limit + '%' );

		args.push( '--property=ExecStartPre=+chown -h -- ${USER}: ' + files.join(' ') );
		args.push( '--property=ExecStopPost=-+chown -h -- ' + owner + ' ' + files.join(' ') );
		// for the abort reason of a job that systemd killed (see getIsolatedJobAbortReason)
		args.push( '--property=ExecStopPost=-+/bin/sh -c \'echo "$$SERVICE_RESULT" > ' + result_file + '\'' );
		args.push( '--', child_cmd );

		// systemd-run itself runs as the daemon, with a clean environment
		child_opts.cwd = process.cwd();
		child_opts.env = { PATH: SYSTEM_PATH };
		delete child_opts.uid;
		delete child_opts.gid;

		return { cmd: 'systemd-run', args: args.concat( child_args ) };
	},

	getIsolationEnvText: function(env) {
		// systemd's environment file format: a double-quoted value may span lines, and
		// a backslash keeps the next " \ ` or $ as it is.
		var lines = [];
		for (var key in env) {
			if (!RE_ENV_NAME.test(key)) continue;
			lines.push( key + '="' + ('' + env[key]).replace(/[\\"`$]/g, '\\$&') + '"' );
		}
		return lines.join("\n") + "\n";
	},

	removeIsolationFiles: function(job_id) {
		var self = this;
		[ this.getIsolationEnvFile(job_id), this.getIsolationResultFile(job_id) ].forEach( function(file) {
			try { fs.rmSync( file, { force: true } ); }
			catch (err) {
				self.logError('job', "Failed to delete the file of isolated job: " + file + ": " + err);
			}
		} );
	},

	cleanupIsolationFiles: function() {
		// after startup recovery and once a minute: delete the files of jobs that died with
		// a previous daemon.  A unit that still runs reads its file once more when it stops,
		// so its files go once it has stopped.
		var self = this;
		var entries = [];
		try { entries = fs.readdirSync( this.getIsolationDir() ); }
		catch (err) { return; }

		entries.forEach( function(file) {
			var job_id = file.replace(/\.(env|result)$/, '');
			if ((job_id == file) || !job_id.match(/^\w+$/) || self.activeJobs[job_id]) return;
			var state = '';
			try { state = cp.execFileSync( 'systemctl', ['is-active', self.getIsolationUnit({ id: job_id })], { env: { PATH: SYSTEM_PATH }, encoding: 'utf8' } ); }
			catch (err) { state = '' + (err.stdout || ''); }
			if (RE_UNIT_RUNNING.test(state.trim())) return;
			self.logDebug(5, "Deleting the leftover environment file of isolated job: " + job_id);
			self.removeIsolationFiles( job_id );
		} );
	},

	signalIsolatedJob: function(job, signal) {
		// The job runs in its unit, not as a child of systemd-run, so signals go through
		// systemd: SIGTERM to the main process, as for other jobs, SIGKILL to all of them.
		// systemd-run exits once the unit has stopped.
		var self = this;
		var whom = (signal == 'SIGKILL') ? 'all' : 'main';
		cp.execFile( 'systemctl', ['kill', '--kill-whom=' + whom, '--signal=' + signal, this.getIsolationUnit(job)],
			{ env: { PATH: SYSTEM_PATH } },
			function(err, stdout, stderr) {
				// the unit may have stopped in the meantime
				if (err) self.logDebug(4, "Could not signal isolated job " + job.id + ": " + (stderr || err.message).trim());
			}
		);
	}

});
