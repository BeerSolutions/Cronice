&larr; *[Return to the main document](../README.md)*

<hr/>

<!-- toc -->
- [Workload Identity](#workload-identity)
	* [How It Works](#how-it-works)
	* [Cronicle Configuration](#cronicle-configuration)
		+ [Issuer](#issuer)
		+ [Signing Keys](#signing-keys)
		+ [Exporting the JWKS](#exporting-the-jwks)
		+ [Rotating Keys](#rotating-keys)
	* [Event Configuration](#event-configuration)
		+ [Identity Properties](#identity-properties)
		+ [Who Can Change It](#who-can-change-it)
	* [What the Job Receives](#what-the-job-receives)
		+ [Files and Environment Variables](#files-and-environment-variables)
		+ [Inherited Credentials](#inherited-credentials)
		+ [Token Claims](#token-claims)
		+ [Refresh](#refresh)
		+ [Cleanup](#cleanup)
	* [Google Cloud](#google-cloud)
	* [AWS](#aws)
	* [Azure](#azure)
	* [Security Notes and Limitations](#security-notes-and-limitations)

# Workload Identity

Cronicle can give each job a short-lived OpenID Connect (OIDC) token, signed by Cronicle itself.  Cloud providers that support workload identity federation exchange that token for their own short-lived credentials.  Jobs then reach Google Cloud, AWS or Azure without static keys on disk, in the same way as Kubernetes pods with projected service account tokens.

## How It Works

1. The primary server holds RSA signing keys, and publishes the public keys as a JSON Web Key Set (JWKS).
2. You register Cronicle as an OIDC identity provider at your cloud provider, and grant access to the token subject of each event (`event:<event_id>`).
3. When a job of an event with an identity starts, the primary signs a token for it.  The job's server writes the token to a private file, and points the cloud SDKs at it through environment variables.
4. The SDKs read the file whenever they need new credentials.  Cronicle replaces the file before the token expires, for as long as the job runs.

Google Cloud accepts an uploaded JWKS, so Cronicle does not need to be reachable from the internet for it.  AWS and Azure fetch the keys from the issuer, so for them the [discovery endpoints](#exporting-the-jwks) must be publicly reachable over HTTPS.

## Cronicle Configuration

### Issuer

The `iss` claim of every token.  It must match the issuer configured at the cloud provider exactly.  It defaults to [base_app_url](Configuration.md#base_app_url), and you can set it explicitly with [identity_issuer](Configuration.md#identity_issuer):

```js
"identity_issuer": "https://cronicle.example.com"
```

Trailing slashes are removed.  Cloud providers require an `https://` issuer, even when they never contact it.  Changing the issuer later breaks the trust at every provider, so choose a stable name.

### Signing Keys

The primary server creates the keys on its first start, and stores them in storage under `global/identity_keys`.  All primary-eligible servers share them through storage.  The set always contains:

- the **current** key, which signs tokens,
- the **next** key, already published, which becomes the current key at the next rotation,
- **retired** keys, published for 24 hours after rotation so that tokens they signed remain verifiable.

Keys are RSA 2048-bit, and tokens are signed with `RS256`, which Google Cloud, AWS and Azure all accept.  The set never holds more than 8 keys, the maximum Google Cloud accepts in an uploaded JWKS.

### Exporting the JWKS

The public keys are available in three ways:

- `GET /.well-known/jwks.json`, and the discovery document at `GET /.well-known/openid-configuration` (no authentication; they contain public keys only).
- The [get_identity_keys](APIReference.md#get_identity_keys) API (administrators only).
- The command line, which reads storage directly and works while Cronicle runs:

```
/opt/cronicle/bin/control.sh jwks > jwks.json
```

If Cronicle runs behind a reverse proxy under a path prefix, for example with the issuer `https://example.com/cronicle`, the proxy must route `https://example.com/cronicle/.well-known/...` to Cronicle's `/.well-known/...`.

### Rotating Keys

Rotate keys with the [rotate_identity_keys](APIReference.md#rotate_identity_keys) API.  Rotation promotes the next key to signing, retires the current key, and adds a new next key.  Because the new signing key was already published as the next key, rotation does not break jobs as long as the provider has the JWKS from after the previous rotation.

With an uploaded JWKS (Google Cloud), upload the new JWKS after **every** rotation.  If you rotate twice without uploading, the provider does not know the signing key, and token exchanges fail until you upload it.

A key retired less than an hour ago may still verify a valid token, so it is never removed from the set early.  When the set is full and its oldest retired key is that recent (more than six rotations within an hour), rotation fails with an error that says how long to wait.

Rotation does not help when the private keys have leaked, as the leaked keys stay in the JWKS as retired keys for up to a day.  Replace the whole key set instead:

1. Stop Cronicle on the primary server and on every [backup server](Setup.md#multi-server-cluster) that can become primary.  A server loads the keys into memory when it becomes primary, so a backup that takes over while you replace them keeps signing with the old keys until it is restarted.
2. Delete the key set from storage: `/opt/cronicle/bin/storage-cli.js delete global/identity_keys`
3. Start the primary.  It creates a new key set, with none of the old keys.  Then start the backup servers.
4. Upload the new JWKS to every provider that has an uploaded copy (Google Cloud).  Providers that fetch the JWKS from the issuer stop trusting the old keys only once they fetch it again.

Tokens signed with the old keys stop working at the provider as soon as it has the new JWKS.  Running jobs receive tokens signed with the new keys at their next refresh.

## Event Configuration

An event gets an identity through its `identity` property, in the Event Editor (the **Identity** section) or through the API.  An event without the property, or with `identity` set to `false`, gets no token.  The jobs of an event with an identity must run as a user of their own: a temporary user of each job, with [Job Isolation](Isolation.md), or a user set in its Plugin (see [Job User](#job-user)).

```js
"identity": {
	"provider": "gcp",
	"audience": "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider",
	"service_account": "my-service-account@my-project.iam.gserviceaccount.com"
}
```

### Identity Properties

| Provider | Property | Description |
|----------|----------|-------------|
| (all) | `provider` | `gcp`, `aws`, `azure`, or an empty string for a raw token. |
| raw | `audience` | **(Required)** The `aud` claim of the token. |
| `gcp` | `audience` | **(Required)** The full resource name of the Workload Identity Provider, starting with `//iam.googleapis.com/`.  The token's `aud` claim is this name with an `https:` prefix, which is the provider's default allowed audience. |
| `gcp` | `service_account` | Optional.  E-mail of a service account to impersonate.  Without it, the job uses the federated identity directly. |
| `gcp` | `token_lifetime` | Optional.  Lifetime of the impersonated access token in seconds, 600 to 43200.  Requires `service_account`.  Lifetimes above one hour need the organization policy `constraints/iam.allowServiceAccountCredentialLifetimeExtension`. |
| `aws` | `role_arn` | **(Required)** ARN of the IAM role to assume. |
| `aws` | `audience` | Optional.  Defaults to `sts.amazonaws.com`. |
| `azure` | `client_id` | **(Required)** Client ID of the app registration or user-assigned managed identity. |
| `azure` | `tenant_id` | **(Required)** Microsoft Entra tenant ID. |
| `azure` | `audience` | Optional.  Defaults to `api://AzureADTokenExchange`. |

Other properties are rejected.  In particular, the token subject cannot be set: it is always derived from the event ID.  An event whose saved `identity` is not valid, such as a property of that name saved by an older version of Cronicle, does not run: each launch fails with an error until an administrator corrects or removes the identity.

### Who Can Change It

The identity gives cloud access to whatever the event runs.  Therefore:

- Only administrators can add, change or remove an event's identity, or delete an event that has one.
- A [configuration source](ApplyConfig.md) applied with an API Key that has the `apply_config` privilege sets the events of that source as an administrator would, identity included.  Give that privilege only to the key of the CI job, and protect the branch it applies from.
- On an event with an identity, only administrators can change the Plugin, the Plugin parameters (such as the script), the target or the [release source](Releases.md#who-can-change-it).  Other users with the `edit_events` privilege can still edit everything else.
- The output of such a job may carry data obtained with the identity, so only administrators decide where it goes: the web hook, the e-mail notifications and the chain reactions (`web_hook`, `notify_success`, `notify_fail`, `chain`, `chain_error`), which pass the `chain_data` of the job to the next event.  Other users cannot set them to a new value on the event, in per-run overrides of [run_event](APIReference.md#run_event) (which are ignored), or on a running job with [update_job](APIReference.md#update_job) or [update_jobs](APIReference.md#update_jobs).  This includes the **Watch** setting of the Job Details page.  They can still clear them.
- When a non-administrator runs such an event manually, per-run overrides of the Plugin parameters and the target are ignored as well.
- When such an event runs as a [chain reaction](Plugins.md#chain-reaction-control), the `chain_params` of the source job are ignored, whoever edited the source event.
- A run that was queued before the event's identity was added or changed runs with the saved Plugin, Plugin parameters, target and release source, not with the ones it was queued with.  Runs queued under the same identity keep their per-run overrides, because these rules already applied to them.  A run interrupted by a shutdown is rerun with the saved Plugin parameters and identity, like a run started by the scheduler, never with those of the interrupted job (see [Job State Files](Configuration.md#job-state-files)).  A run that is starting while an administrator changes the identity keeps the identity its settings were checked against, so the change applies from the next run.
- Jobs cannot change the identity through `update_event`, even with [allow_event_updates_from_jobs](Configuration.md#allow_event_updates_from_jobs).  When they finish, they cannot change the Plugin, Plugin parameters, target, web hook, notifications or chain reactions of an event that has an identity either, through an `update_event` they print or one saved with the event.  This includes a job that ran with that identity, and a job that started before the event got it.  The other fields of the update are applied.  No job can change the release source of an event.
- An update from a non-administrator is saved only if the event's identity is still the one the update was checked against, and a delete only if the event still has no identity.  An update that sends the Plugin, Plugin parameters, target or release source of an event with an identity unchanged (as an API client that sends the whole event does) is saved only if they are still the values it was checked against, so it cannot restore what an administrator changed in the meantime.  If an administrator changes them at the same moment, the update or delete fails with an error, and can be repeated.

A chain reaction starts whichever event has the target ID when the source job ends, and passes it the `chain_data` of the job.  On an event without an identity, users with the `edit_events` privilege can change the Plugin, Plugin parameters and target, and after an administrator deletes an event, users with the `create_events` privilege can create a new event with the same ID.  Therefore chain jobs with an identity only to events that have an identity too.  The other direction is limited by Cronice: only administrators can make an event with an identity the target of a chain, and such a target starts only from a chain that an administrator set on the source event, not from the JSON output of a job (see [Chain reaction targets](Security.md#chain-reaction-targets)).  Moving an event with an identity to another category is not restricted either: when the event has no web hook or notifications of its own, its jobs use those of the category, which only administrators can set.

Data still reaches such a job from users who are not administrators: `post_data` and the other per-run overrides of [run_event](APIReference.md#run_event) (unless the user has `job_read_only`), and the `chain_data` of a source job in a chain reaction.  This is input to the script, not code, but a script that runs with cloud access should validate it like any untrusted input.

### Job User

The simplest way to give every job with an identity a user of its own is to make its event [isolated](Isolation.md): each job then runs as a temporary user that exists only while it runs, no account is created on the server, and no Plugin per application is needed.  The rules in this section apply to events that are not isolated, and isolated events do not count for them.

The jobs of an event with an identity cannot run as the user that Cronicle runs as.  That user can read the token files of all jobs and the signing keys in storage, so a job running as that user could act with the identity of any event.  A job runs as the user in the **Run as User (UID)** setting of its Plugin (`uid`, a user name or number).  A Plugin without one, such as the default Shell Script Plugin, runs its jobs as Cronicle's user.  For the same reason, a user that runs jobs with an identity runs no other jobs: a job of an event without an identity, which users who are not administrators can create and edit, could otherwise read the tokens of the jobs with one.

Cronicle checks both rules in four places:

- An event is saved with a new or changed identity, or with another Plugin while it has an identity, only if the Plugin's user is set and is not Cronicle's user on the primary server.  A number that names no user but equals the number of Cronicle's user, such as `1000.0`, counts as Cronicle's user, as it does when the job starts.  A user name that does not exist on the primary is accepted, because it may exist on the servers that run the job.
- An event without an identity is saved only if no event with an identity runs its jobs as the same user, through the same Plugin or another one.  This applies to administrators as well, and to an `update_event` of a job, which then keeps the event's Plugin and applies the other fields.  Users are compared after resolving names and numbers on the primary server, so a Plugin with the name of a user and one with its number run jobs as the same user.
- A Plugin used by events with an identity cannot be changed to Cronicle's user, or to no user, and no Plugin can be changed to a user that would then run jobs with and without an identity.  The errors list the events that are in the way.
- Every server checks the user again when it starts a job, because the Plugin may have changed since the event was saved, and each server has its own users.  A job that would run as Cronicle's user fails with `Workload Identity Error: Jobs with a workload identity cannot run as the user that Cronice runs as`, before its token file is written.  This applies to detached jobs too.  The primary also refuses to start a job, with an error that lists the events and jobs in the way, if its user runs jobs of the other kind: saved events, or jobs that are still running.  This covers events saved before these rules, and an identity added while a job without one is running.  Saving an event checks the running jobs as well, including those of the event itself: to remove the identity while a job with it is running, abort the job, or wait for it to finish, and save again.

Only root can start processes as another user, so Cronicle must run as root to run jobs with an identity.  If the daemon switched to another account with the `uid` setting so far, remove that setting, and before the next start give the logs it wrote back to root with `chown -R root <log_dir>`: the daemon does not start while an entry directly in `log_dir` belongs to another account (see [log_dir](Configuration.md#log_dir)).  To set up a user for them:

1. Create a system account, for example `useradd --system --create-home cronicle-jobs`, on every server that runs these jobs.  Prefer a user name to a number, as numbers may differ between servers.  Jobs that run as the same user can read each other's token files, so all events with an identity that share a user share their cloud access, like Kubernetes pods that use the same service account.  Give jobs with different cloud permissions separate accounts and Plugins.
2. Set **Run as User (UID)** of a Plugin to the account, for example in a copy of the Shell Script Plugin, and select that Plugin in the events.  The Event Editor warns when the selected Plugin has no user.
3. Check that the account can run the job:
	- The Plugin's command must be readable and executable for the account, and the working directory (the Plugin's **Working Directory**, or Cronicle's base directory) must be accessible.  A standard installation is readable by all users.
	- Cronicle makes the job's log file writable for the job, and writes the token files for the job's user.  The job needs no access to Cronicle's queue directory: for a detached job, the helper process that writes to it keeps running as Cronicle's user.
	- [Release directories](Releases.md) are readable by all users, and `CRONICLE_RELEASE_DIR` points to the job's own.
	- The account's home directory becomes the job's `HOME`.  The Google Cloud CLI keeps its configuration there (`~/.config/gcloud`), so the account needs a writable home directory, or `CLOUDSDK_CONFIG` pointing to a writable directory.
	- Everything else the script uses, such as data directories, sockets and tools, must be accessible to the account.

Events that already have an identity on a Plugin without a user of its own, for example after an upgrade, keep their settings.  Their jobs fail with the error above until an administrator sets the Plugin's user or selects another Plugin.  Such events can still be edited, disabled, or have their identity removed.  Likewise, events without an identity whose user also runs jobs with one keep their settings, but neither kind of job starts, and such events cannot be saved, until an administrator moves one kind to another Plugin and user.

## What the Job Receives

### Files and Environment Variables

Every job of an event with an identity gets a token file, and these environment variables:

| Provider | Variable | Value |
|----------|----------|-------|
| (all) | `CRONICLE_IDENTITY_TOKEN_FILE` | Path of the token file. |
| `gcp` | `GOOGLE_APPLICATION_CREDENTIALS` | Path of a generated credential configuration of type `external_account`, read by the Google Cloud client libraries. |
| `gcp` | `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` | The same file, for the `gcloud` and `gsutil` command line tools. |
| `aws` | `AWS_WEB_IDENTITY_TOKEN_FILE` | Path of the token file. |
| `aws` | `AWS_ROLE_ARN` | The configured role ARN. |
| `aws` | `AWS_ROLE_SESSION_NAME` | `cronicle-<job_id>`, visible in CloudTrail. |
| `azure` | `AZURE_FEDERATED_TOKEN_FILE` | Path of the token file. |
| `azure` | `AZURE_CLIENT_ID` | The configured client ID. |
| `azure` | `AZURE_TENANT_ID` | The configured tenant ID. |
| `aws` | `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE` | `/dev/null`, see [Inherited Credentials](#inherited-credentials). |

These variables override the same names from [job_env](Configuration.md#job_env), the Plugin parameters and the daemon's own environment.

The files live in `<log_dir>/identity/<job_id>/`.  The directory belongs to the daemon (mode `0711`, so it cannot be listed), and each file belongs to the job's user, with mode `0600`.  The daemon does not start if `<log_dir>/identity` is a symlink or belongs to another account (see [log_dir](Configuration.md#log_dir)).  The Google Cloud credential configuration contains no secret; it looks like this:

```js
{
	"type": "external_account",
	"audience": "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider",
	"subject_token_type": "urn:ietf:params:oauth:token-type:jwt",
	"token_url": "https://sts.googleapis.com/v1/token",
	"credential_source": {
		"file": "/opt/cronicle/logs/identity/jmx7us59x0w/token",
		"format": { "type": "text" }
	},
	"service_account_impersonation_url": "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/my-service-account@my-project.iam.gserviceaccount.com:generateAccessToken"
}
```

### Inherited Credentials

Cloud SDKs look for credentials in a fixed order, and several sources come before workload identity.  A job could therefore run with static credentials it inherited, instead of its identity, without any error.  To prevent that, Cronicle removes these variables from the environment of a job with a provider, whether they come from the daemon, [job_env](Configuration.md#job_env) or the Plugin parameters:

| Provider | Removed variables | Why |
|----------|-------------------|-----|
| `aws` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_CREDENTIAL_EXPIRATION`, `AWS_CREDENTIAL_SCOPE`, the legacy `AWS_ACCESS_KEY`, `AWS_SECRET_KEY` and `AWS_SECURITY_TOKEN`, and `AWS_PROFILE`, `AWS_DEFAULT_PROFILE` | Static credentials come first in every AWS SDK.  A profile selects credentials from the shared files. |
| `azure` | `AZURE_CLIENT_SECRET`, `AZURE_CLIENT_CERTIFICATE_PATH`, `AZURE_CLIENT_CERTIFICATE_PASSWORD`, `AZURE_CLIENT_SEND_CERTIFICATE_CHAIN`, `AZURE_USERNAME`, `AZURE_PASSWORD`, `AZURE_TOKEN_CREDENTIALS` | `DefaultAzureCredential` tries `EnvironmentCredential` before `WorkloadIdentityCredential`, and would combine a secret, certificate or password with the identity's client ID.  `AZURE_TOKEN_CREDENTIALS` can restrict the chain to another credential. |
| `azure` | `ARM_CLIENT_CERTIFICATE`, `ARM_CLIENT_CERTIFICATE_PATH`, `ARM_CLIENT_CERTIFICATE_PASSWORD`, `ARM_CLIENT_SECRET`, `ARM_CLIENT_SECRET_FILE_PATH`, `ARM_OIDC_TOKEN`, `ARM_OIDC_TOKEN_FILE_PATH` | The Terraform `azurerm` provider tries a client certificate and a client secret before OIDC.  An inherited OIDC token belongs to another workload: it would replace the job's token, or conflict with it. |
| `gcp` | `CLOUDSDK_AUTH_ACCESS_TOKEN_FILE`, `GOOGLE_OAUTH_ACCESS_TOKEN`, `GOOGLE_CREDENTIALS`, `GOOGLE_CLOUD_KEYFILE_JSON`, `GCLOUD_KEYFILE_JSON`, `GOOGLE_BACKEND_CREDENTIALS` | `gcloud` prefers an access token file over the credential file override.  The Terraform Google provider prefers the next four variables over Application Default Credentials, and the Terraform `gcs` backend does the same with `GOOGLE_BACKEND_CREDENTIALS` and `GOOGLE_CREDENTIALS`.  The client libraries always use `GOOGLE_APPLICATION_CREDENTIALS` first. |

Files cannot be removed, so for AWS Cronicle also points `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE` at `/dev/null`.  Some AWS SDKs, such as JavaScript v3 and Rust, read the default profile of `~/.aws/credentials` and `~/.aws/config` before the web identity variables, and that profile may hold keys, a `credential_process`, an SSO session or a role to assume.

As a consequence, a job with the AWS provider sees no settings from `~/.aws/config` either.  Set the ones it needs as environment variables (in [job_env](Configuration.md#job_env), the daemon's environment or the script), which are kept:

| Setting in `~/.aws/config` | Environment variable |
|----------------------------|----------------------|
| `region` | `AWS_REGION` (the AWS CLI and Python SDK also read `AWS_DEFAULT_REGION`) |
| `ca_bundle` | `AWS_CA_BUNDLE` |
| `endpoint_url` | `AWS_ENDPOINT_URL`, or `AWS_ENDPOINT_URL_<SERVICE>` |
| `retry_mode`, `max_attempts` | `AWS_RETRY_MODE`, `AWS_MAX_ATTEMPTS` |
| `sts_regional_endpoints` | `AWS_STS_REGIONAL_ENDPOINTS` (without it, older SDKs use the global STS endpoint, which works) |
| `use_fips_endpoint`, `use_dualstack_endpoint` | `AWS_USE_FIPS_ENDPOINT`, `AWS_USE_DUALSTACK_ENDPOINT` |

The `s3` section (such as `addressing_style` or `use_accelerate_endpoint`) has no common environment variable; set it in the script's client configuration.  The role session name is not affected, because Cronicle passes it in `AWS_ROLE_SESSION_NAME`.

For the Terraform `azurerm` provider, set `ARM_USE_AKS_WORKLOAD_IDENTITY=true` (or `use_aks_workload_identity = true` in the provider block).  The provider then reads `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID` and `AZURE_TENANT_ID`, which Cronicle sets.  It stops with an error if `ARM_CLIENT_ID` or `ARM_TENANT_ID` are also set to other values.

A raw token (empty provider) points no SDK at anything, so nothing is removed for it.

What remains:

- Fallbacks that come after workload identity in the SDK chains are left alone: container credentials and instance metadata (AWS), managed identity and developer tool logins (Azure), and the metadata server (Google Cloud).  They are only used when the workload identity is not configured at all.
- Tools with their own login state are not affected.  An `az login` session of the job's user is still used by `az` commands, and an active `gcloud` configuration that sets `auth/access_token_file` still takes precedence over the credential file override.  Run jobs with an identity as a user without such logins.
- Credentials that a script passes to an SDK explicitly, or reads from a file on its own, are outside Cronicle's control.

### Token Claims

| Claim | Value |
|-------|-------|
| `iss` | The [issuer](#issuer). |
| `sub` | `event:<event_id>`.  Stable for the life of the event, and the value to bind IAM permissions to. |
| `aud` | The audience, see [Identity Properties](#identity-properties). |
| `iat`, `exp` | Issue and expiry time.  Tokens are valid for one hour. |
| `jti` | A random token ID. |
| `event_id`, `job_id`, `category`, `hostname` | Informational.  Do not base access decisions on them: `category` and `hostname` change when the event moves. |

The `sub` format is part of Cronicle's interface and will not change.  Event IDs never change once created, so renaming an event keeps its access.  Deleting an event and creating a new one with the same custom ID gives the new event the same access.

### Refresh

The primary server replaces each token at half of its lifetime, for every active job, including jobs on remote servers, jobs waiting for a retry on the primary, and jobs adopted after a primary failover or a restart.  A job that waits for a retry on a remote server gets a new token within seconds of starting again.  The new token replaces the file atomically, so a job never reads a partial token.  Jobs can therefore run for longer than any token lifetime, for example over 24 hours.

Only the primary signs tokens.  If a remote server loses its connection to the primary, or there is no primary for a while, its running jobs keep going but their token files are no longer replaced.  The last token expires between about 30 and 60 minutes later, after which the job can no longer obtain new cloud credentials (credentials it already obtained stay valid for their own lifetime).  Refreshing resumes as soon as a primary reaches the server again.

### Cleanup

- When a job finishes, fails or is aborted, its server deletes the job's directory.  Retries reuse the files until the last attempt.
- If the daemon crashes or is killed, the files stay until the next start, when the server deletes the files of all jobs that did not survive.  Detached jobs that are still running keep theirs, and receive new tokens again, as long as their saved event still has the identity they started with.  A detached job whose event lost or changed its identity since keeps running without one, and its token expires within an hour.  A left-behind token expires within an hour.
- A job with an identity that is waiting to start (a multiplex stagger or a retry delay) when its server shuts down is dropped, and an error is logged.  Cronicle saves other waiting jobs to its queue directory at shutdown and starts them after the restart, but it does not accept a job with an identity from that directory: any process that can write there could otherwise ask the primary to sign a token for claims of its choice.
- Tokens never appear in job logs, in the daemon logs, in the job records in storage, or in the job object sent to Plugins.  Only the path of the token file is passed to the job.

## Google Cloud

Google Cloud can use an uploaded JWKS, so Cronicle can stay on a private network.  The issuer must still be an `https://` URL, but Google never contacts it.

1. Create a workload identity pool:

```
gcloud iam workload-identity-pools create my-pool --location=global
```

2. Export the JWKS, and create an OIDC provider with it.  Map the token subject to `google.subject`:

```
/opt/cronicle/bin/control.sh jwks > jwks.json

gcloud iam workload-identity-pools providers create-oidc my-provider \
	--location=global \
	--workload-identity-pool=my-pool \
	--issuer-uri=https://cronicle.example.com \
	--attribute-mapping=google.subject=assertion.sub \
	--jwk-json-path=jwks.json
```

3. Grant access to the subject of each event.  Either directly to resources:

```
gcloud storage buckets add-iam-policy-binding gs://my-bucket \
	--role=roles/storage.objectViewer \
	--member=principal://iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/subject/event:my_event_id
```

Or let the event impersonate a service account, and set `service_account` in the event's identity:

```
gcloud iam service-accounts add-iam-policy-binding my-service-account@my-project.iam.gserviceaccount.com \
	--role=roles/iam.workloadIdentityUser \
	--member=principal://iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/subject/event:my_event_id
```

4. In the event, choose the Google Cloud provider, and enter the provider's full resource name, `//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider`.

After every [key rotation](#rotating-keys), upload the new JWKS:

```
gcloud iam workload-identity-pools providers update-oidc my-provider \
	--location=global \
	--workload-identity-pool=my-pool \
	--jwk-json-path=jwks.json
```

## AWS

AWS fetches the discovery document and the keys from the issuer, so `https://<issuer>/.well-known/openid-configuration` and the JWKS must be publicly reachable over HTTPS.

1. Create an IAM OIDC identity provider for the issuer, with the audience `sts.amazonaws.com`:

```
aws iam create-open-id-connect-provider \
	--url https://cronicle.example.com \
	--client-id-list sts.amazonaws.com
```

2. Create a role whose trust policy only accepts the event's subject:

```js
{
	"Version": "2012-10-17",
	"Statement": [{
		"Effect": "Allow",
		"Principal": { "Federated": "arn:aws:iam::123456789012:oidc-provider/cronicle.example.com" },
		"Action": "sts:AssumeRoleWithWebIdentity",
		"Condition": {
			"StringEquals": {
				"cronicle.example.com:aud": "sts.amazonaws.com",
				"cronicle.example.com:sub": "event:my_event_id"
			}
		}
	}]
}
```

3. In the event, choose the AWS provider and enter the role ARN.  The AWS SDKs and CLI pick up the role from the environment variables.

## Azure

Microsoft Entra ID fetches the discovery document and the keys from the issuer, so they must be publicly reachable over HTTPS.

1. Add a federated identity credential to an app registration, or to a user-assigned managed identity, with the Cronicle issuer, the event's subject and the audience `api://AzureADTokenExchange`:

```
az ad app federated-credential create --id 00000000-0000-0000-0000-000000000000 --parameters '{
	"name": "cronicle-my-event",
	"issuer": "https://cronicle.example.com",
	"subject": "event:my_event_id",
	"audiences": ["api://AzureADTokenExchange"]
}'
```

2. Grant the app or managed identity access to the resources the job needs.
3. In the event, choose the Azure provider, and enter the client ID and the tenant ID.  `WorkloadIdentityCredential` and `DefaultAzureCredential` in the Azure Identity libraries pick them up from the environment variables.

## Security Notes and Limitations

- The private signing keys live in storage, next to user records and API keys.  Protect storage and its backups accordingly.  Anyone with the keys can sign tokens for any event.  With the Filesystem engine (also as the `docEngine` of the Hybrid engine), Cronicle sets the key file to mode `0600` whenever it writes it, and whenever the primary loads it, for example at startup after a restore from a backup.  The engine writes every record to a temporary file in `<base_dir>/_temp` first, with the default mode, and then renames it into the directory of the record.  So Cronicle also sets `_temp` and the directory of the key file to mode `0700`.  The directory of the key file holds no other records (unless the engine uses `raw_file_paths`), and the rest of storage keeps its modes.  Tools that write storage, such as [storage-cli](CommandLine.md#data-import-and-export), must therefore run as the daemon's user or as root, which is the default.  The SQLite engine keeps all records, keys included, in a single database file with the default mode, and other engines keep them outside the server.  Restrict access to those by their own means, for example `chmod 600` on the SQLite file.
- Jobs that run as the daemon's user, which is the default for Plugins, can read the key file and every token file whatever their modes.  Jobs with an identity cannot run as that user (see [Job User](#job-user)), but other jobs can, and as the daemon runs as root, they can read everything.  Give every Plugin whose events you do not trust with every identity a user of its own.
- Every server in the cluster can read the private signing keys, because every server has full access to the shared storage.  Taking over **any** server, including a worker that never runs a job with an identity, therefore gives access to **all** identities, not only to the tokens of that server's jobs.  Cronicle cannot limit this in code: a server that reads storage can read every record in it, and any primary-eligible server must be able to sign tokens after a failover.  Treat the whole cluster as one trust boundary, and keep servers that must not reach your cloud resources in a separate Cronicle cluster with its own storage.
- Remote servers receive the tokens of their own jobs from the primary over the server-to-server connection, which is plain HTTP unless both `https` and `https_force` are enabled (see [Web Server Configuration](Configuration.md#web-server-configuration)).  Anyone who can watch the traffic between the servers can capture tokens, each valid for up to an hour.  Enable `https` and `https_force` when jobs with an identity run on remote servers, or keep the cluster traffic on a trusted network.
- A job with an identity that is waiting to start on a remote server (a multiplex stagger or a retry delay, see [Cleanup](#cleanup)) is dropped when that server restarts, and the primary only finds out after [dead_job_timeout](Configuration.md#dead_job_timeout), when it aborts the job.
- Jobs that run as the same user can read each other's token files, so events with an identity that share a user share their identities.  Run events with different identities as different users (the Plugin's user setting) when they must be isolated from each other.  A user that runs jobs with an identity runs no other jobs (see [Job User](#job-user)).
- The users of jobs are compared on the primary server.  If a user name means different accounts on different servers, or a number names different users, Cronicle cannot tell.  Keep the accounts the same on all servers.
- The data export of [storage-cli](CommandLine.md#data-import-and-export) does not include the signing keys.  A server set up from an export creates new keys, so register its JWKS again.
- Token validation requires reasonably synchronized clocks.  Keep the servers on NTP.
- After a restart, a server reads back its running jobs from the [job state files](Configuration.md#job-state-files) in `<log_dir>/jobs`.  Cronicle makes that directory writable by the daemon account only, and ignores a state file that another account may have written, so no account can make the primary sign tokens for an event of its choice or rerun an event with its own script.  A job with an identity read back from a state file gets its identity, Plugin, Plugin parameters, target and release source from the saved event, never from the file.  At startup, Cronicle also takes write access to `log_dir` away from other accounts, and does not start if the `jobs` or `identity` directory, or any other entry in `log_dir`, is a symlink or belongs to another account (see [log_dir](Configuration.md#log_dir)).  The parent directories of `log_dir` must be writable by trusted administrators only, like those of the [queue directory](Configuration.md#queue_dir).
