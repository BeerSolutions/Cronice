// Declarative configuration tests (apply_config): plans, idempotence, ownership of
// objects by their source, validation, and objects that are read-only outside the
// source.  Exported as a factory, because these tests need the running unit test server.

var fs = require('fs');
var Tools = require('pixl-tools');
var Apply = require('./api/apply.js');

var SOURCE = 'my-org/ops-config';
var APPLY_KEY = { id: 'unitapplykey', key: 'unitapplykeysecret', title: 'Apply Test', active: 1, privileges: { apply_config: 1 } };
var LIMITED_KEY = { id: 'unitapplylimited', key: 'unitapplylimitedsecret', title: 'Apply Limited', active: 1,
	privileges: { apply_config: 1, cat_limit: 1, cat_general: 1 } };
var EDIT_KEY = { id: 'unitapplyedit', key: 'unitapplyeditsecret', title: 'Apply Edit', active: 1,
	privileges: { create_events: 1, edit_events: 1, delete_events: 1, run_events: 1, abort_events: 1 } };
// a pull request check plans with a key that cannot change anything
var PLAN_KEY = { id: 'unitapplyplan', key: 'unitapplyplansecret', title: 'Apply Plan', active: 1, privileges: {} };
var CAT_EDIT_KEY = { id: 'unitapplycatedit', key: 'unitapplycateditsecret', title: 'Apply Category Edit', active: 1,
	privileges: { edit_events: 1, cat_limit: 1, cat_unitapplycat: 1 } };

// Jobs with and without an identity run as different users (see getIdentityUserConflict).
var PLUGINS = [
	{ id: 'unitapplyplug', title: 'Apply Plugin', enabled: 1, command: 'bin/shell-plugin.js', uid: '4242',
		params: [ { id: 'script', type: 'textarea', title: 'Script', value: '' } ] },
	{ id: 'unitapplyidplug', title: 'Apply Identity Plugin', enabled: 1, command: 'bin/shell-plugin.js', uid: '4243',
		params: [ { id: 'script', type: 'textarea', title: 'Script', value: '' } ] }
];

