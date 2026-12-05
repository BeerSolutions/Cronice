// Password hashing thread of the password pool (see password-pool.js): runs the slow
// bcrypt work of password checks, so that it never blocks the event loop of the server.
var parentPort = require('worker_threads').parentPort;
var bcrypt = require('bcryptjs');

parentPort.on('message', function(task) {
	// task.hash set: compare task.input with it, otherwise hash task.input
	var answer;
	try {
		answer = { result: task.hash ? bcrypt.compareSync(task.input, task.hash) : bcrypt.hashSync(task.input) };
	}
	catch (err) {
		// some bcrypt implementations throw a bare string, not an Error
		answer = { error: String(err.message || err) };
	}
	parentPort.postMessage( answer );
} );

// the thread has started (a thread whose file cannot be loaded never gets here)
parentPort.postMessage({ ready: true });
