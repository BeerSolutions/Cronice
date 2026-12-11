// Release source tests: a local fake of the GitHub REST API (no network),
// release selection, .sha256 verification, safe unpacking, retention, the atomic
// "current" switch, GitHub App tokens, polling, job environment, privileges on events
// with a workload identity and the signed callback endpoint.  Exported as a factory,
// because these tests need the running unit test server.

var async = require('async');
var crypto = require('crypto');
var fs = require('fs');
var http = require('http');
var os = require('os');
var path = require('path');
var zlib = require('zlib');
var Tools = require('pixl-tools');
var GitHub = require('./github.js').GitHub;
var Releases = require('./releases.js');
var Tar = require('./tar.js');

var REPO = 'my-org/my-app';
var KEY = REPO.toLowerCase();
var SLUG = 'my-app';
var PATTERN = 'my-app-{version}.tar.gz';
var TOKEN = 'unit-test-token';

function tarHeader(name, size, type, mode, link) {
	var header = Buffer.alloc(512);
	header.write(name, 0, 100);
	header.write(mode.toString(8).padStart(7, '0') + '\0', 100);
	header.write('0000000\0', 108);
	header.write('0000000\0', 116);
	header.write(size.toString(8).padStart(11, '0') + '\0', 124);
	header.write('00000000000\0', 136);
	header.write('        ', 148);
	header.write(type, 156);
	if (link) header.write(link, 157, 100);
	header.write('ustar\0', 257);
	header.write('00', 263);
	var sum = 0;
	for (var idx = 0; idx < 512; idx++) sum += header[idx];
	header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
	return header;
}

function tarGz(entries) {
	// entries: [{ name, data, type ('0' file, '5' dir, '2' symlink, ...), mode, link, size }]
	// any entry with data carries it, and size overrides the size in the header
	var parts = [];
	entries.forEach( function(entry) {
		var data = Buffer.from(entry.data || '');
		var type = entry.type || '0';
		var has_data = (type == '0') || (entry.data !== undefined);
		var size = (entry.size !== undefined) ? entry.size : (has_data ? data.length : 0);
		parts.push( tarHeader(entry.name, size, type, entry.mode || 0o644, entry.link) );
		if (has_data) {
			parts.push(data);
			parts.push( Buffer.alloc((512 - (data.length % 512)) % 512) );
		}
	} );
	parts.push( Buffer.alloc(1024) );
	return zlib.gzipSync( Buffer.concat(parts) );
}

function appArchive(version) {
	return tarGz([
		{ name: 'bin/', type: '5' },
		{ name: 'bin/run', data: "#!/bin/sh\necho " + version + "\n", mode: 0o755 },
		{ name: 'VERSION', data: version + "\n" }
	]);
}

function repeatEntry(entry, count) {
	var entries = [];
	for (var idx = 0; idx < count; idx++) entries.push(entry);
	return entries;
}

function throwsError(fn, regexp) {
	try { fn(); }
	catch (err) { return regexp.test(err.message); }
	return false;
}

function sha256(buf) {
	return crypto.createHash('sha256').update(buf).digest('hex');
}

function FakeGitHub() {
	// fake API server plus a second origin that serves the asset bytes
	this.releases = {};      // lowercase repo -> list of releases
	this.blobs = {};         // asset id -> Buffer
	this.requests = [];      // { method, path, auth } seen by the API server
	this.downloads = [];     // { id, auth } seen by the storage server
	this.revoked = [];       // installation tokens deleted via the API
	this.issued = [];        // installation tokens created
	this.app = null;         // { app_id, public_key } when GitHub App auth is expected
	this.not_modified = 0;
	this.fail_downloads = 0;
	this.fail_lists = 0;
	this.fail_revokes = 0;
	this.next_id = 100;
}

FakeGitHub.prototype.start = function(callback) {
	var self = this;
	this.api = http.createServer( this.handleAPI.bind(this) );
	this.storage = http.createServer( function(req, res) {
		var match = req.url.match(/^\/blob\/(\d+)$/);
		self.downloads.push({ id: match ? parseInt(match[1], 10) : 0, auth: req.headers['authorization'] || '' });
		if (self.fail_downloads > 0) {
			self.fail_downloads--;
			res.writeHead(503);
			return res.end();
		}
		var blob = match && self.blobs[ match[1] ];
		if (!blob) { res.writeHead(404); return res.end(); }
		res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': blob.length });
		res.end(blob);
	} );
	this.api.listen(0, '127.0.0.1', function() {
		self.storage.listen(0, '127.0.0.1', function() {
			self.api_url = 'http://127.0.0.1:' + self.api.address().port;
			self.storage_url = 'http://127.0.0.1:' + self.storage.address().port;
			self.api.unref();
			self.storage.unref();
			callback();
		} );
	} );
};

FakeGitHub.prototype.stop = function(callback) {
	var self = this;
	this.api.close( function() { self.storage.close( function() { callback(); } ); } );
};

FakeGitHub.prototype.addRelease = function(repo, opts) {
	// opts: tag, version, published (seconds ago), draft, prerelease, archive, checksum ('good', 'bad', 'none'), extra
	var self = this;
	var key = repo.toLowerCase();
	var archive = opts.archive || appArchive(opts.version);
	var asset_name = (opts.asset_prefix || 'my-app-') + opts.version + '.tar.gz';
	var release = {
		id: this.next_id++,
		tag_name: opts.tag || ('v' + opts.version),
		draft: !!opts.draft,
		prerelease: !!opts.prerelease,
		published_at: opts.draft ? null : (new Date(Date.now() - ((opts.published || 0) * 1000))).toISOString(),
		assets: []
	};
	var addAsset = function(name, data) {
		var asset = { id: self.next_id++, name: name, state: 'uploaded', updated_at: release.published_at, size: data.length };
		self.blobs[asset.id] = data;
		release.assets.push(asset);
		return asset;
	};
	addAsset(asset_name, archive);
	if ((opts.checksum || 'good') != 'none') {
		var sum = (opts.checksum == 'bad') ? sha256( Buffer.from('something else') ) : sha256(archive);
		addAsset( asset_name + '.sha256', Buffer.from(sum + '  ' + asset_name + '\n') );
	}
	(opts.extra || []).forEach( function(name) { addAsset(name, appArchive('extra')); } );

	if (!this.releases[key]) this.releases[key] = [];
	this.releases[key].unshift(release);
	return release;
};

FakeGitHub.prototype.removeRelease = function(repo, release) {
	var key = repo.toLowerCase();
	this.releases[key] = this.releases[key].filter( function(item) { return item.id != release.id; } );
};

FakeGitHub.prototype.count = function(regexp) {
	return this.requests.filter( function(req) { return regexp.test(req.path); } ).length;
};

FakeGitHub.prototype.verifyJWT = function(auth) {
	// RS256 app JWT signed with the test key, issued by the test app ID
	var parts = (auth || '').replace(/^Bearer /, '').split('.');
	if (parts.length != 3) return false;
	var header = JSON.parse( Buffer.from(parts[0], 'base64url').toString() );
	var claims = JSON.parse( Buffer.from(parts[1], 'base64url').toString() );
	var ok = crypto.verify( 'sha256', Buffer.from(parts[0] + '.' + parts[1]), this.app.public_key, Buffer.from(parts[2], 'base64url') );
	var now = Math.floor(Date.now() / 1000);
	return ok && (header.alg == 'RS256') && (claims.iss === this.app.app_id) &&
		(claims.iat <= now) && (claims.exp > now) && (claims.exp - claims.iat <= 600);
};

