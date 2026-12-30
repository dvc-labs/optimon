# Optimon

[![optiplex status](https://img.shields.io/endpoint?url=https://dashboard.davevancauwenberghe.be/api/badge)](https://dashboard.davevancauwenberghe.be/)
[![CI](https://github.com/dvc-labs/optimon/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dvc-labs/optimon/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/package-json/v/dvc-labs/optimon)](package.json)
[![License: MIT](https://img.shields.io/github/license/dvc-labs/optimon)](LICENSE)
[![Node.js 26.x](https://img.shields.io/badge/node.js-26.x-339933?logo=nodedotjs&logoColor=white)](package.json)
[![discord.js](https://img.shields.io/github/package-json/dependency-version/dvc-labs/optimon/discord.js?logo=discord&logoColor=white)](https://discord.js.org)
[![TypeScript](https://img.shields.io/github/package-json/dependency-version/dvc-labs/optimon/dev/typescript?logo=typescript&logoColor=white)](https://www.typescriptlang.org)

A Discord companion and public web dashboard for the optiplex home lab. **Version 0.5.0.**

[Terms of Service](docs/TERMS_OF_SERVICE.md) · [Privacy Policy](docs/PRIVACY_POLICY.md)

- One contextual startup embed, then host snapshots every **60 minutes**. The startup embed
  says whether the bot was updated, restarted cleanly or stopped without a clean stop.
- A **weekly digest** every Monday morning: last week against the week before, with coverage,
  the alerts that fired and the CPU temperature under load.
- Live CPU (including per-core, I/O wait and steal), CPU clock and **thermal throttling**, RAM breakdown, **swap**, uptime, load, Intel CPU temperatures and CPU, memory and I/O **pressure stall**.
- **All CPU/RAM/temperature and memory stall sample history retained on disk**, comparisons, Discord latency checks and a playful server mood.
- A live Discord activity showing temperature, CPU and RAM use.
- Sustained temperature and memory warnings, and a warning as soon as the CPU throttles, with recovery notices, in the reporting channel. Memory warnings also catch work stalled on memory.
- Optional owner controls with private replies. All embeds share the release footer.
- Responsive dashboard with live readings, last-hour CPU/RAM/temperature/memory stall sparklines, 1h–365d/all-time charts with the jobs that ran, and social previews.
- The public container reads only a metrics export, with no Discord secrets or private database.
- Optional same-address VPS fallback when the home server is off; see [deployment steps](FALLBACK.md).
- A [live status badge](#live-status-badge) for this README, served by the dashboard.
- Seven/thirty-day monitoring coverage and derived gaps, with sampling independent of Discord connectivity.
- A day-by-day coverage calendar of the last 90 days on the dashboard, and of the last 30 in `/outages`.
- Optional root filesystem capacity and sustained disk-space alerts through an empty read-only bind mount.

## Commands

Each command has a 10-second cooldown per person. `/about`, `/ping` and `/help` reply
privately; the other public commands answer in the channel. If a command fails, the
public reply is removed and the reason is sent privately.

| Command | What it does |
| --- | --- |
| `/about` | About Optimon: version, features and the report schedule. |
| `/stats` | Live CPU, memory, swap, load, temperatures, pressure stall, disk and per-CPU detail. |
| `/uptime` | Host and monitor uptimes, boot time and 7/30-day monitoring coverage. |
| `/outages days:7` | Recent monitoring gaps, with 7/30-day coverage and the last 30 days day by day. Choose 7 or 30 days. |
| `/history window:1 hour` | CPU, memory, temperature and memory stall trends over a chosen window. Choices: 1, 6 or 24 hours, or 7, 30 or 365 days. |
| `/compare window:24 hours` | Compare a window with the window just before it. Same choices as `/history`. |
| `/ping` | Discord gateway and API latency. |
| `/vibe` | A playful take on the current readings. |
| `/help` | Commands, sampling and alerts, as a private reply. |

### Owner-only commands

All replies are private.

| Command | What it does |
| --- | --- |
| `/diagnostics` | Bot resources, storage, delivery and Discord session status. |
| `/snapshot` | Post a host snapshot to the report channel now. At most once a minute. |
| `/digest` | Preview the weekly digest for last week. The same embed the Monday post uses, as a private reply. |
| `/pause minutes:60` | Pause scheduled reports; sampling and alerts continue. 5–1440 minutes, default `60`; a restart clears the pause. A weekly digest due during the pause is skipped. |
| `/resume` | Resume scheduled reports at their usual cadence. |
| `/audit limit:10` | Recent command records with users and outcomes. Up to 20 records. |

Owner-only commands are registered only when `ADMIN_ID` is set; with a blank
`ADMIN_ID` they are removed from the server. Optimon runs one only for that user in the
configured server, whatever Discord shows. By default Discord shows them only to members
with Administrator, so the owner must be a server admin or be granted these commands under
**Server Settings → Integrations → Optimon**. Other admins see them too, but are refused.

## Setup

Set **Coolify runtime environment variables** before reloading Compose. The token and
all three public IDs are required explicitly; the Compose file has no personal ID defaults:

| Variable | Purpose |
| --- | --- |
| `DISCORD_TOKEN` | Required bot token from Developer Portal → Bot. Secret. |
| `APPLICATION_ID` | Required application ID. |
| `GUILD_ID` | Discord server ID for command registration and report delivery. |
| `CHANNEL_ID` | Reporting channel ID within that server. |
| `ADMIN_ID` | Optional **Discord user ID** allowed to use owner controls; blank disables them. |
| `ALERT_ROLE_ID` | Optional **Discord role ID** that warnings mention; blank mentions nobody. See [alert messages and mentions](#alert-messages-and-mentions). |
| `AUDIT_RETENTION_DAYS` | Command records expire after `90` days; `0` keeps them indefinitely. |
| `HOST_NAME` | Display name; defaults to `optiplex`. |
| `THERMAL_ALERTS_ENABLED` | `true` by default; set `false` to disable thermal notices: temperature and throttle warnings alike. |
| `HEARTBEAT_URL` | Optional secret HTTPS ping URL; blank disables external monitoring. |
| `DASHBOARD_PUBLIC_URL` | HTTPS dashboard origin; required by both home Compose services, and used for `/about` and `/help` links. Optional only when running the bot outside Compose. |
| `DISK_ALERTS_ENABLED` | `true` by default; alerts operate only when disk metrics are mounted/readable. |
| `DASHBOARD_TLS_HOST_PATH` | Host directory with the dashboard's origin certificate, private key and CA (`origin.pem`, `origin.key`, `origin-ca.pem`), mounted read-only; defaults to `/etc/optiplex-dashboard/tls`. Keep it outside the repository. |
| `CORETEMP_HOST_PATH` | Host `hwmon` directory of the Intel `coretemp` sensor, mounted read-only; defaults to `/sys/devices/platform/coretemp.0/hwmon`. |
| `DISK_HOST_PATH` | Only for `compose.disk.yaml`: the empty host directory on the root filesystem used for disk capacity; defaults to `/var/lib/optimon-disk`. See [disk alerts](#optional-root-filesystem-space-and-disk-alerts). |
| `JOBS_HOST_PATH` | Host directory of [job records](#job-records), mounted read-only; defaults to `/var/lib/optimon-jobs`. |

Compose reads `DASHBOARD_PUBLIC_URL` and the four host paths while building as well as
while starting the services, so in Coolify enable both **Available at Buildtime** and
**Available at Runtime** for each of them that you set.

### Discord invite and channel permissions

Invite the bot with the `bot` and `applications.commands` scopes. In the report channel it
needs **View Channel**, **Send Messages** and **Embed Links** (in a thread, **Send Messages
in Threads** instead of Send Messages). Slash-command replies keep working without them,
so a missing permission would quietly stop startup notices, scheduled reports and alerts.
The bot therefore checks the channel at startup, after each failed post and for
`/diagnostics`, logs `report_channel_permissions_missing` and shows the result under
*Report channel* in `/diagnostics`. No other permission is needed, unless alert mentions
use a role that is not mentionable (see below).

## Deployment

Production is a Coolify Docker Compose resource with the bot and the dashboard. CI can
deploy it once a push to `main` has passed every check: the `Deploy to production` job
(`deploy-production` in `.github/workflows/ci.yml`) then

1. skips itself, with a note in the run summary, when `main` has already moved on.
   Coolify deploys the head of `main`, not a given commit, so only the run for the
   newest commit asks for a deploy. `main` can still move after this check; see
   [Which commit is deployed](#which-commit-is-deployed);
2. sends a POST request to the Coolify deploy webhook over HTTPS with a bearer token,
   with timeouts and at most two retries (Coolify 4.7 and later answer a GET there with
   HTTP 405). It never prints the URL, the token or the response;
3. polls the public `/api/live` every 15 seconds until it reports a live state and
   the `package.json` version from a bot process that started after the request
   (`capturedAt` minus `botUptime`). That proves a new bot even when a dependency
   update keeps the version.
   After 10 minutes without that answer the job fails, and production may still run
   the previous build: check the deployment log in Coolify.

The job is off until you enable it. Until then Coolify Auto Deploy keeps deploying
every push to `main`, whatever CI says. To switch over:

1. In Coolify, enable API access and create an API token with the **deploy**
   permission only. Copy the resource's deploy webhook URL from its Webhooks page
   (`https://<coolify>/api/v1/deploy?uuid=…&force=false`). The Coolify API must be
   reachable over HTTPS from GitHub-hosted runners.
2. In GitHub, add the secrets `COOLIFY_DEPLOY_URL` and `COOLIFY_TOKEN` to the
   `production` environment (Settings → Environments), not to the repository. The
   environment accepts deployments from `main` only, so pull request and Dependabot
   runs cannot read them.
3. Set the repository variable `DEPLOY_ENABLED` to `true` (Settings → Secrets and
   variables → Actions → Variables). Any other value, or none, skips the job.
4. Turn off **Auto Deploy** for the resource in Coolify straight away. Otherwise every
   merge deploys twice, and Auto Deploy still ships commits whose checks failed.

Keep `Deploy to production` out of the required status checks: it never runs for pull
requests, so requiring it would block every merge. To retry a failed deploy, re-run
the job; a re-run for a commit that is no longer the head of `main` skips itself. To
rotate the token, create a new one in Coolify, replace the secret, then revoke the old
token. If Cloudflare challenges the runner's requests, the check times out; let
`/api/live` through in a WAF skip rule rather than turning bot protection off.

**Rollback.** Revert the change on `main` (`git revert` in a pull request). Once CI
passes, this job deploys the reverted tree like any other change. If production
cannot wait for CI, deploy an earlier commit by hand in Coolify, then merge the revert
as well: the next deploy installs the head of `main` again. An older image refuses to
open an archive with a newer SQLite schema version (`user_version`), so a rollback
across a schema change also needs the matching backup ([BACKUPS.md](BACKUPS.md)). The
memory stall column was added without a new version: an older image opens, reads and
writes the archive as before, and the readings it writes have no memory stall.

### Which commit is deployed

The webhook cannot name a commit: Coolify deploys whatever `main` points to when it
fetches. If another pull request merges between the check in step 1 and that fetch,
the earlier run deploys the newer commit before that commit's own run on `main` has
finished.

The repository ruleset on `main` makes that safe. Changes reach `main` only as squash
merges of pull requests, the `verify` check from GitHub Actions must pass on the pull
request's latest commit, and that commit must be up to date with `main` before it
merges. A squash merge of an up-to-date branch gives `main` exactly the tree that
`verify` passed on that pull request. So every commit Coolify can fetch from `main`
has a tree that passed `verify`, whichever run asked for the deploy.

What this does not guarantee:

- That a run deploys its own commit. The newer commit goes out first through the
  earlier run. Its own run then verifies it on `main`, asks for a deploy again
  (unless `main` has moved on once more), and the post-deploy check confirms a new
  build of that commit: its version, from a bot that started after its own request.
- That the earlier run's post-deploy check reports on the build it asked for. When
  both commits have the same version, it cannot tell the builds apart and passes on
  the newer one. When the newer commit changes the version, the check waits for a
  version that never appears and fails, although production runs the newer, verified
  commit. The run for the newest commit on `main` is the one that counts.
- That the newer commit's own run on `main` passes. Steps that depend on the outside
  world, such as `npm audit` and zizmor's online audits, can fail on `main` after
  passing on the pull request. The commit is then already in production, and its run
  does not deploy it again: fix or revert it in a new pull request.

This holds only while the ruleset stays as it is. If `verify` stops being required,
pull requests no longer have to be up to date with `main`, or a commit reaches `main`
outside a pull request or past the ruleset through a bypass, `main` can hold a tree
that no `verify` run has passed, and an earlier run can deploy it. Check this section
whenever the ruleset changes.

## Sampling and alerts

Background samples run about once a minute. Interactive commands share a snapshot
cache of up to **15 seconds** and do not add extra history samples. History stores
**every background sample**, committed immediately and restored after restarts.
History queries run in a read-only worker with a **60-second result cache**; the
bot keeps no separate RAM history. A **10-second query deadline** retires a stuck
worker and permits a replacement on the next request. The public history export has
its own **15-second budget**: when it runs out, only the export fails, and Discord
queries waiting behind it run again on a replacement worker with fresh deadlines.
Queries show min/average/peak readings and
24 time buckets. Gaps stay visible; graphs use a fixed 0–100 scale and temperatures
above 100 °C saturate the graph while their exact values remain in the summary.
These are periodic samples, not continuous measurements or interval averages.

Sampling, SQLite writes and public exports begin **before Discord login**. Initial
login and command-registration failures retry in-process with delays of 1, 2, 4,
8, 16, 32 and then 60 seconds; established gateway reconnections remain managed by
discord.js. Unfinished setup keeps waiting across gateway disconnects and resumes
even when the recovered session emits no new `ClientReady` event. Each failed initial login is retried with a fresh client, since the SDK destroys failed clients. Reports and alerts are sent only while Discord is ready. Setup failures
do not stop monitoring. Disconnect/resume events use redacted structured logs.
`/diagnostics` separates live/history export success times and failure counts. The
history export runs in the background, so the next sample, alerts and the external
heartbeat never wait for it. A failed history read or file write retries after one
minute, then backs off to 2, 4, 8 and at most 15 minutes; the five-minute history
interval starts only after successful publication. These intervals and the hourly
audit cleanup count elapsed time, so a wall-clock correction cannot postpone them.

Thermal, throttle, memory and disk alerts are also delivered in the background, one per alert
type at a time, each with a **50-second deadline**. A slow or rate-limited Discord request
cannot delay sampling, the heartbeat or the health check. An alert that expires or
fails is not confirmed and retries on a later sample; the expired request is
cancelled, so it is not delivered late as well. Scheduled reports, the startup notice
and `/snapshot` use the same deadline. On shutdown the bot waits at most **5 seconds**
for work in progress, then closes the archive cleanly before it disconnects from Discord.

### Monitoring gaps and availability

`/outages` and `/uptime`, plus the dashboard, derive gaps from the timestamp archive
in the read-only worker. Gaps are not stored; there is no separate outage table.
A gap exceeds **210 seconds** between archived samples, or from the last sample to
query time. Missing duration begins **90 seconds** after the preceding sample and
is clipped to the selected window; only the five most recent extended gaps are returned.

Availability means **estimated monitoring coverage**, not independently measured
host uptime. It uses elapsed time since the later of the window start and the
archive's first reading. Each sample covers up to the next **90 seconds**, allowing
for the one-second CPU collection window and normal scheduler drift. Time beyond
that allowance until the next sample (or query time for the ongoing tail) is missing.
Coverage is `(observed time − missing time) / observed time`; a healthy 61–62-second
cadence therefore stays at 100% regardless of its position within a clock minute.
Shorter delays beyond 90 seconds reduce coverage even when they do not qualify for
the separate list of gaps over 210 seconds. The first sample alone has no elapsed
interval yet, so its percentage is unknown. Earlier unobserved time is not declared
downtime. All-null periodic samples still establish that monitoring ran; missing
samples can also result from failed archive writes. Queries exclude future-dated
rows. Clock corrections and periodic sampling limit accuracy. Chart notes report
raw sample counts without treating one sample as one minute of uptime.

Startup compares the last archived timestamp with the first new sample and the
current `/proc/stat` boot time. It can suggest a reboot during that interval or a
monitor restart on an already-running host; it cannot prove an exact power-off
duration. `/proc/stat` provides **current boot time**, not a historical boot count.
Historical gaps cannot retrospectively be assigned a cause.

The startup notice also says how the previous monitor ended. On an orderly shutdown
(`SIGTERM` or `SIGINT`, as Docker, Compose and Coolify send) the bot writes a clean-stop
marker with its version into the archive, after the final flush and as the last write
before it closes. The next start reads and removes it, and records its own version:

- a clean stop on an older or newer version gives **Updated to v…** (or **Rolled back to
  v…**), from the old version to the new one: most likely a deployment;
- a clean stop on the same version is a restart or a redeploy without a version change,
  such as a dependency update;
- no marker after a run that recorded its version means that run **did not stop cleanly**:
  it was stopped forcibly (for example after the 20-second stop grace period), crashed,
  ran out of memory or the host lost power. A stop after a fatal error writes no marker
  either.

A clean stop does not prove a deployment, only a version change does. The first start
after upgrading from a version without this marker, and a start whose archive holds
readings from after the recorded stop (an older image ran in between), say nothing about
the previous stop. After an offline restore from a backup, the restored archive holds no
marker, so the next start reports no clean stop. This is Discord only; the public export
is unchanged.

**Day by day.** The dashboard draws the last **90 days** as a calendar, one square per
day, and `/outages` the last **30** as a strip of block characters. Days are the bot's
local calendar days (`TZ`, `Europe/Brussels` in Compose), so a 23- or 25-hour daylight
saving day counts the hours it has. Each day is a coverage window of its own, with the
rules above: a gap across midnight is split between its two days, and the last day
counts until the export. Days before the archive's first reading are **not recorded
yet**, never 0%. The bands are 99% or more, 50% to 99%, under 50% and no readings;
the dashboard hatches days without readings as its charts hatch gaps, and each square
gives its exact percentage on hover, tap or with the arrow keys, with a table of every
day as well. The read-only worker computes it at each export with one prepared,
indexed range query per day (about 50 ms for 90 days of a year-long archive); the
public history gains about 4 KB. This makes it public on which days the machine was
off or unmonitored, which the hatching in the 30-day and one-year charts already
suggested.

The dashboard labels availability with its history-export time (normally within
five minutes). These summaries are historical, and cannot keep observing a host
after it goes off. There is no always-on observer or ten-minute offline timer.

### Additional live metrics

The `/proc/stat` and `/proc/meminfo` mounts supply per-core CPU busy,
I/O wait, steal, runnable tasks (threads), boot time and memory counters. Load per logical
CPU is derived from the load and CPU readings. Per-core export is bounded at
128 rows. A decreasing/invalid I/O wait counter becomes unavailable, not zero.
Memory categories overlap and must not be added as independent slices. These
details are live-only; the durable archive keeps CPU busy, memory percentage,
hottest CPU temperature and memory stall.

### CPU clock and thermal throttling

A read-only bind of the host's `/sys/devices/system/cpu` directory, at `/host-metrics/cpu`,
supplies the CPU clock, the CPU topology and the kernel's thermal throttle counters. The tree
holds more than that (CPU vulnerability reports, microcode, idle states), so the collector opens
only an allowlist of files for each online `cpuN`, at most 128: `cpufreq/scaling_cur_freq`,
`cpufreq/cpuinfo_min_freq` and `cpufreq/cpuinfo_max_freq`; `topology/core_id` and
`topology/physical_package_id`; `thermal_throttle/core_throttle_count`,
`package_throttle_count` and their `_total_time_ms`; and `online`, to skip offline CPUs. All
of them are readable without privileges. The path has no setting: Compose binds it, and a bot
started on the host itself with `HOST_PROC_PATH=/proc` reads `/sys/devices/system/cpu`
directly.

- **Clock.** `scaling_cur_freq` is the kernel's estimate of each CPU's recent clock. With
  `intel_pstate` it moves with the load from moment to moment, so it is shown as a recent
  estimate, never as a boost figure. `/stats` and the dashboard show the average across CPUs,
  each CPU's clock and the hardware range (`cpuinfo_min_freq` to `cpuinfo_max_freq`).
- **Topology.** `core_id` tells which physical core a logical CPU belongs to. The dashboard
  uses it to put each CPU beside the temperature of its own core (coretemp's `Core N`), where
  exactly one sensor matches on a single-package machine. A logical CPU number is not a core
  number: hyper-threads share a core, and core ids can have gaps.
- **Throttling.** The kernel counts thermal throttle events and the time spent throttled since
  boot, per core and per package. Hyper-threads of a core report the same events, so each core
  counts once, and each package once. Package events can also come from the board (PROCHOT),
  not only from heat. `/stats` and the dashboard show the counts since boot and the events of
  the last hour, which the bot counts itself between readings: after a restart that count
  reaches back only to the restart.

A virtual machine or another CPU often lacks `cpufreq` or `thermal_throttle`; what is missing
is reported as not reported, never as zero. The image has an empty `/host-metrics/cpu`
placeholder for the read-only root filesystem, and an empty tree is not taken for a reading.
These readings are live-only: the archive is unchanged.

### Throttle alerts

A rising throttle counter means the CPU has already slowed itself down to stay within its
thermal limits, so the first new event between two readings posts a warning at once, with no
streak to wait for. Optimon cannot read the fan speed, so the notice says to check the
airflow. The warning does not repeat while the CPU keeps throttling; after **30 minutes**
without a new event a recovery follows. One episode therefore posts one warning and one
recovery, however often the CPU throttles within it. Events from before the bot started,
counters that restart at a reboot and CPUs that come or go never count as new events. Failed
sends are retried on later samples. `THERMAL_ALERTS_ENABLED=false` turns throttle warnings off
together with the temperature warnings; the counts on `/stats` and the dashboard remain.

### Pressure stall

Linux pressure stall information (PSI) tells busy from starved: the share of time tasks
waited for the CPU, memory or I/O. "Some" is the time at least one task waited; "all"
(the kernel's "full") is the time every running task waited at once, when work stands
still. Three read-only file binds, `/proc/pressure/cpu`, `/proc/pressure/memory` and
`/proc/pressure/io`, supply the 10-second, one-minute and five-minute averages. `/stats`
shows the one-minute averages, `/diagnostics` and the dashboard's host detail all three.
The microsecond totals since boot are read for validation only, never kept or published.
System-wide CPU has no meaningful "all" figure (the kernel reports zero), so it is never
shown.

The host files accept writes, which register PSI triggers. The binds are read-only, so the
non-root, capability-free container cannot register one. A kernel without PSI, or booted
with `psi=0`, has no `/proc/pressure`. The Compose files bind these paths with
`create_host_path: false`, so a deployment on such a kernel fails instead of reading an
empty placeholder. Outside Compose, missing files are reported as unavailable, never as
zero.

The archive keeps one pressure figure per reading, **memory stall**: memory "some" over 10
seconds, the share of time at least one task waited for memory. "Some" rather than "all",
because "all" is part of "some" and stays at zero until the machine thrashes, so its
history would be a flat line; "some" rises first, as soon as reclaim or swap delays any
task, and that trend is what says whether more RAM would help. The 10-second average
rather than a longer one, because the other archived figures are point readings too (CPU
busy over one second, memory and temperature at that moment); averaged over a chart slice
or a `/history` bucket, the per-minute readings estimate the share of time just as CPU
busy does. Readings from before it was archived have none, and the charts show that as
"not recorded yet", not as a gap or a zero. `/history` and `/compare` show it, with a
0–10% graph; the dashboard has a Memory stall row with the last hour, a chart metric and
a table column.

Memory "all" over one minute also drives the memory alert: three readings in a row at
**5%** or above warn, even when memory use is below 90%, and recovery needs it at **1%**
or below as well as memory use at 80% or below. The dashboard says "Memory is stalling
work." from the same 5%.

### Optional root filesystem space and disk alerts

The default `compose.yaml` collects no disk metrics. To enable them, prepare
an **empty directory on the root filesystem** on **optiplex**:

```bash
sudo install -d -o root -g root -m 0555 /var/lib/optimon-disk
findmnt -T / -o SOURCE,FSTYPE,TARGET
findmnt -T /var/lib/optimon-disk -o SOURCE,FSTYPE,TARGET
sudo ls -A /var/lib/optimon-disk
```

Both `findmnt` commands must identify the same filesystem; the final command should
print nothing. If `/var/lib` is on a separate filesystem, prepare a different empty
directory on `/` and set `DISK_HOST_PATH` accordingly. Do not bind `/`, a directory
containing files, block devices or the Docker socket.

In the **existing home Coolify resource**, change the Compose location to
`/compose.disk.yaml`. It is a standalone variant, not an override file. Set
`DISK_HOST_PATH=/var/lib/optimon-disk`, available at build time and runtime, reload
the definition and redeploy. Keep the existing resource, services, credentials,
volumes, TLS path and tunnel. Missing sources fail deployment rather than being
created. To return to the default, select `/compose.yaml` and redeploy.

The variant adds only `HOST_DISK_PATH=/host-metrics/disk` and one read-only bind.
The collector verifies that this is a dedicated mount point and an empty directory,
then uses `statfs`; it never reads host files. It reports filesystem capacity,
used blocks and space available to an unprivileged process. Percent used follows
`df` semantics (`used / (used + available)`), excluding reserved blocks. This is
filesystem capacity, not SMART health or physical SSD temperature. An unreadable
mount reports unavailable and cannot trigger a false recovery.

Two consecutive background samples at **90%** or above trigger a disk warning;
two at **85%** or below trigger recovery. Missing samples, duplicates or long gaps
cannot establish a transition. Failed sends are retried on subsequent samples.
Pausing reports leaves disk, memory, thermal and throttle alerts active; `DISK_ALERTS_ENABLED=false`
disables disk notices. CI exercises a real read-only empty-directory bind under
the non-root runtime restrictions. Verify the filesystem choice on optiplex;
CI cannot establish where a particular host directory resides.

### Memory alerts

Memory in use is total memory minus `MemAvailable`, the figure `/stats` and the dashboard
show, so cache the kernel can reclaim does not count. Three consecutive background samples at
**90%** or above trigger a memory warning; three at **80%** or below trigger recovery. Three
samples, not two, because image builds on the same host cause short spikes. Missing
readings, duplicates or long gaps cannot establish a transition, and an unreadable
`/proc/meminfo` is no evidence of recovery. Failed sends are retried on later samples.

Memory alerts have no setting: they read the `/proc/meminfo` bind the monitor already
uses, and memory stall from the pressure stall binds (see [Pressure stall](#pressure-stall)).
Without pressure stall information, memory use alone decides. The notice shows memory, swap,
unreclaimable kernel slab and memory stall.
Optimon has no Docker socket, by design, so it cannot name the container that uses the
memory. The watch state lives in the bot process: a restart while memory is still high
announces the warning once more.

### Critical memory

On top of the warning at 90% in use, memory that is almost gone is **critical**: under
**256 MiB** `MemAvailable` in two background samples in a row, whatever the size of the
machine. Then the kernel may soon stop processes to free memory. Two samples above
**512 MiB** recover it. The notice ("Critical · Memory", in the error colour) shows what is
available, memory and swap. On the dashboard the memory row says "critically low", the
verdict says "Critically short on memory", and the memory chart draws the critical level as a
dashed line where its scale reaches it. Like the memory warning it has no setting.

### CPU alerts

Five background samples in a row at **95%** CPU or above trigger a CPU warning: at least four
minutes at full load, as the samples are about a minute apart. Two at **80%** or below
recover it. Five, because builds and tests on
the host run at full load for a few minutes, and only a longer stretch is worth a notice.
The notice shows CPU use and the load averages. On the dashboard the CPU chart draws the
95% level as a dashed line, like the temperature's warning level, and the verdict says "At
full load" at or above it. CPU alerts have no setting: they read the `/proc/stat` bind the
monitor already uses.

### Alert messages and mentions

Thermal, throttle, CPU, memory, critical memory and disk alerts have titles that start with
**Warning**, **Critical** or **Recovered**, and carry one line of plain text, such as `Warning: optiplex CPU at 82.0 °C on
CPU package, at or above the 80.0 °C warning level for two readings in a row.` Push
notifications, search and reply previews therefore say what happened. By default they
mention nobody. Set the optional `ALERT_ROLE_ID` to a role's ID (with Developer Mode on,
right-click the role and choose Copy Role ID) to have warnings mention that role. Recoveries, startup notices and
scheduled reports never mention anyone, and no other mention is allowed. The role must
allow anyone to @mention it, or the bot needs **Mention @everyone, @here and All Roles** in
the report channel; `/diagnostics` says when neither is true. The server's @everyone role
is refused.

### Weekly digest

Every Monday at **09:00** in the bot's time zone (`TZ`, `Europe/Brussels` in
`compose.yaml`, so the time holds across daylight saving changes), the bot posts a digest
in the report channel. It compares the last calendar week, Monday to Sunday, with the week
before, from the archive alone, in the read-only query worker:

- CPU, memory, hottest CPU sensor and memory stall: this week's graph, average and peak,
  the week before and the change in the average;
- monitoring coverage, gaps and the number of readings for both weeks, so a week with low
  coverage is visible next to the comparison;
- the alerts that fired: warnings posted in the report channel, by kind. The bot logs
  each alert it delivers in the archive's metadata (kind, warning or recovery, time), at
  most 500 entries; each new alert drops entries older than six weeks, so after a quiet
  stretch older entries stay until the next one. A week before the log began, or before
  alerts it dropped to stay within 500, says "not recorded", and a week it covers only in
  part says "recorded since";
- **cooling under load**: the average temperature of the hottest CPU sensor in readings
  at 80% CPU or more this week, against the four weeks before, with the average CPU of
  those readings. Optimon cannot read the fan speed, so a rise at a similar load is the
  earliest sign of dust or a tiring fan; the room temperature matters too. With fewer
  than 10 such readings in either period it says there was not enough load to compare.

The posted week is kept in the archive, so a restart never posts it twice. A digest missed
while the bot was down or Discord was unreachable goes out within a day of 09:00; after
that it waits for the next Monday. A failed post or query retries after 15 minutes and is
counted under `digest` in `/diagnostics`. Like the hourly reports, a `/pause` that covers
09:00 skips that week's digest. The owner can preview last week's digest privately with
`/digest`. The digest needs no setting and adds nothing to the public dashboard.

### Job records

Long-running work on the host, such as a build, a test run or a data pipeline, can tell
Optimon when it starts and ends, so the history can say what caused a peak. A local tool
writes one small JSON file per run into a host directory, `/var/lib/optimon-jobs` by
default (`JOBS_HOST_PATH`). The bot container mounts it read-only at `/host-jobs` and never
writes there. The dashboard container does not see it.

```json
{
  "schema": 1,
  "id": "build-20261229-063800",
  "label": "Map build: tiles",
  "startedAt": 1767000000000,
  "endedAt": null,
  "exitCode": null,
  "peakMemoryBytes": null
}
```

- **Writing a record.** Create the file when the job starts and replace it when the job
  ends, with `endedAt`, `exitCode` and, if the tool measured it, `peakMemoryBytes`: write a
  temporary file in the same directory, then rename it over the record. Times are Unix
  milliseconds. The file is named after its `id`, `<id>.json`: up to 64 letters, digits,
  dots, underscores and hyphens, starting with a letter or digit.
- **What is refused.** The `label` appears in Discord: up to 60 letters, digits, spaces and
  `. , : · _ ( ) / + -`, starting with a letter or digit. A record with another key or
  `schema`, a name that is not its `id`, or more than 4 KiB is ignored and counted once in
  the log (`job_records_refused`). Links are never followed.
- **Storage.** Every minute the bot reads the 100 newest records by modification time and
  stores them in the archive. It looks at the time of every record to choose them, so a
  directory that is never cleaned up only makes the scan slower; above 5,000 records it logs
  `job_directory_large` once. A record that did not change writes nothing. Records have no
  automatic expiry, like the metric history; the tool that writes the directory may clean
  it up. A finished job never goes back to running.
- **Interrupted jobs.** A job without an end that started before the host last booted is
  marked interrupted: the restart ended it, and it does not resume by itself. This holds
  also when its record is gone.
- **Notices.** When a job of at least 5 minutes finishes, or a restart interrupted a job,
  the bot posts a notice in the report channel with the result, the duration and the peak
  memory. Whether a job gets one is decided by when the bot first saw it end: a job that had
  ended more than 2 hours before that, or that started more than a day before its
  interruption was seen, gets no late notice. Each job is considered once, also across
  restarts. Like the digest, a `/pause` skips them. A failed post is counted under `job` in
  `/diagnostics` and retried on later readings, for up to a day after the end was seen. A
  notice that went out but could not be recorded is recorded on a later reading and not
  posted again while the bot keeps running; a restart before that record is stored can
  post it once more.
- **Setup.** Without the directory nothing happens: Compose creates it empty, because an
  empty directory only means there are no jobs. Create it beforehand so the writing tool
  owns it, for example `sudo install -d -o <user> -m 0755 /var/lib/optimon-jobs`.

- **On the dashboard.** The history chart marks each job of the chosen period: a faint band
  behind the line and a bar above the plot, in the warning colour when the job failed or a
  restart interrupted it. The bar's tooltip gives the name, how the job went and its memory
  peak; a reading taken during a job says "during" and its name, also for the arrow keys. The
  text under the chart names the jobs of the period, four by name and how many more.
- **What is public.** The public export (`history.json`) carries, per job, only the label,
  the start and end, the status and the peak memory: never the `id` or the exit code. It
  holds the jobs of the last year, at most 200, and leaves out finished jobs shorter than a
  minute, which no chart could show.

## Persistent history

The **local Docker volume** `history-data` stores `/app/data/optiplex.sqlite`. The archive
keeps CPU busy, memory in use, the hottest CPU temperature and memory stall for every
sample. Memory stall is an added column that may be empty: the bot adds it on start,
inside the same transaction as the rest of the schema, and the schema version
(`user_version`) stays 1, so a rollback to an older image keeps the archive usable.
Backups made before the column existed still verify and restore.
The existing `metadata` table also keeps the bot version, the clean-stop marker, the week
of the last digest and the alert log described above, as plain key/value rows: no new
table, column or schema version, so an older image still opens the archive and ignores them.
SQLite WAL mode, full synchronous commits and a **250 ms busy timeout** support
concurrent readers without rewriting the whole archive every minute. Do not put
this database on NFS, SMB or another network filesystem. Run one bot instance per volume.

Command audit rows expire after **90 days** by default, checked at startup and
about hourly; background cleanup failures retry after 15 minutes. The writer
enables secure deletion for future pruning. Set `AUDIT_RETENTION_DAYS=0` before the first
start to keep them indefinitely.
Metrics remain indefinite. The legacy JSON reader stays available for skipped upgrades.

## Backups and recovery

In the bot container terminal, run `npm run backup` before R2/volume backups. It
validates the snapshot and keeps `optiplex.backup.sqlite` plus one verified previous
generation. Check a file with `npm run backup -- --verify /app/data/optiplex.backup.sqlite`.

> [!NOTE]
> See [backup and restore instructions](BACKUPS.md), including stopping the bot and
removing stale live WAL/SHM files safely before a restore. Same-volume copies do
not protect against SSD failure. Older R2 backups keep audit IDs until they expire.

## External outage monitoring

Optionally set `HEARTBEAT_URL` to a Healthchecks.io check or an Uptime Kuma push
monitor hosted **outside optiplex and your home network**. Configure a one-minute
expected interval and a grace period of about three minutes, plus notifications in
that service. The bot sends a bounded HTTPS GET after each usable background
sample while connected to Discord; no metrics are sent. Redirects are refused.
Pausing reports keeps these pings and thermal and memory alerts running. Treat this as a
**bot + sampling + Discord availability check**: a Discord outage also stops pings.
Docker restarts an exited process; marking a running container unhealthy does not
restart it. There is no automatic hung-process watchdog. An independent
host/network check can distinguish a host outage from a Discord-only failure.
The container health check measures a fresh **sampling loop**, independently
of Discord. A Discord outage therefore does not make the working sampler unhealthy;
the external heartbeat remains the combined bot/Discord check described above.

## Live status badge

The first badge at the top of this README comes from `GET /api/badge` on the dashboard,
in the [Shields.io endpoint format](https://shields.io/badges/endpoint-badge), with the
label `optiplex`. It uses the status chip's words, from the same validated snapshot as
`/api/live`:

| Message | Colour | When |
| --- | --- | --- |
| `live · 34.0 °C` | green | Current readings, with the hottest temperature (`live` alone without a sensor). |
| `hot · 82.0 °C` | orange | Current readings at or above the temperature warning level. |
| `stale` | yellow | The last reading is more than three minutes old. |
| `no readings` | grey | The dashboard has no readable export yet. |
| `offline` | grey | The home origin is unreachable: the fallback and the Worker answer it. |

The answer is always HTTP 200, so the badge never turns into a Shields error, and may be
cached for a minute (`Cache-Control: public, max-age=60`). Shields and GitHub's image
proxy keep a badge for several minutes more, so it lags behind the dashboard. Only `GET`
and `HEAD` are accepted. Nothing new is published: it is the state and the hottest
temperature from `/api/live`. To show it elsewhere, use
`https://img.shields.io/endpoint?url=<dashboard origin>/api/badge`. If Cloudflare
challenges the Shields fetcher, let `/api/badge` through in the same WAF skip rule as
`/api/live`. With the failover Worker in front of the dashboard, deploy the Worker again
and rebuild the VPS fallback after upgrading: the Worker only passes paths it knows
([FALLBACK.md](FALLBACK.md#maintenance-and-rollback)).

## Development

The runtime is Node 26 LTS ("Lithium"). The [official Node.js schedule](https://github.com/nodejs/Release/blob/main/schedule.json)
lists its Active LTS start as 28 October 2026, Maintenance LTS start as 20 October 2027
and support end as 30 April 2029; Node 24 entered Maintenance LTS on 20 October 2026.
The images use Debian 13 (trixie), whose [LTS window](https://wiki.debian.org/LTS) runs
to 30 June 2030; Debian 12 (bookworm) LTS ends on 30 June 2028, before Node 26 does.

Local starts need readable host metric paths: set `HOST_PROC_PATH=/proc` and
`TEMP_SENSOR_PATH=/sys/devices/platform/coretemp.0/hwmon` on a Linux host; the CPU clock and
throttle counters then come from `/sys/devices/system/cpu`. In Docker,
`compose.yaml` supplies selected read-only counters; `CORETEMP_HOST_PATH` can override
the host sensor source. Keep the parent `hwmon` directory mounted so changing
`hwmonN` numbering is handled. Tests use fixtures and mocked Discord delivery;
they do not need credentials or send messages.
Local storage defaults to `./data/optiplex.sqlite`; override with an absolute
`DATABASE_FILE`. `HISTORY_FILE` is only the legacy migration source. Compose fixes
both paths on `/app/data`. Data is excluded from Git and the Docker build context.
Run `npm ci --ignore-scripts --engine-strict`, `npm run check`, `npm run lint`,
`npm run format:check` and `npm test` on Node 26.15.0 or newer within the 26.x major.

---

> **AI-assisted development.** This project is developed with AI assistance: code, tests and
documentation are written with AI tools, including Claude (Anthropic) through Claude Code,
working with the maintainer. The maintainer sets the direction and decides what is merged,
and every change runs through the same automated checks in CI (type checking, lint,
formatting and tests). If you find a mistake, please open an issue.
