import { EmbedBuilder, escapeMarkdown } from 'discord.js';
import type { Config } from './config.js';
import type {
  Pressure,
  PressureAverages,
  Snapshot,
  Temperature,
  ThrottleCounters,
  ThrottleRecent,
} from './metrics.js';
import type { ReportStatus } from './controls.js';
import { POST_KINDS } from './controls.js';
import {
  MEMORY_STALL_GRAPH_MAX,
  QUERY_CACHE_MS,
  type HistorySummary,
  type MetricSummary,
} from './history.js';
import type { TelemetryStatus } from './telemetry.js';
import type { CommandAudit } from './telemetry.js';
import type { HistoryComparison } from './history-query.js';
import type { ExternalHeartbeatStatus } from './heartbeat.js';
import type { ExportStatus } from './dashboard-publisher.js';
import type { ConnectionStatus } from './discord-connection.js';
import type { ChannelAccess } from './reporter.js';
import { JOB_NOTICE_MIN_MS, type Job } from './jobs.js';
import { ALERT_KINDS, type AlertKind } from './alert-log.js';
import {
  GAP_THRESHOLD_MS,
  type Coverage,
  type StartupContext,
  type AvailabilityWindow,
  type DailyCoverage,
  type MonitoringAvailability,
} from './availability.js';
import {
  LOAD_CPU_PERCENT,
  LOAD_MIN_READINGS,
  isoWeek,
  nextDigestAt,
  type AlertCounts,
  type DigestWeek,
  type LoadTemperature,
  type WeeklyDigest,
} from './digest.js';
import {
  CPU_RECOVER_PERCENT,
  CPU_RECOVER_SAMPLES,
  CPU_WARN_PERCENT,
  CPU_WARN_SAMPLES,
  MEMORY_CRITICAL_BYTES,
  MEMORY_CRITICAL_RECOVER_BYTES,
  MEMORY_CRITICAL_SAMPLES,
  THERMAL_WARN_C,
  THERMAL_RECOVER_C,
  DISK_WARN_PERCENT,
  DISK_RECOVER_PERCENT,
  MEMORY_WARN_PERCENT,
  MEMORY_RECOVER_PERCENT,
  MEMORY_SAMPLES,
  MEMORY_STALL_WARN_PERCENT,
  MEMORY_STALL_RECOVER_PERCENT,
  memoryStall,
  memoryWarnings,
  THROTTLE_QUIET_MINUTES,
  type ThermalEvent,
  type ThrottleEpisode,
} from './monitoring.js';
import {
  capitalise,
  COVERAGE_LEVELS,
  coverageLevel,
  everyMinutes,
  formatCount,
  formatDay,
  formatDelta,
  formatDuration,
  formatFrequency,
  formatLoad,
  formatPercent,
  formatSize,
  formatSpan,
  formatTemperature,
  NBSP,
  plural,
  timestamp,
  when,
  type CoverageLevel,
} from './format.js';
import {
  LABELS,
  READING,
  STATES,
  STATUS_COLORS,
  sensorName,
  shortSensorName,
  unavailableLabels,
} from './glossary.js';
import { VERSION } from './version.js';

export { STATUS_COLORS } from './glossary.js';
export const BRAND_COLOR = STATUS_COLORS.brand;
export const FOOTER = `Optimon · v${VERSION} · dvc.labs`;
/** Discord's per-field value limit. */
const FIELD_LIMIT = 1024;
const GAP_MINUTES = `${GAP_THRESHOLD_MS / 60_000}${NBSP}minutes`;
const list = new Intl.ListFormat('en-GB', { style: 'long', type: 'conjunction' });

/**
 * The shared embed: one colour, title, footer and timestamp. Branding lives in the footer (and
 * the bot's own name on the message), so titles carry no "Optimon ·" prefix and no author line.
 */
export function baseEmbed(
  title: string,
  date = new Date(),
  color: number = STATUS_COLORS.brand,
): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setFooter({ text: FOOTER })
    .setTimestamp(date);
}

/** An uptime: a fresh process reads "under a minute", never "none". */
function span(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return STATES.notReported;
  return seconds < 60 ? 'under a minute' : formatSpan(seconds * 1000);
}
function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? STATES.notReported : formatPercent(value);
}
function missingText(ms: number): string {
  if (ms <= 0) return 'nothing missing';
  if (ms < 60_000) return 'under a minute missing';
  return `about ${formatSpan(ms)} missing`;
}
function windowPhrase(minutes: number): string {
  if (minutes >= 10080) return plural(minutes / 1440, 'day');
  return minutes === 60 ? 'hour' : plural(minutes / 60, 'hour');
}
function hottestSensor(snapshot: Snapshot): Temperature | null {
  let best: Temperature | null = null;
  for (const sensor of snapshot.temperatures)
    if (!best || sensor.celsius > best.celsius) best = sensor;
  return best;
}
function hottestText(sensor: Temperature | null): string {
  return sensor
    ? `${formatTemperature(sensor.celsius)} · ${shortSensorName(sensor.label)}`
    : STATES.notReported;
}
/** "1.0 GiB of 8.0 GiB used · 7.0 GiB available", optionally with the percentage after "used". */
function memoryLine(memory: Snapshot['memory'], withPercent = false): string {
  if (!memory) return STATES.notReported;
  const share = withPercent ? ` (${formatPercent(memory.percent)})` : '';
  return `${formatSize(memory.used)} of ${formatSize(memory.total)} used${share} · ${formatSize(memory.available)} available`;
}
function swapLine(swap: Snapshot['swap']): string {
  if (!swap) return STATES.notReported;
  return swap.total === 0
    ? `${STATES.off} (no swap space)`
    : `${formatSize(swap.used)} of ${formatSize(swap.total)} used (${formatPercent(swap.percent)})`;
}
/** "three readings in a row" or "three background readings in a row": a sustained alert's streak. */
const SMALL_NUMBERS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
];
function inARow(samples: number, kind = ''): string {
  const count = SMALL_NUMBERS[samples] ?? formatCount(samples);
  return `${count} ${kind ? `${kind} ` : ''}readings in a row`;
}
const MEMORY_STREAK = inARow(MEMORY_SAMPLES);
/** What keeps running during a report pause, from the configuration. */
function continuing(config: Config): string[] {
  return [
    config.thermalAlerts ? 'thermal alerts' : null,
    'memory alerts',
    'CPU alerts',
    config.diskAlerts && config.diskPath ? 'disk alerts' : null,
    config.heartbeatUrl ? 'the external heartbeat' : null,
  ].filter((value) => value !== null);
}
/** "Sampling, thermal alerts, memory alerts and CPU alerts continue". Memory and CPU alerts always run. */
function keepsRunning(config: Config): string {
  return `${list.format(['Sampling', ...continuing(config)])} continue`;
}
function schedule(config: Config, pausedUntil: number | null | undefined): string {
  return pausedUntil
    ? `Paused until ${when(pausedUntil)}`
    : capitalise(everyMinutes(config.intervalMinutes));
}

export function aboutEmbed(config: Config, reports?: ReportStatus): EmbedBuilder {
  const embed = baseEmbed('About Optimon')
    .setDescription(
      `A small companion for **${config.hostName}**: keeping an eye on the home lab, one temperature reading at a time.`,
    )
    .addFields(
      { name: 'Version', value: `v${VERSION}`, inline: true },
      { name: 'Monitoring', value: config.hostName, inline: true },
      { name: LABELS.monitorUptime, value: span(process.uptime()), inline: true },
      {
        name: 'Features',
        value:
          'Live readings · Swap · Uptime · Monitoring gaps · History · Comparisons · Alerts · Weekly digest · Server moods\nTry `/help`.',
      },
      {
        name: 'Scheduled reports',
        value: reports?.pausedUntil
          ? schedule(config, reports.pausedUntil)
          : `${schedule(config, null)} in <#${config.channelId}>`,
      },
      {
        name: 'Weekly digest',
        value: `Last week against the week before, on Monday mornings. Next: ${when(nextDigestAt(Date.now()))}`,
      },
      { name: 'Source', value: '[dvc-labs/optimon](https://github.com/dvc-labs/optimon)' },
    );
  if (config.dashboardUrl)
    embed.addFields({
      name: 'Dashboard',
      value: `[Live readings and history](${config.dashboardUrl}/)`,
    });
  return embed;
}

/**
 * Readings archived this long after a recorded clean stop mean another process wrote to the
 * archive after it (an older image after a rollback, for example), so the marker is stale.
 */
const STALE_STOP_MS = 5 * 60_000;
type VersionChange = 'updated' | 'rolled back' | 'changed';
interface PreviousRunView {
  version: string;
  change: VersionChange | null;
  cleanStopAt: number | null;
}
/** Whether `to` is newer or older than `from`, comparing x.y.z numerically. */
function versionChange(from: string, to: string): VersionChange | null {
  if (from === to) return null;
  const parse = (version: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);
  const a = parse(from);
  const b = parse(to);
  if (!a || !b) return 'changed';
  const index = a.findIndex((part, i) => part !== b[i]);
  if (index < 0) return 'changed';
  return b[index]! > a[index]! ? 'updated' : 'rolled back';
}
/** How the previous run ended, or null when the archive cannot say (or the marker is stale). */
function previousRun(context: StartupContext): PreviousRunView | null {
  const previous = context.previous;
  if (!previous || previous.version === null || context.previousAt === null) return null;
  if (previous.cleanStopAt !== null && context.previousAt > previous.cleanStopAt + STALE_STOP_MS)
    return null;
  return {
    version: previous.version,
    change: versionChange(previous.version, VERSION),
    cleanStopAt: previous.cleanStopAt,
  };
}

