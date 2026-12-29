// Plugin parameters become environment variables of the job, named after the parameter
// ID in upper case (see launchLocalJob).  Whoever runs an event may supply the values of
// the parameters that its Plugin shows, so a parameter must not be able to replace a
// variable that Cronicle sets for the job, or a well-known variable that changes which
// code the job loads or how it runs.  This is a list of known names, not a boundary: some
// tools (such as make and MSBuild) read every variable of their environment, so what a
// user may change is decided by which parameters a Plugin exposes (see Plugins.md).

// Keys of the job object: launchLocalJob passes each one that holds a string, number or
// boolean to the job as JOB_<KEY>.  They are the keys that a job copies from its Event
// (eventJobKeys in job.js), those set while it starts, and those that a retry keeps from
// the run before (see finishLocalJob); JOB_LOG is set on its own.
var JOB_KEYS = [
	// copied from the Event
	'algo', 'api_key_id', 'api_title', 'catch_up', 'category', 'chain', 'chain_disabled',
	'chain_error', 'chain_params', 'cpu_limit', 'cpu_sustain', 'detached', 'identity', 'isolated',
	'keep_state', 'log_max_size', 'memory_limit', 'memory_sustain', 'multiplex', 'notes', 'notify_fail',
	'notify_success', 'params', 'plugin', 'queue', 'queue_max', 'release', 'retries',
	'retry_delay', 'stagger', 'target', 'timeout', 'timezone', 'update_event', 'web_hook',
	'post_data', 'source', 'source_event', 'source_job', 'chain_data', 'chain_code', 'chain_description',
	// set while the job starts (launchJob, launchLocalJob)
	'id', 'time_start', 'hostname', 'event', 'now', 'event_title', 'plugin_title', 'category_title',
	'nice_target', 'release_version', 'command', 'cwd', 'uid', 'gid', 'env', 'when', 'action',
	'log_file', 'log',
	// kept for a retry from the run before: set by the job's JSON output, by update_job
	// (jobUpdateKeys in job.js), for a detached job, by the log size monitor, or when the
	// job exited without reporting its result
	'label', 'table', 'html', 'title', 'queue_dir', 'pid_start', 'log_file_size', 'unknown'
];

// Names reserved by Cronicle: the variables it sets for the job, and its own configuration.
var CRONICLE_NAMES = new RegExp( '^(CRONICLE|CRONICLE_.*|JOB_(' + JOB_KEYS.join('|').toUpperCase() + '))$' );

