import { loadConfig } from '../dist/config.js';
import { digestWindow, weekStart } from '../dist/digest.js';

export const ownerId = '444444444444444444';
export function config(overrides = {}) {
  return loadConfig({
    DISCORD_TOKEN: 'fixture-token-never-send',
    APPLICATION_ID: '111111111111111111',
    GUILD_ID: '222222222222222222',
    CHANNEL_ID: '333333333333333333',
    ADMIN_ID: ownerId,
    ...overrides,
  });
}

export function snapshot(overrides = {}) {
  return {
    capturedAt: new Date('2026-10-24T12:00:00Z'),
    hostUptime: 90000,
    botUptime: 30,
    bootTime: new Date('2026-10-23T11:00:00Z').getTime(),
    runnableTasks: 1,
    cpuDetails: { iowaitPercent: 0.5, stealPercent: 0, perCore: [{ id: 0, percent: 5 }] },
    memoryBreakdown: {
      free: 6 * 1024 ** 3,
      cached: 512 * 1024 ** 2,
      buffers: 1024 ** 2,
      slab: 100 * 1024 ** 2,
      reclaimableSlab: 20 * 1024 ** 2,
      unreclaimableSlab: 80 * 1024 ** 2,
      kernelStack: 1024 ** 2,
      pageTables: 1024 ** 2,
    },
    disk: null,
    cpuPercent: 5,
    cores: 6,
    memory: { total: 8 * 1024 ** 3, used: 1024 ** 3, available: 7 * 1024 ** 3, percent: 12.5 },
    swap: { total: 4 * 1024 ** 3, free: 4 * 1024 ** 3, used: 0, percent: 0 },
    load: [0.1, 0.2, 0.3],
    temperatures: [{ label: 'Package id 0', celsius: 31 }],
    unavailable: [],
    pressure: pressure(),
    cpuClock: cpuClock(),
    throttle: throttle(),
    ...overrides,
  };
}

/** The CPU tree: one MHz figure per logical CPU, on one package with a core id each. */
export function cpuClock(mhz = [2573], { minMhz = 800, maxMhz = 3300, coreIds } = {}) {
  const clocks = mhz.filter((value) => value !== null);
  return {
    perCpu: mhz.map((value, id) => ({ id, packageId: 0, coreId: coreIds?.[id] ?? id, mhz: value })),
    averageMhz: clocks.length
      ? Math.round(clocks.reduce((total, value) => total + value, 0) / clocks.length)
      : null,
    minMhz,
    maxMhz,
  };
}

/** Thermal throttle counters since boot, by core and package, with the monitor's recent count. */
export function throttle({
  core = 0,
  pkg = 0,
  coreMs = 0,
  packageMs = 0,
  recent = { coreEvents: 0, packageEvents: 0, minutes: 60 },
} = {}) {
  return {
    coreEvents: core,
    packageEvents: pkg,
    coreMs,
    packageMs,
    counters: { 'core 0/0': core, ...(pkg === null ? {} : { 'package 0': pkg }) },
    recent,
  };
}

/** Pressure stall averages over 10 s, 1 min and 5 min. CPU has no "all" (full) line. */
export function pressure({
  cpu = [1.5, 2.25, 2.75],
  memory = [0.12, 0.05, 0.01],
  memoryFull = [0, 0, 0],
} = {}) {
  const averages = ([avg10, avg60, avg300]) => ({ avg10, avg60, avg300 });
  return {
    cpu: { some: averages(cpu), full: null },
    memory: { some: averages(memory), full: averages(memoryFull) },
    io: { some: averages([0.3, 0.42, 0.38]), full: averages([0.1, 0.21, 0.2]) },
  };
}

export function telemetryStatus(overrides = {}) {
  return {
    healthy: true,
    lastSavedAt: Date.now(),
    metricCount: 100,
    commandCount: 0,
    firstAt: null,
    recoveries: 0,
    pendingSamples: 0,
    auditFailures: 0,
    droppedSamples: 0,
    ...overrides,
  };
}
export function historySummary(overrides = {}) {
  const at = snapshot().capturedAt.getTime();
  const metric = { count: 1, min: 5, mean: 5, max: 5, graph: '▁'.repeat(24) };
  return {
    minutes: 1440,
    count: 1,
    firstAt: at,
    lastAt: at,
    cpu: { ...metric },
    memory: { ...metric },
    temperature: { ...metric },
    memoryStall: { ...metric },
    ...overrides,
  };
}

/** One week of a weekly digest: a full week of readings, fully covered, without warnings. */
export function digestWeek(from, to, overrides = {}) {
  const { minutes: _minutes, ...summary } = historySummary({
    count: 10080,
    firstAt: from,
    lastAt: to - 60_000,
  });
  return {
    from,
    to,
    summary,
    coverage: {
      from,
      to,
      observedFrom: from,
      observedMs: to - from,
      coveredMs: to - from,
      coveragePercent: 100,
      gapCount: 0,
      missingMs: 0,
      recentGaps: [],
    },
    warnings: { thermal: 0, throttle: 0, cpu: 0, memoryCritical: 0, memory: 0, disk: 0 },
    ...overrides,
  };
}
/** The digest of the week before the snapshot fixture's Saturday, in the local time zone. */
export function weeklyDigest(overrides = {}) {
  const window = digestWindow(weekStart(snapshot().capturedAt.getTime()));
  const load = { count: 0, temperature: null, peak: null, cpu: null };
  return {
    generatedAt: window.to + 9 * 3600_000,
    window,
    current: digestWeek(window.from, window.to),
    previous: digestWeek(window.previousFrom, window.from),
    alertsSince: window.baselineFrom,
    underLoad: { current: { ...load }, baseline: { ...load } },
    ...overrides,
  };
}
