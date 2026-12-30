/** Every kind of post Optimon makes in the report channel (not slash-command replies). */
export const POST_KINDS = [
  'scheduled',
  'startup',
  'manual',
  'thermal',
  'disk',
  'memory',
  'throttle',
  'cpu',
  'memoryCritical',
  'digest',
  'job',
] as const;
export type PostKind = (typeof POST_KINDS)[number];
export type PostFailures = Record<PostKind, number>;

export interface ReportStatus {
  pausedUntil: number | null;
  lastReportAt: number | null;
  /** Failed channel posts by kind; each failure is counted once. */
  failures: PostFailures;
}

export class ReportControls {
  private pauseUntil = 0;
  lastReportAt: number | null = null;
  readonly failures: PostFailures = {
    scheduled: 0,
    startup: 0,
    manual: 0,
    thermal: 0,
    disk: 0,
    memory: 0,
    throttle: 0,
    cpu: 0,
    memoryCritical: 0,
    digest: 0,
    job: 0,
  };

  recordFailure(kind: PostKind): void {
    this.failures[kind]++;
  }

  pause(minutes: number, now = Date.now()): number {
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) {
      throw new Error('Pause duration must be 5 to 1440 minutes.');
    }
    this.pauseUntil = now + minutes * 60_000;
    return this.pauseUntil;
  }
  resume(): void {
    this.pauseUntil = 0;
  }
  isPaused(now = Date.now()): boolean {
    return this.pauseUntil > now;
  }
  status(now = Date.now()): ReportStatus {
    return {
      pausedUntil: this.isPaused(now) ? this.pauseUntil : null,
      lastReportAt: this.lastReportAt,
      failures: { ...this.failures },
    };
  }
}

export class Cooldown {
  private until = new Map<string, number>();
  constructor(
    private readonly intervalMs: number,
    private readonly limit = 1000,
  ) {}
  take(key: string, now = Date.now()): number {
    for (const [id, expiry] of this.until) if (expiry <= now) this.until.delete(id);
    const remaining = (this.until.get(key) ?? 0) - now;
    if (remaining > 0) return remaining;
    if (this.until.size >= this.limit) this.until.delete(this.until.keys().next().value!);
    this.until.set(key, now + this.intervalMs);
    return 0;
  }
}