var AWS = { provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/my-role' };

function makeConfig() {
	return {
		source: SOURCE,
		categories: [
			{ id: 'unitapplycat', title: 'Apply Category', enabled: true, max_children: 2 }
		],
		events: [
			{ id: 'unitapplya', title: 'Apply A', enabled: true, category: 'unitapplycat', target: 'maingrp', plugin: 'unitapplyplug',
				params: { script: "#!/bin/sh\necho a\n" }, timing: { minutes: [5] } },
			{ id: 'unitapplyb', title: 'Apply B', enabled: false, category: 'unitapplycat', target: 'maingrp', plugin: 'unitapplyidplug',
				params: { script: "#!/bin/sh\necho b\n" }, timing: false, identity: AWS, chain: 'unitapplya' }
		]
	};
}

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id
	
	var api = function(name, params, callback) {
		var c = ctx();
		if (!params.api_key) params.session_id = c.session_id;
		c.request.json( c.api_url + '/app/' + name, params, function(err, resp, data) {
			callback( err, data || {} );
		} );
	};
	
	var apply = function(config, extra, callback) {
		api( 'apply_config', Tools.mergeHashes( Tools.copyHash(config, true), Tools.mergeHashes({ api_key: APPLY_KEY.key }, extra || {}) ), callback );
	};
	
	var find = function(list, id, callback) {
		ctx().storage.listFind( 'global/' + list, { id: id }, function(err, item) { callback(item || null); } );
	};
	
	var ids = function(items) { return items.map( function(item) { return item.id; } ).sort().join(','); };
	
	return [
		
		function testApplyConfigSetup(test) {
			// plugins and API keys for the tests below
			var c = ctx();
			var items = [].concat(
				PLUGINS.map( function(plugin) { return ['global/plugins', plugin]; } ),
				[ APPLY_KEY, LIMITED_KEY, EDIT_KEY, PLAN_KEY, CAT_EDIT_KEY ].map( function(key) { return ['global/api_keys', key]; } )
			);
			var next = function() {
				var item = items.shift();
				if (!item) return test.done();
				c.storage.listUnshift( item[0], Tools.copyHash(item[1], true), function(err) {
					test.ok( !err, "Created " + item[1].id );
					next();
				} );
			};
			next();
		},
		
		function testApplyConfigPlanApplyIdempotent(test) {
			// dry run, apply, apply again, change one value
			var c = ctx();
			var config = makeConfig();
			
			apply( config, { dry_run: true, api_key: PLAN_KEY.key }, function(err, data) {
				test.ok( data.code == 0, "Dry run without apply_config: " + (data.description || 'ok') );
				test.ok( data.dry_run === true, "Response says dry run" );
				test.ok( ids(data.plan.events.create) == 'unitapplya,unitapplyb', "Plan creates both events" );
				test.ok( ids(data.plan.categories.create) == 'unitapplycat', "Plan creates the category" );
				test.ok( data.text.match(/^Source my-org\/ops-config: 3 to create, 0 to change, 0 to delete, 0 unchanged\./), "Plan text: " + data.text );
				
				find( 'schedule', 'unitapplya', function(event) {
					test.ok( !event, "Dry run changed nothing" );
					
					apply( config, {}, function(err, data) {
						test.ok( data.code == 0, "Apply: " + (data.description || 'ok') );
						test.ok( data.dry_run === false, "Response says applied" );
						
						find( 'schedule', 'unitapplya', function(a) {
							find( 'schedule', 'unitapplyb', function(b) {
								find( 'categories', 'unitapplycat', function(cat) {
									test.ok( a && (a.managed_by == SOURCE) && b && (b.managed_by == SOURCE) && cat && (cat.managed_by == SOURCE), "Objects belong to the source" );
									test.ok( a && (a.enabled === 1) && b && (b.enabled === 0) && cat && (cat.enabled === 1), "Switches saved as 1 and 0" );
									test.ok( a && (a.timezone == c.cronicle.tz) && (a.max_children === 0) && (a.timeout === 0), "Defaults of create_event" );
									test.ok( a && (a.api_key_id == APPLY_KEY.id) && !a.username && !('api_key' in a), "Created by the API key, without its secret" );
									test.ok( b && (b.identity.role_arn == AWS.role_arn), "A key with apply_config sets a workload identity" );
									test.ok( b && b.chain_admin && (b.chain_admin.chain == 'unitapplya'), "Its chain counts as set by an administrator" );
									test.ok( c.cronicle.state.cursors.unitapplya > 0, "New event has a cursor" );
									
									var modified = a && a.modified;
									apply( config, {}, function(err, data) {
										test.ok( data.code == 0, "Apply again: " + (data.description || 'ok') );
										test.ok( (data.plan.events.unchanged == 2) && (data.plan.categories.unchanged == 1) &&
											!data.plan.events.create.length && !data.plan.events.update.length && !data.plan.events.delete.length, "Nothing to change the second time" );
										
										find( 'schedule', 'unitapplya', function(a) {
											test.ok( a && (a.modified === modified), "Unchanged event not saved again" );
											
											config.events[0].timing = { minutes: [10] };
											apply( config, {}, function(err, data) {
												test.ok( data.code == 0, "Apply a change: " + (data.description || 'ok') );
												var update = data.plan.events.update[0] || {};
												test.ok( (data.plan.events.update.length == 1) && (update.id == 'unitapplya') && (update.changes.join(',') == 'timing'),
													"Plan names the changed property: " + JSON.stringify(data.plan.events.update) );
												test.ok( data.text.indexOf("~ event unitapplya (Apply A): timing") > -1, "Plan text names it too" );
												find( 'schedule', 'unitapplya', function(a) {
													test.ok( a && (a.timing.minutes[0] == 10) && (a.created > 0) && (a.api_key_id == APPLY_KEY.id), "Change saved, creation kept" );
													test.done();
												} );
											} );
										} );
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},
		
		function testApplyConfigManagedReadOnly(test) {
			// outside apply_config a managed object can only be switched on and off, run and aborted
			var c = ctx();
			var cases = [
				{ name: 'update_event', params: { id: 'unitapplya', title: 'Renamed' }, denied: /managed by 'my-org\/ops-config', so only its manager can change title/ },
				{ name: 'update_event', params: { id: 'unitapplya', api_key: EDIT_KEY.key, params: { script: "#!/bin/sh\necho changed\n" } }, denied: /params/ },
				{ name: 'update_event', params: { id: 'unitapplya', managed_by: '' }, denied: /Only the API Key that manages 'my-org\/ops-config'/ },
				{ name: 'delete_event', params: { id: 'unitapplya' }, denied: /managed by 'my-org\/ops-config', so only its manager can delete it/ },
				{ name: 'update_category', params: { id: 'unitapplycat', title: 'Renamed' }, denied: /managed by 'my-org\/ops-config', so only its manager can change title/ },
				{ name: 'delete_category', params: { id: 'unitapplycat' }, denied: /managed by 'my-org\/ops-config', so only its manager can delete it/ },
				// the switch in the schedule, and an editor that resends unchanged values
				{ name: 'update_event', params: { id: 'unitapplya', api_key: EDIT_KEY.key, enabled: 0 } },
				{ name: 'update_event', params: { id: 'unitapplya', api_key: EDIT_KEY.key, title: 'Apply A', enabled: 0 } },
				{ name: 'update_category', params: { id: 'unitapplycat', enabled: 0 } },
				// a user limited to the category switches an event with a chain reaction
				{ name: 'update_event', params: { id: 'unitapplyb', api_key: CAT_EDIT_KEY.key, enabled: 0 } }
			];
			
			var run = function() {
				// a managed event can still be run
				var original_launch = c.cronicle.launchLocalJob;
				var launched = null;
				c.cronicle.launchLocalJob = function(job) { launched = job; };
				api( 'run_event', { id: 'unitapplya', api_key: EDIT_KEY.key }, function(err, data) {
					c.cronicle.launchLocalJob = original_launch;
					test.ok( (data.code == 0) && launched && (launched.event == 'unitapplya'), "Managed event can be run: " + (data.description || 'ok') );
					test.ok( launched && !('managed_by' in launched), "The job does not get the source" );
					next(0);
				} );
			};
			
			var next = function(idx) {
				if (idx >= cases.length) return check();
				var item = cases[idx];
				api( item.name, Tools.copyHash(item.params, true), function(err, data) {
					test.ok( !!data.code == !!item.denied, item.name + " " + JSON.stringify(item.params) + ": " + (data.description || 'ok') );
					if (item.denied) test.ok( !!('' + data.description).match(item.denied), "Refused: " + data.description );
					next(idx + 1);
				} );
			};
			
			var check = function() {
				find( 'schedule', 'unitapplya', function(a) {
					test.ok( a && (a.title == 'Apply A') && (a.managed_by == SOURCE) && (a.enabled === 0), "Only the switch changed" );
					
					// a job may not change it either
					c.cronicle.saveEventUpdateFromJob( { id: 'jx', event: 'unitapplya', event_title: 'Apply A' }, { notes: 'From a job', enabled: 1 } );
					setTimeout( function() {
						find( 'schedule', 'unitapplya', function(a) {
							test.ok( a && !a.notes && (a.enabled === 0), "Job-driven update ignored" );
							
							// the next apply restores the switch from the source
							apply( makeConfig(), { dry_run: true }, function(err, data) {
								test.ok( data.code == 0, "The source still applies: " + (data.description || 'ok') );
								if (data.code) return test.done();
								var changes = data.plan.events.update.concat( data.plan.categories.update ).map( function(item) { return item.id + ':' + item.changes.join('+'); } ).sort();
								test.ok( changes.join(',') == 'unitapplya:enabled+timing,unitapplycat:enabled', "Plan shows the switches: " + changes.join(',') );
								
								test.done();
							} );
						} );
					}, 500 );
				} );
			};
			run();
		},
		
		function testApplyConfigOwnerCannotBeSet(test) {
			// a key that manages nothing cannot hand an object to a source: an event that
			// leaves a source is deleted
			var event = { id: 'unitapplymanual', title: 'Manual', enabled: 1, category: 'general', target: 'maingrp',
				plugin: 'unitapplyplug', params: {}, timing: false };
			api( 'create_event', Tools.mergeHashes(event, { api_key: EDIT_KEY.key, managed_by: SOURCE }), function(err, data) {
				test.ok( data.code && /Only the API Key that manages 'my-org\/ops-config'/.test(data.description), "Create with managed_by refused: " + data.description );
				api( 'create_event', Tools.mergeHashes(event, { api_key: EDIT_KEY.key }), function(err, data) {
					test.ok( data.code == 0, "Created: " + (data.description || 'ok') );
					api( 'update_event', { id: event.id, api_key: EDIT_KEY.key, managed_by: SOURCE, notes: 'Edited' }, function(err, data) {
						test.ok( data.code && /Only the API Key/.test(data.description), "Update with managed_by refused: " + data.description );
						find( 'schedule', event.id, function(saved) {
							test.ok( saved && !saved.managed_by && !saved.notes, "Nothing saved" );
							api( 'create_category', { title: 'Manual Cat', id: 'unitapplymanualcat', max_children: 0, enabled: 1, managed_by: SOURCE }, function(err, data) {
								test.ok( data.code && /Only the API Key/.test(data.description), "create_category with managed_by refused: " + data.description );
								api( 'create_category', { title: 'Manual Cat', id: 'unitapplymanualcat', max_children: 0, enabled: 1 }, function(err, data) {
									test.ok( data.code == 0, "Category created without managed_by: " + (data.description || 'ok') );
									find( 'categories', 'unitapplymanualcat', function(cat) {
										test.ok( cat && !cat.managed_by, "Category without a source" );
										test.done();
									} );
								} );
							} );
						} );
					} );
				} );
			} );
		},
		
		function testApplyConfigRefused(test) {
			// privileges, the request, and a configuration with errors, all reported at once
			var config = makeConfig();
			var bad = Tools.copyHash(config, true);
			bad.events = bad.events.concat([
				{ id: 'unitapplybad1', title: 'Bad 1', enabled: 1, category: 'nosuchcat', target: 'maingrp', plugin: 'unitapplyplug', cwd: '/tmp' },
				{ id: 'unitapplybad2', title: 'Bad 2', enabled: 1, category: 'general', target: 'maingrp' },
				{ id: 'Bad-ID', title: 'Bad 3', enabled: 1, category: 'general', target: 'maingrp', plugin: 'unitapplyplug' },
				{ id: 'unitapplya', title: 'Twice', enabled: 1, category: 'general', target: 'maingrp', plugin: 'unitapplyplug' },
				{ id: 'unitapplybad4', title: 'Bad 4', enabled: 1, category: 'nosuchcat', target: 'maingrp', plugin: 'nosuchplug' },
				{ id: 'unitapplybad5', title: 'Bad 5', enabled: 1, category: 'general', target: 'maingrp', plugin: 'unitapplyplug', params: { extra: 1 } },
				{ id: 'unitapplybad6', title: 'Bad 6', enabled: 1, category: 'general', target: 'maingrp', plugin: 'unitapplyplug', identity: { provider: 'nope' } },
				{ id: 'unitapplybad7', title: 'Bad 7', enabled: 1, category: 'general', target: 'maingrp', plugin: 'unitapplyplug', chain: 'nosuchevent' },
				{ id: 'unitapplybad8', title: 'Bad 8', enabled: 1, category: 'general', target: 'maingrp', plugin: 'unitapplyplug', timing: { hours: [24] } },
				{ id: 'unitapplybad9', title: 'Bad 9', enabled: 1, category: 'general', target: 'maingrp', plugin: 'unitapplyplug', identity: AWS },
				{ id: 'unitapplymanual', title: 'Manual', enabled: 1, category: 'general', target: 'maingrp', plugin: 'unitapplyplug', timing: false }
			]);
			var errors = [
				/^event unitapplybad1: unknown properties: cwd$/,
				/^event unitapplybad2: missing properties: plugin$/,
				/^event Bad-ID: malformed id/,
				/^event unitapplya: listed more than once$/,
				/^event unitapplybad4: category not found: nosuchcat$/,
				/^event unitapplybad4: plugin not found: nosuchplug$/,
				/^event unitapplybad5: Unknown Plugin parameter: extra$/,
				/^event unitapplybad6: Unknown identity provider: nope$/,
				/^event unitapplybad7: chain event not found: nosuchevent$/,
				// both sides of a conflict between new events
				/^event unitapplybad7: Jobs with and without a workload identity cannot run as the same user.*Bad 9 \(unitapplybad9\)/,
				/^event unitapplybad8: Malformed event timing parameter: hours/,
				/^event unitapplybad9: Jobs with and without a workload identity cannot run as the same user/,
				// an event that exists without a source is not taken over
				/^event unitapplymanual: already exists without a configuration source/
			];
			var requests = [
				[ { api_key: EDIT_KEY.key }, /does not have the required privileges.*apply_config/ ],
				[ { api_key: LIMITED_KEY.key }, /category or server group limits/ ],
				[ { extra: 1 }, /Unknown parameter: extra/ ],
				[ { source: '../x' }, /source/ ],
				[ { source: 'x', events: {} }, /events/ ],
				[ { dry_run: 'yes' }, /dry_run/ ]
			];
			
			var nextRequest = function(idx) {
				if (idx >= requests.length) return checkConfig();
				var params = Tools.mergeHashes( { source: SOURCE, events: [] }, requests[idx][0] );
				var key = params.api_key || APPLY_KEY.key;
				delete params.api_key;
				api( 'apply_config', Tools.mergeHashes(params, { api_key: key }), function(err, data) {
					test.ok( data.code && ('' + data.description).match(requests[idx][1]), "Refused: " + data.description );
					nextRequest(idx + 1);
				} );
			};
			
			var checkConfig = function() {
				apply( bad, {}, function(err, data) {
					test.ok( data.code == 'apply', "Invalid configuration refused" );
					var found = (data.errors || []).slice();
					errors.forEach( function(regexp) {
						var match = found.filter( function(text) { return regexp.test(text); } );
						test.ok( match.length == 1, "Reported: " + regexp + " in " + JSON.stringify(data.errors) );
					} );
					test.ok( found.length == errors.length, "Nothing else reported: " + JSON.stringify(data.errors) );
					
					// another source cannot take over these objects
					apply( Tools.mergeHashes(config, { source: 'my-org/other' }), {}, function(err, data) {
						test.ok( data.code && (data.errors || []).some( function(text) { return /event unitapplya: managed by another manager: my-org\/ops-config/.test(text); } ),
							"Objects of another source refused: " + data.description );
						find( 'schedule', 'unitapplya', function(a) {
							test.ok( a && (a.managed_by == SOURCE) && (a.timing.minutes[0] == 10), "Nothing changed" );
							test.done();
						} );
					} );
				} );
			};
			nextRequest(0);
		},
		
		function testApplyConfigDelete(test) {
			// what leaves the source is deleted, other objects stay; a category in use stays
			var c = ctx();
			var config = makeConfig();
			config.events = [];
			config.categories = [];
			var other = { source: 'my-org/other', events: [ { id: 'unitapplyother', title: 'Other source', enabled: 1, category: 'general',
				target: 'maingrp', plugin: 'unitapplyplug', timing: false } ] };
			var steps = [
				function(next) {
					api( 'create_event', { id: 'unitapplyuser', title: 'Uses the category', enabled: 1, category: 'unitapplycat', target: 'maingrp',
						plugin: 'unitapplyplug', params: {}, timing: false }, function(err, data) {
						test.ok( data.code == 0, "Event without a source in the category: " + (data.description || 'ok') );
						next();
					} );
				},
				function(next) {
					apply( config, {}, function(err, data) {
						test.ok( data.code && (data.errors || []).some( function(text) { return /category unitapplycat: cannot be deleted while events use it: unitapplyuser/.test(text); } ),
							"Category in use refused: " + data.description );
						find( 'schedule', 'unitapplya', function(a) {
							test.ok( !!a, "Nothing deleted" );
							api( 'delete_event', { id: 'unitapplyuser' }, function() { next(); } );
						} );
					} );
				},
				function(next) {
					apply( other, {}, function(err, data) {
						test.ok( data.code == 0, "Event of another source: " + (data.description || 'ok') );
						next();
					} );
				},
				function(next) {
					apply( config, { dry_run: true }, function(err, data) {
						test.ok( ids(data.plan.events.delete) == 'unitapplya,unitapplyb', "Plan deletes the events of the source" );
						test.ok( ids(data.plan.categories.delete) == 'unitapplycat', "Plan deletes the category" );
						next();
					} );
				},
				function(next) {
					apply( config, {}, function(err, data) {
						test.ok( data.code == 0, "Applied: " + (data.description || 'ok') );
						find( 'schedule', 'unitapplya', function(a) {
							find( 'categories', 'unitapplycat', function(cat) {
								test.ok( !a && !cat, "Objects of the source deleted" );
								test.ok( !('unitapplya' in c.cronicle.state.cursors), "Cursor removed" );
								next();
							} );
						} );
					} );
				},
				function(next) {
					find( 'categories', 'unitapplymanualcat', function(manual_cat) {
						find( 'schedule', 'unitapplyother', function(other_event) {
							test.ok( !!manual_cat, "Category without a source kept" );
							test.ok( other_event && (other_event.managed_by == 'my-org/other'), "Event of another source kept" );
							next();
						} );
					} );
				},
				function(next) {
					// without categories, categories are left alone
					apply( { source: SOURCE, events: [] }, { dry_run: true }, function(err, data) {
						test.ok( (data.code == 0) && !data.plan.categories, "Categories not managed by this request" );
						next();
					} );
				},
				function(next) {
					// the event without a source was never taken over
					api( 'delete_event', { id: 'unitapplymanual' }, function(err, data) {
						test.ok( data.code == 0, "Event without a source kept: " + (data.description || 'ok') );
						api( 'delete_category', { id: 'unitapplymanualcat' }, function() {
							apply( { source: 'my-org/other', events: [] }, {}, function(err, data) {
								test.ok( data.code == 0, "Other source emptied" );
								next();
							} );
						} );
					} );
				}
			];
			var run = function() {
				var step = steps.shift();
				if (!step) return test.done();
				step(run);
			};
			run();
		},
		
		function testApplyConfigSchema(test) {
			// the published JSON schema lists what the server accepts
			var schema = JSON.parse( fs.readFileSync( 'docs/apply-config.schema.json', 'utf8' ) );
			var event = schema.$defs.event;
			var cat = schema.$defs.category;
			test.ok( Object.keys(event.properties).sort().join(',') == Apply.EVENT_KEYS.slice().sort().join(','), "Event properties match" );
			test.ok( Object.keys(cat.properties).sort().join(',') == Apply.CATEGORY_KEYS.slice().sort().join(','), "Category properties match" );
			test.ok( event.required.join(',') == 'id,title,enabled,category,target,plugin', "Required event properties match" );
			test.ok( cat.required.join(',') == 'id,title,enabled', "Required category properties match" );
			test.ok( Object.keys(schema.properties).sort().join(',') == 'categories,dry_run,events,source', "Request properties match" );
			test.done();
		},
		
		function testApplyConfigCleanup(test) {
			var c = ctx();
			var items = [].concat(
				PLUGINS.map( function(plugin) { return ['global/plugins', plugin.id]; } ),
				[ APPLY_KEY, LIMITED_KEY, EDIT_KEY ].map( function(key) { return ['global/api_keys', key.id]; } )
			);
			var next = function() {
				var item = items.shift();
				if (!item) return test.done();
				c.storage.listFindDelete( item[0], { id: item[1] }, function() { next(); } );
			};
			next();
		}
	
	];
};