function startupTitle(context: StartupContext | null): string {
  if (context?.previousAt === null || context?.previousAt === undefined) return 'Optimon is online';
  const change = previousRun(context)?.change;
  if (change === 'updated') return `Updated to v${VERSION}`;
  if (change === 'rolled back') return `Rolled back to v${VERSION}`;
  if (change === 'changed') return `Now running v${VERSION}`;
  return context.firstAt - context.previousAt > GAP_THRESHOLD_MS
    ? 'Monitoring resumed'
    : 'Monitor restarted';
}

/** Package sensors first, then cores in numeric order, as on the dashboard. */
function sortedSensors(temperatures: readonly Temperature[]): Temperature[] {
  return [...temperatures].sort(
    (a, b) =>
      Number(b.label.startsWith('Package')) - Number(a.label.startsWith('Package')) ||
      a.label.localeCompare(b.label, 'en', { numeric: true }),
  );
}

interface Column {
  /**
   * One heading per cell (the first over the left-aligned names, the rest right-aligned over
   * their values), or a single heading that spans the whole column.
   */
  headings: readonly string[];
  rows: (readonly string[])[];
}
/** A fixed-width column: left-aligned names, right-aligned values, each under its heading. */
function columnCell(column: Column, index: number): string {
  const spanning = column.headings.length === 1;
  const cells = Math.max(column.headings.length, ...column.rows.map((row) => row.length));
  const widths = Array.from({ length: cells }, (_, cell) =>
    Math.max(
      spanning ? 0 : (column.headings[cell]?.length ?? 0),
      ...column.rows.map((row) => row[cell]?.length ?? 0),
    ),
  );
  // One space after the name, two between values.
  const line = (row: readonly string[]) =>
    row
      .map((cell, i) => (i ? cell.padStart(widths[i]!) : cell.padEnd(widths[i]!)))
      .reduce((text, cell, i) => (i ? `${text}${i === 1 ? ' ' : '  '}${cell}` : cell), '');
  const width = Math.max(
    spanning ? column.headings[0]!.length : 0,
    line(widths.map((value) => ''.padEnd(value))).length,
  );
  if (index < 0) return (spanning ? column.headings[0]! : line(column.headings)).padEnd(width);
  const row = column.rows[index];
  return (row ? line(row) : '').padEnd(width);
}

type PressureRow = readonly [string, Pressure | null, 'some' | 'full'];
/** The rows Discord and the dashboard show: system-wide CPU has no meaningful "all" figure. */
function pressureRows(snapshot: Snapshot): PressureRow[] {
  const set = snapshot.pressure;
  return [
    ['CPU some', set?.cpu ?? null, 'some'],
    ['Memory some', set?.memory ?? null, 'some'],
    ['Memory all', set?.memory ?? null, 'full'],
    ['I/O some', set?.io ?? null, 'some'],
    ['I/O all', set?.io ?? null, 'full'],
  ];
}
/** An aligned table of pressure stall averages, one row per resource and kind. */
function pressureTable(snapshot: Snapshot, averages: (keyof PressureAverages)[]): string {
  const headings: Record<keyof PressureAverages, string> = {
    avg10: '10 s',
    avg60: '1 min',
    avg300: '5 min',
  };
  const rows = pressureRows(snapshot).map(([name, pressure, kind]) => [
    name,
    ...averages.map((key) => {
      const value = pressure?.[kind]?.[key];
      return value === undefined ? '–' : formatPercent(value);
    }),
  ]);
  const table = [['Waiting', ...averages.map((key) => headings[key])], ...rows];
  const widths = table[0]!.map((_, column) => Math.max(...table.map((row) => row[column]!.length)));
  const line = (row: string[]) =>
    row
      .map((cell, column) =>
        column ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!),
      )
      .join('  ');
  return `\`\`\`\n${table.map(line).join('\n')}\n\`\`\``;
}
/** What "some" and "all" mean, once per field. */
const PRESSURE_KEY =
  'Share of time tasks waited: some = at least one task, all = every running task at once.';

/**
 * Per-CPU busy and clock, and sensor temperatures, in one aligned code block. They stay two
 * columns: logical CPUs (cpuN) and coretemp's physical "Core N" sensors are not the same thing on
 * every CPU. The dashboard joins them through the CPU topology where it can.
 */
function cpuDetail(snapshot: Snapshot): string | null {
  const details = snapshot.cpuDetails;
  const summary = [
    snapshot.cores ? plural(snapshot.cores, 'logical CPU') : null,
    details ? `I/O wait ${percent(details.iowaitPercent)}` : null,
    details ? `steal ${percent(details.stealPercent)}` : null,
    snapshot.runnableTasks === null || snapshot.runnableTasks === undefined
      ? null
      : plural(snapshot.runnableTasks, 'runnable task'),
  ]
    .filter((value) => value !== null)
    .join(' · ');
  // The CPUs /proc/stat and the CPU tree report, in id order; either may lack some.
  const clocks = new Map((snapshot.cpuClock?.perCpu ?? []).map((cpu) => [cpu.id, cpu.mhz]));
  const busyById = new Map((details?.perCore ?? []).map((core) => [core.id, core.percent]));
  const ids = [...new Set([...busyById.keys(), ...clocks.keys()])].sort((a, b) => a - b);
  const withClock = (snapshot.cpuClock?.averageMhz ?? null) !== null;
  const busy: Column = {
    headings: withClock ? ['', 'Busy', 'Clock'] : ['', 'Busy'],
    rows: ids.map((id) => {
      const percent = busyById.get(id) ?? null;
      const clock = clocks.get(id) ?? null;
      const cells = [`CPU ${id}`, percent === null ? '–' : formatPercent(percent)];
      return withClock ? [...cells, clock === null ? '–' : formatFrequency(clock)] : cells;
    }),
  };
  const sensors: Column = {
    headings: ['Temperature'],
    rows: sortedSensors(snapshot.temperatures).map((sensor) => [
      shortSensorName(sensor.label),
      formatTemperature(sensor.celsius),
    ]),
  };
  const columns = [busy, sensors].filter((column) => column.rows.length);
  if (!summary && !columns.length) return null;
  // Stay inside one field even for 128 logical CPUs: keep the summary, fences and a "more" note.
  const budget = FIELD_LIMIT - summary.length - 64;
  const rows = Math.max(0, ...columns.map((column) => column.rows.length));
  const lines: string[] = [];
  let length = 0;
  for (let index = -1; index < rows; index++) {
    const line = columns
      .map((column) => columnCell(column, index))
      .join('   ')
      .trimEnd();
    if (length + line.length + 1 > budget) break;
    lines.push(line);
    length += line.length + 1;
  }
  const shown = Math.max(0, lines.length - 1);
  const hidden = [
    busy.rows.length > shown ? plural(busy.rows.length - shown, 'more logical CPU') : null,
    sensors.rows.length > shown ? plural(sensors.rows.length - shown, 'more sensor') : null,
  ].filter((value) => value !== null);
  return [
    summary,
    shown ? `\`\`\`\n${lines.join('\n')}\n\`\`\`` : null,
    hidden.length ? `${list.format(hidden)} not shown.` : null,
  ]
    .filter((value) => value)
    .join('\n');
}

/** "2,573 MHz on average, a recent estimate (hardware 800–3,300 MHz)", or Not reported. */
function clockText(snapshot: Snapshot): string {
  const clock = snapshot.cpuClock;
  if (!clock || clock.averageMhz === null) return STATES.notReported;
  const range =
    clock.minMhz !== null && clock.maxMhz !== null
      ? ` (hardware ${formatCount(clock.minMhz)}–${formatFrequency(clock.maxMhz)})`
      : '';
  return `${formatFrequency(clock.averageMhz)} on average, a recent estimate${range}`;
}
/** "2 core events and 1 package event", with the time each spent throttled where known. */
function throttleEvents(
  core: number,
  pkg: number | null,
  coreMs: number | null = null,
  packageMs: number | null = null,
): string {
  const part = (count: number, kind: string, ms: number | null) =>
    `${plural(count, `${kind} event`)}${count && ms !== null ? ` (${formatDuration(ms)})` : ''}`;
  return list.format([
    part(core, 'core', coreMs),
    ...(pkg === null ? [] : [part(pkg, 'package', packageMs)]),
  ]);
}
/** "the last hour", or "the last 12 min" while the monitor has run for less. */
function recentSpan(recent: ThrottleRecent): string {
  return recent.minutes >= 60 ? 'the last hour' : `the last ${formatSpan(recent.minutes * 60_000)}`;
}
/**
 * Throttling since boot and, once the monitor has watched for a minute, in the last hour:
 * "none since boot", or "3 core events (1.2 s) and 0 package events since boot · **2 core events
 * and 0 package events in the last hour**".
 */
