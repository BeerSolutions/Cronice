// Mutual authentication of cluster servers: the socket handshake on both sides and Add Server, and
// messages from hosts that may not hold the key (Add Server answers, failover pings, UDP heartbeats).
// Exported as a factory, because these tests need the running unit test server, which is the
// primary server of its own cluster.

var async = require('async');
var crypto = require('crypto');
var fs = require('fs');
var Tools = require('pixl-tools');
var ClusterAuth = require('./cluster-auth.js');

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

	var secret = function() { return ctx().server.config.get('secret_key'); };

	var countTimingSafeEqual = function(fn) {
		// run fn and count the comparisons it makes with crypto.timingSafeEqual
		var original = crypto.timingSafeEqual;
		var calls = 0;
		crypto.timingSafeEqual = function(a, b) { calls++; return original(a, b); };
		try { fn(); }
		finally { crypto.timingSafeEqual = original; }
		return calls;
	};

	var loadComm = function(MockSocket, timers) {
		// The real communication layer of a primary server, with a Socket.IO client stub and fake
		// timers, so the handshake runs without network sockets or waiting.
		var comm_module = { exports: {} };
		require('vm').runInNewContext( fs.readFileSync(require.resolve('./comm.js'), 'utf8'), {
			module: comm_module,
			setTimeout: function(fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; },
			clearTimeout: function(id) { if (id) timers[id - 1].cleared = true; },
			require: function(name) {
				return (name == 'socket.io-client') ? MockSocket : require(name);
			}
		}, { filename: require.resolve('./comm.js') } );
		return new comm_module.exports();
	};

	return [

		function testClusterAuthSignatures(test) {
			// Each signature names its purpose and its fields, and is compared in constant time
			var key = 'unit-cluster-key';
			var a = ClusterAuth.createChallenge();
			var b = ClusterAuth.createChallenge();
			var proof = ClusterAuth.sign( key, 'slave_connection', [ 'primary', 'worker', a, b ] );

			test.ok( ClusterAuth.isChallenge(a) && (a != b), "Challenges are random 256-bit hex strings" );
			test.ok( !ClusterAuth.isChallenge(a.toUpperCase()) && !ClusterAuth.isChallenge(a.substring(1)) && !ClusterAuth.isChallenge({ length: 64 }), "Only such strings are challenges" );
			test.ok( ClusterAuth.verify( key, proof, 'slave_connection', [ 'primary', 'worker', a, b ] ), "Signature verified" );
			test.ok( !ClusterAuth.verify( 'other-key', proof, 'slave_connection', [ 'primary', 'worker', a, b ] ), "Signature of another key rejected" );
			test.ok( !ClusterAuth.verify( key, proof, 'primary_connection', [ 'primary', 'worker', a, b ] ), "Signature for another purpose rejected" );
			test.ok( !ClusterAuth.verify( key, proof, 'slave_connection', [ 'primary', 'other-worker', a, b ] ), "Signature for another server rejected" );
			test.ok( !ClusterAuth.verify( key, proof, 'slave_connection', [ 'primary', 'worker', b, a ] ), "Signature of other challenges rejected" );
			test.ok( ClusterAuth.sign( key, 'x', [ 'a\nb', 'c' ] ) != ClusterAuth.sign( key, 'x', [ 'a', 'b\nc' ] ), "A hostname cannot shift its text into another field" );
			test.ok( !ClusterAuth.verify( key, proof.toUpperCase(), 'slave_connection', [ 'primary', 'worker', a, b ] ), "Signature that is not lower case hex rejected" );
			test.ok( !ClusterAuth.verify( key, proof.substring(2), 'slave_connection', [ 'primary', 'worker', a, b ] ), "Shorter signature rejected" );
			test.ok( !ClusterAuth.verify( key, { toString: 1 }, 'slave_connection', [ 'primary', 'worker', a, b ] ), "Signature that is not a string rejected" );
			test.ok( !ClusterAuth.verify( key, proof, 'slave_connection', [ { toString: 1 }, 'worker', a, b ] ), "Field that is not a string or number rejected" );

			var forged = proof.replace( /^./, (proof.charAt(0) == '0') ? '1' : '0' );
			test.ok( countTimingSafeEqual( function() {
				test.ok( !ClusterAuth.verify( key, forged, 'slave_connection', [ 'primary', 'worker', a, b ] ), "Forged signature rejected" );
			} ) == 1, "Signatures compared with crypto.timingSafeEqual" );
			test.done();
		},

		function testClusterSlaveHandshake(test) {
			// The slave side of a cluster connection: it proves that it holds the key before the
			// primary server signs anything, and accepts the primary only with a signature of its
			// own, single-use challenge, for this server.  Cronicle v1 primary servers are refused.
			var c = ctx();
			var cronicle = c.cronicle;
			var server = c.server;
			var old_multi = cronicle.multi;
			var old_sockets = cronicle.sockets;
			var old_socket_count = cronicle.numSocketClients;
			var old_check_master_eligibility = cronicle.checkMasterEligibility;
			var old_auth_window = server.config.get('remote_server_auth_window');
			var old_time_now = Tools.timeNow;
			var old_launch_local_job = cronicle.launchLocalJob;
			var old_log_error = cronicle.logError;
			var clock = Tools.timeNow(true);
			var launched = 0;
			var eligibility_checks = 0;
			var errors = [];
			var socket_counter = 0;

			var connect = function() {
				var handlers = {};
				var emitted = {};
				var socket = {
					id: 'unit-cluster-handshake-' + (++socket_counter),
					request: { connection: { remoteAddress: '127.0.0.1' } },
					client: { conn: { remoteAddress: '127.0.0.1' } },
					on: function(name, handler) { handlers[name] = handler; },
					emit: function(name, data) { emitted[name] = data; }
				};
				cronicle.handleNewSocket(socket);
				return { socket: socket, emitted: emitted, handlers: handlers };
			};
			var hello = function(conn, master_hostname) {
				// the handshake of a primary server, which returns the slave's answer
				conn.challenge = ClusterAuth.createChallenge();
				conn.master_hostname = master_hostname || 'unit-primary';
				conn.handlers.cluster_hello({ master_hostname: conn.master_hostname, challenge: conn.challenge });
				return conn.emitted.cluster_challenge;
			};
			var token = function(conn, answer, now, overrides) {
				// what a primary server signs once the slave has proved that it holds the key
				var o = overrides || {};
				return ClusterAuth.sign( o.key || secret(), o.purpose || 'primary_connection', [
					conn.master_hostname, ('hostname' in o) ? o.hostname : server.hostname, answer.challenge, conn.challenge, now
				] );
			};
			var authenticate = function(conn, params) {
				delete conn.emitted.auth_failure;
				conn.handlers.authenticate(params);
				return conn.emitted.auth_failure;
			};

			try {
				// Isolate the socket handler's cluster state changes from the rest of the suite.
				// Pretending to already be a slave avoids the full goSlave transition.
				cronicle.multi = Tools.copyHash(old_multi, true);
				cronicle.multi.slave = true;
				cronicle.sockets = {};
				cronicle.numSocketClients = 0;
				cronicle.checkMasterEligibility = function() { eligibility_checks++; };
				cronicle.launchLocalJob = function() { launched++; };
				cronicle.logError = function(code, msg) { errors.push(msg); };
				Tools.timeNow = function(floor) { return floor ? Math.floor(clock) : clock; };
				server.config.delete('remote_server_auth_window');
				var now = Tools.timeNow(true);

				// the slave proves that it holds the key first, for this primary and this server
				var conn = connect();
				var answer = hello(conn);
				test.ok( !!answer && (answer.hostname == server.hostname) && ClusterAuth.isChallenge(answer.challenge), "Slave answers the handshake with its hostname and a challenge" );
				test.ok( ClusterAuth.verify( secret(), answer.proof, 'slave_connection', [ 'unit-primary', server.hostname, conn.challenge, answer.challenge ] ), "Slave signs the primary's challenge, both hostnames and its own challenge" );
				test.ok( !conn.socket._pixl_auth, "The handshake alone does not authenticate" );
				conn.handlers.launch_job({});
				test.ok( launched == 0, "No job before authentication" );

				// pings keep a backup server from taking over, so only the primary server may send them
				var plain = connect();
				cronicle.multi.lastPingReceived = 0;
				[ plain, conn ].forEach( function(client) {
					client.handlers.master_ping({});
					client.handlers.groups_changed({});
				} );
				test.ok( cronicle.multi.lastPingReceived === 0, "Ping of a client without the key ignored, so it cannot delay a failover" );
				test.ok( eligibility_checks == 0, "Server group change of a client without the key ignored" );

				// nor may a signed-in user, whose socket is authenticated with a session
				var user = connect();
				user.socket._pixl_auth = true;
				user.handlers.master_ping({});
				user.handlers.groups_changed({});
				test.ok( cronicle.multi.lastPingReceived === 0, "Ping of a signed-in user ignored" );
				test.ok( eligibility_checks == 0, "Server group change of a signed-in user ignored" );

				// the primary signs the slave's challenge
				var params = { master_hostname: 'unit-primary', now: now, token: token(conn, answer, now) };
				test.ok( !authenticate(conn, params) && !!conn.socket._pixl_master, "Primary server authenticated with a signature of the slave's challenge" );
				conn.handlers.launch_job({});
				test.ok( launched == 1, "Authenticated primary server can launch a job" );
				clock += 30;
				var checks = eligibility_checks;
				conn.handlers.master_ping({});
				conn.handlers.groups_changed({});
				test.ok( cronicle.multi.lastPingReceived == Tools.timeNow(true), "Ping of the authenticated primary server accepted" );
				test.ok( eligibility_checks == checks + 1, "Server group change of the authenticated primary server accepted" );

				// a signature authenticates once: not again, nor on another connection
				var again = connect();
				test.ok( /mutual cluster authentication/.test( authenticate(again, params).description ) && !again.socket._pixl_master, "Captured authentication replayed without a handshake rejected" );
				hello(again);
				test.ok( /Secret Keys/.test( authenticate(again, params).description ) && !again.socket._pixl_master, "Captured authentication replayed after a new handshake rejected" );
				var reuse = connect();
				var reuse_answer = hello(reuse);
				var reuse_params = { master_hostname: 'unit-primary', now: now, token: 'f'.repeat(64) };
				authenticate(reuse, reuse_params);
				reuse_params.token = token(reuse, reuse_answer, now);
				test.ok( /mutual cluster authentication/.test( authenticate(reuse, reuse_params).description ) && !reuse.socket._pixl_master, "A challenge allows a single attempt" );

				// a signature for another server, for another purpose, of another key or primary
				var cases = [
					{ title: "Signature for another server of the cluster", overrides: { hostname: 'unit-other-server' } },
					{ title: "Signature without the server's hostname", overrides: { hostname: '' } },
					{ title: "Signature for another purpose", overrides: { purpose: 'slave_connection' } },
					{ title: "Signature of another key", overrides: { key: 'unit-other-key' } },
					{ title: "Signature of the time from another message", now: now + 1 }
				];
				cases.forEach( function(item) {
					var conn = connect();
					var answer = hello(conn);
					var failure = authenticate(conn, { master_hostname: 'unit-primary', now: now, token: token(conn, answer, item.now || now, item.overrides) });
					test.ok( failure && /Secret Keys/.test(failure.description) && !conn.socket._pixl_auth, item.title + " rejected" );
				} );

				conn = connect();
				answer = hello(conn, 'unit-primary');
				conn.master_hostname = 'unit-other-primary';
				test.ok( /Secret Keys/.test( authenticate(conn, { master_hostname: 'unit-other-primary', now: now, token: token(conn, answer, now) }).description ) && !conn.socket._pixl_master, "Primary server other than the one in the handshake rejected" );

				// the time of the primary server
				[ now - 120, now + 120 ].forEach( function(time) {
					var conn = connect();
					var answer = hello(conn);
					test.ok( /clocks/.test( authenticate(conn, { master_hostname: 'unit-primary', now: time, token: token(conn, answer, time) }).description ) && !conn.socket._pixl_master, "Signature from " + (time - now) + " s rejected" );
				} );
				server.config.set('remote_server_auth_window', 180);
				conn = connect();
				answer = hello(conn);
				test.ok( !authenticate(conn, { master_hostname: 'unit-primary', now: now - 120, token: token(conn, answer, now - 120) }) && !!conn.socket._pixl_master, "Configured authentication window honored" );
				server.config.set('remote_server_auth_window', old_auth_window);

				// Cronicle v1 authenticates without a handshake, with a digest of the time
				conn = connect();
				errors = [];
				var v1 = { master_hostname: 'unit-primary', now: now, token: Tools.digestHex( 'unit-primary' + now + secret() ) };
				var failure = authenticate(conn, v1);
				test.ok( failure && /mutual cluster authentication.*Cronicle v1.*upgrade all servers/.test(failure.description) && !conn.socket._pixl_master, "Cronicle v1 primary server refused: " + (failure && failure.description) );
				test.ok( errors.some( function(msg) { return /unit-primary without the cluster handshake.*Cronicle v1/.test(msg); } ), "Refusal of a Cronicle v1 primary server logged" );

				// malformed handshakes
				[ null, 'x', [ 'x' ], {}, { master_hostname: 'unit-primary' }, { master_hostname: 'unit-primary', challenge: 'abc' },
					{ master_hostname: { toString: 1 }, challenge: ClusterAuth.createChallenge() }, { master_hostname: '', challenge: ClusterAuth.createChallenge() } ].forEach( function(value) {
					var conn = connect();
					conn.handlers.cluster_hello(value);
					test.ok( !conn.emitted.cluster_challenge && conn.emitted.auth_failure && (conn.emitted.auth_failure.description == "Malformed cluster handshake."), "Malformed handshake refused: " + JSON.stringify(value) );
				} );
			}
			finally {
				// restore all shared server state before the suite continues
				cronicle.checkMasterEligibility = old_check_master_eligibility;
				cronicle.multi = old_multi;
				cronicle.sockets = old_sockets;
				cronicle.numSocketClients = old_socket_count;
				cronicle.launchLocalJob = old_launch_local_job;
				cronicle.logError = old_log_error;
				Tools.timeNow = old_time_now;
				server.config.set('remote_server_auth_window', old_auth_window);
			}
			test.done();
		},

		function testClusterPrimaryHandshake(test) {
			// The primary side of a cluster connection: it sends nothing but its challenge to a server
			// until the server proves that it holds the key, ignores the server's messages until then,
			// and drops a server that does not prove it or does not answer (such as Cronicle v1).
			var sockets = [];
			var timers = [];
			var MockSocket = function(url, options) {
				this.url = url;
				this.handlers = {};
				this.sent = [];
				sockets.push(this);
			};
			MockSocket.prototype.on = function(name, handler) { this.handlers[name] = handler; };
			MockSocket.prototype.emit = function(name, data) { this.sent.push({ name: name, data: data }); return this; };
			MockSocket.prototype.off = function() {};
			MockSocket.prototype.disconnect = function() { this.disconnected = true; };

			var comm = loadComm( MockSocket, timers );
			var settings = { secret_key: secret() };
			var web_settings = { http_port: 3012 };
			var errors = [];
			var activity = [];
			var finished = [];
			var fetched = [];
			var statuses = 0;
			comm.server = { hostname: 'unit-primary', config: { get: function(key) { return settings[key]; } } };
			comm.web = { config: { get: function(key) { return web_settings[key]; } } };
			comm.multi = { master: true };
			comm.slaves = {};
			comm.deadJobs = {};
			comm.logDebug = function() {};
			comm.logError = function(code, msg) { errors.push(msg); };
			comm.logActivity = function(action, data) { activity.push(data && data.description); };
			comm.authSocketEmit = function() {};
			comm.finishJob = function(job) { finished.push(job); };
			comm.fetchStoreJobLog = function(job) { fetched.push(job); };
			comm.checkServerClock = comm.checkServerJobs = function() {};
			comm.reconnectToSlave = function() {};

			var start = function(hostname) {
				// add a slave, connect its socket and launch a job before the handshake completes
				var slave = { hostname: hostname, ip: '192.0.2.10' };
				comm.slaves[hostname] = slave;
				comm.connectToSlave(slave);
				var socket = slave.socket;
				socket.handlers.connect();
				socket.emit( 'launch_job', { id: 'unit-job' } );
				return { slave: slave, socket: socket, hello: socket.sent[0] && socket.sent[0].data };
			};
			var answer = function(conn, overrides) {
				// what the slave answers to the hello
				var o = overrides || {};
				var challenge = ClusterAuth.createChallenge();
				conn.challenge = challenge;
				return {
					hostname: ('hostname' in o) ? o.hostname : conn.slave.hostname,
					challenge: challenge,
					proof: ClusterAuth.sign( o.key || secret(), 'slave_connection', [ 'unit-primary', o.signed_hostname || conn.slave.hostname, conn.hello.challenge, challenge ] )
				};
			};
			var names = function(conn) { return conn.socket.sent.map( function(item) { return item.name; } ).join(','); };

			// a server that proves the key gets the authentication and then what was held back
			var conn = start('unit-worker');
			test.ok( names(conn) == 'cluster_hello', "Only the handshake is sent before the server proves the key" );
			test.ok( conn.hello.master_hostname == 'unit-primary' && ClusterAuth.isChallenge(conn.hello.challenge), "Handshake names the primary server and has a challenge" );
			conn.socket.handlers.status({ uptime: 1 });
			test.ok( !conn.slave.uptime, "Status of the server ignored before it proves the key" );
			conn.socket.handlers.finish_job({ id: 'unit-forged' });
			test.ok( !finished.length, "Finished job of the server ignored before it proves the key" );
			conn.socket.handlers.fetch_job_log({ id: 'unit-forged' });
			test.ok( !fetched.length, "Job log of the server ignored before it proves the key" );
			conn.socket.handlers.cluster_challenge( answer(conn) );
			test.ok( names(conn) == 'cluster_hello,authenticate,launch_job', "Authentication, then the held back job, sent once the server proved the key: " + names(conn) );
			var auth = conn.socket.sent[1].data;
			test.ok( auth.master_hostname == 'unit-primary' && ClusterAuth.verify( secret(), auth.token, 'primary_connection', [ 'unit-primary', 'unit-worker', conn.challenge, conn.hello.challenge, auth.now ] ), "Primary signs the server's challenge, for this server" );
			test.ok( !ClusterAuth.verify( secret(), auth.token, 'primary_connection', [ 'unit-primary', 'unit-other-server', conn.challenge, conn.hello.challenge, auth.now ] ), "That signature is not valid for another server" );
			conn.socket.handlers.status({ uptime: 5 });
			conn.socket.handlers.finish_job({ id: 'unit-job' });
			conn.socket.handlers.fetch_job_log({ id: 'unit-job' });
			test.ok( (conn.slave.uptime == 5) && (finished.length == 1) && (fetched.length == 1), "Messages of the server accepted once it proved the key" );
			conn.socket.emit( 'abort_job', {} );
			test.ok( names(conn) == 'cluster_hello,authenticate,launch_job,abort_job', "Later messages sent right away" );
			conn.socket.handlers.cluster_challenge( answer(conn) );
			test.ok( conn.socket.sent.length == 4, "A second answer to the handshake is ignored" );

			// servers that do not prove the key are dropped, and get nothing
			var cases = [
				{ title: "Server without the key (answers like the attacker in the probe)", answer: { hostname: 'unit-rogue', challenge: ClusterAuth.createChallenge() }, error: /Secret Keys do not match/ },
				{ title: "Server with another key", overrides: { key: 'unit-other-key' }, error: /Secret Keys do not match/ },
				{ title: "Server that answers with another server's proof", overrides: { signed_hostname: 'unit-other-server' }, error: /Secret Keys do not match/ },
				{ title: "Server that answers as another server", overrides: { hostname: 'unit-other-server' }, error: /answered as "unit-other-server"/ },
				{ title: "Malformed answer", answer: { hostname: 'unit-rogue', challenge: 'abc' }, error: /Malformed cluster handshake/ },
				{ title: "Server that does not answer (Cronicle v1)", timeout: true, error: /did not answer the cluster handshake within 10 seconds.*Cronicle v1.*upgrade all servers/ },
				{ title: "Server that refuses the handshake", failure: { description: { toString: 1 } }, error: /Unknown reason/ }
			];
			cases.forEach( function(item) {
				var hostname = 'unit-rogue';
				var conn = start(hostname);
				errors = [];
				activity = [];
				if (item.timeout) {
					var timer = timers[timers.length - 1];
					test.ok( timer.ms == 10000 && !timer.cleared, item.title + ": handshake timer started" );
					timer.fn();
				}
				else if (item.failure) conn.socket.handlers.auth_failure(item.failure);
				else conn.socket.handlers.cluster_challenge( item.answer || answer(conn, item.overrides) );
				test.ok( names(conn) == 'cluster_hello', item.title + ": nothing sent but the handshake: " + names(conn) );
				test.ok( !comm.slaves[hostname] && conn.socket.disconnected, item.title + ": dropped from the cluster" );
				test.ok( errors.some( function(msg) { return item.error.test(msg); } ) && activity.some( function(msg) { return item.error.test(msg); } ), item.title + ": reported in the log and the activity log: " + errors.join(' | ') );
			} );
			test.ok( timers[0].cleared, "Handshake timer cleared once the server answered" );

			// a server removed by hand during the handshake is not reported when the timer runs out
			conn = start('unit-removed');
			errors = [];
			activity = [];
			comm.removeServer( conn.slave );
			timers[timers.length - 1].fn();
			test.ok( !errors.length && !activity.filter(Boolean).length, "No failure reported for a server removed during the handshake: " + errors.join(' | ') );

			// a server that disconnects before it answers and then reconnects is not dropped by the
			// timer of the first connection (fake timers run only if not cleared, as real ones)
			conn = start('unit-reconnect');
			var first_timer = timers[timers.length - 1];
			conn.socket.handlers.disconnect();
			comm.connectToSlave( conn.slave );
			var again = { slave: conn.slave, socket: conn.slave.socket };
			again.socket.handlers.connect();
			again.hello = again.socket.sent[0].data;
			again.socket.handlers.cluster_challenge( answer(again) );
			errors = [];
			if (!first_timer.cleared) first_timer.fn();
			test.ok( first_timer.cleared && (comm.slaves['unit-reconnect'] === conn.slave) && !again.socket.disconnected && !errors.length, "Reconnected server not dropped by the timer of its first connection: " + errors.join(' | ') );
			test.done();
		},

		function testCheckAddServer(test) {
			// The server asked by Add Server signs the primary's challenge in its answer, once the
			// primary server proved the key with a signature of the time and that challenge.
			var c = ctx();
			var cronicle = c.cronicle;
			var server = c.server;
			var now = Tools.timeNow(true);
			var makeParams = function(time, challenge) {
				challenge = challenge || ClusterAuth.createChallenge();
				return { master: 'unit-primary', now: time, challenge: challenge, token: ClusterAuth.sign( secret(), 'add_server_request', [ 'unit-primary', challenge, time ] ) };
			};
			var check = function(params) {
				// the unit test server is a primary itself, so call the API as a server outside a cluster
				var result = null;
				var old_multi = cronicle.multi;
				cronicle.multi = { master: false, masterHostname: '' };
				try { cronicle.api_check_add_server( { params: params }, function(data) { result = data; } ); }
				finally { cronicle.multi = old_multi; }
				return result;
			};

			var params = makeParams(now);
			var data = check(params);
			test.ok( data.code === 0 && data.hostname == server.hostname && typeof(data.ip) == 'string', "Request of the primary server accepted: " + JSON.stringify(data) );
			test.ok( ClusterAuth.verify( secret(), data.proof, 'add_server_answer', [ 'unit-primary', server.hostname, data.ip, params.challenge ] ), "Answer signs the primary's challenge, its hostname and IP address" );
			test.ok( !ClusterAuth.verify( secret(), data.proof, 'add_server_answer', [ 'unit-primary', server.hostname, data.ip, ClusterAuth.createChallenge() ] ), "Answer is not valid for another challenge" );

			var swapped = makeParams(now);
			swapped.challenge = ClusterAuth.createChallenge();
			var forged = makeParams(now);
			forged.token = forged.token.replace( /^./, (forged.token.charAt(0) == '0') ? '1' : '0' );
			var connection = makeParams(now);
			connection.token = ClusterAuth.sign( secret(), 'primary_connection', [ 'unit-primary', connection.challenge, now ] );
			var cases = [
				{ title: "Cronicle v1 request (a digest of the time, no challenge)", params: { master: 'unit-primary', now: now, token: Tools.digestHex( 'unit-primary' + now + secret() ) }, error: /did not send a cluster challenge.*Cronicle v1.*upgrade all servers/ },
				{ title: "Request with another challenge than the signed one", params: swapped, error: /Secret Keys/ },
				{ title: "Forged request", params: forged, error: /Secret Keys/ },
				{ title: "Signature for another purpose", params: connection, error: /Secret Keys/ },
				{ title: "Stale request", params: makeParams(now - 120), error: /clocks/ },
				{ title: "Future request", params: makeParams(now + 120), error: /clocks/ }
			];
			cases.forEach( function(item) {
				var data = check(item.params);
				test.ok( data.code && item.error.test(data.description) && !data.proof, item.title + " rejected: " + JSON.stringify(data) );
			} );

			test.ok( countTimingSafeEqual( function() { check(forged); } ) == 1, "Request signature compared with crypto.timingSafeEqual" );

			// over HTTP: a primary server already controls its own cluster
			c.request.json( c.api_url + '/app/check_add_server', makeParams(now), function(err, resp, data) {
				test.ok( !err && /already a master/.test(data.description) && !data.proof, "Running primary server refuses to join another cluster: " + JSON.stringify(data) );
				test.done();
			} );
		},

		function testAddServerMutualAuth(test) {
			// Add Server adds only a server that proves that it holds the key, by signing the challenge
			// of the request in its answer.
			var c = ctx();
			var cronicle = c.cronicle;
			var server = c.server;
			var json = c.request.json;
			var add_server = cronicle.addServer;
			var list_find = cronicle.storage.listFind;
			var sent = [];
			var added = [];
			var answer = null;
			c.request.json = function(url, data, options, callback) {
				if (!url.match(/\/app\/check_add_server$/)) return json.apply( c.request, arguments );
				sent.push( data );
				callback( null, { statusCode: 200 }, answer(data) );
			};
			cronicle.addServer = function(stub) { added.push(stub); };
			cronicle.storage.listFind = function(key, criteria, callback) {
				// the server is in storage already, so nothing is written there
				if (key == 'global/servers') return callback( null, criteria );
				return list_find.apply( this, arguments );
			};

			var prove = function(data, o) {
				o = o || {};
				return {
					code: 0, hostname: 'unit-worker', ip: '192.0.2.20',
					proof: ClusterAuth.sign( o.key || secret(), 'add_server_answer', [ data.master, o.hostname || 'unit-worker', o.ip || '192.0.2.20', o.challenge || data.challenge ] )
				};
			};
			var cases = [
				{ title: "Host without the key, which accepts (as in the probe)", answer: function() { return { code: 0, hostname: 'unit-rogue', ip: '192.0.2.66' }; }, error: /did not prove that it holds the secret key/ },
				{ title: "Server with another key that accepts", answer: function(data) { return prove(data, { key: 'unit-other-key' }); }, error: /did not prove/ },
				{ title: "Answer replayed from an earlier request", answer: function(data) { return prove(data, { challenge: ClusterAuth.createChallenge() }); }, error: /did not prove/ },
				{ title: "Proof for another hostname", answer: function(data) { return prove(data, { hostname: 'unit-other-server' }); }, error: /did not prove/ },
				{ title: "Proof for another IP address", answer: function(data) { return prove(data, { ip: '192.0.2.66' }); }, error: /did not prove/ },
				{ title: "Hostname that is not a string", answer: function(data) { var a = prove(data); a.hostname = { toString: 1 }; return a; }, error: /did not prove/ },
				{ title: "Cronicle v1 or a server with another key", answer: function() { return { code: 'server', description: "Secret keys do not match.  Please synchronize your config files." }; }, error: /Secret keys do not match.*Cronicle v1.*upgrade all servers/ },
				{ title: "Host that answers null", answer: function() { return null; }, error: /did not answer like a Cronice server/ },
				{ title: "Host that answers a string", answer: function() { return 'x'; }, error: /did not answer like a Cronice server/ },
				{ title: "Host that answers a number", answer: function() { return 5; }, error: /did not answer like a Cronice server/ },
				{ title: "Host that answers an array", answer: function() { return []; }, error: /did not answer like a Cronice server/ },
				{ title: "Host that fails with a description that is not a string", answer: function() { return { code: 'server', description: { toString: 1 } }; }, error: /: Unknown error\.$/ },
				{ title: "Host that answers with a code that is not a number", answer: function() { return { code: { toString: 1 } }; }, error: /: Unknown error\.$/ },
				{ title: "Server that proves the key", answer: function(data) { return prove(data); }, ok: true }
			];
			async.eachSeries( cases, function(item, callback) {
				sent = [];
				added = [];
				answer = item.answer;
				c.request.json( c.api_url + '/app/add_server', { hostname: 'unit-add-server', session_id: c.session_id }, function(err, resp, data) {
					var params = sent[0] || {};
					test.ok( !err && sent.length == 1, item.title + ": one request sent" );
					test.ok( params.master == server.hostname && ClusterAuth.isChallenge(params.challenge) &&
						ClusterAuth.verify( secret(), params.token, 'add_server_request', [ server.hostname, params.challenge, params.now ] ), item.title + ": request signs the time and a challenge" );
					if (item.ok) {
						test.ok( data.code === 0 && added.length == 1 && added[0].hostname == 'unit-worker' && added[0].ip == '192.0.2.20', item.title + ": added: " + JSON.stringify(data) );
					}
					else {
						test.ok( item.error.test(data.description) && !added.length, item.title + ": not added: " + JSON.stringify(data) );
					}
					callback();
				} );
			}, function() {
				c.request.json = json;
				cronicle.addServer = add_server;
				cronicle.storage.listFind = list_find;
				test.done();
			} );
		},

		function testClusterFailoverPingAnswer(test) {
			// A backup server that takes over pings the servers ranked above it, over HTTP without the
			// key, so whatever answers there may send any JSON value.  One that is not a status of a
			// running server counts as a failed ping instead of stopping the backup server.
			var c = ctx();
			var cronicle = c.cronicle;
			var server = c.server;
			var json = c.request.json;
			var list_get = cronicle.storage.listGet;
			var go_master = cronicle.goMaster;
			var old_multi = cronicle.multi;
			var answer = null;
			var promoted = 0;
			c.request.json = function(url, data, options, callback) {
				if (!url.match(/\/\/(192\.0\.2\.30|0-unit-superior)(:\d+)?\/api\/app\/status$/)) return json.apply( c.request, arguments );
				callback( null, { statusCode: 200 }, answer );
			};
			cronicle.storage.listGet = function(key, idx, len, callback) {
				if (key == 'global/servers') return callback( null, [ { hostname: '0-unit-superior', ip: '192.0.2.30' }, { hostname: server.hostname, ip: '192.0.2.31' } ] );
				if (key == 'global/server_groups') return callback( null, [ { id: 'unit-primaries', regexp: '.+', master: 1 } ] );
				return list_get.apply( this, arguments );
			};
			cronicle.goMaster = function() { promoted++; };

			var cases = [
				{ title: "null", answer: null, promoted: true },
				{ title: "a string", answer: 'x', promoted: true },
				{ title: "an array", answer: [], promoted: true },
				{ title: "a code that is not a number", answer: { code: { toString: 1 } }, promoted: true },
				{ title: "a failure with a description that is not a string", answer: { code: 'server', description: { toString: 1 } }, promoted: true },
				{ title: "a tick age that is not a number", answer: { code: 0, tick_age: { toString: 1 } }, promoted: false },
				{ title: "a stale tick", answer: { code: 0, tick_age: 120 }, promoted: true },
				{ title: "the status of a running server", answer: { code: 0, tick_age: 1 }, promoted: false }
			];
			try {
				cases.forEach( function(item) {
					cronicle.multi = Tools.copyHash(old_multi, true);
					cronicle.multi.master = false;
					answer = item.answer;
					promoted = 0;
					var error = null;
					try { cronicle.masterFailover(); }
					catch (err) { error = err; }
					test.ok( !error, "Superior server answering " + item.title + ": no exception: " + error );
					test.ok( promoted == (item.promoted ? 1 : 0), "Superior server answering " + item.title + ": " + (item.promoted ? "counts as down" : "counts as alive") );
				} );
			}
			finally {
				c.request.json = json;
				cronicle.storage.listGet = list_get;
				cronicle.goMaster = go_master;
				cronicle.multi = old_multi;
			}
			test.done();
		},

		function testClusterUDPHeartbeat(test) {
			// Anyone on the network may send a UDP heartbeat, with any JSON value as the hostname
			var c = ctx();
			var cronicle = c.cronicle;
			var nearby = cronicle.nearbyServers;
			var nearby_count = cronicle.nearbyServerCount;
			var auth_socket_emit = cronicle.authSocketEmit;
			var discovery_broadcast = cronicle.discoveryBroadcast;
			var receive = function(message) {
				try { cronicle.discoveryReceive( Buffer.from( JSON.stringify(message) ), { address: '192.0.2.40', port: 3014 } ); }
				catch (err) { return err; }
				return null;
			};
			var tick = function() {
				// the next discovery tick, which prunes servers that stopped sending heartbeats
				cronicle.lastDiscoveryBroadcast = 0;
				try { cronicle.discoveryTick(); }
				catch (err) { return err; }
				return null;
			};
			try {
				// an empty list like the one the server keeps
				cronicle.nearbyServers = Object.create( Object.getPrototypeOf(nearby) );
				cronicle.nearbyServerCount = 0;
				cronicle.authSocketEmit = function() {};
				cronicle.discoveryBroadcast = function() {};
				[ { toString: 1 }, [ 'unit-nearby' ], 5, '<b>unit</b>', 'unit nearby', 'u'.repeat(254) ].forEach( function(hostname) {
					var error = receive({ action: 'heartbeat', hostname: hostname });
					test.ok( !error && !Object.keys(cronicle.nearbyServers).length, "Heartbeat with the hostname " + JSON.stringify(hostname) + " ignored: " + error );
				} );
				[ '<img src=x>', '192.0.2.40<b>x</b>', '<b>x</b>192.0.2.40', { length: 1 }, 5, 'f'.repeat(65) ].forEach( function(ip) {
					var error = receive({ action: 'heartbeat', hostname: 'unit-nearby', ip: ip });
					test.ok( !error && !Object.keys(cronicle.nearbyServers).length, "Heartbeat with the IP " + JSON.stringify(ip) + " ignored: " + error );
				} );
				test.ok( !receive({ action: 'heartbeat', hostname: 'unit-nearby', ip: '::ffff:192.0.2.40' }) && cronicle.nearbyServers['unit-nearby'], "Heartbeat with a hostname and an IP recorded" );
				test.ok( !receive({ action: 'heartbeat', hostname: 'u'.repeat(253), ip: 'f'.repeat(64) }) && cronicle.nearbyServers['u'.repeat(253)], "Heartbeat with the longest hostname and IP recorded" );
				delete cronicle.nearbyServers['u'.repeat(253)];

				// names of Object.prototype members are ordinary hostnames, not a way into the list itself
				[ '__proto__', 'constructor', 'hasOwnProperty' ].forEach( function(hostname) {
					var error = receive({ action: 'heartbeat', hostname: hostname, ip: null }) || tick();
					test.ok( !error, "Heartbeat with the hostname " + hostname + " and a null field survives the discovery tick: " + error );
					var listed = []; for (var key in cronicle.nearbyServers) listed.push(key);
					test.ok( (Object.keys(cronicle.nearbyServers).indexOf(hostname) > -1) && (listed.length == Object.keys(cronicle.nearbyServers).length), "Heartbeat with the hostname " + hostname + " recorded as an entry of its own, which the UI gets: " + JSON.stringify(listed) );
					test.ok( !!cronicle.nearbyServers['unit-nearby'] && (cronicle.nearbyServers['unit-nearby'].hostname == 'unit-nearby'), "Heartbeat with the hostname " + hostname + " leaves the other servers alone" );
				} );

				// a server that stopped sending heartbeats is pruned
				cronicle.nearbyServers['unit-nearby'].now -= cronicle.server.config.get('master_ping_timeout') + 1;
				test.ok( !tick() && !cronicle.nearbyServers['unit-nearby'], "Server that stopped sending heartbeats pruned" );
			}
			finally {
				cronicle.nearbyServers = nearby;
				cronicle.nearbyServerCount = nearby_count;
				cronicle.authSocketEmit = auth_socket_emit;
				cronicle.discoveryBroadcast = discovery_broadcast;
			}
			test.done();
		},
		function testClusterNearbyServerLimit(test) {
			// A flood of heartbeats under new hostnames neither grows the list nor sends it to the UI per server
			var c = ctx();
			var cronicle = c.cronicle;
			var nearby = cronicle.nearbyServers;
			var nearby_count = cronicle.nearbyServerCount;
			var auth_socket_emit = cronicle.authSocketEmit;
			var discovery_broadcast = cronicle.discoveryBroadcast;
			var old_multi = cronicle.multi;
			var max = cronicle.maxNearbyServers;
			var updates = [];
			var receive = function(hostname, ip) {
				cronicle.discoveryReceive( Buffer.from( JSON.stringify({ action: 'heartbeat', hostname: hostname, ip: ip }) ), { address: '192.0.2.40', port: 3014 } );
			};
			var tick = function() {
				cronicle.lastDiscoveryBroadcast = 0;
				cronicle.discoveryTick();
			};
			var count = function() { return Object.keys(cronicle.nearbyServers).length; };
			try {
				cronicle.nearbyServers = Object.create( Object.getPrototypeOf(nearby) );
				cronicle.nearbyServerCount = 0;
				cronicle.nearbyServersChanged = false;
				cronicle.multi = Tools.copyHash(old_multi, true);
				cronicle.multi.master = true;
				cronicle.authSocketEmit = function(key, data) {
					if (data && data.nearby) updates.push( Object.keys(data.nearby).length );
				};
				cronicle.discoveryBroadcast = function() {};
				test.ok( max > 0, "The list of nearby servers has a limit: " + max );

				for (var idx = 0; idx < max - 1; idx++) receive( 'unit-flood-' + idx, '192.0.2.1' );
				for (var idx = 0; idx < 3; idx++) receive( 'unit-flood-0', '192.0.2.1' );
				test.ok( cronicle.nearbyServerCount == max - 1, "Heartbeats that refresh a listed server leave the count alone: " + cronicle.nearbyServerCount );
				receive( 'unit-flood-' + (max - 1), '192.0.2.1' );
				test.ok( !!cronicle.nearbyServers['unit-flood-' + (max - 1)], "Heartbeat from a new server recorded before the next tick while the list has room" );
				test.ok( (count() == max) && !updates.length, "Heartbeats from " + max + " new servers recorded without an update per server: " + updates.length + " updates" );
				receive( 'unit-flood-early', '192.0.2.1' );
				test.ok( (count() == max) && !cronicle.nearbyServers['unit-flood-early'], "Heartbeat from a new server ignored as soon as the list is full, before the next tick" );
				tick();
				test.ok( (updates.length == 1) && (updates[0] == max), "The next tick sends the whole list once: " + JSON.stringify(updates) );
				tick();
				test.ok( updates.length == 1, "A tick without changes sends nothing: " + updates.length + " updates" );
				receive( 'unit-flood-1', '192.0.2.1' );
				tick();
				test.ok( updates.length == 1, "A tick after a heartbeat that only refreshes a listed server sends nothing: " + updates.length + " updates" );

				receive( 'unit-flood-extra', '192.0.2.1' );
				test.ok( (count() == max) && !cronicle.nearbyServers['unit-flood-extra'], "Heartbeat from a new server ignored once the list is full" );
				cronicle.nearbyServers['unit-flood-0'].now = 0;
				receive( 'unit-flood-0', '192.0.2.2' );
				test.ok( (cronicle.nearbyServers['unit-flood-0'].ip == '192.0.2.2') && (cronicle.nearbyServers['unit-flood-0'].now > 0), "Heartbeat from a listed server still refreshes it when the list is full" );

				for (var hostname in cronicle.nearbyServers) {
					if (hostname != 'unit-flood-0') cronicle.nearbyServers[hostname].now -= cronicle.server.config.get('master_ping_timeout') + 1;
				}
				tick();
				test.ok( (count() == 1) && (updates.length == 2) && (updates[1] == 1), "Servers that stopped sending heartbeats pruned with one update: " + JSON.stringify(updates) );
				receive( 'unit-flood-extra', '192.0.2.1' );
				test.ok( !!cronicle.nearbyServers['unit-flood-extra'], "Heartbeat from a new server recorded again once the list has room" );
				cronicle.lastDiscoveryBroadcast = Tools.timeNow(true);
				cronicle.discoveryTick();
				test.ok( (updates.length == 3) && (updates[2] == 2), "A tick between two broadcasts sends the change too: " + JSON.stringify(updates) );

				cronicle.multi.master = false;
				receive( 'unit-flood-other', '192.0.2.1' );
				tick();
				test.ok( updates.length == 3, "A server that is not the primary sends no update to the UI: " + updates.length + " updates" );
			}
			finally {
				cronicle.nearbyServers = nearby;
				cronicle.nearbyServerCount = nearby_count;
				cronicle.nearbyServersChanged = false;
				cronicle.multi = old_multi;
				cronicle.authSocketEmit = auth_socket_emit;
				cronicle.discoveryBroadcast = discovery_broadcast;
			}
			test.done();
		},
		function testClusterUDPFloodLog(test) {
			// A flood of UDP messages writes the logs once per tick, not once per message, at any debug level
			var c = ctx();
			var cronicle = c.cronicle;
			var nearby = cronicle.nearbyServers;
			var nearby_count = cronicle.nearbyServerCount;
			var auth_socket_emit = cronicle.authSocketEmit;
			var discovery_broadcast = cronicle.discoveryBroadcast;
			var log_debug = cronicle.logDebug;
			var log_error = cronicle.logError;
			var old_multi = cronicle.multi;
			var max = cronicle.maxNearbyServers;
			var flood = 500;
			var lines = [];
			var send = function(text, rinfo) {
				cronicle.discoveryReceive( Buffer.from(text), rinfo || { address: '192.0.2.40', port: 3014 } );
			};
			var tick = function() {
				cronicle.lastDiscoveryBroadcast = 0;
				cronicle.discoveryTick();
			};
			try {
				cronicle.nearbyServers = Object.create( Object.getPrototypeOf(nearby) );
				cronicle.nearbyServerCount = 0;
				cronicle.nearbyServersChanged = false;
				cronicle.authSocketEmit = function() {};
				cronicle.discoveryBroadcast = function() {};
				cronicle.logDebug = function(level, msg) { lines.push( 'debug ' + level + ': ' + msg ); };
				cronicle.logError = function(code, msg) { lines.push( 'error ' + code + ': ' + msg ); };
				for (var idx = 0; idx < max; idx++) send( JSON.stringify({ action: 'heartbeat', hostname: 'unit-flood-' + idx, ip: '192.0.2.1' }) );
				tick();
				lines = [];

				// (the parser error quotes this kind of message, which is why only the count may be logged)
				var quoted = '';
				try { JSON.parse( '{"a":unit-junk-0}' ); }
				catch (err) { quoted = '' + err; }
				test.ok( quoted.indexOf('unit-junk-0') > -1, "The JSON parser error quotes the message it failed to parse: " + quoted );

				// the primary and the other servers alike
				[ true, false ].forEach( function(master) {
					var title = master ? "On the primary, " : "On a server that is not the primary, ";
					cronicle.multi = Tools.copyHash( old_multi, true );
					cronicle.multi.master = master;
					for (var idx = 0; idx < flood; idx++) {
						send( JSON.stringify({ action: 'heartbeat', hostname: 'unit-flood-new-' + idx, ip: '192.0.2.1' }) );
						send( '{"action": "heartbeat", unit-junk-' + idx );
						send( JSON.stringify({ action: 'heartbeat', hostname: '<b>unit</b>', pad: 'unit-pad-'.repeat(100) }) );
						send( JSON.stringify({ action: 'heartbeat', hostname: 'unit-bad-ip-' + idx, ip: '<b>unit-pad-' + idx + '</b>' }) );
						send( 'unit-not-json-' + idx );
						send( '{"a":unit-junk-' + idx + '}' );
					}
					// (the sender of the last invalid heartbeat is logged, but not the IP in its message, and the server's own heartbeats are not counted)
					send( JSON.stringify({ action: 'heartbeat', hostname: 'u'.repeat(254), ip: 'unit-pad-' }), { address: '192.0.2.41', port: 3015 } );
					send( JSON.stringify({ action: 'heartbeat', hostname: cronicle.server.hostname, ip: '192.0.2.1' }), { address: '192.0.2.42', port: 3016 } );
					test.ok( !lines.length, title + "a flood of " + (flood * 6) + " ignored UDP messages writes no log line before the tick: " + lines.length + " lines, first: " + lines[0] );
					test.ok( (cronicle.nearbyServerCount == max) && !cronicle.nearbyServers['unit-flood-new-0'], title + "heartbeats from new servers ignored while the list is full" );

					// (a tick between two broadcasts, so the lines do not wait for the next prune)
					cronicle.lastDiscoveryBroadcast = Tools.timeNow(true);
					cronicle.discoveryTick();
					var full = lines.filter( function(line) { return /^debug 9: Nearby server list was full \(\d+ servers\), ignored \d+ heartbeats from new servers$/.test(line); } );
					var invalid = lines.filter( function(line) { return /^debug 9: Ignored \d+ invalid heartbeats \(bad hostname or IP\), the last one from \S+$/.test(line); } );
					var parse = lines.filter( function(line) { return /^error \S+: Failed to parse \d+ UDP JSON messages$/.test(line); } );
					test.ok( (full.length == 1) && (full[0].indexOf(' ' + flood + ' ') > -1), title + "the tick writes one line with the number of heartbeats ignored while the list is full: " + JSON.stringify(lines) );
					test.ok( (invalid.length == 1) && (invalid[0].indexOf(' ' + (flood * 2 + 1) + ' ') > -1) && / 192\.0\.2\.41:3015$/.test(invalid[0]), title + "the tick writes one line with the number of invalid heartbeats, bad hostnames and bad IPs alike, and the sender of the last one: " + JSON.stringify(lines) );
					test.ok( (parse.length == 1) && (parse[0].indexOf(' ' + (flood * 2) + ' ') > -1), title + "the tick writes one error with the number of UDP messages that failed to parse: " + JSON.stringify(lines) );
					test.ok( (lines.length == 3) && !/unit-junk-|unit-pad-|<b>/.test(lines.join('')), title + "the tick writes nothing else, and no message text: " + JSON.stringify(lines) );
					lines = [];
					tick();
					test.ok( !lines.length, title + "a tick after a quiet second writes nothing: " + JSON.stringify(lines) );
				} );
				cronicle.multi = old_multi;

				// one of each, counted in the singular
				send( JSON.stringify({ action: 'heartbeat', hostname: 'unit-flood-new-0', ip: '192.0.2.1' }) );
				send( JSON.stringify({ action: 'heartbeat', hostname: '<b>unit</b>' }) );
				send( '{"a":unit-junk-0}' );
				cronicle.lastDiscoveryBroadcast = Tools.timeNow(true);
				cronicle.discoveryTick();
				test.ok( (lines.length == 3) && (lines.indexOf('debug 9: Nearby server list was full (' + max + ' servers), ignored 1 heartbeat from a new server') > -1) && (lines.indexOf('debug 9: Ignored 1 invalid heartbeat (bad hostname or IP), the last one from 192.0.2.40:3014') > -1) && (lines.indexOf('error 9: Failed to parse 1 UDP JSON message') > -1), "A single message of each kind is counted in the singular: " + JSON.stringify(lines) );
				lines = [];

				send( JSON.stringify({ action: 'heartbeat', hostname: 'unit-flood-0', ip: '192.0.2.2', pad: 'unit-pad-'.repeat(100) }) );
				test.ok( (lines.length == 1) && /^debug 10: Received heartbeat from: unit-flood-0 /.test(lines[0]) && (lines[0].indexOf('unit-pad-') == -1), "A heartbeat from a listed server is logged by its hostname, without the rest of the message: " + JSON.stringify(lines) );
			}
			finally {
				cronicle.nearbyServers = nearby;
				cronicle.nearbyServerCount = nearby_count;
				cronicle.nearbyServersChanged = false;
				cronicle.multi = old_multi;
				cronicle.authSocketEmit = auth_socket_emit;
				cronicle.discoveryBroadcast = discovery_broadcast;
				cronicle.logDebug = log_debug;
				cronicle.logError = log_error;
			}
			test.done();
		},
		function testClusterNearbyServerFields(test) {
			// A heartbeat padded with other fields stores only the hostname, the IP and the time, so a full list stays small
			var c = ctx();
			var cronicle = c.cronicle;
			var nearby = cronicle.nearbyServers;
			var nearby_count = cronicle.nearbyServerCount;
			var auth_socket_emit = cronicle.authSocketEmit;
			var discovery_broadcast = cronicle.discoveryBroadcast;
			var old_multi = cronicle.multi;
			var updates = [];
			var restore = function() {
				cronicle.nearbyServers = nearby;
				cronicle.nearbyServerCount = nearby_count;
				cronicle.nearbyServersChanged = false;
				cronicle.multi = old_multi;
				cronicle.authSocketEmit = auth_socket_emit;
				cronicle.discoveryBroadcast = discovery_broadcast;
			};
			try {
				cronicle.nearbyServers = Object.create( Object.getPrototypeOf(nearby) );
				cronicle.nearbyServerCount = 0;
				cronicle.nearbyServersChanged = false;
				cronicle.multi = Tools.copyHash(old_multi, true);
				cronicle.multi.master = true;
				cronicle.authSocketEmit = function(key, data) {
					if (data && data.nearby) updates.push( JSON.stringify(data.nearby) );
				};
				cronicle.discoveryBroadcast = function() {};

				cronicle.discoveryReceive( Buffer.from( JSON.stringify({ action: 'heartbeat', hostname: 'unit-padded', ip: '192.0.2.41', now: 4102444800, pad: 'unit-pad-'.repeat(100) }) ), { address: '192.0.2.41', port: 3014 } );
				var server = cronicle.nearbyServers['unit-padded'];
				test.ok( !!server && (Object.keys(server).sort().join(',') == 'hostname,ip,now'), "Heartbeat stored with the hostname, IP and time only: " + JSON.stringify(server && Object.keys(server)) );
				test.ok( !!server && (server.hostname == 'unit-padded') && (server.ip == '192.0.2.41') && (Math.abs(server.now - Tools.timeNow()) < 60), "Heartbeat stored with its hostname, its IP and the time it arrived" );

				cronicle.lastDiscoveryBroadcast = 0;
				cronicle.discoveryTick();
				test.ok( (updates.length == 1) && (updates[0].indexOf('unit-pad-') == -1) && (updates[0].indexOf('unit-padded') > -1), "Update to the UI leaves out the other fields of the heartbeat: " + updates.length + " updates" );
			}
			catch (err) {
				restore();
				throw err;
			}

			var args = { user: { username: 'unit', privileges: {} } };
			cronicle.beforeUserLogin( args, function(err) {
				restore();
				test.ok( !err, "Login data loaded: " + err );
				test.ok( !!args.resp.nearby['unit-padded'] && (JSON.stringify(args.resp.nearby).indexOf('unit-pad-') == -1), "Login response leaves out the other fields of the heartbeat" );
				test.done();
			} );
		}

	];
};
