// Cronice Event properties
// Released under the MIT License

// The properties that a client may set on an Event (see "Event Data Format" in
// docs/APIReference.md).  create_event and update_event save nothing else, and apply_config
// refuses anything else.  Cronice sets the others itself, such as created and username.
module.exports = [
	'id', 'title', 'enabled', 'category', 'target', 'plugin', 'params', 'timing', 'timezone',
	'algo', 'multiplex', 'stagger', 'max_children', 'timeout', 'catch_up', 'detached', 'queue',
	'queue_max', 'chain', 'chain_error', 'chain_params', 'notify_success', 'notify_fail',
	'web_hook', 'cpu_limit', 'cpu_sustain', 'memory_limit', 'memory_sustain', 'log_max_size',
	'retries', 'retry_delay', 'notes', 'identity', 'release', 'isolated', 'keep_state'
];
