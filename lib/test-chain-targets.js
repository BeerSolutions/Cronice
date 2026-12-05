// Chain reaction target and Plugin parameter tests.  A chain reaction runs its target,
// so a user who is not an administrator may only set an Event they could run themselves
// as a new target, and never one with a workload identity.  These use the in-memory
// fixture of test-chain.js, with the real API, scheduler and job methods.

var assert = require('assert');
var fixture = require('./test-chain.js').fixture;

function copy(value) {
	return JSON.parse(JSON.stringify(value));
}

function addIdentityTarget(f) {
	// only the presence of an identity matters for these checks
	f.records['global/schedule'].push(Object.assign(copy(f.base), {
		id: 'idtarget', title: 'Identity Target', identity: { provider: 'gcp', audience: 'https://example.com/aud' }
	}));
}

module.exports = function testChainTargetPrivileges(test) {
	async function run() {
		for (var kind of ['user', 'key']) {
			// Without run_events, an Event cannot become a chain target of a new Event.
			var f = fixture(kind, { run_events: 0 });
			var denied = await f.call('create_event', Object.assign(copy(f.base), { chain: 'target' }));
			test.ok(denied.code != 0 && /run_events/.test(denied.description), kind + ': chain needs run_events: ' + denied.description);
			denied = await f.call('create_event', Object.assign(copy(f.base), { update_event: { chain_error: 'target' } }));
			test.ok(denied.code != 0, kind + ': chain of a saved update_event needs run_events');
			assert.strictEqual((await f.call('create_event', copy(f.base))).code, 0);

			// With run_events, ordinary targets are allowed, but not targets with an identity
			// or ones that do not exist, in the Event or in its saved update_event.
			var f = fixture(kind, {});
			addIdentityTarget(f);
			var created = await f.call('create_event', Object.assign(copy(f.base), { chain: 'target', chain_admin: { chain: 'target' } }));
			assert.strictEqual(created.code, 0);
			test.ok(!('chain_admin' in f.event(created.id)), kind + ': a chain set by a non-admin is not approved, whatever the client sends');
			for (var updates of [{ chain: 'idtarget' }, { chain_error: 'idtarget' }, { update_event: { chain: 'idtarget' } }]) {
				var rejected = await f.call('update_event', Object.assign({ id: created.id }, updates));
				test.ok(rejected.code != 0 && /workload identity/.test(rejected.description), kind + ': identity target refused: ' + JSON.stringify(updates));
				rejected = await f.call('create_event', Object.assign(copy(f.base), updates));
				test.ok(rejected.code != 0, kind + ': identity target refused on create: ' + JSON.stringify(updates));
			}
			test.ok(f.event(created.id).chain == 'target', kind + ': refused updates leave the chain unchanged');
			rejected = await f.call('update_event', { id: created.id, chain_error: 'missing' });
			test.ok(rejected.code != 0 && /not found/.test(rejected.description), kind + ': missing target refused: ' + rejected.description);

			// Administrators may chain to any Event, and the targets they set are approved,
			// each on its own.
			f.user.privileges.admin = 1;
			var admin_created = await f.call('create_event', Object.assign(copy(f.base), { chain: 'idtarget', chain_error: 'missing' }));
			assert.strictEqual(admin_created.code, 0);
			var id = admin_created.id;
			var approved = function() { return JSON.stringify(f.event(id).chain_admin); };
			test.ok(approved() == '{"chain":"idtarget","chain_error":"missing"}', kind + ': targets set by an administrator are approved: ' + approved());

			// A non-admin may resend the targets that are set, as the event editor does.
			f.user.privileges.admin = 0;
			var resent = await f.call('update_event', Object.assign(copy(f.event(id)), { title: 'Edited', chain_admin: {} }));
			test.ok(resent.code == 0, kind + ': unchanged targets may be resent: ' + resent.description);
			test.ok(approved() == '{"chain":"idtarget","chain_error":"missing"}' && f.event(id).title == 'Edited', kind + ': resending keeps the approvals: ' + approved());
			// A new target from a non-admin is not approved, and leaves the other one approved.
			assert.strictEqual((await f.call('update_event', { id: id, chain_error: 'target' })).code, 0);
			test.ok(f.event(id).chain_admin.chain === 'idtarget', kind + ': a non-admin chain_error keeps the approved chain: ' + approved());

			// Saving the Event for another reason does not approve a target that someone else set,
			// but setting it does, and clearing a target drops its approval.
			f.user.privileges.admin = 1;
			assert.strictEqual((await f.call('update_event', Object.assign(copy(f.event(id)), { title: 'Saved by admin' }))).code, 0);
			test.ok(f.event(id).chain_admin.chain_error === 'missing', kind + ': an administrator resending a target does not approve it: ' + approved());
			assert.strictEqual((await f.call('update_event', { id: id, chain_error: '' })).code, 0);
			assert.strictEqual((await f.call('update_event', { id: id, chain_error: 'target' })).code, 0);
			test.ok(f.event(id).chain_admin.chain_error === 'target', kind + ': an administrator setting a target approves it: ' + approved());
			assert.strictEqual((await f.call('update_event', { id: id, chain: '' })).code, 0);
			test.ok(approved() == '{"chain_error":"target"}', kind + ': clearing a target drops its approval: ' + approved());
		}

		// At the start of a chain reaction, an Event with an identity runs only as a chain
		// or error chain that an administrator set on the source Event, and that is still set.
		var f = fixture('user', { admin: 1 });
		addIdentityTarget(f);
		var started = [];
		f.app.launchOrQueueJob = function(job, callback) { started.push(job); callback(null, [job]); };
		var source = function(id, props) {
			f.records['global/schedule'].push(Object.assign(copy(f.base), { id: id }, props));
			return { id: 'j' + id, event: id, event_title: 'Source', code: 0 };
		};
		var chain = function(job, target_id) {
			var count = started.length;
			var warnings = f.warnings.length;
			f.app.chainReaction(job, target_id);
			return { started: started.length > count, blocked: f.warnings.slice(warnings).some(function(msg) { return /Blocked chain reaction into an event with a workload identity/.test(msg); }) };
		};
		var result = chain(source('byadmin', { chain: 'idtarget', chain_admin: { chain: 'idtarget' } }), 'idtarget');
		test.ok(result.started && !result.blocked, 'Chain set by an administrator starts an identity target');
		result = chain(source('byadminerr', { chain_error: 'idtarget', chain_admin: { chain_error: 'idtarget' } }), 'idtarget');
		test.ok(result.started, 'Error chain set by an administrator starts an identity target');
		result = chain(source('otherkey', { chain: 'idtarget', chain_error: 'target', chain_admin: { chain_error: 'idtarget' } }), 'idtarget');
		test.ok(!result.started && result.blocked, 'Approval of one key does not cover the other one');
		result = chain(source('byuser', { chain: 'idtarget', chain_admin: { chain: 'target' } }), 'idtarget');
		test.ok(!result.started && result.blocked, 'Target that got an identity after a non-admin set the chain is blocked');
		result = chain(source('legacy', { chain: 'idtarget' }), 'idtarget');
		test.ok(!result.started && result.blocked, 'Chain saved before approvals existed is blocked for an identity target');
		result = chain(source('dynamic', { chain: 'target', chain_admin: { chain: 'target' } }), 'idtarget');
		test.ok(!result.started && result.blocked, 'Identity target named only in job output is blocked');
		result = chain(source('stale', { chain: 'target', chain_admin: { chain: 'idtarget' } }), 'idtarget');
		test.ok(!result.started && result.blocked, 'Approved target that is no longer the chain is blocked');
		result = chain(source('plain', { chain: 'target' }), 'target');
		test.ok(result.started && !result.blocked, 'Chain of a non-admin into an Event without an identity starts');

		// A job cannot approve a chain that it sets on its Event through update_event.
		var job = { id: 'jupdate', update_event: { chain: 'idtarget', chain_admin: { chain: 'idtarget' }, title: 'From job' } };
		f.app.protectJobChains(job);
		test.ok(!('chain_admin' in job.update_event) && (job.update_event.chain == 'idtarget'), 'update_event cannot approve a chain');

		// Plugin params that the Plugin does not define never reach the job, whether
		// they come from run_event or from the chain_params of a source job.
		var f = fixture('user', {});
		f.records['global/schedule'].push(Object.assign(copy(f.base), { id: 'runme' }));
		assert.strictEqual((await f.call('run_event', { id: 'runme', 'params/path': '/tmp/evil', params: { ld_preload: '/tmp/evil.so' } })).code, 0);
		var launched = f.launches[f.launches.length - 1];
		test.ok(!('path' in launched.params) && !('ld_preload' in launched.params), 'run_event drops params the Plugin does not define: ' + JSON.stringify(launched.params));
		f.app.chainReaction({ id: 'jsrc', event: 'runme', event_title: 'Source', code: 0, chain_params: { path: '/tmp/evil', script: 'echo chained' } }, 'target');
		launched = f.launches[f.launches.length - 1];
		test.ok(launched.event == 'target' && !('path' in launched.params) && launched.params.script == 'echo chained', 'chain_params drop params the Plugin does not define: ' + JSON.stringify(launched.params));
	}

	run().then(function() { test.done(); }, function(err) {
		test.ok(false, err.stack || String(err));
		test.done();
	});
};