function throttleText(throttle: ThrottleCounters | null): string {
  if (!throttle) return STATES.notReported;
  if (!throttle.coreEvents && !throttle.packageEvents) return 'none since boot';
  const boot = `${throttleEvents(throttle.coreEvents, throttle.packageEvents, throttle.coreMs, throttle.packageMs)} since boot`;
  const recent = throttle.recent;
  if (!recent || recent.minutes < 1) return boot;
  return recent.coreEvents || recent.packageEvents
    ? `${boot} · **${throttleEvents(recent.coreEvents, recent.packageEvents)} in ${recentSpan(recent)}**`
    : `${boot} · none in ${recentSpan(recent)}`;
}

export function statsEmbed(
  snapshot: Snapshot,
  config: Config,
  startup = false,
  context: StartupContext | null = null,
): EmbedBuilder {
  const { memory, swap, disk } = snapshot;
  const hottest = hottestSensor(snapshot);
  const hot = hottest !== null && hottest.celsius >= THERMAL_WARN_C;
  const short = memoryWarnings(snapshot);
  const description = [
    startup
      ? `Connected to Discord and monitoring **${config.hostName}**. ${startupDescription(context)}`
      : `A fresh look at **${config.hostName}**.`,
    // The amber colour is never the only signal: say why, in words.
    hot
      ? `**${formatTemperature(hottest.celsius)} on ${sensorName(hottest.label)}**: at or above the ${formatTemperature(THERMAL_WARN_C)} warning level. A channel alert is posted once two readings in a row reach it.`
      : null,
    short.includes('used') && memory
      ? `**${formatPercent(memory.percent)} of memory in use**: at or above the ${formatPercent(MEMORY_WARN_PERCENT)} warning level. A channel alert is posted once ${MEMORY_STREAK} reach it.`
      : null,
    short.includes('stall')
      ? `**Every running task waited for memory ${formatPercent(memoryStall(snapshot)!)} of the last minute**: at or above the ${formatPercent(MEMORY_STALL_WARN_PERCENT)} warning level. A channel alert is posted once ${MEMORY_STREAK} reach it.`
      : null,
  ]
    .filter((value) => value !== null)
    .join('\n');
  const embed = baseEmbed(
    startup ? startupTitle(context) : 'Host snapshot',
    snapshot.capturedAt,
    hot || short.length ? STATUS_COLORS.warn : STATUS_COLORS.brand,
  )
    .setDescription(description)
    .addFields(
      { name: LABELS.cpu, value: percent(snapshot.cpuPercent), inline: true },
      {
        name: LABELS.memory,
        value: memory ? `${formatPercent(memory.percent)} used` : STATES.notReported,
        inline: true,
      },
      { name: LABELS.hottest, value: hottestText(hottest), inline: true },
      {
        name: LABELS.load,
        value: snapshot.load?.map(formatLoad).join(' / ') ?? STATES.notReported,
        inline: true,
      },
      { name: LABELS.hostUptime, value: span(snapshot.hostUptime), inline: true },
      { name: LABELS.monitorUptime, value: span(snapshot.botUptime), inline: true },
      {
        name: `${LABELS.memory} and ${LABELS.swap.toLowerCase()}`,
        value: [
          `${LABELS.memory}: ${memoryLine(memory)}`,
          `${LABELS.swap}: ${swapLine(swap)}`,
        ].join('\n'),
      },
    );
  if (disk)
    embed.addFields({
      name: LABELS.disk,
      value: `${formatPercent(disk.percent)} of usable space used · ${formatSize(disk.used)} used · ${formatSize(disk.available)} available`,
    });
  const detail = cpuDetail(snapshot);
  if (detail) embed.addFields({ name: 'CPU detail', value: detail });
  if (snapshot.cpuClock || snapshot.throttle)
    embed.addFields({
      name: `${LABELS.clock} and ${LABELS.throttling.toLowerCase()}`,
      value: [
        `Clock: ${clockText(snapshot)}`,
        `Throttling: ${throttleText(snapshot.throttle ?? null)}`,
      ].join('\n'),
    });
  if (snapshot.pressure)
    embed.addFields({
      name: `${LABELS.pressure} · 1-minute average`,
      value: `${PRESSURE_KEY}\n${pressureTable(snapshot, ['avg60'])}`,
    });
  const missing = unavailableLabels(snapshot.unavailable);
  if (missing.length) embed.addFields({ name: STATES.notReported, value: missing.join(', ') });
  return embed;
}

/**
 * One sentence on how the previous run ended: a clean stop (with a version change if there was
 * one) or no clean stop at all. A clean stop does not prove a deployment: a manual restart or a
 * redeploy of the same version also stops cleanly, so only a version change says "updated".
 */
function previousRunSentence(context: StartupContext): string | null {
  const run = previousRun(context);
  if (!run) return null;
  const versions = `from **v${run.version}** to **v${VERSION}**`;
  const change = run.change && `${capitalise(run.change)} ${versions}`;
  if (run.cleanStopAt === null) {
    const unclean =
      'the previous monitor did not stop cleanly**: it was stopped forcibly, crashed, ran out of memory or the host lost power.';
    return change ? `${change}, but **${unclean}` : `**${capitalise(unclean)}`;
  }
  const ms = context.firstAt - run.cleanStopAt;
  const ago =
    ms < 0
      ? 'before this start'
      : ms < 60_000
        ? 'less than a minute before this start'
        : `${formatSpan(ms)} before this start`;
  return change
    ? `${change}; the previous monitor stopped cleanly ${ago}.`
    : `The previous monitor, also v${VERSION}, stopped cleanly ${ago}: a restart or a redeploy, not a crash.`;
}

function startupDescription(context: StartupContext | null): string {
  if (!context || context.previousAt === null)
    return 'This is the first recorded start in this archive. Host uptime is shown separately.';
  const gap = context.firstAt - context.previousAt;
  const booted =
    context.bootTime !== null &&
    context.bootTime > context.previousAt &&
    context.bootTime <= context.firstAt + 5000;
  const bootKnown = context.bootTime !== null && context.bootTime <= context.firstAt + 5000;
  const cause = booted
    ? 'The host boot time suggests a reboot since the previous reading.'
    : bootKnown
      ? 'The current host boot predates the previous reading; the monitor restarted on an already-running host.'
      : 'The host boot time was not available, so the cause is unknown.';
  return [
    gap > GAP_THRESHOLD_MS
      ? `Monitoring resumed about **${formatSpan(gap)}** after the last archived reading.`
      : 'The monitor restarted.',
    previousRunSentence(context),
    cause,
    'A gap alone does not prove the host was powered off.',
  ]
    .filter((sentence) => sentence !== null)
    .join(' ');
}

/** The storage-recovery note the startup notice carries after a corrupt archive was set aside. */
export function storageRecoveryField(): { name: string; value: string } {
  return {
    name: 'Storage recovery',
    value:
      'Corrupt data was preserved separately and monitoring resumed. The owner can check diagnostics and backups.',
  };
}

export function helpEmbed(config: Config): EmbedBuilder {
  const embed = baseEmbed('Command guide')
    .setDescription(`**${config.hostName}**, with opinions and telemetry. This guide is private.`)
    .addFields(
      {
        name: 'Live readings',
        value: [
          '`/stats` — CPU, memory, swap, load, temperatures, CPU clock and throttling, pressure stall, disk and per-CPU detail.',
          '`/uptime` — host and monitor uptimes, boot time and 7/30-day coverage.',
          '`/vibe` — a playful take on the current readings.',
        ].join('\n'),
      },
      {
        name: 'History',
        value: [
          '`/history` — CPU, memory, temperature and memory stall trends over 1 hour to 365 days.',
          '`/compare` — one window against the window just before it.',
          '`/outages` — recent monitoring gaps, 7/30-day coverage and the last 30 days day by day.',
        ].join('\n'),
      },
      {
        name: 'About the bot',
        value: [
          '`/about` — version, features and the report schedule.',
          '`/ping` — Discord gateway and API latency.',
          '`/help` — this guide.',
        ].join('\n'),
      },
    );
  if (config.adminId)
    embed.addFields({
      name: 'Owner only · private replies',
      value: [
        '`/diagnostics` — resources, storage, delivery and Discord session status.',
        '`/audit` — recent command records with users and outcomes.',
        '`/snapshot` — post a host snapshot to the report channel now.',
        "`/digest` — preview last week's digest privately.",
        '`/pause` / `/resume` — pause or resume scheduled reports.',
      ].join('\n'),
    });
  embed.addFields({
    name: 'How monitoring works',
    value: [
      'One background reading about every minute; commands share a snapshot cached for up to 15 seconds.',
      'Metric history stays on disk. History queries use a worker and a 60-second result cache.',
      'Each command has a 10-second cooldown per person. Replies to `/help`, `/about` and `/ping` are private.',
      `A weekly digest compares last week with the week before, on Monday mornings (next ${timestamp(nextDigestAt(Date.now()), 'f')}).`,
      `${keepsRunning(config)} during a report pause. Sampling also continues while Discord is disconnected.`,
    ].join('\n'),
  });
  if (config.dashboardUrl)
    embed.addFields({
      name: 'Dashboard',
      value: `[Live readings and history](${config.dashboardUrl}/)`,
    });
  return embed;
}