// Names whose value can make a program that jobs commonly run (a shell, the C library, a
// language runtime or package manager, git or ssh, an editor or pager, a cloud or container
// tool) run another program, load other code, or read a configuration file or directory
// whose settings can run commands; and names that pick the credentials of such a tool,
// where its traffic goes or which certificates it trusts.  The first groups follow the
// variables that glibc ignores for setuid programs (sysdeps/generic/unsecvars.h) and the
// ones that sudo removes from the environment of every command (initial_badenv_table in
// plugins/sudoers/env.c), without ENV, which only interactive shells read (bash(1), dash(1)),
// plus PATH, for whose value the job runs whatever program it finds, TMP and TEMP, which
// Node's os.tmpdir() and Python's tempfile read like TMPDIR (the Shell Script Plugin writes
// the job's script to that directory and runs it from there), and HOME and SHELL, which
// Cronicle sets from the job's user (SHELL is the program that flock -c, script and vim
// run commands with).  A NAME_* family stands for a tool that reads every setting from
// such variables (npm, Yarn, pip, Bundler, Cargo, Ansible, gcloud, .NET), or whose variables
// all serve these purposes (such as XDG_*, OPENSSL_* or RUSTUP_*).  For the other tools
// (such as git, Docker, Helm, Python, Perl, Ruby and Lua), only the variables they document
// are listed, so that ordinary names such as GIT_BRANCH or PYTHON_VERSION stay free.
var LOADER_NAMES = new RegExp( '^(' + [
	// dynamic linkers and C library (glibc, macOS, AIX, HP-UX, IRIX)
	'LD_.*', 'DYLD_.*', '_RLD.*', 'LDR_.*', 'LIBPATH', 'SHLIB_PATH', 'GCONV_PATH', 'GETCONF_DIR',
	'GLIBC_TUNABLES', 'MALLOC_.*', 'LOCPATH', 'NLSPATH', 'PATH_LOCALE', 'TZDIR', 'TMPDIR', 'TMP', 'TEMP',
	'HOSTALIASES', 'LOCALDOMAIN', 'RES_OPTIONS', 'RESOLV_HOST_CONF', 'NIS_PATH',
	// command lookup and shells
	'PATH', 'CDPATH', 'IFS', 'BASH_ENV', 'BASHOPTS', 'SHELLOPTS', 'PS4', 'GLOBIGNORE',
	'FPATH', 'NULLCMD', 'READNULLCMD', 'ZDOTDIR', 'TMPPREFIX', 'SHELL', 'PROMPT_COMMAND',
	// home and configuration directories, read by most of the tools below
	'HOME', 'XDG_.*',
	// terminal databases
	'TERMINFO', 'TERMINFO_DIRS', 'TERMPATH', 'TERMCAP',
	// editors, pagers and other programs that tools start (vim and ex run VIMINIT and EXINIT as commands)
	'EDITOR', 'VISUAL', 'PAGER', 'LESSOPEN', 'LESSCLOSE', 'MANPAGER', 'BROWSER',
	'SUDO_EDITOR', 'SUDO_ASKPASS', 'SYSTEMD_EDITOR', 'SYSTEMD_PAGER', 'VIMINIT', 'EXINIT',
	// language runtimes and their package managers and build tools; for Python, Perl, Ruby
	// and Lua, the variables that python(1), perlrun(1) (with ExtUtils::MakeMaker and
	// Module::Build), ruby(1) and the Lua manual document (of the Python variables with a
	// further underscore, only PYTHON_PRESITE loads code)
	'NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE', 'NPM_CONFIG_.*', 'YARN_.*', 'COREPACK_.*',
	'PYTHON[A-Z]*', 'PYTHON_PRESITE', 'PIP_.*',
	'PERL[0-9A-Z]*', 'PERLIO_DEBUG', 'PERL_USE_UNSAFE_INC', 'PERL_MM_OPT', 'PERL_MB_OPT',
	'RUBY[A-Z]*', 'RUBYLIB_PREFIX', 'GEM_HOME', 'GEM_PATH', 'BUNDLE_.*',
	'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'JAVA_OPTS', 'JAVA_HOME', 'CLASSPATH',
	'GRADLE_OPTS', 'GRADLE_USER_HOME', 'MAVEN_OPTS', 'MAVEN_ARGS', 'ANT_HOME', 'ANT_OPTS', 'ANT_ARGS', 'SBT_OPTS',
	'DOTNET_.*', 'CORECLR_.*', 'COMPLUS_.*', 'NUGET_PACKAGES', 'NUGET_PLUGIN_PATHS',
	'PHPRC', 'PHP_INI_SCAN_DIR', 'COMPOSER.*', 'LUA_INIT.*', 'LUA_PATH.*', 'LUA_CPATH.*',
	'GOFLAGS', 'GOENV', 'GOROOT', 'GOPATH', 'GOBIN', 'GOCACHE', 'GOMODCACHE', 'GOTOOLCHAIN',
	'GOPROXY', 'GONOPROXY', 'GOPRIVATE', 'GOSUMDB', 'GONOSUMDB', 'GONOSUMCHECK', 'GOINSECURE', 'GOVCS',
	'CARGO_.*', 'RUSTC', 'RUSTC_WRAPPER', 'RUSTC_WORKSPACE_WRAPPER', 'RUSTFLAGS', 'RUSTDOCFLAGS', 'RUSTUP_.*',
	'MAKEFLAGS', 'MFLAGS', 'GNUMAKEFLAGS', 'MAKEFILES',
	// git: the variables in git(1) and git-config(1) that pick its repository, configuration,
	// programs, transport, credentials or certificates, or write its traces (which can hold
	// credentials), the test settings built into git, some of which run programs, and the
	// directories from which git's Perl scripts load modules and git its message catalogues
	'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
	'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
	'GIT_IMPLICIT_WORK_TREE', 'GIT_QUARANTINE_PATH', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
	'GIT_REPLACE_REF_BASE', 'GIT_NAMESPACE', 'GIT_CONFIG.*', 'GIT_ATTR_.*', 'GIT_TEMPLATE_DIR',
	'GIT_EXEC_PATH', 'GIT_SHELL_PATH', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_PAGER', 'GIT_MAN_VIEWER',
	'GIT_EXTERNAL_DIFF', 'GIT_DIFF_TOOL', 'GIT_DIFFTOOL_EXTCMD', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT',
	'GIT_ASKPASS', 'GIT_PROXY_COMMAND', 'GIT_ALLOW_PROTOCOL', 'GIT_PROTOCOL_FROM_USER', 'GIT_PROTOCOL',
	'GIT_OVERRIDE_VIRTUAL_HOST', 'GIT_HTTP_PROXY_AUTHMETHOD', 'GIT_SSL_.*', 'GIT_PROXY_SSL_.*',
	'GIT_CURL_VERBOSE', 'GIT_TRACE.*', 'GIT_TEST_.*', 'GITPERLLIB', 'GIT_TEXTDOMAINDIR',
	// other version control, remote shells, and tools that run a configured command
	'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'SSH_SK_HELPER', 'SSH_SK_PROVIDER',
	'HGRCPATH', 'HGEDITOR', 'SVN_EDITOR', 'SVN_SSH', 'CVS_RSH', 'CVS_SERVER',
	'RSYNC_RSH', 'RSYNC_CONNECT_PROG', 'BORG_RSH', 'BORG_PASSCOMMAND', 'RESTIC_PASSWORD_COMMAND',
	'CURL_HOME', 'WGETRC', 'NETRC', 'GNUPGHOME', 'PSQLRC', 'PSQL_EDITOR', 'PSQL_EDITOR_LINENUMBER_ARG',
	'PSQL_PAGER', 'PSQL_WATCH_PAGER', 'PGPASSFILE', 'PGSERVICEFILE', 'MYSQL_HOME',
	'KRB5_CONFIG.*', 'KRB5_KTNAME', 'KRB5CCNAME', 'SSH_AUTH_SOCK', 'AUTHSTATE', 'VAR_ACE', 'USR_ACE', 'DLC_ACE',
	// cloud, container and deployment tools, including the workload identity variables
	// that Cronicle sets for a job (see IdentityToken.getJobEnv); for Docker and Helm, the
	// variables in the Docker CLI reference and in `helm --help`
	'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES', 'CLOUDSDK_.*',
	'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN',
	'AWS_ROLE_SESSION_NAME', 'AWS_CA_BUNDLE', 'AWS_ENDPOINT_URL.*', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE',
	'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_EC2_METADATA_SERVICE_ENDPOINT',
	'AZURE_CONFIG_DIR', 'AZURE_FEDERATED_TOKEN_FILE', 'AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_AUTHORITY_HOST',
	'AZURE_CLIENT_CERTIFICATE_PATH', 'IDENTITY_ENDPOINT', 'MSI_ENDPOINT',
	'KUBECONFIG', 'KUBE_EDITOR', 'KUBECTL_EXTERNAL_DIFF',
	'HELM_CACHE_HOME', 'HELM_CONFIG_HOME', 'HELM_DATA_HOME', 'HELM_PLUGINS', 'HELM_DRIVER_SQL_CONNECTION_STRING',
	'HELM_KUBE.*', 'HELM_REGISTRY_CONFIG', 'HELM_REPOSITORY_CACHE', 'HELM_REPOSITORY_CONFIG',
	'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY',
	'DOCKER_AUTH_CONFIG', 'DOCKER_CUSTOM_HEADERS', 'DOCKER_CONTENT_TRUST', 'DOCKER_CONTENT_TRUST_SERVER',
	'CONTAINER_HOST', 'CONTAINERS_CONF', 'CONTAINERS_REGISTRIES_CONF', 'REGISTRY_AUTH_FILE', 'RCLONE_CONFIG', 'ANSIBLE_.*',
	'TF_CLI_CONFIG_FILE', 'TERRAFORM_CONFIG', 'TF_CLI_ARGS.*', 'TF_PLUGIN_CACHE_DIR', 'TF_DATA_DIR',
	// proxies and TLS
	'HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'ALL_PROXY', 'NO_PROXY',
	'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SSLKEYLOGFILE', 'OPENSSL_.*', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
	'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED'
].join('|') + ')$' );
// Returns why a parameter cannot reach the job as an environment variable, or '' if it
// can.  Checked for the parameters of saved Plugins, when an Event is saved and when a job
// starts.  Only the names matter here: IDs that are not valid variable names (such as one
// that starts with a digit) cannot replace a variable, and upstream Cronicle allowed them.
exports.getParamEnvError = function(id) {
	if ((typeof(id) != 'string') || !id.match(/^\w+$/)) {
		return "Plugin Parameter ID is invalid (must be alphanumeric): " + id;
	}
	var name = id.toUpperCase();
	if (name.match(CRONICLE_NAMES)) {
		return "Plugin Parameter ID is reserved for the variables of Cronicle (environment variable " + name + "): " + id;
	}
	if (name.match(LOADER_NAMES)) {
		return "Plugin Parameter ID is reserved, as the environment variable " + name + " changes what the job loads or runs, or the credentials, connections or certificates it uses: " + id;
	}
	return '';
};

// Returns why a Plugin cannot be saved with this parameter ID, or '' if it can: on top of
// the reserved names, the ID of a new parameter must be a valid environment variable name.
exports.getParamIdError = function(id) {
	if ((typeof(id) != 'string') || !id.match(/^[A-Za-z_][A-Za-z0-9_]*$/)) {
		return "Plugin Parameter ID is invalid (must start with a letter or underscore, followed by letters, digits or underscores): " + id;
	}
	return exports.getParamEnvError(id);
};
