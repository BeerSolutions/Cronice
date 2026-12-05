// Pool of threads for the slow bcrypt work of password checks (password-worker.js), so that it
// never blocks the event loop of the server, behind a bounded queue.  A check is refused at once,
// with the error "busy", when the queue is full or when its key (a username) already has as many
// checks in the pool as one key may have, so that a flood aimed at a few usernames cannot take
// all of the pool.  A thread that stops is replaced, and one that cannot start is started again
// after a delay.  Threads that stop and the pool running out of threads are logged, once each.
var path = require('path');
var Worker = require('worker_threads').Worker;
var Class = require('pixl-class');

var PasswordPool = module.exports = Class.create({

	// the file the threads run
	workerFile: path.join( __dirname, 'password-worker.js' ),

	// A thread that cannot start is started again after a delay rather than at once, so that a cause
	// that lasts (a file missing from the install) cannot make a loop of new threads, while one that
	// passes (a short lack of memory or file handles) does not leave the pool short of threads until
	// the server restarts.  The delay starts at a minute, long next to the tens of ms a thread takes
	// to start, and doubles with each failed start of the same thread up to ten minutes: a cause that
	// lasts then writes one log line per thread every ten minutes, and the pool comes back on its
	// own at most ten minutes after the cause is gone.
	retryDelay: 60 * 1000,
	retryDelayMax: 10 * 60 * 1000,

	// A thread that stops within this many ms of its start counts as one that could not start, so a
	// thread that dies right after it loads is not replaced in a loop either.  A thread starts in
	// tens of ms, and then only waits for checks, whose errors it catches.
	startTime: 10 * 1000,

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
		// timers of threads to start again, and whether the pool running out of threads was logged
		// since a thread last stopped after it ran (so it is logged once, not after each failed start)
		this.retries = new Set();
		this.emptyLogged = false;
		this.closed = false;
		for (var idx = 0; idx < size; idx++) this.addWorker();
		// every thread refused at once
		this.logEmpty();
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

	addWorker: function(failures) {
		// failures: how many times in a row this thread could not start before
		var self = this;
		var worker;
		try { worker = new Worker( this.workerFile ); }
		catch (err) {
			// the system refused the thread (ERR_WORKER_INIT_FAILED when it is short of threads or memory):
			// this is thrown rather than sent as an error event, and would end the server when it comes
			// from the timer of a delayed start or from replacing a thread that stopped
			return this.retryWorker( (failures || 0) + 1, String(err.message || err) );
		}
		// the threads do not keep the process running
		worker.unref();
		worker.failures = failures || 0;
		worker.created = Date.now();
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
			// a thread that stops after it ran is replaced at once, one that could not start (or stopped
			// right after it started) is started again after a delay
			if (!self.closed) {
				var reason = worker.error ? String(worker.error.message || worker.error) : ("exit code " + code);
				if (worker.started && (Date.now() - worker.created >= self.startTime)) {
					self.log( "Password thread stopped, starting a new one: " + reason );
					self.emptyLogged = false;
					self.addWorker();
				}
				else self.retryWorker( worker.failures + 1, reason );
			}
			if (worker.task) self.finish( worker.task, "Password thread stopped" );
			if (!self.workers.length) {
				self.logEmpty();
				self.failQueue();
			}
			self.next();
		} );
		this.workers.push( worker );
		this.idle.push( worker );
	},

	retryWorker: function(failures, reason) {
		// start again, after a delay, a thread that could not start (the delay doubles with each failure)
		var self = this;
		var delay = Math.min( this.retryDelay * Math.pow(2, failures - 1), this.retryDelayMax );
		this.log( "Password thread could not start, trying again in " + (delay / 1000) + " s: " + reason );
		var timer = setTimeout( function() {
			self.retries.delete( timer );
			self.addWorker( failures );
		}, delay );
		timer.unref();
		this.retries.add( timer );
	},

	logEmpty: function() {
		// log the pool running out of threads, once until a thread that ran stops again
		if (!this.workers.length && !this.closed && !this.emptyLogged) {
			this.log( "No password threads left: password checks are refused until a thread starts again" );
			this.emptyLogged = true;
		}
	},

	failQueue: function() {
		// refuse all waiting checks
		var queue = this.queue;
		this.queue = [];
		queue.forEach( function(task) { this.finish( task, PasswordPool.BUSY ); }, this );
	},

	shutdown: function() {
		// refuse waiting checks, stop the threads (checks in progress are refused as they stop) and
		// start none again
		this.closed = true;
		this.retries.forEach( function(timer) { clearTimeout( timer ); } );
		this.retries.clear();
		this.failQueue();
		this.workers.forEach( function(worker) { worker.terminate(); } );
	}

});

PasswordPool.BUSY = "busy";
