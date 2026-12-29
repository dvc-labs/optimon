/**
 * The names Optimon uses for each reading in Discord. They match the dashboard's labels, so a
 * user who follows the /about or /help link sees the same words on both surfaces.
 */
export const LABELS = {
  cpu: 'CPU',
  memory: 'Memory',
  swap: 'Swap',
  load: 'Load 1/5/15 min',
  hottest: 'Hottest CPU sensor',
  hostUptime: 'Host uptime',
  monitorUptime: 'Monitor uptime',
  disk: 'Root filesystem',
  coverage: 'Monitoring coverage',
  pressure: 'Pressure stall',
  memoryStall: 'Memory stall',
  clock: 'CPU clock',
  throttling: 'Thermal throttling',
} as const;

/** The user-facing word for one archived or live sample. */
export const READING = 'reading';

/** The few ways Discord says that a value is missing. */
export const STATES = {
  /** The collector could not read the value. */
  notReported: 'Not reported',
  /** Nothing has happened yet, such as a first save or a first post. */
  noneYet: 'None yet',
  /** Switched off by configuration. */
  off: 'Off',
  /** Expected soon, such as the first gateway heartbeat. */
  waiting: 'Waiting',
} as const;

/** Embed side colours. Warning and OK match the dashboard's --warn and --live colours. */
export const STATUS_COLORS = {
  brand: 0x007db8,
  warn: 0xe8a43f,
  ok: 0x26bcc5,
  error: 0xd64541,
  muted: 0xa4aaa7,
} as const;

/** Collector names from metrics.ts mapped to the field names Discord shows for them. */
const COLLECTOR_LABELS: Record<string, string> = {
  'CPU usage': LABELS.cpu,
  Memory: LABELS.memory,
  'Host swap': LABELS.swap,
  'Host uptime': LABELS.hostUptime,
  'Load averages': 'Load',
  'CPU temperatures': 'CPU temperatures',
  'Host boot/process counters': 'Host boot time and runnable tasks',
  'Memory breakdown': 'Memory detail',
  'Disk space': LABELS.disk,
  'CPU pressure': 'CPU pressure stall',
  'Memory pressure': 'Memory pressure stall',
  'I/O pressure': 'I/O pressure stall',
  'CPU clock': LABELS.clock,
  'Thermal throttle counters': 'Thermal throttle counters',
};

/** Readable names for unreadable collectors; unknown names pass through unchanged. */
export function unavailableLabels(
  collectors: readonly string[],
  shown?: readonly string[],
): string[] {
  return [
    ...new Set(
      collectors
        .map((name) => COLLECTOR_LABELS[name] ?? name)
        .filter((label) => !shown || shown.includes(label)),
    ),
  ];
}

/** "Package id 0" → "CPU package", as on the dashboard; core sensors keep their "Core N". */
export function sensorName(label: string): string {
  return label.replace(/^Package id 0$/, 'CPU package').replace(/^Package id /, 'CPU package ');
}

/** A compact sensor name for narrow cells: "Package", "Package 1", "Core 3". */
export function shortSensorName(label: string): string {
  return label.replace(/^Package id 0$/, 'Package').replace(/^Package id (\d+)$/, 'Package $1');
}
