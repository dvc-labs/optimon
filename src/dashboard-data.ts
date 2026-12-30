import type { DailyCoverage, MonitoringAvailability } from './availability.js';
import { isJobLabel, JOB_STATUSES, type JobStatus } from './job-label.js';
import type {
  CpuClock,
  CpuDetails,
  MemoryBreakdown,
  PressureAverages,
  ThrottleRecent,
} from './metrics.js';
/** The only data contract allowed across the public/private container boundary. */
export const PUBLIC_SCHEMA = 1;
export const PUBLIC_FILE_LIMIT = 256 * 1024;
export const PUBLIC_STALE_MS = 180_000;
export const PUBLIC_HISTORY_MS = 300_000;
export const PUBLIC_BUCKETS = 96;
/** Days in the public coverage calendar; /outages draws the last 30 of them. */
export const CALENDAR_DAYS = 90;
/** CPU sensor labels allowed in the public export. The writer filters and the reader validates with it. */
export const TEMPERATURE_LABEL = /^(Package id \d+|Core \d+|temp\d+)$/;
/** Job records in the public export: the newest, and only those that last long enough to see. */
export const PUBLIC_JOB_LIMIT = 200;
export const PUBLIC_JOB_MIN_MS = 60_000;
/** The export holds jobs of the last year, the longest window with a fixed length. */
export const PUBLIC_JOB_HISTORY_MS = 365 * 86_400_000;
export const DASHBOARD_WINDOWS = [
  { key: '1h', minutes: 60 },
  { key: '6h', minutes: 360 },
  { key: '24h', minutes: 1440 },
  { key: '7d', minutes: 10080 },
  { key: '30d', minutes: 43200 },
  { key: '365d', minutes: 525600 },
  { key: 'all', minutes: 0 },
] as const;
export interface PublicPoint {
  at: number;
  cpu: number | null;
  memory: number | null;
  temperature: number | null;
  /** Memory stall (PSI memory "some" avg10), averaged per slice; null before it was archived. */
  memoryStall: number | null;
}
export interface PublicAggregate {
  count: number;
  min: number;
  mean: number;
  max: number;
}
export interface PublicWindow {
  key: string;
  from: number;
  to: number;
  count: number;
  cpu: PublicAggregate | null;
  memory: PublicAggregate | null;
  temperature: PublicAggregate | null;
  memoryStall: PublicAggregate | null;
  points: PublicPoint[];
}
/**
 * A job on the host, as the dashboard may show it: its name, when it ran, how it ended and its
 * memory peak. The record's id and exit code stay private: an id may contain a user name.
 */
