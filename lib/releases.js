// Cronicle Release Sources
// Keeps a local copy of the newest GitHub release of every release source:
// download, optional .sha256 verification, unpacking into a versioned directory
// and an atomic switch of the "current" symlink.  The primary server checks all
// sources every poll interval, and a signed callback (a GitHub "release" webhook,
// or a CI step) can ask for an early check of one repository.  The callback only
// names a repository: what gets installed is always decided here, the same way
// a periodic check decides it.

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var async = require('async');

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var GitHub = require('./github.js').GitHub;
var Tar = require('./tar.js');

var RE_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.+$)[A-Za-z0-9._-]{1,100}$/;   // no name of dots only: it would be a path segment
var RE_SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;   // lowercase: the slug must name one directory on case-insensitive file systems too
var RE_VERSION_SRC = '[A-Za-z0-9][A-Za-z0-9._+-]{0,99}';
var RE_VERSION = new RegExp('^' + RE_VERSION_SRC + '$');
var RE_ASSET = /^[A-Za-z0-9._+*?{}-]{1,200}$/;
var RE_REPLACED = /^\.replaced-[0-9a-z]+-(.+)$/;

var RECENT_RELEASES = 30;                   // how far back to look for a matching asset
var MAX_ASSET_BYTES = 2 * 1024 * 1024 * 1024;   // compressed archive
var MAX_UNPACKED_BYTES = 8 * 1024 * 1024 * 1024;
var MAX_ARCHIVE_ENTRIES = 200000;
var MAX_CHECKSUM_BYTES = 64 * 1024;
var CALLBACK_RATE = 30;                     // signed callback requests per minute and repository, burst included
var CALLBACK_REPO_INTERVAL = 10;            // seconds between callback checks of one repository

function compileAssetPattern(pattern) {
	// "*" and "?" are wildcards, "{version}" captures the version
	var source = pattern.split(/(\{version\}|\*|\?)/).map( function(part) {
		if (part == '{version}') return '(' + RE_VERSION_SRC + ')';
		if (part == '*') return '.*';
		if (part == '?') return '.';
		return Tools.escapeRegExp(part);
	} ).join('');
	return new RegExp('^' + source + '$');
}

function getReleaseSourceError(release) {
	// validate the release block of an event, returns an error message or ''
	if (typeof(release) != 'object') return "must be an object";
	for (var key in release) {
		if (!key.match(/^(provider|repo|asset|slug)$/)) return "unknown property: " + key;
	}
	if (release.provider !== 'github') return "provider must be 'github'";
	if ((typeof(release.repo) != 'string') || !release.repo.match(RE_REPO)) return "repo must look like 'owner/name'";
	if ((typeof(release.asset) != 'string') || !release.asset.match(RE_ASSET)) return "asset must be a file name pattern of letters, digits and . _ + - * ? {version}";
	if (!release.asset.match(/\.(tar\.gz|tgz)$/)) return "asset must end with .tar.gz or .tgz";
	if (release.asset.replace(/\{version\}/, '').match(/[{}]/)) return "asset may contain {version} once, and no other braces";
	// every "*" is an unbounded wildcard: a failed match backtracks over all of them
	if (release.asset.split('*').length > 2) return "asset may contain * once";
	if ((typeof(release.slug) != 'string') || !release.slug.match(RE_SLUG)) return "slug must be 1-64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit";
	return '';
}

function selectRelease(releases, pattern) {
	// Newest published, non-prerelease release with exactly one matching asset.
	// Returns { release, asset, checksum, version } or null.
	var regexp = compileAssetPattern(pattern);
	var candidates = releases.filter( function(release) {
		return release && !release.draft && !release.prerelease && release.published_at && Array.isArray(release.assets);
	} ).sort( function(a, b) {
		return (Date.parse(b.published_at) - Date.parse(a.published_at)) || (b.id - a.id);
	} );

	for (var idx = 0; idx < candidates.length; idx++) {
		var release = candidates[idx];
		var matches = release.assets.filter( function(asset) {
			return (asset.state == 'uploaded') && regexp.test(asset.name);
		} );
		if (!matches.length) continue;
		if (matches.length > 1) {
			throw new Error("Asset pattern " + pattern + " matches more than one asset of release " + release.tag_name);
		}

		var asset = matches[0];
		var version = regexp.exec(asset.name)[1] || release.tag_name;
		if (!RE_VERSION.test(version)) {
			throw new Error("Release " + release.tag_name + " has no usable version for a directory name: " + version);
		}
		var checksum = release.assets.filter( function(item) {
			return (item.name == asset.name + '.sha256') && (item.state == 'uploaded');
		} )[0] || null;
		return { release: release, asset: asset, checksum: checksum, version: version };
	}
	return null;
}

