// Cronicle Server Communication Layer
// Copyright (c) 2015 Joseph Huckaby
// Released under the MIT License

var cp = require('child_process');
var dns = require("dns");
var SocketIO = require('socket.io');
var SocketIOClient = require('socket.io-client');

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var ClusterAuth = require("./cluster-auth.js");

// how long a primary server waits for another server to answer its cluster handshake
var CLUSTER_HANDSHAKE_TIMEOUT = 10 * 1000;

module.exports = Class.create({

	slaves: null,
	sockets: null,
	
	setupCluster: function() {
		// establish communication channel with all slaves
		var self = this;
		
		// slaves are servers the master can send jobs to
		this.slaves = {};
		
		// we're a slave too (but no socket needed)
		this.slaves[ this.server.hostname ] = {
			master: 1,
			hostname: this.server.hostname
		};
		
		// add any registered slaves
		this.storage.listGet( 'global/servers', 0, 0, function(err, servers) {
			if (err) servers = [];
			for (var idx = 0, len = servers.length; idx < len; idx++) {
				var server = servers[idx];
				self.addServer( server );
			}
		} );
	},
	
	addServer: function(server, args) {
		// add new server to cluster
		var self = this;
		if (this.slaves[ server.hostname ]) return;
		
		this.logDebug(5, "Adding slave to cluster: " + server.hostname + " (" + (server.ip || 'n/a') + ")");
		
		var slave = {
			hostname: server.hostname,
			ip: server.ip || ''
		};
		
		// connect via socket.io
		this.connectToSlave(slave);
		
		// add slave to cluster
		this.slaves[ slave.hostname ] = slave;
		
		// notify clients of the server change
		this.authSocketEmit( 'update', { servers: this.getAllServers() } );
		
		// log activity for new server
		this.logActivity( 'server_add', { hostname: slave.hostname, ip: slave.ip || '' }, args );
	},
	
	connectToSlave: function(slave) {
		// establish communication with slave via socket.io
		var self = this;
		
		// Follow the same HTTPS policy as worker API requests.  Enabling the HTTPS
		// listener alone still allows HTTP; https_force opts cluster traffic into TLS.
		var use_ssl = this.web.config.get('https') && this.web.config.get('https_force');
		var protocol = use_ssl ? 'https://' : 'http://';
		var port = this.server.config.get('remote_server_port') || this.web.config.get(use_ssl ? 'https_port' : 'http_port');
		
		var url = '';
		if (this.server.config.get('server_comm_use_hostnames')) {
			url = protocol + slave.hostname + ':' + port;
		}
		else {
			url = protocol + (slave.ip || slave.hostname) + ':' + port;
		}
		
		this.logDebug(8, "Connecting to slave via socket.io: " + url);
		
		var socket = new SocketIOClient( url, {
			multiplex: false,
			forceNew: true,
			reconnection: false,
			// reconnectionDelay: 1000,
			// reconnectionDelayMax: 1000,
			// reconnectionDelayMax: this.server.config.get('master_ping_freq') * 1000,
			// reconnectionAttempts: Infinity,
			// randomizationFactor: 0,
			timeout: 5000
		} );
		
		// Mutual authentication (see lib/cluster-auth.js): the slave first proves that it holds the
		// secret key by signing our challenge, and only then do we sign its challenge.  Until it has
		// proved it, nothing else goes to the slave: messages sent to it before that (such as jobs)
		// are held back, and its own messages are ignored.
		var emit = socket.emit;
		var held = [];
		var challenge = '';
		var handshake_timer = null;
		
		socket.emit = function() {
			if (socket._pixl_verified) return emit.apply( socket, arguments );
			held.push( arguments );
			return socket;
		};
		
		var failHandshake = function(description) {
			clearTimeout( handshake_timer );
			challenge = '';
			var err_msg = "Authentication failure, cannot add slave: " + slave.hostname + " (" + description + ")";
			self.logError('server', err_msg);
			self.logActivity('error', { description: err_msg } );
			self.removeServer( slave );
		};
		
		socket.on('connect', function() {
			self.logDebug(6, "Successfully connected to slave: " + slave.hostname);
			
			challenge = ClusterAuth.createChallenge();
			emit.call( socket, 'cluster_hello', {
				master_hostname: self.server.hostname,
				challenge: challenge
			} );
			
			// Cronicle v1 does not know the handshake and never answers it
			handshake_timer = setTimeout( function() {
				// (unless the slave was removed meanwhile, which does not report a disconnect)
				if (socket._pixl_disconnected) return;
				failHandshake( "The server did not answer the cluster handshake within " + (CLUSTER_HANDSHAKE_TIMEOUT / 1000) + " seconds.  It may run Cronicle v1: upgrade all servers of the cluster to Cronice." );
			}, CLUSTER_HANDSHAKE_TIMEOUT );
		} );
		
		socket.on('cluster_challenge', function(data) {
			// the slave proves that it holds the secret key, and sends its own challenge
			if (!challenge) return;
			clearTimeout( handshake_timer );
			var master_challenge = challenge;
			challenge = '';
			
			var auth_error = self.checkSlaveProof( slave, master_challenge, data );
			if (auth_error) return failHandshake( auth_error );
			
			socket._pixl_verified = true;
			self.logDebug(6, "Slave proved that it holds the secret key: " + slave.hostname);
			
			// authenticate as the primary server, with a signature of the slave's challenge
			var now = Tools.timeNow(true);
			emit.call( socket, 'authenticate', {
				token: self.signCluster( 'primary_connection', [ self.server.hostname, slave.hostname, data.challenge, master_challenge, now ] ),
				now: now,
				master_hostname: self.server.hostname
			} );
			
			// then everything held back so far
			held.forEach( function(args) { emit.apply( socket, args ); } );
			held = [];
			
			// remove disabled flag, in case this is a reconnect
			if (slave.disabled) {
				delete slave.disabled;
				self.logDebug(5, "Marking slave as enabled: " + slave.hostname);
				
				// log activity for this
				self.logActivity( 'server_enable', { hostname: slave.hostname, ip: slave.ip || '' } );
				
				// notify clients of the server change
				self.authSocketEmit( 'update', { servers: self.getAllServers() } );
			} // disabled
			
			// reset reconnect delay
			delete slave.socketReconnectDelay;
		} );
		
		/*socket.on('reconnectingDISABLED', function(err) {
			self.logDebug(6, "Reconnecting to slave: " + slave.hostname);
			
			// mark slave as disabled to avoid sending it new jobs
			if (!slave.disabled) {
				slave.disabled = true;
				self.logDebug(5, "Marking slave as disabled: " + slave.hostname);
				
				// notify clients of the server change
				self.authSocketEmit( 'update', { servers: self.getAllServers() } );
				
				// if slave had active jobs, move them to limbo
				if (slave.active_jobs) {
					for (var id in slave.active_jobs) {
						self.logDebug(5, "Moving job to limbo: " + id);
						self.deadJobs[id] = slave.active_jobs[id];
						self.deadJobs[id].time_dead = Tools.timeNow(true);
					}
					delete slave.active_jobs;
				}
			} // not disabled yet
		} );*/
		
		socket.on('disconnect', function() {
			clearTimeout( handshake_timer );
			if (!socket._pixl_disconnected) {
				self.logError('server', "Slave disconnected unexpectedly: " + slave.hostname);
				self.reconnectToSlave(slave);
			}
			else {
				self.logDebug(5, "Slave disconnected: " + slave.hostname, socket.id);
			}
		} );
		socket.on('error', function(err) {
			self.logError('server', "Slave socket error: " + slave.hostname + ": " + err);
		} );
		socket.on('connect_error', function(err) {
			self.logError('server', "Slave connection failed: " + slave.hostname + ": " + err);
			if (!socket._pixl_disconnected) self.reconnectToSlave(slave);
		} );
		socket.on('connect_timeout', function() {
			self.logError('server', "Slave connection timeout: " + slave.hostname);
		} );
		/*socket.on('reconnect_error', function(err) {
			self.logError('server', "Slave reconnection failed: " + slave.hostname + ": " + err);
		} );
		socket.on('reconnect_failed', function() {
			self.logError('server', "Slave retries exhausted: " + slave.hostname);
		} );*/
		
		// Custom commands, only from a slave that proved it holds the secret key:
		
		var on = function(name, handler) {
			socket.on( name, function(data) {
				if (socket._pixl_verified) handler(data);
			} );
		};
		
		on('status', function(status) {
			self.logDebug(10, "Got status from slave: " + slave.hostname, status);
			Tools.mergeHashInto( slave, status );
			self.checkServerClock(slave);
			self.checkServerJobs(slave);
			
			// sanity check (should never happen)
			if (slave.master) self.masterConflict(slave);
		} );
		
		on('finish_job', function(job) {
			self.finishJob( job );
		} );
		
		on('fetch_job_log', function(job) {
			self.fetchStoreJobLog( job );
		} );
		
		socket.on('auth_failure', function(data) {
			failHandshake( (data && (typeof(data.description) == 'string')) ? data.description : "Unknown reason" );
		} );
		
		slave.socket = socket;
	},
	
	reconnectToSlave: function(slave) {
		// reconnect to slave after socket error
		var self = this;
		
		// mark slave as disabled to avoid sending it new jobs
		if (!slave.disabled) {
			slave.disabled = true;
			self.logDebug(5, "Marking slave as disabled: " + slave.hostname);
			
			// log activity for this
			self.logActivity( 'server_disable', { hostname: slave.hostname, ip: slave.ip || '' } );
			
			// notify clients of the server change
			self.authSocketEmit( 'update', { servers: self.getAllServers() } );
			
			// if slave had active jobs, move them to limbo
			if (slave.active_jobs) {
				for (var id in slave.active_jobs) {
					self.logDebug(5, "Moving job to limbo: " + id);
					self.deadJobs[id] = slave.active_jobs[id];
					self.deadJobs[id].time_dead = Tools.timeNow(true);
				}
				delete slave.active_jobs;
			}
		} // not disabled yet
		
		// slowly back off retries to N sec to avoid spamming the logs too much
		if (!slave.socketReconnectDelay) slave.socketReconnectDelay = 0;
		if (slave.socketReconnectDelay < this.server.config.get('master_ping_freq')) slave.socketReconnectDelay++;
		
		slave.socketReconnectTimer = setTimeout( function() {
			delete slave.socketReconnectTimer;
			if (!self.server.shut) {
				self.logDebug(6, "Reconnecting to slave: " + slave.hostname);
				self.connectToSlave(slave);
			}
		}, slave.socketReconnectDelay * 1000 );
	},
	
	checkServerClock: function(slave) {
		// make sure slave clock is close to ours
		if (!slave.clock_drift) slave.clock_drift = 0;
		var now = Tools.timeNow();
		var drift = Math.abs( now - slave.epoch );
		var max = this.server.config.get('max_clock_drift') || 10;
		
		if ((drift >= max) && (slave.clock_drift < max)) {
			var err_msg = "Server clock is " + Tools.shortFloat(drift) + " seconds out of sync: " + slave.hostname;
			this.logError('server', err_msg);
			this.logActivity('error', { description: err_msg } );
		}
		
		slave.clock_drift = drift;
	},
	
	checkServerJobs: function(slave) {
		// remove any slave jobs from limbo, if applicable
		if (slave.active_jobs) {
			for (var id in slave.active_jobs) {
				if (this.deadJobs[id]) {
					this.logDebug(5, "Taking job out of limbo: " + id);
					delete this.deadJobs[id];
				}
			}
		}
	},
	
	removeServer: function(server, args) {
		// remove server from cluster
		var slave = this.slaves[ server.hostname ];
		if (!slave) return;
		
		this.logDebug(5, "Removing slave from cluster: " + slave.hostname + " (" + (slave.ip || 'n/a') + ")");
		
		// Deal with active jobs that were on the lost server
		// Stick them in limbo with a short timeout
		if (slave.active_jobs) {
			for (var id in slave.active_jobs) {
				this.logDebug(5, "Moving job to limbo: " + id);
				this.deadJobs[id] = slave.active_jobs[id];
				this.deadJobs[id].time_dead = Tools.timeNow(true);
			}
			delete slave.active_jobs;
		}
		
		if (slave.socket) {
			slave.socket._pixl_disconnected = true;
			slave.socket.off('disconnect');
			slave.socket.disconnect();
			delete slave.socket;
		}
		if (slave.socketReconnectTimer) {
			clearTimeout( slave.socketReconnectTimer );
			delete slave.socketReconnectTimer;
		}
		
		delete this.slaves[ slave.hostname ];
		
		// notify clients of the server change
		this.authSocketEmit( 'update', { servers: this.getAllServers() } );
		
		// log activity for lost server
		this.logActivity( 'server_remove', { hostname: slave.hostname }, args );
	},
	
	startSocketListener: function() {
		// start listening for websocket connections
		this.numSocketClients = 0;
		this.sockets = {};
		
		var io = this.io = SocketIO();
		
		if (this.web.listeners) {
			// modern pixl-server-web
			this.web.listeners.forEach( function(listener) {
				io.attach( listener );
			} );
		}
		else {
			// legacy pixl-server-web
			this.io.attach( this.web.http );
			if (this.web.https) this.io.attach( this.web.https );
		}
		
		this.io.on('connection', this.handleNewSocket.bind(this) );
	},
	
	getMasterAuthWindow: function() {
		// Allow operators to accommodate unavoidable clock skew, while preserving
		// the historical 60-second limit for existing configuration files.
		var auth_window = parseInt( this.server.config.get('remote_server_auth_window'), 10 );
		if (!isFinite(auth_window) || (auth_window < 0)) auth_window = 60;
		return auth_window;
	},
	
	signCluster: function(purpose, fields) {
		// sign a cluster authentication message with the secret key (see lib/cluster-auth.js)
		return ClusterAuth.sign( this.server.config.get('secret_key'), purpose, fields );
	},
	
	verifyCluster: function(signature, purpose, fields) {
		// check a signature of another server of the cluster, in constant time
		return ClusterAuth.verify( this.server.config.get('secret_key'), signature, purpose, fields );
	},
	
	checkMasterToken: function(token, now, purpose, fields) {
		// Check a signature of the primary server, which includes the time it was signed (the last of
		// the fields).  Returns a description of the failure, or an empty string.
		if (!this.verifyCluster( token, purpose, fields )) {
			return "Secret Keys do not match.";
		}
		var auth_now = Number(now);
		if (!isFinite(auth_now) || (Math.abs(Tools.timeNow() - auth_now) > this.getMasterAuthWindow())) {
			return "Server clocks are too far out of sync.";
		}
		return '';
	},
	
	checkSlaveProof: function(slave, challenge, data) {
		// Check the answer of another server to our cluster handshake: it signs our challenge, with
		// its own challenge, its hostname and ours.  Returns a description of the failure, or an
		// empty string.
		if (!data || (typeof(data) != 'object') || !ClusterAuth.isChallenge(data.challenge) || (typeof(data.hostname) != 'string')) {
			return "Malformed cluster handshake.";
		}
		if (data.hostname !== slave.hostname) {
			return "The server answered as " + JSON.stringify(data.hostname) + ".";
		}
		if (!this.verifyCluster( data.proof, 'slave_connection', [ this.server.hostname, slave.hostname, challenge, data.challenge ] )) {
			return "Secret Keys do not match: the server did not prove that it holds the secret key.";
		}
		return '';
	},
	
	handleNewSocket: function(socket) {
		// handle new socket connection from socket.io
		// this could be from a web browser, or a server-to-server conn
		var self = this;
		var ip = socket.request.connection.remoteAddress || socket.client.conn.remoteAddress || 'Unknown';
		
		socket._pixl_auth = false;
		
		// Every handler on this socket gets whatever the client sends, before or without authentication,
		// and each one checks that input before it changes anything.  An exception thrown by a handler
		// therefore means a check is missing: log it and keep the server running, as Cronicle would
		// otherwise shut down.  Messages from the primary server are trusted and change jobs, so an
		// exception there is not hidden.
		var on = socket.on;
		socket.on = function(name, handler) {
			return on.call( this, name, function() {
				try {
					return handler.apply( this, arguments );
				}
				catch (err) {
					if (socket._pixl_master) throw err;
					self.logError('socket', "Socket client " + socket.id + " sent a message that failed: " + name + " (IP: " + ip + "): " + ((err instanceof Error) ? err.stack : typeof(err)));
				}
			} );
		};
		
		this.numSocketClients++;
		this.sockets[ socket.id ] = socket;
		this.logDebug(5, "New socket.io client connected: " + socket.id + " (IP: " + ip + ")");
		
		socket.on('cluster_hello', function(params) {
			// A primary server starts a cluster connection (we are the slave).  We prove that we hold the
			// secret key by signing its challenge, and send our own challenge, which it signs in turn
			// when it authenticates.  Each new hello replaces the challenge of an earlier one.
			delete socket._pixl_cluster;
			if (!params || (typeof(params) != 'object') || (typeof(params.master_hostname) != 'string') ||
				!params.master_hostname || !ClusterAuth.isChallenge(params.challenge)) {
				self.logError('socket', "Socket client " + socket.id + " sent a malformed cluster handshake (IP: "+ip+")");
				socket.emit( 'auth_failure', { description: "Malformed cluster handshake." } );
				return;
			}
			var challenge = ClusterAuth.createChallenge();
			socket._pixl_cluster = { master_hostname: params.master_hostname, master_challenge: params.challenge, challenge: challenge };
			socket.emit( 'cluster_challenge', {
				hostname: self.server.hostname,
				challenge: challenge,
				proof: self.signCluster( 'slave_connection', [ params.master_hostname, self.server.hostname, params.challenge, challenge ] )
			} );
		} );
		
		socket.on('authenticate', function(params) {
			// client is trying to authenticate
			// (anyone may send this before authenticating, with any JSON value, and a value that does
			// not convert to a string, such as an object whose own toString is not a function, throws)
			if (!params || (typeof(params) != 'object') || (typeof(params.token) != 'string') ||
				(params.master_hostname && (typeof(params.master_hostname) != 'string')) ||
				(params.now && (typeof(params.now) != 'number'))) {
				self.logError('socket', "Socket client " + socket.id + " sent malformed authentication (IP: "+ip+")");
				socket.emit( 'auth_failure', { description: "Malformed authentication." } );
				return;
			}

			if (params.master_hostname && params.now && params.token) {
				// master-to-slave connection (we are the slave): the primary server signs the challenge we
				// sent it in this connection's handshake, which it may use only once
				var handshake = socket._pixl_cluster;
				delete socket._pixl_cluster;
				if (!handshake) {
					// Cronicle v1 sends this without a handshake
					self.logError('socket', "Socket client " + socket.id + " tried to authenticate as primary server " + params.master_hostname + " without the cluster handshake, which Cronicle v1 does not support: upgrade all servers of the cluster to Cronice (IP: "+ip+")");
					socket.emit( 'auth_failure', { description: "This server requires mutual cluster authentication, which Cronicle v1 does not support: upgrade all servers of the cluster to Cronice." } );
					return;
				}
				var auth_error = (params.master_hostname !== handshake.master_hostname) ? "Secret Keys do not match." :
					self.checkMasterToken( params.token, params.now, 'primary_connection', [ params.master_hostname, self.server.hostname, handshake.challenge, handshake.master_challenge, params.now ] );
				if (auth_error) {
					self.logError('socket', "Socket client " + socket.id + " failed to authenticate as primary server " + params.master_hostname + ": " + auth_error + " (IP: "+ip+")");
					socket.emit( 'auth_failure', { description: auth_error } );
					return;
				}
				
				self.logDebug(4, "Socket client " + socket.id + " has authenticated via secret key (IP: "+ip+")");
				socket._pixl_auth = true;
				socket._pixl_master = true;
				
				// force multi-server init (quick startup: to skip waiting for the tock)
				self.logDebug(3, "Master server is: " + params.master_hostname);
				
				// set some flags
				self.multi.cluster = true;
				self.multi.masterHostname = params.master_hostname;
				self.multi.masterIP = ip;
				self.multi.master = false;
				self.multi.lastPingReceived = Tools.timeNow(true);
				
				if (!self.multi.slave) self.goSlave();
				
				// need to recheck this
				self.checkMasterEligibility();
			} // secret_key
			else {
				// web client to server connection
				self.storage.get( 'sessions/' + params.token, function(err, session) {
					if (err) {
						self.logError('socket', "Socket client " + socket.id + " failed to authenticate (IP: "+ip+")");
						socket.emit( 'auth_failure', { description: "Session not found." } );
					}
					else {
						// Bind the current user record to the socket so future broadcasts can
						// enforce recipient-specific object authorization before emission.
						self.storage.get( 'users/' + self.usermgr.normalizeUsername(session.username), function(err, user) {
							if (err || !user || !user.active) {
								self.logError('socket', "Socket client " + socket.id + " failed to load its user (IP: "+ip+")");
								socket.emit( 'auth_failure', { description: "User not found or inactive." } );
								return;
							}

							// sessions follow the current single sign-on policy, as API calls do
							var reason = self.checkOIDCSession( session, user );
							if (reason) {
								self.endOIDCSession( session, reason );
								socket.emit( 'auth_failure', { description: self.getOIDCSessionEndMessage( session ) } );
								return;
							}

							self.logDebug(4, "Socket client " + socket.id + " has authenticated via user session (IP: "+ip+")");
							socket._pixl_user = user;
							socket._pixl_session_id = session.id;
							socket._pixl_auth = true;
						} );
					}
				} );
			}
		} );
		
		socket.on('launch_job', function(job) {
			// launch job (server-to-server comm)
			if (socket._pixl_master) self.launchLocalJob( job );
		} );
		
		socket.on('job_identity', function(data) {
			// workload identity token for a local job (server-to-server comm)
			if (socket._pixl_master) self.receiveJobIdentity( data );
		} );
		
		socket.on('abort_job', function(stub) {
			// abort job (server-to-server comm)
			if (socket._pixl_master) self.abortLocalJob( stub );
		} );
		
		socket.on('update_job', function(stub) {
			// update job (server-to-server comm)
			if (socket._pixl_master) self.updateLocalJob( stub );
		} );
		
		socket.on('restart_server', function(args) {
			// restart server (server-to-server comm)
			if (socket._pixl_master) self.restartLocalServer(args);
		} );
		
		socket.on('shutdown_server', function(args) {
			// shut down server (server-to-server comm)
			if (socket._pixl_master) self.shutdownLocalServer(args);
		} );
		
		socket.on('watch_job_log', function(args) {
			// tail -f job log
			self.watchJobLog(args, socket);
		} );
		
		socket.on('groups_changed', function(args) {
			// recheck master server eligibility (server-to-server comm)
			if (!socket._pixl_master) return;
			self.logDebug(4, "Server groups have changed, rechecking master eligibility");
			self.checkMasterEligibility();
		} );
		
		socket.on('logout', function(args) {
			// user wants out?  okay then
			socket._pixl_auth = false;
			socket._pixl_master = false;
		} );
		
		socket.on('master_ping', function(args) {
			// master has given dobby a ping!  (server-to-server comm)
			// (a ping from anyone else would keep a backup server from taking over)
			if (!socket._pixl_master) return;
			self.logDebug(10, "Received ping from master server");
			self.multi.lastPingReceived = Tools.timeNow(true);
		} );
		
		socket.on('error', function(err) {
			// (a client may send this event itself, with any value)
			self.logError('socket', "Client socket error: " + socket.id + ": " + ((err instanceof Error) ? err.message : typeof(err)));
		} );
		
		socket.on('disconnect', function() {
			// client disconnected
			socket._pixl_disconnected = true;
			self.numSocketClients--;
			delete self.sockets[ socket.id ];
			self.logDebug(5, "Socket.io client disconnected: " + socket.id + " (IP: " + ip + ")");
		} );
	},
	
	disconnectSessionSockets: function(session_id) {
		// close the real-time connections of the web UI that authenticated with a session
		for (var id in this.sockets) {
			var socket = this.sockets[id];
			if (socket._pixl_session_id === session_id) {
				this.logDebug(4, "Disconnecting socket client " + socket.id + " of an ended session");
				socket._pixl_auth = false;
				socket.disconnect( true );
			}
		}
	},
	
	sendMasterPings: function() {
		// send a ping to all slaves
		this.slaveBroadcastAll('master_ping');
	},
	
	slaveNotifyGroupChange: function() {
		// notify all slaves that server groups have changed
		this.slaveBroadcastAll('groups_changed');
	},
	
	slaveBroadcastAll: function(key, data) {
		// broadcast message to all slaves
		if (!this.multi.master) return;
		
		for (var hostname in this.slaves) {
			var slave = this.slaves[hostname];
			if (slave.socket) {
				slave.socket.emit(key, data || {});
			}
		}
	},
	
	getAllServers: function() {
		// get combo hash of all UDP-managed servers, and any manually added slaves
		if (!this.multi.master) return null;
		var servers = {};
		var now = Tools.timeNow(true);
		
		// add us first (the master)
		servers[ this.server.hostname ] = {
			hostname: this.server.hostname,
			ip: this.server.ip,
			master: 1,
			uptime: now - (this.server.started || now),
			data: this.multi.data || {},
			disabled: 0
		};
		
		// then add all slaves
		for (var hostname in this.slaves) {
			var slave = this.slaves[hostname];
			if (!servers[hostname]) {
				servers[hostname] = {
					hostname: hostname,
					ip: slave.ip || '',
					master: 0,
					uptime: slave.uptime || 0,
					data: slave.data || {},
					disabled: slave.disabled || 0
				};
			} // unique hostname
		} // foreach slave
		
		return servers;
	},
	
	shutdownLocalServer: function(args) {
		// shut down local server
		if (this.server.debug) {
			this.logDebug(5, "Skipping shutdown command, as we're in debug mode.");
			return;
		}
		
		this.logDebug(1, "Shutting down server: " + (args.reason || 'Unknown reason'));
		
		// issue shutdown command
		this.server.shutdown();
	},
	
	restartLocalServer: function(args) {
		// restart server, but only if in daemon mode
		if (this.server.debug) {
			this.logDebug(5, "Skipping restart command, as we're in debug mode.");
			return;
		}
		
		this.logDebug(1, "Restarting server: " + (args.reason || 'Unknown reason'));
		
		// issue a restart command by shelling out to our control script in a detached child
		child = cp.spawn( "bin/control.sh", ["restart"], { 
			detached: true,
			stdio: ['ignore', 'ignore', 'ignore'] 
		} );
		child.unref();
	},
	
	shutdownCluster: function() {
		// shut down all server connections
		if (this.sockets) {
			for (var id in this.sockets) {
				var socket = this.sockets[id];
				this.logDebug(9, "Closing client socket: " + socket.id);
				socket.disconnect();
			}
		}
		
		if (this.multi.master) {
			for (var hostname in this.slaves) {
				var slave = this.slaves[hostname];
				if (slave.socket) {
					this.logDebug(9, "Closing slave connection: " + slave.hostname, slave.socket.id);
					slave.socket._pixl_disconnected = true;
					slave.socket.off('disconnect');
					slave.socket.disconnect();
					delete slave.socket;
				}
				if (slave.socketReconnectTimer) {
					clearTimeout( slave.socketReconnectTimer );
					delete slave.socketReconnectTimer;
				}
			}
			this.slaves = {};
		} // master
	}
	
});
