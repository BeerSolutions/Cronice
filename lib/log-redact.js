// Masks secrets in what pixl-server logs about the configuration.  No external dependencies.

var REDACTED = '(redacted)';

// The last word of a configuration key that holds a secret, such as `secret_key`,
// `oidc.client_secret`, `releases.github.token` or `mail_options.auth.pass`.
var SECRET_WORDS = { secret: 1, password: 1, passwd: 1, pass: 1, passphrase: 1, token: 1, credentials: 1 };

// The word before a trailing `key`, such as `api_key` or `secretAccessKey`.
var SECRET_KEY_KINDS = { secret: 1, api: 1, access: 1, private: 1 };

// Keys named like a secret that hold the path of a file: the key file that Google client
// libraries read, usually set in `job_env`.  The keys under `User.email_templates`, such as
// `changed_password`, also hold file paths.
var FILE_PATH_KEYS = { google_application_credentials: 1 };
var FILE_PATH_PARENTS = { email_templates: 1 };

module.exports = {
	
	REDACTED: REDACTED,
	
	isSecretName: function(name) {
		// Split a key, a dotted or slashed path, or an environment variable name into its keys
		// ("oidc/client_secret", "CRONICLE_releases__github__token"), and the last two keys into
		// words ("client_secret", "secretAccessKey").
		var keys = String(name).split(/[.\/]|__/);
		var getWords = function(key) {
			return String(key || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter( function(word) { return !!word; } );
		};
		var words = getWords( keys[ keys.length - 1 ] );
		var parent = getWords( keys[ keys.length - 2 ] );
		var last = words[ words.length - 1 ] || '';
		var prev = words[ words.length - 2 ] || '';
		
		if (FILE_PATH_KEYS[ words.join('_') ] || FILE_PATH_PARENTS[ parent.join('_') ]) return false;
		if (SECRET_WORDS[last]) return true;
		if ((last == 'key') && SECRET_KEY_KINDS[prev]) return true;
		if ((last == 'id') && (prev == 'key') && (words[ words.length - 3 ] == 'access')) return true;
		return false;
	},
	
	redact: function(value, name) {
		// Copy a configuration object, with the values of secret keys replaced
		// (only arrays and plain objects, so an Error or other class instance is logged as it is).
		// The optional name is the key or path that holds the value.
		var self = this;
		if (Array.isArray(value)) return value.map( function(item) { return self.redact(item, name); } );
		if (!value || (typeof(value) != 'object')) return value;
		var proto = Object.getPrototypeOf(value);
		if (proto && (proto !== Object.prototype)) return value;
		
		var copy = {};
		for (var key in value) {
			var path = name ? (name + '.' + key) : key;
			copy[key] = this.isSecretName(path) ? REDACTED : this.redact( value[key], path );
		}
		return copy;
	},
	
	install: function(server) {
		// pixl-server logs the whole configuration at debug level 10 on startup and at level 9 on
		// every reload, and each override from `CRONICLE_*` variables and the overrides file at level 9,
		// secrets included.  Its own logDebug is the only way these reach the log, so mask them there.
		var self = this;
		var logDebug = server.logDebug;
		if (logDebug._redacting) return;
		
		server.logDebug = function(level, msg, data) {
			// an override is logged as its name in the message and its value alone as the data,
			// which may be an object holding secrets of its own
			var match = (typeof(msg) == 'string') && msg.match(/^Applying (?:env )?config override: (.+)$/);
			if (match) data = self.isSecretName(match[1]) ? REDACTED : self.redact(data, match[1]);
			else data = self.redact(data);
			
			return logDebug.call( this, level, msg, data );
		};
		server.logDebug._redacting = true;
	}

};