export interface PublicJob {
  label: string;
  startedAt: number;
  endedAt: number | null;
  status: JobStatus;
  peakMemoryBytes: number | null;
}
export interface PublicHistory {
  generatedAt: number;
  firstAt: number | null;
  lastAt: number | null;
  totalSamples: number;
  /** The first archived memory stall reading; the archive before it has none. */
  memoryStallFirstAt: number | null;
  windows: PublicWindow[];
  availability: MonitoringAvailability | null;
  /** Oldest first. Absent from older writers, which read as no jobs. */
  jobs: PublicJob[];
}
/** Pressure stall averages only; the microsecond totals since boot stay private. */
export interface PublicPressure {
  some: PressureAverages;
  full: PressureAverages | null;
}
export interface PublicPressureSet {
  cpu: PublicPressure | null;
  memory: PublicPressure | null;
  io: PublicPressure | null;
}
/** Thermal throttling since boot, and as the monitor counted it lately; no per-core counters. */
export interface PublicThrottle {
  coreEvents: number;
  packageEvents: number | null;
  coreMs: number | null;
  packageMs: number | null;
  recent: ThrottleRecent | null;
}
interface PublicMemory {
  total: number;
  used: number;
  available: number;
  percent: number;
}
export interface PublicData {
  schema: 1;
  version: string;
  generatedAt: number;
  thermalWarnC: number;
  thermalRecoverC: number;
  /** The CPU and critical memory warning levels the bot alerts on; absent from older writers. */
  cpuWarnPercent: number | null;
  memoryCriticalBytes: number | null;
  live: {
    capturedAt: number;
    hostUptime: number | null;
    botUptime: number;
    cpuPercent: number | null;
    cores: number | null;
    memory: PublicMemory | null;
    swap: PublicMemory | null;
    load: number[] | null;
    temperatures: { label: string; celsius: number }[];
    bootTime: number | null;
    runnableTasks: number | null;
    cpuDetails: CpuDetails | null;
    memoryBreakdown: MemoryBreakdown | null;
    disk: PublicMemory | null;
    pressure: PublicPressureSet | null;
    cpuClock: CpuClock | null;
    throttle: PublicThrottle | null;
  };
  history: PublicHistory | null;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('InvalidPublicData');
  return value as Record<string, unknown>;
}
function numeric(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw new Error('InvalidPublicData');
  return value;
}
function nullable(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
  return value === null ? null : numeric(value, min, max);
}
function memory(value: unknown): PublicMemory | null {
  if (value === null) return null;
  const v = object(value);
  const total = numeric(v.total);
  return {
    total,
    used: numeric(v.used, 0, total),
    available: numeric(v.available, 0, total),
    percent: numeric(v.percent, 0, 100),
  };
}
function aggregate(value: unknown, min: number, max: number): PublicAggregate | null {
  if (value === null) return null;
  const v = object(value);
  return {
    count: numeric(v.count),
    min: numeric(v.min, min, max),
    mean: numeric(v.mean, min, max),
    max: numeric(v.max, min, max),
  };
}

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A real calendar date as YYYY-MM-DD: 2026-02-30 is refused. */
function calendarDay(value: unknown): string {
  const match = typeof value === 'string' ? DAY_PATTERN.exec(value) : null;
  if (!match) throw new Error('InvalidPublicData');
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    throw new Error('InvalidPublicData');
  return value as string;
}
/** Absent from older writers. At most CALENDAR_DAYS days, each once and in order. */
function daily(value: unknown): DailyCoverage[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > CALENDAR_DAYS) throw new Error('InvalidPublicData');
  let previous = '';
  return value.map((raw) => {
    const entry = object(raw);
    const day = calendarDay(entry.day);
    if (day <= previous) throw new Error('InvalidPublicData');
    previous = day;
    return { day, coveragePercent: nullable(entry.coveragePercent, 0, 100) };
  });
}

function availability(value: unknown): MonitoringAvailability | null {
  if (value === undefined || value === null) return null;
  const v = object(value);
  if (!Array.isArray(v.windows) || v.windows.length !== 2) throw new Error('InvalidPublicData');
  return {
    generatedAt: numeric(v.generatedAt),
    firstAt: nullable(v.firstAt),
    lastAt: nullable(v.lastAt),
    windows: v.windows.map((raw, i) => {
      const w = object(raw);
      if (w.days !== [7, 30][i] || !Array.isArray(w.recentGaps) || w.recentGaps.length > 5)
        throw new Error('InvalidPublicData');
      const observedMs = numeric(w.observedMs);
      return {
        days: numeric(w.days),
        from: numeric(w.from),
        to: numeric(w.to),
        observedFrom: nullable(w.observedFrom),
        observedMs,
        coveredMs: numeric(w.coveredMs, 0, observedMs),
        coveragePercent: nullable(w.coveragePercent, 0, 100),
        gapCount: numeric(w.gapCount),
        missingMs: numeric(w.missingMs, 0, observedMs),
        recentGaps: w.recentGaps.map((rawGap) => {
          const gap = object(rawGap);
          return {
            lastSeenAt: numeric(gap.lastSeenAt),
            resumedAt: nullable(gap.resumedAt),
            durationMs: numeric(gap.durationMs),
          };
        }),
      };
    }),
    daily: daily(v.daily),
  };
}

