// Cronicle GitHub Client
// The few GitHub REST API calls that release sources need, on built-in Node
// modules only: global fetch for HTTP and crypto for GitHub App JWTs.

var crypto = require('crypto');
var fs = require('fs');
var stream = require('stream');

var API_VERSION = '2022-11-28';
var REQUEST_TIMEOUT = 60 * 1000;
var DOWNLOAD_TIMEOUT = 30 * 60 * 1000;
var MAX_REDIRECTS = 5;

function base64url(value) {
	return Buffer.from(value).toString('base64url');
}

function createAppJWT(app_id, private_key, now) {
	// GitHub App JWT: RS256, issued 60s in the past for clock drift, valid for 9 minutes
	var header = base64url( JSON.stringify({ alg: 'RS256', typ: 'JWT' }) );
	var payload = base64url( JSON.stringify({ iat: now - 60, exp: now + 540, iss: '' + app_id }) );
	var signature = crypto.sign( 'sha256', Buffer.from(header + '.' + payload), private_key );
	return header + '.' + payload + '.' + base64url(signature);
}

function GitHub(opts) {
	// opts: api_url, token, app_id, private_key (KeyObject), user_agent
	this.api_url = (opts.api_url || 'https://api.github.com').replace(/\/+$/, '');
	this.api_origin = new URL(this.api_url).origin;
	this.api_protocol = new URL(this.api_url).protocol;
	this.token = opts.token || '';
	this.app_id = opts.app_id || '';
	this.private_key = opts.private_key || null;
	this.user_agent = opts.user_agent || 'Cronicle';
	this.installations = {}; // repo -> installation id
}

GitHub.prototype.request = async function(method, uri, auth, opts) {
	// JSON API call, returns { status, headers, body }
	opts = opts || {};
	var headers = {
		'Accept': 'application/vnd.github+json',
		'User-Agent': this.user_agent,
		'X-GitHub-Api-Version': API_VERSION
	};
	if (auth) headers['Authorization'] = 'Bearer ' + auth;
	if (opts.etag) headers['If-None-Match'] = opts.etag;
	if (opts.body) headers['Content-Type'] = 'application/json';

	var resp = await fetch( this.api_url + uri, {
		method: method,
		headers: headers,
		body: opts.body ? JSON.stringify(opts.body) : undefined,
		redirect: 'error',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT)
	} );
	var text = await resp.text();
	var body = null;
	if (text) {
		try { body = JSON.parse(text); }
		catch (err) { body = null; }
	}
	if (!resp.ok && (resp.status != 304) && !opts.allow_error) {
		throw new Error( this.describeError(method, uri, resp, body) );
	}
	return { status: resp.status, headers: resp.headers, body: body };
};

GitHub.prototype.describeError = function(method, uri, resp, body) {
	var msg = "GitHub API " + method + " " + uri + " failed: HTTP " + resp.status;
	if (body && (typeof(body.message) == 'string')) msg += ": " + body.message.substring(0, 200);
	if (resp.headers.get('x-ratelimit-remaining') === '0') {
		var reset = parseInt( resp.headers.get('x-ratelimit-reset'), 10 );
		if (reset) msg += " (rate limit resets at " + (new Date(reset * 1000)).toISOString() + ")";
	}
	return msg;
};

