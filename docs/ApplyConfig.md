&larr; *[Return to the main document](../README.md)*

<hr/>

<!-- toc -->
- [Configuration as Code](#configuration-as-code)
	* [How It Works](#how-it-works)
	* [API Key](#api-key)
	* [Request](#request)
		+ [Event and Category Properties](#event-and-category-properties)
		+ [Validation](#validation)
	* [Plan](#plan)
	* [Managed Events and Categories](#managed-events-and-categories)
		+ [Moving Existing Events](#moving-existing-events)
	* [Repository Layout](#repository-layout)
	* [GitHub Actions Workflow](#github-actions-workflow)
		+ [Threat Model](#threat-model)
	* [Limitations](#limitations)

# Configuration as Code

The events of a schedule (and optionally its categories) can live in a repository instead of being edited in the web UI.  A CI job sends the complete list to the [apply_config](APIReference.md#apply_config) API after each merge, and Cronice creates, changes and deletes events until the schedule matches the list.  A dry run returns the plan without changing anything, for a comment on the pull request, like `terraform plan`.

## How It Works

- Each request names a **source**, such as the repository (`my-org/ops-config`).  Cronice writes it into every event and category it saves for that source, as `managed_by`.
- The request holds **every** event of the source.  An event of the source that is no longer listed is deleted.  Events and categories of other sources, and those created in the web UI or with the other API calls, are never changed or deleted.
- IDs come from the configuration and never change, so chain reactions, the [event history](WebUI.md#event-history-tab) and the subject of [workload identity](WorkloadIdentity.md) tokens (`event:<id>`) stay the same from one apply to the next.
- Applying the same configuration twice changes nothing: Cronice compares each object with the one it would save, and saves only those that differ.  Their `modified` time changes only then.
- A source never takes over an event or category that it did not create.  If the configuration lists the ID of one that exists without a source, or belongs to another source, it is refused (see [Moving Existing Events](#moving-existing-events)).
- With `dry_run`, nothing changes, and the response is the same plan that an apply would carry out.  A dry run takes any valid API Key or session, so a pull request check can plan with a key that cannot change anything.
- The whole configuration is checked first, and every error is reported at once.  If there is any, nothing changes.

## API Key

Applying needs the `apply_config` privilege.  A dry run needs only a valid key, as the plan shows no more than any user can read with [get_schedule](APIReference.md#get_schedule).  Create two API Keys in the [API Keys Tab](WebUI.md#api-keys-tab):

- an **apply key** with the `apply_config` privilege only (it needs no other), for the job that applies the configuration after a merge;
- a **plan key** with no privileges at all, for the job that comments the plan on pull requests.

A key with `apply_config` decides what the events of its source run, and with which [workload identity](WorkloadIdentity.md): it can set identities, chain reactions into events with an identity, and release sources, which otherwise only administrators can do.  Treat it like an administrator's password: no job that runs for a pull request may ever get it.  The [workflow below](#github-actions-workflow) and its [threat model](#threat-model) show how.  A key with category or server group limits cannot use the API, not even for a dry run.

## Request

```
/api/app/apply_config/v1
```

Only HTTP POST (JSON data) is acceptable.  The request is described by the JSON schema [apply-config.schema.json](apply-config.schema.json), which editors and CI jobs can check files against.  The parameters are:

| Parameter Name | Description |
|----------------|-------------|
| `source` | **(Required)** Name of the configuration source: 1 to 100 letters, digits and `_ - . /`, starting with a letter or digit, such as the repository. |
| `events` | **(Required)** Array of every event of the source.  An empty array deletes them all. |
| `categories` | (Optional) Array of every category of the source.  Without it, categories are left as they are. |
| `dry_run` | (Optional) Set to `true` to get the plan without changing anything. |

Example request:

```js
{
	"source": "my-org/ops-config",
	"dry_run": true,
	"categories": [
		{ "id": "reports", "title": "Reports", "enabled": true, "max_children": 2 }
	],
	"events": [
		{
			"id": "nightly_report",
			"title": "Nightly report",
			"enabled": true,
			"category": "reports",
			"target": "allgrp",
			"plugin": "shellplug",
			"params": { "script": "#!/bin/sh\n./bin/report --nightly\n" },
			"timing": { "hours": [2], "minutes": [30] },
			"timezone": "Europe/Berlin",
			"timeout": 3600,
			"notify_fail": "ops@example.com",
			"identity": {
				"provider": "gcp",
				"audience": "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider"
			},
			"release": { "provider": "github", "repo": "my-org/reports", "asset": "reports-{version}.tar.gz", "slug": "reports" }
		}
	]
}
```

### Event and Category Properties

An event takes the properties of the [Event Data Format](APIReference.md#event-data-format) that describe it, and nothing else:

- Required: `id`, `title`, `enabled`, `category`, `target` and `plugin`.
- Optional: `params`, `timing`, `timezone`, `algo`, `multiplex`, `stagger`, `max_children`, `timeout`, `catch_up`, `detached`, `queue`, `queue_max`, `chain`, `chain_error`, `chain_params`, `notify_success`, `notify_fail`, `web_hook`, `cpu_limit`, `cpu_sustain`, `memory_limit`, `memory_sustain`, `log_max_size`, `retries`, `retry_delay`, `notes`, `identity` (see [Workload Identity](WorkloadIdentity.md)), `release` (see [Release Sources](Releases.md)), `isolated` (see [Job Isolation](Isolation.md)) and `keep_state` (see [Persistent Directory](Isolation.md#persistent-directory)).

A category takes `id`, `title` and `enabled` (required), and `description`, `max_children`, `notify_success`, `notify_fail`, `web_hook`, `cpu_limit`, `cpu_sustain`, `memory_limit`, `memory_sustain`, `log_max_size` and `color`.

IDs are lowercase letters, digits and underscores, as the other API calls save them.  Switches (`enabled`, `multiplex`, `catch_up`, `detached`, `queue`, `isolated`, `keep_state`) may be `true` or `false`, and are saved as `1` or `0`.  Properties that are left out get the defaults of [create_event](APIReference.md#create_event): `max_children` and `timeout` 0, no parameters, and the time zone of the server.  Cronice sets the rest itself: `created`, `modified`, who created the object, `managed_by`, and `chain_admin`.

### Validation

Before anything changes, the configuration is checked with the rules of the other API calls, and against the state of the server after the changes:

- unknown properties (so that a typo fails instead of being ignored), missing ones, malformed IDs, and IDs listed twice;
- the values of each property, as [create_event](APIReference.md#create_event) checks them, including the timing, the time zone, the workload identity and the release source;
- the Plugin exists, and the parameters are those it defines;
- the category exists, or is in `categories`;
- the `chain` and `chain_error` events exist, or are in `events`;
- jobs with and without a [workload identity](WorkloadIdentity.md#job-user) do not run as the same user, and a job with one does not run as the user of Cronice;
- release sources are enabled on the server, and no other event uses the same release directory with another repository or asset pattern;
- an event of the source that would be deleted has no running jobs, and a category that would be deleted is not used by an event (of any source);
- no object exists that the source did not create: one without a source, or of another source.

An invalid configuration gets a response with a non-zero `code`, the errors in `description`, and each error on its own in `errors`:

```js
{
	"code": "apply",
	"description": "The configuration is invalid (2 errors): event nightly_report: unknown properties: timeot; event cleanup: category not found: maintenance",
	"errors": [
		"event nightly_report: unknown properties: timeot",
		"event cleanup: category not found: maintenance"
	]
}
```

## Plan

A successful request returns the plan, also as text, whether it was a dry run or not:

```js
{
	"code": 0,
	"dry_run": true,
	"plan": {
		"source": "my-org/ops-config",
		"events": {
			"create": [ { "id": "nightly_report", "title": "Nightly report" } ],
			"update": [ { "id": "cleanup", "title": "Clean up", "changes": [ "enabled", "timing" ] } ],
			"delete": [ { "id": "old_export", "title": "Old export" } ],
			"unchanged": 12
		},
		"categories": {
			"create": [], "update": [], "delete": [], "unchanged": 1
		}
	},
	"text": "Source my-org/ops-config: 1 to create, 1 to change, 1 to delete, 13 unchanged.\n+ event nightly_report (Nightly report)\n~ event cleanup (Clean up): enabled, timing\n- event old_export (Old export)\n"
}
```

`changes` lists the names of the properties that change, without their values.  `categories` is only there when the request has `categories`.

Changes are saved in this order: new and changed categories, new and changed events, deleted events, deleted categories.  If saving one of them fails (for example because a job of an event to delete started in the meantime), the request stops there with an error that says how many changes were saved.  Sending the configuration again finishes the rest.  Only one apply runs at a time.

## Managed Events and Categories

Events and categories that belong to a source show its name next to their title in the web UI, and open read-only, with a **View** link instead of **Edit**.  They can only be changed by changing the source.  This is the same mechanism as for objects that an API Key manages (see [Managed Events and Categories](APIReference.md#managed-events-and-categories)): the source is the manager of the objects with its name in `managed_by`, as long as no API Key manages that name.

- The other API calls refuse to change them ([update_event](APIReference.md#update_event), `update_category`) or delete them ([delete_event](APIReference.md#delete_event), `delete_category`), and the message names the source.  Updates that send the current values pass, as the web UI sends some of them with every change.
- What stays available: running an event, aborting its jobs, flushing its queue, and switching an event or category on and off (`enabled`).  The switch is meant for emergencies, such as stopping a job that misbehaves until a fix is merged: the next apply restores the value of the configuration, and its plan shows the difference (`enabled`) beforehand.
- Jobs cannot change a managed event through `update_event` in their [JSON output](Plugins.md#updating-the-event): such updates are ignored and logged.
- Nobody but `apply_config` can set or remove the name of a source in `managed_by`: [create_event](APIReference.md#create_event), [update_event](APIReference.md#update_event), `create_category` and `update_category` refuse it, unless they come from an API Key that manages that name.  An object that leaves its source is deleted, so this keeps an account that may only edit events from getting one deleted.
- An administrator who gives the name of a source to an API Key (its **Manages** field) hands the objects of the source to that key: from then on only that key applies the source or changes its objects, and other callers of `apply_config` get `managed by an API Key`.  The name then stays with API Keys while objects carry it: it moves only to another key, and a key gives it up only once no object has it (see [Managed Events and Categories](APIReference.md#managed-events-and-categories)).
- **Copy Event** in the web UI makes a copy without a source, which can be edited as usual.

To hand an event back to the web UI, there is no way to release it from its source: create it again with another ID, then remove it from the configuration.  (An API Key that manages the name of the source can remove `managed_by` from it, see above.)

### Moving Existing Events

An apply never takes over an event that was created in the web UI or with [create_event](APIReference.md#create_event): a configuration that lists its ID is refused with `already exists without a configuration source`, and nothing changes.  This keeps a pull request from quietly taking an event that someone else maintains.  To move an existing event into a source:

1. Add it to the configuration, with its settings from [get_event](APIReference.md#get_event) (only the [properties](#event-and-category-properties) that a configuration takes).  Keep its ID if chain reactions point to it, or if the subject of its [workload identity](WorkloadIdentity.md) tokens (`event:<id>`) must stay the same.  The plan of the pull request shows the error until the next step.
2. Delete the event in the web UI or with [delete_event](APIReference.md#delete_event), once none of its jobs runs.
3. Apply the configuration (merge the pull request, or run the apply job again).

The event does not exist between steps 2 and 3, so keep that short, and do it between two runs.  A category moves the same way, but it can only be deleted while no event uses it.

## Repository Layout

Any layout works, as long as the CI job sends one JSON request.  For example, one file per event, and the categories in one file:

```
cronice/
	categories.json        [ { "id": "reports", ... } ]
	events/
		nightly_report.json  { "id": "nightly_report", ... }
		cleanup.json         { "id": "cleanup", ... }
```

`jq` makes the request out of it:

```sh
jq -n --arg source "my-org/ops-config" --slurpfile categories cronice/categories.json \
	'{ source: $source, categories: $categories[0], events: [inputs] }' cronice/events/*.json > request.json
```

YAML is not accepted.  To keep the files in YAML, convert them in the CI job (for example with `yq -o=json`).

## GitHub Actions Workflow

This workflow comments the plan on each pull request that changes the configuration, and applies the configuration after a merge to the default branch.  The runner must reach Cronice over the network (for example a self-hosted runner in the same network: Cronice does not need to be reachable from the internet).  Before you use it, read the [threat model](#threat-model) below.  It needs:

- a repository variable `CRONICE_URL`, such as `https://cronice.example.com`;
- a repository secret `CRONICE_PLAN_KEY`: the plan key, with no privileges;
- a [GitHub environment](https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment) named `cronice`, with **deployment branches** limited to the default branch (optionally with required reviewers), and in it the environment secret `CRONICE_APPLY_KEY`: the apply key.  Do not store the apply key as a repository or organization secret.

```yaml
name: Cronice configuration

on:
  pull_request:
    paths: [ 'cronice/**' ]
  push:
    branches: [ main ]
    paths: [ 'cronice/**' ]

permissions:
  contents: read

jobs:
  plan:
    # Pull requests from forks get no secrets, so they are skipped.
    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: self-hosted
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4

      - name: Plan
        env:
          CRONICE_URL: ${{ vars.CRONICE_URL }}
          CRONICE_API_KEY: ${{ secrets.CRONICE_PLAN_KEY }}
        run: |
          jq -n --arg source "$GITHUB_REPOSITORY" --slurpfile categories cronice/categories.json \
            '{ source: $source, dry_run: true, categories: $categories[0], events: [inputs] }' \
            cronice/events/*.json > request.json
          curl -sS --fail-with-body -X POST "$CRONICE_URL/api/app/apply_config/v1" \
            -H "X-API-Key: $CRONICE_API_KEY" -H 'Content-Type: application/json' \
            --data-binary @request.json > response.json
          if jq -e '.code == 0' response.json > /dev/null; then
            jq -r '.text' response.json > plan.txt
          else
            jq -r '"Error: " + (.errors // [.description] | join("\n"))' response.json > plan.txt
          fi
          cat plan.txt
          jq -e '.code == 0' response.json > /dev/null

      - name: Comment the plan
        if: always() && hashFiles('plan.txt') != ''
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          { echo '### Cronice plan'; echo; echo '```'; cat plan.txt; echo '```'; } > comment.md
          gh pr comment "${{ github.event.pull_request.number }}" --body-file comment.md

  apply:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: self-hosted
    # The apply key is a secret of this environment, which only the default branch may use.
    environment: cronice
    # one apply at a time, and never cancel one that runs
    concurrency:
      group: cronice-apply
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@v4

      - name: Apply
        env:
          CRONICE_URL: ${{ vars.CRONICE_URL }}
          CRONICE_API_KEY: ${{ secrets.CRONICE_APPLY_KEY }}
        run: |
          jq -n --arg source "$GITHUB_REPOSITORY" --slurpfile categories cronice/categories.json \
            '{ source: $source, categories: $categories[0], events: [inputs] }' \
            cronice/events/*.json > request.json
          curl -sS --fail-with-body -X POST "$CRONICE_URL/api/app/apply_config/v1" \
            -H "X-API-Key: $CRONICE_API_KEY" -H 'Content-Type: application/json' \
            --data-binary @request.json > response.json
          jq -r 'if .code == 0 then .text else "Error: " + (.errors // [.description] | join("\n")) end' response.json
          jq -e '.code == 0' response.json > /dev/null
```

The plan of a pull request is computed against the current state of Cronice, so another merge, an emergency switch or a manual change of an event without a source can make the apply differ from it.  For a review step before each apply, add required reviewers to the `cronice` environment.

### Threat Model

The apply key can do for the events of its source what an administrator can, so the workflow keeps it away from everything that a pull request controls.  A pull request runs its own version of the workflow, not the one on the default branch: whoever opens it can change any step, the `if` conditions and the secrets that the jobs ask for.

- **Pull requests from the repository.**  Anyone who can push a branch can read every secret that a pull request job may get.  That is why the plan job gets only the plan key, which has no privileges: with it they can read what any user of Cronice can (the schedule, the job history and the job logs) and ask for plans, but change nothing.  If the job logs hold something that they must not read, leave the plan job out.
- **The apply key.**  It is a secret of the `cronice` environment only, and GitHub hands environment secrets only to jobs that run on a branch the environment allows.  With deployment branches limited to the default branch, a job of any other branch or pull request that names the environment fails before it gets the secret.  Without that limit, any pushed branch could apply anything.
- **The default branch.**  What is applied is what is merged, so protect the default branch: require pull request reviews, do not allow bypassing them, and make the review cover `.github/workflows` too (for example with a CODEOWNERS entry).  Required reviewers on the environment add a second approval before each apply.
- **Pull requests from forks.**  GitHub gives `pull_request` workflows from forks no secrets, and the plan job skips them.  The plan of such a pull request comes after a maintainer pushes it to a branch of the repository.
- **Self-hosted runners.**  A job runs whatever its workflow says, and in a pull request that is the pull request's version.  A self-hosted runner then runs that code inside your network, and on a runner that keeps its state between jobs, the code can stay behind and read the apply key when the apply job runs there later.  So:
  - Keep the configuration repository private.  GitHub advises against self-hosted runners for public repositories, where any fork pull request can start a job on them; the `if` of the plan job does not stop it, as the fork can remove it.  If the repository must be public, require approval for workflow runs from all outside collaborators (Settings, Actions, General), and do not approve a run before you have read its changes.
  - Do not run the apply job on a runner that pull request jobs use, unless each job gets a new runner (ephemeral runners).  A runner label does not separate them, as a pull request can ask for any label.  An organization's runner group limited to selected workflows (the workflow file at `refs/heads/main`) does.

## Limitations

- An apply is not a transaction: if a change fails while saving, the ones before it stay saved (see [Plan](#plan)).
- A request carries the whole configuration of a source, so very large schedules make large requests (the web server's `http_max_upload_size` limits them).
- Server groups, Plugins, users and API Keys are not part of the configuration.
- The emergency switch (`enabled`) is undone by the next apply.  To keep an event off, change the configuration.
- Workload identity user conflicts with jobs that are already running are checked when the configuration is applied, and again when each job starts.
