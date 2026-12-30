import { hottestTemperature, type Snapshot, type ThrottleRecent } from './metrics.js';

export const SAMPLE_INTERVAL_MS = 60_000;
export const SNAPSHOT_CACHE_MS = 15_000;

export class MetricsCache {
  private pending: Promise<Snapshot> | null = null;
  last: Snapshot | null = null;
  constructor(
    private readonly collect: () => Promise<Snapshot>,
    private readonly now: () => number = Date.now,
  ) {}

  async getSnapshot(): Promise<Snapshot> {
    const age = this.last ? this.now() - this.last.capturedAt.getTime() : Infinity;
    if (this.last && age >= 0 && age < SNAPSHOT_CACHE_MS) return this.last;
    if (this.pending) return this.pending;
    this.pending = this.collect();
    try {
      this.last = await this.pending;
      return this.last;
    } finally {
      this.pending = null;
    }
  }
}

export type ThermalEvent = 'hot' | 'recovered';
export const THERMAL_WARN_C = 80;
export const THERMAL_RECOVER_C = 75;
export class ThermalWatch {
  active = false;
  private hotSamples = 0;
  private coolSamples = 0;
  private lastAt: number | null = null;

  observe(snapshot: Snapshot): ThermalEvent | null {
    const at = snapshot.capturedAt.getTime();
    if (at === this.lastAt) return null;
    if (this.lastAt !== null && (at < this.lastAt || at - this.lastAt > 150_000)) {
      this.hotSamples = 0;
      this.coolSamples = 0;
    }
    this.lastAt = at;
    const value = hottestTemperature(snapshot);
    if (value === null) {
      this.hotSamples = 0;
      this.coolSamples = 0;
      return null;
    }
    this.hotSamples = value >= THERMAL_WARN_C ? Math.min(2, this.hotSamples + 1) : 0;
    this.coolSamples = value <= THERMAL_RECOVER_C ? Math.min(2, this.coolSamples + 1) : 0;
    if (!this.active && this.hotSamples >= 2) return 'hot';
    if (this.active && this.coolSamples >= 2) return 'recovered';
    return null;
  }

  // Commit only after Discord accepted the notification; failed sends can retry.
  confirm(event: ThermalEvent): void {
    this.active = event === 'hot';
    this.hotSamples = 0;
    this.coolSamples = 0;
  }
}

/**
 * A warning that needs `warnSamples` background readings in a row past the warning level, and a
 * recovery that needs `recoverSamples` (by default as many) past the (lower) recovery level. A
 * missing reading, a repeated timestamp or a gap of over 150 seconds breaks the streak, so
 * neither can be established by chance. The state changes only once Discord accepted the notice
 * (confirm), so a failed send stays eligible and retries on a later sample.
 */
abstract class SustainedWatch {
  active = false;
  private samples = 0;
  private lastAt: number | null = null;
  constructor(
    private readonly warnSamples: number,
    private readonly recoverSamples = warnSamples,
  ) {}
  /** Whether this reading counts towards the next transition; null or false breaks the streak. */
  protected abstract crossing(snapshot: Snapshot, active: boolean): boolean;
  observe(snapshot: Snapshot): ThermalEvent | null {
    const at = snapshot.capturedAt.getTime();
    if (at === this.lastAt) return null;
    if (this.lastAt !== null && (at < this.lastAt || at - this.lastAt > 150_000)) this.samples = 0;
    this.lastAt = at;
    const needed = this.active ? this.recoverSamples : this.warnSamples;
    this.samples = this.crossing(snapshot, this.active) ? Math.min(needed, this.samples + 1) : 0;
    return this.samples >= needed ? (this.active ? 'recovered' : 'hot') : null;
  }
  confirm(event: ThermalEvent): void {
    this.active = event === 'hot';
    this.samples = 0;
  }
}

/**
 * The CPU at its limit for a while: warn at 95% in five readings in a row, at least four minutes
 * as the readings are about a minute apart, so a short build or test at full load passes without
 * a notice; recover at 80% in two.
 */
export const CPU_WARN_PERCENT = 95;
export const CPU_RECOVER_PERCENT = 80;
export const CPU_WARN_SAMPLES = 5;
export const CPU_RECOVER_SAMPLES = 2;
export class CpuWatch extends SustainedWatch {
  constructor() {
    super(CPU_WARN_SAMPLES, CPU_RECOVER_SAMPLES);
  }
  protected crossing(snapshot: Snapshot, active: boolean): boolean {
    const value = snapshot.cpuPercent;
    return value !== null && (active ? value <= CPU_RECOVER_PERCENT : value >= CPU_WARN_PERCENT);
  }
}

