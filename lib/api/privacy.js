// Cronice API Layer - What only administrators may see of Plugins and jobs
// Released under the MIT License

var Class = require("pixl-class");
var Tools = require("pixl-tools");

// Plugin properties that only administrators set.  A job starts with a copy of them.
var PLUGIN_KEYS = { command: 1, cwd: 1, uid: 1, gid: 1, env: 1 };

module.exports = Class.create({
	
	visiblePluginParams: null,
	
	trackPluginParams: function(plugin) {
		// Remember which params of a Plugin are not hidden, as Events and jobs hold only values.
		if (!this.visiblePluginParams) this.visiblePluginParams = new Map();
		var params = Array.isArray(plugin.params) ? plugin.params : [];
		this.visiblePluginParams.set( plugin.id, params.filter( function(param) {
			return param && (param.type != 'hidden');
		} ).map( function(param) { return param.id; } ) );
	},
	
	trackAllPluginParams: function(plugins) {
		// replace what is known with the current list of Plugins
		this.visiblePluginParams = new Map();
		(plugins || []).forEach( this.trackPluginParams.bind(this) );
	},
	
	hideJobSecrets: function(item) {
		// Copy of an Event or job without the values of hidden Plugin params, and without what
		// a job copies from its Plugin.  Only params known to be visible stay, so a Plugin that
		// was deleted, or a param that it no longer has, does not reveal an old hidden value.
		item = Tools.copyHashRemoveKeys( item, PLUGIN_KEYS );
		if (Tools.isaHash(item.params)) {
			var visible = (this.visiblePluginParams && this.visiblePluginParams.get(item.plugin)) || [];
			var params = {};
			visible.forEach( function(id) {
				if (Object.prototype.hasOwnProperty.call(item.params, id)) params[id] = item.params[id];
			} );
			item.params = params;
		}
		return item;
	},
	
	hidePluginSecrets: function(plugin) {
		// copy of a Plugin with what the event editor needs
		plugin = Tools.copyHashRemoveKeys( plugin, PLUGIN_KEYS );
		if (Array.isArray(plugin.params)) {
			plugin.params = plugin.params.map( function(param) {
				return (param && (param.type == 'hidden')) ? Tools.copyHashRemoveKeys( param, { value: 1 } ) : param;
			} );
		}
		return plugin;
	},
	
	getItemForUser: function(user, item) {
		// an Event or job as this user may see it
		item = this.stripLegacyAPIKey(item);
		return this.hasPrivilege(user, 'admin') ? item : this.hideJobSecrets(item);
	},
	
	getPluginsForUser: function(user, plugins) {
		return this.hasPrivilege(user, 'admin') ? plugins : plugins.map( this.hidePluginSecrets, this );
	},
	
	keepHiddenParams: function(user, event, updates, plugin) {
		// A user who gets an Event without its hidden params sends it back without them, so an
		// update keeps the saved ones.  Jobs always use the value in the Plugin (see launchJob).
		if (this.hasPrivilege(user, 'admin')) return;
		if (!Tools.isaHash(updates.params)) {
			// The saved params stay.  Another Plugin may show a param that this one hides, so
			// it takes over only what the user can see.
			if ((plugin.id === event.plugin) || !Tools.isaHash(event.params)) return;
			updates.params = this.hideJobSecrets(event).params;
		}
		var saved = ((plugin.id === event.plugin) && Tools.isaHash(event.params)) ? event.params : {};
		var hasOwn = Object.prototype.hasOwnProperty;
		var types = new Map( (plugin.params || []).map( function(param) { return [param.id, param.type]; } ) );
		
		types.forEach( function(type, id) {
			if (type == 'hidden') delete updates.params[id];
		} );
		Object.keys(saved).forEach( function(id) {
			// a param that the Plugin no longer has is not shown either (see hideJobSecrets)
			var hidden = !types.has(id) || (types.get(id) == 'hidden');
			if (hidden && !hasOwn.call(updates.params, id)) updates.params[id] = saved[id];
		} );
	}
	
});