FakeGitHub.prototype.handleAPI = function(req, res) {
	var self = this;
	var chunks = [];
	req.on('data', function(chunk) { chunks.push(chunk); });
	req.on('end', function() {
		var url = new URL(req.url, 'http://localhost');
		var auth = req.headers['authorization'] || '';
		var body = chunks.length ? JSON.parse( Buffer.concat(chunks).toString() ) : null;
		self.requests.push({ method: req.method, path: url.pathname, auth: auth });

		var send = function(status, json, headers) {
			res.writeHead( status, Tools.mergeHashes({ 'Content-Type': 'application/json' }, headers || {}) );
			res.end( json ? JSON.stringify(json) : '' );
		};
		var tokenOK = function() {
			if (!self.app) return auth == 'Bearer ' + TOKEN;
			return self.issued.indexOf( auth.replace(/^Bearer /, '') ) > -1 && self.revoked.indexOf( auth.replace(/^Bearer /, '') ) == -1;
		};
		var match;

		if (url.pathname == '/repos/my-org/moved-app/releases') {
			// a renamed repository: GitHub answers with a redirect to the new name
			res.writeHead(301, { 'Location': self.api_url + '/repos/' + REPO + '/releases' });
			return res.end();
		}
		if ((match = url.pathname.match(/^\/repos\/([^\/]+\/[^\/]+)\/releases$/)) && (req.method == 'GET')) {
			if (!tokenOK()) return send(401, { message: 'Bad credentials' });
			if (self.fail_lists > 0) {
				self.fail_lists--;
				return send(500, { message: 'Server Error' });
			}
			var list = (self.releases[ match[1].toLowerCase() ] || []).slice(0, parseInt(url.searchParams.get('per_page'), 10) || 30);
			var etag = '"' + sha256( Buffer.from(JSON.stringify(list)) ) + '"';
			if (req.headers['if-none-match'] == etag) {
				self.not_modified++;
				return send(304, null, { 'ETag': etag });
			}
			return send(200, list, { 'ETag': etag });
		}
		if ((match = url.pathname.match(/^\/repos\/[^\/]+\/[^\/]+\/releases\/assets\/(\d+)$/)) && (req.method == 'GET')) {
			if (!tokenOK()) return send(401, { message: 'Bad credentials' });
			if (req.headers['accept'] != 'application/octet-stream') return send(415, { message: 'Expected a download' });
			res.writeHead(302, { 'Location': self.storage_url + '/blob/' + match[1] });
			return res.end();
		}
		if ((match = url.pathname.match(/^\/repos\/([^\/]+\/[^\/]+)\/installation$/)) && self.app) {
			if (!self.verifyJWT(auth)) return send(401, { message: 'Invalid JWT' });
			return send(200, { id: 42 });
		}
		if ((url.pathname == '/app/installations/42/access_tokens') && (req.method == 'POST') && self.app) {
			if (!self.verifyJWT(auth)) return send(401, { message: 'Invalid JWT' });
			self.token_request = body;
			var token = 'ghs_unit_' + self.issued.length;
			self.issued.push(token);
			return send(201, { token: token, expires_at: new Date(Date.now() + 3600000).toISOString() });
		}
		if ((url.pathname == '/installation/token') && (req.method == 'DELETE')) {
			if (self.fail_revokes > 0) {
				self.fail_revokes--;
				return send(500, { message: 'Server Error' });
			}
			self.revoked.push( auth.replace(/^Bearer /, '') );
			res.writeHead(204);
			return res.end();
		}
		send(404, { message: 'Not Found' });
	} );
};

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

	var fake = new FakeGitHub();

	var api = function(name, params, callback) {
		var c = ctx();
		params.session_id = c.session_id;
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

	var baseDir = function() { return ctx().cronicle.releaseConfig.base_dir; };
	var slugDir = function() { return path.join(baseDir(), SLUG); };
	var current = function() { return ctx().cronicle.getCurrentReleaseVersion(SLUG); };
	var status = function() { return ctx().cronicle.releaseStatus[SLUG] || {}; };
	var releaseNames = function(regexp) {
		try { return fs.readdirSync( path.join(slugDir(), 'releases') ).filter( function(name) { return regexp.test(name); } ).sort(); }
		catch (err) { return []; }
	};
	var versions = function() { return releaseNames(/^[^.]/); };
	var replacedTrees = function() { return releaseNames(/^\.replaced-/); };
	var leftovers = function() {
		return fs.readdirSync( slugDir() ).filter( function(name) { return name.match(/^\./); } );
	};

	var check = function(callback) {
		ctx().cronicle.checkReleaseRepo(KEY, callback);
	};

	var resetCheck = function() {
		// forget the callback rate state of the repository between tests
		var state = ctx().cronicle.releaseChecks[KEY];
		if (!state) return;
		if (state.timer) clearTimeout(state.timer);
		delete state.timer;
		state.started = 0;
	};

	var idle = function() {
		var state = ctx().cronicle.releaseChecks[KEY];
		return !state || !state.running;
	};

	var callbackRequest = function(opts, callback) {
		// raw HTTP request to the callback endpoint: opts: body, event, signature, secret, method, path
		var c = ctx();
		var body = Buffer.from( (typeof(opts.body) == 'string') ? opts.body : JSON.stringify(opts.body || {}) );
		var has_body = (opts.method != 'GET') || (opts.body !== undefined);
		var headers = has_body ? { 'Content-Type': opts.content_type || 'application/json', 'Content-Length': body.length } : {};
		if (opts.event) headers['X-GitHub-Event'] = opts.event;
		if (opts.signature) headers['X-Hub-Signature-256'] = opts.signature;
		else if (opts.secret) headers['X-Hub-Signature-256'] = 'sha256=' + crypto.createHmac('sha256', opts.secret).update(body).digest('hex');

		var req = http.request( c.server.config.get('base_app_url') + (opts.path || callbackPath()), {
			method: opts.method || 'POST', headers: headers
		}, function(resp) {
			var chunks = [];
			resp.on('data', function(chunk) { chunks.push(chunk); });
			resp.on('end', function() {
				callback( null, { status: resp.statusCode, body: Buffer.concat(chunks).toString(), headers: resp.headers } );
			} );
		} );
		req.on('error', callback);
		req.end( has_body ? body : undefined );
	};

	var secret = function() { return ctx().server.config.get('releases').callback_secret; };
	var callbackToken = function() { return ctx().server.config.get('releases').callback_token; };
	var callbackPath = function() {
		return '/release-callback/' + crypto.createHash('sha256').update( callbackToken() ).digest('hex');
	};

	var releasePayload = function(repo, extra) {
		return Tools.mergeHashes({ action: 'published', repository: { full_name: repo } }, extra || {});
	};

	return [

		function testReleaseStart(test) {
			// point the release client at the local fake API
			var c = ctx();
			test.ok( !!c.cronicle.releaseConfig, "Release sources are enabled in the test config" );
			fake.start( function() {
				c.cronicle.github = new GitHub({ api_url: fake.api_url, token: TOKEN });
				c.cronicle.releaseLastPoll = Tools.timeNow(true);
				test.done();
			} );
		},

		function testReleaseSourceValidation(test) {
			// the release block of an event is strictly validated
			var base = {
				title: 'Release Validation', enabled: 1, category: 'general', target: 'maingrp',
				plugin: 'shellplug', timing: false, params: { script: "#!/bin/sh\n", annotate: 0, json: 0 }
			};
			var good = { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG };
			var cases = [
				{ release: 'my-org/my-app', error: /must be an object/ },
				{ release: Tools.mergeHashes(good, { provider: 'gitlab' }), error: /provider/ },
				{ release: Tools.mergeHashes(good, { repo: 'my-org' }), error: /repo/ },
				{ release: Tools.mergeHashes(good, { repo: '../my-app' }), error: /repo/ },
				{ release: Tools.mergeHashes(good, { asset: 'my-app.zip' }), error: /tar\.gz/ },
				{ release: Tools.mergeHashes(good, { asset: '../my-app-{version}.tar.gz' }), error: /asset/ },
				{ release: Tools.mergeHashes(good, { asset: '{version}-{version}.tar.gz' }), error: /once/ },
				{ release: Tools.mergeHashes(good, { asset: 'my-app-*-*.tar.gz' }), error: /\* once/ },
				{ release: Tools.mergeHashes(good, { slug: '..' }), error: /slug/ },
				{ release: Tools.mergeHashes(good, { slug: 'a/b' }), error: /slug/ },
				{ release: Tools.mergeHashes(good, { slug: 'My-App' }), error: /slug must be .*lowercase/ },
				{ release: Tools.mergeHashes(good, { url: 'https://example.com/' }), error: /unknown property/ },
				{ id: 'unitrelease1', release: good, error: null },
				{ id: 'unitrelease2', release: good, error: null },
				{ id: 'unitrelease3', release: Tools.mergeHashes(good, { repo: 'my-org/other-app' }), error: /already used by event/ },
				{ id: 'unitrelease4', release: Tools.mergeHashes(good, { asset: 'my-app-{version}.tgz' }), error: /already used by event/ }
			];
			var next = function(idx) {
				if (idx >= cases.length) {
					return api( 'update_event', { id: 'unitrelease2', release: Tools.mergeHashes(good, { repo: 'my-org/other-app' }) }, function(err, data) {
						test.ok( data.code != 0, "Update cannot point a used directory to another repository" );

						// with the feature turned off, an unchanged source still saves, a new one does not
						var c = ctx();
						var config = c.cronicle.releaseConfig;
						c.cronicle.releaseConfig = null;
						api( 'update_event', { id: 'unitrelease2', title: 'Release Validation Renamed', release: good }, function(err, data) {
							test.ok( data.code == 0, "Unchanged source saves while disabled: " + (data.description || 'ok') );
							api( 'update_event', { id: 'unitrelease2', release: Tools.mergeHashes(good, { slug: 'my-app-2' }) }, function(err, data) {
								test.ok( (data.code != 0) && /not enabled/.test(data.description), "Changed source refused while disabled: " + data.description );
								c.cronicle.releaseConfig = config;
								api( 'delete_event', { id: 'unitrelease2' }, function() { test.done(); } );
							} );
						} );
					} );
				}
				var item = cases[idx];
				var event = Tools.mergeHashes( Tools.copyHash(base, true), { release: item.release } );
				if (item.id) event.id = item.id;
				api( 'create_event', event, function(err, data) {
					if (item.error) test.ok( (data.code != 0) && item.error.test(data.description), "Case " + idx + " rejected: " + data.description );
					else test.ok( data.code == 0, "Case " + idx + " accepted: " + (data.description || 'ok') );
					next(idx + 1);
				} );
			};
			next(0);
		},

		function testReleaseSlugOfHiddenEvent(test) {
			// the slug conflict names the other event only to users who may see it: its
			// category and its target
			var c = ctx();
			var category = { id: 'unitreleasehidden', title: 'Unit Release Hidden', enabled: 1, max_children: 0 };
			var group = { id: 'unitreleasehiddengrp', title: 'Unit Release Hidden Group', regexp: '^unit-release-no-such-host$' };
			var event = function(id, title, category, target, slug) {
				return {
					id: id, title: title, enabled: 0, category: category, target: target,
					plugin: 'shellplug', timing: false, params: { script: "#!/bin/sh\n", annotate: 0, json: 0 },
					release: { provider: 'github', repo: 'my-org/hidden-app', asset: PATTERN, slug: slug }
				};
			};
			var hidden = [
				event( 'unitreleasehiddencat', 'Unit Release Hidden By Category', category.id, 'maingrp', 'unit-hidden-cat' ),
				event( 'unitreleasehiddengrp', 'Unit Release Hidden By Group', 'general', group.id, 'unit-hidden-grp' )
			];
			var api_key = {
				id: 'unitreleasehidden', key: 'unitreleasehiddenkey', title: 'Unit Release Hidden', active: 1,
				privileges: { create_events: 1, edit_events: 1, cat_limit: 1, cat_general: 1, grp_limit: 1, grp_maingrp: 1 }
			};
			var probe = function(other) {
				var item = event( '', 'Unit Release Slug Probe', 'general', 'maingrp', other.release.slug );
				delete item.id;
				item.release.repo = 'other-org/hidden-app';
				return item;
			};
			var next = function(idx) {
				if (idx >= hidden.length) {
					return c.storage.listFindCut( 'global/api_keys', { id: api_key.id }, function() {
						async.eachSeries( hidden, function(item, callback) {
							api( 'delete_event', { id: item.id }, function() { callback(); } );
						}, function() {
							api( 'delete_server_group', { id: group.id }, function() {
								api( 'delete_category', { id: category.id }, function() { test.done(); } );
							} );
						} );
					} );
				}
				var other = hidden[idx];
				c.request.json( c.api_url + '/app/create_event', Tools.mergeHashes( probe(other), { api_key: api_key.key } ), function(err, resp, data) {
					var msg = (data && data.description) || '';
					test.ok( /already used by another event/.test(msg) && (msg.indexOf(other.title) < 0), other.title + " not named: " + msg );
					api( 'create_event', probe(other), function(err, data) {
						test.ok( (data.description || '').indexOf('already used by event ' + other.title) > -1, "Named to an administrator: " + data.description );
						next(idx + 1);
					} );
				} );
			};
			api( 'create_category', Tools.copyHash(category), function(err, data) {
				test.ok( data.code == 0, "Category created: " + (data.description || 'ok') );
				api( 'create_server_group', Tools.copyHash(group), function(err, data) {
					test.ok( data.code == 0, "Server group created: " + (data.description || 'ok') );
					async.eachSeries( hidden, function(item, callback) {
						api( 'create_event', Tools.copyHash(item, true), function(err, data) {
							test.ok( data.code == 0, "Created " + item.title + ": " + (data.description || 'ok') );
							callback();
						} );
					}, function() {
						c.storage.listUnshift( 'global/api_keys', api_key, function() { next(0); } );
					} );
				} );
			} );
		},

		function testReleaseSelection(test) {
			// newest published release with a matching asset, from the release list only
			var list = [
				{ id: 9, tag_name: 'v9', draft: true, prerelease: false, published_at: null, assets: [ { id: 91, name: 'my-app-9.0.0.tar.gz', state: 'uploaded' } ] },
				{ id: 8, tag_name: 'v8', draft: false, prerelease: true, published_at: '2026-01-08T00:00:00Z', assets: [ { id: 81, name: 'my-app-8.0.0.tar.gz', state: 'uploaded' } ] },
				{ id: 7, tag_name: 'other-v7', draft: false, prerelease: false, published_at: '2026-01-07T00:00:00Z', assets: [ { id: 71, name: 'other-app-7.0.0.tar.gz', state: 'uploaded' } ] },
				{ id: 6, tag_name: 'v6', draft: false, prerelease: false, published_at: '2026-01-06T00:00:00Z', assets: [ { id: 61, name: 'my-app-6.0.0.tar.gz', state: 'starter' } ] },
				{ id: 4, tag_name: 'v4', draft: false, prerelease: false, published_at: '2026-01-04T00:00:00Z', assets: [ { id: 41, name: 'my-app-4.0.0.tar.gz', state: 'uploaded' } ] },
				{ id: 5, tag_name: 'v5', draft: false, prerelease: false, published_at: '2026-01-05T00:00:00Z', assets: [
					{ id: 51, name: 'my-app-5.0.0.tar.gz', state: 'uploaded' },
					{ id: 52, name: 'my-app-5.0.0.tar.gz.sha256', state: 'uploaded' }
				] }
			];
			var pick = Releases.selectRelease(list, PATTERN);
			test.ok( pick && (pick.version == '5.0.0'), "Skips drafts, prereleases, other projects and incomplete uploads" );
			test.ok( pick && (pick.asset.id == 51) && pick.checksum && (pick.checksum.id == 52), "Picks the asset and its checksum" );

			pick = Releases.selectRelease(list, 'other-app-*.tar.gz');
			test.ok( pick && (pick.version == 'other-v7'), "Without {version} the tag is the version" );
			test.ok( Releases.selectRelease(list, 'missing-{version}.tar.gz') === null, "No match gives null" );

			var ambiguous = [ { id: 1, tag_name: 'v1', published_at: '2026-01-01T00:00:00Z', assets: [
				{ id: 11, name: 'my-app-linux.tar.gz', state: 'uploaded' }, { id: 12, name: 'my-app-macos.tar.gz', state: 'uploaded' }
			] } ];
			test.ok( throwsError( function() { Releases.selectRelease(ambiguous, 'my-app-*.tar.gz'); }, /more than one asset/ ), "Ambiguous pattern is an error" );

			var bad_tag = [ { id: 1, tag_name: 'release/1.0', published_at: '2026-01-01T00:00:00Z', assets: [ { id: 11, name: 'tool.tar.gz', state: 'uploaded' } ] } ];
			test.ok( throwsError( function() { Releases.selectRelease(bad_tag, 'tool.tar.gz'); }, /no usable version/ ), "A tag that is not a safe directory name is refused" );

			// one "*" at most: the slowest pattern left fails on a long name in well under 50 ms
			var long_name = 'a'.repeat(248) + '.tar.gz';
			var slowest = Releases.compileAssetPattern('*{version}a.tgz');
			var started = process.hrtime.bigint();
			var matched = slowest.test(long_name);
			var elapsed = Number(process.hrtime.bigint() - started) / 1e6;
			test.ok( !matched && (elapsed < 50), "Worst allowed pattern on a 255 character name: " + elapsed + " ms" );

			var hex = sha256( Buffer.from('x') );
			test.ok( Releases.parseChecksum(hex + '\n', 'a.tar.gz') == hex, "Bare checksum" );
			test.ok( Releases.parseChecksum(hex + '  a.tar.gz\n', 'a.tar.gz') == hex, "sha256sum text format" );
			test.ok( Releases.parseChecksum(hex.toUpperCase() + ' *dist/a.tar.gz\n', 'a.tar.gz') == hex, "sha256sum binary format with a path" );
			test.ok( throwsError( function() { Releases.parseChecksum(hex + '  b.tar.gz\n', 'a.tar.gz'); }, /has no SHA-256/ ), "Checksum for another file" );
			test.done();
		},

		function testReleaseInstall(test) {
			// the first check downloads, verifies and unpacks the newest release
			var c = ctx();
			fake.addRelease(REPO, { version: '0.9.0', published: 300 });
			fake.addRelease(REPO, { version: '1.0.0', published: 200 });
			fake.addRelease(REPO, { version: '9.0.0', draft: true });
			fake.addRelease(REPO, { version: '8.0.0', prerelease: true, published: 10 });
			fake.addRelease(REPO, { version: '7.0.0', published: 5, asset_prefix: 'other-app-' });

			check( function() {
				test.ok( current() == '1.0.0', "Current version is 1.0.0: " + current() + " " + (status().error || '') );
				test.ok( fs.lstatSync( path.join(slugDir(), 'current') ).isSymbolicLink(), "current is a symlink" );
				test.ok( fs.readlinkSync( path.join(slugDir(), 'current') ) == path.join('releases', '1.0.0'), "current is a relative link into releases/" );
				test.ok( fs.readFileSync( path.join(slugDir(), 'current', 'VERSION'), 'utf8' ) == "1.0.0\n", "Archive contents unpacked" );
				test.ok( (fs.statSync( path.join(slugDir(), 'current', 'bin', 'run') ).mode & 0o777) == 0o755, "Executable bit kept" );
				test.ok( (fs.statSync( path.join(slugDir(), 'current', 'VERSION') ).mode & 0o777) == 0o644, "Plain file is 0644" );
				test.ok( status().verified === true, "Checksum was verified" );
				test.ok( (status().tag == 'v1.0.0') && (status().asset_name == 'my-app-1.0.0.tar.gz') && !status().error, "Status records the release" );
				test.ok( versions().join(',') == '1.0.0', "Only the selected version was downloaded" );
				test.ok( leftovers().length == 0, "No temporary files left" );

				var api_auth = fake.requests.filter( function(req) { return req.path.match(/\/releases/); } );
				test.ok( api_auth.length && api_auth.every( function(req) { return req.auth == 'Bearer ' + TOKEN; } ), "API calls carry the token" );
				test.ok( fake.downloads.length == 2, "Asset and checksum downloaded from the storage host" );
				test.ok( fake.downloads.every( function(item) { return !item.auth; } ), "Token is not sent to the storage host" );

				api( 'get_release_status', { id: 'unitrelease1' }, function(err, data) {
					test.ok( data.code == 0, "Status API works" );
					test.ok( data.enabled == 1, "Status API reports the feature as enabled" );
					test.ok( data.status && (data.status.version == '1.0.0') && data.status.checked && !('failed' in data.status), "Status API returns the version and check time" );
					test.done();
				} );
			} );
		},

		function testReleaseStatusAccess(test) {
			// the status API checks the category of the event, and sources read from
			// storage are validated again, not trusted
			var c = ctx();
			var api_key = {
				id: 'unitreleaseviewer', key: 'unitreleaseviewerkey', title: 'Unit Release Viewer', active: 1,
				privileges: { cat_limit: 1, cat_unitnone: 1 }
			};
			var stored = {
				id: 'unitreleasestored', title: 'Release Stored Directly', enabled: 0, category: 'general', target: 'maingrp',
				plugin: 'shellplug', params: {}, release: { provider: 'github', repo: 'my-org/bad-app', asset: PATTERN, slug: '../escape' }
			};
			c.storage.listUnshift( 'global/api_keys', api_key, function() {
				c.request.json( c.api_url + '/app/get_release_status', { api_key: api_key.key, id: 'unitrelease1' }, function(err, resp, data) {
					test.ok( !!data && (data.code != 0), "Status refused outside the categories of the key: " + (data && data.description) );
					c.storage.listFindCut( 'global/api_keys', { id: api_key.id }, function() {
						c.storage.listPush( 'global/schedule', stored, function() {
							c.cronicle.getReleaseSources( function(err, repos) {
								test.ok( !!repos && !!repos[KEY] && !repos['my-org/bad-app'], "A stored source that fails validation is ignored" );
								c.storage.listFindCut( 'global/schedule', { id: stored.id }, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseDownloadHeaders(test) {
			// the token is sent to the API origin only, and HTTPS never downgrades
			var client = new GitHub({ api_url: 'https://api.example.com', token: TOKEN });
			var headers = client.getDownloadHeaders('https://api.example.com/repos/my-org/my-app/releases/assets/1', TOKEN);
			test.ok( headers['Authorization'] == 'Bearer ' + TOKEN, "Token sent to the API" );
			headers = client.getDownloadHeaders('https://objects.example.net/blob/1?signature=abc', TOKEN);
			test.ok( !headers['Authorization'] && (headers['Accept'] == 'application/octet-stream'), "No token for the storage host" );
			headers = client.getDownloadHeaders('https://api.example.com:8443/x', TOKEN);
			test.ok( !headers['Authorization'], "No token for another port of the same host" );
			test.ok( throwsError( function() { client.getDownloadHeaders('http://objects.example.net/blob/1', TOKEN); }, /Refusing/ ), "No downgrade to HTTP" );
			test.ok( throwsError( function() { client.getDownloadHeaders('http://api.example.com/x', TOKEN); }, /Refusing/ ), "No HTTP to the API host either" );

			// API calls carry the token, so they never follow a redirect
			var lists = fake.count(/\/releases$/);
			new GitHub({ api_url: fake.api_url, token: TOKEN }).listReleases( 'my-org/moved-app', TOKEN, '', 30 ).then( function() {
				test.ok( false, "API redirect should be refused" );
			}, function(err) {
				test.ok( fake.count(/\/releases$/) == lists + 1, "API redirect refused, not followed: " + err.message );
			} ).then( function() { test.done(); } );
		},

		function testReleaseNotModified(test) {
			// the next check reuses the list through ETag / If-None-Match
			var before = fake.not_modified;
			var downloads = fake.downloads.length;
			check( function() {
				test.ok( fake.not_modified == before + 1, "Release list answered with 304 Not Modified" );
				test.ok( fake.downloads.length == downloads, "Nothing downloaded" );
				test.ok( current() == '1.0.0' && !status().error, "Still on 1.0.0 without error" );
				test.done();
			} );
		},

		function testReleaseStatusAfterRestart(test) {
			// the status is only kept in memory: after a restart, the first check
			// describes the installed version from its record
			delete ctx().cronicle.releaseStatus[SLUG];
			var downloads = fake.downloads.length;
			check( function() {
				test.ok( fake.downloads.length == downloads, "Nothing downloaded" );
				test.ok( (status().version == '1.0.0') && (status().tag == 'v1.0.0') && (status().asset_name == 'my-app-1.0.0.tar.gz') && (status().verified === true), "Status describes the installed version: " + JSON.stringify(status()) );
				test.done();
			} );
		},

		function testReleaseChecksumMismatch(test) {
			// a wrong .sha256 stops the install and keeps the current version
			var release = fake.addRelease(REPO, { version: '1.1.0', checksum: 'bad' });
			check( function() {
				test.ok( current() == '1.0.0', "Still on 1.0.0" );
				test.ok( !!(status().error || '').match(/SHA-256 of my-app-1\.1\.0\.tar\.gz does not match/), "Readable checksum error: " + status().error );
				test.ok( versions().indexOf('1.1.0') == -1, "Rejected version not unpacked" );
				test.ok( leftovers().length == 0, "Rejected download removed" );

				var downloads = fake.downloads.length;
				check( function() {
					test.ok( fake.downloads.length == downloads, "Failed asset is not downloaded again" );
					test.ok( !!(status().error || '').match(/does not match/), "Error is kept" );

					// a changed asset (same ID, new update time) is tried again
					release.assets[0].updated_at = (new Date(Date.now() + 1000)).toISOString();
					check( function() {
						test.ok( fake.downloads.length == downloads + 2, "Changed asset downloaded again: " + (fake.downloads.length - downloads) );
						test.ok( !!(status().error || '').match(/does not match/) && (current() == '1.0.0'), "Still refused" );

						// so is a changed .sha256 (same ID, new update time)
						var retried = fake.downloads.length;
						release.assets[1].updated_at = (new Date(Date.now() + 2000)).toISOString();
						check( function() {
							test.ok( fake.downloads.length == retried + 2, "Changed .sha256 downloaded again: " + (fake.downloads.length - retried) );

							// and a corrected .sha256 alone (a new asset) installs the release
							var archive = release.assets[0];
							var sum = { id: fake.next_id++, name: archive.name + '.sha256', state: 'uploaded', updated_at: (new Date()).toISOString() };
							fake.blobs[sum.id] = Buffer.from( sha256(fake.blobs[archive.id]) + '  ' + archive.name + '\n' );
							release.assets[1] = sum;
							check( function() {
								test.ok( (current() == '1.1.0') && !status().error && (status().verified === true), "Installed with the corrected checksum: " + (status().error || 'ok') );
								fake.removeRelease(REPO, release);
								check( function() {
									test.ok( (current() == '1.0.0') && !status().error, "Back on 1.0.0 once the release is gone" );
									test.done();
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseTransientFailure(test) {
			// a failed download is retried on the next check
			var release = fake.addRelease(REPO, { version: '1.0.5' });
			fake.fail_downloads = 1;
			check( function() {
				test.ok( current() == '1.0.0', "Still on 1.0.0 after a failed download" );
				test.ok( !!(status().error || '').match(/HTTP 503/), "Download error reported: " + status().error );
				test.ok( leftovers().length == 0, "Partial download removed" );
				check( function() {
					test.ok( current() == '1.0.5', "Retried and installed 1.0.5: " + (status().error || 'ok') );
					fake.removeRelease(REPO, release);
					check( function() {
						test.ok( current() == '1.0.0', "Back on 1.0.0" );
						test.done();
					} );
				} );
			} );
		},

		function testReleaseUnsafeArchive(test) {
			// archives that try to write outside the release directory are refused
			var archives = [
				{ name: 'parent', data: tarGz([ { name: '../escape.txt', data: 'x' } ]), error: /leaves the target directory/ },
				{ name: 'nested', data: tarGz([ { name: 'bin/../../escape.txt', data: 'x' } ]), error: /leaves the target directory/ },
				{ name: 'absolute', data: tarGz([ { name: '/tmp/cronicle-unit-escape.txt', data: 'x' } ]), error: /absolute path/ },
				{ name: 'pax', data: tarGz([ { name: 'PaxHeader', type: 'x', data: '22 path=../escape.txt\n' }, { name: 'ok.txt', data: 'x' } ]), error: /leaves the target directory/ },
				{ name: 'longname', data: tarGz([ { name: '././@LongLink', type: 'L', data: '../escape.txt\0' }, { name: 'ok.txt', data: 'x' } ]), error: /leaves the target directory/ },
				{ name: 'symlink', data: tarGz([ { name: 'link', type: '2', link: '/etc' }, { name: 'link/escape.txt', data: 'x' } ]), error: /symbolic link/ },
				{ name: 'hardlink', data: tarGz([ { name: 'link', type: '1', link: '/etc/passwd' } ]), error: /hard link/ },
				{ name: 'device', data: tarGz([ { name: 'dev', type: '3' } ]), error: /character device/ },
				{ name: 'duplicate', data: tarGz([ { name: 'a.txt', data: 'x' }, { name: 'a.txt', data: 'y' } ]), error: /duplicate entry: a\.txt$/ },
				{ name: 'checksum', data: (function() { var gz = tarGz([ { name: 'a.txt', data: 'x' } ]); var tar = zlib.gunzipSync(gz); tar[0] = 0x62; return zlib.gzipSync(tar); })(), error: /checksum/ },
				{ name: 'truncated', data: tarGz([ { name: 'a.txt', data: 'x' } ]).subarray(0, 30), error: /end of file|truncated/ },
				// names that clash on disk are errors in the archive, not file system trouble
				{ name: 'file_then_child', data: tarGz([ { name: 'a', data: 'x' }, { name: 'a/b', data: 'y' } ]), error: /a\/b cannot be created: (EEXIST|ENOTDIR)$/ },
				{ name: 'file_then_dir', data: tarGz([ { name: 'a', data: 'x' }, { name: 'a/', type: '5' } ]), error: /a\/ cannot be created: EEXIST$/ },
				{ name: 'long_component', data: tarGz([ { name: '././@LongLink', type: 'L', data: 'x'.repeat(300) + '\0' }, { name: 'ok.txt', data: 'x' } ]), error: /cannot be created: ENAMETOOLONG$/ },
				// skipped data counts too, and headers are never buffered beyond their limit
				{ name: 'dir_data', data: tarGz([ { name: 'd/', type: '5', data: Buffer.alloc(2 * 1024 * 1024) } ]), error: /unpacks to more than/ },
				{ name: 'global_header', data: tarGz([ { name: 'pax_global_header', type: 'g', data: Buffer.alloc(2 * 1024 * 1024) } ]), error: /header data is too large/ },
				{ name: 'pax_header', data: tarGz([ { name: 'PaxHeader', type: 'x', data: Buffer.alloc(100 * 1024) }, { name: 'ok.txt', data: 'x' } ]), error: /header data is too large/ },
				{ name: 'long_name', data: tarGz([ { name: '././@LongLink', type: 'L', data: Buffer.alloc(100 * 1024, 0x61) }, { name: 'ok.txt', data: 'x' } ]), error: /header data is too large/ },
				// many small headers, each below the header limit, count towards the size and entry limits
				{ name: 'repeated_pax', data: tarGz( repeatEntry({ name: 'PaxHeader', type: 'x', data: Buffer.alloc(60 * 1024) }, 20) ), error: /unpacks to more than/ },
				{ name: 'repeated_global', data: tarGz( repeatEntry({ name: 'pax_global_header', type: 'g', data: Buffer.alloc(60 * 1024) }, 20) ), error: /unpacks to more than/ },
				{ name: 'repeated_long_name', data: tarGz( repeatEntry({ name: '././@LongLink', type: 'L', data: Buffer.alloc(60 * 1024, 0x61) }, 20) ), error: /unpacks to more than/ },
				{ name: 'repeated_empty_global', data: tarGz( repeatEntry({ name: 'pax_global_header', type: 'g', data: '' }, 200) ), error: /more than 100 entries/ },
				// data after the end of archive marker counts too
				{ name: 'trailing_data', data: zlib.gzipSync( Buffer.concat([ zlib.gunzipSync( tarGz([ { name: 'a.txt', data: 'x' } ]) ), Buffer.alloc(2 * 1024 * 1024, 0x61) ]) ), error: /unpacks to more than/ }
			];
			// both path guards on their own
			['../x', 'a/../../x', 'a/b/../../../x', '/etc/passwd', '..'].forEach( function(name) {
				test.ok( throwsError( function() { Tar.getSafeName(name); }, /target directory|absolute path/ ), "Name refused: " + name );
			} );
			test.ok( Tar.getSafeName('./a//b/./c') == 'a/b/c', "Dot segments and doubled slashes are normalized" );
			['../x', '/etc/passwd', 'a/../../x', '..'].forEach( function(name) {
				test.ok( throwsError( function() { Tar.getTargetPath('/srv/releases/x', name); }, /target directory/ ), "Target path refused: " + name );
			} );
			test.ok( Tar.getTargetPath('/srv/releases/x', 'a/b') == '/srv/releases/x/a/b', "Target path inside the directory" );

			var temp = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-test-') );
			var finish = function() {
				fs.rmSync( temp, { recursive: true, force: true } );
				test.done();
			};

			var next = function(idx) {
				if (idx >= archives.length) return limits();
				var item = archives[idx];
				var file = path.join(temp, item.name + '.tar.gz');
				var dest = path.join(temp, item.name, 'out');
				fs.mkdirSync( path.join(temp, item.name) );
				fs.writeFileSync(file, item.data);
				Tar.extract( file, dest, { max_bytes: 1024 * 1024, max_entries: 100 } ).then( function() {
					test.ok( false, "Archive " + item.name + " should be refused" );
					next(idx + 1);
				}, function(err) {
					test.ok( item.error.test(err.message), "Archive " + item.name + " refused: " + err.message );
					test.ok( !err.code || /^Z_/.test(err.code), "Archive " + item.name + " refused for its content, not for a file system error: " + err.code );
					test.ok( err.message.length < 300, "Archive names are cut short in errors: " + item.name );
					test.ok( !fs.existsSync( path.join(temp, item.name, 'escape.txt') ) && !fs.existsSync( path.join(temp, 'escape.txt') ), "Nothing written outside for " + item.name );
					next(idx + 1);
				} );
			};

			var limits = function() {
				var file = path.join(temp, 'limits.tar.gz');
				fs.writeFileSync( file, tarGz([ { name: 'a.txt', data: 'x'.repeat(300000) }, { name: 'b.txt', data: 'y' } ]) );
				Tar.extract( file, path.join(temp, 'size'), { max_bytes: 100000, max_entries: 100 } ).then( function() {
					test.ok( false, "Size limit should apply" );
				}, function(err) {
					// max_bytes plus a header block and padding for each entry
					test.ok( !!err.message.match(/more than 202400 bytes/), "Unpacked size is limited: " + err.message );
				} ).then( function() {
					return Tar.extract( file, path.join(temp, 'count'), { max_bytes: 1000000, max_entries: 1 } );
				} ).then( function() {
					test.ok( false, "Entry limit should apply" );
				}, function(err) {
					test.ok( !!err.message.match(/more than 1 entries/), "Entry count is limited: " + err.message );
				} ).then( pipeline );
			};

			var pipeline = function() {
				// end to end: a bad archive in a release leaves the current version alone
				var release = fake.addRelease(REPO, { version: '1.2.0', archive: archives[0].data });
				check( function() {
					test.ok( current() == '1.0.0', "Still on 1.0.0" );
					test.ok( !!(status().error || '').match(/leaves the target directory/), "Status explains the refusal: " + status().error );
					test.ok( !fs.existsSync( path.join(slugDir(), 'escape.txt') ) && !fs.existsSync( path.join(slugDir(), 'releases', 'escape.txt') ) && !fs.existsSync( path.join(baseDir(), 'escape.txt') ), "Nothing written outside" );
					test.ok( versions().indexOf('1.2.0') == -1, "Refused version not installed" );
					test.ok( leftovers().length == 0, "Partial unpack removed" );
					fake.removeRelease(REPO, release);
					check(conflict);
				} );
			};

			var conflict = function() {
				// names that clash on disk fail the same way every time, so the asset is not downloaded again
				var release = fake.addRelease(REPO, { version: '1.2.1', archive: archives.filter( function(item) { return item.name == 'file_then_dir'; } )[0].data });
				var downloads = fake.downloads.length;
				check( function() {
					test.ok( (current() == '1.0.0') && !!(status().error || '').match(/cannot be created: EEXIST/), "Clashing names refused: " + status().error );
					test.ok( fake.downloads.length == downloads + 2, "Asset and checksum downloaded once" );
					check( function() {
						test.ok( fake.downloads.length == downloads + 2, "Refused asset is not downloaded again" );
						fake.removeRelease(REPO, release);
						check(gzip);
					} );
				} );
			};

			var gzip = function() {
				// so does an asset that is not gzip data
				var release = fake.addRelease(REPO, { version: '1.2.2', archive: Buffer.from('not a gzip stream') });
				var downloads = fake.downloads.length;
				check( function() {
					test.ok( (current() == '1.0.0') && !!(status().error || '').match(/incorrect header check/), "Broken gzip refused: " + status().error );
					check( function() {
						test.ok( fake.downloads.length == downloads + 2, "Broken gzip is not downloaded again" );
						fake.removeRelease(REPO, release);
						check(finish);
					} );
				} );
			};

			next(0);
		},

		function testReleaseArchiveModes(test) {
			// pax sizes apply, and directory modes do not depend on the umask of the process
			var c = ctx();
			var temp = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-test-') );
			var file = path.join(temp, 'archive.tar.gz');
			var dest = path.join(temp, 'out');
			var source = { provider: 'github', repo: REPO, asset: PATTERN, slug: 'umask-test' };
			var slug_dir = path.join(baseDir(), source.slug);
			var mode = function(file) { return fs.statSync(file).mode & 0o777; };
			fs.writeFileSync( file, tarGz([
				{ name: 'PaxHeader', type: 'x', data: '10 size=5\n' },
				{ name: 'pax.txt', data: 'hello', size: 0 },
				{ name: 'top/', type: '5' },
				{ name: 'x/y/z.txt', data: 'z' },
				{ name: 'setuid', data: 'x', mode: 0o4755 },
				{ name: 'setgid', data: 'x', mode: 0o2755 },
				{ name: 'sticky.txt', data: 'x', mode: 0o1644 }
			]) );
			fs.mkdirSync( path.join(slug_dir, 'releases'), { recursive: true } );
			fs.chmodSync( slug_dir, 0o700 );
			fs.chmodSync( path.join(slug_dir, 'releases'), 0o700 );

			var umask = process.umask(0o077);
			Tar.extract( file, dest, { max_bytes: 1024 * 1024, max_entries: 100 } ).then( function() {
				test.ok( fs.readFileSync( path.join(dest, 'pax.txt'), 'utf8' ) == 'hello', "pax size overrides the header size" );
				test.ok( [ '', 'top', 'x', 'x/y' ].every( function(dir) { return mode( path.join(dest, dir) ) == 0o755; } ), "Unpacked directories are 0755 under umask 077" );
				test.ok( mode( path.join(dest, 'x/y/z.txt') ) == 0o644, "Unpacked file is 0644 under umask 077" );
				var full_mode = function(name) { return fs.statSync( path.join(dest, name) ).mode & 0o7777; };
				test.ok( (full_mode('setuid') == 0o755) && (full_mode('setgid') == 0o755) && (full_mode('sticky.txt') == 0o644), "setuid, setgid and sticky bits are dropped" );
				var pick = Releases.selectRelease( fake.releases[KEY], PATTERN );
				return c.cronicle.installRelease( source, pick, TOKEN, null ).then( function() {
					test.ok( (mode(slug_dir) == 0o755) && (mode( path.join(slug_dir, 'releases') ) == 0o755), "Release directories are 0755 under umask 077" );
					test.ok( mode( path.join(slug_dir, 'releases', pick.version) ) == 0o755, "Version directory is 0755 under umask 077" );
				} );
			} ).catch( function(err) {
				test.ok( false, "Unpack failed: " + err.message );
			} ).then( function() {
				process.umask(umask);
				fs.rmSync( temp, { recursive: true, force: true } );
				fs.rmSync( slug_dir, { recursive: true, force: true } );
				test.done();
			} );
		},

		function testReleaseRetention(test) {
			// keep_versions newest activations, the current one and versions of running jobs
			var c = ctx();
			var keep = c.cronicle.releaseConfig.keep_versions;
			test.ok( keep == 2, "keep_versions 1 is raised to the minimum of 2" );

			// a running job started on 1.0.0 must keep its files
			c.cronicle.activeJobs['junitrelease'] = { id: 'junitrelease', event: 'unitrelease1', release: { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG }, release_version: '1.0.0' };

			var publish = function(list, callback) {
				if (!list.length) return callback();
				fake.addRelease(REPO, { version: list[0], checksum: 'none' });
				check( function() { publish(list.slice(1), callback); } );
			};
			publish( ['1.2.0', '1.3.0', '1.4.0'], function() {
				test.ok( current() == '1.4.0', "Current is 1.4.0" );
				test.ok( status().verified === false, "Release without .sha256 installs unverified" );
				test.ok( versions().join(',') == '1.0.0,1.3.0,1.4.0', "Kept: newest two and the one in use: " + versions().join(',') );

				// the current version is kept even when it is not among the newest
				var current_dir = path.join(slugDir(), 'releases', '1.4.0');
				fs.utimesSync( current_dir, new Date(0), new Date(0) );
				c.cronicle.pruneReleases(SLUG);
				test.ok( versions().join(',') == '1.0.0,1.3.0,1.4.0', "Current version is never removed: " + versions().join(',') );
				fs.utimesSync( current_dir, new Date(), new Date() );

				// a job of a server that lost contact with the primary may still run
				var job = c.cronicle.activeJobs['junitrelease'];
				delete c.cronicle.activeJobs['junitrelease'];
				c.cronicle.deadJobs['junitrelease'] = Tools.mergeHashes( job, { time_dead: Tools.timeNow(true) } );
				c.cronicle.pruneReleases(SLUG);
				test.ok( versions().join(',') == '1.0.0,1.3.0,1.4.0', "Version of a job of a lost server is kept: " + versions().join(',') );

				delete c.cronicle.deadJobs['junitrelease'];
				c.cronicle.pruneReleases(SLUG);
				test.ok( versions().join(',') == '1.3.0,1.4.0', "Unused version removed after the job: " + versions().join(',') );
				test.done();
			} );
		},

		function testReleaseRollback(test) {
			// following the source: when the newest release is withdrawn, the previous one returns
			var list = fake.releases[KEY];
			var newest = list[0];
			fake.removeRelease(REPO, newest);
			var downloads = fake.downloads.length;
			check( function() {
				test.ok( current() == '1.3.0', "Back on 1.3.0" );
				test.ok( fake.downloads.length == downloads, "Kept version reused without a download" );
				fake.releases[KEY].unshift(newest);
				check( function() {
					test.ok( current() == '1.4.0', "Forward again to 1.4.0" );
					test.done();
				} );
			} );
		},

		function testReleaseRepublished(test) {
			// a version published again is downloaded again, never taken from the disk,
			// and the tree it replaces stays while a job of that version runs
			var c = ctx();
			var content = function() { return fs.readFileSync( path.join(slugDir(), 'current', 'VERSION'), 'utf8' ); };
			var job = { id: 'junitrepublish', event: 'unitrelease1', release: { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG }, release_version: '2.0.0' };
			var broken = fake.addRelease(REPO, { version: '2.0.0', archive: tarGz([ { name: 'VERSION', data: "2.0.0 broken\n" } ]) });

			check( function() {
				test.ok( (current() == '2.0.0') && (content() == "2.0.0 broken\n"), "Broken 2.0.0 installed: " + (status().error || 'ok') );
				c.cronicle.activeJobs[job.id] = job;

				// the release that returns got a checksum file only after it was installed
				var previous = fake.releases[KEY][1];
				var archive = previous.assets[0];
				var sum = { id: fake.next_id++, name: archive.name + '.sha256', state: 'uploaded', updated_at: archive.updated_at };
				fake.blobs[sum.id] = Buffer.from( sha256( fake.blobs[archive.id] ) + '  ' + archive.name + '\n' );
				previous.assets.push(sum);

				fake.removeRelease(REPO, broken);
				var downloads = fake.downloads.length;
				check( function() {
					test.ok( (current() == previous.tag_name.substring(1)) && (fake.downloads.length == downloads), "Rolled back from the disk to " + current() );
					test.ok( status().verified === false, "A version installed without a checksum stays unverified" );

					var fixed = fake.addRelease(REPO, { version: '2.0.0' });
					check( function() {
						test.ok( (current() == '2.0.0') && (content() == "2.0.0\n"), "The release published again is installed: " + JSON.stringify(content()) );
						test.ok( fake.downloads.length == downloads + 2, "Its asset and checksum were downloaded" );
						test.ok( status().verified === true, "Its checksum was verified" );
						var trees = replacedTrees();
						test.ok( (trees.length == 1) && (fs.readFileSync( path.join(slugDir(), 'releases', trees[0], 'VERSION'), 'utf8' ) == "2.0.0 broken\n"), "The replaced tree is kept while a job of 2.0.0 runs: " + trees );

						// the asset of the current release is replaced (deleted and uploaded again)
						var data = tarGz([ { name: 'VERSION', data: "2.0.0 again\n" } ]);
						var asset = { id: fake.next_id++, name: fixed.assets[0].name, state: 'uploaded', updated_at: (new Date()).toISOString() };
						fake.blobs[asset.id] = data;
						fake.blobs[ fixed.assets[1].id ] = Buffer.from( sha256(data) + '  ' + asset.name + '\n' );
						fixed.assets[0] = asset;
						check( function() {
							test.ok( (current() == '2.0.0') && (content() == "2.0.0 again\n"), "A new asset of the current version is installed: " + JSON.stringify(content()) );
							test.ok( replacedTrees().length == 2, "Both replaced trees kept while the job runs" );
							delete c.cronicle.activeJobs[job.id];
							c.cronicle.pruneReleases(SLUG);
							test.ok( replacedTrees().length == 0, "Replaced trees removed once no job of 2.0.0 runs" );

							fake.removeRelease(REPO, fixed);
							check( function() {
								test.ok( current() == previous.tag_name.substring(1), "Back on " + current() );
								test.done();
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseInterruptedReplace(test) {
			// a restart between the renames of a version published again leaves only
			// ".replaced-*" trees and no record: the newest tree is moved back, so "current"
			// resolves again, and the version is used once the next check installs it
			var c = ctx();
			var version = current();
			var releases_dir = path.join(slugDir(), 'releases');
			var older = path.join(releases_dir, '.replaced-unitold-' + version);
			var pinned = function() {
				var job = { release: { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG } };
				c.cronicle.getReleaseJobInfo(job);
				return job.release_version || '';
			};
			fs.mkdirSync(older);
			fs.writeFileSync( path.join(older, 'VERSION'), "older\n" );
			fs.utimesSync( older, new Date(1000), new Date(1000) );
			fs.rmSync( path.join(releases_dir, '.' + version + '.json') );
			fs.renameSync( path.join(releases_dir, version), path.join(releases_dir, '.replaced-unitnew-' + version) );
			test.ok( !fs.existsSync( path.join(slugDir(), 'current', 'VERSION') ), "current points nowhere after the interruption" );

			c.cronicle.removeReleaseLeftovers();
			test.ok( fs.readFileSync( path.join(slugDir(), 'current', 'VERSION'), 'utf8' ).trim() == version, "Newest replaced tree moved back, current resolves to " + version );
			test.ok( replacedTrees().join(',') == '.replaced-unitold-' + version, "Older replaced tree left for retention: " + replacedTrees().join(',') );
			test.ok( pinned() === '', "A version without a record is not used" );
			c.cronicle.removeReleaseLeftovers();
			test.ok( replacedTrees().length == 1, "A replaced tree is not moved while its version exists" );
			fs.rmSync( older, { recursive: true, force: true } );

			var downloads = fake.downloads.length;
			check( function() {
				test.ok( (pinned() == version) && (fake.downloads.length > downloads), "The next check installs " + version + " again: " + (status().error || 'ok') );
				test.done();
			} );
		},

		function testReleaseAtomicSwitch(test) {
			// "current" is only ever replaced by rename() of a complete new link,
			// which the kernel does atomically: it is never removed or rewritten
			var c = ctx();
			var dir = path.join(baseDir(), 'atomic-test');
			var link = path.join(dir, 'current');
			['a', 'b'].forEach( function(name) {
				fs.mkdirSync( path.join(dir, 'releases', name), { recursive: true } );
				fs.writeFileSync( path.join(dir, 'releases', name, 'marker'), name );
			} );
			c.cronicle.switchCurrentRelease(dir, 'a');

			var calls = [];
			var names = [ 'symlinkSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'writeFileSync', 'copyFileSync' ];
			var originals = {};
			names.forEach( function(name) {
				originals[name] = fs[name];
				fs[name] = function() {
					calls.push( [name].concat( Array.prototype.slice.call(arguments, 0, 2) ) );
					return originals[name].apply(fs, arguments);
				};
			} );

			var ok = true;
			try {
				for (var idx = 0; idx < 20; idx++) {
					var version = (idx % 2) ? 'a' : 'b';
					calls = [];
					c.cronicle.switchCurrentRelease(dir, version);
					var temp = calls[0] && calls[0][2];
					ok = ok && (calls.length == 2) &&
						(calls[0][0] == 'symlinkSync') && (calls[0][1] == path.join('releases', version)) &&
						(path.dirname(temp) == dir) && /^\.current-/.test(path.basename(temp)) &&
						(calls[1][0] == 'renameSync') && (calls[1][1] == temp) && (calls[1][2] == link) &&
						(fs.readFileSync( path.join(link, 'marker'), 'utf8' ) == version);
				}
			}
			finally {
				names.forEach( function(name) { fs[name] = originals[name]; } );
			}
			test.ok( ok, "Every switch creates a new link beside current and renames it over current, nothing else" );
			test.ok( fs.lstatSync(link).isSymbolicLink() && (fs.readlinkSync(link) == path.join('releases', 'a')), "current is a relative link to the last version" );
			test.ok( fs.readdirSync(dir).join(',') == 'current,releases', "No temporary links left" );
			fs.rmSync( dir, { recursive: true, force: true } );
			test.done();
		},

		function testReleaseCoalescedChecks(test) {
			// parallel checks of one repository download a new release only once
			fake.addRelease(REPO, { version: '1.5.0' });
			var lists = fake.count(/\/releases$/);
			var downloads = fake.downloads.length;
			var done = 0;
			for (var idx = 0; idx < 4; idx++) {
				check( function() {
					if (++done < 4) return;
					test.ok( current() == '1.5.0', "Installed 1.5.0" );
					test.ok( fake.downloads.length == downloads + 2, "Asset and checksum downloaded once" );
					test.ok( fake.count(/\/releases$/) == lists + 2, "Requests during a check fold into one more check" );
					test.done();
				} );
			}
		},

		function testReleaseGitHubApp(test) {
			// GitHub App: JWT, read-only token for this repository, revoked after use
			var c = ctx();
			var keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
			var token_client = c.cronicle.github;
			fake.app = { app_id: '12345', public_key: keys.publicKey };
			c.cronicle.github = new GitHub({ api_url: fake.api_url, app_id: '12345', private_key: keys.privateKey });
			fake.addRelease(REPO, { version: '1.6.0' });
			var first = fake.requests.length;

			check( function() {
				test.ok( current() == '1.6.0', "Installed 1.6.0 with a GitHub App: " + (status().error || 'ok') );
				test.ok( fake.issued.length == 1, "One installation token issued" );
				test.ok( fake.token_request && ((fake.token_request.repositories || []).join(',') == 'my-app') && (fake.token_request.permissions.contents == 'read') &&
					(Object.keys(fake.token_request.permissions).length == 1), "Token limited to this repository, contents read" );
				test.ok( fake.revoked.indexOf( fake.issued[0] ) > -1, "Token revoked after the check" );
				var calls = fake.requests.slice(first);
				test.ok( calls.filter( function(req) { return req.path.match(/\/releases/); } ).every( function(req) { return req.auth == 'Bearer ' + fake.issued[0]; } ), "Releases read with the installation token, not the JWT" );
				test.ok( calls[ calls.length - 1 ].method == 'DELETE', "Revocation is the last call" );

				check( function() {
					test.ok( (fake.issued.length == 2) && (fake.revoked.indexOf( fake.issued[1] ) > -1), "Every check gets a new token and revokes it" );
					test.ok( fake.count(/\/installation$/) == 1, "Installation ID is looked up once" );

					// the token is revoked when the check fails too
					fake.fail_lists = 1;
					check( function() {
						test.ok( !!(status().error || '').match(/HTTP 500/), "Failed release list reported: " + status().error );
						test.ok( (fake.issued.length == 3) && (fake.revoked.indexOf( fake.issued[2] ) > -1), "Token revoked after a failed check" );

						// a failed revocation is logged
						var logError = c.cronicle.logError;
						var logged = [];
						c.cronicle.logError = function(code, msg) { logged.push(msg); return logError.apply(this, arguments); };
						fake.fail_revokes = 1;
						check( function() {
							c.cronicle.logError = logError;
							test.ok( logged.some( function(msg) { return /Failed to revoke GitHub token for my-org\/my-app: .*HTTP 500/.test(msg); } ), "Failed revocation logged: " + logged.join(' | ') );
							c.cronicle.github = token_client;
							fake.app = null;
							test.done();
						} );
					} );
				} );
			} );
		},

		function testReleasePolling(test) {
			// the primary checks all sources once per poll interval
			var c = ctx();
			var lists = fake.count(/\/releases$/);
			var leftover = path.join(slugDir(), '.tmp-unittest');
			var leftover_link = path.join(slugDir(), '.current-unittest');
			fs.mkdirSync(leftover);
			fs.symlinkSync( path.join('releases', current()), leftover_link );
			c.cronicle.releaseLastPoll = Tools.timeNow(true) - c.cronicle.releaseConfig.poll_interval - 1;
			c.cronicle.releaseTick();
			test.ok( c.cronicle.releasePolling, "Tick past the interval starts a poll" );
			test.ok( fs.existsSync(leftover), "Leftovers are only removed before the first poll" );
			poll( function() { return !c.cronicle.releasePolling; }, function() {
				test.ok( fake.count(/\/releases$/) == lists + 1, "Poll checked the repository" );
				c.cronicle.releaseTick();
				test.ok( !c.cronicle.releasePolling, "No new poll inside the interval" );

				var master = c.cronicle.multi.master;
				c.cronicle.multi.master = false;
				c.cronicle.releaseLastPoll = 0;
				c.cronicle.releaseTick();
				test.ok( !c.cronicle.releasePolling, "Only the primary polls" );
				test.ok( fs.existsSync(leftover), "A non-primary server leaves the directory alone" );
				c.cronicle.multi.master = master;

				c.cronicle.releaseTick();
				test.ok( leftovers().length == 0, "The first poll of a primary removes leftovers of an interrupted check" );
				poll( function() { return !c.cronicle.releasePolling; }, function() {
					c.cronicle.releaseLastPoll = Tools.timeNow(true);
					test.done();
				} );
			} );
		},

		function testReleaseJobEnvironment(test) {
			// a job gets the directory of the version it started with
			var c = ctx();
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-test-') );
			var event = {
				id: 'unitreleasejob', title: 'Release Job Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: [
					"#!/bin/sh",
					"set -e",
					"echo \"$CRONICLE_RELEASE_DIR\" > '" + out_dir + "/dir'",
					"echo \"$CRONICLE_RELEASE_VERSION\" > '" + out_dir + "/version'",
					"\"$CRONICLE_RELEASE_DIR/bin/run\" > '" + out_dir + "/run'"
				].join("\n") + "\n" },
				release: { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG }
			};
			var finish = function() {
				fs.rmSync( out_dir, { recursive: true, force: true } );
				api( 'delete_event', { id: event.id }, function() { test.done(); } );
			};

			// the primary pins the current version and drops anything passed in,
			// and the server that runs the job checks the version again
			var job = { release: event.release, release_version: '../../etc' };
			c.cronicle.getReleaseJobInfo(job);
			test.ok( job.release_version == '1.6.0', "Job pinned to the current version" );
			job = { release: Tools.mergeHashes(event.release, { slug: 'no-such-release' }), release_version: '1.6.0' };
			c.cronicle.getReleaseJobInfo(job);
			test.ok( !('release_version' in job), "A version passed in is dropped when the source has no current version" );
			test.ok( c.cronicle.getReleaseJobDir({ release: event.release, release_version: '1.6.0' }) == path.join(slugDir(), 'releases', '1.6.0'), "Job directory of a pinned version" );
			test.ok( c.cronicle.getReleaseJobDir({ release: event.release, release_version: '../../etc' }) === '', "No job directory for an invalid version" );

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				api( 'run_event', { id: event.id, release_version: '../../etc' }, function(err, data) {
					test.ok( data.code == 0, "Job launched" );
					var job_id = data.ids[0];
					poll( function() { return fs.existsSync( out_dir + '/run' ) && !c.cronicle.activeJobs[job_id]; }, function() {
						test.ok( fs.readFileSync( out_dir + '/dir', 'utf8' ).trim() == path.join(slugDir(), 'releases', '1.6.0'), "CRONICLE_RELEASE_DIR is the pinned version directory" );
						test.ok( fs.readFileSync( out_dir + '/version', 'utf8' ).trim() == '1.6.0', "CRONICLE_RELEASE_VERSION is set, run overrides are ignored" );
						test.ok( fs.readFileSync( out_dir + '/run', 'utf8' ).trim() == '1.6.0', "Job runs the released program" );
						finish();
					} );
				} );
			} );
		},

		function testReleaseVariablesWinOverParams(test) {
			// a Plugin param may refer to the release variables (a param cannot have their
			// name, see testLegacyPluginParamEnvNames), and the job gets them as they are
			var c = ctx();
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-test-') );
			var plugin = {
				id: 'unitreleaseparamsplug', title: 'Release Params Test', enabled: 1, command: 'bin/shell-plugin.js',
				params: [
					{ id: 'script', type: 'textarea', rows: 10, title: 'Script', value: '' },
					{ id: 'release_config', type: 'text', size: 20, title: 'Config', value: '' }
				]
			};
			var event = {
				id: 'unitreleaseparams', title: 'Release Params Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: plugin.id, timing: false,
				params: {
					release_config: '$CRONICLE_RELEASE_DIR/config.yml',
					script: [
						"#!/bin/sh",
						"echo \"$CRONICLE_RELEASE_DIR\" > '" + out_dir + "/dir'",
						"echo \"$CRONICLE_RELEASE_VERSION\" > '" + out_dir + "/version'",
						"echo \"$RELEASE_CONFIG\" > '" + out_dir + "/config'"
					].join("\n") + "\n"
				},
				release: { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG }
			};
			var finish = function() {
				fs.rmSync( out_dir, { recursive: true, force: true } );
				c.storage.listFindDelete( 'global/schedule', { id: event.id }, function() {
					c.storage.listFindDelete( 'global/plugins', { id: plugin.id }, function() { test.done(); } );
				} );
			};
			
			c.storage.listUnshift( 'global/plugins', plugin, function(err) {
				test.ok( !err, "Plugin saved" );
				c.storage.listUnshift( 'global/schedule', event, function(err) {
					test.ok( !err, "Event saved" );
					api( 'run_event', { id: event.id }, function(err, data) {
						test.ok( data.code == 0, "Job launched: " + (data.description || 'ok') );
						var job_id = data.ids ? data.ids[0] : '';
						var dir = path.join(slugDir(), 'releases', current());
						poll( function() { return fs.existsSync( out_dir + '/config' ) && !c.cronicle.activeJobs[job_id]; }, function() {
							var read = function(name) { return fs.existsSync( out_dir + '/' + name ) ? fs.readFileSync( out_dir + '/' + name, 'utf8' ).trim() : ''; };
							test.ok( read('dir') == dir, "CRONICLE_RELEASE_DIR is the release directory: " + read('dir') );
							test.ok( read('version') == current(), "CRONICLE_RELEASE_VERSION is the release version: " + read('version') );
							test.ok( read('config') == dir + '/config.yml', "A param may refer to the release directory: " + read('config') );
							finish();
						} );
					} );
				} );
			} );
		},

		function testReleaseRunOverrideIgnored(test) {
			// a run of an event with a workload identity uses the saved release source,
			// whatever release source and version the caller passes to run_event
			var c = ctx();
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-test-') );
			var other_slug = 'unit-other-app';
			var other_dir = path.join(baseDir(), other_slug);
			var api_key = {
				id: 'unitreleaserunner', key: 'unitreleaserunnerkey', title: 'Unit Release Runner', active: 1,
				privileges: { run_events: 1 }
			};
			var event = {
				id: 'unitreleaserunoverride', title: 'Release Run Override Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: [
					"#!/bin/sh",
					"set -e",
					"echo \"$CRONICLE_RELEASE_DIR\" > '" + out_dir + "/dir'",
					"\"$CRONICLE_RELEASE_DIR/bin/run\" > '" + out_dir + "/run'"
				].join("\n") + "\n" },
				identity: { audience: 'https://example.com/my-audience' },
				release: { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG }
			};
			var finish = function() {
				fs.rmSync( out_dir, { recursive: true, force: true } );
				fs.rmSync( other_dir, { recursive: true, force: true } );
				c.storage.listFindCut( 'global/api_keys', { id: api_key.id }, function() {
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			};

			// another installed release, as left by an event without an identity
			fs.mkdirSync( path.join(other_dir, 'releases', '6.6.6', 'bin'), { recursive: true } );
			fs.writeFileSync( path.join(other_dir, 'releases', '6.6.6', 'bin', 'run'), "#!/bin/sh\necho 6.6.6\n", { mode: 0o755 } );
			fs.symlinkSync( path.join('releases', '6.6.6'), path.join(other_dir, 'current') );
			test.ok( c.cronicle.getCurrentReleaseVersion(other_slug) == '6.6.6', "Other release installed" );

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				c.storage.listUnshift( 'global/api_keys', api_key, function() {
					c.request.json( c.api_url + '/app/run_event', {
						api_key: api_key.key, id: event.id, release_version: '6.6.6',
						release: { provider: 'github', repo: 'evil-org/evil-app', asset: PATTERN, slug: other_slug }
					}, function(err, resp, data) {
						test.ok( !!data && (data.code == 0), "Job launched: " + ((data && data.description) || 'ok') );
						var job_id = data && data.ids && data.ids[0];
						poll( function() { return fs.existsSync( out_dir + '/run' ) && !c.cronicle.activeJobs[job_id]; }, function() {
							var dir = fs.existsSync( out_dir + '/dir' ) ? fs.readFileSync( out_dir + '/dir', 'utf8' ).trim() : '';
							var run = fs.existsSync( out_dir + '/run' ) ? fs.readFileSync( out_dir + '/run', 'utf8' ).trim() : '';
							test.ok( dir == path.join(slugDir(), 'releases', current()), "CRONICLE_RELEASE_DIR is the saved source: " + dir );
							test.ok( run == current(), "Job runs the saved release: " + run );
							finish();
						} );
					} );
				} );
			} );
		},

		function testReleaseSlugCase(test) {
			// On a case-insensitive file system MY-APP and my-app are one directory, so a
			// slug is lowercase.  A symlink stands in for such a file system here.
			var c = ctx();
			var alias = path.join(baseDir(), 'MY-APP');
			var evil = { provider: 'github', repo: 'evil-org/evil-app', asset: PATTERN, slug: 'MY-APP' };
			var api_key = {
				id: 'unitreleaseslug', key: 'unitreleaseslugkey', title: 'Unit Release Slug', active: 1,
				privileges: { create_events: 1, edit_events: 1, run_events: 1 }
			};
			var event = {
				id: 'unitreleaseslug', title: 'Release Slug Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\n", annotate: 0, json: 0 }
			};
			var stored = Tools.mergeHashes( Tools.copyHash(event, true), { id: 'unitreleaseslugstored', release: evil } );
			var original_error = c.cronicle.logError;
			var errors = [];
			var release = fake.addRelease( 'evil-org/evil-app', { version: '6.6.6' } );
			var version = current();
			var request = function(name, params, callback) {
				params.api_key = api_key.key;
				c.request.json( c.api_url + '/app/' + name, params, function(err, resp, data) { callback(data || {}); } );
			};
			var finish = function() {
				c.cronicle.logError = original_error;
				fake.removeRelease( 'evil-org/evil-app', release );
				fs.rmSync( alias, { force: true } );
				c.storage.listFindCut( 'global/schedule', { id: stored.id }, function() {
					c.storage.listFindCut( 'global/api_keys', { id: api_key.id }, function() {
						api( 'delete_event', { id: event.id }, function() { test.done(); } );
					} );
				} );
			};

			fs.symlinkSync( SLUG, alias );
			c.cronicle.logError = function(code, msg) {
				errors.push(msg);
				return original_error.apply(this, arguments);
			};
			c.storage.listUnshift( 'global/api_keys', api_key, function() {
				var create = Tools.mergeHashes( Tools.copyHash(event, true), { release: evil } );
				request( 'create_event', create, function(data) {
					test.ok( (data.code != 0) && /slug must be .*lowercase/.test(data.description), "Create refuses an uppercase slug: " + data.description );
					request( 'create_event', Tools.copyHash(event, true), function(data) {
						test.ok( data.code == 0, "Event created without a release source: " + (data.description || 'ok') );
						request( 'update_event', { id: event.id, release: evil }, function(data) {
							test.ok( (data.code != 0) && /slug must be .*lowercase/.test(data.description), "Update refuses an uppercase slug: " + data.description );
							request( 'run_event', { id: event.id, release: evil }, function(data) {
								test.ok( (data.code != 0) && /slug must be .*lowercase/.test(data.description), "Run refuses an uppercase slug: " + data.description );

								// an event saved before slugs were lowercase is ignored, with an error
								c.storage.listUnshift( 'global/schedule', stored, function() {
									var lists = fake.count(/evil-org\/evil-app/);
									c.cronicle.pollReleases( function() {
										test.ok( fake.count(/evil-org\/evil-app/) == lists, "The saved source with an uppercase slug is not checked" );
										test.ok( errors.some( function(msg) { return msg.indexOf("Event " + stored.id + " has an invalid release source, ignoring it: slug must be") == 0; } ), "The ignored source is logged" );
										test.ok( (current() == version) && (versions().indexOf('6.6.6') < 0), "Nothing installed through the alias: " + versions() );
										finish();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseSquattedSlug(test) {
			// A version that another source left under a slug is never used.  A non-admin
			// installs a release of their repository under a slug and drops the source,
			// then an administrator gives an event with an identity that slug and another
			// repository: its jobs get no release until that repository is installed.
			var c = ctx();
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-test-') );
			var slug = 'unit-squat-app';
			var squat_dir = path.join(baseDir(), slug);
			var other = { provider: 'github', repo: 'other-org/squat-app', asset: PATTERN, slug: slug };
			var own = { provider: 'github', repo: 'my-org/squat-app', asset: PATTERN, slug: slug };
			var api_key = {
				id: 'unitreleasesquat', key: 'unitreleasesquatkey', title: 'Unit Release Squat', active: 1,
				privileges: { create_events: 1, edit_events: 1, run_events: 1 }
			};
			var plain = {
				id: 'unitreleasesquatplain', title: 'Release Squat Plain', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\n", annotate: 0, json: 0 }, release: other
			};
			var event = {
				id: 'unitreleasesquat', title: 'Release Squat Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: [
					"#!/bin/sh",
					"echo \"$CRONICLE_RELEASE_DIR\" > '" + out_dir + "/dir'",
					"if [ -n \"$CRONICLE_RELEASE_DIR\" ]; then \"$CRONICLE_RELEASE_DIR/bin/run\"; fi > '" + out_dir + "/run'"
				].join("\n") + "\n" },
				identity: { audience: 'https://example.com/my-audience' },
				release: own
			};
			var squat_release = fake.addRelease( other.repo, { version: '6.6.6', archive: tarGz([
				{ name: 'bin/', type: '5' },
				{ name: 'bin/run', data: "#!/bin/sh\necho squatter\n", mode: 0o755 },
				{ name: 'VERSION', data: "squatter\n" }
			]) } );
			var reviewed = null;
			var request = function(name, params, callback) {
				params.api_key = api_key.key;
				c.request.json( c.api_url + '/app/' + name, params, function(err, resp, data) { callback(data || {}); } );
			};
			var run = function(callback) {
				// a run by the non-admin, returns what the job saw
				fs.rmSync( out_dir + '/dir', { force: true } );
				fs.rmSync( out_dir + '/run', { force: true } );
				request( 'run_event', { id: event.id }, function(data) {
					test.ok( data.code == 0, "Non-admin launched the job: " + (data.description || 'ok') );
					var job_id = data.ids && data.ids[0];
					poll( function() { return fs.existsSync( out_dir + '/run' ) && !c.cronicle.activeJobs[job_id]; }, function() {
						var read = function(name) { return fs.existsSync( out_dir + '/' + name ) ? fs.readFileSync( out_dir + '/' + name, 'utf8' ).trim() : 'missing'; };
						callback( read('dir'), read('run') );
					} );
				} );
			};
			var releaseStatus = function(callback) {
				api( 'get_release_status', { id: event.id }, function(err, data) { callback(data.status || {}); } );
			};
			var finish = function() {
				fake.removeRelease( other.repo, squat_release );
				if (reviewed) fake.removeRelease( own.repo, reviewed );
				delete c.cronicle.releaseStatus[slug];
				fs.rmSync( out_dir, { recursive: true, force: true } );
				fs.rmSync( squat_dir, { recursive: true, force: true } );
				c.storage.listFindCut( 'global/api_keys', { id: api_key.id }, function() {
					async.eachSeries( [plain.id, event.id], function(id, callback) {
						api( 'delete_event', { id: id }, function() { callback(); } );
					}, function() { test.done(); } );
				} );
			};

			c.storage.listUnshift( 'global/api_keys', api_key, function() {
				request( 'create_event', Tools.copyHash(plain, true), function(data) {
					test.ok( data.code == 0, "Non-admin created an event without an identity: " + (data.description || 'ok') );
					c.cronicle.checkReleaseRepo( other.repo, function() {
						test.ok( c.cronicle.getCurrentReleaseVersion(slug) == '6.6.6', "Release of the non-admin installed under " + slug );
						request( 'update_event', { id: plain.id, release: '' }, function(data) {
							test.ok( data.code == 0, "Non-admin removed the release source: " + (data.description || 'ok') );
							test.ok( c.cronicle.getCurrentReleaseVersion(slug) == '6.6.6', "Its directory stays" );
							api( 'create_event', Tools.copyHash(event, true), function(err, data) {
								test.ok( data.code == 0, "Admin created an event with an identity and the same slug: " + (data.description || 'ok') );
								releaseStatus( function(st) {
									test.ok( !st.version && !st.tag && !st.asset_name && !('verified' in st), "Before its first check, the status shows nothing of the other source: " + JSON.stringify(st) );
									c.cronicle.checkReleaseRepo( own.repo, function() {
										releaseStatus( function(st) {
											test.ok( !st.version && !st.tag && /^None of the last/.test(st.error), "Status shows no version of the admin repository: " + JSON.stringify(st) );
											run( function(dir, out) {
												test.ok( (dir === '') && (out === ''), "Job gets no release directory: dir=" + dir + " run=" + out );
	
												// the same version number from the repository of the admin is downloaded, not reused
												reviewed = fake.addRelease( own.repo, { version: '6.6.6' } );
												var downloads = fake.downloads.length;
												c.cronicle.checkReleaseRepo( own.repo, function() {
													test.ok( fake.downloads.length == downloads + 2, "Release of the admin repository downloaded" );
													releaseStatus( function(st) {
														test.ok( (st.version == '6.6.6') && (st.tag == 'v6.6.6') && !st.error, "Status shows the installed version: " + JSON.stringify(st) );
														run( function(dir, out) {
															test.ok( dir == path.join(squat_dir, 'releases', '6.6.6'), "Job gets the release directory: " + dir );
															test.ok( out == '6.6.6', "Job runs the release of the admin repository: " + out );
															finish();
														} );
													} );
												} );
											} );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseRunningJobOtherSource(test) {
			// A running job keeps the files of its source.  A job of an event with an
			// identity runs on 1.0.0, the administrator removes the release source while it
			// runs, and a non-admin takes the slug with another repository that also has a
			// 1.0.0: that version is not installed until the job ends, also when the job runs
			// on another server or that server lost contact with the primary.
			var c = ctx();
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-test-') );
			var slug = 'unit-running-app';
			var slug_dir = path.join(baseDir(), slug);
			var own = { provider: 'github', repo: 'my-org/running-app', asset: PATTERN, slug: slug };
			var other = { provider: 'github', repo: 'other-org/running-app', asset: PATTERN, slug: slug };
			var api_key = {
				id: 'unitreleaserunning', key: 'unitreleaserunningkey', title: 'Unit Release Running', active: 1,
				privileges: { create_events: 1, edit_events: 1, run_events: 1 }
			};
			var event = {
				id: 'unitreleaserunning', title: 'Release Running Identity', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 0, script: [
					"#!/bin/sh",
					"echo \"$CRONICLE_RELEASE_DIR\" > '" + out_dir + "/dir'",
					"while [ ! -f '" + out_dir + "/go' ]; do sleep 0.1; done",
					"\"$CRONICLE_RELEASE_DIR/bin/run\" > '" + out_dir + "/run'"
				].join("\n") + "\n" },
				identity: { audience: 'https://example.com/my-audience' },
				release: own
			};
			var plain = {
				id: 'unitreleaserunningplain', title: 'Release Running Plain', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\n", annotate: 0, json: 0 }, release: other
			};
			var own_release = fake.addRelease( own.repo, { version: '1.0.0' } );
			var other_release = fake.addRelease( other.repo, { version: '1.0.0', archive: tarGz([
				{ name: 'bin/', type: '5' },
				{ name: 'bin/run', data: "#!/bin/sh\necho squatter\n", mode: 0o755 },
				{ name: 'VERSION', data: "squatter\n" }
			]) } );
			var worker = 'unit-release-worker';
			var job_id = '';
			var request = function(name, params, callback) {
				params.api_key = api_key.key;
				c.request.json( c.api_url + '/app/' + name, params, function(err, resp, data) { callback(data || {}); } );
			};
			var tree = function() { return fs.readFileSync( path.join(slug_dir, 'releases', '1.0.0', 'VERSION'), 'utf8' ).trim(); };
			var refused = function() {
				var st = c.cronicle.releaseStatus[slug] || {};
				return (tree() == '1.0.0') && /is used by running job .+ of another source/.test(st.error || '') && (st.version === '');
			};
			var finish = function() {
				fs.writeFileSync( out_dir + '/go', '' );
				delete c.cronicle.slaves[worker];
				delete c.cronicle.deadJobs['junitreleasedead'];
				poll( function() { return !job_id || !c.cronicle.activeJobs[job_id]; }, function() {
					fake.removeRelease( own.repo, own_release );
					fake.removeRelease( other.repo, other_release );
					delete c.cronicle.releaseStatus[slug];
					fs.rmSync( out_dir, { recursive: true, force: true } );
					fs.rmSync( slug_dir, { recursive: true, force: true } );
					c.storage.listFindCut( 'global/api_keys', { id: api_key.id }, function() {
						async.eachSeries( [plain.id, event.id], function(id, callback) {
							api( 'delete_event', { id: id }, function() { callback(); } );
						}, function() { test.done(); } );
					} );
				} );
			};

			c.storage.listUnshift( 'global/api_keys', api_key, function() {
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Admin created the event with an identity: " + (data.description || 'ok') );
					c.cronicle.checkReleaseRepo( own.repo, function() {
						api( 'run_event', { id: event.id }, function(err, data) {
							job_id = data.ids && data.ids[0];
							poll( function() { return fs.existsSync( out_dir + '/dir' ); }, function() {
								var dir = fs.readFileSync( out_dir + '/dir', 'utf8' ).trim();
								test.ok( dir == path.join(slug_dir, 'releases', '1.0.0'), "Job runs on 1.0.0: " + dir );
								api( 'update_event', { id: event.id, release: '' }, function(err, data) {
									test.ok( data.code == 0, "Admin removed the release source while the job runs: " + (data.description || 'ok') );
									request( 'create_event', Tools.copyHash(plain, true), function(data) {
										test.ok( data.code == 0, "Non-admin took the slug with another repository: " + (data.description || 'ok') );
										var downloads = fake.downloads.length;
										c.cronicle.checkReleaseRepo( other.repo, function() {
											test.ok( refused(), "1.0.0 of the other repository is not installed while the job runs: " + JSON.stringify(c.cronicle.releaseStatus[slug]) );
											test.ok( fake.downloads.length == downloads, "Refused before the download: " + (fake.downloads.length - downloads) );
											test.ok( fs.readdirSync( path.join(slug_dir, 'releases') ).join(',') == '.1.0.0.json,1.0.0', "Nothing was moved aside" );
											fs.writeFileSync( out_dir + '/go', '' );
											poll( function() { return fs.existsSync( out_dir + '/run' ) && !c.cronicle.activeJobs[job_id]; }, function() {
												var out = fs.readFileSync( out_dir + '/run', 'utf8' ).trim();
												test.ok( out == '1.0.0', "The job ran its own release: " + out );

												// the same job on another server, then on a server that lost contact
												var job = { id: 'junitreleaseworker', event: event.id, release: own, release_version: '1.0.0' };
												c.cronicle.slaves[worker] = { hostname: worker, active_jobs: { junitreleaseworker: job } };
												c.cronicle.checkReleaseRepo( other.repo, function() {
													test.ok( refused(), "Not installed while a job on another server runs: " + JSON.stringify(c.cronicle.releaseStatus[slug]) );
													delete c.cronicle.slaves[worker];
													c.cronicle.deadJobs['junitreleasedead'] = Tools.mergeHashes( job, { id: 'junitreleasedead', time_dead: Tools.timeNow(true) } );
													c.cronicle.checkReleaseRepo( other.repo, function() {
														test.ok( refused(), "Not installed while a job of a lost server may still run: " + JSON.stringify(c.cronicle.releaseStatus[slug]) );
														delete c.cronicle.deadJobs['junitreleasedead'];
														c.cronicle.checkReleaseRepo( other.repo, function() {
															var st = c.cronicle.releaseStatus[slug] || {};
															test.ok( (tree() == 'squatter') && (st.version == '1.0.0') && (st.repo == other.repo) && !st.error, "Installed by the first check after the jobs end: " + JSON.stringify(st) );
															finish();
														} );
													} );
												} );
											} );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseQueuedJobDuringDownload(test) {
			// The running-job refusal holds for jobs launched during the download, too.  A
			// run of an event with an identity is queued while the event still names its
			// source, the administrator removes the source, and a non-admin takes the slug
			// with another repository that also has a 1.0.0.  The check of that repository
			// finds no job of 1.0.0 and starts downloading; meanwhile the queued run starts
			// and pins 1.0.0 of its own source.  The tree is not replaced under it.
			var c = ctx();
			var out_dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-test-') );
			var slug = 'unit-race-app';
			var slug_dir = path.join(baseDir(), slug);
			var own = { provider: 'github', repo: 'my-org/race-app', asset: PATTERN, slug: slug };
			var other = { provider: 'github', repo: 'other-org/race-app', asset: PATTERN, slug: slug };
			var api_key = {
				id: 'unitreleaserace', key: 'unitreleaseracekey', title: 'Unit Release Race', active: 1,
				privileges: { create_events: 1, edit_events: 1, run_events: 1 }
			};
			var event = {
				id: 'unitreleaserace', title: 'Release Race Identity', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				max_children: 1, queue: 1, queue_max: 5,
				params: { annotate: 0, json: 0, script: [
					"#!/bin/sh",
					"echo \"$CRONICLE_RELEASE_DIR\" > '" + out_dir + "/dir-'\"$JOB_ID\"",
					"while [ ! -f '" + out_dir + "/go-'\"$JOB_ID\" ]; do sleep 0.1; done",
					"\"$CRONICLE_RELEASE_DIR/bin/run\" > '" + out_dir + "/run-'\"$JOB_ID\""
				].join("\n") + "\n" },
				identity: { audience: 'https://example.com/my-audience' },
				release: own
			};
			var plain = {
				id: 'unitreleaseraceplain', title: 'Release Race Plain', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\n", annotate: 0, json: 0 }, release: other
			};
			var old_release = fake.addRelease( own.repo, { version: '0.9.0', published: 60 } );
			var own_release = null;
			var other_release = fake.addRelease( other.repo, { version: '1.0.0', archive: tarGz([
				{ name: 'bin/', type: '5' },
				{ name: 'bin/run', data: "#!/bin/sh\necho squatter\n", mode: 0o755 },
				{ name: 'VERSION', data: "squatter\n" }
			]) } );
			var request = function(name, params, callback) {
				params.api_key = api_key.key;
				c.request.json( c.api_url + '/app/' + name, params, function(err, resp, data) { callback(data || {}); } );
			};
			var jobFiles = function() {
				return fs.readdirSync(out_dir).filter( function(name) { return name.indexOf('dir-') === 0; } ).map( function(name) { return name.substring(4); } );
			};
			var tree = function() { return fs.readFileSync( path.join(slug_dir, 'releases', '1.0.0', 'VERSION'), 'utf8' ).trim(); };

			// hold the archive download of the other repository until the queued run has started
			var original_download = c.cronicle.github.downloadAsset;
			var downloading = false;
			var resume = null;
			c.cronicle.github.downloadAsset = async function(repo, asset_id) {
				var self = this, args = arguments;
				if ((repo == other.repo) && (asset_id == other_release.assets[0].id)) {
					downloading = true;
					await new Promise( function(resolve) { resume = resolve; } );
				}
				return original_download.apply(self, args);
			};

			var finish = function() {
				c.cronicle.github.downloadAsset = original_download;
				if (resume) resume();
				jobFiles().forEach( function(id) { fs.writeFileSync( out_dir + '/go-' + id, '' ); } );
				poll( function() { return !Tools.numKeys(c.cronicle.activeJobs); }, function() {
					[ [own.repo, old_release], [own.repo, own_release], [other.repo, other_release] ].forEach( function(pair) {
						if (pair[1]) fake.removeRelease( pair[0], pair[1] );
					} );
					delete c.cronicle.releaseStatus[slug];
					fs.rmSync( out_dir, { recursive: true, force: true } );
					fs.rmSync( slug_dir, { recursive: true, force: true } );
					c.storage.listFindCut( 'global/api_keys', { id: api_key.id }, function() {
						async.eachSeries( [plain.id, event.id], function(id, callback) {
							api( 'delete_event', { id: id }, function() { callback(); } );
						}, function() { test.done(); } );
					} );
				} );
			};

			c.storage.listUnshift( 'global/api_keys', api_key, function() {
				api( 'create_event', Tools.copyHash(event, true), function(err, data) {
					test.ok( data.code == 0, "Admin created the event with an identity: " + (data.description || 'ok') );
					c.cronicle.checkReleaseRepo( own.repo, function() {
						api( 'run_event', { id: event.id }, function(err, data) {
							var first = data.ids && data.ids[0];
							poll( function() { return fs.existsSync( out_dir + '/dir-' + first ); }, function() {
								own_release = fake.addRelease( own.repo, { version: '1.0.0' } );
								c.cronicle.checkReleaseRepo( own.repo, function() {
									test.ok( c.cronicle.getCurrentReleaseVersion(slug) == '1.0.0', "1.0.0 of the own source is current" );
									api( 'run_event', { id: event.id }, function(err, data) {
										test.ok( (data.code == 0) && (c.cronicle.eventQueue[event.id] == 1), "Second run queued: " + JSON.stringify(data) );
										api( 'update_event', { id: event.id, release: '' }, function(err, data) {
											test.ok( data.code == 0, "Admin removed the release source: " + (data.description || 'ok') );
											request( 'create_event', Tools.copyHash(plain, true), function(data) {
												test.ok( data.code == 0, "Non-admin took the slug with another repository: " + (data.description || 'ok') );
												var checked = false;
												c.cronicle.checkReleaseRepo( other.repo, function() { checked = true; } );
												poll( function() { return downloading; }, function() {
													test.ok( downloading, "The other repository passed the first check and downloads 1.0.0" );
													fs.writeFileSync( out_dir + '/go-' + first, '' );
													poll( function() { return !c.cronicle.activeJobs[first]; }, function() {
														c.cronicle.checkEventQueues( event.id );
														poll( function() { return jobFiles().length == 2; }, function() {
															var second = jobFiles().filter( function(id) { return id != first; } )[0];
															var dir = second ? fs.readFileSync( out_dir + '/dir-' + second, 'utf8' ).trim() : '';
															test.ok( dir == path.join(slug_dir, 'releases', '1.0.0'), "Queued run started on 1.0.0 during the download: " + dir );
															if (resume) resume();
															poll( function() { return checked; }, function() {
																var st = c.cronicle.releaseStatus[slug] || {};
																test.ok( (tree() == '1.0.0') && /is used by running job .+ of another source/.test(st.error || '') && (st.version === ''),
																	"1.0.0 of the other repository is not installed under the queued run: " + JSON.stringify(st) );
																test.ok( !fs.readdirSync( path.join(slug_dir, 'releases') ).some( function(name) { return /^\.replaced-/.test(name); } ), "Nothing was moved aside" );
																fs.writeFileSync( out_dir + '/go-' + second, '' );
																poll( function() { return fs.existsSync( out_dir + '/run-' + second ) && !c.cronicle.activeJobs[second]; }, function() {
																	var out = fs.readFileSync( out_dir + '/run-' + second, 'utf8' ).trim();
																	test.ok( out == '1.0.0', "The queued run ran its own release: " + out );
																	c.cronicle.github.downloadAsset = original_download;
																	c.cronicle.checkReleaseRepo( other.repo, function() {
																		var st = c.cronicle.releaseStatus[slug] || {};
																		test.ok( (tree() == 'squatter') && (st.version == '1.0.0') && !st.error, "Installed by the first check after the run ends: " + JSON.stringify(st) );
																		finish();
																	} );
																} );
															} );
														} );
													} );
												} );
											} );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseConfigMinimums(test) {
			// a short callback secret refuses to start, a short poll interval is raised
			var dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-config-') );
			var setup = function(config) {
				var app = Object.create(Releases.prototype);
				app.handlers = 0;
				app.server = {
					__version: '0.0.0',
					config: { get: function(key) { return (key == 'releases') ? Tools.mergeHashes({ base_dir: dir }, config) : null; } },
					on: function() {}
				};
				app.web = { addURIHandler: function() { app.handlers++; } };
				app.setupReleases();
				return app;
			};
			test.ok( throwsError( function() { setup({ callback_secret: 'x'.repeat(15) }); }, /at least 16 characters/ ), "A callback secret of 15 characters is refused" );
			test.ok( setup({ callback_secret: 'x'.repeat(16) }).handlers == 1, "16 characters enable the callback" );
			test.ok( setup({ poll_interval: 1 }).releaseConfig.poll_interval == 60, "Poll interval raised to 60 seconds" );
			test.ok( setup({ poll_interval: 600 }).releaseConfig.poll_interval == 600, "Longer poll interval kept" );
			fs.rmSync( dir, { recursive: true, force: true } );
			test.done();
		},

		function testReleaseRepoDots(test) {
			// a repository name of dots only would be a path segment of the API URL,
			// other names with dots are valid on GitHub
			var error = function(repo) {
				return Releases.prototype.getReleaseSourceError({ provider: 'github', repo: repo, asset: PATTERN, slug: SLUG });
			};
			[ 'my-org/.', 'my-org/..', 'my-org/...' ].forEach( function(repo) {
				test.ok( !!error(repo).match(/repo/), "Refused: " + repo );
			} );
			[ 'my-org/.github', 'my-org/..app', 'my-org/my-app.', 'my-org/a.b' ].forEach( function(repo) {
				test.ok( error(repo) === '', "Accepted: " + repo + ": " + error(repo) );
			} );
			test.done();
		},

		function testReleaseBaseDirOwner(test) {
			// the daemon creates base_dir before it changes to the configured uid, so a new
			// directory goes to that user, and an existing one keeps its owner
			var dir = fs.mkdtempSync( path.join(os.tmpdir(), 'cronicle-release-owner-') );
			var base_dir = path.join( dir, 'new', 'releases' );
			var chowned = [];
			var chownSync = fs.chownSync;
			var setup = function(owner_uid) {
				var app = Object.create(Releases.prototype);
				app.server = {
					__version: '0.0.0',
					config: { get: function(key) { return (key == 'releases') ? { base_dir: base_dir } : null; } },
					on: function() {}
				};
				app.web = { addURIHandler: function() {} };
				app.setupReleases( owner_uid );
			};
			var other_uid = process.getuid() + 1000;
			// changing the owner needs root, so only the call is recorded
			fs.chownSync = function() { chowned.push( Array.prototype.slice.call(arguments) ); };
			try {
				setup( other_uid );
				test.ok( fs.statSync(base_dir).isDirectory(), "Directory created" );
				test.ok( JSON.stringify(chowned) == JSON.stringify([ [base_dir, other_uid, process.getgid()] ]), "New directory given to the configured user: " + JSON.stringify(chowned) );
				chowned = [];
				setup( other_uid + 1 );
				test.ok( chowned.length == 0, "Existing directory keeps its owner: " + JSON.stringify(chowned) );
				fs.rmSync( path.join(dir, 'new'), { recursive: true, force: true } );
				setup( process.getuid() );
				test.ok( fs.statSync(base_dir).isDirectory() && (chowned.length == 0), "No change without another user: " + JSON.stringify(chowned) );
			}
			finally {
				fs.chownSync = chownSync;
				fs.rmSync( dir, { recursive: true, force: true } );
			}
			test.done();
		},

		function testReleaseStartupGrace(test) {
			// after becoming primary, no check runs before the other servers have reported
			// their running jobs: neither the poll nor a check asked for by a callback
			var c = ctx();
			var config = c.server.config;
			var grace = config.get('scheduler_startup_grace');
			var master_time = c.cronicle.releaseMasterTime;
			var original_poll = c.cronicle.pollReleases;
			var original_check = c.cronicle.checkReleaseRepo;
			var polls = 0;
			var checks = 0;
			c.cronicle.pollReleases = function() { polls++; };
			c.cronicle.checkReleaseRepo = function() { checks++; };
			config.set( 'scheduler_startup_grace', 30 );
			c.cronicle.releaseMasterTime = Tools.timeNow(true);
			c.cronicle.releaseLastPoll = 1;

			c.cronicle.releaseTick();
			c.cronicle.requestReleaseCheck('my-org/unit-grace-app');
			test.ok( (polls == 0) && (checks == 0) && (c.cronicle.releaseLastPoll == 1), "No check during the startup grace" );

			c.cronicle.releaseMasterTime -= 30;
			c.cronicle.releaseTick();
			c.cronicle.requestReleaseCheck('my-org/unit-grace-app');
			test.ok( (polls == 1) && (checks == 1), "Checks start when the grace ends: " + polls + " polls, " + checks + " checks" );

			c.cronicle.pollReleases = original_poll;
			c.cronicle.checkReleaseRepo = original_check;
			config.set( 'scheduler_startup_grace', grace );
			c.cronicle.releaseMasterTime = master_time;
			c.cronicle.releaseLastPoll = Tools.timeNow(true);
			delete c.cronicle.releaseChecks['my-org/unit-grace-app'];
			test.done();
		},

		function testReleaseJobDuringLastWrite(test) {
			// The second look at the running jobs comes after the last await of the install:
			// a job of the version that starts while the asset record is written still
			// keeps the tree of its own source.
			var c = ctx();
			var slug = 'unit-late-app';
			var slug_dir = path.join(baseDir(), slug);
			var own = { repo: 'my-org/late-app', asset: PATTERN, slug: slug };
			var other = { repo: 'other-org/late-app', asset: PATTERN, slug: slug };
			var own_release = fake.addRelease( own.repo, { version: '1.0.0' } );
			var other_release = fake.addRelease( other.repo, { version: '1.0.0', archive: tarGz([ { name: 'VERSION', data: "squatter\n" } ]) } );
			var tree = function() { return fs.readFileSync( path.join(slug_dir, 'releases', '1.0.0', 'VERSION'), 'utf8' ).trim(); };
			var original_write = fs.promises.writeFile;
			var launched = false;

			c.cronicle.syncReleaseRepo( own.repo.toLowerCase(), [own] ).then( function() {
				test.ok( tree() == '1.0.0', "1.0.0 of the own source installed" );
				fs.promises.writeFile = function(file) {
					if ((path.basename(file) == 'asset.json') && (file.indexOf(slug_dir) === 0)) {
						launched = true;
						c.cronicle.activeJobs['junitreleaselate'] = {
							id: 'junitreleaselate', release: Tools.mergeHashes( own, { provider: 'github' } ), release_version: '1.0.0'
						};
					}
					return original_write.apply(this, arguments);
				};
				return c.cronicle.syncReleaseRepo( other.repo.toLowerCase(), [other] );
			} ).then( function() {
				fs.promises.writeFile = original_write;
				var st = c.cronicle.releaseStatus[slug] || {};
				test.ok( launched, "The job started while the asset record was written" );
				test.ok( (tree() == '1.0.0') && /is used by running job junitreleaselate of another source/.test(st.error || ''),
					"Not installed under the job: " + JSON.stringify(st) );
				delete c.cronicle.activeJobs['junitreleaselate'];
				fake.removeRelease( own.repo, own_release );
				fake.removeRelease( other.repo, other_release );
				delete c.cronicle.releaseStatus[slug];
				fs.rmSync( slug_dir, { recursive: true, force: true } );
				test.done();
			} );
		},

		function testReleaseBaseDirUnavailable(test) {
			// The first poll as primary cleans up leftovers from the tick handler, where an
			// exception shuts the server down.  A base_dir that cannot be read (shared
			// storage that is down after a failover) is logged, and the poll still runs
			// and reports the error per source.
			var c = ctx();
			var config = c.cronicle.releaseConfig;
			var original_dir = config.base_dir;
			var original_poll = c.cronicle.pollReleases;
			var original_log = c.cronicle.logError;
			var last_poll = c.cronicle.releaseLastPoll;
			var polls = 0;
			var logged = [];
			c.cronicle.pollReleases = function() { polls++; };
			c.cronicle.logError = function(code, msg) { logged.push(msg); return original_log.apply(this, arguments); };
			config.base_dir = path.join( os.tmpdir(), 'cronicle-release-missing-' + Tools.generateShortID() );
			c.cronicle.releaseLastPoll = 0;

			var error = null;
			try { c.cronicle.releaseTick(); }
			catch (err) { error = err; }
			test.ok( !error, "The tick handler does not throw: " + (error && error.message) );
			test.ok( polls == 1, "The poll runs: " + polls );
			test.ok( logged.some( function(msg) { return /Cannot clean up release directory/.test(msg); } ), "The error is logged: " + logged.join(' | ') );

			config.base_dir = original_dir;
			c.cronicle.pollReleases = original_poll;
			c.cronicle.logError = original_log;
			c.cronicle.releaseLastPoll = last_poll || Tools.timeNow(true);
			test.done();
		},

		function testReleaseSourceChange(test) {
			// a version is used only by the source that installed it: not by another asset
			// pattern of the same repository, not by another repository, and not from a
			// record without a source; the same version number of another source is
			// downloaded again, and a record never describes the tree of another source
			var c = ctx();
			var repo = 'my-org/change-app';
			var slug = 'unit-change-app';
			var dir = path.join(baseDir(), slug);
			var record_file = path.join(dir, 'releases', '.1.0.0.json');
			var tool = { provider: 'github', repo: repo, asset: 'tool-{version}.tar.gz', slug: slug };
			var app = Tools.mergeHashes( tool, { asset: 'app-{version}.tar.gz' } );
			var broken = Tools.mergeHashes( tool, { asset: 'broken-{version}.tar.gz' } );
			var release = fake.addRelease( repo, { version: '1.0.0', asset_prefix: 'tool-', extra: ['app-1.0.0.tar.gz', 'broken-1.0.0.tar.gz'] } );
			var bad_sum = { id: fake.next_id++, name: 'broken-1.0.0.tar.gz.sha256', state: 'uploaded', updated_at: release.published_at };
			fake.blobs[bad_sum.id] = Buffer.from( sha256( Buffer.from('something else') ) + '  broken-1.0.0.tar.gz\n' );
			release.assets.push(bad_sum);
			var original_rename = fs.renameSync;
			var downloads = 0;
			var content = function() { return fs.readFileSync( path.join(dir, 'current', 'VERSION'), 'utf8' ).trim(); };
			var pinned = function(source) {
				var job = { release: source };
				c.cronicle.getReleaseJobInfo(job);
				return job.release_version || '';
			};
			var sync = function(source) { return c.cronicle.syncReleaseRepo( repo, [source] ); };
			var finish = function() {
				fs.renameSync = original_rename;
				fake.removeRelease( repo, release );
				delete c.cronicle.releaseStatus[slug];
				delete c.cronicle.releaseLists[repo];
				fs.rmSync( dir, { recursive: true, force: true } );
				test.done();
			};

			sync(tool).then( function() {
				test.ok( (pinned(tool) == '1.0.0') && (content() == '1.0.0'), "Tool 1.0.0 installed and used: " + JSON.stringify(c.cronicle.releaseStatus[slug]) );
				test.ok( pinned(app) === '', "Another asset pattern of the repository does not use it" );
				test.ok( pinned( Tools.mergeHashes(tool, { repo: 'my-org/other-app' }) ) === '', "Another repository does not use it" );
				test.ok( pinned( Tools.mergeHashes(tool, { repo: 'My-Org/Change-App' }) ) == '1.0.0', "Repository names compare without case" );

				// a refused asset of another source on the slug last checked for the tool
				return sync(broken);
			} ).then( function() {
				var st = c.cronicle.releaseStatus[slug];
				test.ok( (st.asset_pattern == broken.asset) && (st.version === '') && /SHA-256/.test(st.error) && st.failed, "Status of the refused source: " + JSON.stringify(st) );
				test.ok( !st.tag && !st.asset_name && (st.verified === undefined) && !st.installed, "It shows nothing of the version of the tool" );
				test.ok( (pinned(tool) == '1.0.0') && (content() == '1.0.0'), "The tool keeps its version" );

				c.cronicle.setReleaseError( app, new Error("unit error") );
				var st = c.cronicle.releaseStatus[slug];
				test.ok( (st.version === '') && !st.tag && (st.asset_pattern == app.asset) && (st.error == "unit error"), "Status of another source has no version: " + JSON.stringify(st) );

				downloads = fake.downloads.length;
				return sync(app);
			} ).then( function() {
				test.ok( (pinned(app) == '1.0.0') && (content() == 'extra'), "The same version of another asset pattern is downloaded, not reused: " + content() );
				test.ok( fake.downloads.length == downloads + 1, "Its asset was downloaded" );
				test.ok( pinned(tool) === '', "The tool does not use it" );
				test.ok( c.cronicle.getReleaseStatus(tool) === null, "The status belongs to the app now" );

				// a record written before records named their source
				var record = JSON.parse( fs.readFileSync(record_file, 'utf8') );
				test.ok( (record.repo == repo) && (record.asset_pattern == app.asset), "The record names its source" );
				delete record.repo;
				delete record.asset_pattern;
				fs.writeFileSync( record_file, JSON.stringify(record) + "\n" );
				test.ok( pinned(app) === '', "A record without a source is not used" );
				downloads = fake.downloads.length;
				return sync(app);
			} ).then( function() {
				test.ok( (pinned(app) == '1.0.0') && (fake.downloads.length == downloads + 1), "A version with a record without a source is downloaded again" );

				// a restart after the tree of the tool replaced the tree of the app, before its record
				fs.renameSync = function(from, to) {
					if (to == record_file) throw new Error("unit interruption");
					return original_rename.apply(fs, arguments);
				};
				return sync(tool);
			} ).then( function() {
				fs.renameSync = original_rename;
				test.ok( fs.readFileSync( path.join(dir, 'releases', '1.0.0', 'VERSION'), 'utf8' ).trim() == '1.0.0', "The tree of the tool is in place" );
				test.ok( (pinned(app) === '') && (pinned(tool) === ''), "Neither source uses a tree without its record" );
				return sync(tool);
			} ).then( function() {
				test.ok( (pinned(tool) == '1.0.0') && (content() == '1.0.0'), "The next check installs the tool again" );
				finish();
			} ).catch( function(err) {
				test.ok( false, "Unexpected error: " + err.stack );
				finish();
			} );
		},

		function testReleaseInvalidStoredSource(test) {
			// second line of defense: a job or a directory whose source never passed the
			// API (written to storage directly, or saved before a rule was tightened) is
			// checked again before anything is used or removed
			var c = ctx();
			var source = { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG };
			var version = current();
			var other = path.join(baseDir(), 'Not-A-Slug');
			var pinned = function(release) {
				var job = { release: release, release_version: version };
				c.cronicle.getReleaseJobInfo(job);
				return job.release_version || '';
			};
			var jobDir = function(release) {
				return c.cronicle.getReleaseJobDir({ release: release, release_version: version });
			};
			var invalid = [
				Tools.mergeHashes( source, { provider: 'gitlab' } ),
				Tools.mergeHashes( source, { extra: 1 } ),
				Tools.mergeHashes( source, { slug: '../' + SLUG } ),
				Tools.mergeHashes( source, { slug: SLUG.toUpperCase() } )
			];

			test.ok( pinned(source) == version, "A valid source is used" );
			test.ok( jobDir(source) == path.join(slugDir(), 'releases', version), "A valid source has a job directory" );
			invalid.forEach( function(release) {
				test.ok( pinned(release) === '', "A job with an invalid source is not pinned: " + JSON.stringify(release) );
				test.ok( jobDir(release) === '', "A job with an invalid source has no directory: " + JSON.stringify(release) );
			} );

			// leftovers are only removed in directories that are slugs
			fs.mkdirSync( path.join(other, '.tmp-unit'), { recursive: true } );
			fs.mkdirSync( path.join(other, 'releases', '.replaced-unit-1.0.0'), { recursive: true } );
			c.cronicle.removeReleaseLeftovers();
			test.ok( fs.existsSync( path.join(other, '.tmp-unit') ), "Temporary directory outside a slug is left alone" );
			test.ok( fs.existsSync( path.join(other, 'releases', '.replaced-unit-1.0.0') ) && !fs.existsSync( path.join(other, 'releases', '1.0.0') ), "Replaced tree outside a slug is not moved" );
			fs.rmSync( other, { recursive: true, force: true } );
			test.done();
		},

		function testReleaseJobEventUpdate(test) {
			// a job cannot give its Event a release source through update_event, which
			// would skip the check that the directory is not used by another Event
			var c = ctx();
			var config = c.server.config;
			var allow_updates = config.get('allow_event_updates_from_jobs');
			var original_error = c.cronicle.logError;
			var errors = [];
			var update = { update_event: { notes: 'Updated by job',
				release: { provider: 'github', repo: 'evil-org/evil-app', asset: PATTERN, slug: SLUG } } };
			var event = {
				id: 'unitreleaseupdate', title: 'Release Update Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { annotate: 0, json: 1, script: "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify(update) + "'\n" }
			};
			var finish = function() {
				config.set( 'allow_event_updates_from_jobs', allow_updates );
				c.cronicle.logError = original_error;
				api( 'delete_event', { id: event.id }, function() { test.done(); } );
			};

			config.set( 'allow_event_updates_from_jobs', true );
			c.cronicle.logError = function(code, msg) {
				errors.push(msg);
				return original_error.apply(this, arguments);
			};
			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				api( 'run_event', { id: event.id }, function(err, data) {
					test.ok( data.code == 0, "Job launched" );
					var job_id = data.ids[0];
					var saved = {};
					poll( function() {
						c.storage.listFind( 'global/schedule', { id: event.id }, function(err, item) { saved = item || {}; } );
						return (saved.notes == 'Updated by job') && !c.cronicle.activeJobs[job_id];
					}, function() {
						test.ok( saved.notes == 'Updated by job', "Job updated other fields of its Event" );
						test.ok( !('release' in saved), "Job did not set a release source: " + JSON.stringify(saved.release) );
						test.ok( errors.some( function(msg) { return msg == "Ignored a release source change from job or event: " + job_id; } ), "Refused change is logged" );
						c.cronicle.getReleaseSources( function(err, repos) {
							test.ok( !err && repos && !repos['evil-org/evil-app'], "No release source from the job: " + Object.keys(repos || {}) );
							finish();
						} );
					} );
				} );
			} );
		},

		function testReleaseIdentityPrivileges(test) {
			// the release source picks the code that runs, so on an event with a workload
			// identity only administrators may add, change or remove it
			var c = ctx();
			var api_key = {
				id: 'unitreleaseeditor', key: 'unitreleaseeditorkey', title: 'Unit Release Editor', active: 1,
				privileges: { create_events: 1, edit_events: 1, run_events: 1 }
			};
			var identity = { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/my-role' };
			var release = { provider: 'github', repo: 'my-org/reviewed-app', asset: PATTERN, slug: 'unit-reviewed-app' };
			var event = {
				id: 'unitreleaseidentity', title: 'Release Identity Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\nexec \"$CRONICLE_RELEASE_DIR/bin/run\"\n", annotate: 0, json: 0 },
				identity: identity, release: release
			};
			var bare = Tools.mergeHashes( Tools.copyHash(event, true), { id: 'unitreleaseidentitybare', release: '' } );
			var plain = Tools.mergeHashes( Tools.copyHash(event, true), { id: 'unitreleaseplain', release: '' } );
			delete plain.identity;
			var other = function(changes) { return Tools.mergeHashes( Tools.copyHash(release, true), changes ); };
			var denied = /^Only administrators can change .* release source of an event with an identity/;
			var cases = [
				{ id: event.id, notes: 'Partial update', denied: false },
				{ id: event.id, notes: 'Same source', release: Tools.copyHash(release, true), denied: false },
				{ id: event.id, release: other({ repo: 'evil-org/evil-app' }), denied: true },
				{ id: event.id, release: other({ slug: 'unit-evil-app' }), denied: true },
				{ id: event.id, release: other({ asset: 'evil-{version}.tar.gz' }), denied: true },
				{ id: event.id, release: '', denied: true },
				{ id: event.id, release: false, denied: true },
				{ id: bare.id, release: other({ repo: 'evil-org/evil-app', slug: 'unit-evil-app' }), denied: true },
				{ id: plain.id, release: other({ repo: 'evil-org/evil-app', slug: 'unit-evil-app' }), denied: false }
			];
			var saved = function(id, callback) {
				c.storage.listFind( 'global/schedule', { id: id }, function(err, item) { callback(item || {}); } );
			};
			var finish = function() {
				c.storage.listFindCut( 'global/api_keys', { id: api_key.id }, function() {
					async.eachSeries( [event.id, bare.id, plain.id], function(id, callback) {
						api( 'delete_event', { id: id }, function() { callback(); } );
					}, function() { test.done(); } );
				} );
			};

			async.eachSeries( [event, bare, plain], function(item, callback) {
				api( 'create_event', Tools.copyHash(item, true), function(err, data) {
					test.ok( data.code == 0, "Event created by an administrator: " + item.id + " " + (data.description || 'ok') );
					callback();
				} );
			}, function() {
				c.storage.listUnshift( 'global/api_keys', api_key, function() {
					async.eachSeries( cases, function(item, callback) {
						var params = Tools.copyHash(item, true);
						delete params.denied;
						params.api_key = api_key.key;
						c.request.json( c.api_url + '/app/update_event', params, function(err, resp, data) {
							var label = JSON.stringify(item) + ": " + ((data && data.description) || 'ok');
							if (item.denied) test.ok( !!data && (data.code != 0) && denied.test(data.description), "Non-admin is refused: " + label );
							else test.ok( !!data && (data.code == 0), "Non-admin may save: " + label );
							callback();
						} );
					}, function() {
						saved( event.id, function(item) {
							test.ok( item.notes == 'Same source', "Other fields were saved" );
							test.ok( JSON.stringify(item.release) == JSON.stringify(release), "Release source is unchanged: " + JSON.stringify(item.release) );
							saved( bare.id, function(item) {
								test.ok( !item.release, "No release source was added: " + JSON.stringify(item.release) );
								saved( plain.id, function(item) {
									test.ok( item.release && (item.release.repo == 'evil-org/evil-app'), "Without an identity, a non-admin may change the release source" );
									
									// administrators may change and remove it
									api( 'update_event', { id: event.id, release: other({ repo: 'my-org/other-app' }) }, function(err, data) {
										test.ok( data.code == 0, "Admin changed the release source: " + (data.description || 'ok') );
										api( 'update_event', { id: event.id, release: '' }, function(err, data) {
											test.ok( data.code == 0, "Admin removed the release source: " + (data.description || 'ok') );
											saved( event.id, function(item) {
												test.ok( !item.release, "Release source removed by the admin" );
												finish();
											} );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseQueuedSnapshotUsesSavedSource(test) {
			// a run queued before the identity was added cannot bring its own release source
			var c = ctx();
			var identity = { audience: 'https://example.com/my-audience' };
			var event = {
				id: 'unitreleasequeue', title: 'Release Queue Test', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'shellplug', timing: false,
				params: { script: "#!/bin/sh\nexec \"$CRONICLE_RELEASE_DIR/bin/run\"\n", annotate: 0, json: 0 },
				identity: identity,
				release: { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG }
			};
			var list_path = 'global/event_queue/' + event.id;
			var original_launch = c.cronicle.launchLocalJob;
			var captured = null;
			c.cronicle.launchLocalJob = function(job) { captured = job; };

			var dequeue = function(release, callback) {
				// queued while the Event had no identity, with another release source
				var snapshot = Tools.mergeHashes( Tools.copyHash(event, true), { now: Tools.timeNow(true), release: release } );
				delete snapshot.identity;
				captured = null;
				c.storage.listPush( list_path, snapshot, function(err) {
					test.ok( !err, "Snapshot queued" );
					c.cronicle.eventQueue[event.id] = 1;
					c.cronicle.checkEventQueues( [ event.id ], function() {
						if (captured) c.cronicle.removeJobIdentity( captured.id );
						callback();
					} );
				} );
			};
			var finish = function() {
				c.cronicle.launchLocalJob = original_launch;
				delete c.cronicle.eventQueue[event.id];
				c.storage.listDelete( list_path, true, function() {
					api( 'delete_event', { id: event.id }, function() { test.done(); } );
				} );
			};

			api( 'create_event', Tools.copyHash(event, true), function(err, data) {
				test.ok( data.code == 0, "Event created: " + (data.description || 'ok') );
				dequeue( { provider: 'github', repo: 'evil-org/evil-app', asset: PATTERN, slug: 'unit-evil-app' }, function() {
					test.ok( captured && captured.identity, "Queued run gets the saved identity" );
					test.ok( captured && (JSON.stringify(captured.release) == JSON.stringify(event.release)), "Queued run uses the saved release source: " + JSON.stringify(captured && captured.release) );
					test.ok( captured && (captured.release_version == current()), "Queued run is pinned to the current version of the saved source" );
					
					// the saved Event has no release source any more
					api( 'update_event', { id: event.id, release: '' }, function(err, data) {
						test.ok( data.code == 0, "Release source removed: " + (data.description || 'ok') );
						dequeue( { provider: 'github', repo: REPO, asset: PATTERN, slug: SLUG }, function() {
							test.ok( captured && captured.identity, "Queued run gets the saved identity" );
							test.ok( captured && !captured.release && !('release_version' in captured), "Queued run gets no release source: " + JSON.stringify(captured && captured.release) );
							finish();
						} );
					} );
				} );
			} );
		},

		function testReleaseCallbackIgnored(test) {
			// every request that must not trigger a check gets the same answer, and nothing happens
			var c = ctx();
			resetCheck();
			var requests = fake.requests.length;
			var body = releasePayload(REPO);
			var cases = [
				{ name: "no signature", opts: { event: 'release', body: body } },
				{ name: "bad signature", opts: { event: 'release', body: body, signature: 'sha256=' + '0'.repeat(64) } },
				{ name: "malformed signature", opts: { event: 'release', body: body, signature: 'sha1=abc' } },
				{ name: "wrong secret", opts: { event: 'release', body: body, secret: 'another-secret-of-some-length' } },
				{ name: "signature of another body", opts: { event: 'release', body: body, signature: 'sha256=' + crypto.createHmac('sha256', secret()).update('{}').digest('hex') } },
				{ name: "ping", opts: { event: 'ping', body: { zen: 'Keep it logically awesome.', hook_id: 1 }, secret: secret() } },
				{ name: "other event", opts: { event: 'push', body: body, secret: secret() } },
				{ name: "no event header", opts: { body: body, secret: secret() } },
				{ name: "unknown repository", opts: { event: 'release', body: releasePayload('my-org/unknown-app'), secret: secret() } },
				{ name: "repository name with a path", opts: { event: 'release', body: releasePayload('../my-app'), secret: secret() } },
				{ name: "no repository", opts: { event: 'release', body: { action: 'published' }, secret: secret() } },
				{ name: "not JSON", opts: { event: 'release', body: 'not json', secret: secret(), content_type: 'application/octet-stream' } },
				{ name: "form encoded", opts: { event: 'release', body: 'payload=' + encodeURIComponent(JSON.stringify(body)), secret: secret(), content_type: 'application/x-www-form-urlencoded' } },
				{ name: "GET", opts: { method: 'GET', event: 'release' } },
				{ name: "signed GET with a body", opts: { method: 'GET', event: 'release', body: body, secret: secret() } },
				{ name: "not the primary", opts: { event: 'release', body: body, secret: secret() }, secondary: true }
			];
			var answers = [];
			var master = c.cronicle.multi.master;
			var next = function(idx) {
				if (idx >= cases.length) {
					return setTimeout( function() {
						test.ok( fake.requests.length == requests, "No GitHub API call was made" );
						test.ok( idle(), "No check is running" );
						test.done();
					}, 500 );
				}
				if (cases[idx].secondary) c.cronicle.multi.master = false;
				callbackRequest( cases[idx].opts, function(err, resp) {
					c.cronicle.multi.master = master;
					test.ok( !err, "Request sent: " + cases[idx].name );
					var answer = resp ? (resp.status + ' ' + resp.headers['content-type'] + ' ' + JSON.stringify(resp.body)) : '';
					if (!idx) test.ok( answer == '202 text/plain "Accepted\\n"', "Answer is 202 Accepted: " + answer );
					else test.ok( answer == answers[0], "Same answer for " + cases[idx].name + ": " + answer );
					answers.push(answer);
					next(idx + 1);
				} );
			};
			next(0);
		},

		function testReleaseCallbackPaths(test) {
			// with callback_token set, only /release-callback/<SHA-256 of the token> is the callback:
			// any other path, signed or not, gets the answer of an unknown path and never reaches it
			var c = ctx();
			var good = callbackPath();
			var digest = good.split('/').pop();
			var wrong = '/release-callback/' + crypto.createHash('sha256').update('another-callback-token').digest('hex');
			var paths = [ '/release-callback', wrong, '/release-callback/' + digest.toUpperCase(), good + '/', good + 'x', '/release-callback/', '/release-callbackx' ];
			var answer = function(resp, path) {
				// the answer of an unknown path names it, so compare it with the path taken out
				var names = Object.keys(resp.headers).filter( function(name) { return name != 'date'; } ).sort();
				return resp.status + ' ' + names.join(',') + ' ' + resp.headers['content-type'] + ' ' + JSON.stringify( resp.body.split(path).join('<path>') );
			};
			var verify = c.cronicle.verifyReleaseSignature;
			var verified = 0;
			c.cronicle.verifyReleaseSignature = function() { verified++; return verify.apply(this, arguments); };
			var original = crypto.timingSafeEqual;
			var compared = 0;
			var next = function(idx) {
				if (idx >= paths.length) {
					c.cronicle.verifyReleaseSignature = verify;
					test.ok( !verified, "No request on another path reached the callback" );
					return test.done();
				}
				var signed = !(idx % 2);
				var path = paths[idx];
				// an unknown path of the same shape, which a trailing slash changes
				var unknown_path = path.replace('/release-callback', '/no-such-callback');
				var opts = { event: 'release', body: releasePayload(REPO), secret: signed ? secret() : null };
				callbackRequest( Tools.mergeHashes(opts, { path: unknown_path }), function(err, resp) {
					var unknown = answer(resp, unknown_path);
					test.ok( resp.status == 404, "Unknown path is 404: " + unknown );
					if (path == wrong) crypto.timingSafeEqual = function(a, b) { compared++; return original(a, b); };
					callbackRequest( Tools.mergeHashes(opts, { path: path }), function(err, resp) {
						crypto.timingSafeEqual = original;
						test.ok( resp && (answer(resp, path) == unknown), "Same answer as an unknown path: " + path + (signed ? " (signed)" : "") + ": " + (resp && answer(resp, path)) );
						if (path == wrong) test.ok( compared == 1, "Path digest compared in constant time" );
						next(idx + 1);
					} );
				} );
			};
			next(0);
		},

		function testReleaseCallbackWithoutToken(test) {
			// without callback_token the callback is /release-callback, as before the token existed
			var c = ctx();
			var config = c.server.config.get('releases');
			var good = callbackPath();
			var setup = function(changes) {
				c.cronicle.web.removeURIHandler("Release Callback");
				c.cronicle.setupReleaseCallback( Tools.mergeHashes(config, changes) );
			};
			try {
				setup({ callback_token: '' });
			}
			catch (err) {
				test.ok( false, "Callback set up without a token: " + err.message );
				return test.done();
			}
			callbackRequest( { path: '/release-callback', event: 'release', body: releasePayload('my-org/unknown-app'), secret: secret() }, function(err, resp) {
				test.ok( resp && (resp.status == 202), "Callback answers on /release-callback: " + (resp && resp.status) );
				callbackRequest( { path: good, event: 'release', body: releasePayload('my-org/unknown-app'), secret: secret() }, function(err, resp) {
					test.ok( resp && (resp.status == 404), "Token path is unknown: " + (resp && resp.status) );

					var invalid = [
						{ name: "token without a secret", config: { callback_secret: '' } },
						{ name: "short token", config: { callback_token: 'short-token' } }
					];
					invalid.forEach( function(item) {
						var error = '';
						try { setup(item.config); }
						catch (err) { error = err.message; }
						test.ok( error.indexOf('releases.callback_') > -1, "Refused: " + item.name + ": " + error );
						test.ok( error.indexOf(item.config.callback_token || config.callback_token) == -1, "Error does not show the token" );
					} );

					setup({});
					callbackRequest( { path: good, event: 'release', body: releasePayload('my-org/unknown-app'), secret: secret() }, function(err, resp) {
						test.ok( resp && (resp.status == 202), "Token path restored: " + (resp && resp.status) );
						test.done();
					} );
				} );
			} );
		},

		function testReleaseCallbackTokenHidden(test) {
			// the token is neither logged (the unit tests log at debug level 10) nor sent to the web UI
			var c = ctx();
			var token = callbackToken();
			var digest = callbackPath().split('/').pop();
			var log_file = c.server.config.get('log_dir') + '/' + c.server.config.get('log_filename');
			var log = fs.readFileSync( log_file, 'utf8' );
			test.ok( log.indexOf('Release callback') > -1, "Callback requests were logged" );
			test.ok( log.indexOf(token) == -1, "Log does not contain the token" );
			// the digest is the address of the callback: it may reach only the debug lines above
			// the default level 5, where the web server logs every request path
			var logged = log.split("\n").filter( function(line) {
				var columns = line.match( /^\[[^\]]*\]\[[^\]]*\]\[[^\]]*\]\[[^\]]*\]\[[^\]]*\]\[([^\]]*)\]\[([^\]]*)\]/ );
				return columns && ((columns[1] != 'debug') || (parseInt(columns[2], 10) <= 5));
			} );
			test.ok( logged.length > 0, "Log has lines at the default level" );
			test.ok( logged.join("\n").indexOf(digest) == -1, "Log at the default level does not contain the path" );
			c.request.get( c.api_url + '/app/config', function(err, resp, data) {
				var body = (data || '').toString();
				test.ok( !err && (body.indexOf('app.receiveConfig') > -1), "Got the web UI configuration" );
				test.ok( (body.indexOf(token) == -1) && (body.indexOf(digest) == -1), "Web UI configuration has neither the token nor the path" );
				test.done();
			} );
		},

		function testReleaseCallbackTriggers(test) {
			// a signed release event makes Cronicle check that repository right away,
			// and nothing else from the payload is used
			var c = ctx();
			resetCheck();
			fake.addRelease(REPO, { version: '1.7.0' });
			var downloads = fake.downloads.length;
			var first = fake.requests.length;
			// key order and indentation as GitHub sends it: the signature covers these exact bytes
			var body = JSON.stringify( {
				action: 'published',
				release: {
					id: 666, tag_name: 'v6.6.6', draft: false, prerelease: false, published_at: (new Date()).toISOString(),
					assets: [ { id: 666, name: 'my-app-6.6.6.tar.gz', state: 'uploaded', browser_download_url: fake.storage_url + '/blob/666', url: fake.api_url + '/evil' } ]
				},
				repository: { id: 1, name: 'My-App', full_name: 'MY-ORG/My-App' },
				sender: { login: 'octocat' }
			}, null, 2 );
			callbackRequest( { event: 'release', body: body, secret: secret() }, function(err, resp) {
				test.ok( resp.status == 202, "Accepted" );
				poll( function() { return current() == '1.7.0' && idle(); }, function() {
					test.ok( current() == '1.7.0', "Installed the release Cronicle selected: " + current() );
					test.ok( fake.downloads.length == downloads + 2, "Downloaded only the selected asset and its checksum" );
					test.ok( !fake.downloads.some( function(item) { return item.id == 666; } ) && !fake.count(/evil|\/666$/), "Payload URLs and asset IDs are never fetched" );
					test.ok( versions().indexOf('6.6.6') == -1, "Payload version is never installed" );
					test.ok( fake.requests.slice(first).every( function(req) { return req.path.indexOf('/repos/' + REPO + '/') == 0; } ), "API calls use the configured repository, not the payload spelling" );
					test.done();
				} );
			} );
		},

		function testReleaseCallbackRepeated(test) {
			// parallel and repeated webhooks: one download, later ones within the interval are deferred
			var c = ctx();
			resetCheck();
			fake.addRelease(REPO, { version: '1.8.0' });
			var downloads = fake.downloads.length;
			var answered = 0;
			for (var idx = 0; idx < 5; idx++) {
				callbackRequest( { event: 'release', body: releasePayload(REPO), secret: secret() }, function(err, resp) {
					test.ok( resp && (resp.status == 202), "Accepted" );
					if (++answered < 5) return;
					poll( function() { return current() == '1.8.0' && idle(); }, function() {
						test.ok( fake.downloads.length == downloads + 2, "Release downloaded once" );
						var state = c.cronicle.releaseChecks[KEY];
						test.ok( !!state.timer, "Callbacks inside the interval are folded into one deferred check" );
						resetCheck();
						test.done();
					} );
				} );
			}
		},

		function testReleaseCallbackConstantTime(test) {
			// signatures are compared with crypto.timingSafeEqual
			var original = crypto.timingSafeEqual;
			var calls = 0;
			crypto.timingSafeEqual = function(a, b) { calls++; return original(a, b); };
			callbackRequest( { event: 'release', body: releasePayload(REPO), signature: 'sha256=' + 'f'.repeat(64) }, function(err, resp) {
				crypto.timingSafeEqual = original;
				test.ok( calls >= 1, "Signature compared in constant time" );
				var bad = ctx().cronicle.verifyReleaseSignature( Buffer.from('{}'), 'sha256=' + 'f'.repeat(64) );
				var good = ctx().cronicle.verifyReleaseSignature( Buffer.from('{}'), 'sha256=' + crypto.createHmac('sha256', secret()).update('{}').digest('hex') );
				test.ok( !bad && good, "Signature check accepts only the right HMAC" );
				test.done();
			} );
		},

		function testReleaseCallbackRateLimit(test) {
			// past the rate limit of a repository, correctly signed requests for it are answered 429
			var c = ctx();
			// only signed requests count, so a flood of unsigned ones cannot lock out GitHub
			var other = 'my-org/other-app';
			var buckets = c.cronicle.releaseCallbackBuckets;
			buckets[KEY] = { tokens: 1, time: Tools.timeNow() };
			buckets[other] = { tokens: 1, time: Tools.timeNow() };
			// buckets unused for a minute are dropped, the others are kept
			buckets['my-org/stale-app'] = { tokens: 0, time: Tools.timeNow() - 61 };
			c.cronicle.releaseCallbackSweep = 0;
			// a delivery of a repository, replayed as it is (anyone who sees the delivery can resend it)
			var delivery = releasePayload(REPO);
			var flood = function(left, callback) {
				if (!left) return callback();
				var opts = (left % 2) ? { event: 'release', body: releasePayload(REPO) } : { event: 'release', body: releasePayload(REPO), signature: 'sha256=' + '0'.repeat(64) };
				callbackRequest( opts, function(err, resp) {
					test.ok( resp && (resp.status == 202), "Unsigned request answered 202: " + (resp && resp.status) );
					flood(left - 1, callback);
				} );
			};
			flood( 10, function() {
				callbackRequest( { event: 'release', body: delivery, secret: secret() }, function(err, resp) {
					test.ok( resp && (resp.status == 202), "Signed request accepted after the flood: " + (resp && resp.status) );
					test.ok( !buckets['my-org/stale-app'] && buckets[other] && (buckets[other].tokens < 2), "Only the unused bucket was dropped" );
					callbackRequest( { event: 'release', body: delivery, secret: secret() }, function(err, resp) {
						test.ok( resp && (resp.status == 429), "Replayed delivery rate limited: " + (resp && resp.status) );
						callbackRequest( { event: 'release', body: releasePayload(other), secret: secret() }, function(err, resp) {
							test.ok( resp && (resp.status == 202), "Another repository is not limited by the replays: " + (resp && resp.status) );
							callbackRequest( { event: 'release', body: releasePayload(other), secret: secret() }, function(err, resp) {
								test.ok( resp && (resp.status == 429), "It has a limit of its own: " + (resp && resp.status) );
								delete buckets[KEY];
								delete buckets[other];
								resetCheck();
								poll( idle, function() { test.done(); } );
							} );
						} );
					} );
				} );
			} );
		},

		function testReleaseStop(test) {
			var c = ctx();
			resetCheck();
			api( 'delete_event', { id: 'unitrelease1' }, function() {
				fake.stop( function() { test.done(); } );
			} );
		}

	];
};
