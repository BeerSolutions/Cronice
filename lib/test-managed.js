// Managed objects tests: an event or category with managed_by changes, and loses or gets
// its marker, only through the API Key that manages that name (or apply_config, for a
// source that no key manages).  Everyone else may only switch it, run it and abort its
// jobs.  Exported as a factory, because these tests need the running unit test server.

var Tools = require('pixl-tools');

var MANAGER = 'terraform';
var TF_KEY = { id: 'unitmgdtf', key: 'unitmgdtfsecret', title: 'Managed TF', active: 1, manages: MANAGER, privileges: { admin: 1 } };
var OTHER_ADMIN_KEY = { id: 'unitmgdadmin', key: 'unitmgdadminsecret', title: 'Managed Admin', active: 1, privileges: { admin: 1 } };
var OTHER_MANAGER_KEY = { id: 'unitmgdother', key: 'unitmgdothersecret', title: 'Managed Other', active: 1, manages: 'other-tool', privileges: { admin: 1 } };
var EDIT_KEY = { id: 'unitmgdedit', key: 'unitmgdeditsecret', title: 'Managed Edit', active: 1,
	privileges: { create_events: 1, edit_events: 1, delete_events: 1, run_events: 1, abort_events: 1 } };
var KEYS = [ TF_KEY, OTHER_ADMIN_KEY, OTHER_MANAGER_KEY, EDIT_KEY ];

var PLUGIN = { id: 'unitmgdplug', title: 'Managed Plugin', enabled: 1, command: 'bin/shell-plugin.js', uid: '4244',
	params: [ { id: 'script', type: 'textarea', title: 'Script', value: '' } ] };

// a user who edits events in the Category of the managed objects only
var USER = { username: 'unitmgduser', password: 'unitmgdpw', full_name: 'Managed User', email: 'managed@example.com', active: 1,
	privileges: { edit_events: 1, delete_events: 1, cat_limit: 1, cat_unitmgdcat: 1 } };

