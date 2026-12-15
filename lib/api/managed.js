// Cronice API Layer - Managed Events and Categories
// Released under the MIT License

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var IdentityToken = require('../identity-token.js');

// The name of a manager: the source of apply_config, or what an API Key manages (its
// manages property).  It is shown in the web UI and written into each object it manages.
var RE_MANAGER = /^[A-Za-z0-9][\w\-\.\/]{0,99}$/;

// apply_config reads the names that API Keys manage while it holds this lock, and they
// change only while it is held.
var MANAGERS_LOCK = 'cronicle/apply_config';

var stringify = function(value) {
	// null for values nested too deeply to compare (they are refused)
	try { return IdentityToken.stableStringify(value); }
	catch (err) { return null; }
};

module.exports = Class.create({

	// An Event or Category with managed_by belongs to the manager of that name: the API Key
	// whose manages property holds the name, or, if no key does, the apply_config source of
	// that name.  Only the manager changes and deletes it, and sets or removes managed_by.
	// Others may still switch it on and off, run its jobs and abort them.
	managedChangeKeys: { id: 1, enabled: 1, abort_jobs: 1, reset_cursor: 1 },

	isManagerName: function(name) {
		return (typeof(name) == 'string') && !!name.match(RE_MANAGER);
	},

	getKeyManager: function(session, user) {
		// The name that an API Key manages, or '' for a key that manages nothing.  Only an API
		// Key session counts: a user changes the fields of their own account (user/update), so
		// a user record is never a manager, whatever it holds.
		if (!session || (session.type != 'api') || !user) return '';
		return this.isManagerName(user.manages) ? user.manages : '';
	},

	getManagedChangeError: function(type, existing, updates) {
		// An error message if the update changes an object managed by someone else in another
		// way than allowed above.  Unchanged values pass, as the web UI sends some of them with
		// every change.
		var self = this;
		var changed = Object.keys(updates).filter( function(key) {
			if (Object.prototype.hasOwnProperty.call(self.managedChangeKeys, key)) return false;
			var value = stringify( updates[key] );
			return (value === null) || (value !== stringify(existing[key]));
		} );
		if (!changed.length) return '';
		return "This " + type + " is managed by '" + existing.managed_by + "', so only its manager can change " +
			changed.join(', ') + " (with apply_config, or with the API Key that manages it).  Here it can only be enabled or disabled" +
			((type == 'event') ? ", run, and its jobs aborted." : ".");
	},

	getManagedDeleteError: function(type, existing, session, user) {
		// An error message if the user may not delete the object, as someone else manages it.
		var current = existing.managed_by || '';
		if (!current || (current === this.getKeyManager(session, user))) return '';
		return "This " + type + " is managed by '" + current + "', so only its manager can delete it " +
			"(by removing it from its apply_config source, or with the API Key that manages it).";
	},

	takeManagedBy: function(session, user, type, existing, params) {
		// create_event, update_event, create_category, update_category: check the update
		// against the manager of the object (existing, or null for a new one), and the
		// managed_by that it sends, if any.  Only the manager's own API Key sets managed_by to
		// its name or removes it (''), and it changes the object like an unmanaged one.  An
		// unchanged managed_by passes, as get_event returns it.  Returns an error message,
		// and leaves in params the managed_by to save, if it changes.
		var current = (existing && existing.managed_by) || '';
		var own = this.getKeyManager(session, user);
		var has_marker = ('managed_by' in params);
		var marker = params.managed_by;
		delete params.managed_by;

		if (has_marker && (marker !== current)) {
			if ((typeof(marker) != 'string') || (marker && !this.isManagerName(marker))) {
				return "Malformed managed_by parameter: the name of a manager, or '' to remove it.";
			}
			if (!own) return "Only the API Key that manages '" + (marker || current) + "' can set or remove managed_by.";
			if (current && (current !== own)) return "This " + type + " is managed by '" + current + "', and this API Key manages '" + own + "'.";
			if (marker && (marker !== own)) return "This API Key manages '" + own + "', not '" + marker + "'.";
			params.managed_by = marker;
		}

		if (current && (current !== own)) return this.getManagedChangeError( type, existing, params );
		return '';
	},

	getManagedCriteria: function(managed_by) {
		// listFind criteria that match only an object of this manager (falsy: an unmanaged
		// object), so that a change checked against an object is not saved after its
		// manager changed or deleted it.
		return { test: function(value) { return managed_by ? (value === managed_by) : !value; } };
	},

	changeManages: function(id, manages, callback, next) {
		// create_api_key (id ''), update_api_key and delete_api_key (manages ''): the key
		// with this ID is to manage this name (undefined: the one it has).  Calls next(done,
		// holder) with the lock of apply_config held: done unlocks it and responds, and holder
		// is the other key that has the name, which gives it up (see releaseManages) once the
		// key is saved.  So a name moves from key to key in one call, and a source never
		// changes hands on the way.  A key keeps a name that objects carry, unless another key
		// takes it: without a key, they would belong to the apply_config source of that name.
		var self = this;
		if (manages && !this.isManagerName(manages)) {
			return this.doError('api_key', "Malformed manages parameter: letters, digits, and - _ . / (up to 100 characters), starting with a letter or digit.", callback);
		}
		this.storage.lock( MANAGERS_LOCK, true, function() {
			var done = function(resp) {
				self.storage.unlock( MANAGERS_LOCK );
				callback( resp );
			};
			self.loadApplyState( function(err, state) {
				if (err) return self.doError('api_key', "Failed to read the API Keys: " + err, done);
				
				var key = id ? state.api_keys.filter( function(item) { return item.id === id; } )[0] : null;
				var old = (key && key.manages) || '';
				var name = (manages === undefined) ? old : manages;
				var holder = name ? state.api_keys.filter( function(item) { return (item.manages === name) && (item.id !== id); } )[0] : null;
				if (!old || (old === name)) return next( done, holder || null );
				
				var count = state.schedule.concat( state.categories ).filter( function(item) { return item.managed_by === old; } ).length;
				if (count) {
					return self.doError('api_key', "This API Key manages '" + old + "', which " + count + " events and categories carry.  " +
						"Give the name to another API Key first (it takes the name from this one), or remove managed_by from them with this key.", done);
				}
				next( done, holder || null );
			} );
		} );
	},
	
	releaseManages: function(args, holder, callback) {
		// after changeManages: the key that held the name gives it up to the key just saved
		var self = this;
		if (!holder) return callback();
		var updates = { manages: '', modified: Tools.timeNow(true) };
		this.storage.listFindUpdate( 'global/api_keys', { id: holder.id }, updates, function(err, api_key) {
			if (err) return callback(err);
			self.logTransaction('apikey_update', api_key.title, self.getClientInfo(args, { api_key: api_key }));
			self.logActivity('apikey_update', { api_key: api_key }, args);
			callback();
		} );
	}

} );