export function uptimeEmbed(
  snapshot: Snapshot,
  config: Config,
  availability?: MonitoringAvailability,
): EmbedBuilder {
  const now = snapshot.capturedAt.getTime();
  const boot =
    snapshot.bootTime ?? (snapshot.hostUptime === null ? null : now - snapshot.hostUptime * 1000);
  const embed = baseEmbed('Uptime', snapshot.capturedAt)
    .setDescription(
      [
        `The clocks aboard **${config.hostName}**.`,
        availability?.windows.length
          ? 'Coverage counts archived readings, each covering up to 90 seconds. It estimates monitoring, not proven host uptime; `/outages` lists the gaps.'
          : null,
      ]
        .filter((value) => value !== null)
        .join('\n'),
    )
    .addFields(
      { name: LABELS.hostUptime, value: span(snapshot.hostUptime), inline: true },
      { name: LABELS.monitorUptime, value: span(snapshot.botUptime), inline: true },
      {
        name: snapshot.bootTime ? 'Host boot' : 'Estimated host boot',
        value: boot === null ? STATES.notReported : when(boot),
      },
      { name: 'Monitor started', value: when(now - snapshot.botUptime * 1000) },
    );
  for (const window of availability?.windows ?? [])
    embed.addFields({
      name: `${LABELS.coverage} · ${plural(window.days, 'day')}`,
      value: coverageSummary(window),
    });
  return embed;
}

/** One line per window: percentage, observed time, missing time and the gap count. */
function coverageSummary(window: Coverage): string {
  if (window.observedFrom === null) return 'None yet: no archived readings.';
  if (window.coveragePercent === null)
    return 'First reading archived; waiting for elapsed monitoring time.';
  const since =
    window.observedFrom > window.from ? ` since ${timestamp(window.observedFrom, 'f')}` : '';
  return (
    `**${formatPercent(window.coveragePercent)}** of ${formatSpan(window.observedMs)} observed${since} · ` +
    `${missingText(window.missingMs)} · ${plural(window.gapCount, 'gap')} longer than ${GAP_MINUTES}`
  );
}

/** Days in the /outages strip: the last 30 of the dashboard's calendar. */
export const STRIP_DAYS = 30;
/** One character per day, from most to least covered; a dot is a day not recorded yet. */
const STRIP_MARKS: Record<CoverageLevel, string> = {
  full: '█',
  most: '▓',
  some: '▒',
  none: '░',
  unknown: '·',
};

/**
 * The last 30 days of the coverage calendar as one line of block characters, oldest first, with
 * the dates it spans and a legend in the dashboard's words. Days are the bot's calendar days.
 */
export function coverageStrip(daily: readonly DailyCoverage[]): string | null {
  const days = daily.slice(-STRIP_DAYS);
  if (!days.length) return null;
  const strip = days.map((day) => STRIP_MARKS[coverageLevel(day.coveragePercent)]).join('');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const legend = COVERAGE_LEVELS.map(
    ([level, words]) => `\`${STRIP_MARKS[level]}\` ${words.toLowerCase()}`,
  ).join(' · ');
  return [
    `\`${strip}\``,
    `${formatDay(days[0]!.day)} → ${formatDay(days.at(-1)!.day)} (today so far), one character per day in ${zone} time.`,
    legend,
  ].join('\n');
}

export function outagesEmbed(
  window: AvailabilityWindow,
  daily: readonly DailyCoverage[] | null = null,
): EmbedBuilder {
  const shown = window.recentGaps.length;
  const total = Math.max(window.gapCount, shown);
  const embed = baseEmbed(`Monitoring gaps · ${plural(window.days, 'day')}`)
    .setDescription(
      [
        `Derived from archived reading times. A gap is more than ${GAP_MINUTES} without a reading; its missing time starts 90 seconds after the last reading and is clipped to this window. ` +
          'Missing readings can mean a monitor restart, storage failure, reboot or power-off; no cause is inferred for past gaps. Boundaries are approximate to about one reading.',
        total > shown ? `Showing the ${shown} most recent of ${plural(total, 'gap')}.` : null,
      ]
        .filter((value) => value !== null)
        .join('\n'),
    )
    .addFields({ name: LABELS.coverage, value: coverageSummary(window) });
  const strip = daily && coverageStrip(daily);
  if (strip)
    embed.addFields({ name: `Daily coverage · ${plural(STRIP_DAYS, 'day')}`, value: strip });
  if (!shown)
    return embed.addFields({
      name: 'Gaps',
      value:
        window.observedFrom === null
          ? 'None yet: no archived readings.'
          : `No gaps longer than ${GAP_MINUTES} in the observed period.`,
    });
  window.recentGaps.forEach((gap, index) =>
    embed.addFields({
      name: `Gap ${formatCount(index + 1)} of ${formatCount(total)}`,
      value: `${timestamp(gap.lastSeenAt, 'f')} → ${gap.resumedAt === null ? 'no reading since' : timestamp(gap.resumedAt, 'f')} · ${missingText(gap.durationMs)}`,
    }),
  );
  return embed;
}

export function historyEmbed(history: HistorySummary): EmbedBuilder {
  const phrase = windowPhrase(history.minutes);
  const embed = baseEmbed(`History · last ${phrase}`);
  if (!history.count)
    return embed.setDescription(
      `No readings in the last ${phrase}; monitoring may have been offline. See \`/outages\`.`,
    );
  embed.setDescription(
    `${plural(history.count, READING)} in this window.\n` +
      '24 equal time buckets, oldest → newest; `·` means no reading. ' +
      `Graph scale: 0–100% or 0–100${NBSP}°C, and 0–${MEMORY_STALL_GRAPH_MAX}% for memory stall; higher values saturate the graph.`,
  );
  function field(
    name: string,
    summary: MetricSummary | null,
    format: (v: number) => string,
    empty: string = STATES.notReported,
  ) {
    embed.addFields({
      name,
      value: summary
        ? `\`${summary.graph}\`\nMin **${format(summary.min)}** · average **${format(summary.mean)}** · peak **${format(summary.max)}**\n` +
          plural(summary.count, READING)
        : empty,
    });
  }
  field(LABELS.cpu, history.cpu, formatPercent);
  field(LABELS.memory, history.memory, formatPercent);
  field(LABELS.hottest, history.temperature, formatTemperature);
  // Readings from before memory stall was archived have none: "not recorded", never zero.
  field(
    `${LABELS.memoryStall} · some task waiting`,
    history.memoryStall ?? null,
    formatPercent,
    'No memory stall readings in this window. Readings from before it was archived have none.',
  );
  if (history.firstAt !== null && history.lastAt !== null)
    embed.addFields({
      name: 'First and last reading',
      value:
        `${timestamp(history.firstAt, 'f')} → ${timestamp(history.lastAt, 'f')}\n` +
        'Saved history survives restarts. Offline periods appear as gaps; ' +
        'these are periodic readings, not continuous measurements.',
    });
  return embed;
}

function gatewayText(ms: number): string {
  return ms >= 0 && Number.isFinite(ms)
    ? `${formatCount(Math.round(ms))}${NBSP}ms`
    : STATES.waiting;
}

export function pingEmbed(gatewayMs: number, acknowledgementMs: number): EmbedBuilder {
  return baseEmbed('Discord connection')
    .setDescription('Timing the trip from this bot to Discord.')
    .addFields(
      { name: 'Gateway heartbeat', value: gatewayText(gatewayMs), inline: true },
      {
        name: 'API acknowledgement',
        value: `${formatCount(Math.max(0, Math.round(acknowledgementMs)))}${NBSP}ms`,
        inline: true,
      },
      {
        name: 'What these measure',
        value:
          'Gateway WebSocket heartbeat latency and the time taken to acknowledge this command ' +
          'through the Discord API, including SDK queueing.',
      },
    );
}

export function vibeEmbed(snapshot: Snapshot, config: Config): EmbedBuilder {
  const hottest = hottestSensor(snapshot);
  const temperature = hottest?.celsius ?? null;
  let mood: string;
  if (temperature !== null && temperature >= THERMAL_WARN_C)
    mood = `Toasty. I am ${config.hostName}, not an air fryer. Some airflow would be lovely.`;
  else if (memoryWarnings(snapshot).length)
    mood = 'Someone has been collecting containers again. The memory would like a word.';
  else if (snapshot.cpuPercent !== null && snapshot.cpuPercent >= 70)
    mood = 'Finally, some work. These cores were beginning to feel decorative.';
  else if (snapshot.cpuPercent === null && temperature === null && !snapshot.memory)
    mood = 'Discord works, but my sensors are giving me the silent treatment.';
  else if ((snapshot.hostUptime ?? 0) >= 7 * 86400)
    mood = `${formatSpan(snapshot.hostUptime! * 1000)} on duty. I am now part of the furniture, with slightly better uptime.`;
  else
    mood =
      `${snapshot.cores ? plural(snapshot.cores, 'logical CPU') : 'A small chassis'} and a network cable. ` +
      'I am dramatically overqualified for watching my own temperature.';
  return baseEmbed('Current mood', snapshot.capturedAt)
    .setDescription(mood)
    .addFields(
      {
        name: 'The actual readings',
        value: [
          `${LABELS.cpu}: ${percent(snapshot.cpuPercent)}`,
          `${LABELS.memory}: ${snapshot.memory ? `${formatPercent(snapshot.memory.percent)} used` : STATES.notReported}`,
          `${LABELS.hottest}: ${hottestText(hottest)}`,
        ].join('\n'),
      },
      {
        name: 'A little personality',
        value: 'Snapshot-based humour; use the stats and trends for the measurements.',
      },
    );
}

