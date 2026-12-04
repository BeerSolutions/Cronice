// Process group helpers, shared by the daemon, the detached job runner and the Shell
// Script Plugin.  A job's processes form one group, led by the Plugin or the runner.

var fs = require('fs');

// The fields of /proc/PID/stat that follow the command name (state, parent PID, process
// group and so on).  The name is in parentheses, and may contain spaces and parentheses.
var statFields = function(stat) {
	return stat.substring( stat.lastIndexOf(')') + 2 ).split(' ');
};

// Whether the calling process leads its process group: a group with its PID exists only then.
exports.leadsGroup = function() {
	try { process.kill( -process.pid, 0 ); return true; }
	catch (err) { return false; }
};

// The process group of a process, as Linux shows it in /proc.  Returns null without /proc.
exports.groupOf = function(pid) {
	try { return parseInt( statFields( fs.readFileSync('/proc/' + pid + '/stat', 'utf8') )[2], 10 ) || null; }
	catch (err) { return null; }
};

// Counts the members of a process group that Linux shows in /proc: those still running
// and those that have exited but were not reaped yet (zombies), such as orphans with
// Cronicle as PID 1 in a container without an init.  The process except_pid is found
// but not counted.  Returns null if no member is found at all, so without /proc (as on
// macOS) or with the group in another PID namespace.
exports.countMembers = function(pgid, except_pid) {
	var found = false;
	var counts = { live: 0, zombies: 0 };
	var pids = [];
	try { pids = fs.readdirSync('/proc'); } catch (err) {;}

	for (var idx = 0, len = pids.length; idx < len; idx++) {
		if (!pids[idx].match(/^\d+$/)) continue;
		var stat = '';
		try { stat = fs.readFileSync( '/proc/' + pids[idx] + '/stat', 'utf8' ); } catch (err) { continue; }

		var fields = statFields( stat );
		if (fields[2] != pgid) continue;

		found = true;
		if (pids[idx] == except_pid) continue;
		if (fields[0] == 'Z') counts.zombies++;
		else counts.live++;
	}

	return found ? counts : null;
};

// The time a process started, in clock ticks since boot, as Linux shows it in /proc.  It
// does not change when the process runs another program, and a later process with the
// same PID has a later one.  Returns null without /proc, or if the process is gone.
exports.startTimeOf = function(pid) {
	try { return statFields( fs.readFileSync('/proc/' + pid + '/stat', 'utf8') )[19] || null; }
	catch (err) { return null; }
};