function isSameRelease(release, source) {
	// One source: the same repository (in any case) and the same asset pattern.
	// Release sources of events and of jobs compare with this, records and status
	// through isSameSource().
	return !!release && (typeof(release.repo) == 'string') &&
		(release.repo.toLowerCase() == source.repo.toLowerCase()) && (release.asset === source.asset);
}

function isSameSource(record, source) {
	// Versions on disk and their status belong to the source that installed them.
	// A slug may have been used by another repository or asset pattern before (an
	// event that was deleted or changed), and what that source left behind is never
	// used for this one.  Records without a source count as another source.
	return !!record && isSameRelease({ repo: record.repo, asset: record.asset_pattern }, source);
}

function isSameAsset(installed, asset) {
	// a version on disk is reused only when it was unpacked from this very asset:
	// a release published again under the same version has a new asset
	return !!installed && (installed.asset_id === asset.id) && (installed.updated_at === asset.updated_at);
}

function parseChecksum(text, name) {
	// "<hex>", "<hex>  <name>" or "<hex> *<name>" lines, as written by sha256sum
	var lines = text.split(/\r?\n/);
	for (var idx = 0; idx < lines.length; idx++) {
		var match = lines[idx].trim().match(/^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/);
		if (match && (!match[2] || (path.basename(match[2].trim()) == name))) return match[1].toLowerCase();
	}
	throw new Error("Checksum file " + name + ".sha256 has no SHA-256 for " + name);
}

function restoreReplacedReleases(releases_dir) {
	// A restart between the two renames of replaceReleaseVersion() leaves a version
	// only as a ".replaced-*" tree, so "current" may point nowhere: move the newest
	// such tree back.  Its asset record was removed before the tree was moved, so
	// the version is not used until the next check installs it again.
	var newest = {};
	fs.readdirSync(releases_dir).forEach( function(name) {
		var match = name.match(RE_REPLACED);
		if (!match || !RE_VERSION.test(match[1]) || fs.existsSync( path.join(releases_dir, match[1]) )) return;
		var mtime = fs.statSync( path.join(releases_dir, name) ).mtimeMs;
		if (!newest[ match[1] ] || (mtime > newest[ match[1] ].mtime)) newest[ match[1] ] = { name: name, mtime: mtime };
	} );
	for (var version in newest) {
		fs.renameSync( path.join(releases_dir, newest[version].name), path.join(releases_dir, version) );
	}
}

