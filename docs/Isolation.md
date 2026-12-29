&larr; *[Return to the main document](../README.md)*

<hr/>

<!-- toc -->
- [Job Isolation](#job-isolation)
	* [How It Works](#how-it-works)
	* [Requirements](#requirements)
	* [Event Configuration](#event-configuration)
		+ [Who Can Change It](#who-can-change-it)
	* [What the Job Gets](#what-the-job-gets)
		+ [Files of the Job](#files-of-the-job)
		+ [Persistent Directory](#persistent-directory)
		+ [Release Directory](#release-directory)
		+ [Application Files Without a Release Source](#application-files-without-a-release-source)
		+ [Environment](#environment)
		+ [Job Output](#job-output)
	* [Threat Model](#threat-model)
	* [Resource Limits](#resource-limits)
	* [Limitations](#limitations)

# Job Isolation

An event can run each of its jobs as a **temporary user**: a user and group that systemd allocates when the job starts and releases when it ends, like the `DynamicUser=` setting of a service.  The user is not added to `/etc/passwd`, so nobody creates accounts on the servers, and no two running jobs share a user.  A job can therefore read neither the [workload identity](WorkloadIdentity.md) token nor the log, working directory or [release](Releases.md) of another job, and it does not see the configuration, storage, logs or queue of Cronice either.

Without isolation, a job runs as the user of its Plugin (**Run as User (UID)**), and jobs that share that user can read each other's files.  Events without isolation run exactly as before.

## How It Works

Cronice starts an isolated job with `systemd-run` as a transient service unit named `cronice-job-<job_id>.service`, with:

- `DynamicUser=yes`: systemd allocates a UID and GID from the range 61184 to 65519 for the unit, under the name `cronice-job-<job_id>`, and releases them when the unit has stopped.  It also implies `ProtectSystem=strict` (the whole file system is read-only for the job), `ProtectHome=read-only`, a private `/tmp` and `/var/tmp`, `RemoveIPC=yes`, `NoNewPrivileges=yes` and `RestrictSUIDSGID=yes`, so the job cannot leave files or IPC objects behind for a later user of the same UID.
- `ProtectProc=invisible`: the job sees only its own processes in `/proc`, not the command lines or other details of the processes of other users, the daemon's included.
- `ReadOnlyPaths=-/run/lock`, `TemporaryFileSystem=/dev/shm:mode=1777` and `PrivateIPC=yes`: `/run/lock`, which `ProtectProc=` would leave writable for all, is read-only, and the job has a `/dev/shm`, POSIX message queues (`/dev/mqueue`) and System V IPC objects of its own, which neither the server nor other jobs see, and which go with the unit.
- `RuntimeDirectory=cronice-job-<job_id>` with mode `0700`: the job's working directory and `HOME`, writable only by the temporary user, and removed when the unit stops.
- `TemporaryFileSystem=` (an empty, read-only file system) over every directory of Cronice: the Cronice directory itself, which holds the configuration and by default the storage, logs and queue, the directory of the configuration file wherever it really is (a `conf` symlink or `--config` may put it elsewhere, such as `/etc/cronice`), and wherever the configuration puts the storage, `log_dir`, the log archives, `copy_job_logs_to`, `queue_dir` and the release `base_dir`.  Storage writes its records readable by all users, and holds API keys, users and the logs of finished jobs, so no job may see it.  Then only what the job needs is mounted back, at the same paths: its log (writable), its token directory, its own release version (read-only, see [Release Directory](#release-directory)), and the `bin`, `lib` and `node_modules` directories of Cronice, the code of the built-in Plugins (read-only).
- An `ExecStartPre=+` command, run by systemd as root once the user exists, that gives the job's own files (its log and its token files) to the temporary user, and an `ExecStopPost=+` command that gives them back to the daemon before systemd releases the UID.  Nothing on disk belongs to the UID after the job, apart from the [persistent directory](#persistent-directory) of its event, which lies where only root can enter, so the next unit that gets the UID finds nothing of this job.
- `MemoryMax=` (with `MemorySwapMax=0`) and `CPUQuota=` from the job's memory and CPU limits, see [Resource Limits](#resource-limits).
- The job's environment in an `EnvironmentFile=` that only root can read, not on the command line or in the unit's properties, which every user of the server can see.  The file lies in `<log_dir>/isolation`, a directory that only root can enter, together with the result of the unit, which a second `ExecStopPost=+` command writes there.

`systemd-run --pipe --wait` passes the job's standard input, output and error through, waits for the unit and exits with the job's exit code, so the Plugin talks to Cronice over JSON as any other job does.  Aborting the job (manually, on a timeout or a resource limit, or when Cronice shuts down) sends `SIGTERM` to the job's main process through `systemctl kill`, and `SIGKILL` to all its processes after [child_kill_timeout](Configuration.md#child_kill_timeout).  Every process of the job lives in the unit's control group, so none outlives the unit, not even one that leaves the job's process group.

Why systemd and not a range of user IDs that Cronice manages itself: a recycled UID is only safe if the job could not leave anything owned by it on disk, in `/tmp`, in shared memory or in IPC objects.  systemd enforces this with a mount namespace and with `RemoveIPC=`, the same way for every unit, and its UID allocation is shared with all other dynamic users of the server, so two allocators never hand out the same UID.

## Requirements

- Linux with systemd 254 or newer as the init system (for `systemd-run --expand-environment=no`), for example Ubuntu 24.04 or newer, Debian 13 or newer, or RHEL 10.
- The `systemd` module of the name service switch (`libnss-systemd`, `passwd: files systemd` and `group: files systemd` in `/etc/nsswitch.conf`), so that `chown` finds the temporary user by its name.  Ubuntu and Debian enable it by default.
- Cronice runs as root (no `uid` in its configuration), on every server that runs isolated jobs, as only root can start system units.
- The configuration file lies in a directory of its own, which isolated jobs cannot see, such as the `conf` directory of Cronice or `/etc/cronice`, not in a top-level directory such as `/etc`.
- The directories of Cronice listed in [How It Works](#how-it-works) and the job's command must have paths of letters, digits and the characters `/ . _ -` only, because they are passed to systemd in unit properties.
- The job's command, and every program and file it uses outside of its release, must be readable (and executable) by any user, as the job runs as a user with no other rights, and must lie outside of the directories of Cronice, apart from the built-in Plugins in its `bin` directory.

Cronice checks these at startup: the operating system, its own user, systemd and its version (`systemd-run --version`), the directory of the configuration file, the `passwd` and `group` lines of `/etc/nsswitch.conf`, and that nss-systemd resolves users (`getent -s systemd passwd root`), which fails when its library `libnss_systemd.so.2` is missing.  A server that cannot run isolated jobs logs why (in the error log when Cronice runs as root) and fails each of them with the reason, before writing any token, for example `Isolation Error: Isolated jobs need nss-systemd, which resolves the names of temporary users: add 'systemd' to the passwd and group lines of /etc/nsswitch.conf (package libnss-systemd).`  Restart Cronice after fixing the server.

## Event Configuration

Isolation is the `isolated` switch of an event: **Isolated (Temporary User)** in the Event Editor, `isolated: 1` in the [API](APIReference.md#event-data-format), and `isolated: true` in a [configuration source](ApplyConfig.md).

```js
{
	"id": "nightly_export",
	"title": "Nightly Export",
	"plugin": "shellplug",
	"isolated": 1,
	"identity": { "provider": "gcp", "audience": "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider" },
	"release": { "provider": "github", "repo": "my-org/exporter", "asset": "exporter-*.tar.gz", "slug": "exporter" }
}
```

An isolated event:

- runs as the temporary user, whatever **Run as User (UID)** its Plugin sets, so the Shell Script Plugin, which has no user, serves isolated events with a workload identity as well, and no Plugin per application is needed;
- needs no [Job User](WorkloadIdentity.md#job-user) for a workload identity, and does not count for the rule that jobs with and without an identity never share a user;
- cannot be [detached](WebUI.md#detached-mode), as `systemd-run` waits for the job.

### Who Can Change It

On an event with a workload identity, isolation decides who can read the token, so only administrators can switch it on or off, like the Plugin and its parameters (see [Who Can Change It](WorkloadIdentity.md#who-can-change-it)).  The Event Editor sends the switch with every save, which is allowed as long as its value stays the same.  Isolation always comes from the saved event: a per-run override of [run_event](APIReference.md#run_event), a queued run or a chain reaction cannot turn it off, and no job can change it with `update_event`.  Turning isolation off on an event with an identity needs a Plugin with a user of its own, as before.

## What the Job Gets

### Files of the Job

| What | Where | Access |
|------|-------|--------|
| Working directory, `HOME` | `/run/cronice-job-<job_id>` (also in `RUNTIME_DIRECTORY`) | Only the temporary user.  Removed when the unit stops. |
| Temporary files | Private `/tmp` and `/var/tmp` | Only this job.  Removed when the unit stops. |
| Log | `JOB_LOG` | Writable by the temporary user while the job runs, then the daemon's again. |
| Persistent directory | `CRONICLE_STATE_DIR` | Only with `keep_state`, see below. |
| Token files | As for other jobs with an [identity](WorkloadIdentity.md#files-and-environment-variables) | Readable by the temporary user while the job runs, then the daemon's again, and deleted when the job ends. |
| Release | `CRONICLE_RELEASE_DIR` | Read-only, see below. |
| Cronice | Its directory, configuration, storage, logs, log archives, job log copies, queue and release `base_dir` | Hidden, apart from the files above and the code of the built-in Plugins. |
| Processes | `/proc` | Only the job's own processes. |
| Everything else | | Read-only, with the usual permissions of a user that belongs to no group. |

The Plugin's **Working Directory** only resolves a relative command (such as `bin/shell-plugin.js` of the Shell Script Plugin); the job itself starts in its runtime directory.  `USER` and `LOGNAME` hold the name of the temporary user, `cronice-job-<job_id>`.  The `/run` file system usually lives in memory, so a job that writes large temporary files should write them to `/var/tmp`, which is on disk.

### Persistent Directory

An isolated job starts with an empty working directory.  A job that has to remember something between runs, such as a cursor or a small state file, gets a directory for it with the `keep_state` switch of its event: **Persistent Directory** in the Event Editor, `keep_state: 1` in the [API](APIReference.md#event-data-format), and `keep_state: true` in a [configuration source](ApplyConfig.md).  It is off by default, and refused on an event that is not isolated.

The job finds the path in `CRONICLE_STATE_DIR`, and may keep any files and directories there:

```sh
#!/bin/sh
since=$(cat "$CRONICLE_STATE_DIR/cursor" 2>/dev/null || echo 0)
```

The directory is the `StateDirectory=` of the job's unit: `/var/lib/private/cronice-state/<event_id>`, with a link to it at `/var/lib/cronice-state/<event_id>`, the path that the job gets.  systemd creates it before the first run.  It lies outside of Cronice and goes by the ID of the event, so it survives a restart or an upgrade of Cronice, a new release of the job and a new title of the event.

- **Access.**  `/var/lib/private` can be entered only by root, and the unit of a job shows no directory but the one of its own event, so no other event, isolated or not, reads or writes it, unless its jobs run as root.
- **Owner.**  Each job may run as another temporary user.  When a job starts, systemd gives the directory and everything in it to the user of that job.  Between runs the files keep the UID of the last job (or belong to `nobody`, where systemd maps the IDs in a mount), which gives nobody access, as only root can enter.  The mode of a file is kept, its owner is not, so do not rely on it.
- **Parallel jobs.**  An event with the switch runs one job at a time, as a second one would take the directory away from the first.  A `max_children` of more than 1 is refused, and 0 (no limit) counts as 1.  A job also fails, with the name of the unit, while a job that outlived a crash of Cronice still uses the directory.  With **Allow Queued Jobs**, further runs wait instead of failing.
- **Several servers.**  Each server has a directory of its own, and Cronice copies nothing between them.  An event whose target is a server group may find another, or an empty, directory at the next run, so target a single server when the state matters.  A multiplexed event keeps one directory on each server.  To move an event to another server, copy the directory as described below.
- **Turning it off.**  The next job gets no directory and no `CRONICLE_STATE_DIR`.  The files stay, and are there again when the switch is turned on again.
- **Deleting the event.**  Cronice never deletes the directory.  A new event with the same ID gets it, with its files, so remove it if nobody should have them: `rm -r /var/lib/private/cronice-state/<event_id> /var/lib/cronice-state/<event_id>`, on every server that ran the event.  A copy of an event has an ID of its own, and starts with an empty directory.
- **Size.**  Nothing limits the size, and Cronice does not show it.  As root, `du -sh /var/lib/private/cronice-state/*` lists the directories with their sizes, those of deleted events included.  Keep an eye on the file system of `/var/lib`, or make `/var/lib/private/cronice-state` a file system of its own.
- **Backups.**  The directory is not part of the storage of Cronice, so back it up with the server if the job cannot do without it.

To put files there before the first run, or to add some later, do it as root while no job of the event runs:

```sh
dir=/var/lib/private/cronice-state/my_event
install -d -m 700 /var/lib/private
mkdir -p "$dir"
cp -r --remove-destination /path/to/files/. "$dir"
chown -R --reference="$dir" "$dir"
```

`--remove-destination` keeps `cp` from writing through a link that a job left in place of a file.  The last command matters once a job has run: systemd changes the owner of the files only when the directory itself has another owner than the new job, so a file that root adds later would stay out of the job's reach.

### Release Directory

Release directories are readable by all users, so that jobs of events without isolation read them as the user of their Plugin.  The slug directory of an isolated event (`<base_dir>/<slug>`) is closed instead: mode `0700`, owned by the daemon, so no other account on the server can read the release.  The job of the event still reaches its own version, because its unit hides the whole `base_dir` behind an empty, read-only file system and mounts only `<base_dir>/<slug>/releases/<version>` back, at the same path.  The job sees no other release, not even the names of the other slugs.

The primary sets the mode of each slug directory at every release check, from the events that use it.  Every server also closes it when it starts an isolated job, in case the event became isolated after the last check.

Events that share a release directory (the same slug, repository and asset pattern) should all be isolated, or none of them.  Once one of them is isolated, the directory is closed, and the jobs of the others can no longer read it.

### Application Files Without a Release Source

An isolated event without a release source gets no files of its own: its job reads what any user may read.  Cronice does not grant a temporary user access to other directories, by design:

- Access by user or group needs an entry in the user database, which is what isolation avoids: there is no group to add the temporary user to.
- An access control list for the UID of one run would stay on disk when a run ends abnormally (a crash of the server, or a lost `ExecStopPost`), and grant the files to the next unit that systemd gives the same UID.

So keep the code of an isolated event in a release source, and keep secrets out of files: the job obtains them with its [workload identity](WorkloadIdentity.md), for example from a secret manager.  Code that is not secret can also stay in a directory readable by all users, such as `/opt/jobs`, as before.

### Environment

An isolated job gets what other jobs get from Cronice (the `JOB_*` variables, its Plugin parameters, the release and identity variables, and the server's [job_env](Configuration.md#job_env)), but of the environment of the Cronice daemon itself only `PATH`, `LANG`, `LANGUAGE`, `LC_*` and `TZ`.  The rest belongs to the daemon, whose service may be given secrets through `Environment=` or `EnvironmentFile=`, and a Plugin parameter such as `$NAME` cannot pull them in either.  A variable that isolated jobs need goes into `job_env`.

### Job Output

A job tells Cronice its progress and result by [JSON output](Plugins.md#json-output), and some of its properties make the daemon act on the job's behalf.  The output of an isolated job cannot decide what the daemon runs next or where it sends the result, because the daemon does it with its own rights: a chain reaction runs its target as root unless the target is isolated, and web hooks and e-mails carry the server's own settings for them.  So Cronice ignores, and logs in the error log:

- `chain`, `chain_error` and `chain_params`: the event chains only to the targets saved with it, with their saved parameters, as set by its users through the API, the Event Editor or a configuration source.  `chain_data` still reaches the target, which should treat it as input it does not trust.
- `notify_success` and `notify_fail`: the e-mails go only to the addresses saved with the event.
- In `update_event` (with [allow_event_updates_from_jobs](Configuration.md#allow_event_updates_from_jobs)), all of the above and `web_hook`, so a job cannot change them for later runs either.

The other properties are safe to take from an isolated job.  `progress`, `complete`, `code`, `description`, `label`, `perf` and `table` are data that the Web UI shows as text, and `html` is sanitized.  With `allow_event_updates_from_jobs`, `update_event` may still change other settings of the job's own event for its next runs, such as its parameters, timing or limits, but never its isolation, persistent directory, identity or release, so those runs are isolated too.

## Threat Model

An isolated job **can**:

- read and write its own runtime directory, temporary files and log, and the persistent directory of its event, and read its own token files and release;
- read everything that any user of the server may read, and reach the network as the server does;
- use the cloud access of its own workload identity, as any job with an identity.

An isolated job **cannot**:

- read the token files, log, working directory, temporary files or release of another job, isolated or not (other jobs run as other users, and release directories of isolated events are closed);
- read or write the persistent directory of another event;
- see or use the shared memory (`/dev/shm`), message queues or other IPC objects of the server or of other jobs, nor share its own with them;
- read anything of Cronice: its configuration (with the secret key), wherever the configuration file is, the environment of the daemon, its storage (API keys, users, signing keys of workload identity tokens, logs of finished jobs), its own logs and their archives, its queue, or the releases of other events, all of which its unit hides;
- see the processes of other users, or their command lines;
- write anywhere outside its own directories (its runtime directory, its log, the persistent directory of its event, and its private `/tmp`, `/var/tmp`, `/dev/shm` and `/dev/mqueue`), gain privileges through set-user-ID programs, or create such programs;
- leave processes, files or IPC objects behind for a later job that gets the same UID, other than in the persistent directory for the jobs of its own event;
- run another event, pass parameters to one, or send the result anywhere else than its event says (see [Job Output](#job-output)).

What isolation does not cover:

- A job of an event without isolation runs as the user of its Plugin, as before.  If that user is root, as with the Shell Script Plugin on a server where Cronice runs as root, that job can read everything, including the token files of isolated jobs.  Run the other jobs with a workload identity isolated too, and other jobs as users of their own.
- Anyone who can change an isolated event's code (its Plugin parameters or release source) runs code with its access.  The rules of [Who Can Change It](WorkloadIdentity.md#who-can-change-it) apply as before.
- Network access is not restricted by isolation.  On a cloud virtual machine, that includes the metadata server (`169.254.169.254`), which hands out the credentials of the machine's own service account.  To keep isolated jobs away from it, drop their traffic to that address in the firewall of the server, by the UID range of temporary users, for example with nftables: `meta skuid 61184-65519 ip daddr 169.254.169.254 drop` in an `output` chain.  The rule applies to all dynamic users of the server, which is usually what you want.

## Resource Limits

Cronice enforces the [resource limits](WebUI.md#event-resource-limits) of other jobs by watching their processes once a minute, but the processes of an isolated job are not its children.  systemd enforces the limits instead, in the job's unit, with the same values: the memory and CPU limits of the event, else of its category, else the server's `job_memory_max` and `job_cpu_max`.

- **Memory**: `MemoryMax=` with `MemorySwapMax=0`.  When the job reaches the limit, the kernel kills it at once, and the job fails as other jobs do at their limit, for example with `Job Aborted: Exceeded memory limit of 256 MB`.  The limit counts the page cache of the job's files too, which the kernel reclaims before it kills.  The memory sustain time does not apply.
- **CPU**: `CPUQuota=`.  The job is slowed down to the limit (`100` is one CPU core) instead of being aborted, and the CPU sustain time does not apply.

## Limitations

- An isolated job cannot be detached.
- The CPU and memory usage that Cronice shows for an isolated job measures only `systemd-run`, which is the child of Cronice, not the job's own processes.
- If the Cronice daemon crashes or is killed, an isolated job keeps running in its unit until it ends, like other jobs that are not detached, but its token files are deleted at the next start of Cronice, and its token is no longer refreshed.  Its environment file is deleted within a minute after the unit has stopped.  Stop it with `systemctl stop cronice-job-<job_id>.service`.
- The job's output to `JOB_LOG` and to its standard error goes to the job log as before; the job's unit itself logs only its start and end to the journal.
