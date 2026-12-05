// Mutual authentication of the servers of a cluster.  No external dependencies.
//
// All servers of a cluster share the secret key.  A server proves that it holds the key by signing
// a random challenge chosen by the other server, so a signature can neither be prepared in advance
// nor replayed.  Each signature names what it is for, the primary server, the other server and the
// challenges of the exchange, so it is never valid for another purpose, another server or another
// connection.  The servers compare signatures in constant time.

var crypto = require('crypto');

var PROTOCOL = 'cronice-cluster-v2';

module.exports = {

	createChallenge: function() {
		// a random challenge for the other server to sign
		return crypto.randomBytes(32).toString('hex');
	},

	isChallenge: function(value) {
		return (typeof(value) == 'string') && /^[a-f0-9]{64}$/.test(value);
	},

	sign: function(secret, purpose, fields) {
		// The fields are encoded as a JSON array, so a hostname cannot shift its text into another field
		return crypto.createHmac( 'sha256', String(secret) )
			.update( JSON.stringify( [ PROTOCOL, purpose ].concat(fields) ) ).digest('hex');
	},

	verify: function(secret, signature, purpose, fields) {
		// Check a signature of the other server in constant time.  Fields that are not strings or
		// numbers (such as a hostname in a malformed message) never match.
		if ((typeof(signature) != 'string') || !/^[a-f0-9]{64}$/.test(signature)) return false;
		var valid = fields.every( function(field) {
			return (typeof(field) == 'string') || (typeof(field) == 'number');
		} );
		if (!valid) return false;
		var expected = Buffer.from( this.sign(secret, purpose, fields), 'hex' );
		return crypto.timingSafeEqual( expected, Buffer.from(signature, 'hex') );
	}

};