export const DISK_WARN_PERCENT = 90;
export const DISK_RECOVER_PERCENT = 85;
export class DiskWatch extends SustainedWatch {
  constructor() {
    super(2);
  }
  protected crossing(snapshot: Snapshot, active: boolean): boolean {
    const value = snapshot.disk?.percent ?? null;
    return value !== null && (active ? value <= DISK_RECOVER_PERCENT : value >= DISK_WARN_PERCENT);
  }
}

/**
 * Memory in use, from MemAvailable as on the dashboard (page cache the kernel can reclaim does
 * not count): warn at 90%, recover at 80%.
 */
export const MEMORY_WARN_PERCENT = 90;
export const MEMORY_RECOVER_PERCENT = 80;
/**
 * Memory stall: the share of the last minute in which every running task waited for memory at
 * once (PSI memory "full", avg60). Anything above zero means work stood still on reclaim or swap,
 * which a high but harmless percentage in use cannot show. The one-minute average, not the
 * jumpy ten-second one, matches the sample interval.
 */
export const MEMORY_STALL_WARN_PERCENT = 5;
export const MEMORY_STALL_RECOVER_PERCENT = 1;
/** Readings in a row before a memory warning or recovery: image builds on the host spike briefly. */
export const MEMORY_SAMPLES = 3;

/**
 * Critically short on memory, by what is left rather than a share: under 256 MiB available in
 * two readings in a row is critical, whatever the machine's size; above 512 MiB in two is
 * recovered. It is separate from the 90% warning, which needs three readings: after a sharp drop
 * this one can come first.
 */
export const MEMORY_CRITICAL_BYTES = 256 * 1024 ** 2;
export const MEMORY_CRITICAL_RECOVER_BYTES = 512 * 1024 ** 2;
export const MEMORY_CRITICAL_SAMPLES = 2;
export class MemoryCriticalWatch extends SustainedWatch {
  constructor() {
    super(MEMORY_CRITICAL_SAMPLES);
  }
  protected crossing(snapshot: Snapshot, active: boolean): boolean {
    const available = snapshot.memory?.available ?? null;
    return (
      available !== null &&
      (active ? available > MEMORY_CRITICAL_RECOVER_BYTES : available < MEMORY_CRITICAL_BYTES)
    );
  }
}

/** The memory stall the alert watches, or null when the kernel does not report it. */
export function memoryStall(snapshot: Snapshot): number | null {
  return snapshot.pressure?.memory?.full?.avg60 ?? null;
}

/** Why memory counts as short right now: high use, stalled work, or both. Empty when neither. */
export function memoryWarnings(snapshot: Snapshot): ('used' | 'stall')[] {
  const percent = snapshot.memory?.percent ?? null;
  const stall = memoryStall(snapshot);
  const reasons: ('used' | 'stall')[] = [];
  if (percent !== null && percent >= MEMORY_WARN_PERCENT) reasons.push('used');
  if (stall !== null && stall >= MEMORY_STALL_WARN_PERCENT) reasons.push('stall');
  return reasons;
}

/**
 * Warns when memory use or memory stall stays at its warning level. Recovery needs both at or
 * below their recovery levels, and a memory reading: an unreadable meminfo is no evidence of
 * recovery. A kernel without pressure stall information leaves the decision to memory use.
 */
export class MemoryWatch extends SustainedWatch {
  constructor() {
    super(MEMORY_SAMPLES);
  }
  protected crossing(snapshot: Snapshot, active: boolean): boolean {
    if (!active) return memoryWarnings(snapshot).length > 0;
    const percent = snapshot.memory?.percent ?? null;
    const stall = memoryStall(snapshot);
    return (
      percent !== null &&
      percent <= MEMORY_RECOVER_PERCENT &&
      (stall === null || stall <= MEMORY_STALL_RECOVER_PERCENT)
    );
  }
}

/** A throttle warning recovers after this long without a new throttle event. */
export const THROTTLE_QUIET_MINUTES = 30;
/** "Recent" throttling, as /stats and the dashboard show it. */
export const THROTTLE_RECENT_MINUTES = 60;
/** The throttling a warning is about: its first and latest new events and how many came. */
export interface ThrottleEpisode {
  startedAt: number;
  lastAt: number;
  coreEvents: number;
  /** Null when the kernel has no package counter. */
  packageEvents: number | null;
}
interface ThrottleIncrease {
  at: number;
  core: number;
  package: number | null;
}
function episodeOf(increases: readonly ThrottleIncrease[]): ThrottleEpisode | null {
  if (!increases.length) return null;
  const packages = increases.map((value) => value.package).filter((value) => value !== null);
  return {
    startedAt: increases[0]!.at,
    lastAt: increases.at(-1)!.at,
    coreEvents: increases.reduce((total, value) => total + value.core, 0),
    packageEvents: packages.length ? packages.reduce((total, value) => total + value, 0) : null,
  };
}

