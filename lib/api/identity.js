// Cronicle API Layer - Workload Identity
// Signing key export and rotation.  The JWKS contains public keys only.

var Class = require("pixl-class");
var Tools = require("pixl-tools");
var IdentityToken = require('../identity-token.js');

module.exports = Class.create({

	api_get_identity_keys: function(args, callback) {
		// get issuer, public JWKS (for upload to a cloud provider) and key metadata
		var self = this;
		if (!this.requireMaster(args, callback)) return;

		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireAdmin(session, user, callback)) return;

			if (!self.identityKeys) return self.doError('identity', "Signing keys are not loaded.", callback);
			callback( self.getIdentityKeysResponse() );
		} );
	},

	api_rotate_identity_keys: function(args, callback) {
		// promote the next key to signing, retire the current key, add a new next key
		var self = this;
		if (!this.requireMaster(args, callback)) return;

		this.loadSession(args, function(err, session, user) {
			if (err) return self.doError('session', err.message, callback);
			if (!self.requireAdmin(session, user, callback)) return;

			args.user = user;
			args.session = session;

			self.rotateIdentityKeys( function(err, set) {
				if (err) return self.doError('identity', "Failed to rotate signing keys: " + err.message, callback);

				var current = IdentityToken.getSigningKey(set);
				self.logTransaction('identity_keys_rotate', current.kid, self.getClientInfo(args, { kid: current.kid }));
				callback( self.getIdentityKeysResponse() );
			} );
		} );
	},

	getIdentityKeysResponse: function() {
		return {
			code: 0,
			issuer: this.getIdentityIssuer(),
			jwks: IdentityToken.getPublicJWKS( this.identityKeys, Tools.timeNow(true) ),
			keys: IdentityToken.getKeySummary( this.identityKeys )
		};
	}

});