export interface Diagnostics {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  gatewayMs: number;
  reports: ReportStatus;
  now: number;
  historyStorage: TelemetryStatus;
  heartbeat?: ExternalHeartbeatStatus;
  dashboard?: ExportStatus | null;
  connection?: ConnectionStatus | null;
  channel?: ChannelAccess | null;
}

function savedAt(ms: number | null): string {
  return ms === null ? STATES.noneYet : timestamp(ms);
}
function exportHealth(healthy: boolean | null): string {
  return healthy === null ? STATES.waiting : healthy ? 'Healthy' : 'Failed';
}
function channelText(access: ChannelAccess | null | undefined): string {
  if (!access || access.checkedAt === null) return 'not checked yet';
  if (access.error)
    return access.error === 'ReportChannelMismatch'
      ? 'not found as a text channel in this server'
      : 'could not be checked; see the bot logs';
  return access.missing.length
    ? `missing ${list.format(access.missing)}`
    : 'View Channel, Send Messages and Embed Links granted';
}

export function diagnosticsEmbed(
  snapshot: Snapshot,
  config: Config,
  data: Diagnostics,
): EmbedBuilder {
  const storage = data.historyStorage;
  const age = Math.max(0, Math.round((data.now - snapshot.capturedAt.getTime()) / 1000));
  const connection = data.connection;
  const failures = POST_KINDS.map((kind) => `${kind} ${formatCount(data.reports.failures[kind])}`);
  const missing = unavailableLabels(snapshot.unavailable);
  return baseEmbed('Owner diagnostics')
    .setDescription(
      'Bot process resources, persisted history and delivery status. Process counters reset when the bot restarts.',
    )
    .addFields(
      {
        name: 'Bot process',
        value: [
          `Memory (RSS): ${formatSize(data.rss)} · JavaScript heap: ${formatSize(data.heapUsed)} of ${formatSize(data.heapTotal)}`,
          `${LABELS.monitorUptime}: ${span(process.uptime())} · snapshot age: ${plural(age, 'second')}`,
        ].join('\n'),
      },
      {
        name: 'History storage',
        value: [
          storage.healthy ? 'Healthy · persistent database' : 'Degraded · check storage logs',
          `Last metric save: ${savedAt(storage.lastSavedAt)}`,
          `${plural(storage.metricCount, READING)}${storage.firstAt ? ` since ${timestamp(storage.firstAt, 'f')}` : ''} · no automatic expiry`,
          `Pending: ${formatCount(storage.pendingSamples)} · unsaved readings dropped: ${formatCount(storage.droppedSamples)} · corruption recoveries: ${formatCount(storage.recoveries)}`,
          `Queries: read-only worker, results cached up to ${plural(QUERY_CACHE_MS / 1000, 'second')}`,
        ].join('\n'),
      },
      {
        name: 'Reports and alerts',
        value: [
          `Scheduled reports: ${schedule(config, data.reports.pausedUntil)}`,
          `Last successful post: ${savedAt(data.reports.lastReportAt)}`,
          `Channel post failures: ${failures.join(' · ')}`,
          `Report channel: ${channelText(data.channel)}`,
          `Thermal alerts: ${config.thermalAlerts ? `On · ${formatTemperature(THERMAL_WARN_C)} warning / ${formatTemperature(THERMAL_RECOVER_C)} recovery` : STATES.off}`,
          `Disk alerts: ${!config.diskAlerts ? STATES.off : !config.diskPath ? 'Inactive (no disk mount)' : `On · ${formatPercent(DISK_WARN_PERCENT)} warning / ${formatPercent(DISK_RECOVER_PERCENT)} recovery`}`,
          `Throttle alerts: ${!config.thermalAlerts ? STATES.off : !snapshot.throttle ? 'Inactive (throttle counters not reported)' : `On · the first new throttle event warns; ${plural(THROTTLE_QUIET_MINUTES, 'minute')} without one recovers`}`,
          `CPU alerts: On · ${formatPercent(CPU_WARN_PERCENT)} warning in ${inARow(CPU_WARN_SAMPLES)} / ${formatPercent(CPU_RECOVER_PERCENT)} recovery in ${inARow(CPU_RECOVER_SAMPLES)}`,
          `Critical memory: On · under ${formatSize(MEMORY_CRITICAL_BYTES)} available / above ${formatSize(MEMORY_CRITICAL_RECOVER_BYTES)} recovery, ${inARow(MEMORY_CRITICAL_SAMPLES)}`,
          `Memory alerts: On · ${formatPercent(MEMORY_WARN_PERCENT)} used or ${formatPercent(MEMORY_STALL_WARN_PERCENT)} stall warning / ${formatPercent(MEMORY_RECOVER_PERCENT)} and ${formatPercent(MEMORY_STALL_RECOVER_PERCENT)} recovery, ${MEMORY_STREAK}${snapshot.pressure?.memory?.full ? '' : ' · stall not reported, so memory use alone decides'}`,
          `Alert mentions: ${config.alertRoleId ? `<@&${config.alertRoleId}> on warnings` : STATES.off}`,
        ].join('\n'),
      },
      {
        name: 'Command audit',
        value: `${plural(storage.commandCount, 'record')} · ${config.auditRetentionDays === 0 ? 'no automatic expiry' : `kept ${plural(config.auditRetentionDays, 'day')}`} · ${plural(storage.auditFailures, 'write failure')}`,
      },
      {
        name: 'Discord session',
        value: [
          `Gateway heartbeat: ${gatewayText(data.gatewayMs)}`,
          ...(connection
            ? [
                `Session started: ${savedAt(connection.lastReadyAt)}`,
                `Login failures: ${formatCount(connection.loginFailures)} · setup failures: ${formatCount(connection.registrationFailures)} · reconnects: ${formatCount(connection.reconnects)}`,
                `Last disconnect: ${savedAt(connection.lastDisconnectAt)} · last resume: ${savedAt(connection.lastResumeAt)}`,
              ]
            : [`Session details: ${STATES.notReported}`]),
        ].join('\n'),
      },
      {
        name: 'Dashboard exports',
        value: data.dashboard
          ? [
              `Live: ${exportHealth(data.dashboard.liveHealthy)} · failures ${formatCount(data.dashboard.liveFailures)} · last success ${savedAt(data.dashboard.lastLiveAt)}`,
              `History: ${exportHealth(data.dashboard.historyHealthy)} · failures ${formatCount(data.dashboard.historyFailures)} · last success ${savedAt(data.dashboard.lastHistoryAt)}`,
            ].join('\n')
          : STATES.off,
      },
      {
        name: 'External heartbeat',
        value: data.heartbeat?.enabled
          ? `Last success: ${savedAt(data.heartbeat.lastSuccessAt)} · failures: ${formatCount(data.heartbeat.failures)}`
          : STATES.off,
      },
      {
        name: LABELS.pressure,
        value: snapshot.pressure
          ? `${PRESSURE_KEY} The memory alert watches "Memory all" over 1 minute.\n${pressureTable(snapshot, ['avg10', 'avg60', 'avg300'])}`
          : STATES.notReported,
      },
      {
        name: 'Readings not reported',
        value: missing.length ? missing.join(', ') : 'None',
      },
    );
}

export function comparisonEmbed(comparison: HistoryComparison): EmbedBuilder {
  const { current, previous } = comparison;
  const phrase = windowPhrase(current.minutes);
  const embed = baseEmbed(`Compare · last ${phrase}`).setDescription(
    `The last ${phrase} against the ${phrase} just before it. Values are averages of periodic readings; gaps can affect comparisons.`,
  );
  for (const [label, key, format, unit] of [
    [LABELS.cpu, 'cpu', formatPercent, `${NBSP}percentage points`],
    [LABELS.memory, 'memory', formatPercent, `${NBSP}percentage points`],
    [LABELS.hottest, 'temperature', formatTemperature, `${NBSP}°C`],
    [LABELS.memoryStall, 'memoryStall', formatPercent, `${NBSP}percentage points`],
  ] as const) {
    const a = current[key];
    const b = previous[key];
    embed.addFields({
      name: label,
      value:
        a && b
          ? `${format(b.mean)} → ${format(a.mean)} · Δ ${formatDelta(a.mean - b.mean)}${unit}`
          : 'Both windows need readings before a comparison is available.',
    });
  }
  for (const [label, summary] of [
    ['This window', current],
    ['Previous window', previous],
  ] as const) {
    embed.addFields({
      name: label,
      value:
        summary.firstAt !== null && summary.lastAt !== null
          ? `${plural(summary.count, READING)}\n${timestamp(summary.firstAt, 'f')} → ${timestamp(summary.lastAt, 'f')}`
          : 'No readings in this window',
    });
  }
  return embed;
}

const OUTCOMES: Record<CommandAudit['outcome'], string> = {
  ok: 'Completed',
  denied: 'Denied',
  cooldown: 'Cooldown',
  failed: 'Failed',
  interrupted: 'Interrupted by restart',
  started: 'In progress',
};