GitHub.prototype.getAccess = async function(repo) {
	// Returns { token, revoke }.  With a GitHub App, the installation token is
	// limited to this one repository with read access to its contents, and
	// revoke() invalidates it, so it never outlives the check that needed it.
	var self = this;
	if (!this.app_id) return { token: this.token, revoke: async function() {} };

	var jwt = createAppJWT( this.app_id, this.private_key, Math.floor(Date.now() / 1000) );
	var installation = this.installations[repo];
	if (!installation) {
		var resp = await this.request( 'GET', '/repos/' + repo + '/installation', jwt );
		installation = this.installations[repo] = resp.body.id;
	}

	var resp = await this.request( 'POST', '/app/installations/' + installation + '/access_tokens', jwt, {
		allow_error: true,
		body: { repositories: [ repo.split('/')[1] ], permissions: { contents: 'read' } }
	} );
	if (resp.status != 201) {
		// the app may have been reinstalled under a new installation ID
		delete this.installations[repo];
		throw new Error( this.describeError('POST', '/app/installations/' + installation + '/access_tokens', { status: resp.status, headers: resp.headers }, resp.body) );
	}

	var token = resp.body.token;
	return {
		token: token,
		revoke: async function() {
			var resp = await self.request( 'DELETE', '/installation/token', token, { allow_error: true } );
			if (resp.status != 204) throw new Error( self.describeError('DELETE', '/installation/token', { status: resp.status, headers: resp.headers }, resp.body) );
		}
	};
};

GitHub.prototype.listReleases = async function(repo, token, etag, count) {
	// Newest releases first.  Returns null when nothing changed since etag.
	var resp = await this.request( 'GET', '/repos/' + repo + '/releases?per_page=' + count, token, { etag: etag } );
	if (resp.status == 304) return null;
	if (!Array.isArray(resp.body)) throw new Error("GitHub API returned an unexpected release list for " + repo);
	return { etag: resp.headers.get('etag') || '', releases: resp.body };
};

GitHub.prototype.getDownloadHeaders = function(url, token) {
	// the token goes to the API origin only, and other hosts may not downgrade to HTTP
	var target = new URL(url);
	var headers = { 'Accept': 'application/octet-stream', 'User-Agent': this.user_agent };
	if (target.origin == this.api_origin) {
		headers['X-GitHub-Api-Version'] = API_VERSION;
		if (token) headers['Authorization'] = 'Bearer ' + token;
	}
	else if ((target.protocol != 'https:') && (target.protocol != this.api_protocol)) {
		throw new Error("Refusing to download a release asset over " + target.protocol + " from " + target.origin);
	}
	return headers;
};

GitHub.prototype.downloadAsset = async function(repo, asset_id, token, file, max_bytes) {
	// Stream a release asset into file and return { sha256, size }.  The API
	// answers with a redirect to a storage host: the token is only ever sent
	// to the API origin, and redirects may not downgrade to plain HTTP.
	var url = this.api_url + '/repos/' + repo + '/releases/assets/' + asset_id;
	var signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT);
	var resp = null;

	for (var hops = 0; ; hops++) {
		resp = await fetch( url, { headers: this.getDownloadHeaders(url, token), redirect: 'manual', signal: signal } );
		if ((resp.status < 300) || (resp.status > 399)) break;

		await resp.body?.cancel();
		if (hops >= MAX_REDIRECTS) throw new Error("Too many redirects downloading release asset " + asset_id);
		var location = resp.headers.get('location');
		if (!location) throw new Error("Redirect without a location downloading release asset " + asset_id);
		url = new URL(location, url).toString();
	}

	if (!resp.ok) {
		await resp.body?.cancel();
		throw new Error("Download of release asset " + asset_id + " from " + repo + " failed: HTTP " + resp.status);
	}
	var length = parseInt( resp.headers.get('content-length'), 10 );
	if (length > max_bytes) {
		await resp.body.cancel();
		throw new Error("Release asset " + asset_id + " is larger than " + max_bytes + " bytes");
	}

	var hash = crypto.createHash('sha256');
	var size = 0;
	await stream.promises.pipeline(
		stream.Readable.fromWeb(resp.body),
		new stream.Transform({
			transform: function(chunk, encoding, callback) {
				size += chunk.length;
				if (size > max_bytes) return callback( new Error("Release asset " + asset_id + " is larger than " + max_bytes + " bytes") );
				hash.update(chunk);
				callback(null, chunk);
			}
		}),
		fs.createWriteStream(file, { flags: 'wx', mode: 0o600 })
	);
	return { sha256: hash.digest('hex'), size: size };
};

module.exports = {
	GitHub: GitHub,
	createAppJWT: createAppJWT
};
