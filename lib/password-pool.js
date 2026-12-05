// Pool of threads for the slow bcrypt work of password checks (password-worker.js), so that it
// never blocks the event loop of the server, behind a bounded queue.  A check is refused at once,
// with the error "busy", when the queue is full or when its key (a username) already has as many
// checks in the pool as one key may have, so that a flood aimed at a few usernames cannot take
// all of the pool.  Threads that stop and the pool running out of threads are logged, once each.
var path = require('path');
var Worker = require('worker_threads').Worker;
var Class = require('pixl-class');

var PasswordPool = module.exports = Class.create({

	// the file the threads run
	workerFile: path.join( __dirname, 'password-worker.js' ),

	__construct: function(size, queue_limit, key_limit, log) {
		this.queueLimit = queue_limit;
		this.keyLimit = key_limit;
		// log(message): logs threads that stop, and the pool running out of them
		this.log = log || function() {};
		// threads, the idle ones, checks waiting for a thread, and checks in the pool by key
		this.workers = [];
		this.idle = [];
		this.queue = [];
		this.keys = new Map();
		this.closed = false;
		for (var idx = 0; idx < size; idx++) this.addWorker();
	},

	compare: function(key, input, hash, callback) {
		// compare input with a bcrypt hash: callback(err, matches)
		this.run( key, { input: input, hash: hash }, callback );
	},

	hash: function(key, input, callback) {
		// hash input with bcrypt: callback(err, hash)
		this.run( key, { input: input }, callback );
	},

	run: function(key, task, callback) {
		var count = this.keys.get(key) || 0;
		if (this.closed || !this.workers.length || (count >= this.keyLimit) || (!this.idle.length && (this.queue.length >= this.queueLimit))) {
			return setImmediate( callback, PasswordPool.BUSY );
		}
		this.keys.set( key, count + 1 );
		task.key = key;
		task.callback = callback;
		this.queue.push( task );
		this.next();
	},

	next: function() {
		// hand waiting checks to idle threads
		while (this.idle.length && this.queue.length) {
			var worker = this.idle.pop();
			var task = worker.task = this.queue.shift();
			worker.postMessage({ input: task.input, hash: task.hash });
		}
	},

	finish: function(task, err, result) {
		var count = this.keys.get(task.key) - 1;
		if (count) this.keys.set( task.key, count );
		else this.keys.delete( task.key );
		task.callback( err, result );
	},

	addWorker: function() {
		var self = this;
		var worker = new Worker( this.workerFile );
		// the threads do not keep the process running
		worker.unref();
		worker.on('message', function(answer) {
			// the thread has loaded its file (it is online even when the file is missing)
			if (answer.ready) {
				worker.started = true;
				return;
			}
			var task = worker.task;
			worker.task = null;
			self.idle.push( worker );
			self.finish( task, answer.error || null, answer.result );
			self.next();
		} );
		// an uncaught error ends the thread, which is handled and logged on exit
		worker.on('error', function(err) { worker.error = err; } );
		worker.on('exit', function(code) {
			self.workers.splice( self.workers.indexOf(worker), 1 );
			if (self.idle.indexOf(worker) > -1) self.idle.splice( self.idle.indexOf(worker), 1 );
			// a thread that stops after it started is replaced, one that cannot start is not
			if (!self.closed) {
				var reason = worker.error ? String(worker.error.message || worker.error) : ("exit code " + code);
				if (worker.started) {
					self.log( "Password thread stopped, starting a new one: " + reason );
					self.addWorker();
				}
				else self.log( "Password thread could not start: " + reason );
			}
			if (worker.task) self.finish( worker.task, "Password thread stopped" );
			if (!self.workers.length) {
				if (!self.closed) self.log( "No password threads left: password checks are refused until the server restarts" );
				self.failQueue();
			}
			self.next();
		} );
		this.workers.push( worker );
		this.idle.push( worker );
	},

	failQueue: function() {
		// refuse all waiting checks
		var queue = this.queue;
		this.queue = [];
		queue.forEach( function(task) { this.finish( task, PasswordPool.BUSY ); }, this );
	},

	shutdown: function() {
		// refuse waiting checks and stop the threads (checks in progress are refused as they stop)
		this.closed = true;
		this.failQueue();
		this.workers.forEach( function(worker) { worker.terminate(); } );
	}

});

PasswordPool.BUSY = "busy";
