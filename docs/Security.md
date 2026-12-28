# Security

## Overview

This document describes security-related behavior of Cronice, a fork of [Cronicle](https://github.com/jhuckaby/Cronicle), what to check when upgrading, and how to report a vulnerability (see [Coordinated vulnerability disclosure](#coordinated-vulnerability-disclosure)).

## API key attribution and older records

Cronicle uses the non-secret API key ID and title for object and audit attribution. Authentication keys supplied in request headers, query strings, or JSON bodies are removed from request data before authenticated API operations proceed.

Older releases stored raw API keys in categories, events, and audit records. Category and event responses, login data, browser updates, and job detail responses now omit the legacy `api_key` attribution field. This response filtering does not erase historical storage, logs, backups, or copies already retrieved by a user.

When upgrading an affected installation, revoke and replace keys that were used to create categories or events, or otherwise exposed in historical records. Update the integrations that use those keys, and review retained records and logs for cleanup. Upgrading alone does not invalidate an exposed key.

## Job log tokens

Job log tokens expire after 60 seconds and are signed for a specific operation, job or log path, and destination server. Watching, live downloads, archived downloads, and worker log fetch/delete each use separate scopes. The UI requests fresh tokens when opening or downloading a log, and reconnecting a watcher requests a new watch token. Expiration does not interrupt an established stream.

Watch and fetch/delete tokens are single-use, with an in-memory replay cache that resets when the process restarts. Download tokens may be reused until they expire. Worker log fetch/delete uses POST with an `Authorization: Bearer` header and the log path in the request body, keeping its credentials out of URLs.

Please upgrade all servers in the cluster together and reload open browser pages. The old static tokens and GET requests to the worker fetch/delete endpoint are no longer accepted.

## Chain reactions and restricted accounts

Chain reactions are unavailable to non-administrator users and API Keys with either category restrictions (`cat_limit`) or server group restrictions (`grp_limit`) enabled. This applies even if the allowlist currently includes every category or server group. Administrators are exempt from the account restriction, but cannot remove an event or job's permanent restriction.

Cronicle enforces this policy with a server-owned Boolean field named `chain_disabled`:

| Action | Result |
|--------|--------|
| A restricted account creates an event | The saved event receives `chain_disabled: true`. |
| A restricted account edits an existing event | A successful edit permanently flags that event, even if only its title or timing changed. |
| Anyone later edits a flagged event | The flag remains set, including administrator edits and changes to the original account's privileges. |
| A flagged event runs automatically or manually | Its jobs inherit the flag. |
| A restricted account manually runs an unflagged event without saved chains | Only that job is flagged. The saved event is unchanged by the run request. |
| A restricted account tries to run an event with a saved success or failure chain | The run request is rejected, including for read-only runners. |
| A restricted account edits a running job | A successful update permanently flags that job. |
| A flagged job updates its source event | If job-driven event updates are enabled, the event also receives the permanent flag. |

The UI, APIs, and plugin responses cannot clear `chain_disabled`. Supplying `false`, `null`, zero, or omitting the field does not remove an existing flag. The field is not a user-configurable switch. Creating another event with an existing event ID is rejected.

Restricted accounts cannot configure nonempty `chain`, `chain_error`, or `chain_params` values. Nobody, including an administrator, can add these settings to a flagged event or job. Empty values may clear old settings. An API edit that omits old chain settings may leave them stored, but the permanent flag prevents their execution. The event editor explains the restriction and clears those settings when saving.

The restriction applies to success chains, failure chains, scheduler launch-failure chains, and chains requested dynamically through plugin output. Blocked runtime attempts are logged. Normal job execution and non-chain updates continue. The flag survives queues, delayed retries, detached execution, and shutdown reruns. Queued launches also check the current event's flag, and chain execution checks the current source event in case it was flagged after a job started.

A flagged event can still be the target of a chain started by an unrestricted event and job. It runs with its restriction intact and cannot start another chain. Unrestricted accounts retain chain reactions for unflagged events and jobs.

### Upgrading existing installations

There is no automatic migration or retrospective scan of event ownership, edit history, or current account privileges. Existing events without `chain_disabled` remain unflagged until a restricted account successfully edits them. Changing an account's privileges alone does not flag its saved events or already-running jobs. Existing scheduled events may therefore continue to initiate chains after upgrading, including chains requested by their plugins.

Please review existing events and scripts that restricted accounts could previously edit. Remove unwanted chains and dynamic chain directives, or save the event through a restricted account to apply the permanent restriction. Disabling an event does not stop an already-running job; review and abort those jobs separately when needed.

There is no UI or API operation to re-enable chaining on a flagged event. If chaining is needed again, an administrator or unrestricted account must review the event and its plugin parameters, then create a new event with a new ID. Review incoming chain references and integrations when replacing an event. Keep events that need chaining under unrestricted-account management, since any later successful restricted-account edit permanently disables their outgoing chains.

## Chain reaction targets

A chain reaction runs its target event, so users and API Keys that are not administrators can only set an event as a new `chain` or `chain_error` target of an event if they could run it themselves: they need the `run_events` privilege, the target must exist, and they must have access to its category and server group.  Only administrators can set an event with a [workload identity](WorkloadIdentity.md) as a target.  Targets that are already set may stay, as the event editor sends them with every save.

The server records the `chain` and `chain_error` targets that an administrator set on an event, each on its own, in the server-owned `chain_admin` field, which clients cannot set.  Only a target that the administrator changes is recorded: the event editor sends the targets with every save, so saving the event for another reason does not approve a target that someone else set.  To approve such a target, an administrator clears the chain reaction, saves the event, then sets the target again.  A target that the administrator clears is no longer approved.  Targets set by anyone else, or by a job through `update_event`, are not recorded, and leave the approval of the other key as it is.  When a chain reaction starts and its target has a workload identity, it runs only if the source event names the target in its saved `chain` or `chain_error`, and an administrator set that target for that key.  Otherwise the chain is blocked and logged, and the failure recipients of the source job get an e-mail.  This covers a target that got its identity after someone else set the chain, and a target named only in the [JSON output](Plugins.md#chain-reaction-control) of a job.  Targets without an identity start as before.

Chains are unavailable to restricted accounts (see above), and the other accounts have access to every category and server group, so a target that moves to another category later still starts.  A job can still name any event without an identity as a target in its JSON output, and `update_job` can still change the targets of a running job.

## What only administrators see

A Plugin can hold secrets, in its `env`, its command or a hidden parameter. Only administrators get these values from the API and the web UI:

| Value | Other users and API Keys |
|-------|--------------------------|
| `command`, `cwd`, `uid`, `gid` and `env` of a Plugin, and the copy of them in a job | Left out |
| The default of a hidden Plugin parameter | Left out |
| The value of a hidden Plugin parameter in the `params` of an event or job, and any parameter that the Plugin does not have | Left out |

An event that such a user saves keeps the hidden parameters it has, and values that the user sends for hidden parameters are ignored without an error. Web hooks leave out the same values, whoever started the job. The job itself still gets all of them, so its output and log can show them to everyone who may see the job.

## Workload identity tokens

Events can give their jobs short-lived OIDC tokens for cloud access (see [Workload Identity](WorkloadIdentity.md)).  Only administrators can set an event's identity, delete an event that has one, or change the Plugin, Plugin parameters, target or [release source](Releases.md#who-can-change-it) of such an event, because those decide what runs with the cloud access.  Only administrators decide where the output of its jobs goes as well: the web hook, the notifications and the chain reactions (see [Who Can Change It](WorkloadIdentity.md#who-can-change-it), which also explains why such jobs should chain only to events with an identity).  Non-administrators who run such an event cannot override its parameters or target, chain reactions into it ignore `chain_params`, runs queued before the identity was added use the saved Plugin, parameters, target and release source, and jobs launched before it cannot change them through `update_event`.  Tokens are written to files readable only by the job's user, are never logged or stored with the job, and are deleted when the job ends.  The private signing keys are stored in storage under `global/identity_keys`, so every server in the cluster can read them, and tokens travel between servers over plain HTTP unless `https` and `https_force` are enabled.  See [Security Notes and Limitations](WorkloadIdentity.md#security-notes-and-limitations).

## Job isolation

Jobs that run as the same user can read each other's files, including workload identity tokens.  An [isolated](Isolation.md) event runs each job as a temporary user that systemd allocates for that run only, so its token files, log, working directory and release are readable by that job alone, and the job can write nowhere else.  What an isolated job can and cannot do is listed in its [threat model](Isolation.md#threat-model).

## Configuration source key

An API Key with the `apply_config` privilege sets the events of its configuration source as an administrator would, including their [workload identity](WorkloadIdentity.md), chain reactions into events with an identity, and release sources.  Give the privilege only to the key of the CI job that applies the configuration after a merge, keep the key where no pull request job can get it (such as a GitHub environment limited to the default branch), and protect that branch, as whoever can merge there decides what those events run.  Pull request checks plan with a dry run, which takes a key without privileges.  Such a key cannot have category or server group limits.  Only `apply_config` and the API Key that manages a name set which manager an object has (`managed_by`); other callers cannot, as removing an object from its source deletes it.  See [Configuration as Code](ApplyConfig.md#threat-model).

## Manager key

An API Key with **Manages** set (see [Managed Events and Categories](APIReference.md#managed-events-and-categories)) is the only account that changes or deletes the objects with its name, and that marks other objects with it, within its privileges.  Keep it with the tool that manages those objects, as the configuration source key above.  An administrator's session cannot change such objects either, but can give the name to another key, which is how a lost manager key is replaced.

## Release callback

The optional release callback (`POST /release-callback`, or `POST /release-callback/<digest>` with a path token) is the only Cronicle endpoint meant to be reachable from the internet.  It is authenticated with an HMAC-SHA256 signature, answers every request the same way, and can only ask for an early check of a configured repository: it never chooses what gets installed.  Set `releases.callback_token` so that the path cannot be guessed, and expose only that path through your reverse proxy or tunnel.  See the [callback threat model](Releases.md#callback-threat-model).

## Cluster authentication

All servers of a cluster share the [secret_key](Configuration.md#secret_key), and the servers authenticate each other with it in both directions: each one proves that it holds the key by signing a random challenge that the other server chose, with HMAC-SHA256.  A server compares the signatures it receives in constant time.

- **Cluster connections.**  The primary server opens a socket.io connection to each other server and sends a challenge.  The other server answers with its hostname, a challenge of its own, and a signature of both challenges and both hostnames.  Only once that signature is valid does the primary server sign the other server's challenge, with both hostnames and its clock time, to authenticate as the primary server.  Until then, the primary server sends it nothing else (jobs, workload identity tokens and commands sent to it in the meantime are held back) and ignores what it sends (status, finished jobs, job logs).  The other server takes commands, pings (whose absence makes a backup server take over) and notices of changed server groups only from a primary server that authenticated this way, so a client without the key cannot delay a failover.  A server that answers with a wrong signature or under another hostname than the one in the cluster, or does not answer within 10 seconds (such as a Cronicle v1 server), is dropped from the cluster until the primary server restarts, and the primary server logs the reason as an error, also in the activity log.
- **Add Server.**  The request of the primary server carries a challenge and is signed with the key and the time.  The server answers with a signature of that challenge, the primary server's hostname, and its own hostname and IP address, under which it is then added.  A host that answers without a valid signature is not added and gets no connection from the primary server.
- **Replay.**  A signature names what it is for, the primary server, the other server and the challenges of one exchange, and a server accepts a signature of its own challenge only once.  So a signature captured on the network, or received by a server, does not authenticate on another server, in another connection, or for another purpose.  A captured Add Server request can be sent again within the window, but it only gets an answer, which grants nothing.
- **Clocks.**  The primary server's signatures include its time, which the other server accepts only within [remote_server_auth_window](Configuration.md#remote_server_auth_window).

What this does not protect against:

- **Eavesdropping.**  Cluster traffic, including jobs, their output and workload identity tokens, is not encrypted unless `https` and `https_force` are enabled (see [Web Server Configuration](Configuration.md#web-server-configuration)), so anyone who can read the network between the servers can read it.
- **An attacker in the middle.**  Without TLS, an attacker who can intercept and change the traffic between two servers (for example by taking over the address of one of them) can relay the handshake between the real servers and then read or inject messages on that connection.  Enable `https` and `https_force` with certificates the servers trust, or keep cluster traffic on a network you trust.
- **A leaked key.**  Anyone who holds the secret key is a full member of the cluster and can act as its primary server.  Protect it like a password, and replace it on all servers at once if it leaks.
- **Who answers Add Server.**  The primary server adds the server under the hostname and IP address the server signed, which may differ from the address you typed: a host at that address that only relays the request to another member of the cluster makes the primary server add that member.
- **Failover checks.**  Before a backup server takes over, it asks each server ranked above it for `/app/status` over HTTP, and that answer is not signed.  Whatever answers at such a server's address with `{"code":0}` makes the backup server stand down, so an attacker who can answer there can delay a failover while the primary server is down.  Enable `https` and `https_force`, or keep cluster traffic on a network you trust.
- **Nearby servers.**  The UDP heartbeats on [udp_broadcast_port](Configuration.md#udp_broadcast_port) are not authenticated, so anyone on the network can announce a server under any hostname.  They only fill the list of nearby servers in the Servers tab, and adding a server from that list still requires the key (see Add Server above).  The list keeps only the hostname (up to 253 characters) and the IP address (up to 64) of each server, and holds at most 1,000 servers: once it is full, heartbeats under new hostnames are ignored until listed servers stop sending them and are pruned after [master_ping_timeout](Configuration.md#master_ping_timeout), while listed servers keep being refreshed.  So a flood of heartbeats under made-up hostnames can keep a new server out of the list, but not out of the cluster, as it can still be added by hand.  The primary sends the list to signed-in users at most once a second, not once per new server.  Likewise, heartbeats ignored because the list is full, heartbeats with an invalid hostname or IP address, and UDP messages that fail to parse are counted and logged once a second (at debug level 9, and parse failures as errors), with the count but not the message (for invalid heartbeats, with the address and port of the last sender, so a misconfigured server can be found).  Only accepted heartbeats are logged one by one: each one at debug level 10, and on the primary, each server seen for the first time at debug level 6.  So a flood writes the logs once per packet only at debug level 10, and at debug level 6 at most once per new server, which the limit of the list keeps to 1,000 lines until listed servers are pruned.  Set `udp_broadcast_port` to `0` to turn them off.

All servers of a cluster must run a Cronice version with this protocol: Cronicle v1 and earlier Cronice versions cannot join, and servers running them are refused with an error that names the reason (see [Migrating from Cronicle v1](../README.md#migrating-from-cronicle-v1)).

## Coordinated vulnerability disclosure

Cronice follows the [coordinated vulnerability disclosure](https://en.wikipedia.org/wiki/Coordinated_vulnerability_disclosure) model. If you believe you have found a security vulnerability in Cronice, please report it privately as described below. Do not open a public issue or pull request, and do not disclose the vulnerability to third parties before a fix is published.

## Contact Options

Report vulnerabilities through GitHub's private vulnerability reporting: [report a vulnerability](https://github.com/BeerSolutions/Cronice/security/advisories/new). You need a GitHub account for this. Cronice has no security email address.

Cronice is a fork of [Cronicle](https://github.com/jhuckaby/Cronicle). If the vulnerability is also present in Cronicle, please report it to the Cronicle project as well, through its own [private vulnerability reporting](https://github.com/jhuckaby/Cronicle/security/advisories/new).

## Process

1. You report the vulnerability privately.
2. The report is reviewed in the private advisory, where you may be asked for more details.
3. The vulnerability is reproduced and fixed.
4. The fix is merged into `master`, and the advisory is published in the [security advisories](https://github.com/BeerSolutions/Cronice/security/advisories) of this repository.

## Credit

Reporters are credited in the published advisory, unless they prefer to remain anonymous.