function cpuDetails(value: unknown): CpuDetails | null {
  if (value === undefined || value === null) return null;
  const v = object(value);
  if (!Array.isArray(v.perCore) || v.perCore.length > 128) throw new Error('InvalidPublicData');
  return {
    iowaitPercent: nullable(v.iowaitPercent, 0, 100),
    stealPercent: nullable(v.stealPercent, 0, 100),
    perCore: v.perCore.map((raw) => {
      const core = object(raw);
      const id = numeric(core.id, 0, 4095);
      if (!Number.isInteger(id)) throw new Error('InvalidPublicData');
      return { id, percent: nullable(core.percent, 0, 100) };
    }),
  };
}
function breakdown(value: unknown): MemoryBreakdown | null {
  if (value === undefined || value === null) return null;
  const v = object(value);
  return {
    free: nullable(v.free),
    cached: nullable(v.cached),
    buffers: nullable(v.buffers),
    slab: nullable(v.slab),
    reclaimableSlab: nullable(v.reclaimableSlab),
    unreclaimableSlab: nullable(v.unreclaimableSlab),
    kernelStack: nullable(v.kernelStack),
    pageTables: nullable(v.pageTables),
  };
}
function averages(value: unknown): PressureAverages {
  const v = object(value);
  return {
    avg10: numeric(v.avg10, 0, 100),
    avg60: numeric(v.avg60, 0, 100),
    avg300: numeric(v.avg300, 0, 100),
  };
}
function pressure(value: unknown, withFull: boolean): PublicPressure | null {
  if (value === undefined || value === null) return null;
  const v = object(value);
  return {
    some: averages(v.some),
    full: !withFull || v.full === undefined || v.full === null ? null : averages(v.full),
  };
}
/** Absent from older writers. System-wide CPU "full" has no meaning, so it is never published. */
function pressureSet(value: unknown): PublicPressureSet | null {
  if (value === undefined || value === null) return null;
  const v = object(value);
  return {
    cpu: pressure(v.cpu, false),
    memory: pressure(v.memory, true),
    io: pressure(v.io, true),
  };
}
function integer(value: unknown, min: number, max: number): number {
  const number = numeric(value, min, max);
  if (!Number.isInteger(number)) throw new Error('InvalidPublicData');
  return number;
}
function nullableInteger(value: unknown, min: number, max: number): number | null {
  return value === undefined || value === null ? null : integer(value, min, max);
}
/** A clock in whole MHz between 1 MHz and 100 GHz. */
const clock = (value: unknown) => nullableInteger(value, 1, 100_000);
/** Absent from older writers. At most 128 CPUs, each with its topology ids and clock. */
function cpuClock(value: unknown): CpuClock | null {
  if (value === undefined || value === null) return null;
  const v = object(value);
  if (!Array.isArray(v.perCpu) || v.perCpu.length > 128) throw new Error('InvalidPublicData');
  return {
    perCpu: v.perCpu.map((raw) => {
      const cpu = object(raw);
      return {
        id: integer(cpu.id, 0, 4095),
        packageId: nullableInteger(cpu.packageId, 0, 2 ** 31),
        coreId: nullableInteger(cpu.coreId, 0, 2 ** 31),
        mhz: clock(cpu.mhz),
      };
    }),
    averageMhz: clock(v.averageMhz),
    minMhz: clock(v.minMhz),
    maxMhz: clock(v.maxMhz),
  };
}
/** Absent from older writers. Counts since boot, and the monitor's own recent count. */
function throttle(value: unknown): PublicThrottle | null {
  if (value === undefined || value === null) return null;
  const v = object(value);
  const count = (raw: unknown) => integer(raw, 0, Number.MAX_SAFE_INTEGER);
  const recent = v.recent === undefined || v.recent === null ? null : object(v.recent);
  return {
    coreEvents: count(v.coreEvents),
    packageEvents: v.packageEvents === null ? null : count(v.packageEvents),
    coreMs: v.coreMs === null ? null : count(v.coreMs),
    packageMs: v.packageMs === null ? null : count(v.packageMs),
    recent: recent && {
      coreEvents: count(recent.coreEvents),
      packageEvents: recent.packageEvents === null ? null : count(recent.packageEvents),
      minutes: integer(recent.minutes, 0, 60),
    },
  };
}
function jobs(value: unknown): PublicJob[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > PUBLIC_JOB_LIMIT)
    throw new Error('InvalidPublicData');
  let previous = 0;
  return value.map((raw) => {
    const v = object(raw);
    const startedAt = integer(v.startedAt, previous, 8_640_000_000_000_000);
    const endedAt = nullableInteger(v.endedAt, startedAt, 8_640_000_000_000_000);
    const status = v.status as JobStatus;
    if (!isJobLabel(v.label) || !JOB_STATUSES.includes(status))
      throw new Error('InvalidPublicData');
    // Finished jobs have an end; running and interrupted ones do not.
    if ((endedAt === null) !== (status === 'running' || status === 'interrupted'))
      throw new Error('InvalidPublicData');
    previous = startedAt;
    return {
      label: v.label,
      startedAt,
      endedAt,
      status,
      peakMemoryBytes: nullableInteger(v.peakMemoryBytes, 0, 2 ** 50),
    };
  });
}
/** Reconstruct, never forward arbitrary properties from the writer or a future schema. */
export function parsePublicHistory(value: unknown): PublicHistory {
  const v = object(value);
  if (!Array.isArray(v.windows) || v.windows.length !== DASHBOARD_WINDOWS.length)
    throw new Error('InvalidPublicData');
  return {
    generatedAt: numeric(v.generatedAt),
    firstAt: nullable(v.firstAt),
    lastAt: nullable(v.lastAt),
    totalSamples: numeric(v.totalSamples),
    // Older writers have no memory stall: absent reads as none recorded.
    memoryStallFirstAt: nullable(v.memoryStallFirstAt ?? null),
    availability: availability(v.availability),
    jobs: jobs(v.jobs),
    windows: v.windows.map((raw, index) => {
      const w = object(raw);
      if (
        w.key !== DASHBOARD_WINDOWS[index]!.key ||
        !Array.isArray(w.points) ||
        w.points.length !== PUBLIC_BUCKETS
      )
        throw new Error('InvalidPublicData');
      return {
        key: DASHBOARD_WINDOWS[index]!.key,
        from: numeric(w.from),
        to: numeric(w.to),
        count: numeric(w.count),
        cpu: aggregate(w.cpu, 0, 100),
        memory: aggregate(w.memory, 0, 100),
        temperature: aggregate(w.temperature, -30, 150),
        memoryStall: aggregate(w.memoryStall ?? null, 0, 100),
        points: w.points.map((rawPoint) => {
          const p = object(rawPoint);
          return {
            at: numeric(p.at),
            cpu: nullable(p.cpu, 0, 100),
            memory: nullable(p.memory, 0, 100),
            temperature: nullable(p.temperature, -30, 150),
            memoryStall: nullable(p.memoryStall ?? null, 0, 100),
          };
        }),
      };
    }),
  };
}
export function parsePublicData(value: unknown): PublicData {
  const v = object(value);
  const live = object(v.live);
  if (
    v.schema !== PUBLIC_SCHEMA ||
    typeof v.version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(v.version) ||
    !Array.isArray(live.temperatures) ||
    live.temperatures.length > 12
  )
    throw new Error('InvalidPublicData');
  if (live.load !== null && (!Array.isArray(live.load) || live.load.length !== 3))
    throw new Error('InvalidPublicData');
  return {
    schema: PUBLIC_SCHEMA,
    version: v.version,
    generatedAt: numeric(v.generatedAt),
    thermalWarnC: numeric(v.thermalWarnC, 0, 150),
    thermalRecoverC: numeric(v.thermalRecoverC, 0, 150),
    cpuWarnPercent: nullable(v.cpuWarnPercent ?? null, 1, 100),
    memoryCriticalBytes: nullable(v.memoryCriticalBytes ?? null, 1, 2 ** 50),
    live: {
      capturedAt: numeric(live.capturedAt),
      hostUptime: nullable(live.hostUptime),
      botUptime: numeric(live.botUptime),
      cpuPercent: nullable(live.cpuPercent, 0, 100),
      cores: nullable(live.cores, 1, 4096),
      memory: memory(live.memory),
      swap: memory(live.swap),
      load: live.load === null ? null : (live.load as unknown[]).map((n) => numeric(n)),
      temperatures: live.temperatures.map((raw) => {
        const t = object(raw);
        if (typeof t.label !== 'string' || !TEMPERATURE_LABEL.test(t.label))
          throw new Error('InvalidPublicData');
        return { label: t.label, celsius: numeric(t.celsius, -30, 150) };
      }),
      bootTime: nullable(live.bootTime ?? null),
      runnableTasks: nullable(live.runnableTasks ?? null),
      cpuDetails: cpuDetails(live.cpuDetails),
      memoryBreakdown: breakdown(live.memoryBreakdown),
      disk: memory(live.disk ?? null),
      pressure: pressureSet(live.pressure),
      cpuClock: cpuClock(live.cpuClock),
      throttle: throttle(live.throttle),
    },
    history: v.history === null ? null : parsePublicHistory(v.history),
  };
}