var EVENT = { id: 'unitmgdevent', title: 'Managed Event', enabled: 1, category: 'unitmgdcat', target: 'maingrp',
	plugin: 'unitmgdplug', params: { script: "#!/bin/sh\necho managed\n" }, timing: false };

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

	var api = function(name, params, callback) {
		// with an API Key from params.api_key, the session in params.session_id, or the
		// session of the administrator
		var c = ctx();
		params = Tools.copyHash(params, true);
		if (!params.api_key && !params.session_id) params.session_id = c.session_id;
		c.request.json( c.api_url + '/' + ((name.indexOf('/') >= 0) ? name : 'app/' + name), params, function(err, resp, data) {
			callback( err, data || {} );
		} );
	};

	var find = function(list, id, callback) {
		ctx().storage.listFind( 'global/' + list, { id: id }, function(err, item) { callback(item || null); } );
	};

	var runCases = function(test, cases, callback) {
		// each case: { name, params, denied (RegExp, or none when allowed) }
		var next = function(idx) {
			if (idx >= cases.length) return callback();
			var item = cases[idx];
			api( item.name, item.params, function(err, data) {
				var label = item.name + " " + JSON.stringify(item.params).replace(/"api_key":"(\w+?)secret"/, '"key":"$1"');
				if (item.denied) test.ok( !!data.code && item.denied.test('' + data.description), label + " refused: " + data.description );
				else test.ok( data.code == 0, label + " allowed: " + (data.description || 'ok') );
				next(idx + 1);
			} );
		};
		next(0);
	};

	return [

		function testManagedSetup(test) {
			// a plugin and the API Keys, then the rules for manages on API Keys
			var c = ctx();
			var items = [ ['global/plugins', PLUGIN] ].concat( KEYS.map( function(key) { return ['global/api_keys', key]; } ) );
			var next = function() {
				var item = items.shift();
				if (!item) return keys();
				c.storage.listUnshift( item[0], Tools.copyHash(item[1], true), function(err) {
					test.ok( !err, "Created " + item[1].id );
					next();
				} );
			};
			var keys = function() {
				runCases( test, [
					{ name: 'update_api_key', params: { id: OTHER_ADMIN_KEY.id, manages: 'no spaces' }, denied: /Malformed manages parameter/ },
					{ name: 'update_api_key', params: { id: OTHER_ADMIN_KEY.id, manages: { test: 1 } }, denied: /manages/ },
					// the key itself keeps its name
					{ name: 'update_api_key', params: { id: TF_KEY.id, manages: MANAGER, title: TF_KEY.title } }
				], test.done.bind(test) );
			};
			next();
		},

		function testManagedCreate(test) {
			// the manager's key creates managed objects, nobody else marks them
			runCases( test, [
				{ name: 'create_category', params: { id: 'unitmgdcat', title: 'Managed Category', max_children: 0, enabled: 1, managed_by: MANAGER, api_key: OTHER_ADMIN_KEY.key }, denied: /Only the API Key that manages 'terraform'/ },
				{ name: 'create_category', params: { id: 'unitmgdcat', title: 'Managed Category', max_children: 0, enabled: 1, managed_by: MANAGER }, denied: /Only the API Key that manages 'terraform'/ },
				{ name: 'create_category', params: { id: 'unitmgdcat', title: 'Managed Category', max_children: 0, enabled: 1, managed_by: MANAGER, api_key: OTHER_MANAGER_KEY.key }, denied: /manages 'other-tool', not 'terraform'/ },
				{ name: 'create_category', params: { id: 'unitmgdcat', title: 'Managed Category', max_children: 0, enabled: 1, managed_by: MANAGER, api_key: TF_KEY.key } },
				{ name: 'create_event', params: Tools.mergeHashes( EVENT, { managed_by: MANAGER, api_key: EDIT_KEY.key } ), denied: /Only the API Key that manages 'terraform'/ },
				{ name: 'create_event', params: Tools.mergeHashes( EVENT, { managed_by: MANAGER, api_key: TF_KEY.key } ) }
			], function() {
				find( 'schedule', EVENT.id, function(event) {
					find( 'categories', 'unitmgdcat', function(cat) {
						test.ok( event && (event.managed_by === MANAGER) && (event.api_key_id == TF_KEY.id), "Event managed by terraform" );
						test.ok( cat && (cat.managed_by === MANAGER), "Category managed by terraform" );
						test.done();
					} );
				} );
			} );
		},

		function testManagedDenied(test) {
			// the web UI (an administrator's session), other administrators' keys and other
			// managers neither change nor delete a managed object, nor take its marker off
			runCases( test, [
				{ name: 'update_event', params: { id: EVENT.id, title: 'Renamed' }, denied: /managed by 'terraform', so only its manager can change title/ },
				{ name: 'update_event', params: { id: EVENT.id, title: 'Renamed', api_key: OTHER_ADMIN_KEY.key }, denied: /only its manager can change title/ },
				{ name: 'update_event', params: { id: EVENT.id, params: { script: "#!/bin/sh\necho other\n" }, api_key: OTHER_MANAGER_KEY.key }, denied: /only its manager can change params/ },
				{ name: 'update_event', params: { id: EVENT.id, managed_by: '' }, denied: /Only the API Key that manages 'terraform' can set or remove managed_by/ },
				{ name: 'update_event', params: { id: EVENT.id, managed_by: '', api_key: OTHER_ADMIN_KEY.key }, denied: /Only the API Key that manages 'terraform'/ },
				{ name: 'update_event', params: { id: EVENT.id, managed_by: 'other-tool', api_key: OTHER_MANAGER_KEY.key }, denied: /managed by 'terraform', and this API Key manages 'other-tool'/ },
				{ name: 'delete_event', params: { id: EVENT.id }, denied: /managed by 'terraform', so only its manager can delete it/ },
				{ name: 'delete_event', params: { id: EVENT.id, api_key: EDIT_KEY.key }, denied: /only its manager can delete it/ },
				{ name: 'delete_event', params: { id: EVENT.id, api_key: OTHER_MANAGER_KEY.key }, denied: /only its manager can delete it/ },
				{ name: 'update_category', params: { id: 'unitmgdcat', title: 'Renamed' }, denied: /managed by 'terraform', so only its manager can change title/ },
				{ name: 'update_category', params: { id: 'unitmgdcat', max_children: 3, api_key: OTHER_ADMIN_KEY.key }, denied: /only its manager can change max_children/ },
				{ name: 'delete_category', params: { id: 'unitmgdcat' }, denied: /only its manager can delete it/ },
				{ name: 'delete_category', params: { id: 'unitmgdcat', api_key: OTHER_ADMIN_KEY.key }, denied: /only its manager can delete it/ },
				// apply_config cannot take over or delete the objects of a key's name
				{ name: 'apply_config', params: { source: MANAGER, events: [] }, denied: /The source 'terraform' is managed by an API Key/ },
				{ name: 'apply_config', params: { source: MANAGER, events: [], dry_run: true, api_key: OTHER_ADMIN_KEY.key }, denied: /managed by an API Key/ }
			], function() {
				find( 'schedule', EVENT.id, function(event) {
					find( 'categories', 'unitmgdcat', function(cat) {
						test.ok( event && (event.title == EVENT.title) && (event.managed_by === MANAGER) && (event.params.script == EVENT.params.script), "Event unchanged" );
						test.ok( cat && (cat.title == 'Managed Category') && (cat.max_children === 0) && (cat.managed_by === MANAGER), "Category unchanged" );
						test.done();
					} );
				} );
			} );
		},

		function testManagedUserIsNoManager(test) {
			// A user changes the fields of their own account, so an account that holds the
			// properties of an API Key (from user/update, or saved before) manages nothing,
			// neither events nor an apply_config source.  A user limited to some Categories
			// switches a managed event without flagging it (see prepareChainData).
			var c = ctx();
			var user = Tools.copyHash( USER, true );
			var event_cases = function(session_id) {
				return [
					{ name: 'update_event', params: { id: EVENT.id, title: 'Renamed', session_id: session_id }, denied: /only its manager can change title/ },
					{ name: 'update_event', params: { id: EVENT.id, managed_by: '', session_id: session_id }, denied: /Only the API Key that manages 'terraform'/ },
					{ name: 'delete_event', params: { id: EVENT.id, session_id: session_id }, denied: /only its manager can delete it/ },
					{ name: 'update_event', params: { id: EVENT.id, enabled: 0, session_id: session_id } },
					{ name: 'update_event', params: { id: EVENT.id, enabled: 1, session_id: session_id } }
				];
			};
			api( 'user/admin_create', user, function(err, data) {
				test.ok( data.code == 0, "User created: " + (data.description || 'ok') );
				api( 'user/login', { username: USER.username, password: USER.password }, function(err, data) {
					var session_id = data.session_id;
					test.ok( !!session_id, "User logged in: " + (data.description || 'ok') );
					runCases( test, [
						{ name: 'user/update', params: { username: USER.username, old_password: USER.password, key: 'unitmgdfake', manages: MANAGER, id: TF_KEY.id, session_id: session_id } }
					].concat( event_cases(session_id) ), function() {
						c.storage.get( 'users/' + USER.username, function(err, record) {
							test.ok( record && !record.key && !record.manages && !record.id, "The account holds no API Key properties" );
							record.key = 'unitmgdfake';
							record.manages = MANAGER;
							record.id = TF_KEY.id;
							// (apply_config takes a user without Category limits)
							delete record.privileges.cat_limit;
							c.storage.put( 'users/' + USER.username, record, function(err) {
								runCases( test, event_cases(session_id).concat([
									{ name: 'apply_config', params: { source: MANAGER, events: [], dry_run: true, session_id: session_id }, denied: /managed by an API Key/ }
								]), function() {
									find( 'schedule', EVENT.id, function(event) {
										test.ok( event && (event.title == EVENT.title) && (event.managed_by === MANAGER) && !event.chain_disabled, "Event unchanged: " + JSON.stringify(event && [event.title, event.chain_disabled]) );
										c.storage.delete( 'users/' + USER.username, function() { test.done(); } );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},

		function testManagedChangedDuringUpdate(test) {
			// an update checked against the event as it was before its manager took it over is
			// not saved
			var c = ctx();
			var listFind = c.storage.listFind;
			c.storage.listFind = function(list, criteria, callback) {
				if ((list != 'global/schedule') || (criteria.id !== EVENT.id)) return listFind.apply( this, arguments );
				c.storage.listFind = listFind;
				listFind.call( this, list, criteria, function(err, item) {
					item = item && Tools.copyHash( item, true );
					if (item) delete item.managed_by;
					callback( err, item );
				} );
			};
			runCases( test, [
				{ name: 'update_event', params: { id: EVENT.id, title: 'Raced' }, denied: /The event or its manager changed during the update/ }
			], function() {
				c.storage.listFind = listFind;
				test.done();
			} );
		},

		function testManagedSwitchAndRun(test) {
			// switching on and off and running stay with the usual privileges, and an update
			// that resends what get_event returned passes
			var c = ctx();
			var original_launch = c.cronicle.launchLocalJob;
			var launched = null;
			c.cronicle.launchLocalJob = function(job) { launched = job; };
			api( 'run_event', { id: EVENT.id, api_key: EDIT_KEY.key }, function(err, data) {
				c.cronicle.launchLocalJob = original_launch;
				test.ok( (data.code == 0) && launched && (launched.event == EVENT.id), "Run Now: " + (data.description || 'ok') );

				api( 'get_event', { id: EVENT.id, api_key: EDIT_KEY.key }, function(err, data) {
					var resend = Tools.mergeHashes( data.event || {}, { enabled: 0, api_key: EDIT_KEY.key } );
					runCases( test, [
						{ name: 'update_event', params: { id: EVENT.id, enabled: 0 } },
						{ name: 'update_event', params: { id: EVENT.id, enabled: 1, api_key: OTHER_ADMIN_KEY.key } },
						{ name: 'update_event', params: resend },
						{ name: 'update_category', params: { id: 'unitmgdcat', enabled: 0, api_key: OTHER_ADMIN_KEY.key } },
						{ name: 'update_category', params: { id: 'unitmgdcat', enabled: 1 } }
					], function() {
						find( 'schedule', EVENT.id, function(event) {
							test.ok( event && (event.enabled === 0) && (event.managed_by === MANAGER) && (event.title == EVENT.title), "Only the switch changed" );
							test.done();
						} );
					} );
				} );
			} );
		},

		function testManagedByManager(test) {
			// the manager's key changes the object as usual, keeps its marker or takes it off
			runCases( test, [
				{ name: 'update_event', params: { id: EVENT.id, title: 'Managed Renamed', managed_by: MANAGER, api_key: TF_KEY.key } },
				{ name: 'update_event', params: { id: EVENT.id, notes: 'From the manager', api_key: TF_KEY.key } },
				{ name: 'update_category', params: { id: 'unitmgdcat', max_children: 2, api_key: TF_KEY.key } },
				{ name: 'update_event', params: { id: EVENT.id, managed_by: 'other-tool', api_key: TF_KEY.key }, denied: /This API Key manages 'terraform', not 'other-tool'/ },
				{ name: 'update_event', params: { id: EVENT.id, managed_by: '', api_key: TF_KEY.key } },
				// released: as any other event again
				{ name: 'update_event', params: { id: EVENT.id, title: 'Edited in the UI' } },
				// taken over again (as terraform import does), then by nobody else
				{ name: 'update_event', params: { id: EVENT.id, managed_by: 'other-tool', api_key: OTHER_MANAGER_KEY.key } },
				{ name: 'update_event', params: { id: EVENT.id, managed_by: MANAGER, api_key: TF_KEY.key }, denied: /managed by 'other-tool', and this API Key manages 'terraform'/ },
				{ name: 'update_event', params: { id: EVENT.id, managed_by: '', api_key: OTHER_MANAGER_KEY.key } },
				{ name: 'update_event', params: { id: EVENT.id, managed_by: MANAGER, api_key: TF_KEY.key } }
			], function() {
				find( 'schedule', EVENT.id, function(event) {
					find( 'categories', 'unitmgdcat', function(cat) {
						test.ok( event && (event.title == 'Edited in the UI') && (event.notes == 'From the manager') && (event.managed_by === MANAGER), "Manager's changes saved: " + JSON.stringify(event && [event.title, event.managed_by]) );
						test.ok( cat && (cat.max_children === 2), "Category changed by its manager" );
						test.done();
					} );
				} );
			} );
		},

		function testManagedNameMovesWithAdministrator(test) {
			// The name of objects stays with an API Key, as without one they would belong to the
			// apply_config source of that name.  An administrator hands it to another key in one
			// call (a lost or rotated manager key): that key then manages the objects, and the
			// old one no longer does.
			runCases( test, [
				{ name: 'update_api_key', params: { id: TF_KEY.id, manages: '' }, denied: /This API Key manages 'terraform', which 2 events and categories carry/ },
				{ name: 'delete_api_key', params: { id: TF_KEY.id }, denied: /This API Key manages 'terraform', which 2 events and categories carry/ },
				{ name: 'apply_config', params: { source: MANAGER, events: [], api_key: OTHER_ADMIN_KEY.key }, denied: /managed by an API Key/ },
				{ name: 'update_api_key', params: { id: OTHER_ADMIN_KEY.id, manages: MANAGER } },
				{ name: 'update_event', params: { id: EVENT.id, title: 'Old key', api_key: TF_KEY.key }, denied: /only its manager can change title/ },
				{ name: 'update_event', params: { id: EVENT.id, title: 'New key', api_key: OTHER_ADMIN_KEY.key } },
				{ name: 'update_api_key', params: { id: TF_KEY.id, manages: MANAGER } }
			], function() {
				find( 'api_keys', OTHER_ADMIN_KEY.id, function(key) {
					find( 'schedule', EVENT.id, function(event) {
						test.ok( key && (key.manages === ''), "The name left the other key" );
						test.ok( event && (event.title == 'New key') && (event.managed_by === MANAGER), "Event kept: " + JSON.stringify(event && event.title) );
						test.done();
					} );
				} );
			} );
		},

		function testManagedDelete(test) {
			// the manager deletes its objects, and then its key may give up the name
			runCases( test, [
				{ name: 'delete_event', params: { id: EVENT.id, api_key: TF_KEY.key } },
				{ name: 'delete_category', params: { id: 'unitmgdcat', api_key: TF_KEY.key } },
				{ name: 'update_api_key', params: { id: TF_KEY.id, manages: '' } }
			], function() {
				find( 'schedule', EVENT.id, function(event) {
					find( 'categories', 'unitmgdcat', function(cat) {
						test.ok( !event && !cat, "Deleted" );
						test.done();
					} );
				} );
			} );
		},

		function testManagedCleanup(test) {
			var c = ctx();
			var items = [ ['global/plugins', PLUGIN.id] ].concat( KEYS.map( function(key) { return ['global/api_keys', key.id]; } ) );
			var next = function() {
				var item = items.shift();
				if (!item) return test.done();
				c.storage.listFindDelete( item[0], { id: item[1] }, function() { next(); } );
			};
			next();
		}

	];
};
