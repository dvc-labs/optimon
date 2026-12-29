# Changelog

All notable changes to Optimon are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). [RELEASING.md](RELEASING.md)
describes how a version is released.

Dates are when the version was merged into `main`, which deploys it. The v0.3.1 and
v0.3.2 tags and GitHub releases were created later, on 2026-12-28.

## [Unreleased]

### Added

- Terms of Service and Privacy Policy for the Discord bot and the public dashboard
  ([#23]).
- This changelog and a release procedure ([RELEASING.md](RELEASING.md)).
- Issue forms for bugs and feature requests that send security reports to private
  vulnerability reporting and privacy requests to the Privacy Policy, and a pull
  request template.
- Thermal and disk alerts carry one line of plain text, so push notifications and
  previews say what happened. The optional `ALERT_ROLE_ID` lets warnings mention one
  role; recoveries, startup notices and scheduled reports mention nobody, and the
  server's @everyone role is refused.
- The bot checks the report channel's permissions at startup, after a failed post and
  for `/diagnostics`, which names any permission that is missing.
- A status chip in the masthead of the dashboard and the fallback page names the state
  in words as well as colour: Live or Hot with the hottest temperature, Stale,
  Reconnecting, Unreachable, No readings or Loading. The tab title follows it, for
  example "34.0 °C · All quiet · optimon", and the masthead stays in view while
  scrolling.
- The dashboard keeps the chosen period and metric in the URL fragment, for example
  `#7d/temperature`, so a reload keeps the view and a link can be shared. The fragment
  never reaches the server.
- The CPU, memory and temperature rows draw the last hour as a sparkline, with gaps
  hatched and the temperature warning level dashed, and a text alternative that gives
  the average, peak and gaps.
- Wide screens, from 1280 px at the default text size, get a wider page, a sparkline
  column in each reading row and a three-column lower part. Running text keeps its
  measure.
- A 1024×1024 PNG of the optimon logo, the ring and teal dot from the favicon, served as
  the Apple touch icon of the dashboard and the fallback page. The social card shows the
  logo beside the word optimon, and both pages describe it in `og:image:alt`. Their
  sources are `scripts/icon.html` and `scripts/og-card.html`.
- Memory alerts in the report channel: three background readings in a row at 90% or more
  memory in use post a warning, and three at 80% or below a recovery. Memory in use comes
  from `MemAvailable`, as on the dashboard. The notice shows memory, swap and
  unreclaimable kernel slab, and needs no setting or new mount. `/stats` turns amber and
  says why at 90%, and `/diagnostics` shows the levels and counts failed memory posts.
- Pressure stall information (PSI) for CPU, memory and I/O: the share of time some or
  all running tasks waited, over 10 seconds, 1 minute and 5 minutes. Three new read-only
  binds of `/proc/pressure/cpu`, `/proc/pressure/memory` and `/proc/pressure/io` supply
  it, in `compose.yaml` and `compose.disk.yaml` alike; a host without these files now
  fails the deployment instead of starting without them. `/stats` shows the one-minute
  averages, `/diagnostics` all three, and the dashboard a table under "More host detail",
  which on wide screens shows its three tables side by side.
  The public export gains these averages, not the totals since boot, and never the
  meaningless system-wide CPU "all" figure.
- Memory alerts also warn when every running task waited for memory 5% or more of the
  last minute, three readings in a row, even below 90% in use; recovery then also needs
  that stall at 1% or below. The dashboard says "Memory is stalling work." from the same
  5%.
- Memory stall history: every reading archives memory "some" over 10 seconds, the share
  of time at least one task waited for memory. `/history` and `/compare` show it, and
  the dashboard has a Memory stall row with the last hour, a Memory stall chart metric
  (`#7d/memoryStall`) and a table column. The public history export gains this series
  and the time of its first reading. Readings from before it was archived have none, and
  charts show that time as not recorded yet, not as a gap or a zero.
- CPU clock and thermal throttling, from a new read-only bind of the host's
  `/sys/devices/system/cpu` at `/host-metrics/cpu`, in `compose.yaml` and
  `compose.disk.yaml` alike. The bot reads only an allowlist of files in it: each CPU's
  `scaling_cur_freq`, the hardware range, the topology ids and the kernel's thermal throttle
  counters. `/stats` shows the average clock and the hardware range, each CPU's clock beside
  its busy share, and the throttle events since boot and in the last hour. The dashboard's CPU
  detail shows the same, with each CPU beside the temperature of its own physical core,
  matched through the topology, and the CPU row says "throttled lately" when the CPU
  throttled in the last hour. A virtual machine or a CPU without these files gets "not
  reported", never zero. The public export gains the clock, the topology ids and the
  throttle counts, not the per-core counters. The path has no setting; the image has an
  empty placeholder for it.
- Throttle alerts in the report channel: the first new thermal throttle event between two
  readings posts a warning at once, and 30 minutes without a new one a recovery, so one
  episode posts one warning however often the CPU throttles within it. The notice names the
  events, the hottest sensor and the clock, and says to check the airflow, as Optimon cannot
  read the fan speed. `THERMAL_ALERTS_ENABLED` covers them, and `/diagnostics` shows their
  state and counts failed throttle posts.
- The startup notice says how the previous monitor ended. An orderly shutdown writes a
  clean-stop marker with the version into the archive, and the next start reads and removes
  it: a clean stop on another version gives "Updated to v…" (or "Rolled back to v…"), one on
  the same version reads as a restart or a redeploy, and no marker after a tracked run says
  the previous monitor did not stop cleanly (stopped forcibly, crashed, out of memory or a
  power loss). A stop after a fatal error writes no marker. The marker and the version are
  rows in the existing `metadata` table: no schema change, and nothing new is published.
- A weekly digest in the report channel every Monday at 09:00 in the bot's time zone: last
  week against the week before, with each metric's graph, average and peak, monitoring
  coverage and gaps, the warnings that fired by kind, and the hottest CPU temperature in
  readings at 80% CPU or more against the four weeks before, an early sign of dust or a
  tiring fan. It runs in the read-only query worker, is posted once per week even across
  restarts, goes out within a day when the bot was down at 09:00, retries a failed post
  after 15 minutes and is skipped by a `/pause` that covers 09:00. The bot now logs each
  delivered alert (kind, warning or recovery, time) for six weeks in the archive's metadata
  for it. It needs no setting. The owner command `/digest` previews last week's digest
  privately, `/about` and `/help` give the next one, and `/diagnostics` counts failed
  digest posts.
- A day-by-day monitoring coverage calendar. The dashboard shows the last 90 days under
  Monitoring availability, one square per day in four bands (99% or more, 50% to 99%,
  under 50%, no readings) and an outline for days before the archive began, which are
  "not recorded yet", never 0%. A summary sentence, a legend in words, the exact
  percentage on hover, tap or with the arrow keys, and a table of every day carry the same
  information without colour. `/outages` gains a strip of the last 30 days in the same
  bands, and its picker description and `/help` mention it. Days are the bot's calendar
  days (Europe/Brussels), computed in the read-only worker with the same coverage rules as
  the 7- and 30-day figures, so a gap across midnight is split between its days and
  daylight saving days count 23 or 25 hours. The public history export gains these 90 days
  (about 4 KB), which shows on which days the machine was off. The dashboard preview has
  64 days of sample history.
- A live status badge for the README: `GET /api/badge` on the dashboard answers in the
  Shields.io endpoint format with the label "optiplex" and the status chip's words: "live ·
  34.0 °C" (green), "hot · 82.0 °C" (orange), "stale" (yellow) or "no readings" (grey).
  The fallback answers "offline" (grey), and so does the Worker when neither origin
  answers, so the badge never breaks. It may be cached for a minute and publishes nothing
  beyond `/api/live`.

### Changed

- The runtime is Node.js 26 LTS: images use `node:26.15.1-trixie-slim` (Debian 13),
  and `engines` requires `>=26.15.0 <27`. npm dependencies are at their newest
  versions, including discord.js 14.29.0. The dashboard health check sends no TLS
  server name for an IP-literal `DASHBOARD_PUBLIC_URL`, which Node 26 rejects. The
  on-disk archive is unchanged, so rolling back to the Node 24 image keeps the data
  ([#44]).
- Scheduled Discord snapshots default to every 60 minutes instead of 30. Background
  sampling, history, alerts and the dashboard are unaffected ([#17]).
- Discord embeds use the dashboard's names, number formats and colours, drop the
  "Optimon ·" title prefix and read better on phones. `/diagnostics` counts failed
  channel posts once, by kind.
- Owner-only commands are registered only when `ADMIN_ID` is set. The `/history` and
  `/compare` option is called `window` instead of `hours`.
- Every slash command gets an answer: a private "Still starting" reply before setup
  finishes, and a private reason when a command fails, whose public reply is removed.
  `/about`, `/ping` and `/help` reply privately, and the cooldown applies per person
  and per command.
- SECURITY.md names private vulnerability reporting and a contact address instead of
  an unspecified private route.
- The README documents `CLIENT_ID`, `DASHBOARD_TLS_HOST_PATH`, `CORETEMP_HOST_PATH` and
  `DISK_HOST_PATH`, and `.env.example` lists `CORETEMP_HOST_PATH`.
- Tests use obvious fake Discord IDs and documentation IP addresses, and a test keeps
  real ones out of the repository.
- Routine Dependabot updates for the Node 24 image, TypeScript, `@types/node`, oxlint,
  oxlint-tsgolint, Prettier and actions/setup-node ([#24], [#26], [#34], [#35], [#36],
  [#37], [#38], [#39], [#41], [#42]).
- Every number and date on the dashboard uses one en-GB style, whatever the browser
  language: temperatures and percentages with one decimal (0% and 100% without), load
  with two decimals, MiB below 1 GiB and GiB above, thousands separators and real
  plurals. The page says "readings" and "logical CPUs".
- The history chart counts a gap from 3.5 minutes without readings, as the
  availability summary does, instead of 2.5 minutes. Gap hatching has at least 3:1
  contrast, and arrow keys in the chart say when a step jumps over a gap.
- The memory line of `/vibe` starts at the 90% of the memory alert instead of 85%.
- The `/stats` picker description and `/help` mention pressure stall.
- The archive gains a `memoryStall` column that may be empty. The bot adds it on start in
  the same transaction as the rest of the schema; `user_version` stays 1, so an older
  image still opens, reads and writes the archive after a rollback. Backup verification
  range-checks the column when it exists and still accepts backups without it. The
  `/history` picker description and `/help` mention memory stall.
- The dashboard's per-CPU table names its rows "CPU N" instead of "Core N": a logical CPU is
  not a physical core on every machine. It has column headings, and a dash for a busy share
  that was not reported, as in the pressure stall table.
- The `ALERT_ROLE_ID` row in the README says that every warning mentions the role, not only
  thermal and disk warnings.
- The temperature bar on the dashboard spans 0–100 °C instead of ending at the warning
  level, and a small orange mark shows the warning level on it. The bar is labelled with
  its range and gives the temperature as its value text instead of a share of the
  warning level, and the text beside it says what the mark is.
- The favicon and the new icon use the black background of the dashboard instead of
  dark grey.
- The Privacy Policy, effective 29 December 2026, names the new readings (CPU clock and
  throttling, pressure stall, the day-by-day coverage), the weekly digest and its alert
  log, and the status badge that Shields.io fetches.

### Removed

- Two unused preview images from `.github/`. Nothing referenced them, and the
  dashboard preview showed v0.3.0.
- The `CLIENT_ID` alias for `APPLICATION_ID` and the `STATS_INTERVAL_MINUTES` setting.
  Snapshot posts run every 60 minutes. Both variables are ignored if they are still set,
  and Coolify stops listing them once the Compose files no longer pass them.
- The separate "Recent trends" section of the dashboard. The sparklines in the reading
  rows replace it, and the phone page is about 500 px shorter.

### Fixed

- Dashboard focus and layout: the period and metric buttons keep their whole focus
  ring, seven periods fit a 320 px screen, only column headers stick in the data table,
  the masthead link, disclosures and the dialog's Close button are 44 px touch targets,
  the skip link targets the main content, and Windows contrast themes keep the pressed
  choice, the bars and the chart lines visible.
- A missing reading shows a dash without a bar instead of a bar that announces 0%. Hot
  CPU, memory and sensor readings are named in words as well as colour, and an
  unreachable machine no longer shows the uptimes of its last reading.
- The privacy dialogs on the dashboard and the fallback page close only from their
  backdrop, not on a click in their padding or a text selection that ends there.
- The fallback page keeps focus on "Check again" while it checks, and its status line
  announces only changes instead of repeating itself after every check.
- Keyboard users can reach and scroll the chart data table on the dashboard; its scroll
  box is focusable and named after the table's caption.

### Security

- ws 8.23.1 fixes GHSA-37g9-w4hg-h9qr, a denial-of-service issue in the WebSocket
  client used for the Discord gateway ([#33]).
- undici 6.29.2 and ws 8.23.4 fix further high-severity advisories in the Discord REST
  and gateway clients ([#44]).

## [0.3.2] - 2026-10-26

### Added

- Monitoring runs independently of Discord. Sampling, SQLite writes and public exports
  start before the Discord login. The first login and command registration retry with
  backoff, and reports and alerts are sent only while Discord is ready ([#16]).
- `/outages` and 7- and 30-day monitoring coverage in `/uptime` and on the dashboard,
  derived from the existing sample archive without a schema change. Each sample
  covers up to 90 seconds, so normal collection time and scheduler drift do not count
  as missing time ([#16]).
- Live per-core CPU, I/O wait, steal, runnable tasks, boot time and a RAM breakdown
  ([#16]).
- Optional root filesystem capacity and sustained disk-space alerts through
  `compose.disk.yaml` and an empty, read-only bind mount ([#16]).
- A contextual startup embed that can suggest a reboot or a monitor restart since the
  last archived reading ([#16]).
- An optional VPS fallback for the dashboard at the same public address, behind a
  Cloudflare Worker route, for Coolify's proxy or an existing Apache server
  ([FALLBACK.md](FALLBACK.md), [#12], [#15]).
- README badges and a note on AI-assisted development ([#14]).

### Changed

- `/diagnostics` reports resources, storage, report delivery, dashboard export health
  and the Discord session ([#16]).
- The bot's container health check measures a fresh sampling loop, so a Discord
  outage does not make a working sampler unhealthy ([#16]).
- An already-open dashboard shows **Reconnecting…** after a failed poll and hides
  current readings after two, while loaded graphs stay visible as history ([#12]).
- SECURITY.md documents the public dashboard deployment boundary again ([#11]).

## [0.3.1] - 2026-10-25

### Changed

- The project is renamed from Optiplex to Optimon: embeds, the About text, the
  dashboard page and social card, the package name and the documentation ([#10]).
  `optiplex` stays the name of the monitored machine, so the host name, the
  `optiplex` Compose service, the `optiplex.sqlite` database and backup files and the
  `/etc/optiplex-dashboard/tls` host path are unchanged and a running deployment keeps
  working.
- The supported version in SECURITY.md is 0.3.x.

## [0.3.0] - 2026-10-25

Versions 0.2.0 to 0.2.3 were developed in [#5] to [#8] and are part of this release;
they have no tags of their own.

### Added

- A public web dashboard with live readings, 1-hour to 365-day and all-time charts,
  light and dark themes, self-hosted fonts and social previews. It runs in a separate
  container that reads only an explicit metrics export, with no Discord secrets or
  private database, and serves origin HTTPS on host loopback behind a Cloudflare
  Tunnel ([#9]).
- `/stats`, `/uptime`, `/history`, `/compare`, `/ping`, `/vibe` and `/help` ([#5],
  [#7]).
- Owner controls limited to the configured server and `ADMIN_ID`, with private
  replies: `/diagnostics`, `/snapshot`, `/pause`, `/resume` and `/audit` ([#5], [#7]).
- A live Discord activity with temperature, CPU and RAM use, swap usage, and
  sustained-temperature warnings with recovery notices ([#5]).
- Metric history in SQLite (WAL), kept indefinitely and restored after restarts, with
  a one-time import of the earlier JSON history ([#6], [#7]).
- Command audit records without arguments, with a 90-day default retention
  (`AUDIT_RETENTION_DAYS`) and secure deletion ([#7], [#8]).
- An optional `HEARTBEAT_URL` for an external uptime monitor ([#7]).
- `npm run backup`: validated SQLite snapshots with one verified previous generation
  ([BACKUPS.md](BACKUPS.md), [#8]).
- History queries in a bounded read-only worker with a 60-second cache and a
  10-second deadline ([#8]).

### Changed

- Shorter slash command names; the earlier command groups are removed ([#5]).
- Scheduled snapshots default to every 30 minutes instead of 15 ([#8]).

## [0.1.0] - 2026-10-23

### Added

- The first release, as Optiplex: a Discord bot for the optiplex home server ([#1]).
- A startup embed when the bot connects, and host snapshots every 15 minutes with host
  and bot uptime, CPU usage, memory, load averages and CPU package and core
  temperatures.
- `/about` with the bot version, features and uptime.
- A non-root Docker image and a Compose file with bounded resources and read-only host
  metric mounts.

[Unreleased]: https://github.com/dvc-labs/optimon/compare/v0.3.2...HEAD
[0.3.2]: https://github.com/dvc-labs/optimon/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/dvc-labs/optimon/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/dvc-labs/optimon/compare/v0.1.0...v0.3.0
[0.1.0]: https://github.com/dvc-labs/optimon/releases/tag/v0.1.0
[#1]: https://github.com/dvc-labs/optimon/pull/1
[#5]: https://github.com/dvc-labs/optimon/pull/5
[#6]: https://github.com/dvc-labs/optimon/pull/6
[#7]: https://github.com/dvc-labs/optimon/pull/7
[#8]: https://github.com/dvc-labs/optimon/pull/8
[#9]: https://github.com/dvc-labs/optimon/pull/9
[#10]: https://github.com/dvc-labs/optimon/pull/10
[#11]: https://github.com/dvc-labs/optimon/pull/11
[#12]: https://github.com/dvc-labs/optimon/pull/12
[#14]: https://github.com/dvc-labs/optimon/pull/14
[#15]: https://github.com/dvc-labs/optimon/pull/15
[#16]: https://github.com/dvc-labs/optimon/pull/16
[#17]: https://github.com/dvc-labs/optimon/pull/17
[#23]: https://github.com/dvc-labs/optimon/pull/23
[#24]: https://github.com/dvc-labs/optimon/pull/24
[#26]: https://github.com/dvc-labs/optimon/pull/26
[#33]: https://github.com/dvc-labs/optimon/pull/33
[#34]: https://github.com/dvc-labs/optimon/pull/34
[#35]: https://github.com/dvc-labs/optimon/pull/35
[#36]: https://github.com/dvc-labs/optimon/pull/36
[#37]: https://github.com/dvc-labs/optimon/pull/37
[#38]: https://github.com/dvc-labs/optimon/pull/38
[#39]: https://github.com/dvc-labs/optimon/pull/39
[#41]: https://github.com/dvc-labs/optimon/pull/41
[#42]: https://github.com/dvc-labs/optimon/pull/42
[#44]: https://github.com/dvc-labs/optimon/pull/44