/**
 * Thermal throttling. The kernel counts throttle events since boot, so a count that rose between
 * two readings is a throttle that already happened: the first rise warns at once, with no streak
 * to wait for. The warning does not repeat while new events keep coming, and recovers after
 * THROTTLE_QUIET_MINUTES without one, so one episode posts one warning and one recovery however
 * often the CPU throttles within it. Counters that fall (a reboot) and CPUs that come or go only
 * move the baseline. As with the other watches, the state changes only once Discord accepted the
 * notice, so a failed send retries on a later sample.
 *
 * Every collected snapshot is recorded, not only the background samples, and the watch also
 * counts the events of the last hour for /stats and the dashboard. The count lives in the bot
 * process: after a restart it reaches back only to the restart.
 */
export class ThrottleWatch {
  active = false;
  /** The throttling being warned about, from its first new event until its recovery is sent. */
  episode: ThrottleEpisode | null = null;
  private previous: Record<string, number> | null = null;
  private since: number | null = null;
  private lastAt: number | null = null;
  private increases: ThrottleIncrease[] = [];
  /** The episode's last event when its recovery was reported; later events start a new one. */
  private recoveryAt: number | null = null;

  /** Compare the counters with the previous reading; then count the events of the last hour. */
  record(snapshot: Snapshot): ThrottleRecent | null {
    const throttle = snapshot.throttle;
    if (!throttle) return null;
    const at = snapshot.capturedAt.getTime();
    if (at !== this.lastAt) {
      this.lastAt = at;
      this.compare(throttle.counters, throttle.packageEvents !== null, at);
    }
    const recent = this.increases.filter(
      (value) => at - value.at < THROTTLE_RECENT_MINUTES * 60_000,
    );
    const window = episodeOf(recent);
    return {
      coreEvents: window?.coreEvents ?? 0,
      packageEvents: throttle.packageEvents === null ? null : (window?.packageEvents ?? 0),
      minutes: Math.min(
        THROTTLE_RECENT_MINUTES,
        Math.max(0, Math.floor((at - (this.since ?? at)) / 60_000)),
      ),
    };
  }

  private compare(counters: Record<string, number>, packages: boolean, at: number): void {
    const previous = this.previous;
    this.previous = { ...counters };
    if (!previous) {
      this.since = at;
      return;
    }
    let core = 0;
    let pkg = 0;
    for (const [key, value] of Object.entries(counters)) {
      const before = previous[key];
      // A CPU that just came online has no baseline yet; its count since boot is not news.
      if (before === undefined) continue;
      // Counters only fall when they restart: count again from this reading.
      if (value < before) {
        this.since = at;
        this.increases = [];
        return;
      }
      if (key.startsWith('core ')) core += value - before;
      else pkg += value - before;
    }
    // Keep what the last hour and an unconfirmed episode still need, and no more.
    const keepFrom = Math.min(
      at - THROTTLE_RECENT_MINUTES * 60_000,
      this.recoveryAt ?? Number.POSITIVE_INFINITY,
    );
    this.increases = this.increases.filter((value) => value.at >= keepFrom).slice(-1024);
    if (!core && !pkg) return;
    const increase = { at, core, package: packages ? pkg : null };
    this.increases.push(increase);
    const episode = this.episode;
    this.episode = episode
      ? (episodeOf([
          { at: episode.startedAt, core: episode.coreEvents, package: episode.packageEvents },
          increase,
        ]) as ThrottleEpisode)
      : episodeOf([increase]);
  }

  observe(snapshot: Snapshot): ThermalEvent | null {
    this.record(snapshot);
    if (!this.episode) return null;
    if (!this.active) return 'hot';
    // Recovery needs a reading of the counters and nothing new for the quiet time.
    const quiet = snapshot.capturedAt.getTime() - this.episode.lastAt;
    if (!snapshot.throttle || quiet < THROTTLE_QUIET_MINUTES * 60_000) return null;
    this.recoveryAt = this.episode.lastAt;
    return 'recovered';
  }

  confirm(event: ThermalEvent): void {
    if (event === 'hot') {
      this.active = true;
      return;
    }
    this.active = false;
    // Throttling that came back while the recovery was being sent is a new episode.
    const after = this.recoveryAt;
    this.episode = after === null ? null : episodeOf(this.increases.filter((v) => v.at > after));
    this.recoveryAt = null;
  }
}
