&larr; *[Return to the main document](https://github.com/jhuckaby/Cronicle/blob/master/README.md)*

<hr/>

<!-- toc -->
- [Plugins](#plugins)
	* [Writing Plugins](#writing-plugins)
		+ [JSON Input](#json-input)
		+ [JSON Output](#json-output)
			- [Reporting Progress](#reporting-progress)
			- [Performance Metrics](#performance-metrics)
				* [Nested Metrics](#nested-metrics)
			- [Changing Notification Settings](#changing-notification-settings)
			- [Chain Reaction Control](#chain-reaction-control)
				* [Chain Data](#chain-data)
				* [Chain Params](#chain-params)
			- [Custom Data Tables](#custom-data-tables)
			- [Custom HTML Content](#custom-html-content)
			- [Updating The Event](#updating-the-event)
			- [Custom Job Labels](#custom-job-labels)
		+ [Job Environment Variables](#job-environment-variables)
			- [Reserved Parameter IDs](#reserved-parameter-ids)
	* [Sample Node Plugin](#sample-node-plugin)
	* [Sample Perl Plugin](#sample-perl-plugin)
	* [Sample PHP Plugin](#sample-php-plugin)
	* [Built-in Shell Plugin](#built-in-shell-plugin)
	* [Built-in HTTP Request Plugin](#built-in-http-request-plugin)
		+ [HTTP Request Chaining](#http-request-chaining)

# Plugins

Plugins handle running your events, and reporting status back to the Cronicle daemon.  They can be written in virtually any language, as they are really just command-line executables.  Cronicle spawns a sub-process for each job, executes a command-line you specify, and then uses [pipes](https://en.wikipedia.org/wiki/Pipeline_%28Unix%29) to pass in job information and retrieve status, all in JSON format.

So you can write a Plugin in your language of choice, as long as it can read and write JSON.  Also, Cronicle ships with a built-in Plugin for handling shell scripts, which makes things even easier if you just have some simple shell commands to run, and don't want to have to deal with JSON at all.  See [Shell Plugin](Plugins.md#built-in-shell-plugin) below for more on this.

## Writing Plugins

To write your own Plugin, all you need is to provide a command-line executable, and have it read and write JSON over [STDIN and STDOUT](https://en.wikipedia.org/wiki/Standard_streams).  Information about the current job is passed as a JSON document to your STDIN, and you can send back status updates and completion events simply by writing JSON to your STDOUT.

Please note that regardless of your choice of programming language, your Plugin needs to be a real command-line executable.  So it needs to have execute file permissions (usually `0755`), and a [shebang](https://en.wikipedia.org/wiki/Shebang_%28Unix%29) line at the top of the file, indicating which interpreter to use.  For example, if you write a Node.js Plugin, you need something like this at the very top of your `.js` file:

```
	#!/usr/bin/node
```

The location of the `node` binary may vary on your servers.

### JSON Input

As soon as your Plugin is launched as a sub-process, a JSON document is piped to its STDIN stream, describing the job.  This will be compacted onto a single line followed by an EOL, so you can simply read a line, and not have to worry about locating the start and end of the JSON.  Here is an example JSON document (pretty-printed here for display purposes):

```json
{
	"id": "jihuxvagi01",
	"hostname": "joeretina.local",
	"command": "/usr/local/bin/my-plugin.js",
	"event": "3c182051",
	"now": 1449431125,
	"log_file": "/opt/cronicle/logs/jobs/jihuxvagi01.log",
	"params": {
		"myparam1": "90",
		"myparam2": "Value"
	}
}
```

There may be other properties in the JSON (the settings of the event are copied over, see [Event Data Format](APIReference.md#event-data-format), but other keys saved with the event are not), but these are the relevant ones:

| Property Name | Description |
|---------------|-------------|
| `id` | A unique alphanumeric ID assigned to the job. |
| `hostname` | The hostname of the server currently processing the job. |
| `command` | The exact command that was executed to start your Plugin. |
| `event` | The Event ID of the event that fired off the job. |
| `now` | A Unix timestamp representing the "current" time for the job (very important -- see below). |
| `log_file` | A fully-qualified filesystem path to a unique log file specifically for the job, which you can use. |
| `params` | An object containing your Plugin's custom parameters, filled out with values from the Event Editor. |

The `now` property is special.  It may or may not be the "current" time, depending on how and why the job started.  Meaning, if the associated event is set to [Run All Mode](WebUI.md#run-all-mode) it is possible that a previous job couldn't run for some reason, and Cronicle is now "catching up" by running missed jobs.  In this situation, the `now` property will be set to the time when the event *should have* run.  For example, if you have a Plugin that generates daily reports, you'll need to know *which day* to run the report for.  Normally this will be the current date, but if a day was missed for some reason, and Cronicle is catching up by running yesterday's job, you should use the `now` time to determine which day's data to pull for your report.

The `log_file` is designed for your Plugin's own use.  It is a unique file created just for the job, and its contents are displayed in real-time via the Cronicle UI on the [Job Details Tab](WebUI.md#job-details-tab).  You can use any log format you want, just make sure you open the file in "append" mode (it contains a small header written by the daemon).  Note that you can also just print to STDOUT or STDERR, and these are automatically appended to the log file for you.

The `params` object will contain all the custom parameter keys defined when you created the Plugin (see the [Plugins Tab](WebUI.md#plugins-tab) section), and values populated from the event editor, when the Plugin was selected for the event.  The keys should match the parameter IDs you defined.

### JSON Output

Your Plugin is expected to write JSON to STDOUT in order to report status back to the Cronicle daemon.  At the very least, you need to notify Cronicle that the job was completed, and the result of the job (i.e. success or fail).  This is done by printing a JSON object with a `complete` property set to `1`, and a `code` property set to `0` indicating success.  You need to make sure the JSON is compacted onto a single line, and ends with a single EOL character (`\n` on Unix).  Example:

```json
{ "complete": 1, "code": 0 }
```

This tells Cronicle that the job was completed successfully, and your process is about to exit.  However, if the job failed and you need to report an error, you need to set the `code` property set to any non-zero error code you want, and add a `description` property set to a custom error string.  Include these along with the `complete` property in the JSON.  Example:

```json
{ "complete": 1, "code": 999, "description": "Failed to connect to database." }
```

Your error code and description will be displayed on the [Job Details Tab](WebUI.md#job-details-tab), and in any e-mail notifications and/or web hooks sent out for the event completion.

If your Plugin writes anything other than JSON to STDOUT (or STDERR), it is automatically appended to your log file.  This is so you don't have to worry about using existing code or utilities that may emit some kind of output.  Cronicle is very forgiving in this regard.

Please note that the once you send a JSON line containing the `complete` flag, Cronicle will consider your job completed, and *not process any further JSON updates from your Plugin*.  So make sure it is the **last** JSON line you send for a job.

A JSON line nested more than 100 levels deep is ignored as a whole, and the error is logged.

#### Reporting Progress

In addition to reporting success or failure at the end of a job, you can also optionally report progress at custom intervals while your job is running.  This is how Cronicle can display its visual progress meter in the UI, as well as calculate the estimated time remaining.  To update the progress of a job, simply print a JSON document with a `progress` property, set to a number between `0.0` and `1.0`.  Example:

```json
{ "progress": 0.5 }
```

This would show progress at 50% completion, and automatically calculate the estimated time remaining based on the duration and progress so far.  You can repeat this as often as you like, with as granular progress as you can provide.

#### Performance Metrics

You can optionally include performance metrics at the end of a job, which are displayed as a pie chart on the [Job Details Tab](WebUI.md#job-details-tab).  These metrics can consist of any categories you like, and the JSON format is a simple `perf` object where the values represent the amount of time spent in seconds.  Example:

```json
{ "perf": { "db": 18.51, "http": 3.22, "gzip": 0.84 } }
```

The perf keys can be anything you want.  They are just arbitrary categories you can make up, which represent how your Plugin spent its time during the job.

Cronicle accepts a number of different formats for the perf metrics, to accommodate various performance tracking libraries.  For example, you can provide the metrics in query string format, like this:

```json
{ "perf": "db=18.51&http=3.22&gzip=0.84" }
```

If your metrics include a `total` (or `t`) in addition to other metrics, this is assumed to represent the total time, and will automatically be excluded from the pie chart (but included in the performance history graph).

If you track metrics in units other than seconds, you can provide the `scale`.  For example, if your metrics are all in milliseconds, just set the `scale` property to `1000`.  Example:

```json
{ "perf": { "scale": 1000, "db": 1851, "http": 3220, "gzip": 840 } }
```

The slightly more complex format produced by our own [pixl-perf](https://www.npmjs.com/package/pixl-perf) library is also supported.

##### Nested Metrics

In order for the pie chart to be accurate, your perf metrics must not overlap each other.  Each metric should represent a separate period of time.  Put another way, if all the metrics were added together, they should equal the total time.  To illustrate this point, consider the following "bad" example:

```json
{ "perf": { "database": 18.51, "run_sql_query": 3.22, "connect_to_db": 0.84 } }
```

In this case the Plugin is tracking three different metrics, but the `database` metric encompasses *all* database related activities, including the `run_sql_query` and `connect_to_db`.  So the `database` metric overlaps the others.  Cronicle has no way of knowing this, so the pie chart would be quite inaccurate, because the three metrics do not add up to the total time.

However, if you want to track nested metrics as well as a parent metric, just make sure you prefix your perf keys properly.  In the above example, all you would need to do is rename the keys like this:

```json
{ "perf": { "db": 18.51, "db_run_sql": 3.22, "db_connect": 0.84 } }
```

Cronicle will automatically detect that the `db` key is used as a prefix in the other two keys, and it will be omitted from the pie chart.  Only the nested `db_run_sql` and `db_connect` keys will become slices of the pie, as they should add up to the total in this case.

Note that *all* the metrics are included in the performance history graph, as that is a line graph, not a pie chart, so it doesn't matter that everything add up to the total time.

#### Changing Notification Settings

Notification settings for the job are configured in the UI at the event level, and handled automatically after your Plugin exits.  E-mail addresses may be entered for both successful and failure results.  However, your Plugin running the job can alter these settings on-the-fly.

For example, if you only want to send a successful e-mail in certain cases, and want to disable it based on some outcome from inside the Plugin, just print some JSON to STDOUT like this:

```json
{ "notify_success": "" }
```

This will disable the e-mail that is normally sent upon success.  Similarly, if you want to disable the failure e-mail, print this to STDOUT:

```json
{ "notify_fail": "" }
```

Another potential use of this feature is to change who gets e-mailed, based on a decision made inside your Plugin.  For example, you may have multiple error severity levels, and want to e-mail a different set of people for the really severe ones.  To do that, just specify a new set of e-mail addresses in the `notify_fail` property:

```json
{ "notify_fail": "emergency-ops-pager@mycompany.com" }
```

These JSON updates can be sent as standalone records as shown here, at any time during your job run, or you can batch everything together at the very end:

```json
{ "complete": 1, "code": 999, "description": "Failed to connect to database.", "perf": { "db": 18.51, "db_run_sql": 3.22, "db_connect": 0.84 }, "notify_fail": "emergency-ops-pager@mycompany.com" }
```

#### Chain Reaction Control

These controls are available only when chaining is permitted for the job and its source event. Jobs with `chain_disabled: true` cannot initiate success or failure chains or pass `chain_params` to another event. Attempts are ignored and logged, and plugin output cannot clear the flag. The same rule applies to detached jobs. Other plugin responses, such as progress and completion, continue to work.

If job-driven event updates are enabled, a flagged job's `update_event` changes also permanently flag its source event and clear outgoing chain settings, and cannot change the `category` and `target` of the event. No plugin-driven update can clear an existing event flag or change the event's ID. See [Chain reactions and restricted accounts](Security.md#chain-reactions-and-restricted-accounts), including the limitations for existing installations.

You can enable or disable [Chain Reaction](WebUI.md#chain-reaction) mode on the fly, by setting the `chain` property in your JSON output.  This allows you to designate another event to launch as soon as the current job completes, or to clear the property (set it to false or a blank string) to disable Chain Reaction mode if it was enabled in the UI.  An event with a [workload identity](WorkloadIdentity.md) does not start this way: it runs as a chain reaction only when an administrator set it as the chain or error chain of the source event (see [Chain reaction targets](Security.md#chain-reaction-targets)).

To enable a chain reaction, you need to know the Event ID of the event you want to trigger.  You can determine this by editing the event in the UI and copy the Event ID from the top of the form, just above the title.  Then you can specify the ID in your jobs by printing some JSON to STDOUT like this:

```json
{ "chain": "e29bf12db" }
```

Remember that your job must complete successfully in order to trigger the chain reaction, and fire off the next event.  However, if you want to run a event only on job failure, set the `chain_error` property instead:

```json
{ "chain_error": "e29bf12db" }
```

Both properties take an Event ID as a string.  Any other value (such as an object) is ignored when the job completes, and the error is logged.

You set both the `chain` and `chain_error` properties, to run different events on success / failure.

To disable chain reaction mode, set the `chain` and `chain_error` properties to false or empty strings:

```json
{ "chain": "", "chain_error": "" }
```

##### Chain Data

When a chained event runs, some additional information is included in the initial JSON job object sent to STDIN:

| Property Name | Description |
|---------------|-------------|
| `source_event` | The ID of the original event that started the chain reaction. |
| `chain_code` | The error code from the original job, or `0` for success. |
| `chain_description` | The error description from the original job, if applicable. |
| `chain_data` | Custom user data, if applicable (see below). |

You can pass custom JSON data to the next event in the chain, when using a [Chain Reaction](WebUI.md#chain-reaction) event.  Simply specify a JSON property called `chain_data` in your JSON output, and pass in anything you want (can be a complex object / array tree), and the next event will receive it.  Example:

```json
{ "chain": "e29bf12db", "chain_data": { "custom_key": "foobar", "value": 42 } }
```

So in this case when the event `e29bf12db` runs, it will be passed your `chain_data` object as part of the JSON sent to it when the job starts.  The Plugin code running the chained event can access the data by parsing the JSON and grabbing the `chain_data` property.

##### Chain Params

In addition to passing `chain_data` to chained events (see above), you can also override some or all the *parameters* of the chained event (the key/value pairs normally populated by the Plugin).  To do this, specify a JSON property called `chain_params` in your JSON output, and pass in an object containing param keys.  This will be merged with the default event Plugin parameters when the chained job is executed.  Example:

```json
{ "chain": "e29bf12db", "chain_params": { "custom_key": "foobar", "value": 42 } }
```

Note that the contents of the `chain_params` object will be *shallow-merged* into the event's default Plugin params, so your object can be sparsely populated.  This is done so that you can replace any keys that you want, and you do not need to specify all the params the event is expecting.  Only the parameters that the Plugin of the chained event defines reach its job, and hidden parameters always keep the value of the Plugin.

If the chained event has a [workload identity](WorkloadIdentity.md), `chain_params` are ignored, because only administrators may change what runs with its cloud access.  `chain_data` is still passed.

The output of an [isolated](Isolation.md#job-output) job cannot set `chain`, `chain_error` or `chain_params`: its event chains to the targets saved with the event, with their saved parameters.  `chain_data` is still passed.

#### Custom Data Tables

If your Plugin produces statistics or other tabular data at the end of a run, you can have Cronicle render this into a table on the Job Details page.  Simply print a JSON object with a property named `table`, containing the following keys:

| Property Name | Description |
|---------------|-------------|
| `title` | Optional title displayed above the table, defaults to "Job Stats". |
| `header` | Optional array of header columns, displayed in shaded bold above the main data rows. |
| `rows` | **Required** array of rows, with each one being its own inner array of column values. |
| `caption` | Optional caption to show under the table (centered, small gray text). |

Here is an example data table.  Note that this has been expanded for documentation purposes, but in practice your JSON needs to be compacted onto a single line when printed to STDOUT.

```json
{
	"table": {
		"title": "Sample Job Stats",
		"header": [
			"IP Address", "DNS Lookup", "Flag", "Count", "Percentage"
		],
		"rows": [
			["62.121.210.2", "directing.com", "MaxEvents-ImpsUserHour-DMZ", 138, "0.0032%" ],
			["97.247.105.50", "hsd2.nm.comcast.net", "MaxEvents-ImpsUserHour-ILUA", 84, "0.0019%" ],
			["21.153.110.51", "grandnetworks.net", "InvalidIP-Basic", 20, "0.00046%" ],
			["95.224.240.69", "hsd6.mi.comcast.net", "MaxEvents-ImpsUserHour-NM", 19, "0.00044%" ],
			["72.129.60.245", "hsd6.nm.comcast.net", "InvalidCat-Domestic", 17, "0.00039%" ],
			["21.239.78.116", "cable.mindsprung.com", "InvalidDog-Exotic", 15, "0.00037%" ],
			["172.24.147.27", "cliento.mchsi.com", "MaxEvents-ClicksPer", 14, "0.00035%" ],
			["60.203.211.33", "rgv.res.com", "InvalidFrog-Croak", 14, "0.00030%" ],
			["24.8.8.129", "dsl.att.com", "Pizza-Hawaiian", 12, "0.00025%" ],
			["255.255.1.1", "favoriteisp.com", "Random-Data", 10, "0%" ]
		],
		"caption": "This is an example stats table you can generate from within your Plugin code."
	}
}
```

This would produce a table like the following:

![Custom Stats Table Example](https://pixlcore.com/software/cronicle/screenshots-new/job-details-custom-stats.png)

#### Custom HTML Content

If you would prefer to generate your own HTML content from your Plugin code, and just have it rendered into the Job Details page, you can do that as well.  Simply print a JSON object with a property named `html`, containing the following keys:

| Property Name | Description |
|---------------|-------------|
| `title` | Optional title displayed above the section, defaults to "Job Report". |
| `content` | **Required** Raw HTML content to render into the page. |
| `caption` | Optional caption to show under your HTML (centered, small gray text). |

Here is an example HTML report.  Note that this has been expanded for documentation purposes, but in practice your JSON needs to be compacted onto a single line when printed to STDOUT.

```json
{
	"html": {
		"title": "Sample Job Report",
		"content": "This is <b>HTML</b> so you can use <i>styling</i> and such.",
		"caption": "This is a caption displayed under your HTML content."
	}
}
```

If your Plugin generates plain text instead of HTML, you can just wrap it in a `<pre>` block, which will preserve formatting such as whitespace.

The server removes scripts, event handlers, and the tags and attributes that are not on its list of allowed ones (text, lists, tables, links and their `href` and `target`, and `class` on `div`, `pre` and `code`).  Inline `style` attributes are allowed on every tag, but keep only formatting: colors, fonts, text alignment and decoration, margins, padding, borders, `display`, and widths and heights.  Negative values, `url()` and expressions are removed, as are properties such as `position`, `z-index`, `transform` and `float`.  The report is drawn in a box of its own, so nothing in it can cover the rest of the Job Details page.

#### Updating The Event

**Note:** As of Cronicle v0.9.111, this feature requires a `allow_event_updates_from_jobs` configuration property be added to the `config.json` file, and set to `true`.

Your job can optionally trigger an event update when it completes.  This can be used to do things such as disable the event (remove it from the schedule) in response to a catastrophic error, or change the event's timing, change the server or group target, and more.

To update the event for a job, simply include an `update_event` object in your Plugin's JSON output, containing any properties from the [Event Data Format](APIReference.md#event-data-format).  Other properties are dropped.  Example:

```json
{
	"update_event": {
		"enabled": 0
	}
}
```

This would cause the event to be disabled, so the schedule would no longer launch it.  Note that you can only update the event once, and it happens at the completion of your job.  Remember, the JSON must be compacted on one line like this:

```json
{ "update_event": { "enabled": 0 } }
```

The update must pass the same checks as event data sent to the API, so for example `plugin`, `target` and `category` must be IDs, and it cannot contain another `update_event`.  An update with an invalid property is ignored as a whole, and the error is logged.  `params` whose value for a Plugin parameter (other than a hidden one) is an object or array are ignored, as the job would get them as text, and the error is logged; the other properties of the update are applied.

Jobs cannot change the `identity`, `release`, `isolated` or `keep_state` of any event.  On an event with a [workload identity](WorkloadIdentity.md#who-can-change-it), the `plugin`, `params`, `target`, `web_hook`, `notify_success`, `notify_fail`, `chain` and `chain_error` properties of the update are ignored as well, and the rest of the update is applied.  The same properties and `chain_params` are ignored in the update of an [isolated](Isolation.md#job-output) job.

#### Custom Job Labels

Your can optionally add custom labels to your jobs, which will be displayed on the completed job history pages alongside the Job IDs.  This is useful if you launch jobs with custom parameters, and need to differentiate them in the completed list.

To set the label for a job, simply include a `label` property in your Plugin's JSON output, set to any string you want.  Example:

```json
{ "label": "Reindex Database" }
```

This would cause the "Reindex Database" label to be displayed alongside the Job ID.

### Job Environment Variables

When processes are spawned to run jobs, your Plugin executable is provided with a copy of the current environment (without the `CRONICLE_` [configuration overrides](CommandLine.md#environment-variables), which can carry secrets), along with the following custom environment variables:

| Variable | Description |
|----------|-------------|
| `$CRONICLE` | The current Cronicle version, e.g. `1.0.0`. |
| `$JOB_ALGO` | Specifies the algorithm that was used for picking the server from the target group. See [Algorithm](WebUI.md#algorithm). |
| `$JOB_CATCH_UP` | Will be set to `1` if the event has [Run All Mode](WebUI.md#run-all-mode) mode enabled, `0` otherwise. |
| `$JOB_CATEGORY_TITLE` | The Category Title to which the event is assigned.  See [Categories Tab](WebUI.md#categories-tab). |
| `$JOB_CATEGORY` | The Category ID to which the event is assigned.  See [Categories Tab](WebUI.md#categories-tab). |
| `$JOB_CHAIN` | The chain reaction event ID to launch if job completes successfully.  See [Chain Reaction](WebUI.md#chain-reaction). |
| `$JOB_CHAIN_ERROR` | The chain reaction event ID to launch if job fails.  See [Chain Reaction](WebUI.md#chain-reaction). |
| `$JOB_COMMAND` | The command-line executable that was launched for the current Plugin. |
| `$JOB_CPU_LIMIT` | Limits the CPU to the specified percentage (100 = 1 core), abort if exceeded. See [Event Resource Limits](WebUI.md#event-resource-limits). |
| `$JOB_CPU_SUSTAIN` | Only abort if the CPU limit is exceeded for this many seconds. See [Event Resource Limits](WebUI.md#event-resource-limits). |
| `$JOB_DETACHED` | Specifies whether [Detached Mode](WebUI.md#detached-mode) is enabled or not. |
| `$JOB_ISOLATED` | Specifies whether the job runs as a temporary user of its own (see [Job Isolation](Isolation.md)). |
| `$JOB_KEEP_STATE` | Set to `1` if the event has a [Persistent Directory](Isolation.md#persistent-directory), whose path is in `$CRONICLE_STATE_DIR`. |
| `$JOB_EVENT_TITLE` | A display name for the event, shown on the [Schedule Tab](WebUI.md#schedule-tab) as well as in reports and e-mails. |
| `$JOB_EVENT` | The ID of the event that launched the job. |
| `$JOB_HOSTNAME` | The hostname of the server chosen to run the current job. |
| `$JOB_ID` | The unique alphanumeric ID assigned to the job. |
| `$JOB_LOG` | The filesystem path to the job log file, which you can append to if you want.  However, STDOUT or STDERR are both piped to the log already. |
| `$JOB_MEMORY_LIMIT` | Limits the memory usage to the specified amount, in bytes. See [Event Resource Limits](WebUI.md#event-resource-limits). |
| `$JOB_MEMORY_SUSTAIN` | Only abort if the memory limit is exceeded for this many seconds. See [Event Resource Limits](WebUI.md#event-resource-limits). |
| `$JOB_MULTIPLEX` | Will be set to `1` if the event has [Multiplexing](WebUI.md#multiplexing) enabled, `0` otherwise. |
| `$JOB_NOTES` | Text notes saved with the event, included in e-mail notifications. See [Event Notes](WebUI.md#event-notes). |
| `$JOB_NOTIFY_FAIL` | List of e-mail recipients to notify upon job failure (CSV). See [Event Notification](WebUI.md#event-notification). |
| `$JOB_NOTIFY_SUCCESS` | List of e-mail recipients to notify upon job success (CSV). See [Event Notification](WebUI.md#event-notification). |
| `$JOB_NOW` | The Epoch timestamp of the job time (may be in the past if re-running a missed job). |
| `$JOB_PLUGIN_TITLE` | The Plugin Title for the associated event. |
| `$JOB_PLUGIN` | The Plugin ID for the associated event. |
| `$JOB_RETRIES` | The number of retries to allow before reporting an error. See [Event Retries](WebUI.md#event-retries). |
| `$JOB_RETRY_DELAY` | Optional delay between retries, in seconds. See [Event Retries](WebUI.md#event-retries). |
| `$JOB_SOURCE` | String representing who launched the job, will be `Scheduler` or `Manual (USERNAME)`. |
| `$JOB_STAGGER` | If [Multiplexing](WebUI.md#multiplexing) is enabled, this specifies the number of seconds to wait between job launches. |
| `$JOB_TIME_START` | The starting time of the job, in Epoch seconds. |
| `$JOB_TIMEOUT` | The event timeout (max run time) in seconds, or `0` if no timeout is set. |
| `$JOB_TIMEZONE` | The timezone for interpreting the event timing settings. Needs to be an [IANA timezone string](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones).  See [Event Timing](WebUI.md#event-timing). |
| `$JOB_WEB_HOOK` | An optional URL to hit for the start and end of each job. See [Event Web Hook](WebUI.md#event-web-hook). |

In addition, any [Plugin Parameters](WebUI.md#plugin-parameters) are also passed as environment variables.  The keys are converted to upper-case, as that seems to be the standard.  So for example, a Plugin Parameter with the ID `db_name` reaches the job as `$DB_NAME`.

You can also include inline variables in the parameter value itself, using the syntax `$VARNAME`.  So for example, a value of `$HOME/reports` becomes the `reports` directory in the home directory of the job's user.  Write `\$VARNAME` to keep the text `$VARNAME` as it is.

#### Reserved Parameter IDs

Whoever runs an event may set the values of the Parameters that its Plugin shows (see [run_event](APIReference.md#run_event) and [Chain Params](#chain-params)), so a Parameter cannot replace the `CRONICLE` and `JOB_` variables that Cronicle sets for the job, or a well-known variable that changes which code the job loads or how it runs.  Cronicle also sets `USER`, `USERNAME` and `PWD`, and a Parameter with one of those IDs replaces them, as tools such as `ssh` and `sudo` take the user from the system and shells check `PWD` against the working directory.  The upper case form of a Parameter ID must not be one of these names (`*` stands for any text):

| Names | Why |
|-------|-----|
| `CRONICLE`, `CRONICLE_*`, `JOB_ACTION`, `JOB_ALGO`, `JOB_API_KEY_ID`, `JOB_API_TITLE`, `JOB_CATCH_UP`, `JOB_CATEGORY`, `JOB_CATEGORY_TITLE`, `JOB_CHAIN`, `JOB_CHAIN_CODE`, `JOB_CHAIN_DATA`, `JOB_CHAIN_DESCRIPTION`, `JOB_CHAIN_DISABLED`, `JOB_CHAIN_ERROR`, `JOB_CHAIN_PARAMS`, `JOB_COMMAND`, `JOB_CPU_LIMIT`, `JOB_CPU_SUSTAIN`, `JOB_CWD`, `JOB_DETACHED`, `JOB_ENV`, `JOB_EVENT`, `JOB_EVENT_TITLE`, `JOB_GID`, `JOB_HOSTNAME`, `JOB_HTML`, `JOB_ID`, `JOB_IDENTITY`, `JOB_ISOLATED`, `JOB_KEEP_STATE`, `JOB_LABEL`, `JOB_LOG`, `JOB_LOG_FILE`, `JOB_LOG_FILE_SIZE`, `JOB_LOG_MAX_SIZE`, `JOB_MEMORY_LIMIT`, `JOB_MEMORY_SUSTAIN`, `JOB_MULTIPLEX`, `JOB_NICE_TARGET`, `JOB_NOTES`, `JOB_NOTIFY_FAIL`, `JOB_NOTIFY_SUCCESS`, `JOB_NOW`, `JOB_PARAMS`, `JOB_PID_START`, `JOB_PLUGIN`, `JOB_PLUGIN_TITLE`, `JOB_POST_DATA`, `JOB_QUEUE`, `JOB_QUEUE_DIR`, `JOB_QUEUE_MAX`, `JOB_RELEASE`, `JOB_RELEASE_VERSION`, `JOB_RETRIES`, `JOB_RETRY_DELAY`, `JOB_SOURCE`, `JOB_SOURCE_EVENT`, `JOB_SOURCE_JOB`, `JOB_STAGGER`, `JOB_TABLE`, `JOB_TARGET`, `JOB_TIME_START`, `JOB_TIMEOUT`, `JOB_TIMEZONE`, `JOB_TITLE`, `JOB_UID`, `JOB_UNKNOWN`, `JOB_UPDATE_EVENT`, `JOB_WEB_HOOK`, `JOB_WHEN` | Set by Cronicle for the job (see above: a `JOB_` variable for each key of the job, including the keys that a retry keeps from the run before, such as `JOB_LABEL`), and its [configuration overrides](CommandLine.md#environment-variables). |
| `LD_*`, `DYLD_*`, `_RLD*`, `LDR_*`, `LIBPATH`, `SHLIB_PATH`, `GCONV_PATH`, `GETCONF_DIR`, `GLIBC_TUNABLES`, `MALLOC_*`, `LOCPATH`, `NLSPATH`, `PATH_LOCALE`, `TZDIR`, `TMPDIR`, `TMP`, `TEMP`, `HOSTALIASES`, `LOCALDOMAIN`, `RES_OPTIONS`, `RESOLV_HOST_CONF`, `NIS_PATH` | Dynamic linkers and the C library.  Node's `os.tmpdir()` and Python's `tempfile` read `TMP` and `TEMP` like `TMPDIR`, and the Shell Script Plugin writes the job's script to that directory and runs it from there. |
| `PATH`, `CDPATH`, `IFS`, `BASH_ENV`, `BASHOPTS`, `SHELLOPTS`, `PS4`, `GLOBIGNORE`, `FPATH`, `NULLCMD`, `READNULLCMD`, `ZDOTDIR`, `TMPPREFIX`, `SHELL`, `PROMPT_COMMAND` | Command lookup and shells.  Cronicle sets `SHELL` from the job's user, and programs such as `flock -c` and GNU `parallel` run commands with it. |
| `HOME`, `XDG_*` | Home and configuration directories, where most tools read their settings (such as `~/.gitconfig`, `~/.ssh/config`, `~/.npmrc` or `~/.curlrc`).  Cronicle sets `HOME` from the job's user. |
| `TERMINFO`, `TERMINFO_DIRS`, `TERMPATH`, `TERMCAP` | Terminal databases. |
| `EDITOR`, `VISUAL`, `PAGER`, `LESSOPEN`, `LESSCLOSE`, `MANPAGER`, `BROWSER`, `SUDO_EDITOR`, `SUDO_ASKPASS`, `SYSTEMD_EDITOR`, `SYSTEMD_PAGER`, `VIMINIT`, `EXINIT` | Programs that other tools start, and commands that `vim` and `ex` run at startup. |
| `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE`, `NPM_CONFIG_*`, `YARN_*`, `COREPACK_*`, `PYTHON[A-Z]*`, `PYTHON_PRESITE`, `PIP_*`, `PERL[0-9A-Z]*`, `PERLIO_DEBUG`, `PERL_USE_UNSAFE_INC`, `PERL_MM_OPT`, `PERL_MB_OPT`, `RUBY[A-Z]*`, `RUBYLIB_PREFIX`, `GEM_HOME`, `GEM_PATH`, `BUNDLE_*`, `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS`, `JAVA_OPTS`, `JAVA_HOME`, `CLASSPATH`, `GRADLE_OPTS`, `GRADLE_USER_HOME`, `MAVEN_OPTS`, `MAVEN_ARGS`, `ANT_HOME`, `ANT_OPTS`, `ANT_ARGS`, `SBT_OPTS`, `DOTNET_*`, `CORECLR_*`, `COMPLUS_*`, `NUGET_PACKAGES`, `NUGET_PLUGIN_PATHS`, `PHPRC`, `PHP_INI_SCAN_DIR`, `COMPOSER*`, `LUA_INIT*`, `LUA_PATH*`, `LUA_CPATH*`, `GOFLAGS`, `GOENV`, `GOROOT`, `GOPATH`, `GOBIN`, `GOCACHE`, `GOMODCACHE`, `GOTOOLCHAIN`, `GOPROXY`, `GONOPROXY`, `GOPRIVATE`, `GOSUMDB`, `GONOSUMDB`, `GONOSUMCHECK`, `GOINSECURE`, `GOVCS`, `CARGO_*`, `RUSTC`, `RUSTC_WRAPPER`, `RUSTC_WORKSPACE_WRAPPER`, `RUSTFLAGS`, `RUSTDOCFLAGS`, `RUSTUP_*`, `MAKEFLAGS`, `MFLAGS`, `GNUMAKEFLAGS`, `MAKEFILES` | Language runtimes, their package managers and build tools.  `PYTHON[A-Z]*` stands for the Python variables without a further underscore, such as `PYTHONPATH` or `PYTHONSTARTUP` (`PYTHON_VERSION` stays free), and likewise for Perl and Ruby. |
| `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_CEILING_DIRECTORIES`, `GIT_DISCOVERY_ACROSS_FILESYSTEM`, `GIT_IMPLICIT_WORK_TREE`, `GIT_QUARANTINE_PATH`, `GIT_SHALLOW_FILE`, `GIT_GRAFT_FILE`, `GIT_REPLACE_REF_BASE`, `GIT_NAMESPACE`, `GIT_CONFIG*`, `GIT_ATTR_*`, `GIT_TEMPLATE_DIR`, `GIT_EXEC_PATH`, `GIT_SHELL_PATH`, `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `GIT_PAGER`, `GIT_MAN_VIEWER`, `GIT_EXTERNAL_DIFF`, `GIT_DIFF_TOOL`, `GIT_DIFFTOOL_EXTCMD`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`, `GIT_ASKPASS`, `GIT_PROXY_COMMAND`, `GIT_ALLOW_PROTOCOL`, `GIT_PROTOCOL_FROM_USER`, `GIT_PROTOCOL`, `GIT_OVERRIDE_VIRTUAL_HOST`, `GIT_HTTP_PROXY_AUTHMETHOD`, `GIT_SSL_*`, `GIT_PROXY_SSL_*`, `GIT_CURL_VERBOSE`, `GIT_TRACE*`, `GIT_TEST_*`, `GITPERLLIB`, `GIT_TEXTDOMAINDIR` | Git: the variables that pick its repository, configuration, programs, transport, credentials or certificates, or write its traces (which can hold credentials), the test settings built into `git`, some of which run programs, and the directories from which git's Perl scripts load modules and `git` its message catalogues.  Other `GIT_` names, such as `GIT_BRANCH` or `GIT_AUTHOR_NAME`, stay free. |
| `SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE`, `SSH_SK_HELPER`, `SSH_SK_PROVIDER`, `HGRCPATH`, `HGEDITOR`, `SVN_EDITOR`, `SVN_SSH`, `CVS_RSH`, `CVS_SERVER`, `RSYNC_RSH`, `RSYNC_CONNECT_PROG`, `BORG_RSH`, `BORG_PASSCOMMAND`, `RESTIC_PASSWORD_COMMAND`, `CURL_HOME`, `WGETRC`, `NETRC`, `GNUPGHOME`, `PSQLRC`, `PSQL_EDITOR`, `PSQL_EDITOR_LINENUMBER_ARG`, `PSQL_PAGER`, `PSQL_WATCH_PAGER`, `PGPASSFILE`, `PGSERVICEFILE`, `MYSQL_HOME`, `KRB5_CONFIG*`, `KRB5_KTNAME`, `KRB5CCNAME`, `SSH_AUTH_SOCK`, `AUTHSTATE`, `VAR_ACE`, `USR_ACE`, `DLC_ACE` | Other version control, remote shells, tools that run a configured command, and the files and sockets that hold their credentials. |
| `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES`, `CLOUDSDK_*`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_ROLE_ARN`, `AWS_ROLE_SESSION_NAME`, `AWS_CA_BUNDLE`, `AWS_ENDPOINT_URL*`, `AWS_PROFILE`, `AWS_DEFAULT_PROFILE`, `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `AWS_EC2_METADATA_SERVICE_ENDPOINT`, `AZURE_CONFIG_DIR`, `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_AUTHORITY_HOST`, `AZURE_CLIENT_CERTIFICATE_PATH`, `IDENTITY_ENDPOINT`, `MSI_ENDPOINT`, `KUBECONFIG`, `KUBE_EDITOR`, `KUBECTL_EXTERNAL_DIFF`, `HELM_CACHE_HOME`, `HELM_CONFIG_HOME`, `HELM_DATA_HOME`, `HELM_PLUGINS`, `HELM_DRIVER_SQL_CONNECTION_STRING`, `HELM_KUBE*`, `HELM_REGISTRY_CONFIG`, `HELM_REPOSITORY_CACHE`, `HELM_REPOSITORY_CONFIG`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `DOCKER_CERT_PATH`, `DOCKER_TLS`, `DOCKER_TLS_VERIFY`, `DOCKER_AUTH_CONFIG`, `DOCKER_CUSTOM_HEADERS`, `DOCKER_CONTENT_TRUST`, `DOCKER_CONTENT_TRUST_SERVER`, `CONTAINER_HOST`, `CONTAINERS_CONF`, `CONTAINERS_REGISTRIES_CONF`, `REGISTRY_AUTH_FILE`, `RCLONE_CONFIG`, `ANSIBLE_*`, `TF_CLI_CONFIG_FILE`, `TERRAFORM_CONFIG`, `TF_CLI_ARGS*`, `TF_PLUGIN_CACHE_DIR`, `TF_DATA_DIR` | Cloud, container and deployment tools, including the variables that Cronicle sets for a job with a [workload identity](WorkloadIdentity.md).  For Docker and Helm, the variables that they document which pick the daemon or cluster, configuration, plugins, credentials or certificates; `DOCKER_IMAGE` or `HELM_CHART` stay free. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `FTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `SSLKEYLOGFILE`, `OPENSSL_*`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `NODE_TLS_REJECT_UNAUTHORIZED` | Proxies and TLS. |

A name is on the list when its value can make a program that jobs commonly run (a shell, the C library, a language runtime or package manager, git or ssh, an editor or pager, a cloud or container tool) run another program, load other code, or read a configuration file or directory whose settings can run commands, or when it picks the credentials of such a tool, where its traffic goes, or which certificates it trusts.  The first rows follow the variables that the GNU C Library ignores for setuid programs and those that `sudo` removes from the environment of every command, without `ENV`, which only interactive shells read.  Where a tool reads every one of its settings from variables with its prefix (npm, Yarn, pip, Bundler, Cargo, Ansible, `gcloud`, .NET), or all the variables with a prefix serve these purposes (such as `XDG_*`, `OPENSSL_*` or `RUSTUP_*`), the whole prefix is reserved.  For other tools (such as git, Docker, Helm, Python, Perl, Ruby and Lua), only the variables that they document are.  So ordinary names such as `env`, `job_name`, `git_branch`, `docker_image` or `python_version` can be Parameter IDs.

The list blocks well-known variables, and it is not a security boundary: no list can name every variable that changes what a program runs.  Some tools read any variable of their environment.  GNU make turns every environment variable into a make variable, so `CC` picks the compiler that `make` runs, and MSBuild turns every one into a property, so `CustomBeforeMicrosoftCommonTargets` imports a file into every `dotnet build`.  Such names are not reserved, as many of them are also ordinary Parameter IDs (such as `cc` for an e-mail copy).  What a user can change is decided by the Parameters that a Plugin shows: a value from [run_event](APIReference.md#run_event) or [Chain Params](#chain-params) reaches only a Parameter that the Plugin defines, and a `hidden` Parameter always gets the value saved in the Plugin.  So when a Plugin runs a tool that reads any variable (such as make or MSBuild), or passes its Parameters on to other programs, give its Parameters IDs that the tool does not read, or make them hidden, and treat their values as untrusted.

A Plugin with a reserved Parameter cannot be saved, and neither can one with a Parameter ID that is not a valid variable name: it must start with a letter or an underscore, followed by letters, digits or underscores.  A Plugin saved by an earlier version keeps a reserved Parameter, but its events cannot be saved with a value for it, and its jobs fail with a `Plugin Error` before the Plugin runs.  Its Parameters whose IDs start with a digit (which earlier versions allowed) still work, until the Plugin is saved again.

To set one of these variables for jobs, use [job_env](Configuration.md#job_env), which applies to all jobs, or set it in the job itself, such as `export PATH="$PATH:/opt/tools/bin"` at the top of a Shell Script.

## Sample Node Plugin

Here is a sample Plugin written in [Node.js](https://nodejs.org/):

```js
#!/usr/bin/env node

var rl = require('readline').createInterface({ input: process.stdin });

rl.on('line', function(line) {
	// got line from stdin, parse JSON
	var job = JSON.parse(line);
	console.log("Running job: " + job.id + ": " + JSON.stringify(job) );
	
	// Update progress at 50%
	setTimeout( function() {
		console.log("Halfway there!");
		process.stdout.write( JSON.stringify({ progress: 0.5 }) + "\n" );
	}, 5 * 1000 );
	
	// Write completion to stdout
	setTimeout( function() {
		console.log("Job complete, exiting.");
		
		process.stdout.write( JSON.stringify({
			complete: 1,
			code: 0
		}) + "\n" );
		
	}, 10 * 1000 );
	
	// close readline interface
	rl.close();
});
```

## Sample Perl Plugin

Here is a sample Plugin written in [Perl](https://www.perl.org/), using the [JSON](http://search.cpan.org/perldoc?JSON) module:

```perl
#!/usr/bin/env perl

use strict;
use JSON;

# set output autoflush
$| = 1;

# read line from stdin -- it should be our job JSON
my $line = <STDIN>;
my $job = decode_json($line);

print "Running job: " . $job->{id} . ": " . encode_json($job) . "\n";

# report progress at 50%
sleep 5;
print "Halfway there!\n";
print encode_json({ progress => 0.5 }) . "\n";

sleep 5;
print "Job complete, exiting.\n";

# All done, send completion via JSON
print encode_json({
	complete => 1,
	code => 0
}) . "\n";

exit(0);

1;
```

## Sample PHP Plugin

Here is a sample Plugin written in [PHP](https://php.net/):

```php
#!/usr/bin/env php
<?php

// make sure php flushes after every print
ob_implicit_flush();

// read line from stdin -- it should be our job JSON
$line = fgets( STDIN );
$job = json_decode($line, true);

print( "Running job: " . $job['id'] . ": " . json_encode($job) . "\n" );

// report progress at 50%
sleep(5);
print( "Halfway there!\n" );
print( json_encode(array( 'progress' => 0.5 )) . "\n" );

sleep(5);
print( "Job complete, exiting.\n" );

// All done, send completion via JSON
print( json_encode(array(
	'complete' => 1,
	'code' => 0
)) . "\n" );

exit(0);
?>
```

## Built-in Shell Plugin

Cronicle ships with a built-in "Shell Plugin", which you can use to execute arbitrary shell scripts.  Simply select the Shell Plugin from the [Edit Event Tab](WebUI.md#edit-event-tab), and enter your script.  This is an easy way to get up and running quickly, because you don't have to worry about reading or writing JSON.

The Shell Plugin saves your script to a file in a new directory with a random name under the temporary directory of the job's user (`$TMPDIR`, or else `/tmp`), runs it from there and removes the directory when the job ends.  Only the job's user can read the directory and the script (mode `0700`).

The Shell Plugin determines success or failure based on the [exit code](https://en.wikipedia.org/wiki/Exit_status) of your script.  This defaults to `0` representing success.  Meaning, if you want to trigger an error, exit with a non-zero status code, and make sure you print your error message to STDOUT or STDERR (both will be appended to your job's log file).  Example:

```sh
#!/bin/bash

# Perform tasks or die trying...
/usr/local/bin/my-task-1.bin || exit 1
/usr/local/bin/my-task-2.bin || exit 1
/usr/local/bin/my-task-3.bin || exit 1
```

You can still report intermediate progress with the Shell Plugin.  It can accept JSON in the [standard output format](Plugins.md#json-output) if enabled, but there is also a shorthand.  You can echo a single number on its own line, from 0 to 100, with a `%` suffix, and that will be interpreted as the current progress.  Example:

```sh
#!/bin/bash

# Perform some long-running task...
/usr/local/bin/my-task-1.bin || exit 1
echo "25%"

# And another...
/usr/local/bin/my-task-2.bin || exit 1
echo "50%"

# And another...
/usr/local/bin/my-task-3.bin || exit 1
echo "75%"

# And the final task...
/usr/local/bin/my-task-4.bin || exit 1
```

This would allow Cronicle to show a graphical progress bar on the [Home](WebUI.md#home-tab) and [Job Details](WebUI.md#job-details-tab) tabs, and estimate the time remaining based on the elapsed time and current progress.

**Pro-Tip:** The Shell Plugin actually supports any interpreted scripting language, including Node.js, PHP, Perl, Python, and more.  Basically, any language that supports a [Shebang](https://en.wikipedia.org/wiki/Shebang_%28Unix%29) line will work in the Shell Plugin.  Just change the `#!/bin/sh` to point to your interpreter binary of choice.

## Built-in HTTP Request Plugin

Cronicle ships with a built-in "HTTP Request" Plugin, which you can use to send simple GET, HEAD or POST requests to any URL, and log the response.  You can specify custom HTTP request headers, and also supply regular expressions to match a successful response based on the content.  Here is the user interface when selected:

![HTTP Request Plugin](https://pixlcore.com/software/cronicle/screenshots-new/http-request-plugin.png)

Here are descriptions of the parameters:

| Plugin Parameter | Description |
|------------------|-------------|
| **Method** | Select the HTTP request method, either GET, HEAD or POST. |
| **URL** | Enter your fully-qualified URL here, which must begin with either `http://` or `https://`. |
| **Headers** | Optionally include any custom request headers here, one per line. |
| **POST Data** | If you are sending a HTTP POST, enter the raw POST data here. |
| **Timeout** | Enter the timeout in seconds, which is measured as the time to first byte in the response. |
| **Follow Redirects** | Check this box to automatically follow HTTP redirect responses (up to 32 of them). |
| **SSL Cert Bypass** | Check this box if you need to make HTTPS requests to servers with invalid SSL certificates (self-signed or other). |
| **Success Match** | Optionally enter a regular expression here, which is matched against the response body.  If specified, this must match to consider the job a success. |
| **Error Match** | Optionally enter a regular expression here, which is matched against the response body.  If this matches the response body, then the job is aborted with an error. |

### HTTP Request Chaining

The HTTP Request Plugin supports Cronicle's [Chain Reaction](WebUI.md#chain-reaction) system in two ways.  First, information about the HTTP response is passed into the [Chain Data](Plugins.md#chain-data) object, so downstream chained events can read and act on it.  Specifically, all the HTTP response headers, and possibly even the content body itself (if formatted as JSON and smaller than 1 MB) are included.  Example:

```js
"chain_data": {
	"headers": {
		"date": "Sat, 14 Jul 2018 20:14:01 GMT",
		"server": "Apache/2.4.28 (Unix) LibreSSL/2.2.7 PHP/5.6.30",
		"last-modified": "Sat, 14 Jul 2018 20:13:54 GMT",
		"etag": "\"2b-570fb3c47e480\"",
		"accept-ranges": "bytes",
		"content-length": "43",
		"connection": "close",
		"content-type": "application/json",
		"x-uuid": "7617a494-823f-4566-8f8b-f479c2a6e707"
	},
	"json": {
		"key1": "value1",
		"key2": 12345
	}
}
```

In this example an HTTP request was made that returned those specific response headers (the header names are converted to lower-case), and the body was also formatted as JSON, so the JSON data itself is parsed and included in a property named `json`.  Downstream events that are chain-linked to the HTTP Request event can read these properties and act on them.

Secondly, you can chain an HTTP Request into *another* HTTP Request, and use the chained data values from the previous response in the next request.  To do this, you need to utilize a special `[/bracket/slash]` placeholder syntax in the second request, to lookup values in the `chain_data` object from the first one.  You can use these placeholders in the **URL**, **Request Headers** and **POST Data** text fields.  Example:

![HTTP Request Chain Data](https://pixlcore.com/software/cronicle/screenshots-new/http-request-chained.png)

Here you can see we are using two placeholders, one in the URL and another in the HTTP request headers.  These are looking up values from a *previous* HTTP Request event, and passing them into the next request.  Specifically, we are using:

| Placeholder | Description |
|-------------|-------------|
| `[/chain_data/json/key1]` | This placeholder is looking up the `key` value from the JSON data (body content) of the previous HTTP response.  Using our example response shown above, this would resolve to `value1`. |
| `[/chain_data/headers/x-uuid]` | This placeholder is looking up the `X-UUID` response header from the previous HTTP response.  Using our example response shown above, this would resolve to `7617a494-823f-4566-8f8b-f479c2a6e707`. |

So once the second request is sent off, after placeholder expansion the URL would actually resolve to:

```
http://myserver.com/test.json?key=value1
```

And the headers would expand to:

```
User-Agent: Mozilla/5.0
X-UUID: 7617a494-823f-4566-8f8b-f479c2a6e707
```

You can chain as many requests together as you like, but note that each request can only see and act on chain data from the *previous* request (the one that directly chained to it).

<hr/>

&larr; *[Return to the main document](https://github.com/jhuckaby/Cronicle/blob/master/README.md)*
