import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  PUBLIC_HISTORY_MS,
  PUBLIC_SCHEMA,
  TEMPERATURE_LABEL,
  parsePublicData,
  parsePublicHistory,
  type PublicData,
  type PublicHistory,
  type PublicPressure,
  type PublicThrottle,
} from './dashboard-data.js';
import type {
  CpuClock,
  Pressure,
  PressureAverages,
  Snapshot,
  ThrottleCounters,
} from './metrics.js';
import {
  CPU_WARN_PERCENT,
  MEMORY_CRITICAL_BYTES,
  THERMAL_RECOVER_C,
  THERMAL_WARN_C,
} from './monitoring.js';
import { VERSION } from './version.js';

/** The three averages of each pressure line, by name; nothing else from the collector. */
function publicPressure(value: Pressure | null): PublicPressure | null {
  const averages = (line: PressureAverages) => ({
    avg10: line.avg10,
    avg60: line.avg60,
    avg300: line.avg300,
  });
  return value && { some: averages(value.some), full: value.full && averages(value.full) };
}

/** Each CPU's ids and clock, and the summary figures, by name. */
function publicClock(value: CpuClock | null): CpuClock | null {
  return (
    value && {
      perCpu: value.perCpu.map((cpu) => ({
        id: cpu.id,
        packageId: cpu.packageId,
        coreId: cpu.coreId,
        mhz: cpu.mhz,
      })),
      averageMhz: value.averageMhz,
      minMhz: value.minMhz,
      maxMhz: value.maxMhz,
    }
  );
}
/** The sums since boot and the recent count; the per-core counters stay private. */
function publicThrottle(value: ThrottleCounters | null): PublicThrottle | null {
  return (
    value && {
      coreEvents: value.coreEvents,
      packageEvents: value.packageEvents,
      coreMs: value.coreMs,
      packageMs: value.packageMs,
      recent: value.recent && {
        coreEvents: value.recent.coreEvents,
        packageEvents: value.recent.packageEvents,
        minutes: value.recent.minutes,
      },
    }
  );
}

export interface SnapshotPublisher {
  /** Writes the small live projection. It never waits for the archive. */
  publishLive(snapshot: Snapshot): Promise<void>;
  /** Refreshes the public history when it is due; concurrent calls share one export. */
  publishHistory?(): Promise<void>;
  status?(): ExportStatus;
}
/** First retry after a failed history export; each further failure doubles the wait. */
export const HISTORY_RETRY_MS = 60_000;
export const HISTORY_RETRY_MAX_MS = 15 * 60_000;
export interface ExportStatus {
  liveHealthy: boolean | null;
  historyHealthy: boolean | null;
  lastLiveAt: number | null;
  lastHistoryAt: number | null;
  liveFailures: number;
  historyFailures: number;
}

export class DashboardPublisher implements SnapshotPublisher {
  private nextHistory: number | null = null;
  private historyFailuresInRow = 0;
  private historyTask: Promise<void> | null = null;
  private health: ExportStatus = {
    liveHealthy: null,
    historyHealthy: null,
    lastLiveAt: null,
    lastHistoryAt: null,
    liveFailures: 0,
    historyFailures: 0,
  };
  constructor(
    private readonly directory: string,
    private readonly readHistory: () => Promise<PublicHistory>,
    private readonly now: () => number = Date.now,
    // Intervals use elapsed time, so a wall-clock step back cannot postpone the next export.
    private readonly monotonic: () => number = () => performance.now(),
  ) {}
  status(): ExportStatus {
    return { ...this.health };
  }
  async publishLive(snapshot: Snapshot): Promise<void> {
    // Explicit selection is the privacy boundary. No Config, TelemetryStatus, audit or environment spread.
    try {
      const data: PublicData = parsePublicData({
        schema: PUBLIC_SCHEMA,
        version: VERSION,
        generatedAt: this.now(),
        thermalWarnC: THERMAL_WARN_C,
        thermalRecoverC: THERMAL_RECOVER_C,
        cpuWarnPercent: CPU_WARN_PERCENT,
        memoryCriticalBytes: MEMORY_CRITICAL_BYTES,
        live: {
          capturedAt: snapshot.capturedAt.getTime(),
          hostUptime: snapshot.hostUptime,
          botUptime: snapshot.botUptime,
          cpuPercent: snapshot.cpuPercent,
          cores: snapshot.cores,
          memory: snapshot.memory
            ? {
                total: snapshot.memory.total,
                used: snapshot.memory.used,
                available: snapshot.memory.available,
                percent: snapshot.memory.percent,
              }
            : null,
          swap: snapshot.swap
            ? {
                total: snapshot.swap.total,
                used: snapshot.swap.used,
                available: snapshot.swap.free,
                percent: snapshot.swap.percent,
              }
            : null,
          load: snapshot.load,
          bootTime: snapshot.bootTime,
          runnableTasks: snapshot.runnableTasks,
          cpuDetails: snapshot.cpuDetails,
          memoryBreakdown: snapshot.memoryBreakdown,
          disk: snapshot.disk,
          pressure: snapshot.pressure
            ? {
                cpu: publicPressure(snapshot.pressure.cpu),
                memory: publicPressure(snapshot.pressure.memory),
                io: publicPressure(snapshot.pressure.io),
              }
            : null,
          cpuClock: publicClock(snapshot.cpuClock ?? null),
          throttle: publicThrottle(snapshot.throttle ?? null),
          temperatures: snapshot.temperatures
            .filter((t) => TEMPERATURE_LABEL.test(t.label))
            .map((t) => ({ label: t.label, celsius: t.celsius })),
        },
        history: null,
      });
      await this.write('metrics.json', data);
      this.health.liveHealthy = true;
      this.health.lastLiveAt = this.now();
    } catch (error) {
      this.health.liveHealthy = false;
      this.health.liveFailures++;
      throw error;
    }
  }
  publishHistory(): Promise<void> {
    if (this.historyTask) return this.historyTask;
    if (this.nextHistory !== null && this.monotonic() < this.nextHistory) return Promise.resolve();
    this.historyTask = this.exportHistory().finally(() => {
      this.historyTask = null;
    });
    return this.historyTask;
  }
  private async exportHistory(): Promise<void> {
    try {
      const history = parsePublicHistory(await this.readHistory());
      await this.write('history.json', history);
      this.historyFailuresInRow = 0;
      this.nextHistory = this.monotonic() + PUBLIC_HISTORY_MS;
      this.health.historyHealthy = true;
      this.health.lastHistoryAt = this.now();
    } catch (error) {
      // Back off instead of re-running a failing archive query on every sample.
      this.historyFailuresInRow++;
      this.nextHistory =
        this.monotonic() +
        Math.min(HISTORY_RETRY_MAX_MS, HISTORY_RETRY_MS * 2 ** (this.historyFailuresInRow - 1));
      this.health.historyHealthy = false;
      this.health.historyFailures++;
      throw error;
    }
  }
  private async write(name: string, data: PublicData | PublicHistory): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o750 });
    const temporary = join(this.directory, `.metrics-${randomUUID()}.tmp`);
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o640,
    );
    try {
      await handle.writeFile(JSON.stringify(data));
      await handle.close();
      // Ephemeral projection: atomic visibility, no fsync per minute; the SQLite archive stays durable.
      await rename(temporary, join(this.directory, name));
    } finally {
      await handle.close();
      await unlink(temporary).catch(() => {});
    }
  }
}
