// Cronicle Server Queue Layer
// Copyright (c) 2015 Joseph Huckaby
// Released under the MIT License

// Note: Special queue task properties are 'action' and 'when'.
// These are meta properties, and are DELETED when the task is executed.

var fs = require("fs");
var async = require('async');
var Class = require("pixl-class");
var Tools = require("pixl-tools");
var glob = Tools.glob;

module.exports = Class.create({
	
	internalQueue: null,
	
	// Methods a queue task may invoke.  The detached job helper reports through
	// queue files, and pending internal tasks are saved there at shutdown.  Any
	// account that can write to queue_dir could name any other method, such as
	// one that signs workload identity tokens or rotates the signing keys.
	queueActions: {
		detachedJobUpdate: true,
		launchLocalJob: true,
		masterSocketEmit: true
	},
	
	setupQueue: function() {
		// setup queue system
		if (!this.internalQueue) {
			this.internalQueue = {};
			
			// check in-memory queue every second
			this.server.on('tick', this.monitorInternalQueue.bind(this));
			
			// check external queue every minute
			this.server.on('minute', this.monitorExternalQueue.bind(this));
		}
	},
	
	monitorInternalQueue: function() {
		// monitor in-memory queue for tasks ready to execute
		// these may be future-scheduled via 'when' property
		// (this is called once per second)
		var now = Tools.timeNow();
		
		// don't run this if shutting down
		if (this.server.shut) return;
		
		for (var key in this.internalQueue) {
			var task = this.internalQueue[key];
			if (!task.when || (now >= task.when)) {
				// invoke method from 'action' property
				this.logDebug(5, "Processing internal queue task", task);
				this.runQueueTask( task );
				delete this.internalQueue[key];
			} // execute
		} // foreach item
	},
	
	enqueueInternal: function(task) {
		// enqueue task into internal queue
		var key = Tools.generateUniqueID(32);
		this.logDebug(9, "Enqueuing internal task: " + key, task);
		this.internalQueue[key] = task;
	},
	
	monitorExternalQueue: function() {
		// monitor queue dir for files (called once per minute)
		var self = this;
		var file_spec = this.server.config.get('queue_dir') + '/*.json';
		
		// don't run this if shutting down
		if (this.server.shut) return;
		
		glob(file_spec, {}, function (err, files) {
			// got task files
			if (files && files.length) {
				async.eachSeries( files, function(file, callback) {
					// foreach task file
					fs.readFile( file, { encoding: 'utf8' }, function(err, data) {
						// delete right away, regardless of outcome
						fs.unlink( file, function(err) {;} );
						
						// parse json
						var task = null;
						try { task = JSON.parse( data ); }
						catch (err) {
							self.logError('queue', "Failed to parse queued JSON file: " + file + ": " + err);
						}
						
						var error = task ? self.checkExternalQueueTask(task) : '';
						if (error) {
							self.logError('queue', "Refused queued task: " + file + ": " + error);
						}
						else if (task) {
							self.logDebug(5, "Processing external queue task: " + file, task);
							
							if (task.when) {
								// task is set for a future time, add to internal memory queue
								self.enqueueInternal(task);
							}
							else {
								// run now, invoke method from 'action' property
								self.runQueueTask( task );
							} // run now
						} // good task
						
						callback();
					} );
				}, 
				function(err) {
					// done with glob eachSeries
					self.logDebug(9, "No more queue files to process");
				} );
			} // got files
		} ); // glob
	},
	
	checkExternalQueueTask: function(task) {
		// Returns an error message for a queue file that must not run, or ''.
		if (!task || (typeof(task) != 'object') || Array.isArray(task)) return "Task is not an object";
		var action = task.action;
		if ((typeof(action) != 'string') || !Object.prototype.hasOwnProperty.call(this.queueActions, action)) {
			// the value may not even convert to a string
			return "Unsupported action: " + ((typeof(action) == 'string') ? action : typeof(action));
		}
		// The master signs tokens for pending jobs from their queued properties,
		// so a job with an identity is only accepted from the daemon's own memory.
		if ((action == 'launchLocalJob') && task.identity) {
			return "A queued job with a workload identity cannot be launched from a file";
		}
		// The daemon writes these as a number and a job ID.  Other values may not even
		// convert to a string, and would throw where nothing catches them.
		if (task.when && (typeof(task.when) != 'number')) return "Malformed property: when";
		if ((action != 'masterSocketEmit') && !((typeof(task.id) == 'string') && task.id.match(/^\w+$/))) {
			return "Malformed property: id";
		}
		return '';
	},
	
	runQueueTask: function(task) {
		// invoke the method named by the task's 'action' property
		var action = task.action;
		delete task.action;
		delete task.when;
		
		if ((typeof(action) == 'string') && Object.prototype.hasOwnProperty.call(this.queueActions, action)) {
			this[action](task);
		}
		else {
			this.logError('queue', "Unsupported action: " + action, task);
		}
	},
	
	enqueueExternal: function(task, callback) {
		// enqueue a task for later (up to 1 minute delay)
		// these may be future-scheduled via 'when' property
		var self = this;
		var task_file = this.server.config.get('queue_dir') + '/' + Tools.generateUniqueID(32) + '.json';
		var temp_file = task_file + '.tmp';
		
		this.logDebug(9, "Enqueuing external task", task);
		
		fs.writeFile( temp_file, JSON.stringify(task), function(err) {
			if (err) {
				self.logError('queue', "Failed to write queue file: " + temp_file + ": " + err);
				if (callback) callback();
				return;
			}
			
			fs.rename( temp_file, task_file, function(err) {
				if (err) {
					self.logError('queue', "Failed to rename queue file: " + temp_file + ": " + task_file + ": " + err);
					if (callback) callback();
					return;
				}
				
				if (callback) callback();
			} ); // rename
		} ); // writeFile
	},
	
	shutdownQueue: function() {
		// shut down queues
		// move internal pending queue items to external queue
		// to be picked up on next startup
		var self = this;
		
		if (this.internalQueue) {
			for (var key in this.internalQueue) {
				var task = this.internalQueue[key];
				if ((task.action == 'launchLocalJob') && task.identity) {
					// see checkExternalQueueTask: its token would not survive the restart either
					this.logError('queue', "Dropping pending job with a workload identity at shutdown: " + task.id);
					continue;
				}
				this.enqueueExternal( task );
			}
			this.internalQueue = null;
		}
	}
	
});
