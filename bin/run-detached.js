#!/usr/bin/env node

// Detached Plugin Runner for Cronicle
// Copyright (c) 2015 - 2017 Joseph Huckaby
// Released under the MIT License

var fs = require('fs');
var os = require('os');
var cp = require('child_process');
var path = require('path');
var sqparse = require('shell-quote').parse;
var JSONStream = require('pixl-json-stream');
var Tools = require('pixl-tools');
var ProcessGroup = require('../lib/process-group.js');

var args = process.argv.slice(-2);
if (!args[1] || !args[1].match(/\.json$/)) {
	throw new Error("Usage: ./run-detached.js detached /PATH/TO/JSON/FILE.json");
}

// whether we lead our process group, as Cronicle starts us
var leads_group = ProcessGroup.leadsGroup();

var job_file = args[1];
var job_data = require( job_file );
var job = job_data.job;
var child_opts = job_data.child_opts;
fs.unlink( job_file, function(err) {;} );

var child_cmd = job.command;
var child_args = [];

// if command has cli args, parse using shell-quote
if (child_cmd.match(/\s+(.+)$/)) {
	var cargs_raw = RegExp.$1;
	child_cmd = child_cmd.replace(/\s+(.+)$/, '');
	child_args = sqparse( cargs_raw, child_opts.env );
}

// The helper owns queue access, while the plugin keeps its configured identity,
// working directory and environment.  Open stderr's log before dropping identity.
child_opts.stdio = ['pipe', 'pipe', fs.openSync(job.log_file, 'a')];
var child = cp.spawn( child_cmd, child_args, child_opts );

var updates = { detached_pid: child.pid };
var kill_timer = null;
var update_timer = null;
var plugin_exited = false;
var group_termed = false;
var group_deadline = false;
var group_timer = null;

var cstream = new JSONStream( child.stdout, child.stdin );
cstream.recordRegExp = /^\s*\{.+\}\s*$/;

cstream.on('json', function(data) {
	// received JSON data from child
	// store in object and send to Cronicle on exit
	for (var key in data) {
		// 'when' schedules a queue file for later (see lib/queue.js), which only Cronicle
		// decides: a plugin could delay the end of its job forever, or have it refused
		if (key == 'when') continue;
		updates[key] = data[key];
	}
} );

cstream.on('text', function(line) {
	// received non-json text from child, just log it
	fs.appendFileSync(job.log_file, line);
} );

cstream.on('error', function(err, text) {
	// Probably a JSON parse error (child emitting garbage)
	if (text) fs.appendFileSync(job.log_file, text + "\n");
} );

child.on('error', function (err) {
	// child error
	updates = {};
	if (kill_timer) clearTimeout(kill_timer);
	if (update_timer) clearTimeout(update_timer);
	
	var queue_file = job.queue_dir + '/' + job.id + '-' + Date.now() + '.json';
	fs.writeFileSync( queue_file + '.tmp', JSON.stringify({
		action: "detachedJobUpdate",
		id: job.id,
		complete: 1,
		code: 1,
		description: "Script failed: " + Tools.getErrorDescription(err)
	}) );
	fs.renameSync( queue_file + '.tmp', queue_file );
} );

child.on('exit', function (code, signal) {
	// child exited
	plugin_exited = true;
	if (update_timer) clearTimeout(update_timer);
	
	code = (code || signal || 0);
	if (code && !updates.code) {
		updates.code = code;
		updates.description = "Plugin exited with code: " + code;
	}
	
	updates.action = "detachedJobUpdate";
	updates.id = job.id;
	updates.complete = 1;
	
	end_job();
} );

// The job ends when the plugin has exited.  After a signal, while we lead the group, it
// ends once every other process in the group has exited too, or when the kill timer has
// come, which ends them with SIGKILL.  So nothing the job started outlives it, even when
// a signal was sent to our PID alone.
var end_job = function() {
	if (group_timer) clearTimeout(group_timer);
	
	// without /proc we cannot tell whether others are left, so end the group right away
	var members = (kill_timer && leads_group) ? ProcessGroup.countMembers( process.pid, process.pid ) : { live: 0 };
	var others = !members || (members.live > 0);
	if (others && members && !group_deadline) {
		// the rest of the group gets SIGTERM once, after the plugin, unless it got it already
		if (!group_termed) {
			group_termed = true;
			process.kill( -process.pid, 'SIGTERM' );
		}
		group_timer = setTimeout( end_job, 250 );
		return;
	}
	if (kill_timer) clearTimeout(kill_timer);
	
	updates.time_end = Tools.timeNow();
	
	// write file atomically, just in case
	var queue_file = job.queue_dir + '/' + job.id + '-complete.json';
	fs.writeFileSync( queue_file + '.tmp', JSON.stringify(updates) );
	fs.renameSync( queue_file + '.tmp', queue_file );
	
	// a group SIGKILL ends us as well
	if (others) process.kill( -process.pid, 'SIGKILL' );
};

// silence EPIPE errors on child STDIN
child.stdin.on('error', function(err) {
	// ignore
} );

// send initial job + params
cstream.write( job );

// we're done writing to the child -- don't hold open its stdin
child.stdin.end();

// send updates every N seconds, if the child sent us anything (i.e. progress updates)
// randomize interval so we don't bash the queue dir when multiple detached jobs are running
update_timer = setInterval( function() {
	if (Tools.numKeys(updates) && !updates.complete) {
		
		updates.action = "detachedJobUpdate";
		updates.id = job.id;
		updates.in_progress = 1;
		
		// write file atomically, just in case
		var queue_file = job.queue_dir + '/' + job.id + '-' + Date.now() + '.json';
		fs.writeFileSync( queue_file + '.tmp', JSON.stringify(updates) );
		fs.renameSync( queue_file + '.tmp', queue_file );
		
		updates = {};
	}
}, 30000 + Math.floor( Math.random() * 25000 ) );

// Handle termination (server shutdown or job aborted)
process.on('SIGTERM', function() { 
	// Already terminating: this SIGTERM went to our whole group, from the plugin passing ours
	// on (as the Shell Script Plugin does) or from end_job.  So the rest of the group got it.
	if (kill_timer) { group_termed = true; return; }
	
	// console.log("Caught SIGTERM, killing child: " + child.pid);
	if (update_timer) clearTimeout(update_timer);
	
	kill_timer = setTimeout( function() {
		// processes didn't die, kill with prejudice: the plugin, and once it has
		// exited, the rest of the group we lead (see end_job)
		// console.log("Child did not exit, killing harder: " + child.pid);
		group_deadline = true;
		if (plugin_exited) end_job();
		else child.kill('SIGKILL');
	}, 9 * 1000 );
	
	// Try killing nicely first: the plugin alone, as in Cronicle v1, so a plugin that passes
	// the signal on to the processes it started does not double it.  Those left when the
	// plugin has exited get it then (see end_job).
	child.kill('SIGTERM');
} );
