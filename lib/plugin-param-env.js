// Plugin parameters become environment variables of the job, named after the parameter
// ID in upper case (see launchLocalJob).  Whoever runs an event may supply their values,
// so a parameter must not be able to replace a variable that Cronicle sets for the job,
// or one that changes which code the job loads or how it runs.

// Names reserved by Cronicle: the variables it sets for the job, and its own configuration.
var CRONICLE_NAMES = /^(CRONICLE|CRONICLE_.*|JOB_.*)$/;

// Names whose value can make a program that jobs commonly run (a shell, the C library, a
// language runtime or package manager, git or ssh, an editor or pager, a cloud or container
// tool) run another program, load other code, or read a configuration file or directory
// whose settings can run commands; and names that pick the credentials of such a tool,
// where its traffic goes or which certificates it trusts.  The first groups follow the
// variables that glibc ignores for setuid programs (sysdeps/generic/unsecvars.h) and the
// ones that sudo removes from the environment of every command (initial_badenv_table in
// plugins/sudoers/env.c), plus PATH, for whose value the job runs whatever program it finds.
var LOADER_NAMES = new RegExp( '^(' + [
	// dynamic linkers and C library (glibc, macOS, AIX, HP-UX, IRIX)
	'LD_.*', 'DYLD_.*', '_RLD.*', 'LDR_.*', 'LIBPATH', 'SHLIB_PATH', 'GCONV_PATH', 'GETCONF_DIR',
	'GLIBC_TUNABLES', 'MALLOC_.*', 'LOCPATH', 'NLSPATH', 'PATH_LOCALE', 'TZDIR', 'TMPDIR', 'TMP', 'TEMP',
	'HOSTALIASES', 'LOCALDOMAIN', 'RES_OPTIONS', 'RESOLV_HOST_CONF', 'NIS_PATH',
	// command lookup and shells
	'PATH', 'CDPATH', 'IFS', 'ENV', 'BASH_ENV', 'BASHOPTS', 'SHELLOPTS', 'PS4', 'GLOBIGNORE',
	'FPATH', 'NULLCMD', 'READNULLCMD', 'ZDOTDIR', 'TMPPREFIX', 'SHELL', 'PROMPT_COMMAND',
	// home and configuration directories, read by most of the tools below
	'HOME', 'XDG_.*',
	// terminal databases
	'TERMINFO', 'TERMINFO_DIRS', 'TERMPATH', 'TERMCAP',
	// editors, pagers and other programs that tools start
	'EDITOR', 'VISUAL', 'PAGER', 'LESSOPEN', 'LESSCLOSE', 'MANPAGER', 'BROWSER',
	'SUDO_EDITOR', 'SUDO_ASKPASS', 'SYSTEMD_EDITOR', 'SYSTEMD_PAGER',
	// language runtimes and their package managers and build tools
	'NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE', 'NPM_CONFIG_.*', 'YARN_.*', 'COREPACK_.*',
	'PYTHON.*', 'PIP_.*', 'PERL.*', 'RUBY.*', 'GEM_HOME', 'GEM_PATH', 'BUNDLE_.*',
	'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'JAVA_OPTS', 'JAVA_HOME', 'CLASSPATH',
	'GRADLE_OPTS', 'GRADLE_USER_HOME', 'MAVEN_OPTS',
	'DOTNET_.*', 'CORECLR_.*', 'COMPLUS_.*', 'PHPRC', 'PHP_INI_SCAN_DIR', 'COMPOSER.*', 'LUA_.*',
	'GOFLAGS', 'GOENV', 'GOROOT', 'GOPATH', 'GOBIN', 'GOCACHE', 'GOMODCACHE', 'GOTOOLCHAIN',
	'GOPROXY', 'GONOPROXY', 'GOPRIVATE', 'GOSUMDB', 'GONOSUMDB', 'GONOSUMCHECK', 'GOINSECURE', 'GOVCS',
	'CARGO_.*', 'RUSTC', 'RUSTC_WRAPPER', 'RUSTC_WORKSPACE_WRAPPER', 'RUSTFLAGS', 'RUSTDOCFLAGS', 'RUSTUP_.*',
	'MAKEFLAGS', 'MFLAGS', 'GNUMAKEFLAGS', 'MAKEFILES',
	// version control, remote shells and other tools
	'GIT_.*', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'HGRCPATH', 'HGEDITOR', 'SVN_EDITOR', 'SVN_SSH',
	'CURL_HOME', 'WGETRC', 'GNUPGHOME', 'PSQLRC', 'PSQL_.*', 'MYSQL_HOME',
	'KRB5_CONFIG.*', 'KRB5_KTNAME', 'AUTHSTATE', 'VAR_ACE', 'USR_ACE', 'DLC_ACE',
	// cloud, container and deployment tools, including the workload identity variables
	// that Cronicle sets for a job (see IdentityToken.getJobEnv)
	'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES', 'CLOUDSDK_.*',
	'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN',
	'AWS_ROLE_SESSION_NAME', 'AWS_CA_BUNDLE', 'AWS_ENDPOINT_URL.*',
	'AZURE_CONFIG_DIR', 'AZURE_FEDERATED_TOKEN_FILE', 'AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_AUTHORITY_HOST',
	'KUBECONFIG', 'KUBE_EDITOR', 'KUBECTL_EXTERNAL_DIFF', 'HELM_.*', 'DOCKER_.*', 'ANSIBLE_.*',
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
