#!/usr/bin/env node

// Shell Script Runner for Cronicle
// Invoked via the 'Shell Script' Plugin
// Copyright (c) 2015 Joseph Huckaby
// Released under the MIT License

var fs = require('fs');
var os = require('os');
var cp = require('child_process');
var path = require('path');
var JSONStream = require('pixl-json-stream');
var Tools = require('pixl-tools');
var ProcessGroup = require('../lib/process-group.js');

// whether we lead our process group, as Cronicle starts us for a job that is not detached
var leads_group = ProcessGroup.leadsGroup();

// The process group we pass SIGTERM on to: ours when we lead it, or else that of our parent
// when we are in it, as the detached job runner starts us.  Cronicle and the runner signal
// only us.  Without /proc we cannot tell the runner's group, and signal just the script.
var term_group = leads_group ? process.pid : ((ProcessGroup.groupOf(process.pid) == process.ppid) ? process.ppid : 0);

// setup stdin / stdout streams 
process.stdin.setEncoding('utf8');
process.stdout.setEncoding('utf8');

var stream = new JSONStream( process.stdin, process.stdout );
stream.on('json', function(job) {
	// got job from parent
	// The script goes to a new directory that only the job's user can enter (mkdtemp
	// creates it with mode 0700 and a random name), so other accounts can neither read
	// the script nor plant a file or symlink in its place.
	var script_dir = fs.mkdtempSync( path.join( os.tmpdir(), 'cronicle-script-' ) );
	var script_file = path.join( script_dir, 'script.sh' );
	fs.writeFileSync( script_file, job.params.script, { mode: 0o700, flag: 'wx' } );
	
	var remove_script = function() {
		// synchronous, as a group SIGKILL may end us right after (see end_job)
		try { fs.rmSync( script_dir, { recursive: true, force: true } ); }
		catch (err) {;}
	};
	
	// the script stays in our process group, which Cronicle signals as a whole on abort
	var child = cp.spawn( script_file, [], { 
		stdio: ['pipe', 'pipe', 'pipe'] 
	} );
	
	var kill_job = function(signal) {
		// signal the whole group when we lead it (as under Cronicle), so the children
		// the script started are reached too, otherwise just the script
		try {
			if (leads_group) process.kill( -process.pid, signal );
			else child.kill( signal );
		}
		catch (err) {;}
	};
	
	var kill_timer = null;
	var group_deadline = false;
	var group_timer = null;
	var completion = null;
	var stderr_buffer = '';
	var sent_html = false;
	
	var cstream = new JSONStream( child.stdout, child.stdin );
	cstream.recordRegExp = /^\s*\{.+\}\s*$/;
	
	cstream.on('json', function(data) {
		// received JSON data from child, pass along to Cronicle or log
		if (job.params.json) {
			stream.write(data);
			if (data.html) sent_html = true;
		}
		else cstream.emit('text', JSON.stringify(data) + "\n");
	} );
	
	cstream.on('text', function(line) {
		// received non-json text from child
		// look for plain number from 0 to 100, treat as progress update
		if (line.match(/^\s*(\d+)\%\s*$/)) {
			var progress = Math.max( 0, Math.min( 100, parseInt( RegExp.$1 ) ) ) / 100;
			stream.write({
				progress: progress
			});
		}
		else {
			// otherwise just log it
			if (job.params.annotate) {
				var dargs = Tools.getDateArgs( new Date() );
				line = '[' + dargs.yyyy_mm_dd + ' ' + dargs.hh_mi_ss + '] ' + line;
			}
			fs.appendFileSync(job.log_file, line);
		}
	} );
	
	cstream.on('error', function(err, text) {
		// Probably a JSON parse error (child emitting garbage)
		if (text) fs.appendFileSync(job.log_file, text + "\n");
	} );
	
	child.on('error', function (err) {
		// child error
		stream.write({
			complete: 1,
			code: 1,
			description: "Script failed: " + Tools.getErrorDescription(err)
		});
		
		remove_script();
	} );
	
	child.on('exit', function (code, signal) {
		// child exited
		code = (code || signal || 0);
		
		var data = {
			complete: 1,
			code: code,
			description: code ? ("Script exited with code: " + code) : ""
		};
		
		if (stderr_buffer.length && stderr_buffer.match(/\S/)) {
			// generate an HTML report showing the STDERR, but only if the script hasn't already populated the job `html`
			if (!sent_html) data.html = {
				title: "Error Output",
				content: "<pre>" + stderr_buffer.replace(/</g, '&lt;').trim() + "</pre>"
			};
			
			if (code) {
				// possibly augment description with first line of stderr, if not too insane
				var stderr_line = stderr_buffer.trim().split(/\n/).shift();
				if (stderr_line.length < 256) data.description += ": " + stderr_line;
			}
		}
		
		completion = data;
		end_job();
	} ); // exit
	
	// The job ends when the script has exited.  After a signal, while we lead the group, it
	// ends once every other process in the group has exited too, or when the kill timer has
	// come, which ends them with SIGKILL.  So nothing the script started outlives the job,
	// even when a signal was sent to our PID alone.
	var end_job = function() {
		if (group_timer) clearTimeout(group_timer);
		
		// without /proc we cannot tell whether others are left, so end the group right away
		var members = (kill_timer && leads_group) ? ProcessGroup.countMembers( process.pid, process.pid ) : { live: 0 };
		var others = !members || (members.live > 0);
		if (others && members && !group_deadline) {
			group_timer = setTimeout( end_job, 250 );
			return;
		}
		if (kill_timer) clearTimeout(kill_timer);
		
		stream.write(completion);
		remove_script();
		
		// a group SIGKILL ends us as well
		if (others) kill_job('SIGKILL');
	};
	
	// silence EPIPE errors on child STDIN
	child.stdin.on('error', function(err) {
		// ignore
	} );
	
	// track stderr separately for display purposes
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', function(data) {
		// keep first 32K in RAM, but log everything
		if (stderr_buffer.length < 32768) stderr_buffer += data;
		else if (!stderr_buffer.match(/\.\.\.$/)) stderr_buffer += '...';
		
		fs.appendFileSync(job.log_file, data);
	});
	
	// pass job down to child process (harmless for shell, useful for php/perl/node)
	cstream.write( job );
	child.stdin.end();
	
	// Handle shutdown.  Cronicle also kills the group itself, the timer below covers
	// the cases where it cannot, such as an emergency shutdown or a terminal.
	var shutdown = function(signal) { 
		if (kill_timer) return; // already shutting down, or our own signal to the group
		console.log("Caught " + signal + ", killing child: " + child.pid);
		
		kill_timer = setTimeout( function() {
			// processes didn't die, kill with prejudice (a group SIGKILL ends us as well)
			console.log("Processes did not exit, killing harder: " + child.pid);
			group_deadline = true;
			if (completion) end_job();
			else kill_job('SIGKILL');
		}, 9 * 1000 );
		
		// Try killing nicely first: pass TERM on to the whole group (see term_group), so the
		// script and everything it started get it once.  INT and HUP come from a terminal,
		// which signals the whole group itself.  Anywhere else, we signal the script, as in
		// Cronicle v1.
		if (!term_group) kill_job('SIGTERM');
		else if (signal == 'SIGTERM') {
			try { process.kill( -term_group, 'SIGTERM' ); } catch (err) {;}
		}
	};
	[ 'SIGTERM', 'SIGINT', 'SIGHUP' ].forEach( function(signal) {
		process.on( signal, function() { shutdown(signal); } );
	} );
	
} ); // stream
