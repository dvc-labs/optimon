# Security

## Supported versions

Security fixes target the latest release on `main`; the supported version is 0.3.x.

## Reporting a vulnerability

Report a vulnerability privately through GitHub's private vulnerability reporting:
open this repository's **Security** tab and choose **Report a vulnerability**, or use
[this direct link](https://github.com/dvc-labs/optimon/security/advisories/new).
The report stays visible only to you and the repository's maintainers until an
advisory is published.

If you cannot use GitHub, email
[hello@davevancauwenberghe.be](mailto:hello@davevancauwenberghe.be) with the subject
“Optimon security report.” It is the same contact address as in the
[Privacy Policy](docs/PRIVACY_POLICY.md).

Include the affected version or commit, what an attacker could do and how to
reproduce it. Never report a suspected vulnerability in a public issue, pull request
or discussion, and never post bot tokens, host credentials, heartbeat URLs or
detailed exploit instructions in public.

## Credentials and access

- `DISCORD_TOKEN` and optional `HEARTBEAT_URL` are secrets. Store it as a Coolify runtime
  variable. `.env` files are excluded from Git and the Docker build context.
- If a credential is exposed, reset the bot token,
  update Coolify and redeploy. Removing a leaked value from a commit is not revocation.
- Discord IDs are public identifiers. The bot does not require a client secret,
  Administrator permission, privileged Gateway intents or Manage Webhooks permission.
- Startup and scheduled reports use the bot's configured guild and channel.
  The destination is checked before each send. Messages disable automatic mentions.
- All commands require the configured guild. Owner commands additionally require
  an exact match against the optional `ADMIN_ID`; missing configuration denies
  access. Discord roles, Administrator and command overrides cannot bypass this
  check. Owner replies are ephemeral. Forced snapshots go only to the configured
  reporting channel, with a separate global cooldown.
- Owner controls affect this bot's reporting, not the host. There is no shell
  execution, shutdown/restart command, command-selected URL fetch or user-selected file read.
  The optional administrator-configured HTTPS heartbeat sends no metrics, refuses
  redirects and has a five-second timeout. Never share its ping URL publicly.
- Runtime error logs contain selected error identifiers, not raw Discord errors,
  request bodies, authorization headers or request URLs. A blocked-backup log may
  name the artifact by basename and give a recovery action; it omits absolute paths.

## Host metrics

Optional disk capacity uses only a dedicated empty directory bind, read-only,
on the intended root filesystem. The collector verifies that it is a mount point
and empty, then calls `statfs`; it does not open files within that directory,
mount `/`, access block devices or need elevated capabilities. The default Compose
file does not add this mount. Memory/CPU/process detail, pressure stall averages, the CPU
clock and topology ids, thermal throttle counts and boot timestamps are public aggregate host
readings, selected explicitly by the public-data contract. The pressure stall totals since
boot and the per-core throttle counters are not kept or published.
Derived monitoring gaps contain only sample timestamps and durations. Discord
identities, command audit rows, mount paths and connection diagnostics stay private.
The private archive also keeps the bot version, the time of the last clean stop and a log
of delivered alerts (kind, warning or recovery, and time; six weeks, at most 500 entries).
They feed the startup notice and the weekly digest in the report channel and are never
published. Neither needs a new host read or mount.

The private `optiplex` Compose service runs as a non-root user with all Linux capabilities dropped,
no-new-privileges, a read-only root filesystem, bounded CPU/memory/process counts,
and rotating Docker logs. It has no published ports, host networking, host PID
namespace, Docker socket, or mount of the host root filesystem.

It can read four selected `/proc` counters, the three pressure stall files
(`/proc/pressure/cpu`, `/proc/pressure/memory` and `/proc/pressure/io`), the Intel
`coretemp` sensor directory and the CPU directory `/sys/devices/system/cpu` through read-only
bind mounts. These reveal aggregate hardware/usage information; treat the Discord reporting
channel as visible to its members.
On the host the pressure stall files are writable by any user, because a write registers a
PSI trigger. The read-only binds, the non-root user and the dropped capabilities keep the
container from registering one; it only reads them.
The CPU directory bind also exposes files Optimon does not need, such as CPU vulnerability
reports, microcode and idle-state details, and, on the host, root-writable settings such as
the frequency governor. The bind is read-only, so the container cannot change any setting,
and the collector opens only an allowlist of world-readable files per CPU: the current and
hardware clock (`cpufreq/scaling_cur_freq`, `cpuinfo_min_freq`, `cpuinfo_max_freq`), the
topology ids (`topology/core_id`, `physical_package_id`), the thermal throttle counters
(`thermal_throttle/*_throttle_count` and `*_throttle_total_time_ms`) and `online`. Nothing
else from the tree is read, logged or published. Per-file binds would be narrower, but their
number depends on the CPU count, and a missing file would fail the deployment.
Public command responses also expose aggregate metrics in the channel where they
are invoked, and the bot's activity exposes a CPU/RAM/temperature summary. Restrict
command and channel access in Discord if those readings should be private.
The writable local volume at `/app/data` retains all timestamped CPU/RAM/temperature
and memory stall samples indefinitely. Recognized guild slash-command metadata has a default
90-day live retention window, configurable with `AUDIT_RETENTION_DAYS` (`0` keeps all).
Audit records
include interaction, user, guild and channel IDs, command name, start/completion
times, duration and outcome; **no arguments, message contents or credentials**.
Denied and failed commands are recorded too. `/audit` requires the exact `ADMIN_ID`
and replies privately. Limit who can read the volume, backups and Discord channel.

The image creates the data directory with mode 0700; databases, backups and
quarantined files use mode 0600. SQLite uses WAL, full synchronous commits, a
250 ms busy timeout, versioned transactional schema creation and transactional,
idempotent legacy migration. Keep the database on local storage, not a network
share, with one bot writer. The failed-write retry buffer is bounded to 1440 readings.
No metric rows are
automatically deleted. A read-only worker executes aggregate history queries in
WAL read transactions, with a bounded 60-second cache and a 10-second request
deadline; it receives no bot token. Timed-out workers are terminated before a
replacement is allowed to start.
There is no RAM history or JSON writer; a bounded read-only importer still reads the
legacy JSON history for skipped upgrades.

Corrupt databases/legacy files are quarantined without logging their contents, then
monitoring starts with a fresh archive and a visible recovery warning. This does
not repair or recover the corrupt data. Unsupported schemas and unreadable/unsafe
paths stop startup. Runtime save/audit failures are logged safely and exposed in
diagnostics. Extended storage failure may lose new readings or audit records;
exhausting the bounded sample retry buffer increments a visible drop counter.

Use `npm run backup` to create a consistent standalone SQLite snapshot, validated
before promotion and retaining
one verified previous generation. See [BACKUPS.md](BACKUPS.md) for offline restore.
Back up externally before moving servers; a raw copy of the live main file can miss
committed WAL data. Volumes are not backups. Protect backup access and retain them
according to your own privacy needs. The writer enables `PRAGMA secure_delete=ON`
before future audit deletions, so deleted table cells and freed pages are zeroed.
In WAL mode, those scrubbed pages reach the main file when checkpointed. This does
not retroactively scrub leftovers from earlier deletes. Older WAL frames, backup
copies and filesystem snapshots can retain prior IDs; retention is not a claim of
secure erasure from SSD media or every historical copy.
Command cooldowns, reporting pauses, thermal,
memory and disk alert state and process counters remain temporary process state.
Dependencies and bot code must still be trusted: read-only mounts and containers
do not make arbitrary code safe. Missing readings are shown as unavailable.

Keep the host, Docker, base image and dependencies updated. Review Dependabot PRs
and rebuild/redeploy to pick up image updates. This process is a monitor, not a
firewall, intrusion detector, outage-alert guarantee or replacement for backups.

## Public dashboard boundary

The bot exports explicitly selected host metrics to a separate local Docker volume.
Live JSON and bounded aggregate history are atomic, regenerable projections, not
archive backups. The dashboard mounts this volume read-only and never mounts the
private SQLite/audit volume, host counters, Docker socket or bot secrets. It has a
separate Docker network, non-root user, read-only root filesystem, resource caps
and no added capabilities. The public image excludes Discord dependencies and
private storage/configuration modules. Public requests cannot execute commands,
query SQLite, change settings or access arbitrary paths. Both sides reconstruct
the public data contract instead of spreading internal objects or forwarding
unknown JSON properties. Oversized, symlinked or invalid exports are refused.

The public endpoint intentionally exposes performance readings, history and static
hardware details, including monitoring coverage per calendar day for the last 90
days. That calendar shows on which days the machine was off or unmonitored, for
example during a holiday; the maintainer accepted this, as the hatched gaps in the
public charts already suggested it. It omits user/Discord IDs, audit records, addresses and secrets.
Unknown sensor labels are omitted too. `/api/badge`, the README's status badge, is
a subset of `/api/live`: the state and the hottest temperature. Shields.io fetches it,
about once per cache window, to draw the badge, so that third party sees this public
answer; GitHub's image proxy stands between it and README visitors. A process-local
validated cache limits file reads; data becomes visibly stale after three minutes and unavailable at a cold
start without an export. Browser requests are same-origin with no cookies,
tracking or persistent visitor storage. Cloudflare processes network metadata as
the delivery provider. Search noindex is a preference, not authentication.

Compose serves verified origin HTTPS only on host loopback. Keep Coolify's public
proxy/domain routing off for this resource and keep router/UFW inbound ports closed.
Host-installed cloudflared provides the outbound tunnel. Its private token uses a
root-owned file and systemd credentials; it receives only the public Origin CA
roots, not the origin private key. Keep hostname/CA validation enabled. Certificate
issuance, renewal and Cloudflare configuration are operator actions outside this
repository. The dashboard process health check does not establish host health or
automatically restart a hung process. Neither the home IP nor a Tailscale address
belongs in dashboard DNS. A public web service still adds an application attack
surface; isolation reduces impact rather than making it risk-free.

## Optional public fallback

The separate VPS resource in `compose.fallback.yaml` has no private database,
metrics export, host mounts or bot environment. It uses the same public fonts and
styles and exposes unavailable metrics as 503 JSON with `data: null`, and an
`offline` status badge. When neither origin answers, the Worker gives the same badge. It never
samples the VPS as if it were optiplex, replicates an audit record or generates
zero-valued measurements during an outage.

When the VPS already uses host Apache for HTTPS, the opt-in
`compose.fallback.apache.yaml` publishes only `127.0.0.1:18080` for its reverse
proxy. Keep Coolify Domains empty for that mode and retain verified public-origin
HTTPS on Apache. Host certificates and private keys are never mounted into the
fallback container. The default Coolify-proxy Compose mode has no host publication.

An optional Worker Route sits in front of the existing home Tunnel CNAME. Its
primary and fallback HTTPS origins are fixed operator configuration, not URLs
chosen by visitors. Requests are limited to GET/HEAD and public paths, have bounded
header/body deadlines and a 1 MiB response limit, do not follow upstream redirects and
strip visitor Cookie/Authorization and response Set-Cookie headers. No per-request
metrics storage, request logging or runtime secrets are added. An origin marker
distinguishes normal cold-start API responses from tunnel failures; it is not an
authentication mechanism. Both origins must remain trusted.

Fallback HTML and API responses are not cached. A fallback API response cannot
make old readings fresh; recovery requires the normal freshness state and schema.
Previously loaded historical graphs can remain in the browser with an explicit
outage notice. A new visitor cannot load the archive while the home host is off.
If both origins or the Worker are unavailable, the fallback is not an availability
guarantee. See [FALLBACK.md](FALLBACK.md) for separate deployment, tests and rollback.
