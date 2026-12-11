// Cronicle Workload Identity Layer
// Signs short-lived OIDC tokens for jobs, so they can use Workload Identity
// Federation instead of static cloud keys.  Only the master holds the signing
// keys.  Every server writes the tokens of its own jobs into private files.

var fs = require('fs');
var path = require('path');

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var IdentityToken = require('./identity-token.js');

module.exports = Class.create({

	setupIdentity: function(owner_uid) {
		// called on all servers at startup, before any job runs
		var self = this;

		this.identityKeys = null;    // master: signing key set from storage
		this.identityIssued = {};    // master: job ID -> time of next token refresh
		this.identityLaunches = {};  // master: job ID -> job whose first token is issued at launch
		this.identityTokens = {};    // all: job ID -> latest token delivered for a local job

		// The directory is traversable but not listable.  Each job directory is
		// owned by the daemon, and each file by the job's user with mode 0600.
		this.secureLogSubdir( this.getIdentityDir(), owner_uid, 0o711 );

		// OpenID Provider discovery, for providers that fetch keys from the issuer
		this.web.addURIHandler( /^\/\.well-known\/openid-configuration(\?|$)/, "OIDC Discovery", function(args, callback) {
			self.sendIdentityJSON( IdentityToken.getDiscovery( self.getIdentityIssuer() ), callback );
		} );

		this.web.addURIHandler( /^\/\.well-known\/jwks\.json(\?|$)/, "OIDC JWKS", function(args, callback) {
			self.getIdentityKeySet( function(err, set) {
				if (err) return callback( "500 Internal Server Error", { 'Content-Type': 'text/plain' }, "Signing keys are not available.\n" );
				self.sendIdentityJSON( IdentityToken.getPublicJWKS(set, Tools.timeNow(true)), callback );
			} );
		} );

		this.server.on('minute', this.pruneIdentityTokens.bind(this));
	},

	sendIdentityJSON: function(json, callback) {
		callback( "200 OK", {
			'Content-Type': 'application/json',
			'Cache-Control': 'public, max-age=300'
		}, JSON.stringify(json) + "\n" );
	},

	getIdentityDir: function() {
		return path.resolve( this.server.config.get('log_dir'), 'identity' );
	},

	getIdentityIssuer: function() {
		// issuer must match the provider configuration exactly, so strip trailing slashes
		var issuer = this.server.config.get('identity_issuer') || this.server.config.get('base_app_url') || '';
		return ('' + issuer).replace(/\/+$/, '');
	},

	getDaemonUid: function() {
		// the daemon's user, which can read the token files of every job
		return process.getuid();
	},

	getUserKey: function(uid) {
		// One key per user of this server, whether a Plugin gives its name or number.
		// As in launchLocalJob, no user, or a value equal to the daemon's uid that names
		// no user (such as "1000.0"), is the daemon's.  A name unknown here may exist on
		// other servers.
		var daemon = 'uid:' + this.getDaemonUid();
		if (!uid) return daemon;
		var user = Tools.getpwnam( uid, true );
		if (user) return 'uid:' + user.uid;
		if (uid == this.getDaemonUid()) return daemon;
		return ('' + uid).match(/^\d+$/) ? ('uid:' + parseInt(uid, 10)) : ('name:' + uid);
	},

	isDaemonUser: function(uid) {
		// whether a Plugin user is the daemon's user on this server
		return this.getUserKey(uid) === 'uid:' + this.getDaemonUid();
	},

	getIdentityUsers: function(callback) {
		// The saved Events and the active jobs of each user (see collectIdentityUsers).
		var self = this;
		this.storage.listGet( 'global/schedule', 0, 0, function(err, events) {
			if (err && (err.code != 'NoSuchKey')) return callback(err);
			self.storage.listGet( 'global/plugins', 0, 0, function(err, plugins) {
				if (err && (err.code != 'NoSuchKey')) return callback(err);
				callback( null, self.collectIdentityUsers( events || [], plugins || [] ) );
			} );
		} );
	},
	
	collectIdentityUsers: function(events, plugins) {
		// These Events and the active jobs of each user, by user key, split into those
		// with an identity and the others.  Jobs of the daemon's user never get an
		// identity (see launchLocalJob), so they are left out.
		var self = this;
		
		// Each user is looked up once: a name unknown here runs getent every time,
		// which blocks.  The type is part of the key, as 0 is no user but "0" is root.
		var keys = Object.create(null);
		var getKey = function(uid) {
			var id = typeof(uid) + ':' + uid;
			if (!(id in keys)) keys[id] = self.getUserKey( uid );
			return keys[id];
		};
		var plugin_keys = Object.create(null);
		plugins.forEach( function(plugin) { plugin_keys[ plugin.id ] = getKey( plugin.uid ); } );
		
		var daemon = 'uid:' + this.getDaemonUid();
		var users = {};
		var add = function(key, item) {
			if (key === daemon) return;
			if (!users[key]) users[key] = { identity: [], other: [] };
			users[key][ item.identity ? 'identity' : 'other' ].push( item );
		};
		// isolated Events and jobs run as temporary users of their own (see prepareIsolatedJob)
		events.forEach( function(event) {
			if (event.isolated) return;
			if (event.plugin in plugin_keys) add( plugin_keys[event.plugin], { id: event.id, title: event.title, identity: !!event.identity } );
		} );
		Tools.hashValuesToArray( this.getAllActiveJobs(true) ).forEach( function(job) {
			if (job.isolated) return;
			add( getKey(job.uid), { id: job.id, event: job.event, title: "running job " + job.id + " of " + job.event_title, identity: !!job.identity } );
		} );
		return users;
	},

	getIdentityUserConflict: function(users, plugin, event) {
		// A user that runs jobs with an identity runs no other jobs, as they could read
		// the tokens.  Returns an error message if the Event (or a job of it) with this
		// Plugin would break that, given getIdentityUsers.  An isolated Event does not
		// run its jobs as the Plugin's user.
		if (event.isolated) return '';
		var user = users[ this.getUserKey(plugin.uid) ];
		if (!user) return '';
		var conflicts = user[ event.identity ? 'other' : 'identity' ].filter( function(item) {
			return item.id !== event.id;
		} );
		if (!conflicts.length) return '';
		
		// a running job of the Event itself is in the way only until it ends
		var own = conflicts.filter( function(item) { return event.id && (item.event === event.id); } ).length;
		var advice = (own == conflicts.length) ? "Abort the running jobs of this event, or wait for them to finish, and try again." :
			("Use a Plugin that runs jobs as another user" + (own ? ", and abort the running jobs of this event or wait for them to finish." : "."));
		
		return "Jobs with and without a workload identity cannot run as the same user, as the others could read the tokens. " +
			"Plugin '" + plugin.title + "' runs jobs as the user of " + (event.identity ? "these without an identity: " : "these with an identity: ") +
			conflicts.map( function(item) { return item.title + " (" + item.id + ")"; } ).join(', ') + ". " + advice;
	},

	getIdentityUserError: function(plugin) {
		// Jobs with an identity must run as a user of their own: jobs of the daemon's
		// user can read every token file and the signing keys.  Returns an error message.
		if (!this.isDaemonUser(plugin.uid)) return '';
		return "Jobs with a workload identity cannot run as the user that Cronice runs as, who can read the tokens of all jobs. " +
			"Set 'Run as User (UID)' of Plugin '" + plugin.title + "' to a dedicated system account, or use a Plugin that has one.";
	},

	getJobIdentityFiles: function(job_id) {
		var dir = path.join( this.getIdentityDir(), job_id );
		return {
			dir: dir,
			token: path.join(dir, 'token'),
			gcp: path.join(dir, 'gcp-credentials.json')
		};
	},

	getIdentityKeySet: function(callback) {
		// master serves keys from memory, other servers read them from storage
		if (this.identityKeys) return callback( null, this.identityKeys );
		this.storage.get( 'global/identity_keys', function(err, set) {
			if (err || !set || !set.keys) return callback( err || new Error("No signing keys") );
			callback( null, set );
		} );
	},

	loadIdentityKeys: function(done) {
		// called when we become master, and again at job launch while the keys are
		// missing (startup, storage errors): load the signing keys, or create them.
		// Concurrent calls share a single load.
		var self = this;
		if (this.identityLoading) {
			if (done) this.identityLoading.push( done );
			return;
		}
		this.identityLoading = done ? [ done ] : [];

		var callback = function(err) {
			var callbacks = self.identityLoading;
			delete self.identityLoading;
			callbacks.forEach( function(cb) { cb(err); } );
		};

		this.storage.get( 'global/identity_keys', function(err, set) {
			if (!err && IdentityToken.getSigningKey(set)) {
				// tighten a key file written by an older version, or restored from a backup
				self.protectIdentityKeys();
				self.identityKeys = set;
				self.logDebug(5, "Loaded workload identity signing keys", { keys: IdentityToken.getKeySummary(set) });
				return callback();
			}
			if (err && (err.code != 'NoSuchKey')) {
				// never replace keys we could not read, as providers may trust them
				self.logError('identity', "Failed to load workload identity signing keys: " + err);
				return callback(err);
			}

			set = IdentityToken.createKeySet( Tools.timeNow(true) );
			self.storeIdentityKeys( set, function(err) {
				if (err) {
					self.logError('identity', "Failed to store workload identity signing keys: " + err);
					return callback(err);
				}
				self.identityKeys = set;
				self.logDebug(3, "Created workload identity signing keys", { keys: IdentityToken.getKeySummary(set) });
				callback();
			} );
		} );
	},

	rotateIdentityKeys: function(callback) {
		// promote the next key to signing, keep retired keys for verification
		var self = this;
		if (!this.identityKeys) return callback( new Error("Signing keys are not loaded") );
		if (this.identityRotating) return callback( new Error("Key rotation is already in progress") );

		var set = IdentityToken.rotateKeySet( Tools.copyHash(this.identityKeys, true), Tools.timeNow(true) );
		if (set.error) return callback( new Error(set.error) );

		this.identityRotating = true;
		this.storeIdentityKeys( set, function(err) {
			self.identityRotating = false;
			if (err) return callback(err);

			self.identityKeys = set;
			self.logDebug(3, "Rotated workload identity signing keys", { keys: IdentityToken.getKeySummary(set) });
			callback( null, set );
		} );
	},

	storeIdentityKeys: function(set, callback) {
		// the key set holds the private signing keys
		var self = this;
		this.protectIdentityKeys(); // before the write, for the directories it passes through
		this.storage.put( 'global/identity_keys', set, function(err) {
			if (!err) self.protectIdentityKeys();
			callback(err);
		} );
	},

	protectIdentityKeys: function() {
		// Storage writes every record with the default file mode, readable by other
		// accounts under the usual umask: first to a temporary file in its _temp
		// directory, which it then renames into the directory of the record.  Restrict
		// both directories and the key file to the daemon's account.  The directory of
		// the key file is a leaf of the hashed tree, so other records stay readable as
		// before.  Engines without local files must be protected by their own means.
		var self = this;
		var engine = this.storage.engine;
		if (engine && engine.docEngine) engine = engine.docEngine; // Hybrid
		if (!engine || (typeof(engine.getFilePath) != 'function')) return;

		var file = engine.getFilePath( 'global/identity_keys' );
		var dir = path.dirname( file );
		var restrict = function(target, mode) {
			try { fs.chmodSync( target, mode ); }
			catch (err) {
				if (err.code != 'ENOENT') self.logError('identity', "Failed to restrict the signing key storage: " + target + ": " + err);
			}
		};

		// storage creates missing directories as it writes, so create this one first,
		// to restrict it before the key file enters it (with the mode storage uses)
		try { fs.mkdirSync( dir, { mode: 0o775, recursive: true } ); }
		catch (err) {
			this.logError('identity', "Failed to create the signing key directory: " + dir + ": " + err);
		}

		if (engine.tempDir) restrict( engine.tempDir, 0o700 );
		restrict( dir, 0o700 );
		restrict( file, 0o600 );
	},

	canIssueIdentity: function() {
		return !!IdentityToken.getSigningKey( this.identityKeys );
	},

	issueJobIdentity: function(job_id) {
		// master: sign a token for a job and deliver it to the job's server.  Takes
		// only an ID: the claims come from the job as the master knows it (being
		// launched, active or pending), never from the caller.
		var key = IdentityToken.getSigningKey( this.identityKeys );
		if (!key) return false;

		var job = this.identityLaunches[ job_id ] || this.findJob( job_id );
		var norm = IdentityToken.normalizeIdentity( job ? job.identity : null );
		if (!job || norm.error || !norm.identity) {
			this.logError('identity', "Refused to issue a workload identity token: no such job with an identity: " + job_id);
			return false;
		}
		job = Tools.mergeHashes( job, { identity: norm.identity } );

		var claims = IdentityToken.getJobClaims( this.getIdentityIssuer(), job, Tools.timeNow(true) );
		var data = { id: job.id, token: IdentityToken.createToken(key, claims), exp: claims.exp };

		if (job.hostname == this.server.hostname) {
			this.receiveJobIdentity( data );
		}
		else {
			var slave = this.slaves[ job.hostname ];
			if (!slave || !slave.socket) return false;
			slave.socket.emit( 'job_identity', data );
		}

		this.identityIssued[ job.id ] = claims.iat + Math.floor( IdentityToken.TOKEN_TTL / 2 );
		this.logDebug(9, "Issued workload identity token for job: " + job.id, {
			hostname: job.hostname, sub: claims.sub, aud: claims.aud, kid: key.kid, exp: claims.exp
		});
		return true;
	},

	identityTick: function() {
		// master: refresh tokens of all active jobs at half of their lifetime,
		// including remote and pending jobs, and jobs adopted after a failover
		var now = Tools.timeNow(true);
		var jobs = this.getAllActiveJobs(true);
		var seen = {};

		for (var key in jobs) {
			var job = jobs[key];
			if (!job.identity || !job.id || job.complete) continue;
			seen[ job.id ] = true;

			if (!this.identityIssued[ job.id ] || (now >= this.identityIssued[ job.id ])) {
				this.issueJobIdentity( job.id );
			}
		}

		for (var id in this.identityIssued) {
			if (!seen[id]) delete this.identityIssued[id];
		}
	},

	receiveJobIdentity: function(data) {
		// store a token for a local job, and replace the file if the job is running
		if (!data || (typeof(data.id) != 'string') || !data.id.match(/^\w+$/) || (typeof(data.token) != 'string') || (typeof(data.exp) != 'number')) return;
		this.identityTokens[ data.id ] = { token: data.token, exp: data.exp };

		var files = this.getJobIdentityFiles( data.id );
		if (!this.activeJobs[ data.id ]) return;

		var stats = null;
		try { stats = fs.lstatSync( files.token ); }
		catch (err) { return; } // job has not started yet, or it runs without files

		try {
			this.writeIdentityFile( files.token, data.token, stats.uid );
			this.logDebug(9, "Refreshed workload identity token file for job: " + data.id);
		}
		catch (err) {
			this.logError('identity', "Failed to refresh workload identity token for job: " + data.id + ": " + err);
		}
	},

	writeIdentityFile: function(file, content, uid) {
		// Atomic replacement, so a job never reads a partial token.  The daemon
		// owns the directory, and exclusive creation refuses existing names.
		var temp_file = file + '.' + Tools.generateUniqueID(16) + '.tmp';
		var fd = fs.openSync( temp_file, 'wx', 0o600 );
		try {
			if (uid != process.getuid()) fs.fchownSync( fd, uid, -1 );
			fs.writeSync( fd, content );
		}
		catch (err) {
			fs.closeSync( fd );
			fs.unlinkSync( temp_file );
			throw err;
		}
		fs.closeSync( fd );
		fs.renameSync( temp_file, file );
	},

	prepareJobIdentity: function(job, child_opts) {
		// write the token (and provider files) for a local job, and add their
		// paths to the child environment.  Returns an error message on failure.
		var entry = this.identityTokens[ job.id ];
		if (!entry) return "No token was issued for this job.";

		var norm = IdentityToken.normalizeIdentity( job.identity );
		if (norm.error) return norm.error;
		var identity = norm.identity;
		var files = this.getJobIdentityFiles( job.id );

		try {
			// a retry reuses the directory of the first attempt
			try { fs.mkdirSync( files.dir, { mode: 0o711 } ); }
			catch (err) { if (err.code != 'EEXIST') throw err; }
			fs.chmodSync( files.dir, 0o711 ); // regardless of the daemon's umask

			this.writeIdentityFile( files.token, entry.token, child_opts.uid );
			if (identity.provider == 'gcp') {
				var config = IdentityToken.getGCPCredentialConfig( identity, files.token );
				this.writeIdentityFile( files.gcp, JSON.stringify(config, null, "\t") + "\n", child_opts.uid );
			}
		}
		catch (err) {
			// keep the token itself, so a retry can try again
			try { fs.rmSync( files.dir, { recursive: true, force: true } ); } catch (e) {;}
			return "Failed to write token files: " + err.message;
		}

		IdentityToken.getConflictingEnv( identity.provider ).forEach( function(key) {
			delete child_opts.env[key];
		} );
		Tools.mergeHashInto( child_opts.env, IdentityToken.getJobEnv(identity, job.id, files) );
		return '';
	},

	removeJobIdentity: function(job_id) {
		// forget the token and delete the job's files
		delete this.identityTokens[ job_id ];
		if (!job_id.match(/^\w+$/)) return;

		try { fs.rmSync( this.getJobIdentityFiles(job_id).dir, { recursive: true, force: true } ); }
		catch (err) {
			this.logError('identity', "Failed to delete workload identity files for job: " + job_id + ": " + err);
		}
	},

	cleanupIdentityFiles: function() {
		// after startup recovery: delete files left behind by jobs that died with
		// the previous daemon.  Resumed detached jobs keep theirs.
		var self = this;
		var dir = this.getIdentityDir();
		var entries = [];
		try { entries = fs.readdirSync( dir ); }
		catch (err) { return; }

		entries.forEach( function(job_id) {
			if (!self.activeJobs[job_id]) {
				self.logDebug(5, "Deleting leftover workload identity files: " + job_id);
				self.removeJobIdentity( job_id );
			}
		} );
	},

	pruneIdentityTokens: function() {
		// forget expired tokens of jobs that are no longer here (e.g. never launched)
		var now = Tools.timeNow(true);
		var pending = {};
		for (var key in (this.internalQueue || {})) {
			var task = this.internalQueue[key];
			if (task.id) pending[ task.id ] = true;
		}
		for (var job_id in this.identityTokens) {
			if (!this.activeJobs[job_id] && !pending[job_id] && (now >= this.identityTokens[job_id].exp)) {
				delete this.identityTokens[job_id];
			}
		}
	}

});
