// Cronicle Server Discovery Layer
// Copyright (c) 2015 Joseph Huckaby
// Released under the MIT License

var dgram = require("dgram");
var os = require('os');
var Netmask = require('netmask').Netmask;

var Class = require("pixl-class");
var Tools = require("pixl-tools");

module.exports = Class.create({
	
	nearbyServers: null,
	nearbyServerCount: 0,
	nearbyServersChanged: false,
	lastDiscoveryBroadcast: 0,
	
	// (messages ignored since the last tick, logged once per tick, so a flood does not write a line per message)
	nearbyHeartbeatsIgnored: 0,
	nearbyHeartbeatsInvalid: 0,
	lastInvalidHeartbeatFrom: '',
	discoveryParseErrors: 0,
	
	// (anyone on the network may announce a server, so new hostnames are ignored past this many)
	maxNearbyServers: 1000,
	
	setupDiscovery: function(callback) {
		// setup auto-discovery system
		// listen for UDP pings, and broadcast our own ping
		var self = this;
		
		// (indexed by hostnames from the network, so without a prototype whose members they could name)
		this.nearbyServers = Object.create(null);
		this.nearbyServerCount = 0;
		this.nearbyServersChanged = false;
		this.lastDiscoveryBroadcast = 0;
		this.nearbyHeartbeatsIgnored = 0;
		this.nearbyHeartbeatsInvalid = 0;
		this.lastInvalidHeartbeatFrom = '';
		this.discoveryParseErrors = 0;
		
		// disable if port is unset
		if (!this.server.config.get('udp_broadcast_port')) {
			if (callback) callback();
			return;
		}
		
		// guess best broadcast IP
		this.broadcastIP = this.server.config.get('broadcast_ip') || this.calcBroadcastIP();
		this.logDebug(4, "Using broadcast IP: " + this.broadcastIP );
		
		// start UDP socket listener
		this.logDebug(4, "Starting UDP server on port: " + this.server.config.get('udp_broadcast_port'));
		var listener = this.discoveryListener = dgram.createSocket("udp4");
		
		listener.on("message", function (msg, rinfo) {
			self.discoveryReceive( msg, rinfo );
		} );
		
		listener.on("error", function (err) {
			self.logError('udp', "UDP socket listener error: " + err);
			self.discoveryListener = null;
		} );
		
		listener.bind( this.server.config.get('udp_broadcast_port'), function() {
			if (callback) callback();
		} );
	},
	
	discoveryTick: function() {
		// broadcast pings every N
		if (!this.discoveryListener) return;
		var now = Tools.timeNow(true);
		
		if (now - this.lastDiscoveryBroadcast >= this.server.config.get('master_ping_freq')) {
			this.lastDiscoveryBroadcast = now;
			
			// only broadcast if not part of a cluster
			if (!this.multi.cluster) {
				this.discoveryBroadcast( 'heartbeat', {
					hostname: this.server.hostname,
					ip: this.server.ip
				} );
			}
			
			// prune servers who have stopped broadcasting, and count the rest
			this.nearbyServerCount = 0;
			for (var hostname in this.nearbyServers) {
				var server = this.nearbyServers[hostname];
				if (server && (typeof(server) == 'object') && (now - server.now >= this.server.config.get('master_ping_timeout'))) {
					delete this.nearbyServers[hostname];
					this.nearbyServersChanged = true;
				}
				else this.nearbyServerCount++;
			}
		}
		
		// log the messages ignored since the last tick in one line each, however many arrived
		if (this.nearbyHeartbeatsIgnored) {
			this.logDebug(9, "Nearby server list was full (" + this.maxNearbyServers + " servers), ignored " + this.nearbyHeartbeatsIgnored + " " +
				((this.nearbyHeartbeatsIgnored == 1) ? "heartbeat from a new server" : "heartbeats from new servers"));
			this.nearbyHeartbeatsIgnored = 0;
		}
		if (this.nearbyHeartbeatsInvalid) {
			// (with the sender of the last one, so a misconfigured server can be found without the message)
			this.logDebug(9, "Ignored " + this.nearbyHeartbeatsInvalid + " invalid " + Tools.pluralize("heartbeat", this.nearbyHeartbeatsInvalid) + " (bad hostname or IP), the last one from " + this.lastInvalidHeartbeatFrom);
			this.nearbyHeartbeatsInvalid = 0;
			this.lastInvalidHeartbeatFrom = '';
		}
		if (this.discoveryParseErrors) {
			this.logError(9, "Failed to parse " + this.discoveryParseErrors + " UDP JSON " + Tools.pluralize("message", this.discoveryParseErrors));
			this.discoveryParseErrors = 0;
		}
		
		// send the list to the UI once per tick, however many servers came or went
		if (this.nearbyServersChanged) {
			this.nearbyServersChanged = false;
			if (this.multi.master) {
				this.authSocketEmit( 'update', { nearby: this.nearbyServers } );
			}
		}
	},
	
	discoveryBroadcast: function(type, message, callback) {
		// broadcast message via UDP
		var self = this;
		
		message.action = type;
		this.logDebug(10, "Broadcasting message: " + type, message);
		
		var client = dgram.createSocket('udp4');
		var message = Buffer.from( JSON.stringify(message) + "\n" );
		client.bind( 0, function() {
			client.setBroadcast( true );			
			client.send(message, 0, message.length, self.server.config.get('udp_broadcast_port'), self.broadcastIP, function(err) {
				if (err) self.logDebug(9, "UDP broadcast failed: " + err);
				client.close();
				if (callback) callback();
			} );
		} );
	},
	
	discoveryReceive: function(msg, rinfo) {
		// receive UDP message from another server
		// (anyone on the network may send any number of these, so only accepted heartbeats are logged one by one)
		var text = msg.toString();
		if (text.match(/^\{/)) {
			// appears to be JSON
			var json = null;
			try { json = JSON.parse(text); }
			catch (e) {
				// (the parser error quotes the message, so only the count is logged)
				this.discoveryParseErrors++;
			}
			if (json && json.action) {
				switch (json.action) {
					
					case 'heartbeat':
						// (anyone on the network may send this, with any JSON value, and the UI shows the hostname and IP)
						if ((typeof(json.hostname) == 'string') && /^[\w\-\.]{1,253}$/.test(json.hostname) && (json.hostname != this.server.hostname) &&
							(!json.ip || ((typeof(json.ip) == 'string') && /^[\w\-\.\:\%]{1,64}$/.test(json.ip)))) {
							// (only the fields the UI shows, so a heartbeat padded with others cannot grow the list)
							var server = { hostname: json.hostname, ip: json.ip || '', now: Tools.timeNow() };
							
							if (!this.nearbyServers[ server.hostname ]) {
								// first time we've seen this server
								if (this.nearbyServerCount >= this.maxNearbyServers) {
									this.nearbyHeartbeatsIgnored++;
									return;
								}
								this.nearbyServers[ server.hostname ] = server;
								this.nearbyServerCount++;
								this.nearbyServersChanged = true;
								if (this.multi.master) {
									this.logDebug(6, "Discovered nearby server: " + server.hostname, server);
								}
							}
							else {
								// update from existing server
								this.nearbyServers[ server.hostname ] = server;
							}
							this.logDebug(10, "Received heartbeat from: " + server.hostname + " (" + rinfo.address + ":" + rinfo.port + ")", server);
						}
						else if (json.hostname !== this.server.hostname) {
							// (counted with the sender's address and port, which come from the packet header, not from the message)
							this.nearbyHeartbeatsInvalid++;
							this.lastInvalidHeartbeatFrom = rinfo.address + ":" + rinfo.port;
						}
					break;
					
				} // switch action
			} // got json
		} // appears to be json
	},
	
	calcBroadcastIP: function() {
		// Attempt to determine server's Broadcast IP, using the first LAN IP and Netmask
		// https://en.wikipedia.org/wiki/Broadcast_address
		var ifaces = os.networkInterfaces();
		var addrs = [];
		for (var key in ifaces) {
			if (ifaces[key] && ifaces[key].length) {
				Array.from(ifaces[key]).forEach( function(item) { addrs.push(item); } );
			}
		}
		var addr = Tools.findObject( addrs, { family: 'IPv4', internal: false } );
		if (addr && addr.address && addr.address.match(/^\d+\.\d+\.\d+\.\d+$/) && addr.netmask && addr.netmask.match(/^\d+\.\d+\.\d+\.\d+$/)) {
			// well that was easy
			var ip = addr.address;
			var mask = addr.netmask;
			
			var block = null;
			try { block = new Netmask( ip + '/' + mask ); }
			catch (err) {;}
			
			if (block && block.broadcast && block.broadcast.match(/^\d+\.\d+\.\d+\.\d+$/)) {
				return block.broadcast;
			}
		}
		return '255.255.255.255';
	},
	
	shutdownDiscovery: function() {
		// shutdown
		var self = this;
		
		// shutdown UDP listener
		if (this.discoveryListener) {
			this.logDebug(3, "Shutting down UDP server");
			this.discoveryListener.close();
		}
	}
	
});
