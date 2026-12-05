// Tests for the environment, files and processes of jobs, and for exceptions in API
// handlers: Plugin parameter IDs that would name a reserved environment variable, the
// private script file of the Shell Script Plugin, the queue file of a detached job, and
// a handler that throws.  Exported as a factory, because these tests need the running
// unit test server.

var async = require('async');
var fs = require('fs');
var os = require('os');
var path = require('path');
var Tools = require('pixl-tools');
var IdentityToken = require('./identity-token.js');
var PluginParamEnv = require('./plugin-param-env.js');

module.exports = function(ctx) {
	// ctx() returns the live test globals: server, cronicle, storage, request, api_url, session_id

	var api = function(name, params, callback) {
		var c = ctx();
		params.session_id = c.session_id;
		c.request.json( c.api_url + '/app/' + name, params, function(err, resp, data) {
			callback( err, data || {}, resp );
		} );
	};

	var waitJobStored = function(job_id, callback, tries) {
		tries = tries || 0;
		ctx().storage.get( 'jobs/' + job_id, function(err, job) {
			if (job && job.complete) return callback(null, job);
			if (tries > 150) return callback( new Error("Job did not complete: " + job_id) );
			setTimeout( function() { waitJobStored(job_id, callback, tries + 1); }, 100 );
		} );
	};

	var shellEvent = function(title, script, extra) {
		return Tools.mergeHashes( {
			title: title, enabled: 1, category: 'general', target: 'maingrp', plugin: 'shellplug',
			timing: false, params: { annotate: 0, json: 0, script: script }
		}, extra || {} );
	};

	var runEvent = function(test, event, callback) {
		// create the Event, run it once, wait for the job, delete the Event
		var event_id = '';
		async.waterfall([
			function(callback) { api( 'create_event', event, callback ); },
			function(data, resp, callback) {
				test.ok( data.code == 0, "Event created: " + data.description );
				event_id = data.id;
				api( 'run_event', { id: event_id }, callback );
			},
			function(data, resp, callback) {
				test.ok( (data.code == 0) && data.ids && (data.ids.length == 1), "Job launched: " + data.description );
				if (!data.ids || !data.ids.length) return callback( new Error("No job launched") );
				callback( null, data.ids[0] );
			}
		],
		function(err, job_id) {
			callback( err, job_id, function(done) { api( 'delete_event', { id: event_id }, function() { done(); } ); } );
		} );
	};

	return [

		function testParamEnvReservedNames(test) {
			// Every name whose value can make a common tool run other code, read another
			// configuration, use other credentials or another connection is reserved, in any
			// case.  So are the variables Cronicle sets for a job with a workload identity.
			var reserved = [
				'path', 'ld_preload', 'tmpdir', 'tmp', 'temp', 'Temp', 'shell', 'home', 'Home', 'xdg_config_home', 'xdg_data_dirs',
				'editor', 'visual', 'pager', 'lessopen', 'lessclose', 'manpager', 'browser', 'sudo_askpass', 'systemd_pager',
				'node_options', 'npm_config_script_shell', 'npm_config_userconfig', 'yarn_rc_filename', 'python', 'pythonpath', 'pip_index_url',
				'perl5opt', 'rubyopt', 'gem_path', 'bundle_gemfile', 'java_tool_options', 'jdk_java_options', 'java_opts', 'java_home',
				'gradle_user_home', 'dotnet_startup_hooks', 'dotnet_additional_deps', 'coreclr_enable_profiling', 'coreclr_profiler',
				'coreclr_profiler_path', 'complus_x', 'phprc', 'php_ini_scan_dir', 'composer_home', 'lua_init', 'lua_path',
				'goflags', 'goenv', 'gotoolchain', 'goproxy', 'cargo_home', 'rustc_wrapper', 'rustflags', 'makeflags', 'makefiles',
				'git_ssh', 'git_ssh_command', 'git_askpass', 'git_exec_path', 'git_proxy_command', 'git_external_diff', 'git_pager',
				'git_editor', 'git_template_dir', 'git_config_global', 'ssh_askpass', 'hgrcpath', 'svn_ssh', 'curl_home', 'wgetrc',
				'gnupghome', 'psqlrc', 'psql_pager', 'mysql_home', 'krb5_config',
				'cloudsdk_config', 'cloudsdk_python', 'aws_config_file', 'aws_endpoint_url_s3', 'azure_authority_host', 'kubeconfig',
				'kubectl_external_diff', 'helm_plugins', 'docker_host', 'docker_config', 'ansible_config', 'tf_cli_config_file',
				'tf_cli_args_plan', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'ssl_cert_file', 'ssl_cert_dir',
				'sslkeylogfile', 'openssl_conf', 'requests_ca_bundle', 'curl_ca_bundle', 'node_extra_ca_certs',
				'node_tls_reject_unauthorized', 'job_id', 'cronicle', 'cronicle_identity_token_file',
				// the variables of each narrowed family that load code or pick a configuration
				'python_presite', 'pythonstartup', 'pythonbreakpoint', 'perl5lib', 'perlio_debug', 'perl_use_unsafe_inc',
				'perl_mm_opt', 'perl_mb_opt', 'rubylib', 'rubylib_prefix', 'lua_init_5_4', 'lua_cpath',
				'git_dir', 'git_work_tree', 'git_config', 'git_config_parameters', 'git_config_key_0', 'git_attr_source',
				'git_test_fsmonitor', 'git_trace2_event', 'git_ssl_no_verify', 'git_protocol_from_user', 'git_ssh_variant',
				'docker_context', 'docker_auth_config', 'docker_tls_verify', 'docker_cert_path', 'helm_kubetoken',
				'helm_kubeapiserver', 'helm_repository_config', 'helm_data_home', 'psql_editor', 'psql_editor_linenumber_arg',
				// keys that launchJob and launchLocalJob set while the job starts, including 'when' and
				// 'action' of a delayed start (stagger, or a retry after retry_delay)
				'job_time_start', 'job_hostname', 'job_event', 'job_now', 'job_event_title', 'job_plugin_title',
				'job_category_title', 'job_nice_target', 'job_release_version', 'job_command', 'job_cwd', 'job_uid',
				'job_gid', 'job_env', 'job_when', 'job_action', 'job_log_file', 'job_log',
				// keys that a job keeps from its run before a retry (its JSON output, update_job,
				// the detached job runner and the log size monitor)
				'job_label', 'job_table', 'job_html', 'job_title', 'job_queue_dir', 'job_pid_start', 'job_log_file_size', 'job_unknown',
				// remote shells, configured commands, build tools and credential picks
				'rsync_rsh', 'rsync_connect_prog', 'cvs_rsh', 'borg_rsh', 'borg_passcommand', 'restic_password_command',
				'maven_args', 'ant_home', 'ant_opts', 'ant_args', 'sbt_opts', 'cvs_server', 'nuget_plugin_paths', 'nuget_packages', 'viminit', 'exinit',
				'aws_profile', 'aws_default_profile', 'aws_container_credentials_full_uri', 'aws_container_credentials_relative_uri',
				'aws_ec2_metadata_service_endpoint', 'azure_client_certificate_path', 'identity_endpoint', 'msi_endpoint',
				'krb5ccname', 'ssh_auth_sock', 'netrc', 'pgpassfile', 'pgservicefile', 'registry_auth_file', 'rclone_config',
				'container_host', 'containers_conf', 'containers_registries_conf',
				// programs and libraries that ssh and git's Perl scripts load, and git's message catalogues
				'ssh_sk_helper', 'ssh_sk_provider', 'gitperllib', 'git_textdomaindir'
			];
			var identities = [
				{ provider: 'gcp' },
				{ provider: 'aws', role_arn: 'arn:aws:iam::123456789012:role/my-role' },
				{ provider: 'azure', client_id: 'my-client', tenant_id: 'my-tenant' }
			];
			identities.forEach( function(identity) {
				reserved = reserved.concat( Object.keys( IdentityToken.getJobEnv(identity, 'jtest', { token: '/tmp/t', gcp: '/tmp/g' }) ) );
			} );
			// every key that a job copies from its Event becomes a JOB_ variable
			ctx().cronicle.eventJobKeys.forEach( function(key) {
				reserved.push( 'job_' + key );
			} );
			// and so does every key that update_job may change
			ctx().cronicle.jobUpdateKeys.forEach( function(key) {
				reserved.push( 'job_' + key );
			} );
			// and so is every name in the table of docs/Plugins.md (a pattern by an example)
			var docs = fs.readFileSync( path.resolve( __dirname, '../docs/Plugins.md' ), 'utf8' );
			var section = docs.slice( docs.indexOf('#### Reserved Parameter IDs') );
			section = section.slice( 0, section.indexOf('\n\n', section.indexOf('|---')) );
			var documented = [];
			var documented_names = [];
			section.split('\n').filter( function(line) { return /^\| `/.test(line); } ).forEach( function(line) {
				line.split(' | ')[0].replace( /`([^`]+)`/g, function(m_all, name) {
					documented_names.push( name );
					documented.push( name.replace(/(\[[^\]]+\])?\*$/, 'X') );
				} );
			} );
			test.ok( documented.length > 300, "Names read from the docs: " + documented.length );
			reserved = reserved.concat( documented );

			// and every name in lib/plugin-param-env.js is in that table
			var source = fs.readFileSync( path.resolve( __dirname, 'plugin-param-env.js' ), 'utf8' ).replace( /\/\/.*$/gm, '' );
			var quoted = function(text) {
				return (text.match( /'[^']+'/g ) || []).map( function(item) { return item.slice(1, -1); } );
			};
			var coded = [ 'CRONICLE', 'CRONICLE_*' ].concat(
				quoted( source.match( /var JOB_KEYS = \[([^\]]*)\]/ )[1] ).map( function(key) { return 'JOB_' + key.toUpperCase(); } ),
				quoted( source.match( /var LOADER_NAMES = new RegExp\( '\^\(' \+ \[([\s\S]*?)\]\.join/ )[1] ).map( function(name) { return name.replace( /\.\*$/, '*' ); } )
			);
			test.ok( coded.length > 300, "Names read from the code: " + coded.length );
			coded.forEach( function(name) {
				test.ok( documented_names.indexOf(name) > -1, "Documented in Plugins.md: " + name );
			} );

			reserved.forEach( function(id) {
				test.ok( !!PluginParamEnv.getParamEnvError(id), "Reserved for jobs: " + id );
				test.ok( !!PluginParamEnv.getParamIdError(id), "Reserved for Plugins: " + id );
			} );

			// ordinary names, including ones that only start like a reserved name or that belong
			// to a tool which reads only the variables it documents
			[ 'db_name', 'script', 'path_prefix', 'homepage', 'node_env', 'aws_region', 'rust_log', 'java_version', 'go', 'goal',
				'gitlab_project', 'proxy', 'editor_name', '_private', 'env', 'tmp_dir', 'temp_path', 'cc', 'job_name', 'job_type',
				'job_id_prefix', 'job_log_level', 'git_branch', 'git_repo', 'git_url', 'git_ref', 'git_author_name', 'docker_image', 'docker_tag',
				'helm_chart', 'helm_release', 'python_version', 'python_script', 'perl_script', 'ruby_version', 'psql_query',
				'lua_script' ].forEach( function(id) {
				test.ok( !PluginParamEnv.getParamEnvError(id) && !PluginParamEnv.getParamIdError(id), "Not reserved: " + id );
			} );

			// A new Plugin parameter needs a valid variable name, but saved Plugins may have
			// others (upstream Cronicle allowed them), which cannot replace any variable.
			test.ok( !PluginParamEnv.getParamEnvError('2fa_code'), "A saved parameter may start with a digit" );
			test.ok( /invalid/.test(PluginParamEnv.getParamIdError('2fa_code')), "A new parameter may not start with a digit" );
			[ 'a-b', 'a b', 'a=b', '', null ].forEach( function(id) {
				test.ok( /invalid/.test(PluginParamEnv.getParamEnvError(id)), "Not a parameter ID: " + JSON.stringify(id) );
			} );
			test.done();
		},

		function testAPIPluginParamEnvNames(test) {
			// A Plugin parameter becomes the environment variable of its upper case ID, so an ID
			// that names a variable of Cronicle, or one that changes what the job loads or runs,
			// or that is not a valid variable name, is refused when the Plugin is saved.
			var param = function(id) { return { id: id, type: 'text', title: 'Param', size: 20, value: '' }; };
			var plugin = { title: 'Env Name Test', enabled: 1, command: 'bin/shell-plugin.js', params: [] };
			var bad_ids = [ 'path', 'PATH', 'ld_preload', 'Ld_Library_Path', 'dyld_insert_libraries', 'node_options',
				'bash_env', 'ifs', 'ps4', 'shellopts', 'pythonpath', 'perl5opt', 'rubyopt', 'tmpdir',
				'job_id', 'job_log', 'cronicle', 'cronicle_release_dir', '1abc', 'home', 'git_ssh', 'jdk_java_options',
				'dotnet_startup_hooks', 'editor', 'xdg_config_home', 'https_proxy' ];
			var plugin_id = '';

			async.waterfall([
				function(callback) {
					async.eachSeries( bad_ids, function(id, callback) {
						api( 'create_plugin', Tools.mergeHashes( plugin, { params: [ param(id) ] } ), function(err, data) {
							test.ok( (data.code != 0) && /Plugin Parameter ID is (reserved|invalid)/.test(data.description), "create_plugin refuses parameter ID " + id + ": " + data.description );
							callback();
						} );
					}, function() { callback(); } );
				},
				function(callback) {
					// ordinary IDs, including ones that only start like a reserved name, are fine
					api( 'create_plugin', Tools.mergeHashes( plugin, { params: [ param('path_prefix'), param('homepage'), param('node_env'), param('_private'), param('env'), param('job_name'), param('git_branch') ] } ), callback );
				},
				function(data, resp, callback) {
					test.ok( data.code == 0, "create_plugin accepts ordinary parameter IDs: " + data.description );
					plugin_id = data.id;
					api( 'update_plugin', { id: plugin_id, params: [ param('ld_preload') ] }, callback );
				},
				function(data, resp, callback) {
					test.ok( (data.code != 0) && /LD_PRELOAD/.test(data.description), "update_plugin refuses parameter ID ld_preload: " + data.description );
					api( 'delete_plugin', { id: plugin_id }, callback );
				}
			],
			function(err) {
				test.ok( !err, "No errors: " + (err && err.message) );
				test.done();
			} );
		},

		function testLegacyPluginParamEnvNames(test) {
			// A Plugin saved before the IDs were checked may still define such a parameter.  Its
			// Events cannot be saved with a value for it, and its jobs fail at the start, before
			// the Plugin runs.  Without the check, whoever runs the Event chooses the directory
			// that the Shell Script Plugin writes the script to.
			var c = ctx();
			var plugin = {
				id: 'legacyenvplug', title: 'Legacy Env Plugin', enabled: 1, command: 'bin/shell-plugin.js',
				params: [
					{ id: 'script', type: 'textarea', title: 'Script', rows: 5, value: "#!/bin/sh\necho legacy\n" },
					{ id: 'tmpdir', type: 'text', title: 'Temp Dir', size: 20, value: '' }
				]
			};
			var event = shellEvent( 'Legacy Env Name Test', "#!/bin/sh\necho legacy\n", { plugin: 'legacyenvplug', params: {} } );
			var event_id = '';

			async.waterfall([
				function(callback) { c.storage.listPush( 'global/plugins', plugin, function(err) { callback(err); } ); },
				function(callback) { api( 'create_event', Tools.mergeHashes( event, { params: { tmpdir: '/tmp' } } ), callback ); },
				function(data, resp, callback) {
					test.ok( (data.code != 0) && /TMPDIR/.test(data.description), "create_event refuses a value for a reserved parameter: " + data.description );
					api( 'create_event', event, callback );
				},
				function(data, resp, callback) {
					test.ok( data.code == 0, "create_event without the reserved parameter: " + data.description );
					event_id = data.id;
					api( 'run_event', { id: event_id, 'params/tmpdir': '/tmp' }, callback );
				},
				function(data, resp, callback) {
					test.ok( (data.code == 0) && data.ids && (data.ids.length == 1), "Job launched: " + data.description );
					waitJobStored( data.ids[0], callback );
				},
				function(job, callback) {
					test.ok( (job.code == 1) && /^Plugin Error: .*TMPDIR/.test(job.description), "Job with a reserved parameter fails at the start: " + job.description );
					callback();
				}
			],
			function(err) {
				test.ok( !err, "No errors: " + (err && err.message) );
				api( 'delete_event', { id: event_id }, function() {
					c.storage.listFindDelete( 'global/plugins', { id: 'legacyenvplug' }, function() { test.done(); } );
				} );
			} );
		},

		function testLegacyPluginParamDigitID(test) {
			// Upstream Cronicle allowed a parameter ID that starts with a digit.  Such an ID is
			// not a valid variable name and cannot replace any variable, so only a new parameter
			// is refused (see testAPIPluginParamEnvNames), and the jobs of a Plugin saved before
			// still run and get the variable.
			var c = ctx();
			var plugin = {
				id: 'legacydigitplug', title: 'Legacy Digit Plugin', enabled: 1, command: 'bin/shell-plugin.js',
				params: [
					{ id: 'script', type: 'textarea', title: 'Script', rows: 5, value: '' },
					{ id: '2fa_code', type: 'text', title: 'Code', size: 20, value: '' }
				]
			};
			var event = shellEvent( 'Legacy Digit ID Test', '', {
				// node reads its own environment: some shells (such as dash) drop variables
				// whose names are not valid shell names from the environment of their commands
				plugin: 'legacydigitplug', params: {
					script: "#!/usr/bin/env node\nprocess.exit(process.env['2FA_CODE'] === '123456' ? 0 : 1);\n", '2fa_code': '123456'
				}
			} );

			c.storage.listPush( 'global/plugins', plugin, function(err) {
				test.ok( !err, "Plugin stored: " + (err && err.message) );
				runEvent( test, event, function(err, job_id, cleanup) {
					var finish = function() {
						cleanup( function() {
							c.storage.listFindDelete( 'global/plugins', { id: 'legacydigitplug' }, function() { test.done(); } );
						} );
					};
					if (err) { test.ok( false, err.message ); return finish(); }
					waitJobStored( job_id, function(err, job) {
						test.ok( !err && (job.code == 0), "Job with a parameter ID that starts with a digit runs: " + (err ? err.message : job.description) );
						finish();
					} );
				} );
			} );
		},

		function testJobEnvNamesReserved(test) {
			// Every variable that Cronicle sets for a job (JOB_ for each key of the job, and
			// CRONICLE) is reserved, so that a Plugin parameter cannot replace it.  The job
			// checks its own environment against the list, on its first run and on a retry, which
			// keeps the keys of the run before (such as a label from the job's JSON output).
			var module_path = path.resolve( __dirname, 'plugin-param-env.js' );
			var marker_dir = fs.mkdtempSync( path.join( os.tmpdir(), 'cronicle-unit-env-' ) );
			var marker = path.join( marker_dir, 'first-run' );
			var script = "#!/usr/bin/env node\n" +
				"var fs = require('fs'), E = require(" + JSON.stringify(module_path) + "), marker = " + JSON.stringify(marker) + ";\n" +
				"var first = !fs.existsSync(marker);\n" +
				"var free = Object.keys(process.env).filter( function(k) { return /^(JOB_|CRONICLE)/.test(k) && !E.getParamEnvError(k.toLowerCase()); } );\n" +
				"if (!process.env.JOB_ID || !process.env.JOB_LOG) { console.log('No job variables'); process.exit(1); }\n" +
				"if (free.length) { console.log('Not reserved: ' + free.join(' ')); if (first) fs.writeFileSync(marker, 'failed'); process.exit(1); }\n" +
				"if (first) { fs.writeFileSync(marker, 'passed'); console.log(JSON.stringify({ label: 'First run' })); process.exit(1); }\n" +
				"if (fs.readFileSync(marker, 'utf8') != 'passed') { console.log('The first run failed'); process.exit(1); }\n";
			var event = shellEvent( 'Job Env Names Test', script, { notes: 'Job env names', timeout: 60, retries: 1, retry_delay: 0 } );
			event.params.json = 1;

			runEvent( test, event, function(err, job_id, cleanup) {
				var done = function() {
					fs.rmSync( marker_dir, { recursive: true, force: true } );
					cleanup( function() { test.done(); } );
				};
				if (err) { test.ok( false, err.message ); return done(); }
				waitJobStored( job_id, function(err, job) {
					// on failure, the job log names the variables
					test.ok( !err && (job.code == 0) && (job.label == 'First run'), "Every variable that Cronicle sets for the job and its retry is reserved (see the log of job " + job_id + "): " + (err ? err.message : job.description) );
					done();
				} );
			} );
		},

		function testShellPluginPrivateScript(test) {
			// The Shell Script Plugin writes the script to a new directory with a random name
			// that only the job's user can enter, and removes it when the job ends.
			var out_dir = fs.mkdtempSync( path.join( os.tmpdir(), 'cronicle-unit-script-' ) );
			var out_file = path.join( out_dir, 'out' );
			var script = "#!/bin/sh\n" +
				"printf '%s\\n' \"$0\" \"$(stat -c %a \"$0\")\" \"$(stat -c %a \"$(dirname \"$0\")\")\" > '" + out_file + "'\n";

			runEvent( test, shellEvent( 'Private Script Test', script ), function(err, job_id, cleanup) {
				if (err) { test.ok( false, err.message ); return cleanup( function() { test.done(); } ); }
				waitJobStored( job_id, function(err, job) {
					test.ok( !err && (job.code == 0), "Job completed: " + (err ? err.message : job.description) );
					var lines = fs.existsSync(out_file) ? fs.readFileSync(out_file, 'utf8').split("\n") : [];
					var script_file = lines[0] || '';
					test.ok( !!script_file && (script_file.indexOf(job_id) == -1), "Script path cannot be predicted from the job ID: " + script_file );
					test.ok( lines[1] == '700', "Script file is private (0700): " + lines[1] );
					test.ok( lines[2] == '700', "Script directory is private (0700): " + lines[2] );
					test.ok( !!script_file && !fs.existsSync( path.dirname(script_file) ), "Script directory removed when the job ended" );
					fs.rmSync( out_dir, { recursive: true, force: true } );
					cleanup( function() { test.done(); } );
				} );
			} );
		},

		function testDetachedJobIgnoresWhen(test) {
			// The queue file that the detached job runner writes when the job ends is processed
			// at once.  A 'when' in the Plugin output would delay it (a number) or have the file
			// refused (anything else), so the job would never end.
			var c = ctx();
			var cases = [ 4102444800, 'not a time' ];

			async.eachSeries( cases, function(when, callback) {
				var script = "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify({ when: when, progress: 0.5 }) + "'\n";
				var event = shellEvent( 'Detached When Test', script, { detached: 1 } );
				event.params.json = 1;

				runEvent( test, event, function(err, job_id, cleanup) {
					if (err) { test.ok( false, err.message ); return cleanup( function() { callback(); } ); }
					var complete_file = path.join( c.server.config.get('queue_dir'), job_id + '-complete.json' );
					var tries = 0;
					async.until(
						function(callback) { callback( null, fs.existsSync(complete_file) || (++tries > 150) ); },
						function(callback) { setTimeout( callback, 100 ); },
						function() {
							c.cronicle.monitorExternalQueue();
							waitJobStored( job_id, function(err, job) {
								test.ok( !err && (job.code == 0), "Detached job with when " + JSON.stringify(when) + " in its output completed: " + (err ? err.message : job.description) );
								cleanup( function() { callback(); } );
							} );
						}
					);
				} );
			},
			function() { test.done(); } );
		},

		function testAPIHandlerException(test) {
			// An exception thrown by an API handler fails its own request with HTTP 500 and an
			// error in the log, instead of shutting the daemon down.
			var c = ctx();
			var ping = c.cronicle.api_ping;
			var restore = function() { c.cronicle.api_ping = ping; };

			async.waterfall([
				function(callback) {
					c.cronicle.api_ping = function(args, callback) { throw new Error("Unit test exception"); };
					c.request.json( c.api_url + '/app/ping', {}, function(err, resp, data) { callback( null, err, resp, data ); } );
				},
				function(err, resp, data, callback) {
					// with autoError the request library leaves the body of an error response unparsed
					if (Buffer.isBuffer(data)) { try { data = JSON.parse( data.toString() ); } catch (e) { data = null; } }
					test.ok( resp && (resp.statusCode == 500), "HTTP 500 for a handler that throws: " + (resp && resp.statusCode) );
					test.ok( !!data && (data.code == 'api') && /ping/.test(data.description), "Error names the API: " + (data && data.description) );
					test.ok( c.cronicle.multi.master && !c.server.shut, "Master is still running" );

					// a handler that responded before it threw keeps its response
					c.cronicle.api_ping = function(args, callback) { callback({ code: 0 }); throw new Error("Unit test exception after response"); };
					c.request.json( c.api_url + '/app/ping', {}, function(err, resp, data) { callback( null, err, resp, data ); } );
				},
				function(err, resp, data, callback) {
					test.ok( resp && (resp.statusCode == 200) && data && (data.code == 0), "Response sent before the exception is kept" );
					// and it is not answered a second time (the HTTP client sees only the first answer)
					var answers = 0;
					c.cronicle.wrapAPIHandler( 'api_ping' )( {}, function() { answers++; } );
					test.ok( answers == 1, "Handler that responded and then threw is answered once: " + answers );
					restore();
					c.request.json( c.api_url + '/app/ping', {}, function(err, resp, data) { callback( null, err, resp, data ); } );
				},
				function(err, resp, data, callback) {
					test.ok( !err && (resp.statusCode == 200) && (data.code == 0), "API works after the exceptions" );
					
					// handlers added after startup are found, and wrapped as well
					c.cronicle.api_unit_test_added_late = function(args, callback) { throw new Error("Unit test exception in a late handler"); };
					c.request.json( c.api_url + '/app/unit_test_added_late', {}, function(err, resp, data) { callback( null, err, resp, data ); } );
				},
				function(err, resp, data, callback) {
					test.ok( resp && (resp.statusCode == 500), "Handler added after startup is wrapped: " + (resp && resp.statusCode) );
					callback();
				}
			],
			function() {
				restore();
				delete c.cronicle.api_unit_test_added_late;
				test.done();
			} );
		}

	];
};