module.exports = Class.create({

	releaseConfig: null,

	setupReleases: function(owner_uid) {
		// called at startup on every server, only the primary checks for releases
		var config = this.server.config.get('releases') || {};

		this.releaseStatus = {};   // slug -> status of the last check, for the UI
		this.releaseChecks = {};   // lowercase repo -> coalesced check in progress
		this.releaseLists = {};    // lowercase repo -> last full release list and its ETag
		this.releaseLastPoll = 0;
		this.releaseMasterTime = 0;  // when this server first ticked as the primary
		this.releaseCallbackBuckets = {};  // lowercase repo -> token bucket of signed callbacks
		this.releaseCallbackSweep = Tools.timeNow();
		if (!config.base_dir) return;

		var github = config.github || {};
		var private_key = null;
		if (github.app_id) {
			try { private_key = crypto.createPrivateKey( fs.readFileSync(github.private_key_file) ); }
			catch (err) {
				throw new Error("FATAL ERROR: Cannot read the GitHub App private key file: " + github.private_key_file + ": " + err.message);
			}
		}

		this.releaseConfig = {
			base_dir: path.resolve( config.base_dir ),
			poll_interval: Math.max( 60, parseInt(config.poll_interval, 10) || 300 ),
			keep_versions: Math.max( 2, parseInt(config.keep_versions, 10) || 3 )
		};
		this.github = new GitHub({
			api_url: github.api_url,
			token: github.token,
			app_id: github.app_id,
			private_key: private_key,
			user_agent: 'Cronicle/' + this.server.__version
		});

		// Created before pixl-server changes to the configured uid, so a new directory goes
		// to that user.  An existing one stays as the administrator set it up (it may be
		// shared storage).
		var base_dir = this.releaseConfig.base_dir;
		var created = fs.mkdirSync( base_dir, { recursive: true, mode: 0o755 } );
		if (created && (fs.statSync(base_dir).uid != owner_uid)) fs.chownSync( base_dir, owner_uid, process.getgid() );
		this.server.on('tick', this.releaseTick.bind(this));
		this.setupReleaseCallback(config);
	},

	setupReleaseCallback: function(config) {
		// The callback endpoint exists only with a secret.  With a token as well, its path is
		// /release-callback/<hex SHA-256 of the token>, the way a Flux Receiver derives its
		// webhook path, and /release-callback itself is unknown.
		var secret = config.callback_secret || '';
		var token = String( config.callback_token || '' );
		if (token && !secret) throw new Error("FATAL ERROR: releases.callback_token needs releases.callback_secret, the callback is always signed");
		if (!secret) return;
		if (secret.length < 16) throw new Error("FATAL ERROR: releases.callback_secret must be at least 16 characters long");
		if (token && (token.length < 16)) throw new Error("FATAL ERROR: releases.callback_token must be at least 16 characters long");
		this.releaseCallbackSecret = secret;

		if (!token) {
			// exact path only, so a proxy can expose this one path and nothing else
			this.web.addURIHandler( /^\/release-callback$/, "Release Callback", this.handleReleaseCallback.bind(this) );
			return;
		}
		// The handler matches the shape of the path only, so neither the token nor its digest
		// is in the logged handler list, and the digest is compared in constant time.
		this.releaseCallbackPath = crypto.createHash('sha256').update(token).digest();
		this.web.addURIHandler( /^\/release-callback\/([0-9a-f]{64})$/, "Release Callback", this.handleReleaseCallbackPath.bind(this) );
	},

	handleReleaseCallbackPath: function(args, callback) {
		// A path with another digest is declined, and the web server answers it as it answers
		// any unknown path, before the callback looks at the request.
		var given = Buffer.from( args.matches[1], 'hex' );
		if (!crypto.timingSafeEqual(given, this.releaseCallbackPath)) return callback(false);
		this.handleReleaseCallback(args, callback);
	},

	removeReleaseLeftovers: function() {
		// Temporary directories and links of checks that were cut short by a restart.
		// Only the primary writes here, so this runs before its first poll, never on
		// a worker that shares the directory.
		var base_dir = this.releaseConfig.base_dir;
		var slugs = [];
		try { slugs = fs.readdirSync(base_dir); }
		catch (err) {
			// a shared base_dir may be unavailable after a failover: the check reports it
			this.logError('release', "Cannot clean up release directory " + base_dir + ": " + err.message);
			return;
		}
		slugs.forEach( function(slug) {
			if (!RE_SLUG.test(slug)) return;
			var slug_dir = path.join(base_dir, slug);
			try {
				fs.readdirSync(slug_dir).forEach( function(name) {
					if (name.match(/^\.(tmp|current)-/)) fs.rmSync( path.join(slug_dir, name), { recursive: true, force: true } );
				} );
			}
			catch (err) {;}
			try { restoreReplacedReleases( path.join(slug_dir, 'releases') ); }
			catch (err) {;}
		} );
	},

	releaseTick: function() {
		// start a check of all sources once per poll interval, on the primary only
		if (!this.multi.master || this.releasePolling) return;
		var now = Tools.timeNow(true);
		if (!this.releaseMasterTime) this.releaseMasterTime = now;
		if (!this.releaseJobsKnown() || (now - this.releaseLastPoll < this.releaseConfig.poll_interval)) return;
		if (!this.releaseLastPoll) this.removeReleaseLeftovers();
		this.releaseLastPoll = now;
		this.pollReleases();
	},

	pollReleases: function(callback) {
		// check every repository in turn
		var self = this;
		this.releasePolling = true;

		this.getReleaseSources( function(err, repos) {
			if (err) self.logError('release', "Failed to load release sources: " + err);
			// an Event may have been isolated, or no longer be, since the last check
			for (var key in (repos || {})) repos[key].forEach( function(source) {
				self.setReleaseDirMode( source.slug, source.isolated );
			} );
			async.eachSeries( Object.keys(repos || {}),
				function(key, callback) {
					self.checkReleaseRepo( key, function() { callback(); } );
				},
				function() {
					self.releasePolling = false;
					if (callback) callback();
				}
			);
		} );
	},

	getReleaseSources: function(callback) {
		// Release sources of all events, grouped by lowercase repository.
		// Events that share a slug share one source: the first definition wins.
		var self = this;
		this.storage.listGet( 'global/schedule', 0, 0, function(err, events) {
			if (err && (err.code != 'NoSuchKey')) return callback(err);
			var slugs = {};
			var repos = {};
			(events || []).forEach( function(event) {
				var release = event.release;
				if (!release) return;
				var release_error = getReleaseSourceError(release);
				if (release_error) {
					// saved before a rule was tightened, or written around the API
					self.logError('release', "Event " + event.id + " has an invalid release source, ignoring it: " + release_error);
					return;
				}
				var existing = slugs[release.slug];
				if (existing) {
					if (!isSameRelease(release, existing)) {
						self.logError('release', "Event " + event.id + " uses release directory " + release.slug + " with a different source, ignoring it");
					}
					else if (event.isolated) existing.isolated = true;
					return;
				}
				var source = slugs[release.slug] = { repo: release.repo, asset: release.asset, slug: release.slug, isolated: !!event.isolated };
				var key = release.repo.toLowerCase();
				if (!repos[key]) repos[key] = [];
				repos[key].push(source);
			} );
			callback(null, repos);
		} );
	},

	checkReleaseRepo: function(key, callback) {
		// Check all sources of one repository.  Requests that arrive while a check
		// runs are folded into one more check after it, so a burst of callbacks or a
		// callback during a poll never downloads the same release twice.
		var self = this;
		var check = this.releaseChecks[key];
		if (!check) check = this.releaseChecks[key] = { running: false, again: false, started: 0, callbacks: [] };
		if (callback) check.callbacks.push(callback);
		if (check.running) { check.again = true; return; }
		check.running = true;

		var run = function() {
			check.again = false;
			check.started = Tools.timeNow(true);
			self.getReleaseSources( function(err, repos) {
				var sources = (repos && repos[key]) || [];
				self.syncReleaseRepo(key, sources).catch( function(err) {
					self.logError('release', "Release check failed for " + key + ": " + err);
				} ).then( function() {
					if (check.again) return run();
					check.running = false;
					var callbacks = check.callbacks;
					check.callbacks = [];
					callbacks.forEach( function(callback) { callback(); } );
				} );
			} );
		};
		run();
	},

	syncReleaseRepo: async function(key, sources) {
		// one release list (and one short-lived token) for all sources of a repository
		if (!sources.length) return;
		var self = this;
		var repo = sources[0].repo;
		var access = null;

		try {
			access = await this.github.getAccess(repo);
			var cached = this.releaseLists[key];
			var list = await this.github.listReleases( repo, access.token, cached ? cached.etag : '', RECENT_RELEASES );
			if (list) this.releaseLists[key] = list;
			else list = cached;

			for (var idx = 0; idx < sources.length; idx++) {
				try { await this.syncReleaseSource( sources[idx], list.releases, access.token ); }
				catch (err) { this.setReleaseError( sources[idx], err ); }
			}
		}
		catch (err) {
			sources.forEach( function(source) { self.setReleaseError(source, err); } );
		}
		finally {
			if (access) {
				try { await access.revoke(); }
				catch (err) { this.logError('release', "Failed to revoke GitHub token for " + repo + ": " + err.message); }
			}
		}
	},

	syncReleaseSource: async function(source, releases, token) {
		var pick = selectRelease(releases, source.asset);
		if (!pick) {
			throw new Error("None of the last " + RECENT_RELEASES + " published releases of " + source.repo + " has an asset matching " + source.asset);
		}

		var status = this.getReleaseStatus(source) || { repo: source.repo, asset_pattern: source.asset };
		var checksum = pick.checksum || {};
		var current = this.getSourceReleaseVersion(source);
		var installed = this.getInstalledReleaseAsset(source, pick.version);
		if ((pick.version !== current) || !isSameAsset(installed, pick.asset)) {
			// do not download an asset again whose content was refused, until it changes
			var failed = status.failed;
			if (failed && (failed.asset_id == pick.asset.id) && (failed.updated_at == pick.asset.updated_at) &&
				(failed.checksum_id == checksum.id) && (failed.checksum_updated_at == checksum.updated_at)) {
				throw new Error(failed.error);
			}
			try {
				installed = await this.installRelease(source, pick, token, installed);
			}
			catch (err) {
				if (err.permanent) this.releaseStatus[source.slug] = Tools.mergeHashes( status, {
					failed: {
						asset_id: pick.asset.id, updated_at: pick.asset.updated_at,
						checksum_id: checksum.id, checksum_updated_at: checksum.updated_at, error: err.message
					}
				} );
				throw err;
			}
			this.logDebug(3, "Installed release " + pick.version + " of " + source.slug + " from " + source.repo + " (" + pick.asset.name + ")");
			current = pick.version;
			status = { installed: Tools.timeNow(true), tag: installed.tag, asset_name: installed.asset_name, verified: installed.verified };
		}
		else {
			// describe the version on disk from its record, also after a restart
			status = Tools.mergeHashes( status, { tag: installed.tag, asset_name: installed.asset_name, verified: installed.verified } );
		}

		this.releaseStatus[source.slug] = Tools.mergeHashes( status, {
			repo: source.repo, asset_pattern: source.asset, version: current, checked: Tools.timeNow(true), error: '', failed: null
		} );
		this.pruneReleases(source.slug);
	},

	setReleaseError: function(source, err) {
		this.logError('release', "Release check failed for " + source.slug + " (" + source.repo + "): " + err.message);
		this.releaseStatus[source.slug] = Tools.mergeHashes( this.getReleaseStatus(source) || {}, {
			repo: source.repo,
			asset_pattern: source.asset,
			version: this.getSourceReleaseVersion(source),
			checked: Tools.timeNow(true),
			error: err.message
		} );
	},

	installRelease: async function(source, pick, token, installed) {
		// Download and unpack into a temporary directory beside the releases, then
		// move it into place and switch the "current" link.  A version that is on disk
		// from the same asset is reused (a rollback), a version from another asset (the
		// same version published again) is downloaded and replaces it.  A failure leaves
		// the running version untouched.  Returns the asset record of the version.
		var slug_dir = path.join(this.releaseConfig.base_dir, source.slug);
		var releases_dir = path.join(slug_dir, 'releases');
		var version_dir = path.join(releases_dir, pick.version);
		await fs.promises.mkdir( releases_dir, { recursive: true, mode: 0o755 } );
		// mkdir() applies the process umask: jobs may run under another user
		await fs.promises.chmod( slug_dir, source.isolated ? 0o700 : 0o755 );
		await fs.promises.chmod( releases_dir, 0o755 );

		if (!isSameAsset(installed, pick.asset)) {
			// refuse early, before a download of up to MAX_ASSET_BYTES
			this.checkReleaseInUse(source, pick.version);
			var temp_dir = path.join( slug_dir, '.tmp-' + Tools.generateShortID() );
			await fs.promises.mkdir( temp_dir, { mode: 0o700 } );
			try {
				var expected = '';
				if (pick.checksum) {
					var sum_file = path.join(temp_dir, 'checksum');
					await this.github.downloadAsset( source.repo, pick.checksum.id, token, sum_file, MAX_CHECKSUM_BYTES );
					expected = this.checkReleaseContent( function() {
						return parseChecksum( fs.readFileSync(sum_file, 'utf8'), pick.asset.name );
					} );
				}

				var archive = path.join(temp_dir, 'archive');
				var download = await this.github.downloadAsset( source.repo, pick.asset.id, token, archive, MAX_ASSET_BYTES );
				if (expected && (download.sha256 !== expected)) {
					var err = new Error("SHA-256 of " + pick.asset.name + " does not match " + pick.checksum.name +
						" (expected " + expected + ", got " + download.sha256 + "), release " + pick.version + " was not installed");
					err.permanent = true;
					throw err;
				}

				var unpacked = path.join(temp_dir, 'unpacked');
				try {
					await Tar.extract( archive, unpacked, { max_bytes: MAX_UNPACKED_BYTES, max_entries: MAX_ARCHIVE_ENTRIES } );
				}
				catch (err) {
					// archive and gzip format errors repeat on every try, file system errors may not
					if (!err.code || String(err.code).match(/^Z_/)) err.permanent = true;
					throw err;
				}

				installed = {
					repo: source.repo, asset_pattern: source.asset,
					asset_id: pick.asset.id, updated_at: pick.asset.updated_at, asset_name: pick.asset.name,
					tag: pick.release.tag_name, sha256: download.sha256, verified: !!expected
				};
				var asset_file = path.join(temp_dir, 'asset.json');
				await fs.promises.writeFile( asset_file, JSON.stringify(installed) + "\n", { mode: 0o644 } );
				// Again with no await before the renames: a job may have been launched during
				// the download (a queued run, for one), and launching pins its version and
				// lists the job in one go, so a job that is not listed now pins only after
				// the renames, and never to this tree for another source.
				this.checkReleaseInUse(source, pick.version);
				this.replaceReleaseVersion( releases_dir, pick.version, unpacked, asset_file );
			}
			finally {
				await fs.promises.rm( temp_dir, { recursive: true, force: true } );
			}
		}

		// the newest activation is the newest version for retention
		var now = new Date();
		await fs.promises.utimes( version_dir, now, now );
		this.switchCurrentRelease(slug_dir, pick.version);
		return installed;
	},

	checkReleaseInUse: function(source, version) {
		// A running job opens the files of its version by path, so a version that a job
		// of another source runs is not installed until that job ends: it would run the
		// files of this source.  A version published again by the same source replaces
		// the tree under a running job of that source.  Throws a transient error.
		this.getReleaseJobs(source.slug).forEach( function(job) {
			if ((job.release_version == version) && !isSameRelease(job.release, source)) {
				throw new Error("Release " + version + " of " + source.slug + " is used by running job " + job.id + " of another source, it is installed when the job ends");
			}
		} );
	},

	replaceReleaseVersion: function(releases_dir, version, unpacked, asset_file) {
		// Move a new tree into releases/<version>, then its asset record beside it.
		// An older tree of the same version is moved aside, not deleted: a running job
		// may still use it (its working directory and open files stay valid), and it is
		// removed with the other old versions once no job of this version runs.  The
		// renames are synchronous, so no job is launched between them.  Node cannot
		// exchange two directories in one call, so for that instant the version path
		// does not exist.  The old record goes first and the new one comes last: in
		// between the version has no record, so it does not count as installed from any
		// source (a record never describes a tree of another source), and it is
		// downloaded again if interrupted.
		var version_dir = path.join(releases_dir, version);
		fs.rmSync( path.join(releases_dir, '.' + version + '.json'), { force: true } );
		if (fs.existsSync(version_dir)) {
			fs.renameSync( version_dir, path.join(releases_dir, '.replaced-' + Tools.generateShortID() + '-' + version) );
		}
		fs.renameSync( unpacked, version_dir );
		fs.renameSync( asset_file, path.join(releases_dir, '.' + version + '.json') );
	},

	getInstalledReleaseAsset: function(source, version) {
		// record of the asset that releases/<version> was unpacked from, or null when
		// there is none or another source installed it
		var releases_dir = path.join(this.releaseConfig.base_dir, source.slug, 'releases');
		var record = null;
		try {
			if (!fs.statSync( path.join(releases_dir, version) ).isDirectory()) return null;
			record = JSON.parse( fs.readFileSync( path.join(releases_dir, '.' + version + '.json'), 'utf8' ) );
		}
		catch (err) { return null; }
		return isSameSource(record, source) ? record : null;
	},

	getSourceReleaseVersion: function(source) {
		// The current version of a source: where "current" points, if this source
		// installed that version.  Jobs, the status and the next check all use this,
		// never the link alone.
		var version = this.getCurrentReleaseVersion(source.slug);
		return (version && this.getInstalledReleaseAsset(source, version)) ? version : '';
	},

	getReleaseStatus: function(source) {
		// status of the last check of this source, or null if the slug was last checked for another source
		var status = this.releaseStatus[source.slug];
		return isSameSource(status, source) ? status : null;
	},

	checkReleaseContent: function(func) {
		// errors in the published files themselves repeat on every try
		try { return func(); }
		catch (err) {
			err.permanent = true;
			throw err;
		}
	},

	switchCurrentRelease: function(slug_dir, version) {
		// rename() replaces the old link atomically, so "current" always resolves
		var temp_link = path.join( slug_dir, '.current-' + Tools.generateShortID() );
		fs.symlinkSync( path.join('releases', version), temp_link );
		fs.renameSync( temp_link, path.join(slug_dir, 'current') );
	},

	getCurrentReleaseVersion: function(slug) {
		// where the "current" link of a slug points, whichever source installed it
		// (see getSourceReleaseVersion)
		if (!this.releaseConfig || !RE_SLUG.test(slug)) return '';
		var target = '';
		try { target = fs.readlinkSync( path.join(this.releaseConfig.base_dir, slug, 'current') ); }
		catch (err) { return ''; }
		var version = path.basename(target);
		return ((target == path.join('releases', version)) && RE_VERSION.test(version)) ? version : '';
	},

	pruneReleases: function(slug) {
		// Keep the newest keep_versions activations, the current version, and any
		// version that a running job was started with.  Trees that a version published
		// again replaced are kept while a job of that version runs.
		var self = this;
		var releases_dir = path.join(this.releaseConfig.base_dir, slug, 'releases');
		var current = this.getCurrentReleaseVersion(slug);
		var in_use = {};
		this.getReleaseJobs(slug).forEach( function(job) { in_use[ job.release_version ] = 1; } );

		var versions = [];
		var replaced = [];
		try {
			fs.readdirSync(releases_dir).forEach( function(name) {
				var match = name.match(RE_REPLACED);
				if (match) replaced.push({ name: name, version: match[1] });
				else if (RE_VERSION.test(name)) versions.push({ name: name, mtime: fs.statSync( path.join(releases_dir, name) ).mtimeMs });
			} );
		}
		catch (err) { return; }

		replaced.forEach( function(item) {
			if (in_use[item.version]) return;
			self.logDebug(5, "Removing replaced release " + item.version + " of " + slug);
			fs.rmSync( path.join(releases_dir, item.name), { recursive: true, force: true } );
		} );
		versions.sort( function(a, b) { return b.mtime - a.mtime; } );

		var kept = 0;
		versions.forEach( function(version) {
			if ((version.name == current) || in_use[version.name] || (kept < self.releaseConfig.keep_versions)) {
				kept++;
				return;
			}
			self.logDebug(5, "Removing old release " + version.name + " of " + slug);
			fs.rmSync( path.join(releases_dir, version.name), { recursive: true, force: true } );
			fs.rmSync( path.join(releases_dir, '.' + version.name + '.json'), { force: true } );
		} );
	},

	getReleaseJobs: function(slug) {
		// Jobs that may use a version of a slug, of any source: running and queued jobs
		// of all servers, and jobs of a server that lost contact with the primary, until
		// they are given up (dead_job_timeout).  The primary lists a job it sends to a
		// worker at once.  A status that the worker sent just before can drop the job from
		// that list until its next status a second later; the job runs the current version
		// of its source, which its event still named when it was launched.
		var jobs = Tools.mergeHashes( this.deadJobs || {}, this.getAllActiveJobs(true) );
		var list = [];
		for (var id in jobs) {
			var job = jobs[id];
			if (job.release && (job.release.slug == slug) && job.release_version) list.push(job);
		}
		return list;
	},

	releaseJobsKnown: function() {
		// After a server becomes primary, the jobs that other servers run (and detached
		// jobs that outlived a restart) are known once those servers have checked in.
		// Checks wait as long as the scheduler waits before its first launch, so a
		// version in use is never taken for an unused one.
		var grace = parseInt( this.server.config.get('scheduler_startup_grace'), 10 ) || 0;
		return !!this.releaseMasterTime && (Tools.timeNow(true) - this.releaseMasterTime >= grace);
	},

	getReleaseJobInfo: function(job) {
		// called by the primary at launch: pin the job to the current version of its source
		delete job.release_version;
		if (!this.releaseConfig || !job.release || getReleaseSourceError(job.release)) return;
		var version = this.getSourceReleaseVersion(job.release);
		if (version) job.release_version = version;
	},

	getReleaseJobDir: function(job) {
		// directory of the pinned version, on the server that runs the job
		var config = this.server.config.get('releases') || {};
		if (!config.base_dir || !job.release || !job.release_version) return '';
		if (getReleaseSourceError(job.release) || !RE_VERSION.test(job.release_version)) return '';
		return path.join( path.resolve(config.base_dir), job.release.slug, 'releases', job.release_version );
	},

	getReleaseSourceError: function(release) {
		return getReleaseSourceError(release);
	},

	setReleaseDirMode: function(slug, isolated) {
		// The jobs of isolated Events reach their release through a mount of their own
		// (see prepareIsolatedJob), so their slug directory is closed to all other
		// accounts.  Jobs of other Events read it as their Plugin's user.  Events that
		// share a slug are isolated alike, or the others cannot read it.
		if (!this.releaseConfig || (typeof(slug) != 'string') || !RE_SLUG.test(slug)) return;
		var slug_dir = path.join( this.releaseConfig.base_dir, slug );
		var fd = null;
		try {
			fd = fs.openSync( slug_dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW );
			var stats = fs.fstatSync( fd );
			var mode = isolated ? 0o700 : 0o755;
			if ((stats.mode & 0o7777) !== mode) fs.fchmodSync( fd, mode );
		}
		catch (err) {
			if (err.code != 'ENOENT') this.logError('release', "Failed to set the mode of release directory " + slug + ": " + err);
		}
		finally {
			if (fd !== null) fs.closeSync( fd );
		}
	},

	requireReleaseSource: function(args, user, event_id, release, existing, callback, next) {
		// event create/update: the feature must be enabled, and a slug names one source.
		// An unchanged source passes, so events stay editable after the feature is turned off.
		var self = this;
		if (!release || (existing && (JSON.stringify(existing) == JSON.stringify(release)))) return next();
		if (!this.releaseConfig) {
			return this.doError('event', "Release sources are not enabled on this server (set releases.base_dir in the configuration)", callback);
		}
		this.storage.listGet( 'global/schedule', 0, 0, function(err, events) {
			var other = (events || []).filter( function(event) {
				return (event.id != event_id) && event.release && (event.release.slug == release.slug) && !isSameRelease(event.release, release);
			} )[0];
			if (other) {
				// name the event only to those who may see it
				var visible = self.hasCategoryPrivilege(user, other.category) && self.hasGroupPrivilege(args, user, other.target);
				return self.doError('event', "Release directory " + release.slug + " is already used by " +
					(visible ? "event " + other.title : "another event") + " with a different repository or asset pattern", callback);
			}
			next();
		} );
	},

	handleReleaseCallback: function(args, callback) {
		// Public endpoint: POST /release-callback with a GitHub style HMAC signature.
		// Apart from the rate limit of signed requests, every request gets the same
		// answer, so callers learn nothing about signatures, repositories or sources.
		var self = this;
		var request = args.request;
		var headers = { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' };
		var body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
		var signed = (request.method == 'POST') && this.verifyReleaseSignature(body, request.headers['x-hub-signature-256']);

		// The repository of a signed request is the one it was signed for.  Only signed
		// requests use up the rate limit, and each repository has its own, so neither
		// unsigned requests nor a replayed delivery of one repository crowd out the others.
		var payload = null;
		if (signed) {
			try { payload = JSON.parse( body.toString('utf8') ); }
			catch (err) {;}
		}
		var repo = payload && payload.repository && payload.repository.full_name;
		if ((typeof(repo) != 'string') || !RE_REPO.test(repo)) repo = '';
		if (signed && !this.takeReleaseCallbackToken( repo.toLowerCase() )) {
			return callback( "429 Too Many Requests", headers, "Too Many Requests\n" );
		}
		callback( "202 Accepted", headers, "Accepted\n" );

		if (request.method != 'POST') {
			this.logDebug(5, "Release callback ignored: not a POST request");
			return;
		}
		if (!signed) {
			this.logDebug(5, "Release callback ignored: missing or invalid signature");
			return;
		}

		var event = request.headers['x-github-event'];
		if (event == 'ping') {
			this.logDebug(5, "Release callback: ping received");
			return;
		}
		if (event != 'release') {
			this.logDebug(5, "Release callback ignored: not a release event");
			return;
		}
		if (!this.multi.master) {
			this.logDebug(5, "Release callback ignored: this server is not the primary");
			return;
		}

		if (!repo) {
			this.logDebug(5, "Release callback ignored: no repository in the payload");
			return;
		}

		// the repository is only a lookup key: nothing else from the request is used
		var key = repo.toLowerCase();
		this.getReleaseSources( function(err, repos) {
			if (!repos || !repos[key]) {
				self.logDebug(5, "Release callback ignored: no release source uses this repository");
				return;
			}
			self.logDebug(5, "Release callback: checking " + repos[key][0].repo);
			self.requestReleaseCheck(key);
		} );
	},

	requestReleaseCheck: function(key) {
		// at most one callback triggered check of a repository per interval
		var self = this;
		if (!this.releaseJobsKnown()) {
			// the first poll checks every repository once the jobs are known
			this.logDebug(5, "Release callback: no check before the startup grace ends");
			return;
		}
		var check = this.releaseChecks[key];
		var wait = check ? (check.started + CALLBACK_REPO_INTERVAL - Tools.timeNow(true)) : 0;
		if (wait <= 0) return this.checkReleaseRepo(key);
		if (check.timer) return;
		check.timer = setTimeout( function() {
			delete check.timer;
			self.checkReleaseRepo(key);
		}, wait * 1000 );
		check.timer.unref();
	},

	verifyReleaseSignature: function(body, header) {
		// X-Hub-Signature-256: sha256=<hex HMAC of the raw body>, compared in constant time
		var expected = crypto.createHmac( 'sha256', this.releaseCallbackSecret ).update(body).digest();
		var match = ('' + (header || '')).match(/^sha256=([0-9a-fA-F]{64})$/);
		var given = match ? Buffer.from(match[1], 'hex') : Buffer.alloc(expected.length);
		return crypto.timingSafeEqual(expected, given) && !!match;
	},

	takeReleaseCallbackToken: function(key) {
		// one token bucket per repository (signed requests without one share the bucket of '')
		var buckets = this.releaseCallbackBuckets;
		var now = Tools.timeNow();
		if (now - this.releaseCallbackSweep >= 60) {
			// a bucket unused for a minute is full again, the same as no bucket
			for (var name in buckets) {
				if (now - buckets[name].time >= 60) delete buckets[name];
			}
			this.releaseCallbackSweep = now;
		}
		var bucket = buckets[key];
		if (!bucket) bucket = buckets[key] = { tokens: CALLBACK_RATE, time: now };
		bucket.tokens = Math.min( CALLBACK_RATE, bucket.tokens + ((now - bucket.time) * CALLBACK_RATE / 60) );
		bucket.time = now;
		if (bucket.tokens < 1) return false;
		bucket.tokens--;
		return true;
	},

	api_get_release_status: function(args, callback) {
		// status of the release source of one event, for the event editor
		var self = this;
		var params = Tools.mergeHashes( args.params, args.query );
		if (!this.requireMaster(args, callback)) return;
		if (!this.requireParams(params, { id: /^\w+$/ }, callback)) return;

		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireValidUser(session, user, callback)) return;

			self.storage.listFind( 'global/schedule', { id: params.id }, function(err, event) {
				if (err || !event) return self.doError('event', "Failed to locate event: " + params.id, callback);
				if (!self.requireCategoryPrivilege(user, event.category, callback)) return;
				if (!self.requireGroupPrivilege(args, user, event.target, callback)) return;

				var status = null;
				if (event.release && !getReleaseSourceError(event.release)) {
					status = Tools.copyHash( self.getReleaseStatus(event.release) || {} );
					delete status.failed;
					status.version = self.getSourceReleaseVersion(event.release);
				}
				callback({ code: 0, enabled: self.releaseConfig ? 1 : 0, status: status });
			} );
		} );
	}

});

module.exports.selectRelease = selectRelease;
module.exports.isSameRelease = isSameRelease;
module.exports.parseChecksum = parseChecksum;
module.exports.compileAssetPattern = compileAssetPattern;
