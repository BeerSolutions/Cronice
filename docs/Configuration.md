&larr; *[Return to the main document](https://github.com/jhuckaby/Cronicle/blob/master/README.md)*

<hr/>

<!-- toc -->
- [Configuration](#configuration)
	* [Basics](#basics)
		+ [base_app_url](#base_app_url)
		+ [email_from](#email_from)
		+ [smtp_hostname](#smtp_hostname)
		+ [smtp_port](#smtp_port)
		+ [mail_options](#mail_options)
		+ [secret_key](#secret_key)
		+ [log_dir](#log_dir)
		+ [log_filename](#log_filename)
		+ [log_columns](#log_columns)
		+ [log_archive_path](#log_archive_path)
		+ [copy_job_logs_to](#copy_job_logs_to)
		+ [queue_dir](#queue_dir)
		+ [pid_file](#pid_file)
		+ [debug_level](#debug_level)
		+ [maintenance](#maintenance)
		+ [list_row_max](#list_row_max)
		+ [job_data_expire_days](#job_data_expire_days)
		+ [child_kill_timeout](#child_kill_timeout)
		+ [dead_job_timeout](#dead_job_timeout)
		+ [master_ping_freq](#master_ping_freq)
		+ [master_ping_timeout](#master_ping_timeout)
		+ [remote_server_auth_window](#remote_server_auth_window)
		+ [udp_broadcast_port](#udp_broadcast_port)
		+ [scheduler_startup_grace](#scheduler_startup_grace)
		+ [universal_web_hook](#universal_web_hook)
		+ [web_hook_custom_data](#web_hook_custom_data)
		+ [web_hook_custom_opts](#web_hook_custom_opts)
		+ [web_hook_text_templates](#web_hook_text_templates)
		+ [job_memory_max](#job_memory_max)
		+ [job_memory_sustain](#job_memory_sustain)
		+ [job_cpu_max](#job_cpu_max)
		+ [job_cpu_sustain](#job_cpu_sustain)
		+ [job_log_max_size](#job_log_max_size)
		+ [job_env](#job_env)
		+ [server_comm_use_hostnames](#server_comm_use_hostnames)
		+ [web_direct_connect](#web_direct_connect)
		+ [web_socket_use_hostnames](#web_socket_use_hostnames)
		+ [socket_io_transports](#socket_io_transports)
		+ [remote_server_port](#remote_server_port)
		+ [max_jobs](#max_jobs)
		+ [max_emails_per_day](#max_emails_per_day)
		+ [identity_issuer](#identity_issuer)
		+ [releases](#releases)
	* [Storage Configuration](#storage-configuration)
		+ [Filesystem](#filesystem)
		+ [Couchbase](#couchbase)
		+ [Amazon S3](#amazon-s3)
		+ [S3 Compatible Services](#s3-compatible-services)
	* [Web Server Configuration](#web-server-configuration)
	* [User Configuration](#user-configuration)
	* [Single Sign-On (OIDC)](#single-sign-on-oidc)
		+ [Access policy](#access-policy)
		+ [Roles](#roles)
		+ [Accounts](#accounts)
		+ [Sessions and revoking access](#sessions-and-revoking-access)
		+ [Break-glass password login](#break-glass-password-login)
		+ [Configuration errors](#configuration-errors)
		+ [Client secret](#client-secret)
		+ [Google Cloud Console](#google-cloud-console)
		+ [Other providers](#other-providers)
	* [Email Configuration](#email-configuration)

# Configuration

The main Cronicle configuration file is in JSON format, and can be found here:

```
/opt/cronicle/conf/config.json
```

Please edit this file directly.  It will not be touched by any upgrades.  A pristine copy of the default configuration can always be found here: `/opt/cronicle/sample_conf/config.json`.

## Basics

Here are descriptions of the top-level configuration parameters:

### base_app_url

This should be set to a fully-qualified URL, pointing to your Cronicle server, including the HTTP port number if non-standard.  Do not include a trailing slash.  This is used in e-mails to create self-referencing URLs.  Example:

```
http://local.cronicle.com:3012
```

If you are running Cronicle behind a load balancer, this should be set to the load balanced virtual hostname.

### email_from

The e-mail address to use as the "From" address when sending out notifications.  Most SMTP servers require this to be a valid address to accept mail.

### smtp_hostname

The hostname of your SMTP server, for sending mail.  This can be set to `127.0.0.1` or `localhost` if you have [sendmail](https://en.wikipedia.org/wiki/Sendmail) running locally.

### smtp_port

The port number to use when communicating with the SMTP server.  The default is `25`.

### mail_options

Set specific mailer options, such as SMTP SSL and authentication, passed directly to [pixl-mail](https://github.com/jhuckaby/pixl-mail#options) (and then to [nodemailer](https://nodemailer.com/)).  Example:

```js
"mail_options": {
	"secure": true,
	"auth": { "user": "fsmith", "pass": "12345" },
	"connectionTimeout": 10000,
	"greetingTimeout": 10000,
	"socketTimeout": 10000
}
```

The `connectionTimeout`, `greetingTimeout` and `socketTimeout` properties are all expressed in milliseconds.

You can also use `mail_options` to use local [sendmail](https://nodemailer.com/transports/sendmail/), if you have that configured on your server.  To do this, set the following properties, and tune as needed:

```js
"mail_options": {
	"sendmail": true,
	"newline": "unix",
	"path": "/usr/sbin/sendmail"
}
```

You can omit `smtp_hostname` and `smtp_port` if you are using sendmail.

### secret_key

For multi-server setups, all your Cronicle servers need to share the same secret key.  Any randomly generated string is fine.

The install script will automatically set to this to a random string for you, but you are free to change it to anything you want.  Just make sure all your servers have the same shared secret key.  This is used to authenticate internal server-to-server API requests.

### log_dir

The directory where logs will be written, before they are archived.  This can be a partial path, relative to the Cronicle base directory (`/opt/cronicle`) or a full path to a custom location.  It defaults to `logs` (i.e. `/opt/cronicle/logs`).

#### Job State Files

The `jobs` subdirectory holds the log of each running job (`<job_id>.log`), and a state file (`<job_id>.json`) that the primary keeps for each of its jobs, and every server for its detached jobs (`<job_id>-detached.json`).  After a restart, Cronicle reads the state files back: it resumes the detached jobs that are still running, finishes the others as interrupted, and reruns those of [Run All Mode](WebUI.md#run-all-mode) events.  So the files decide what runs, and for which events the primary signs [workload identity](WorkloadIdentity.md) tokens:

- Cronicle sets the `jobs` directory to mode `0755` at startup, owned by the daemon account.  Plugins do not create files there: they write to their log through the file Cronicle opens for them, or through the path in `JOB_LOG`.  The daemon does not start if the `jobs` directory is a symlink, or belongs to an account other than the daemon account or root: another account may have replaced it (see [log_dir](#log_dir) below).
- Cronicle writes the state files with mode `0600`, and the logs with mode `0600`, owned by the user the job runs as, so other accounts can neither read the parameters of a job nor its output.
- A state file is read back only if the daemon account (or root) owns it, no group or other account may write to it or to the directory, it is a regular file with a single link (not a symlink, FIFO or hard link), and it holds the job its name says.  Cronicle logs and deletes any other file.
- A job read back from a state file gets its workload identity from its saved event, not from the file, and keeps it only if the saved event still has the same one.  A job that started with an identity also gets its Plugin, Plugin parameters, target and release source from the saved event.  Other jobs keep those of their run (such as the parameters of a **Run Now** with changes), as their jobs get no tokens.  A rerun gets the saved Plugin parameters, like a run started by the scheduler.
- A detached job is resumed only if the process under its saved PID is still its detached job runner: run by the daemon account, with `bin/run-detached.js` in its command line and, for jobs started by this version, the same start time.  Jobs started by an earlier version have no start time saved, so their runner must run from the directory that Cronicle runs from now.  Otherwise the job finishes as interrupted by the restart, and the process under that PID gets no signal.  Only Linux shows this in `/proc`, so on other systems (such as macOS) detached jobs are never resumed after a restart: they finish as interrupted, and their runners keep running without reporting back (see [Detached Mode](WebUI.md#detached-mode)).

Keep `log_dir` and its parent directories writable by trusted administrators only, and give Cronicle a directory of its own.  A user who can rename or replace the `jobs` directory can take files away from recovery or keep stale ones, can read logs left there, and can make the daemon change the owner or mode of other files.  The same goes for the `identity` directory, which holds the [workload identity](WorkloadIdentity.md) files of jobs.  A symlink planted in `log_dir` can make the daemon write its PID or logs to a file of its choice, or copy one into the log archives as it rotates the logs.  So Cronicle checks `log_dir` at startup, before it reads any state file:

- `log_dir` must belong to the daemon account or root, otherwise the daemon does not start.
- If other accounts may write to `log_dir`, such as with mode `0777`, Cronicle removes their write access (`0777` becomes `0755`).  The installer of Cronicle v1 ran `chmod 777` on its `logs` directory, but its build step (`bin/build.js`) set it back to `0755` right after, so this is mostly a `log_dir` that was set up by hand, such as one outside the install directory.  A daemon that does not run as root can change only a directory of its own account: it does not start in a directory of root that every account may write to (run `chmod o-w` on it), and keeps one that only root and the group of the daemon account may write to as it is.
- A directory that members of a group other than that of the daemon account (the account in `uid`, if set) or root may write to, such as a system log directory, keeps its mode, and the daemon does not start.  The group of the daemon account is trusted like the account itself, so give the account in `uid` a group of its own: where accounts share a primary group (such as `users`), every member of that group could write to `log_dir`.
- A directory with the setgid bit must belong to the group of the daemon account or root, otherwise the daemon does not start (run `chmod -R g-s` on it, as the directories already created in it carry the bit too): the files and directories created in it, such as `archives`, would get its group, and with a umask such as `002` also the write access of that group.
- A directory with the sticky bit (such as `/tmp`, mode `1777`) keeps its mode, and the daemon does not start if every account may write to it: other accounts cannot rename the `jobs` directory in it, but they can add entries at any time, also after the start, such as a symlink in `archives` that the daemon would write through as it rotates the logs.  Give Cronicle a directory of its own.
- Every entry directly in `log_dir` must belong to the daemon account or root, must not be a symlink, and must not be writable by other accounts or by members of a group other than that of the daemon account or root, such as a directory or a log of root with mode `0777` that another account renamed while `log_dir` was open to all.  Otherwise the daemon does not start, and names the entry: move a directory out of `log_dir` and check what it holds, and remove a file (the daemon creates its logs and PID file again).  `chmod go-w` is not enough, as another account may own entries in such a directory, or hold such a file open.  The `jobs` and `identity` directories are restricted instead (see below).  Entries deeper down, such as in `archives`, are not checked.
- Only after these checks, when the daemon starts as root and switches to the account in `uid`, does it make that account the owner of `log_dir` if root owns it, whatever its mode, so the daemon can still write its logs there.  A directory with the sticky bit keeps its owner.  So a start refused by the checks leaves the owner of `log_dir` as it was.
- The `jobs` and `identity` directories are created, or changed in place, never through a symlink: `jobs` gets mode `0755`, `identity` mode `0711`, both owned by the daemon account.

### log_filename

The filename to use when writing logs.  You have three options here: a single combined log file for all logs, multiple log files for each component, or multiple log files for each category (debug, transaction, error).  See the [Logs](InnerWorkings.md#logs) section below for details.

### log_columns

This is an array of column IDs to log.  You are free to reorder or remove some of these, but do not change the names.  They are specific IDs that match up to log function calls in the code.  See the [Logs](InnerWorkings.md#logs) section below for details.

### log_archive_path

Every night at midnight (local server time), the logs can be archived (gzipped) to a separate location.  This parameter specifies the path, and the directory naming / filenaming convention of the archive files.  It can utilize date placeholders including `[yyyy]`, `[mm]` and `[dd]`.

This can be a partial path, relative to the Cronicle base directory (`/opt/cronicle`) or a full path to a custom location.  It defaults to `logs/archives/[yyyy]/[mm]/[dd]/[filename]-[yyyy]-[mm]-[dd].log.gz`.

### copy_job_logs_to

Your job logs (i.e. the output from Plugins) are stored separately from the main Cronicle log files.  They are actually written to the Cronicle storage system, and made available in the UI.  This parameter allows you to copy them to a separate directory on disk, presumably for some kind of log processing system (such as [Splunk](http://www.splunk.com/)) to then pick them up, index them, etc.  It is optional, and defaults to disabled.

This can be a partial path, relative to the Cronicle base directory (`/opt/cronicle`) or a full path to a custom location.

### queue_dir

The queue directory is used internally for misc. background tasks, such as handling detached jobs sending messages back to the daemon.  You shouldn't ever have to deal with this directly, and the directory is auto-created on install.  

This can be a partial path, relative to the Cronicle base directory (`/opt/cronicle`) or a full path to a custom location.

Cronicle sets this directory to mode `0700` at startup, owned by the daemon account. Queue files contain trusted internal instructions, so please keep the directory and its parent directories under trusted administrator control. The detached job helper runs as the daemon account to send updates, while the plugin itself uses its configured user, group, working directory, and environment.

When upgrading from a release with a world-writable queue, let existing detached jobs finish before restarting Cronicle. Older detached helpers running as another user cannot send updates after the queue becomes private. Review existing queue files before restarting, since tightening directory permissions does not validate files already placed there.

### pid_file

The PID file is simply a text file containing the Process ID of the main Cronicle daemon.  It is used by the `control.sh` script to stop the daemon, and detect if it is running.  You should never have to deal with this file directly, and it defaults to living in the `logs` directory which is auto-created.  

This can be a partial path, relative to the Cronicle base directory (`/opt/cronicle`) or a full path to a custom location.  However, it should probably not be changed, as the `control.sh` script expects it to live in `logs/cronicled.pid`.

### debug_level

The level of verbosity in the debug logs.  It ranges from `1` (very quiet) to `10` (extremely loud).  The default value is `9`.

At level `10` the whole configuration is logged on startup, and at level `9` the configuration and each override from `CRONICLE_*` environment variables or the overrides file named by `config_overrides_file` whenever the configuration is reloaded.  Values of keys whose name ends in `secret`, `password`, `pass`, `passwd`, `passphrase`, `token` or `credentials`, or in `secret_key`, `api_key`, `access_key`, `private_key`, `secretAccessKey` or `accessKeyId`, are logged as `(redacted)`, also inside an object or array value of an override.  The file paths in `User.email_templates` and in a `GOOGLE_APPLICATION_CREDENTIALS` key (such as in [job_env](#job_env)) are logged as they are.  Other values, including a secret kept under a key with another name, are logged as they are too.  The Redis, RedisCluster, Hybrid and SQLite storage engines log their own configuration, a Redis `password` included, through their own logger at level `2`, which this masking does not cover.

### maintenance

Cronicle needs to run storage maintenance once per day, which generally involves deleting expired records and trimming lists which have grown too large.  This only runs on the primary server, and typically only takes a few seconds, depending on the number of events you have.  The application is still usable during this time, but UI performance may be slightly impacted.

By default the maintenance is set to run at 4:00 AM (local server time).  Feel free to change this to a more convenient time for your server environment.  The format of the parameter is `HH:MM`.

### list_row_max

This parameter controls how many items are kept in historical lists such as the [Activity Log](WebUI.md#activity-log-tab), [Completed Jobs](WebUI.md#completed-jobs-tab), and [Event History](WebUI.md#event-history-tab).  When this limit is exceeded, the oldest entries are removed during the nightly maintenance run.  The default limit is `10000` items.

This has no real effect on performance -- only space on disk (or Couchbase / S3).

### job_data_expire_days

Completed job data is only kept around for this number of days.  This includes job logs and the metadata for each completed job (stats, etc.).  The default value is `180` days, but feel free to tune this for your own environment.

This has no real effect on performance -- only space on disk (or Couchbase / S3).

### child_kill_timeout

This is the number of seconds to allow child processes to exit after sending a TERM signal (for aborted jobs, server shutdown, etc.).  If they do not exit within the specified timeout, a KILL signal is sent.  The default value is `10` seconds.

The job's processes form one process group: the Plugin (for a detached job, the detached job runner) and every process it started, except one that left the group by itself (for example with `setsid`).  The TERM signal goes to the Plugin, as in Cronicle v1 (for a detached job, to the runner, which passes it on to the Plugin).  The Shell Script Plugin passes it on to its whole group, so the script and every process it started get it once, also when you send it to the job's PID (the one shown for an active job) by hand.  A Plugin of another kind passes it on to the processes it started as it sees fit.  Those still running once that Plugin has exited get the TERM signal then, from Cronicle or the runner, so a process that the Plugin passed it on to without waiting for it to exit can get it twice.  If the Plugin ignores the TERM signal, they get only the KILL signal.  The KILL signal goes to the whole group.  An aborted job stays active until all of its processes have exited (if any survive even the KILL signal, Cronicle logs an error and finishes the job after another `child_kill_timeout`).  On Linux, processes that have exited but were not reaped yet (zombies, for example with Cronicle as PID 1 in a container without an init) do not count.

The Shell Script Plugin of a job that is not detached, and the detached job runner, also end their group by themselves, so its processes do not outlive the job when the TERM signal came from somewhere else (a `kill` by hand, a terminal) or Cronicle cannot send the KILL signal any more (an emergency shutdown).  After a TERM signal they wait for all processes of the group to exit, and send it the KILL signal 9 seconds after the TERM signal, so a `child_kill_timeout` above 9 seconds gives these jobs no more time.  Without `/proc` (as on macOS) they cannot see the rest of the group, and kill it as soon as the script or the Plugin has exited, and the Shell Script Plugin of a detached job, which cannot tell the runner's group either, passes the TERM signal on to the script alone.  The Shell Script Plugin of a detached job, which does not lead the group, kills just the script after 9 seconds, as in Cronicle v1, and leaves the rest to the runner.

### dead_job_timeout

When the primary server loses connectivity with a worker that had running jobs on it, they go into a "limbo" state for a period of time, before they are finally considered lost.  The `dead_job_timeout` parameter specifies the amount of time before these wayward jobs are aborted (and possibly retried, depending on the event settings).  The default value is `120` seconds.

This parameter exists because certain networks may have unreliable connections between servers, and it is possible a server may drop for a few seconds, then come right back.  If a short hiccup like that occurs, you probably don't want to abort all the running jobs right away.  Also, when you are upgrading Cronicle itself, you don't want detached jobs to be interrupted.

The worst case scenario is that a remote server with running jobs goes MIA for longer than the `dead_job_timeout`, the primary server aborts all the jobs, then the server reappears and finishes the jobs.  This creates a bit of a mess, because the jobs are reported as both errors and successes.  The latter success prevails in the end, but the errors stay in the logs and event history.

### master_ping_freq

For multi-server clusters, this specifies how often the primary server should send out pings to worker servers, to let them know who is the boss.  The default is `5` seconds.

### master_ping_timeout

For multi-server clusters, this specifies how long to wait after receiving a ping, before a backup server considers the primary server to be dead.  At this point a new primary server will be chosen.  The default value is `60` seconds.

### remote_server_auth_window

For multi-server clusters, this specifies the maximum clock difference allowed when a primary server authenticates with another server, both in cluster connections and in **Add Server**.  The default value is `60` seconds.  All servers in the cluster should use clocks synchronized by NTP or a similar service.

If your environment has unavoidable clock skew, you can increase this value to allow servers to authenticate across a wider time difference.  A larger window does not let anyone replay the authentication of a cluster connection, whose signatures also cover a single-use random challenge of the other server.  It only lets a captured **Add Server** request be sent again for longer, which gets an answer and nothing else (see [Cluster authentication](Security.md#cluster-authentication)).

### udp_broadcast_port

For auto-discovery of nearby servers, this specifies the UDP port to use for broadcasting.  Do not worry if your network doesn't support UDP broadcast, as this is just an optional feature where nearby servers will show up in the UI.  The default port is `3014`.

### scheduler_startup_grace

When the scheduler first starts up on the primary server, it waits for a few seconds before actually assigning jobs.  This is to allow all the servers in the cluster to check in and register themselves with the primary server.  The default value is `10` seconds, which should be plenty of time.

Once a server becomes primary, it should immediately attempt to connect to all remote servers right away.  So in theory this grace period could be as short as 1 second or less, but a longer delay allows for any random network connectivity errors to work themselves out.

### universal_web_hook

While you can specify a web hook in the UI per each category and/or per each event, this parameter allows you to define a universal one, which is *always* fired for *every* job regardless of UI settings.  It should be a fully-qualified URL to an API endpoint that accepts an HTTP POST containing JSON data.

Web hooks are fired at the start and the end of each job (success or fail).  A JSON record is sent in the HTTP POST body, which contains all the relevant information about the job, including an `action` property, which will be set to `job_start` at the start and `job_complete` at the end of the job.  See the [Web Hooks](WebUI.md#event-web-hook) section below for more on the data format.

To include custom HTTP request headers with your web hook, append them onto the end of the URL using this format: `[header: My-Header: My-Value]`.  Make sure to include a space before the opening bracket.  Example URL:

```
https://myserver.com/api/chat.postMessage [header: My-Header: My-Value]
```

### web_hook_custom_data

If you need to include custom JSON data with the web hook HTTP POST, you can do so by specifying a `web_hook_custom_data` property, and any keys/values will be merged in with the event data as it is sent to the web hook URL.  Example:

```js
"web_hook_custom_data": {
	"my_custom_key1": "My custom value 1",
	"my_custom_key2": "My custom value 2"
}
```

In this example `my_custom_key1` and `my_custom_key2` will be merged in with the event data that usually accompanies the web hook post data.  See the [Web Hooks](WebUI.md#event-web-hook) section below for more on the data format.

### web_hook_custom_opts

If you need to customize the low-level properties sent to the Node.js [http.request](https://nodejs.org/api/http.html#http_http_request_options_callback) method for making outbound web hook requests, use the `web_hook_custom_opts` property.  Using this you can enable [retries](https://github.com/jhuckaby/pixl-request#automatic-retries) and [redirect following](https://github.com/jhuckaby/pixl-request#automatic-redirects).  Example of enabling both:

 ```js
"web_hook_custom_opts": {
	"retries": 3,
	"follow": 2
}
```

If you are having trouble getting HTTPS (SSL) web hooks to work, you might need to set `rejectUnauthorized` to `false` here.  This causes Node.js to blindly accept the web hook SSL connection, even when it cannot validate the SSL certificate.  Example:

```js
"web_hook_custom_opts": {
	"rejectUnauthorized": false
}
```

Please only do this if you understand the security ramifications, and *completely trust* the host(s) you are connecting to, and the network you are on.  Skipping the certificate validation step should really only be done in special circumstances, such as trying to hit one of your own internal servers, or a proxy with a self-signed cert.

See the [http.request](https://nodejs.org/api/http.html#http_http_request_options_callback) docs for all the possible properties you can set here.

### web_hook_text_templates

The web hook JSON POST data includes a `text` property which is a simple summary of the action taking place, which is compatible with [Slack Webhook Integrations](https://api.slack.com/incoming-webhooks).  These text strings are generated based on the action, and use the following templates:

```js
"web_hook_text_templates": {
	"job_start": "Job started on [hostname]: [event_title] [job_details_url]",
	"job_complete": "Job completed successfully on [hostname]: [event_title] [job_details_url]",
	"job_failure": "Job failed on [hostname]: [event_title]: Error [code]: [description] [job_details_url]",
	"job_launch_failure": "Failed to launch scheduled event: [event_title]: [description] [edit_event_url]"
}
```

You can customize these text strings by including a `web_hook_text_templates` object in your configuration, and setting each of the action properties within.  Also, you can use this to *disable* any of the web hook actions, by simply removing certain action keys.  For example, if you don't want to fire a web hook for starting a job, remove the `job_start` key.  If you only want web hooks to fire for errors, remove both the `job_start` and `job_complete` keys.

The text string templates can use any data values from the web hook JSON data by inserting `[square_bracket]` placeholders.  See the [Web Hooks](WebUI.md#event-web-hook) section below for more on the data format, and which values are available.

### job_memory_max

This parameter allows you to set a default memory usage limit for jobs, specified in bytes.  This is measured as the total usage of the job process *and any sub-processes spawned or forked by the main process*.  If the memory limit is exceeded, the job is aborted.  The default value is `1073741824` (1 GB).  To disable set it to `0`.

Memory limits can also be customized in the UI per each category and/or per each event (see [Event Resource Limits](WebUI.md#event-resource-limits) below).  Doing either overrides the primary default.

### job_memory_sustain

When using the [job_memory_max](Configuration.md#job_memory_max) feature, you can optionally specify how long a job is allowed exceed the maximum memory limit until it is aborted.  For example, you may want to allow jobs to spike over 1 GB of RAM, but not use it sustained for more a certain amount of time.  That is what the `job_memory_sustain` property allows, and it accepts a value in seconds.  It defaults to `0` (abort instantly when exceeded).

Memory limits can also be customized in the UI per each category and/or per each event (see [Event Resource Limits](WebUI.md#event-resource-limits) below).  Doing either overrides the default.

### job_cpu_max

This parameter allows you to set a default CPU usage limit for jobs, specified in percentage of one CPU core.  This is measured as the total CPU usage of the job process *and any sub-processes spawned or forked by the main process*.  If the CPU limit is exceeded, the job is aborted.  The default value is `0` (disabled).  For example, to allow jobs to use up to 2 CPU cores, specify `200` as the limit.

CPU limits can also be customized in the UI per each category and/or per each event (see [Event Resource Limits](WebUI.md#event-resource-limits) below).  Doing either overrides the default.

### job_cpu_sustain

When using the [job_cpu_max](Configuration.md#job_cpu_max) feature, you can optionally specify how long a job is allowed exceed the maximum CPU limit until it is aborted.  For example, you may want to allow jobs to use up to 2 CPU cores, but not use them sustained for more a certain amount of time.  That is what the `job_cpu_sustain` property allows, and it accepts a value in seconds.  It defaults to `0` (abort instantly when exceeded).

CPU limits can also be customized in the UI per each category and/or per each event (see [Event Resource Limits](WebUI.md#event-resource-limits) below).  Doing either overrides the default.

### job_log_max_size

This parameter allows you to set a default log file size limit for jobs, specified in bytes.  If the file size limit is exceeded, the job is aborted.  The default value is `0` (disabled).

Job log file size limits can also be customized in the UI per each category and/or per each event (see [Event Resource Limits](WebUI.md#event-resource-limits) below).  Doing either overrides the default.

### job_env

Place any key/value pairs you want into the `job_env` object, and they will become environment variables passed to all job processes, as they are spawned.  Note that these can be overridden by event parameters with the same names, except for the [reserved names](Plugins.md#reserved-parameter-ids), which a parameter cannot have.  The `job_env` can be thought of as a way to specify universal default environment variables for all your jobs.  Jobs do not inherit the `CRONICLE_` variables of the Cronicle process (see [Environment Variables](CommandLine.md#environment-variables)), so put any `CRONICLE_` variable that jobs need here.  Example:

```js
"job_env": {
	"TZ": "America/Los_Angeles",
	"LANG": "en_US.UTF-8"
},
```

### server_comm_use_hostnames

Setting this parameter to `true` will force the Cronicle servers to connect to each other using hostnames rather than LAN IP addresses.  This is mainly for special situations where your local server IP addresses may change, and you would prefer to rely on DNS instead.  The default is `false` (disabled), meaning connect using IP addresses.

### web_direct_connect

When this property is set to `false` (which is the default), the Cronicle Web UI will connect to whatever hostname/port is on the URL.  It is expected that this hostname/port will always resolve to your primary server.  This is useful for single server setups, situations when your users do not have direct access to your Cronicle servers via their IPs or hostnames, or if you are running behind some kind of reverse proxy.

If you set this parameter to `true`, then the Cronicle web application will connect *directly* to your individual Cronicle servers.  This is more for multi-server configurations, especially when running behind a [load balancer](Setup.md#load-balancers) with multiple backup servers.  The Web UI must always connect to the primary server, so if you have multiple backup servers, it needs a direct connection.

Note that the ability to watch live logs for active jobs requires a direct web socket connection to the server running the job.  For that feature, this setting has no effect (it always attempts to connect directly).

### web_socket_use_hostnames

Setting this parameter to `true` will force Cronicle's Web UI to connect to the back-end servers using their hostnames rather than IP addresses.  This includes both AJAX API calls and Websocket streams.  You should only need to enable this in special situations where your users cannot access your servers via their LAN IPs, and you need to proxy them through a hostname (DNS) instead.  The default is `false` (disabled), meaning connect using IP addresses.

This property only takes effect if [web_direct_connect](Configuration.md#web_direct_connect) is also set to `true`.

### socket_io_transports

This is an advanced configuration property that you will probably never need to worry about.  This allows you to customize the [socket.io transports](https://socket.io/docs/client-api/) used to connect to the server for real-time updates.  By default, this property is set internally to an array containing the `websocket` transport only, e.g.

```js
"socket_io_transports": ["websocket"]
```

However, if you are trying to run Cronicle in an environment where WebSockets are not allowed (perhaps an ancient firewall or proxy), you can change this array to contain the `polling` transport first, e.g.

```js
"socket_io_transports": ["polling", "websocket"]
```

However, please only do this if you know exactly what you are doing, and why.

### remote_server_port

Normally, Cronicle will attempt to connect to its worker servers on the same HTTP port that the master server is listening on.  However, in some custom / advanced setups, this may be different.  For those cases, you can define a `remote_server_port` property on the master server.  If defined, Cronicle master servers will use this custom port number to connect to its worker servers, rather than the default.  For example, some people may want their master servers to listen on port 80, but their worker servers to listen on another port, such as 3012.

**Important Note:** This feature only works for *single-master* setups!  If you have multiple master servers, they all must listen on the same web server port, and you cannot use `remote_server_port`.  This is a hack at best, and is designed only for single-master multi-worker setups, where the workers have to listen on a different port.

### max_jobs

You can optionally set a global maximum number of concurrent jobs to allow.  This is across all servers and categories, and is designed as an "emergency brake" for runaway events.  The property is called `max_jobs`.  The default is `0` (no limit).  Example:

```js
"max_jobs": 256
```

### max_emails_per_day

You can optionally set a limit on the number of emails Cronicle will send per day.  This is a simple "anti-flood" system, to prevent a repeating failing job from flooding your InBox, if you are not around to address it.  Example:

```js
"max_emails_per_day": 100
```

If the limit is exceeded, Cronicle will log an error for each subsequent send attempt.  The counter resets at midnight server time.

### allow_event_updates_from_jobs

Set this property to `true` to allow job scripts to update their respective event records upon completion.  Do this with caution, as it enables job output to change almost any property of its event (for e.g. add a new web hook).  Without it, an `update_event` in job output is ignored.  In a cluster, set it on all servers: both the server that runs the job and the primary server check it.  Example:

```js
"allow_event_updates_from_jobs": true
```

(Added in Cronicle v0.9.111)

### identity_issuer

The issuer (`iss` claim) of the [Workload Identity](WorkloadIdentity.md) tokens that Cronicle gives to jobs, and the base of its OIDC discovery endpoints.  It defaults to [base_app_url](#base_app_url).  It must match the issuer configured at your cloud provider exactly, and providers require an `https://` URL.  Example:

```js
"identity_issuer": "https://cronicle.example.com"
```

### releases

Settings for [release sources](Releases.md): a base directory for downloaded releases, the polling interval, how many versions to keep, the shared secret of the release callback and the token of its path, and GitHub credentials.  Release sources are disabled while `base_dir` is empty.  See [Release Sources](Releases.md#configuration) for all properties.

```js
"releases": {
	"base_dir": "/opt/cronicle/releases",
	"poll_interval": 300,
	"keep_versions": 3,
	"callback_secret": "",
	"callback_token": "",
	"github": {
		"api_url": "https://api.github.com",
		"token": "",
		"app_id": "",
		"private_key_file": ""
	}
}
```

## Storage Configuration

The `Storage` object contains settings for the Cronicle storage system.  This is built on the [pixl-server-storage](https://github.com/jhuckaby/pixl-server-storage) module, which can write everything to local disk (the default), [Couchbase](http://www.couchbase.com/nosql-databases/couchbase-server) or [Amazon S3](https://aws.amazon.com/s3/).

It is highly recommended that you enable transactions in the storage system.  This will protect against database corruption in the event of a crash or sudden power loss:

```js
{
	"Storage": {
		"transactions": true,
		"trans_auto_recover": true,
		
		...
	}
}
```

To select a storage engine, place one of the following values into the `engine` property:

### Filesystem

The default storage method is to use local disk (can also be an NFS mount, for multi-server setups with failover support).  For this, set the `engine` property to `Filesystem`, and declare a sub-object with the same name, with a couple more properties:

```js
{
	"Storage": {
		"transactions": true,
		"trans_auto_recover": true,
		
		"engine": "Filesystem",
		"Filesystem": {
			"base_dir": "data",
			"key_namespaces": 1
		}
	}
}
```

The `base_dir` is the base directory to store everything under.  It can be a fully-qualified filesystem path, or a relative path to the Cronicle base directory (e.g. `/opt/cronicle`).  In this case it will be `/opt/cronicle/data`.

For more details on using the Filesystem as a backing store, please read the [Local Filesystem section in the pixl-server-storage docs](https://github.com/jhuckaby/pixl-server-storage#local-filesystem).

### Couchbase

Please note that as of this writing, Cronicle only supports Couchbase Client v2, so you need to force install version `2.6.12` (see instructions below).  Work is underway to support the v3 API, which has many breaking changes.

To use Couchbase as a backing store for Cronicle, please read the [Couchbase section in the pixl-server-storage docs](https://github.com/jhuckaby/pixl-server-storage#couchbase).  It has complete details for how to setup the storage object.  Example configuration:

```js
{
	"Storage": {
		"transactions": true,
		"trans_auto_recover": true,
		
		"engine": "Couchbase",
		"Couchbase": {
			"connectString": "couchbase://127.0.0.1",
			"bucket": "default",
			"username": "",
			"password": "",
			"serialize": false,
			"keyPrefix": "cronicle"
		}
	}
}
```

If you are sharing a bucket with other applications, use the `keyPrefix` property to keep the Cronicle data separate, in its own "directory".  For example, set `keyPrefix` to `"cronicle"` to keep all the Cronicle-related records in a top-level "cronicle" directory in the bucket.

Note that for Couchbase Server v5.0+ (Couchbase Node SDK 2.5+), you will have to supply both a `username` and `password` for a valid user created in the Couchbase UI.  Prior to v5+ you could omit the `username` and only specify a `password`, or no password at all if your bucket has no authentication.

You'll also need to install the npm [couchbase](https://www.npmjs.com/package/couchbase) module, but it **must be version 2**:

```
cd /opt/cronicle
npm install couchbase@2.6.12
```

After configuring Couchbase, you'll need to run the Cronicle setup script manually, to recreate all the base storage records needed to bootstrap the system:

```
/opt/cronicle/bin/control.sh setup
```

### Amazon S3

To use Amazon S3 as a backing store for Cronicle, please read the [Amazon S3 section in the pixl-server-storage docs](https://github.com/jhuckaby/pixl-server-storage#amazon-s3).  It has complete details for how to setup the storage object.  Example configuration:

```js
{
	"Storage": {
		"transactions": true,
		"trans_auto_recover": true,
		
		"engine": "S3",
		"AWS": {
			"region": "us-west-1",
			"credentials": {
				"accessKeyId": "YOUR_AMAZON_ACCESS_KEY", 
				"secretAccessKey": "YOUR_AMAZON_SECRET_KEY"
			}
		},
		"S3": {
			"connectTimeout": 5000,
			"socketTimeout": 5000,
			"maxAttempts": 50,
			"keyPrefix": "",
			"fileExtensions": true,
			"params": {
				"Bucket": "YOUR_S3_BUCKET_ID"
			},
			"cache": {
				"enabled": true,
				"maxItems": 1000,
				"maxBytes": 10485760
			}
		}
	}
}
```

If you are sharing a bucket with other applications, use the `keyPrefix` property to keep the Cronicle data separate, in its own "directory".  For example, set `keyPrefix` to `"cronicle"` to keep all the Cronicle-related records in a top-level "cronicle" directory in the bucket.  A trailing slash will be automatically added to the prefix if missing.

It is recommended that you always set the S3 `fileExtensions` property to `true` for new installs.  This makes the Cronicle S3 records play nice with sync / copy tools such as [Rclone](https://rclone.org/).  See [Issue #60](https://github.com/jhuckaby/Cronicle/issues/60) for more details.  Do not change this property on existing installs -- use the [Storage Migration Tool](CommandLine.md#storage-migration-tool).

After configuring S3, you'll need to run the Cronicle setup script manually, to recreate all the base storage records needed to bootstrap the system:

```
/opt/cronicle/bin/control.sh setup
```

Regarding S3 costs, with a typical setup running ~30 events per hour (about ~25,000 events per month), this translates to approximately 350,000 S3 PUTs plus 250,000 S3 GETs, or about $2 USD per month.  Add in 100GB of data storage and it's another $3.

### S3 Compatible Services

To use an S3 compatible service such as [MinIO](https://github.com/minio/minio), you'll need to add a few extra parameters to the `AWS` section:

```js
{
	"endpoint": "http://minio:9000",
	"endpointPrefix": false,
	"forcePathStyle": true,
	"hostPrefixEnabled": false
}
```

Replace `minio:9000` with your MinIO hostname or IP address, and port number (9000 is the default).

Here is a complete example with the new parameters added:

```js
{
	"Storage": {
		"transactions": true,
		"trans_auto_recover": true,
		
		"engine": "S3",
		"AWS": {
			"endpoint": "http://minio:9000",
			"endpointPrefix": false,
			"forcePathStyle": true,
			"hostPrefixEnabled": false,
			"region": "us-west-1",
			"credentials": {
				"accessKeyId": "YOUR_MINIO_ACCESS_KEY", 
				"secretAccessKey": "YOUR_MINIO_SECRET_KEY"
			}
		},
		"S3": {
			"connectTimeout": 5000,
			"socketTimeout": 5000,
			"maxAttempts": 50,
			"keyPrefix": "",
			"fileExtensions": true,
			"params": {
				"Bucket": "YOUR_MINIO_BUCKET_ID"
			},
			"cache": {
				"enabled": true,
				"maxItems": 1000,
				"maxBytes": 10485760
			}
		}
	}
}
```

## Web Server Configuration

Cronicle has an embedded web server which handles serving up the user interface, as well as some server-to-server communication that takes place between the primary and workers.  This is configured in the `WebServer` object, and there are only a handful of parameters you should ever need to configure:

```js
{
	"WebServer": {
		"http_port": 3012,
		
		"https": 0,
		"https_port": 3013,
		"https_cert_file": "conf/ssl.crt",
		"https_key_file": "conf/ssl.key"
	}
}
```

Changing the `http_port` is probably the most common thing you will want to customize.  For example, if you don't have anything else running on port 80, you will probably want to change it to that, so you can access the UI without entering a port number.

This is also where you can enable HTTPS, if you want the UI to be SSL encrypted.  Set the `https` property to `1` to enable, and configure the `https_port` as you see fit (the standard HTTPS port is `443`).  You will have to supply your own SSL certificate files (sample self-signed certs are provided for testing, but they will generate browser warnings).

When both `https` and `https_force` are enabled, outgoing worker API requests and cluster Socket.IO connections also use HTTPS and the `https_port`, unless `remote_server_port` overrides the port.  Enabling `https` alone leaves these connections on HTTP.  Worker certificates must be trusted by the connecting server and valid for the hostname or IP address used to connect.

For running Cronicle on a live production environment, it is highly recommended that you include a [http_allow_hosts](https://github.com/jhuckaby/pixl-server-web#http_allow_hosts) property, and set it to the domain you are using for Cronicle.  This will reject all incoming HTTP requests unless the `Host` header matches an entry in the list.  Example use:

```js
{
	"WebServer": {
		"http_allow_hosts": ["my-cronicle-domain.com"]
	}
}
```

The [status API](APIReference.md#status) uses `WebServer.default_acl` to restrict access to runtime information.  The default allows loopback and private network addresses.  To allow public monitoring tools or cluster peers, configure an array of IP addresses or CIDR ranges.  A custom array replaces the defaults, so include all required client and proxy addresses.  For example, to allow loopback, a private cluster subnet and one external monitor:

```json
{
	"WebServer": {
		"default_acl": ["127.0.0.1", "::1/128", "10.0.0.0/24", "203.0.113.10"]
	}
}
```

Replace the example addresses with your own.  Before upgrading from a version with unrestricted status access, make sure every cluster peer can still reach this endpoint on the other servers.  Primary-server election depends on these checks.

For more details on the web server component, please see the [pixl-server-web](https://github.com/jhuckaby/pixl-server-web#configuration) module documentation.

## User Configuration

Cronicle has a simple user login and management system, which is built on the [pixl-server-user](https://github.com/jhuckaby/pixl-server-user) module.  It handles creating new users, assigning permissions, and login / session management.  It is configured in the `User` object, and there are only a couple of parameters you should ever need to configure:

```js
{
	"User": {
		"free_accounts": 0,
		
		"default_privileges": {
			"admin": 0,
			"create_events": 1,
			"edit_events": 1,
			"delete_events": 1,
			"run_events": 0,
			"abort_events": 0,
			"state_update": 0,
			"apply_config": 0
		}
	}
}
```

The `free_accounts` property specifies whether guests visiting the UI can create their own accounts, or not.  This defaults to `0` (disabled), but you can set it to `1` to enable.  This feature should only be used when your install of Cronicle is running on a private network, and you trust all your employees.

The `default_privileges` object specifies which privileges new accounts will receive by default.  Here is a list of all the possible privileges and what they mean:

| Privilege ID | Description |
|--------------|-------------|
| `admin` | User is a full administrator.  **This automatically grants ALL privileges, current and future.** |
| `create_events` | User is allowed to create new events and add them to the schedule. |
| `edit_events` | User is allowed to edit and save events -- even those created by others. |
| `delete_events` | User is allowed to delete events -- event those created by others. |
| `run_events` | User is allowed to run events on-demand by clicking the "Run" button in the UI. |
| `abort_events` | User is allowed to abort jobs in progress, even those for events created by others. |
| `state_update` | User is allowed to enable or disable the primary scheduler. |
| `apply_config` | User or API Key is allowed to apply a configuration from a repository with [apply_config](ApplyConfig.md).  This decides what the events of the configuration run and with which workload identity, so it is as powerful as `admin` for those events: give it only to the API Key of a CI job. |

By default new users have the `create_events`, `edit_events` and `delete_events` privileges, and nothing else.  Note that when an administrator creates new accounts via the UI, (s)he can customize the privileges at that point.  The configuration only sets the defaults.

Password login of an account is locked when it gets more than `max_failed_logins_per_hour` wrong passwords (default `5`) within an hour of the first one, until that hour is over.  While it is locked, every password login of the account, with the right password too, gets the answer for a wrong password.  Only the wrong passwords of the account itself count towards its lock, so logins with made-up usernames never lock an account, however many there are.  Password logins that are still being checked count as wrong passwords until they are, so parallel attempts cannot try more passwords than that, and parallel logins of one account with the right password can be refused as well.  Each wrong password, of an existing account or not, is answered after a delay that doubles with every wrong password of the username in the current and the previous hour, from 250 ms up to 4 seconds, so the answers and their delays are the same for every username, whether its account exists, is locked or uses single sign-on.  Every password login also makes the same password check, whose bcrypt work runs off the event loop (see below): a missing, locked or single sign-on only account is checked against a dummy hash of the same cost, so neither the load this puts on the server (for example the latency of other requests at the same time) tells which accounts exist either, as the answer time did in Cronicle v1.  These delays are counted in a table of a fixed size (2 MiB) whose counters usernames share, so during a flood of logins with many made-up usernames the wrong passwords of other usernames can be answered after 4 seconds as well, while the right passwords of accounts that are not locked still log in at once.  The lock never ends sessions that are already open.  A new password (set by an administrator in the user editor, by the user, or through the e-mail password reset), an unlock in the user editor or a single sign-on login to the account lifts it early, though its wrong passwords keep their delay.  Wrong passwords are counted in the memory of the server that answers the login, so a restart lifts every lock.  Cronicle v1 locked the account until its password was reset instead, and also ended its sessions (see [Migrating from Cronicle v1](../README.md#migrating-from-cronicle-v1)).

With `use_bcrypt` (the default), the slow bcrypt work of password checks, of a login, a password change, the deletion of one's own account, a new account, a password reset or a password set in the user editor, runs in 2 threads of the server instead of its event loop, so it never holds up the scheduler, the jobs or other requests.  A check takes about 60 ms of one core at the cost Cronicle hashes passwords with (10), so the 2 threads check about 30 passwords a second, and a flood of logins takes at most 2 cores.  Up to 32 checks wait for a thread, and one username has at most 8 of the checks in the threads and the queue.  A password login that does not fit, during a flood of logins, gets the answer for a wrong password after the usual delay, as a locked account does, and is not counted as a wrong password, as its password was not checked.  The other calls that check or set a password answer "Too many password checks at the moment, please try again."  So a flood of logins with many usernames can refuse the password logins of everyone until it ends (single sign-on and open sessions are not affected), while a flood of one username leaves most of the threads and the queue to others.  It takes little to do: a few dozen wrong passwords in flight at a time from a single client (about 60 requests a second) keep the queue full, so put a rate limit per client on `/api/user/login` in the reverse proxy or load balancer in front of Cronicle, which has none of its own.  These numbers are fixed.  A password thread that stops is logged in the error log (`Error.log` by default) and started again at once.  One that cannot start, for example because a file is missing from the install or the server is short of memory, or that stops within 10 seconds of its start, is logged and started again after a minute, then after a delay that doubles with each failed start, up to 10 minutes, so a cause that lasts writes one line per thread every 10 minutes (a thread that keeps stopping just after its first 10 seconds is replaced at once each time, so it writes about one line every 10 seconds).  Once no thread is left, which is logged once, every password check is refused as above until a thread starts again, which it does on its own at most 10 minutes after the cause is gone.  Password hashes of another cost, written by another tool, take the time of their own cost to check.  Without `use_bcrypt`, passwords are hashed with a fast SHA-256 and checked on the event loop, as before.

For more details on the user manager component, please see the [pixl-server-user](https://github.com/jhuckaby/pixl-server-user#configuration) module documentation.


## Single Sign-On (OIDC)

Cronicle can let users sign in to the web UI with an OpenID Connect identity provider that puts a verified e-mail address in its ID tokens, such as Google Workspace, Okta, Keycloak or Authentik (see [Other providers](#other-providers) for the requirements, and why Microsoft Entra ID does not qualify).  It uses the authorization code flow with PKCE, `state` and `nonce`, and verifies the ID token itself (signature against the provider JWKS, issuer, audience, expiry and nonce), using only the Node.js `crypto` module.  Single sign-on is configured in the top-level `oidc` object, and is enabled as soon as that object has any setting.  An incomplete setup, for example without `client_id` or without an issuer (or preset), is a [configuration error](#configuration-errors):

```js
{
	"oidc": {
		"preset": "google",
		"client_id": "1234567890-abcdef.apps.googleusercontent.com",
		"client_secret": "YOUR_CLIENT_SECRET",
		"allowed_domains": ["example.com"],
		"allowed_users": ["alice@example.com", "bob@example.com"],
		"user_privileges": {
			"alice@example.com": { "admin": 1 }
		},
		"local_login": true
	}
}
```

| Property | Description |
|----------|-------------|
| `preset` | Optional provider preset.  `google` sets the issuer, the button title and the domain claim (`hd`), and requires `allowed_domains`. |
| `issuer` | The provider issuer URL, used for discovery at `<issuer>/.well-known/openid-configuration`.  Required unless a preset sets it. |
| `client_id` | The OAuth client ID registered with the provider. |
| `client_secret` | The OAuth client secret.  See [Client secret](#client-secret) below. |
| `title` | Label for the login button ("Sign in with ...").  Defaults to the preset name, or "Single Sign-On". |
| `allowed_domains` | Organization domains whose accounts may sign in, as an array or a comma separated string. |
| `allowed_users` | E-mail addresses of the accounts that may sign in, as an array or a comma separated string. |
| `domain_claim` | ID token claim compared against `allowed_domains`.  The Google preset uses `hd`.  When unset, the domain of the verified e-mail address is used. |
| `user_privileges` | Privileges per e-mail address (matched case insensitively), applied on every login.  See [Accounts](#accounts) below. |
| `role_claim` | ID token claim that carries the roles of the account, as an array of strings or a single string, for example `https://cronicle.example.com/roles`.  Required by `allowed_roles` and `role_privileges`.  See [Roles](#roles) below. |
| `allowed_roles` | Roles (matched case insensitively) of which an account must have at least one to sign in, as an array or a comma separated string. |
| `role_privileges` | Privileges per role (matched case insensitively), applied on every login.  See [Roles](#roles) below. |
| `local_login` | Keep password login for administrators as a break-glass path (default `true`).  Set to `false` to disable password login entirely. |

The redirect URI (callback) is derived from [base_app_url](#base_app_url): `<base_app_url>/api/app/oidc_callback`, for example `https://cronicle.example.com/api/app/oidc_callback`.  Register exactly this URI with the provider, and make sure users open the UI through `base_app_url`, because the login state cookie is bound to that host.  Cronicle requests the `openid email profile` scopes, and needs `email` and `email_verified` claims in the ID token.  For the [logout at the provider](#logout), register `<base_app_url>/api/app/oidc_logout_callback` as well, as a post-logout redirect URI (called **Allowed Logout URLs** in Auth0 and **Valid post logout redirect URIs** in Keycloak).

### Access policy

Access is denied unless at least one of `allowed_domains`, `allowed_users` and `allowed_roles` is set.  Every list that is set narrows access:

- With `allowed_domains` only, any verified account of those domains may sign in.
- With `allowed_users` only, exactly the listed accounts may sign in.
- With `allowed_roles` only, any account with at least one of the roles may sign in (see [Roles](#roles)).
- With several lists, an account must pass **all** of them: for example belong to an allowed domain **and** be listed.  Being a member of the organization alone is not enough.

Unverified e-mail addresses (`email_verified` not true) are always refused.  So are addresses with `"`, `<`, `>` or `:` in them: Cronicle removes these characters from the e-mail addresses it stores, so such an address would be saved as a different one.

The lists may be given as arrays or as comma separated strings, which is what an environment override produces, for example `CRONICLE_oidc__allowed_domains=example.com,example.org`.  A value of any other type is a [configuration error](#configuration-errors), never an empty list.

For Google, the domain is taken from the `hd` (hosted domain) claim, which Google only sets for Google Workspace and Cloud Identity accounts.  The suffix of the e-mail address is not used, because anyone can create a personal Google account with an address in any domain.  For the same reason the `google` preset requires `allowed_domains`: with `allowed_users` alone, a personal Google account registered with an organization address would be accepted.  To admit only some accounts of the organization, set both lists.  For other providers, set `domain_claim` if the provider has an equivalent claim, otherwise the domain of the verified e-mail address is compared, so only allow domains whose addresses the provider itself verifies.

### Roles

Many providers can put the roles or groups of an account in the ID token, usually in a custom claim whose name is a URL, so that it cannot clash with standard claims (in Auth0, for example, a post-login Action adds it).  Set `role_claim` to the name of that claim, then admit accounts by role, give them privileges by role, or both:

```js
{
	"oidc": {
		"issuer": "https://idp.example.com/",
		"client_id": "cronicle",
		"client_secret": "YOUR_CLIENT_SECRET",
		"title": "Example IdP",
		"role_claim": "https://cronicle.example.com/roles",
		"allowed_roles": ["Admin", "Operator"],
		"role_privileges": {
			"Operator": { "run_events": 1, "abort_events": 1 },
			"Admin": { "admin": 1 }
		}
	}
}
```

The claim must be an array of strings or a single string.  An account without the claim, or with a claim of another type, has no roles, and with `allowed_roles` set its sign-in is refused.  Role names are compared in lower case.  `allowed_roles` alone is a complete access policy, and together with `allowed_domains` or `allowed_users` it narrows access further.  The e-mail address must still be verified (see [Access policy](#access-policy)), because accounts are linked and `user_privileges` are matched by it.

`role_privileges` works like `user_privileges`: on every login the privileges of an account with at least one mapped role are reset to `default_privileges`, merged with the privileges of each of its roles in the order the roles appear in `role_privileges` (so a later role overrides a value set by an earlier one), and then with its entry in `user_privileges`, if any.  An account that no longer has any mapped role and has no `user_privileges` entry gets `default_privileges` at its next sign-in.  `role_claim` must be a claim name, and `role_privileges` an object of objects in which no two role names are the same in lower case; `allowed_roles` or `role_privileges` without `role_claim` is a [configuration error](#configuration-errors).

Roles are read from the ID token at sign-in.  Removing a role from an account at the provider takes effect at its next sign-in, so an open session keeps the privileges of that role until it expires after [session_expire_days](#user-configuration); to cut off an account at once, disable it in Cronicle as well.  Removing a role from `allowed_roles` (or changing `role_claim`) also ends its open sessions, see [Sessions and revoking access](#sessions-and-revoking-access).

### Accounts

The first successful sign-in maps the provider identity (issuer and `sub` claim) to a Cronicle account, and later sign-ins always use that account:

1. If the identity is already linked, its account is used, provided it still exists.  A link to an account that was deleted (and possibly recreated under the same username) is ignored.
2. Otherwise, if exactly one existing account has the same e-mail address, the identity is linked to it.  Several accounts with the same address are ambiguous and the sign-in is refused, as is an account that is already linked to a different identity.  This lets existing local accounts move to single sign-on, while a second identity that claims the same address cannot take the account over.
3. Otherwise a new account is created, with a username derived from the e-mail address (`alice`, or `alice2` if taken) and the `default_privileges` from the [User Configuration](#user-configuration).

The identity links are kept in storage outside the user records (`oidc/subjects/...`), so users cannot change them through the API.  Users cannot set the single sign-on fields of their own user record either (`oidc_subject`, `oidc_privileges`, `oidc_only` and the creation time that pins the link), and while single sign-on is configured they cannot change their own e-mail address, because the e-mail address is what links an identity to an existing account.  Administrators are not limited (`user/admin_update`).  For the same reason self-registration ([free_accounts](#user-configuration)) is refused while single sign-on is configured: accounts are created by single sign-on or by an administrator.  Disabling an account in the UI also blocks its single sign-on, and a sign-in to a disabled account changes nothing in it.

Accounts created by single sign-on are single sign-on only: they start with a random value instead of a password hash, so no password matches it.  An existing account that is not an administrator becomes single sign-on only when an identity is linked to it by e-mail: its password is replaced the same way, and its sessions from before the link end on their next use, so whoever had put that e-mail address on a local account (for example before single sign-on was enabled) loses access to it.  A single sign-on only account never uses password login while single sign-on is configured, even when an administrator sets a password for it or `user_privileges` makes it an administrator.  Its password logins get the answer for a wrong password and count against [max_failed_logins_per_hour](#user-configuration) like those of any other username, so their answers and delays are the same as those of other accounts, and the server makes the same password check for them, against a dummy hash (see [max_failed_logins_per_hour](#user-configuration)).  The lock that follows only concerns password login, which such an account does not use.  An existing administrator account keeps its password when it is linked, for [break-glass login](#break-glass-password-login).  Accounts linked to single sign-on (created by it, or existing accounts linked by e-mail) cannot use the e-mail password reset, because whoever controls the mailbox could otherwise set a password.  A request for a recovery e-mail (`user/forgot_password`) is handled as for any other account, so the answer does not reveal which accounts use single sign-on, but the link in that e-mail is refused (`user/reset_password`).  An administrator can still set a password in the user editor, but password login only works for administrator accounts that are not single sign-on only (see [Break-glass password login](#break-glass-password-login)).

While single sign-on is configured, the e-mail address on the **My Account** page is read only.  Single sign-on only accounts see all their details there read only, without the password fields and without the buttons to save changes or delete the account, because every change on that page (`user/update`) and deleting the account (`user/delete`) require the current password, which these accounts do not have.  An administrator changes their details or deletes them in the user editor (**Admin** → **Users**).

`user_privileges` makes the config authoritative for the listed accounts: on every login their privileges are reset to `default_privileges` merged with the listed values, overwriting changes made in the UI.  When an account is removed from `user_privileges`, its next sign-in resets its privileges to `default_privileges`.  Sessions that are already open keep the old privileges until then, so to take privileges away immediately, edit the account in the user editor or disable it.  Accounts that were never listed keep the privileges managed in the UI.  E-mail addresses are compared in lower case.

### Sessions and revoking access

A single sign-on session is an ordinary Cronicle session, valid for [session_expire_days](#user-configuration).  It remembers the e-mail address, domain claim and roles it was created with, and the ID token of the sign-in for the [logout](#logout), and every API request, session resume and real-time connection of the web UI checks them again against the current `allowed_domains`, `allowed_users` and `allowed_roles`.  When the policy no longer allows them, or single sign-on has been removed or broken in the config, the session is deleted, its open real-time connections are closed, and the user has to sign in again.  Cronicle watches its config file, so an edit to the lists applies within seconds, while a change to an environment variable needs a restart.  A session also belongs to the account it was created for: when that account is deleted, the session ends, even if single sign-on later creates an account with the same username for someone else.

The provider is not asked again during a session, so disabling the account at the provider does not end it.  To cut a user off immediately, disable the account in Cronicle (**Admin** → **Users**): this blocks its sessions and single sign-on at once.  API keys are separate from user accounts and stay valid, so disable or delete any API keys the user knows as well.

### Logout

Logging out of a single sign-on session also ends the session at the provider, when the provider's discovery document has an `end_session_endpoint` ([OpenID Connect RP-Initiated Logout](https://openid.net/specs/openid-connect-rpinitiated-1_0.html)).  Cronicle deletes its session, and the web UI then sends the browser to the `end_session_endpoint` with the ID token of the sign-in as `id_token_hint`, the `client_id`, a random `state` and `<base_app_url>/api/app/oidc_logout_callback` as `post_logout_redirect_uri`.  The provider ends its session, without asking the user to confirm thanks to the `id_token_hint`, and sends the browser back to that URI, which shows the login page.  The next **Sign in with ...** asks for the login at the provider again, instead of signing the user in at once with the provider's session.  The `state` comes back with the browser and is checked against a cookie that the logout set (HttpOnly, for ten minutes, sent only to the callback): only then does the login page say that the logout is done.  The provider must accept the post-logout redirect URI (see [Single Sign-On](#single-sign-on-oidc)), otherwise it shows an error instead of sending the browser back, after it has ended its session or not, depending on the provider.

The logout stays local, as for password sessions and in Cronicle v1, when the provider has no `end_session_endpoint` (Google, for example), when the provider cannot be reached at the time of the logout (logged in the error log), when the session was created by a version before 1.5.0, which did not keep the ID token, and when the session comes from an issuer that is no longer configured.  A logout never fails because of the provider.  Sessions that end for any other reason (expiry, the access policy, a disabled account) end in Cronicle only.  A provider may refuse an `id_token_hint` that has expired, although the specification asks it to accept one: with such a provider, a logout later than the lifetime of the ID token (often an hour, ten hours at Auth0) gets an error page at the provider instead.

### Break-glass password login

While single sign-on is configured, password login (and `external_user_api` login) is limited to administrators whose accounts are not single sign-on only (see [Accounts](#accounts)), so a local administrator can still get in when the provider is unavailable.  Administrator privileges granted through single sign-on never open password login on their own, and `external_user_api` login no longer creates accounts.  Set `local_login` to `false` to turn off password login completely, including for administrators.  The login page then only shows the single sign-on button.  Password sessions that are already open follow the same rules on their next use, including sessions from before single sign-on was configured: those of other accounts end as soon as single sign-on is configured, and with `local_login: false` all of them end.  Without the `oidc` configuration, password login works as before.

Too many wrong passwords within an hour ([max_failed_logins_per_hour](#user-configuration)) lock password login of an administrator account as of any other, until an hour after the first of them.  Whoever knows the username can lock it again every hour.  The lock does not touch single sign-on or the sessions of the account, and a successful single sign-on login to the account lifts it, because the provider has just confirmed the identity.  Wrong passwords are only counted while password login is on: with `local_login: false` every password login gets the answer for a wrong password at once and nothing is counted.  While the provider is unavailable, another administrator lifts the lock by setting a new password in the user editor (**Admin** → **Users**), and the e-mail password reset does too for an administrator account that is not linked to single sign-on (linked accounts cannot use it).

### Configuration errors

When `oidc` is not empty but the configuration is invalid (no `client_id`, for example because its key is misspelled, no [base_app_url](#base_app_url), which the redirect URI is derived from, an unknown `preset`, no `issuer`, a list that is neither an array nor a string, none of `allowed_domains`, `allowed_users` and `allowed_roles` set, `allowed_roles` or `role_privileges` without `role_claim`, a `role_claim` that is not a string, `role_privileges` that are not an object of objects or name a role twice in lower case, the `google` preset without `allowed_domains`, or an `oidc` value that is not an object, such as `true` or a string), Cronicle logs the problem at startup and fails closed: every single sign-on login is refused, existing single sign-on sessions end, and password login keeps the single sign-on rules (administrators only, or nobody with `local_login: false`).  A typo never opens password login to everyone.  This includes an `oidc` object that only gets settings from the environment, such as `CRONICLE_oidc__client_secret` on its own.  Only an empty `oidc` (no value, `null`, `""`, `[]` or `{}`), `false` or `0`, or an `oidc` object with nothing but empty values (`""`, `null`, empty lists and objects), counts as no single sign-on.  Inside the object `false` and `0` are settings, as in `local_login: false`.

If this locks everybody out, for example with `local_login: false` and a broken or unreachable provider, fix or remove the `oidc` configuration in the config file (picked up while running) or in the `CRONICLE_oidc__...` environment variables (which need a restart).  Setting `CRONICLE_oidc__local_login=true` restores password login for administrators.  API keys keep working throughout, as they do not use the login page.

### Client secret

Keep the client secret in the configuration file (readable only by the Cronicle user), or pass it in the environment, which overrides the file:

```
CRONICLE_oidc__client_secret=YOUR_CLIENT_SECRET
```

The secret is never written to storage and never sent to the browser.  Jobs do not inherit the `CRONICLE_*` variables of the Cronicle process (see [Environment Variables](CommandLine.md#environment-variables)), so they do not see a secret passed this way either.  Providers that register Cronicle as a public client (PKCE only) do not need a secret.  When the provider lists `client_secret_basic`, or no methods at all, the secret is sent in the `Authorization` header, otherwise as `client_secret_post`.

### Google Cloud Console

1. In the Google Cloud Console, open **Google Auth Platform** (APIs & Services, OAuth consent screen) for a project of your organization, and set the audience to **Internal**, so only accounts of your Google Workspace organization can use the client.
2. Under **Clients**, create an OAuth client of type **Web application**.
3. Add the redirect URI `<base_app_url>/api/app/oidc_callback` under **Authorized redirect URIs**.
4. Copy the client ID and secret into the `oidc` configuration with `"preset": "google"`, and set `allowed_domains` to your Workspace domain (and `allowed_users`, if only some accounts may sign in).

### Other providers

Any provider that supports OpenID Connect discovery and the authorization code flow, and puts the `email` claim with `email_verified: true` in its ID tokens, works.  Cronicle refuses an e-mail address without that claim, because linking an account by an address that nobody verified would let whoever controls the identity take over the account with that address.  Microsoft Entra ID does not issue the `email_verified` claim (its `email` claim is not verified, and `xms_edov` only says that the domain of the address belongs to the tenant), so every Entra ID sign-in is refused.  Register a confidential web client with the redirect URI above, then set `issuer`, `client_id`, `client_secret` and `title`.  The `issuer` must match the `issuer` value in the provider's discovery document exactly (including any trailing slash).  ID tokens must be signed with an asymmetric algorithm (RS256/384/512, PS256/384/512 or ES256/384/512).  Signing keys are cached and refreshed when a token uses an unknown key ID, at most once per minute.


## Email Configuration

Cronicle will send a number of different types of e-mails in response to certain events.  These are mostly confirmations of actions, or just simple notifications.  Most of these can be disabled in the UI if desired.  The e-mail content is also configurable, including the `From` and `Subject` headers, and is based on plain text e-mail template files located on disk:

| Action | Email Template | Description |
|--------|----------------|-------------|
| **New User Account** | `conf/emails/welcome_new_user.txt` | Sent when a new user account is created. |
| **Changed Password** | `conf/emails/changed_password.txt` | Sent when a user changes their password. |
| **Recover Password** | `conf/emails/recover_password.txt` | Sent when a user requests password recovery. |
| **Job Succeeded** | `conf/emails/job_success.txt` | Conditionally sent when a job completes successfully (depends on event configuration). |
| **Job Failed** | `conf/emails/job_fail.txt` | Conditionally sent when a job fails (depends on event configuration). |
| **Event Error** | `conf/emails/event_error.txt` | Sent when a job fails to launch (depends on event configuration). |

Feel free to edit these files to your liking.  Note that any text in `[/square_brackets]` is a placeholder which gets swapped out with live data relevant to the event which fired off the e-mail.

Here is an example e-mail template file:

```
To: [/notify_success]
From: [/config/email_from]
Subject: Cronicle Job Completed Successfully: [/event_title]

Date/Time: [/nice_date_time]
Event Title: [/event_title]
Category: [/category_title]
Server Target: [/nice_target]
Plugin: [/plugin_title]

Job ID: [/id]
Hostname: [/hostname]
PID: [/pid]
Elapsed Time: [/nice_elapsed]
Performance Metrics: [/perf]
Avg. Memory Usage: [/nice_mem]
Avg. CPU Usage: [/nice_cpu]

Job Details:
[/job_details_url]

Job Debug Log ([/nice_log_size]):
[/job_log_url]

Edit Event:
[/edit_event_url]

Description:
[/description]

Event Notes:
[/notes]

Regards,
Cronicle
```

The stock e-mail templates shipped with Cronicle are plain text, but you can provide your own rich HTML e-mail templates if you want.  Simply start the e-mail body content (what comes after the Subject line) with an HTML open tag, e.g. `<div>`, and the e-mails will be sent as HTML instead of text.

You can include any property from the main `conf/config.json` file by using the syntax `[/config/KEY]`.  Also, to include environment variables, use the syntax `[/env/ENV_KEY]`, for example `[/env/NODE_ENV]`.

<hr/>

&larr; *[Return to the main document](https://github.com/jhuckaby/Cronicle/blob/master/README.md)*
