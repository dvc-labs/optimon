import type { DatabaseSync } from 'node:sqlite';
import type { PublicHistory } from './dashboard-data.js';
import type { MonitoringAvailability } from './availability.js';
import type { DigestWindow, WeeklyDigest } from './digest.js';
import {
  HISTORY_WINDOWS,
  MEMORY_STALL_GRAPH_MAX,
  historyGraph,
  type HistorySummary,
  type MetricSummary,
} from './history.js';
import { bucketMean, rangeStats, type MetricColumn } from './range-query.js';
export interface HistoryComparison {
  current: HistorySummary;
  previous: HistorySummary;
}
export type QueryKind = 'summary' | 'compare' | 'dashboard' | 'availability' | 'digest';
export type QueryResult =
  HistorySummary | HistoryComparison | PublicHistory | MonitoringAvailability | WeeklyDigest;
export interface HistoryReader {
  summary(minutes: number): Promise<HistorySummary>;
  compare(minutes: number): Promise<HistoryComparison>;
  availability(): Promise<MonitoringAvailability>;
  digest(window: DigestWindow): Promise<WeeklyDigest>;
  close(): Promise<void>;
}
/** A summary of any span, such as a calendar week; /history windows add their length. */
export type SpanSummary = Omit<HistorySummary, 'minutes'>;
function namedError(name: string): Error {
  return Object.assign(new Error(name), { name });
}
export function querySummary(db: DatabaseSync, minutes: number, now = Date.now()): HistorySummary {
  return range(db, minutes, now - minutes * 60_000, now + 1);
}

export function queryComparison(
  db: DatabaseSync,
  minutes: number,
  now = Date.now(),
): HistoryComparison {
  const from = now - minutes * 60_000;
  return {
    current: range(db, minutes, from, now + 1),
    previous: range(db, minutes, from - minutes * 60_000, from),
  };
}

function range(db: DatabaseSync, minutes: number, from: number, to: number): HistorySummary {
  if (!(HISTORY_WINDOWS as readonly number[]).includes(minutes))
    throw namedError('UnsupportedHistoryWindow');
  return { minutes, ...spanSummary(db, from, to) };
}

/** Count, bounds and min/mean/max with a 24-bucket graph per metric, for [from, to). */
export function spanSummary(db: DatabaseSync, from: number, to: number): SpanSummary {
  // One pass of 24 indexed bucket reads; the window aggregate is derived from the same rows.
  const stats = rangeStats(db, from, to, 24);
  const metric = (column: MetricColumn): MetricSummary | null => {
    const value = stats[column];
    if (!value) return null;
    return {
      count: value.count,
      min: value.min,
      mean: value.mean,
      max: value.max,
      graph: historyGraph(
        stats.buckets.map((bucket) => bucketMean(bucket[column])),
        column === 'memoryStall' ? MEMORY_STALL_GRAPH_MAX : 100,
      ),
    };
  };
  return {
    count: stats.count,
    firstAt: stats.firstAt,
    lastAt: stats.lastAt,
    cpu: metric('cpu'),
    memory: metric('memory'),
    temperature: metric('temperature'),
    memoryStall: metric('memoryStall'),
  };
}
