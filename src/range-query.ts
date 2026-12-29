import type { DatabaseSync } from 'node:sqlite';

export const METRIC_COLUMNS = ['cpu', 'memory', 'temperature', 'memoryStall'] as const;
export type MetricColumn = (typeof METRIC_COLUMNS)[number];
/** Columns added after the first schema: an archive an older image created may lack them. */
const ADDED_COLUMNS: readonly MetricColumn[] = ['memoryStall'];

/** Whether a table has a column, from PRAGMA table_info; it reads the schema, not the rows. */
export function hasColumn(db: DatabaseSync, table: 'metrics', column: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(column) !== undefined
  );
}

export interface ColumnTotals {
  count: number;
  sum: number;
  min: number | null;
  max: number | null;
}
export interface RangeBucket {
  start: number;
  end: number;
  count: number;
  firstAt: number | null;
  lastAt: number | null;
  cpu: ColumnTotals;
  memory: ColumnTotals;
  temperature: ColumnTotals;
  memoryStall: ColumnTotals;
}
export interface RangeAggregate {
  count: number;
  min: number;
  mean: number;
  max: number;
}
export interface RangeStats {
  count: number;
  firstAt: number | null;
  lastAt: number | null;
  buckets: RangeBucket[];
  cpu: RangeAggregate | null;
  memory: RangeAggregate | null;
  temperature: RangeAggregate | null;
  memoryStall: RangeAggregate | null;
}

/**
 * One bucket's count, bounds and per-column totals. A column the archive does not have yet reads
 * as no readings, so the read-only worker never names a column an older schema lacks.
 */
function bucketSql(db: DatabaseSync): string {
  const columns = METRIC_COLUMNS.map((c) =>
    !ADDED_COLUMNS.includes(c) || hasColumn(db, 'metrics', c)
      ? `COUNT(${c}) AS ${c}Count, TOTAL(${c}) AS ${c}Sum, MIN(${c}) AS ${c}Min, MAX(${c}) AS ${c}Max`
      : `0 AS ${c}Count, 0 AS ${c}Sum, NULL AS ${c}Min, NULL AS ${c}Max`,
  );
  return `SELECT COUNT(*) AS n, MIN(at) AS firstAt, MAX(at) AS lastAt, ${columns.join(',')} FROM metrics WHERE at>=? AND at<?`;
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** The mean of one bucket, or null when it holds no reading for that column. */
export function bucketMean(totals: ColumnTotals): number | null {
  return totals.count ? totals.sum / totals.count : null;
}

/**
 * Splits [from, to) into equal indexed range reads and derives the whole-range count, bounds and
 * min/mean/max from those bucket rows, so each row is read once rather than by a second aggregate
 * scan. Ranges on the primary key also avoid a GROUP BY sort that could spill to /tmp. The exact
 * mean is the sum of the bucket sums over the sum of their counts.
 */
export function rangeStats(db: DatabaseSync, from: number, to: number, count: number): RangeStats {
  const query = db.prepare(bucketSql(db));
  const buckets = Array.from({ length: count }, (_, index): RangeBucket => {
    const start = Math.ceil(from + ((to - from) * index) / count);
    const end = Math.ceil(from + ((to - from) * (index + 1)) / count);
    const row = query.get(start, end)!;
    const totals = (c: MetricColumn): ColumnTotals => ({
      count: Number(row[`${c}Count`]),
      sum: Number(row[`${c}Sum`]),
      min: nullableNumber(row[`${c}Min`]),
      max: nullableNumber(row[`${c}Max`]),
    });
    return {
      start,
      end,
      count: Number(row.n),
      firstAt: nullableNumber(row.firstAt),
      lastAt: nullableNumber(row.lastAt),
      cpu: totals('cpu'),
      memory: totals('memory'),
      temperature: totals('temperature'),
      memoryStall: totals('memoryStall'),
    };
  });
  const aggregate = (c: MetricColumn): RangeAggregate | null => {
    let readings = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const bucket of buckets) {
      const totals = bucket[c];
      if (!totals.count) continue;
      readings += totals.count;
      sum += totals.sum;
      min = Math.min(min, totals.min!);
      max = Math.max(max, totals.max!);
    }
    return readings ? { count: readings, min, mean: sum / readings, max } : null;
  };
  const bound = (pick: (bucket: RangeBucket) => number | null, choose: typeof Math.min) => {
    const values = buckets.map(pick).filter((value): value is number => value !== null);
    return values.length ? choose(...values) : null;
  };
  return {
    count: buckets.reduce((total, bucket) => total + bucket.count, 0),
    firstAt: bound((bucket) => bucket.firstAt, Math.min),
    lastAt: bound((bucket) => bucket.lastAt, Math.max),
    buckets,
    cpu: aggregate('cpu'),
    memory: aggregate('memory'),
    temperature: aggregate('temperature'),
    memoryStall: aggregate('memoryStall'),
  };
}
