import { hottestTemperature, type Snapshot } from './metrics.js';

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
 * A warning that needs `samples` background readings in a row past the warning level, and a
 * recovery that needs as many past the (lower) recovery level. A missing reading, a repeated
 * timestamp or a gap of over 150 seconds breaks the streak, so neither can be established by
 * chance. The state changes only once Discord accepted the notice (confirm), so a failed send
 * stays eligible and retries on a later sample.
 */
abstract class SustainedWatch {
  active = false;
  private samples = 0;
  private lastAt: number | null = null;
  constructor(private readonly needed: number) {}
  /** Whether this reading counts towards the next transition; null or false breaks the streak. */
  protected abstract crossing(snapshot: Snapshot, active: boolean): boolean;
  observe(snapshot: Snapshot): ThermalEvent | null {
    const at = snapshot.capturedAt.getTime();
    if (at === this.lastAt) return null;
    if (this.lastAt !== null && (at < this.lastAt || at - this.lastAt > 150_000)) this.samples = 0;
    this.lastAt = at;
    this.samples = this.crossing(snapshot, this.active)
      ? Math.min(this.needed, this.samples + 1)
      : 0;
    return this.samples >= this.needed ? (this.active ? 'recovered' : 'hot') : null;
  }
  confirm(event: ThermalEvent): void {
    this.active = event === 'hot';
    this.samples = 0;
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
/** Readings in a row before a memory warning or recovery: image builds on the host spike briefly. */
export const MEMORY_SAMPLES = 3;

/** Why memory counts as short right now. Empty when it does not. */
export function memoryWarnings(snapshot: Snapshot): 'used'[] {
  const percent = snapshot.memory?.percent ?? null;
  return percent !== null && percent >= MEMORY_WARN_PERCENT ? ['used'] : [];
}

/**
 * Warns when memory use stays at its warning level. Recovery needs a memory reading at or below
 * the recovery level: an unreadable meminfo is no evidence of recovery.
 */
export class MemoryWatch extends SustainedWatch {
  constructor() {
    super(MEMORY_SAMPLES);
  }
  protected crossing(snapshot: Snapshot, active: boolean): boolean {
    if (!active) return memoryWarnings(snapshot).length > 0;
    const percent = snapshot.memory?.percent ?? null;
    return percent !== null && percent <= MEMORY_RECOVER_PERCENT;
  }
}
