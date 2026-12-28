import type { DatabaseSync } from 'node:sqlite';
import {
  DASHBOARD_WINDOWS,
  PUBLIC_BUCKETS,
  type PublicAggregate,
  type PublicHistory,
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