export function auditEmbed(entries: readonly CommandAudit[]): EmbedBuilder {
  const embed = baseEmbed('Command audit').setDescription(
    'Private execution metadata. Arguments, message contents and credentials are not recorded. User mentions here never ping anyone.',
  );
  if (!entries.length) return embed.addFields({ name: 'Records', value: STATES.noneYet });
  for (const entry of entries)
    embed.addFields({
      name: `/${entry.command} · ${OUTCOMES[entry.outcome] ?? entry.outcome}`,
      value: [
        `User: <@${entry.actorId}>`,
        `Started: ${timestamp(entry.startedAt, 'f')}`,
        entry.finishedAt === null
          ? 'No completion recorded'
          : `Finished: ${timestamp(entry.finishedAt, 'f')} · ${formatCount(entry.durationMs ?? 0)}${NBSP}ms`,
      ].join('\n'),
    });
  return embed;
}

function alertNote(config: Config): string {
  return `About one reading per minute; one notice per confirmed change. ${config.alertRoleId ? 'Warnings mention the alert role; recoveries mention no one.' : 'No one is mentioned.'}`;
}

export function thermalEmbed(
  event: ThermalEvent,
  snapshot: Snapshot,
  config: Config,
): EmbedBuilder {
  const hottest = hottestSensor(snapshot);
  return baseEmbed(
    event === 'hot' ? 'Warning · CPU temperature' : 'Recovered · CPU temperature',
    snapshot.capturedAt,
    event === 'hot' ? STATUS_COLORS.warn : STATUS_COLORS.ok,
  )
    .setDescription(
      event === 'hot'
        ? `The hottest CPU sensor on **${config.hostName}** reached at least **${formatTemperature(THERMAL_WARN_C)}** in two background readings in a row.`
        : `The hottest CPU sensor on **${config.hostName}** stayed at or below **${formatTemperature(THERMAL_RECOVER_C)}** in two background readings in a row.`,
    )
    .addFields(
      { name: LABELS.hottest, value: hottestText(hottest), inline: true },
      { name: LABELS.hostUptime, value: span(snapshot.hostUptime), inline: true },
      { name: 'About this alert', value: alertNote(config) },
    );
}

export function diskEmbed(event: ThermalEvent, snapshot: Snapshot, config: Config): EmbedBuilder {
  const disk = snapshot.disk;
  return baseEmbed(
    event === 'hot' ? 'Warning · Disk space' : 'Recovered · Disk space',
    snapshot.capturedAt,
    event === 'hot' ? STATUS_COLORS.warn : STATUS_COLORS.ok,
  )
    .setDescription(
      event === 'hot'
        ? `Root filesystem use on **${config.hostName}** reached at least **${formatPercent(DISK_WARN_PERCENT)}** in two background readings in a row.`
        : `Root filesystem use on **${config.hostName}** stayed at or below **${formatPercent(DISK_RECOVER_PERCENT)}** in two background readings in a row.`,
    )
    .addFields(
      {
        name: LABELS.disk,
        value: disk
          ? `${formatPercent(disk.percent)} of usable space used · ${formatSize(disk.used)} used · ${formatSize(disk.available)} available`
          : STATES.notReported,
      },
      {
        name: 'Scope',
        value:
          'Read-only filesystem capacity from the dedicated empty host mount. No files are read or deleted.',
      },
      { name: 'About this alert', value: alertNote(config) },
    );
}

/** The memory alert's opening sentence: which level was reached, or that both are clear. */
function memoryAlertSentence(event: ThermalEvent, snapshot: Snapshot, host: string): string {
  const streak = inARow(MEMORY_SAMPLES, 'background');
  const stall = memoryStall(snapshot);
  if (event === 'recovered')
    return stall === null
      ? `Memory use on **${host}** stayed at or below **${formatPercent(MEMORY_RECOVER_PERCENT)}** in ${streak}.`
      : `Memory use on **${host}** stayed at or below **${formatPercent(MEMORY_RECOVER_PERCENT)}**, and memory stall at or below **${formatPercent(MEMORY_STALL_RECOVER_PERCENT)}**, in ${streak}.`;
  const reasons = memoryWarnings(snapshot);
  const used = `Memory use on **${host}** reached at least **${formatPercent(MEMORY_WARN_PERCENT)}**`;
  const stalled = `every running task waited for memory at least **${formatPercent(MEMORY_STALL_WARN_PERCENT)}** of the last minute`;
  if (reasons.includes('stall') && reasons.includes('used'))
    return `${used}, and ${stalled}, in ${streak}.`;
  if (reasons.includes('stall')) return `On **${host}**, ${stalled}, in ${streak}.`;
  return `${used} in ${streak}.`;
}
/** "all tasks 7.2% · some tasks 12.0% of the last minute", or Not reported. */
function memoryStallLine(snapshot: Snapshot): string {
  const pressure = snapshot.pressure?.memory ?? null;
  if (!pressure) return STATES.notReported;
  const all = pressure.full ? formatPercent(pressure.full.avg60) : STATES.notReported;
  return `All tasks waited ${all} · some task waited ${formatPercent(pressure.some.avg60)} of the last minute`;
}

export function memoryEmbed(event: ThermalEvent, snapshot: Snapshot, config: Config): EmbedBuilder {
  const slab = snapshot.memoryBreakdown?.unreclaimableSlab ?? null;
  return baseEmbed(
    event === 'hot' ? 'Warning · Memory' : 'Recovered · Memory',
    snapshot.capturedAt,
    event === 'hot' ? STATUS_COLORS.warn : STATUS_COLORS.ok,
  )
    .setDescription(memoryAlertSentence(event, snapshot, config.hostName))
    .addFields(
      {
        name: `${LABELS.memory} and ${LABELS.swap.toLowerCase()}`,
        value: [
          `${LABELS.memory}: ${memoryLine(snapshot.memory, true)}`,
          `${LABELS.swap}: ${swapLine(snapshot.swap)}`,
          `Unreclaimable kernel slab: ${slab === null ? STATES.notReported : formatSize(slab)}`,
        ].join('\n'),
      },
      { name: LABELS.memoryStall, value: memoryStallLine(snapshot) },
      {
        name: 'Scope',
        value:
          'Used memory is total memory minus MemAvailable, so cache the kernel can reclaim does not count. ' +
          "Memory stall is the kernel's pressure stall information for memory. " +
          'Optimon has no access to Docker, by design, so it cannot name the container that uses it.',
      },
      { name: 'About this alert', value: alertNote(config) },
    );
}

/** The CPU at its limit for a while, or back below its recovery level. */
export function cpuEmbed(event: ThermalEvent, snapshot: Snapshot, config: Config): EmbedBuilder {
  return baseEmbed(
    event === 'hot' ? 'Warning · CPU load' : 'Recovered · CPU load',
    snapshot.capturedAt,
    event === 'hot' ? STATUS_COLORS.warn : STATUS_COLORS.ok,
  )
    .setDescription(
      event === 'hot'
        ? `CPU use on **${config.hostName}** stayed at or above **${formatPercent(CPU_WARN_PERCENT)}** in ${inARow(CPU_WARN_SAMPLES, 'background')}.`
        : `CPU use on **${config.hostName}** stayed at or below **${formatPercent(CPU_RECOVER_PERCENT)}** in ${inARow(CPU_RECOVER_SAMPLES, 'background')}.`,
    )
    .addFields(
      { name: LABELS.cpu, value: percent(snapshot.cpuPercent), inline: true },
      {
        name: LABELS.load,
        value: snapshot.load?.map(formatLoad).join(' / ') ?? STATES.notReported,
        inline: true,
      },
      {
        name: 'Scope',
        value: `The busy share of all CPUs, from the host's /proc/stat. Readings are about a minute apart, so a build or test at full load gets a notice only after ${inARow(CPU_WARN_SAMPLES)}, at least four minutes.`,
      },
      { name: 'About this alert', value: alertNote(config) },
    );
}

/** Memory critically short: under 256 MiB available, or back above 512 MiB. */
export function memoryCriticalEmbed(
  event: ThermalEvent,
  snapshot: Snapshot,
  config: Config,
): EmbedBuilder {
  const available = snapshot.memory?.available ?? null;
  return baseEmbed(
    event === 'hot' ? 'Critical · Memory' : 'Recovered · Critical memory',
    snapshot.capturedAt,
    event === 'hot' ? STATUS_COLORS.error : STATUS_COLORS.ok,
  )
    .setDescription(
      event === 'hot'
        ? `Available memory on **${config.hostName}** fell under **${formatSize(MEMORY_CRITICAL_BYTES)}** in ${inARow(MEMORY_CRITICAL_SAMPLES, 'background')}. The kernel may soon stop processes to free memory.`
        : `Available memory on **${config.hostName}** is back above **${formatSize(MEMORY_CRITICAL_RECOVER_BYTES)}** in ${inARow(MEMORY_CRITICAL_SAMPLES, 'background')}.`,
    )
    .addFields(
      {
        name: 'Available',
        value: available === null ? STATES.notReported : formatSize(available),
        inline: true,
      },
      {
        name: `${LABELS.memory} and ${LABELS.swap.toLowerCase()}`,
        value: [
          `${LABELS.memory}: ${memoryLine(snapshot.memory, true)}`,
          `${LABELS.swap}: ${swapLine(snapshot.swap)}`,
        ].join('\n'),
      },
      {
        name: 'Scope',
        value:
          'Available is MemAvailable: free memory plus the cache the kernel can reclaim. This alert is separate from the warning at ' +
          `${formatPercent(MEMORY_WARN_PERCENT)} in use: it needs fewer readings, so after a sharp drop it can come first.`,
      },
      { name: 'About this alert', value: alertNote(config) },
    );
}

