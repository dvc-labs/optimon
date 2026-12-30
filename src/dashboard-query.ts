import type { DatabaseSync } from 'node:sqlite';
import {
  DASHBOARD_WINDOWS,
  PUBLIC_BUCKETS,
  PUBLIC_JOB_HISTORY_MS,
  PUBLIC_JOB_LIMIT,
  PUBLIC_JOB_MIN_MS,
  type PublicAggregate,
  type PublicHistory,
  type PublicJob,
} from './dashboard-data.js';
import { roundMetric } from './history.js';
import { queryAvailability } from './availability.js';
import {
  bucketMean,
  hasColumn,
  rangeStats,
  type MetricColumn,
  type RangeAggregate,
} from './range-query.js';

function publicAggregate(value: RangeAggregate | null): PublicAggregate | null {
  return (
    value && { count: value.count, min: value.min, mean: roundMetric(value.mean)!, max: value.max }
  );
}

/**
 * The jobs the dashboard shows: those that overlap the last year (a job without an end by its
 * start), newest first up to the limit,
 * returned oldest first. Finished jobs shorter than a minute are left out: no chart can show
 * them. An archive from before job records has no table, and so no jobs.
 */
function publicJobs(db: DatabaseSync, now: number): PublicJob[] {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='jobs'").get();
  if (!table) return [];
  return db
    .prepare(
      `SELECT label,startedAt,endedAt,status,peakMemoryBytes FROM jobs
       WHERE startedAt<=? AND COALESCE(endedAt,startedAt)>=?
         AND (endedAt IS NULL OR endedAt-startedAt>=?)
       ORDER BY startedAt DESC,id DESC LIMIT ?`,
    )
    .all(now, now - PUBLIC_JOB_HISTORY_MS, PUBLIC_JOB_MIN_MS, PUBLIC_JOB_LIMIT)
    .reverse()
    .map((row) => ({
      label: String(row.label),
      startedAt: Number(row.startedAt),
      endedAt: row.endedAt === null ? null : Number(row.endedAt),
      status: row.status as PublicJob['status'],
      peakMemoryBytes: row.peakMemoryBytes === null ? null : Number(row.peakMemoryBytes),
    }));
}

/** Runs only in the existing read-only query worker, never on the Discord/HTTP event loop. */
export function queryDashboard(db: DatabaseSync, now = Date.now()): PublicHistory {
  // The primary key makes the first timestamp an index lookup. The archive's count and last
  // timestamp come from the 'all' window's buckets, which cover every row at or before now.
  const first = db.prepare('SELECT MIN(at) AS firstAt FROM metrics WHERE at<=?').get(now)!;
  const firstAt = first.firstAt === null ? null : Number(first.firstAt);
  const to = now + 1;
  const windows = DASHBOARD_WINDOWS.map(({ key, minutes }) => {
    const from = minutes ? Math.max(0, now - minutes * 60_000) : (firstAt ?? now);
    return { key, minutes, from, stats: rangeStats(db, from, to, PUBLIC_BUCKETS) };
  });
  const all = windows.find((window) => window.minutes === 0)!.stats;
  // When memory stall readings began: earlier time is "not recorded yet", not a gap. The scan in
  // timestamp order stops at the first reading, so it passes only the rows from before.
  const stall = hasColumn(db, 'metrics', 'memoryStall')
    ? db
        .prepare(
          'SELECT at FROM metrics WHERE memoryStall IS NOT NULL AND at<=? ORDER BY at LIMIT 1',
        )
        .get(now)
    : undefined;
  return {
    generatedAt: now,
    firstAt,
    lastAt: all.lastAt,
    totalSamples: all.count,
    memoryStallFirstAt: stall ? Number(stall.at) : null,
    availability: queryAvailability(db, now),
    jobs: publicJobs(db, now),
    windows: windows.map(({ key, from, stats }) => ({
      key,
      from,
      to,
      count: stats.count,
      cpu: publicAggregate(stats.cpu),
      memory: publicAggregate(stats.memory),
      temperature: publicAggregate(stats.temperature),
      memoryStall: publicAggregate(stats.memoryStall),
      points: stats.buckets.map((bucket) => {
        const value = (c: MetricColumn) => roundMetric(bucketMean(bucket[c]));
        return {
          at: Math.floor((bucket.start + bucket.end) / 2),
          cpu: value('cpu'),
          memory: value('memory'),
          temperature: value('temperature'),
          memoryStall: value('memoryStall'),
        };
      }),
    })),
  };
}
