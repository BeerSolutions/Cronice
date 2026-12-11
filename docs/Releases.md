&larr; *[Return to the main document](../README.md)*

<hr/>

<!-- toc -->
- [Release Sources](#release-sources)
	* [How It Works](#how-it-works)
	* [Configuration](#configuration)
		+ [GitHub App or Token](#github-app-or-token)
	* [Event Release Source](#event-release-source)
		+ [Asset Pattern and Version](#asset-pattern-and-version)
		+ [Publishing Releases](#publishing-releases)
		+ [Who Can Change It](#who-can-change-it)
	* [Directory Layout](#directory-layout)
	* [Polling](#polling)
	* [Release Callback](#release-callback)
		+ [GitHub Webhook](#github-webhook)
		+ [CI Step](#ci-step)
		+ [Exposing Only the Callback Path](#exposing-only-the-callback-path)
		+ [Callback Threat Model](#callback-threat-model)
	* [Multiple Servers](#multiple-servers)
	* [Limitations](#limitations)

# Release Sources

An event can have a **release source**: a GitHub repository and an asset name pattern.  Cronicle keeps the newest matching release of that repository downloaded, verified and unpacked on disk, and every job of the event gets the directory of that release.  This replaces deploy scripts that download releases on a timer.

Release sources are disabled until [base_dir](#configuration) is set.

## How It Works

For every release source, the primary server:

1. Lists the 30 most recent releases of the repository (one API call per repository, with `If-None-Match`, so an unchanged list costs a `304 Not Modified`).
2. Selects the **newest published release** (by publish date, skipping drafts and pre-releases) that has **exactly one** uploaded asset matching the pattern.  It does not use `releases/latest`, because one repository may publish several projects, each with its own assets.
3. If that version is already current, unpacked from the same asset, nothing happens.  If it is on disk from the same asset (for example after a rollback), Cronicle switches to it without a download.  A version published again (a new asset under the same version, for example after a rollback) is downloaded again and replaces the copy on disk: Cronicle compares the asset ID and update time that GitHub reports with the ones it recorded when it unpacked the version.
4. Otherwise it downloads the asset.  If the release also has an asset with the same name plus `.sha256`, Cronicle downloads that first and refuses the release when the SHA-256 of the asset does not match.
5. Unpacks the `.tar.gz` into a temporary directory, moves it to `releases/<version>`, and atomically switches the `current` symlink to it.
6. Removes old versions, keeping the newest [keep_versions](#configuration), the current version, and any version that a running job was started with.  A replaced copy of a version published again is kept until no job of that version runs.

A failed download, checksum mismatch or refused archive leaves the current version in place, and the error is shown in the event editor.  A failed download is retried on the next check.  An asset that failed its checksum or was refused as an archive is not downloaded again until it or its `.sha256` asset changes (a new upload of either, or a new release).

Cronicle follows the source: if the newest release is deleted, or marked as a draft or pre-release, the previous release becomes current again.  This is also how you roll back a bad release.

## Configuration

Add a `releases` object to `conf/config.json`:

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

| Property | Default | Description |
|----------|---------|-------------|
| `base_dir` | (empty) | Directory that holds all releases.  Release sources are disabled while this is empty.  Use a directory used only for release sources, not the Cronicle installation directory or one of its subdirectories such as `data` or `logs`: every directory name in it is a slug that event editors can choose, and Cronicle creates and cleans up files in it.  It must be writable by the user Cronicle runs as: when Cronicle starts as root with `uid` set, it gives a `base_dir` that it creates to that user, but an existing directory keeps its owner.  A directory created by hand as root, or by an earlier version of Cronicle, needs a `chown` to that user. |
| `poll_interval` | `300` | Seconds between checks of all release sources (minimum `60`). |
| `keep_versions` | `3` | Number of most recently activated versions to keep per source (minimum `2`).  Jobs on other servers are known to the primary from their status reports, so the version a remote job has just started with must survive one more release without that report. |
| `callback_secret` | (empty) | Shared secret of the [release callback](#release-callback), at least 16 characters.  The callback endpoint only exists while this is set. |
| `callback_token` | (empty) | Token that makes the path of the [release callback](#callback-path-token) unguessable, at least 16 characters.  The callback is then `/release-callback/<hex SHA-256 of the token>`, and `/release-callback` is an unknown path.  It needs `callback_secret`: the signature stays required. |
| `github.api_url` | `https://api.github.com` | GitHub REST API base URL.  Change it for GitHub Enterprise Server (`https://github.example.com/api/v3`). |
| `github.token` | (empty) | Token for the GitHub API, used when `app_id` is empty. |
| `github.app_id` | (empty) | GitHub App ID (or client ID).  When set, Cronicle authenticates as the app. |
| `github.private_key_file` | (empty) | Path to the GitHub App private key (PEM). |

Keep secrets out of the event definitions: they only live in the configuration file, or in environment variables, using the [configuration override syntax](CommandLine.md#environment-variables):

```sh
CRONICLE_releases__github__token=github_pat_...
CRONICLE_releases__callback_secret=...
CRONICLE_releases__callback_token=...
```

Make the configuration file readable only by the user Cronicle runs as (mode `0600`).  Jobs do not inherit the `CRONICLE_*` variables of the Cronicle process (see [Environment Variables](CommandLine.md#environment-variables)), so they do not see a secret passed this way either.

Changes to this configuration take effect after a restart.

### GitHub App or Token

**GitHub App (recommended).**  Create a GitHub App with the repository permission **Contents: Read-only** and no other permissions, install it on the repositories that hold your releases, and download a private key.  For each check, Cronicle signs a short-lived JWT with the private key (RS256, built-in Node `crypto`, valid for 9 minutes), finds the installation for the repository, and requests an installation token **limited to that one repository and `contents: read`**.  It revokes the token as soon as the check is done, so no long-lived GitHub credential exists outside the private key file.

```js
"github": {
	"app_id": "123456",
	"private_key_file": "/etc/cronicle/github-app.pem"
}
```

**Token.**  Alternatively set `github.token` to a fine-grained personal access token with **Contents: Read-only** access to the release repositories only.  The token is long-lived, so rotate it like any other credential.  For public repositories the token is optional, but unauthenticated API calls have a low rate limit.

Only a GitHub App limits which repositories events can use: Cronicle finds no installation for any other repository.  A token can still read every public repository, and so can Cronicle without credentials, so anyone who can edit events can point a release source at any public repository.

A release source names its repository by `owner/name`.  Only a GitHub App also protects against a takeover of that name: when the owner renames or deletes the account or organization and someone else registers the old name (repository hijacking), the repository under that name belongs to someone else, and with a token or without credentials Cronicle installs the releases of the new owner, also for an event with a workload identity.  The app is not installed on the new repository, so its checks fail instead.  A renamed repository is answered with a redirect, which Cronicle refuses, so the source must be updated to the new name.

## Event Release Source

In the event editor, expand **Release Source** and fill in:

- **GitHub Repository**: `owner/name`, for example `my-org/my-app`.
- **Asset Pattern**: the file name of the release asset, see below.
- **Directory Name**: the name of the release directory under `base_dir`, for example `my-app`.  It must start with a letter or digit, contain only lowercase letters, digits, `.`, `_` and `-`, and be at most 64 characters long.

Through the API, the event has a `release` object:

```js
"release": {
	"provider": "github",
	"repo": "my-org/my-app",
	"asset": "my-app-{version}.tar.gz",
	"slug": "my-app"
}
```

The `slug` is lowercase so that it names exactly one directory on case-insensitive file systems as well, such as the default APFS volumes of macOS: there `My-App` and `my-app` are the same directory, and a second event could otherwise write releases of another repository into the directory of the first.

Several events can share one release source (the same `slug` with the same repository and pattern), for example several jobs that run different commands of one application.  A `slug` that is already used by an event with a different repository or pattern is refused.  Set `release` to an empty string to remove the source.  Removing a source does not delete its directory.  A version that another source left in a directory (an event that was deleted, or changed to another repository or pattern) is never used: until a release of the new source is installed, its jobs start without a release directory, and the same version number from the new source is downloaded again rather than reused.

### Asset Pattern and Version

The pattern is matched against the whole asset name.  It may use `*` (any characters) once, `?` (one character) and `{version}` once, and must end with `.tar.gz` or `.tgz`.

- With `{version}`, the version is the matching part of the asset name: `my-app-{version}.tar.gz` matches `my-app-1.4.2.tar.gz` with version `1.4.2`.  This lets one repository publish several projects under tags like `my-app/v1.4.2` and `other-app/v2.0.0`.
- Without `{version}`, the version is the release tag.

The version becomes a directory name, so it must start with a letter or digit and contain only letters, digits, `.`, `_`, `+` and `-`.  A release whose version does not fit is reported as an error.  A pattern that matches more than one asset of a release is also an error (`my-app-*.tar.gz` with `-linux` and `-macos` assets, for example).

### Publishing Releases

Attach the archive, and preferably its checksum, to the GitHub release:

```sh
tar -czf my-app-1.4.2.tar.gz -C dist .
sha256sum my-app-1.4.2.tar.gz > my-app-1.4.2.tar.gz.sha256
gh release create v1.4.2 my-app-1.4.2.tar.gz my-app-1.4.2.tar.gz.sha256
```

The `.sha256` file may contain just the hex digest, or `sha256sum` output (`<hex>  <file name>`).  With file names, the line for the asset is used.

Cronicle looks for the `.sha256` file when it installs a version, and never again for that asset.  A check that runs while the archive is already attached but its `.sha256` file is not installs the version without verification, for good.  So publish a release only once all its assets are attached: create it as a draft, upload the assets, then publish it (`gh release create` with files does this, and Cronicle ignores drafts), or upload the `.sha256` file before the archive.

The archive may contain only regular files and directories.  Symbolic links, hard links, devices and other special entries are refused, as are absolute names and names with `..`.  Files are unpacked with mode `0755` when any execute bit is set in the archive, and `0644` otherwise.

### Who Can Change It

The release source picks the code that the jobs of the event run, just like the script in its Plugin parameters.  Users with the `create_events` or `edit_events` privilege can set, change and remove it, except on an event with a [workload identity](WorkloadIdentity.md#who-can-change-it): there only administrators can, and the event editor shows the section read-only to other users.  A run that was queued before the identity was added or changed starts with the saved release source, not with the one it was queued with.  The script of an event with an identity should use only `CRONICLE_RELEASE_DIR`, the directory of its own release source, and never a path into the release directory of another event, which users without administrator rights may be able to change.  Release directories belong to the user that Cronicle runs as, so a job that runs as that user can change the files of any release, including the release of an event with an identity.  Run the jobs of events with an identity and all other jobs as different users (the Plugin's user setting, or [Job Isolation](Isolation.md)), and none of them as the Cronicle user, as with the token files of [workload identities](WorkloadIdentity.md#security-notes-and-limitations).

The release directory of an [isolated](Isolation.md) event is closed to all other accounts (the slug directory has mode `0700`), and only the jobs of that event see it, through a mount of their own (see [Release Directory](Isolation.md#release-directory)).  Events that share a release directory should be isolated alike.

Jobs cannot change the release source of any event through `update_event`, even with [allow_event_updates_from_jobs](Configuration.md#allow_event_updates_from_jobs): Cronicle drops the `release` key, logs the attempt, and applies the rest of the update.

## Directory Layout

```
<base_dir>/
	my-app/
		current -> releases/1.4.2
		releases/
			1.4.1/
			1.4.2/
			.1.4.1.json
			.1.4.2.json
```

Each `.<version>.json` records the source that installed the version (repository and asset pattern) and the asset that it was unpacked from (asset ID, update time, SHA-256 and whether a `.sha256` file verified it).  A version is used only by the source in its record: a version on disk without its record, or with the record of another source, is not used and is downloaded again.

Every job of an event with a release source is pinned at launch to the version of that source that is current at that moment, and gets two environment variables:

| Variable | Example |
|----------|---------|
| `CRONICLE_RELEASE_DIR` | `/opt/cronicle/releases/my-app/releases/1.4.2` |
| `CRONICLE_RELEASE_VERSION` | `1.4.2` |

A Plugin parameter may refer to them (as `$CRONICLE_RELEASE_DIR`), but cannot have their name (see [Reserved Parameter IDs](Plugins.md#reserved-parameter-ids)).  Use `$CRONICLE_RELEASE_DIR` in job scripts, rather than the `current` link: a new release can arrive while the job runs, and the pinned directory stays the same and is not removed until the job finishes.  When no version of the source is installed yet, the variables are not set.

When the same source publishes the same version again while a job of that version runs, the old copy is moved aside (to `releases/.replaced-<id>-<version>`) rather than deleted, and removed once no job of that version runs.  The job keeps its working directory and the files it has open, but files it opens later by path come from the new copy.  This applies only to the source that the job runs: when the release directory now belongs to another source (the event was changed or deleted, and another event uses the directory) and that source has the same version, the version is not installed while the job runs.  The check reports an error, and the first check after the job ends installs it.  The running jobs are checked again right before the copy on disk is replaced, so a job that started during the download (for example a queued run) counts too.

## Polling

The primary server checks every release source every `poll_interval` seconds, one repository after another.  All sources that use the same repository share one release list and one token per check.  Checks of one repository never run in parallel: a request that arrives while a check runs is folded into one more check after it.

The polling interval is the safety net.  For immediate updates, add the [release callback](#release-callback).

## Release Callback

With `callback_secret` set, Cronicle accepts:

```
POST /release-callback
```

or, with [`callback_token`](#callback-path-token) set as well:

```
POST /release-callback/<hex SHA-256 of callback_token>
```

The request is a GitHub `release` webhook, or the same thing sent by a CI job.  A valid request only means "check this repository now": Cronicle then runs exactly the same check as a poll.  Nothing else from the request is used: not the release, tag, asset IDs or URLs in the payload, and nothing from the request ever reaches a file path or command.

The request must have:

- `Content-Type: application/json` and a JSON body with `repository.full_name` (`owner/name`),
- `X-GitHub-Event: release` (or `ping`),
- `X-Hub-Signature-256: sha256=<hex>`: the HMAC-SHA256 of the raw body with `callback_secret` as the key, as GitHub signs webhooks.

Cronicle answers every request to this path with `202 Accepted`, whatever its method: a valid release event, a bad or missing signature, a `ping`, another event type, a repository without a release source, and a request to a server that is not the primary.  Callers learn nothing from the answer.  Reasons are logged on the server at debug level 5.  Above 30 correctly signed requests per minute for one repository (the one named in the signed body; signed requests without a repository share one limit) the answer is `429 Too Many Requests`.  Requests without a valid signature never count towards a limit, and every repository has its own, so neither unsigned requests nor the requests of one repository crowd out the deliveries of another.  Two exceptions come from the web server and the generic CORS handler, as on every path: a body that the web server parses as JSON (any `Content-Type` that matches `http_regex_json`, which includes `text/plain`) but that is not valid JSON is refused with `400 Bad Request` before Cronicle sees it, and an `OPTIONS` request gets the CORS preflight answer (`200 OK`).  The web server also logs such an invalid body in full, at error level, before any routing (see [Callback Threat Model](#callback-threat-model)).

One secret for all repositories (instead of one per source) means that a single GitHub organization webhook covers every repository, and the secret never has to be stored next to event definitions.  A leaked secret only allows asking for checks that polling would do anyway, within the rate limit.

### Callback Path Token

With `callback_token` set, the callback path also carries a secret, the way the webhook path of a [Flux](https://fluxcd.io/flux/components/notification/receivers/) `Receiver` does (`/hook/sha256sum(token+name+namespace)`).  The path is the lowercase hex SHA-256 digest of the token:

```sh
TOKEN=$(head -c 32 /dev/urandom | sha256sum | cut -d ' ' -f 1)
printf '%s' "$TOKEN" | sha256sum | cut -d ' ' -f 1
# 3f0c...e9a1 (64 characters): the callback is POST /release-callback/3f0c...e9a1
```

Use a random token of at least 32 characters, other than `callback_secret`.  The path takes the digest rather than the token, so the token itself never appears in a URL: not in the web server log, the log of a proxy, or the webhook settings and deliveries on GitHub.  The digest is still the address of the callback, so keep the URL as private as the token.

A request to any other path, such as `/release-callback`, a digest of another token or the digest in upper case, gets from the web server the same answer as an unknown path, before the callback looks at the request: `404 Not Found`, or `400 Bad Request` on every path alike when the body is declared as JSON but does not parse.  The callback never sees such a request: it is not checked for a signature and counts towards no limit.  So nobody who does not know the URL learns that the callback exists.  The digest in the path is compared in constant time.  A request to the right path is then handled as described above, and still needs a valid signature: the path only hides the endpoint, it does not authenticate the request.

Without `callback_token` the callback stays at `/release-callback`.  To switch, set the token, restart Cronicle, and change the URL in the webhook and in the CI steps: until they use the new URL, their requests get `404` and the next poll does their checks.  To rotate the token, do the same with a new one.

### GitHub Webhook

In the repository (or organization) settings, add a webhook:

- **Payload URL**: `https://cronicle.example.com/release-callback`, or with `callback_token` set, `https://cronicle.example.com/release-callback/<digest>`
- **Content type**: `application/json` (form encoded payloads are ignored)
- **Secret**: the `callback_secret`
- **Events**: *Let me select individual events*, then **Releases** only

GitHub sends a `ping` when the webhook is created, which Cronicle accepts.

### CI Step

A CI job can send the same request after it publishes a release, for example in GitHub Actions:

```yaml
- name: Notify Cronicle
  env:
    CALLBACK_SECRET: ${{ secrets.CRONICLE_CALLBACK_SECRET }}
    CALLBACK_URL: ${{ secrets.CRONICLE_CALLBACK_URL }}
  run: |
    body='{"repository":{"full_name":"${{ github.repository }}"}}'
    signature=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$CALLBACK_SECRET" -hex | sed 's/^.* //')
    curl -fsS -X POST "$CALLBACK_URL" \
      -H 'Content-Type: application/json' \
      -H 'X-GitHub-Event: release' \
      -H "X-Hub-Signature-256: sha256=$signature" \
      --data-binary "$body"
```

The body must be sent byte for byte as it was signed (`--data-binary`).  `CRONICLE_CALLBACK_URL` is `https://cronicle.example.com/release-callback`, or `https://cronicle.example.com/release-callback/<digest>` with `callback_token` set.  Keep it in a secret as well when it holds the digest, so it is masked in the job log.

### Exposing Only the Callback Path

The callback is the only part of Cronicle that is meant to be reachable from the internet.  Keep the UI, the API and the server-to-server ports on the internal network, and publish only this one path through your reverse proxy or tunnel, the same way as other single-purpose public endpoints (an OIDC discovery path of a cluster API server, or the webhook receiver path of a GitOps controller):

- match the path exactly: `^/release-callback$`, or with `callback_token` set, the prefix `/release-callback/`, for example `^/release-callback/[0-9a-f]{64}$`.  The proxy does not need to know the token: Cronicle answers every other digest with `404`.
- allow only `POST` (block every other method, including `OPTIONS`)
- require the `X-Hub-Signature-256` header and `Content-Type: application/json`
- limit the body size to 256 KB (release payloads are tens of KB)
- limit the number of requests per client IP address, for example to a few dozen per minute
- route it to the primary server (or to all servers: only the primary acts on it)
- answer everything else with `404`

For example, as an nginx server block:

```nginx
limit_req_zone $binary_remote_addr zone=release_callback:1m rate=30r/m;

server {
	listen 443 ssl;
	server_name cronicle-hooks.example.com;

	# with callback_token set: location ~ ^/release-callback/[0-9a-f]{64}$ {
	location = /release-callback {
		limit_except POST { deny all; }
		client_max_body_size 256k;
		limit_req zone=release_callback burst=10 nodelay;
		if ($http_x_hub_signature_256 = "") { return 403; }
		if ($content_type !~ "^application/json") { return 415; }
		proxy_pass http://cronicle.internal.example.com:3012;
	}

	location / {
		return 404;
	}
}
```

With a tunnel or ingress that routes by path, the rule is the same: one route for the regular expression `^/release-callback$` (or `^/release-callback/[0-9a-f]{64}$` with `callback_token` set) to Cronicle, and no route for anything else.  Many tunnel connectors route only by host name and path, and cannot filter by method or body size.  Then add rules in the web application firewall in front of the tunnel instead: for the callback host name, block every request whose method is not `POST`, that has no `X-Hub-Signature-256` header, whose `Content-Type` is not `application/json` or whose body is larger than 256 KB, and add a rate limiting rule per client IP address.

The web server inside Cronicle reads and buffers the whole request body before any handler runs, and it has no per-path body limit.  Two `WebServer` settings protect the Cronicle process itself, whatever is in front of it:

- `http_max_upload_size`: the largest request body, for every path (the sample configuration allows 100 MB).  Cronicle never needs large request bodies itself: set it to the largest request your API clients send, such as an event with its script.
- `http_request_timeout`: seconds after which a request is answered with `408` (the default `0` means no limit; `http_timeout` only closes idle connections, not a client that sends its body slowly).

### Callback Threat Model

| Threat | Mitigation |
|--------|------------|
| Forged request makes Cronicle install attacker-chosen code | The request selects nothing.  Cronicle installs only what it selects itself from the GitHub API of the configured repository, with the configured credentials, verified with `.sha256` when present. |
| Forged request triggers work | HMAC-SHA256 signature over the raw body, compared with `crypto.timingSafeEqual`; unsigned requests are dropped before any lookup or API call. |
| Probing for valid secrets, repositories or sources | One answer for every outcome (`202 Accepted`), work happens after the answer, reasons only in the server log. |
| Finding the callback | With `callback_token` set, the path holds the SHA-256 digest of a random token, compared in constant time; every other path is `404`, the same as any unknown path, so the endpoint cannot be found by scanning.  The token is never part of a URL, so it is not in any log; the digest is, in the debug log of the web server and in proxy logs, as every request path is. |
| Request data reaching file paths, commands or URLs | The repository name is only a lookup key among the configured sources; API calls use the configured spelling.  Versions come from the GitHub API and must be safe directory names. |
| Replay of a valid webhook | Anyone who sees a signed delivery can send it again (on GitHub, every administrator of the repository sees it under Recent Deliveries).  A repeated check of an unchanged repository does nothing (`304 Not Modified`, version already current), but replays use up the limit of that repository: its genuine deliveries may be answered `429` for up to a minute, and the next poll checks it anyway.  Other repositories are not affected. |
| Flooding | Unsigned requests trigger no check, but each costs a buffered body and one HMAC, and a body that is not valid JSON is also written in full to the web server error log (`WebServer.log`), so a flood fills the disk of the server as fast as it is sent.  Limit them in front of Cronicle (method, headers, body size and requests per IP address, see above) and with `http_max_upload_size` and `http_request_timeout`.  The limits only slow this down: with the example above, a client that sends 256 KB bodies of invalid JSON with a forged signature header still adds up to about 7.5 MB per minute and IP address to the log (about 11 GB per day) before the nightly [log archive](Configuration.md#log_archive_path), so also rotate `WebServer.log` by size, or keep that much free disk space.  Signed requests are limited to 30 per minute per repository and to one check per repository every 10 seconds, and parallel requests fold into one check, so a release is never downloaded twice. |
| Path or archive tricks in a release | Only regular files and directories, no absolute names or `..`, no links, every target checked to be inside the release directory, size and entry limits. |
| Token leaking to the asset storage host | The API answers asset downloads with a redirect; the token is only ever sent to the API origin, and redirects may not downgrade from HTTPS to HTTP. |
| Exposure of the rest of Cronicle | The callback is a separate fixed path, outside `/api/`, that opens no other API or UI.  Publish only that path. |
| Leaked callback secret | An attacker can request checks (rate limited), not choose what is installed.  Repositories without a release source start no check, and a repository is checked at most once every 10 seconds.  With a GitHub App a check costs up to three API calls (token, release list, revocation), so up to about 1,000 calls per hour and repository, which exceeds the GitHub API rate limit of an installation (5,000 requests per hour) once five or more of its repositories have release sources: checks then fail until the limit resets.  Rotate the secret in the configuration and in the webhook or CI secret. |

The secret is compared in constant time, but the web server reads and buffers the whole request body before Cronicle sees it (up to `http_max_upload_size`), and logs a body that is not valid JSON in full before any routing, so limit the method, headers, body size and request rate in front of Cronicle, as described in [Exposing Only the Callback Path](#exposing-only-the-callback-path).

## Multiple Servers

Release checks, downloads and the callback run on the primary server only, into its local `base_dir`.  Jobs on the primary always find their release directory.  For jobs that run on other servers, put `base_dir` on storage shared by all servers (the same path everywhere), or target such events at the primary.  The jobs that other servers run count as running jobs for the rules above, including the jobs of a server that lost contact with the primary until they are given up after [dead_job_timeout](Configuration.md#dead_job_timeout).  After a server becomes primary (at startup or after a failover), it waits for [scheduler_startup_grace](Configuration.md#scheduler_startup_grace), as the scheduler does, so that the other servers can report their running jobs, then checks all sources.  Callbacks that arrive before that are ignored, as that first check covers them.

## Limitations

- Only GitHub (and GitHub Enterprise Server through `api_url`), and only `.tar.gz` / `.tgz` assets.
- Archives may not contain symbolic or hard links.
- Fixed limits: 2 GiB per asset, 200,000 entries and 8 GiB unpacked, 64 KiB for a `.sha256` file, and the 30 most recent releases are considered.  Every tar header counts as an entry, so a file with a pax or GNU long name header counts twice.  The 8 GiB cover the whole uncompressed archive, with an allowance of 1 KiB per entry for headers and padding.
- A version published again is recognized by the asset ID and update time that GitHub reports.  Its copy on disk is replaced by two renames in a row, because Node cannot exchange two directories in one call: for that instant the version directory (and `current`, when it is the current version) does not exist.  If Cronicle stops between the two renames, it moves the old copy back when it starts again.  Prefer publishing a new version.
- A job on a server that has been out of contact with the primary for longer than [dead_job_timeout](Configuration.md#dead_job_timeout) no longer counts as running, as for the rest of Cronicle: its version may be removed, or replaced by another source that now uses the release directory.
- The status of the last check is kept in memory.  After a restart, the first poll fills it again from the record of the installed version, without the time it was installed.
- A release without a `.sha256` asset is installed without verification, and is marked as such in the event editor.  A `.sha256` file attached later is not used for a version that is already installed (see [Publishing Releases](#publishing-releases)).