/** The events of a throttle episode, or of the last hour when there is no episode. */
function episodeText(episode: ThrottleEpisode | null, snapshot: Snapshot): string {
  if (episode) return throttleEvents(episode.coreEvents, episode.packageEvents);
  const recent = snapshot.throttle?.recent;
  return recent ? throttleEvents(recent.coreEvents, recent.packageEvents) : 'new events';
}

export function throttleEmbed(
  event: ThermalEvent,
  snapshot: Snapshot,
  config: Config,
  episode: ThrottleEpisode | null = null,
): EmbedBuilder {
  const hot = event === 'hot';
  const since = episode ? ` since ${timestamp(episode.startedAt, 't')}` : '';
  const embed = baseEmbed(
    hot ? 'Warning · CPU throttling' : 'Recovered · CPU throttling',
    snapshot.capturedAt,
    hot ? STATUS_COLORS.warn : STATUS_COLORS.ok,
  )
    .setDescription(
      hot
        ? `The CPU on **${config.hostName}** slowed itself down to stay within its thermal limits: **${episodeText(episode, snapshot)}**${since}.`
        : `No new thermal throttling on **${config.hostName}** for **${plural(THROTTLE_QUIET_MINUTES, 'minute')}**.`,
    )
    .addFields(
      { name: LABELS.hottest, value: hottestText(hottestSensor(snapshot)), inline: true },
      {
        name: LABELS.clock,
        value:
          (snapshot.cpuClock?.averageMhz ?? null) === null
            ? STATES.notReported
            : `${formatFrequency(snapshot.cpuClock!.averageMhz!)} average`,
        inline: true,
      },
      { name: LABELS.throttling, value: capitalise(throttleText(snapshot.throttle ?? null)) },
    );
  if (hot)
    embed.addFields({
      name: 'What to check',
      value:
        'Optimon cannot read the fan speed, so check the airflow: dust in the vents, the fan, and what stands around the case. ' +
        'Package events can also come from the board (PROCHOT) rather than heat.',
    });
  return embed.addFields({
    name: 'About this alert',
    value: `Read from the kernel's throttle counters about once a minute. One warning per episode, and a recovery after ${plural(THROTTLE_QUIET_MINUTES, 'minute')} without new events. ${config.alertRoleId ? 'Warnings mention the alert role; recoveries mention no one.' : 'No one is mentioned.'}`,
  });
}

/** The plain-text line that goes with an alert, for push notifications, search and previews. */
/**
 * A job that left 'running': it finished, failed or was ended by a restart. The label comes from
 * a local job record; it is limited to plain characters there and escaped here as well.
 */
export function jobEmbed(job: Job, config: Config): EmbedBuilder {
  const label = escapeMarkdown(job.label);
  const host = `**${config.hostName}**`;
  const took = job.endedAt === null ? null : formatDuration(job.endedAt - job.startedAt);
  const [title, color, sentence] =
    job.status === 'succeeded'
      ? ['Job finished', STATUS_COLORS.ok, `**${label}** finished on ${host} after **${took}**.`]
      : job.status === 'failed'
        ? [
            'Job failed',
            STATUS_COLORS.error,
            `**${label}** ended on ${host} with exit code **${job.exitCode}** after **${took}**.`,
          ]
        : [
            'Job interrupted',
            STATUS_COLORS.warn,
            `**${label}** was still running when ${host} restarted. It does not resume by itself.`,
          ];
  const fields = [
    { name: 'Started', value: when(job.startedAt), inline: true },
    {
      name: 'Ended',
      value: job.endedAt === null ? 'Not recorded' : when(job.endedAt),
      inline: true,
    },
    {
      name: 'Peak memory',
      value: job.peakMemoryBytes === null ? STATES.notReported : formatSize(job.peakMemoryBytes),
      inline: true,
    },
    {
      name: 'About this notice',
      value: `From a job record that a local tool wrote; Optimon only reads it. Jobs of at least ${formatSpan(JOB_NOTICE_MIN_MS)} get a notice when they end, and every job that a restart interrupted.`,
    },
  ];
  return baseEmbed(`${title} · ${label}`, new Date(job.endedAt ?? Date.now()), color)
    .setDescription(sentence)
    .addFields(fields);
}

export function alertText(
  kind: AlertKind,
  event: ThermalEvent,
  snapshot: Snapshot,
  config: Config,
  episode: ThrottleEpisode | null = null,
): string {
  const host = config.hostName;
  if (kind === 'throttle')
    return event === 'hot'
      ? `Warning: ${host} CPU throttled to stay within its thermal limits: ${episodeText(episode, snapshot)}.`
      : `Recovered: ${host} CPU has not throttled for ${plural(THROTTLE_QUIET_MINUTES, 'minute')}.`;
  if (kind === 'cpu') {
    const cpu =
      snapshot.cpuPercent === null
        ? STATES.notReported.toLowerCase()
        : formatPercent(snapshot.cpuPercent);
    return event === 'hot'
      ? `Warning: ${host} CPU at ${cpu}, at or above the ${formatPercent(CPU_WARN_PERCENT)} warning level for ${inARow(CPU_WARN_SAMPLES)}.`
      : `Recovered: ${host} CPU back at ${cpu}, at or below ${formatPercent(CPU_RECOVER_PERCENT)}.`;
  }
  if (kind === 'memoryCritical') {
    const available = snapshot.memory
      ? formatSize(snapshot.memory.available)
      : STATES.notReported.toLowerCase();
    return event === 'hot'
      ? `Critical: ${host} has only ${available} of memory available, under ${formatSize(MEMORY_CRITICAL_BYTES)} for ${inARow(MEMORY_CRITICAL_SAMPLES)}.`
      : `Recovered: ${host} has ${available} of memory available again, above ${formatSize(MEMORY_CRITICAL_RECOVER_BYTES)}.`;
  }
  if (kind === 'thermal') {
    const hottest = hottestSensor(snapshot);
    const reading = hottest
      ? `${formatTemperature(hottest.celsius)} on ${sensorName(hottest.label)}`
      : STATES.notReported.toLowerCase();
    return event === 'hot'
      ? `Warning: ${host} CPU at ${reading}, at or above the ${formatTemperature(THERMAL_WARN_C)} warning level for two readings in a row.`
      : `Recovered: ${host} CPU back at ${reading}, at or below ${formatTemperature(THERMAL_RECOVER_C)}.`;
  }
  if (kind === 'memory') {
    const used = snapshot.memory
      ? formatPercent(snapshot.memory.percent)
      : STATES.notReported.toLowerCase();
    const stall = memoryStall(snapshot);
    if (event === 'recovered')
      return stall === null
        ? `Recovered: ${host} memory back at ${used} used, at or below ${formatPercent(MEMORY_RECOVER_PERCENT)}.`
        : `Recovered: ${host} memory back at ${used} used and ${formatPercent(stall)} stall, at or below ${formatPercent(MEMORY_RECOVER_PERCENT)} and ${formatPercent(MEMORY_STALL_RECOVER_PERCENT)}.`;
    const reasons = memoryWarnings(snapshot);
    const stalled = `stalling every running task ${formatPercent(stall ?? 0)} of the last minute`;
    if (reasons.includes('stall') && reasons.includes('used'))
      return `Warning: ${host} memory ${used} used and ${stalled}, at or above the ${formatPercent(MEMORY_WARN_PERCENT)} and ${formatPercent(MEMORY_STALL_WARN_PERCENT)} warning levels for ${MEMORY_STREAK}.`;
    if (reasons.includes('stall'))
      return `Warning: ${host} memory ${stalled}, at or above the ${formatPercent(MEMORY_STALL_WARN_PERCENT)} warning level for ${MEMORY_STREAK}.`;
    return `Warning: ${host} memory ${used} used, at or above the ${formatPercent(MEMORY_WARN_PERCENT)} warning level for ${MEMORY_STREAK}.`;
  }
  const used = snapshot.disk
    ? formatPercent(snapshot.disk.percent)
    : STATES.notReported.toLowerCase();
  return event === 'hot'
    ? `Warning: ${host} root filesystem ${used} used, at or above the ${formatPercent(DISK_WARN_PERCENT)} warning level for two readings in a row.`
    : `Recovered: ${host} root filesystem back at ${used} used, at or below ${formatPercent(DISK_RECOVER_PERCENT)}.`;
}

const ALERT_NAMES: Record<AlertKind, string> = {
  thermal: 'CPU temperature',
  throttle: 'CPU throttling',
  cpu: 'CPU load',
  memoryCritical: 'critical memory',
  memory: 'memory',
  disk: 'disk space',
};
/** The cooling line's baseline: BASELINE_WEEKS, which is four, in words. */
const BASELINE = 'the four weeks before';

/** One metric: this week's graph, average and peak, then the week before and the change. */
function digestMetric(
  current: MetricSummary | null,
  previous: MetricSummary | null,
  format: (value: number) => string,
  unit: string,
): string {
  const line = (summary: MetricSummary, strong: boolean) => {
    const mark = strong ? '**' : '';
    return `average ${mark}${format(summary.mean)}${mark} · peak ${mark}${format(summary.max)}${mark}`;
  };
  return [
    current ? `\`${current.graph}\`` : null,
    `This week: ${current ? line(current, true) : 'no readings'}`,
    `Week before: ${previous ? line(previous, false) : 'no readings'}` +
      (current && previous
        ? ` · Δ average ${formatDelta(current.mean - previous.mean)}${unit}`
        : ''),
  ]
    .filter((value) => value !== null)
    .join('\n');
}
function digestCoverage(week: DigestWeek): string {
  if (week.coverage.observedFrom === null) return 'no archived readings';
  return `${coverageSummary(week.coverage)} · ${plural(week.summary.count, READING)}`;
}
function warningText(counts: AlertCounts | null, week: DigestWeek, since: number | null): string {
  if (!counts)
    return since === null
      ? 'not recorded'
      : `not recorded; the log is complete since ${timestamp(since, 'f')}`;
  const parts = ALERT_KINDS.filter((kind) => counts[kind]).map(
    (kind) => `${ALERT_NAMES[kind]} ${formatCount(counts[kind])}`,
  );
  const total = ALERT_KINDS.reduce((sum, kind) => sum + counts[kind], 0);
  const partial =
    since !== null && since > week.from ? ` (recorded since ${timestamp(since, 'f')})` : '';
  return `${total ? `${plural(total, 'warning')} · ${parts.join(' · ')}` : 'no warnings'}${partial}`;
}
/** "80.0% CPU or more", the load the cooling line compares. */
const UNDER_LOAD = `${formatPercent(LOAD_CPU_PERCENT)} CPU or more`;
/**
 * The hottest sensor while the CPU works hard, this week against the weeks before. A rise at
 * the same load is the earliest dust or fan warning a box without a readable fan speed gives.
 */
function coolingText(current: LoadTemperature, baseline: LoadTemperature): string {
  const enough = (load: LoadTemperature) =>
    load.count >= LOAD_MIN_READINGS && load.temperature !== null;
  if (!enough(current) || !enough(baseline))
    return (
      `Not enough load to compare: ${plural(current.count, READING)} at ${UNDER_LOAD} this week and ` +
      `${plural(baseline.count, READING)} in ${BASELINE}; each needs at least ${formatCount(LOAD_MIN_READINGS)}.`
    );
  const cpu = (load: LoadTemperature) =>
    load.cpu === null ? '' : `, CPU ${formatPercent(load.cpu)} on average`;
  return [
    `${LABELS.hottest} at ${UNDER_LOAD}: **${formatTemperature(current.temperature!)}** on average this week ` +
      `(${plural(current.count, READING)}${cpu(current)}), against ${formatTemperature(baseline.temperature!)} in ${BASELINE} ` +
      `(${plural(baseline.count, READING)}${cpu(baseline)}): Δ ${formatDelta(current.temperature! - baseline.temperature!)}${NBSP}°C.`,
    'A rise at a similar load can point to dust or a tiring fan; the room temperature matters too.',
  ].join('\n');
}

/** The Monday digest: last week against the week before, from the archive alone. */
export function digestEmbed(digest: WeeklyDigest, config: Config): EmbedBuilder {
  const { current, previous, window } = digest;
  const { year, week } = isoWeek(window.from);
  const embed = baseEmbed(`Weekly digest · week ${week}, ${year}`, new Date(digest.generatedAt))
    .setDescription(
      [
        `**${config.hostName}** from ${timestamp(window.from, 'D')} to ${timestamp(window.to - 1000, 'D')}, against the week before. ` +
          'Averages and peaks of periodic readings: a week with low coverage compares less reliably.',
        '24 equal time buckets per graph, Monday → Sunday; `·` means no reading. ' +
          `Graph scale: 0–100% or 0–100${NBSP}°C, and 0–${MEMORY_STALL_GRAPH_MAX}% for memory stall.`,
      ].join('\n'),
    )
    .addFields(
      {
        name: LABELS.cpu,
        value: digestMetric(
          current.summary.cpu,
          previous.summary.cpu,
          formatPercent,
          `${NBSP}percentage points`,
        ),
      },
      {
        name: LABELS.memory,
        value: digestMetric(
          current.summary.memory,
          previous.summary.memory,
          formatPercent,
          `${NBSP}percentage points`,
        ),
      },
      {
        name: LABELS.hottest,
        value: digestMetric(
          current.summary.temperature,
          previous.summary.temperature,
          formatTemperature,
          `${NBSP}°C`,
        ),
      },
      {
        name: `${LABELS.memoryStall} · some task waiting`,
        value:
          current.summary.memoryStall || previous.summary.memoryStall
            ? digestMetric(
                current.summary.memoryStall,
                previous.summary.memoryStall,
                formatPercent,
                `${NBSP}percentage points`,
              )
            : 'No memory stall readings in either week. Readings from before it was archived have none.',
      },
      {
        name: LABELS.coverage,
        value: [
          `This week: ${digestCoverage(current)}`,
          `Week before: ${digestCoverage(previous)}`,
        ].join('\n'),
      },
      {
        name: 'Alerts',
        value: [
          `This week: ${warningText(current.warnings, current, digest.alertsSince)}`,
          `Week before: ${warningText(previous.warnings, previous, digest.alertsSince)}`,
          'Warnings posted in the report channel; recoveries are not counted.',
        ].join('\n'),
      },
      {
        name: 'Cooling under load',
        value: coolingText(digest.underLoad.current, digest.underLoad.baseline),
      },
    );
  if (config.dashboardUrl)
    embed.addFields({
      name: 'Dashboard',
      value: `[Live readings and history](${config.dashboardUrl}/)`,
    });
  return embed;
}

// Replies for refused, waiting and failed commands. Grey means "not now", red means "broken".

export type Denial = 'guild' | 'owner' | 'owner-disabled';
export function deniedEmbed(reason: Denial): EmbedBuilder {
  if (reason === 'guild')
    return baseEmbed('Not available here', undefined, STATUS_COLORS.muted).setDescription(
      'This bot is configured for a different server.',
    );
  return baseEmbed('Owner only', undefined, STATUS_COLORS.muted).setDescription(
    reason === 'owner'
      ? 'This command is reserved for the configured bot owner.'
      : 'Owner commands are off until ADMIN_ID is configured.',
  );
}

export function cooldownEmbed(remainingMs: number, snapshot = false): EmbedBuilder {
  const wait = `Try again in ${plural(Math.max(1, Math.ceil(remainingMs / 1000)), 'second')}.`;
  return snapshot
    ? baseEmbed('Snapshot cooldown', undefined, STATUS_COLORS.muted).setDescription(
        `One manual snapshot per minute. ${wait}`,
      )
    : baseEmbed('Cooldown', undefined, STATUS_COLORS.muted).setDescription(
        `Each command has a 10-second cooldown per person. ${wait}`,
      );
}

export function notReadyEmbed(): EmbedBuilder {
  return baseEmbed('Still starting', undefined, STATUS_COLORS.muted).setDescription(
    'Optimon is connected but still setting up its commands. Try again in a minute. If this keeps happening, the owner can check the bot logs.',
  );
}

export function replacedEmbed(): EmbedBuilder {
  return baseEmbed('Command replaced', undefined, STATUS_COLORS.muted).setDescription(
    'This command was replaced by standalone commands such as `/stats`, `/history` and `/help`. Reopen the command picker to refresh the list.',
  );
}

export function pausedEmbed(until: number, config: Config, now = Date.now()): EmbedBuilder {
  // The weekly digest follows the pause like the hourly reports: one due in it is skipped.
  const digest = nextDigestAt(now);
  return baseEmbed('Scheduled reports paused').setDescription(
    `Paused until ${when(until)}.\n${keepsRunning(config)}. A bot restart clears the pause.` +
      (digest <= until ? ` The weekly digest due ${timestamp(digest, 'f')} is skipped.` : ''),
  );
}

export function resumedEmbed(config: Config, wasPaused: boolean): EmbedBuilder {
  const cadence = everyMinutes(config.intervalMinutes);
  return wasPaused
    ? baseEmbed('Scheduled reports resumed').setDescription(
        `Reports post ${cadence} again, from the next regular tick. Use \`/snapshot\` for a post now.`,
      )
    : baseEmbed('Reports were not paused', undefined, STATUS_COLORS.muted).setDescription(
        `Scheduled reports already post ${cadence}. Use \`/snapshot\` for a post now.`,
      );
}

export function snapshotPostedEmbed(config: Config): EmbedBuilder {
  return baseEmbed('Snapshot posted').setDescription(`Sent to <#${config.channelId}>.`);
}

/** Known failures get a hint; anything else stays generic so no internal detail leaks. */
export function failureEmbed(error: unknown): EmbedBuilder {
  const name = error instanceof Error ? error.name : '';
  const code = (error as { code?: unknown } | null)?.code;
  let detail: string;
  if (name === 'ArchiveQueryTimeout') detail = 'History is busy right now. Try again in a minute.';
  else if (['ArchiveReaderUnavailable', 'ArchiveQueryFailed', 'ArchiveReaderClosed'].includes(name))
    detail =
      'History could not be read right now. Try again in a minute; the owner can check the bot logs.';
  else if (name === 'ReportChannelMismatch')
    detail = 'The report channel is not set up for this server. The owner can check `CHANNEL_ID`.';
  else if (code === 50001 || code === 50013)
    detail =
      'Optimon lacks a permission in the report channel. The owner can check `/diagnostics`.';
  else detail = 'Something went wrong. Try again later; the owner can check the bot logs.';
  return baseEmbed('Command failed', undefined, STATUS_COLORS.error).setDescription(detail);
}
