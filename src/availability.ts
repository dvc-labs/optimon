import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { CALENDAR_DAYS } from './dashboard-data.js';
import { roundMetric } from './history.js';

/** Includes collection time and normal scheduler jitter; does not imply continuous observation. */
export const COVERAGE_GRACE_MS = 90_000;
export const GAP_THRESHOLD_MS = 210_000;
export const AVAILABILITY_DAYS = [7, 30] as const;
export interface MonitoringGap {
  lastSeenAt: number;
  resumedAt: number | null;
  durationMs: number;
}
export interface AvailabilityWindow {
  days: number;
  from: number;
  to: number;
  observedFrom: number | null;
  observedMs: number;
  coveredMs: number;
  coveragePercent: number | null;
  gapCount: number;
  missingMs: number;
  recentGaps: MonitoringGap[];
}
/** One calendar day of the coverage calendar. */
export interface DailyCoverage {
  /** The bot's local calendar date (TZ, Europe/Brussels in Compose) as YYYY-MM-DD. */
  day: string;
  /** Coverage of the day, or of today so far; null before the archive's first reading. */
  coveragePercent: number | null;
}
export interface MonitoringAvailability {
  generatedAt: number;
  firstAt: number | null;
  lastAt: number | null;
  windows: AvailabilityWindow[];
  /** The last CALENDAR_DAYS days, oldest first and ending today; null from older exports. */
  daily: DailyCoverage[] | null;
}

/** One window's coverage; a week of the weekly digest uses it without a day count. */
export type Coverage = Omit<AvailabilityWindow, 'days'>;

/** Derived on the read-only worker: missing monitoring is not proof of host downtime. */
export function queryAvailability(db: DatabaseSync, now = Date.now()): MonitoringAvailability {
  const bounds = db
    .prepare(
      'SELECT (SELECT MIN(at) FROM metrics WHERE at<=?) AS firstAt, (SELECT MAX(at) FROM metrics WHERE at<=?) AS lastAt',
    )
    .get(now, now)!;
  const firstAt = bounds.firstAt === null ? null : Number(bounds.firstAt);
  const lastAt = bounds.lastAt === null ? null : Number(bounds.lastAt);
  return {
    generatedAt: now,
    firstAt,
    lastAt,
    windows: AVAILABILITY_DAYS.map((days) => ({
      days,
      ...coverageBetween(db, Math.max(0, now - days * 86400_000), now, firstAt),
    })),
    daily: dailyCoverage(db, now, firstAt),
  };
}

// Every reading in [from, to] and the one before `from`, each paired with the next reading, so
// a gap crossing the left edge is not silently lost. A pair's missing time starts the allowance
// after its reading and is clipped to the window; the last reading pairs with `to`.
const INTERVALS = `WITH ordered AS (
    SELECT at, LEAD(at) OVER (ORDER BY at) AS next FROM metrics
    WHERE at >= COALESCE((SELECT MAX(at) FROM metrics WHERE at < ?), ?) AND at <= ?
  ), intervals AS (
    SELECT at AS lastSeenAt, next AS resumedAt,
      MAX(0, COALESCE(next, ?) - MAX(at + ?, ?)) AS durationMs,
      COALESCE(next, ?) - at AS spacingMs
    FROM ordered
  )`;
const TOTALS = `${INTERVALS} SELECT COALESCE(SUM(CASE WHEN spacingMs>? THEN 1 ELSE 0 END), 0) AS n,
    COALESCE(SUM(durationMs), 0) AS missingMs FROM intervals WHERE durationMs>0`;
const RECENT_GAPS = `${INTERVALS} SELECT lastSeenAt, resumedAt, durationMs FROM intervals
    WHERE durationMs>0 AND spacingMs>? ORDER BY lastSeenAt DESC LIMIT 5`;
const intervalArgs = (from: number, to: number) => [
  from,
  from,
  to,
  to,
  COVERAGE_GRACE_MS,
  from,
  to,
];
/** Elapsed time of [from, to] from the archive's first reading on; none before it. */
function observed(from: number, to: number, firstAt: number | null) {
  const observedFrom = firstAt === null || firstAt > to ? null : Math.max(from, firstAt);
  return { observedFrom, observedMs: observedFrom === null ? 0 : to - observedFrom };
}
/** Missing time and extended gaps in [from, to], from a prepared TOTALS statement. */
function missing(totals: StatementSync, from: number, to: number) {
  const row = totals.get(...intervalArgs(from, to), GAP_THRESHOLD_MS)!;
  return { gapCount: Number(row.n), missingMs: Number(row.missingMs) };
}
function percent(observedMs: number, missingMs: number): number | null {
  return observedMs ? roundMetric((Math.max(0, observedMs - missingMs) / observedMs) * 100) : null;
}

/** "2026-10-25": the local calendar date of `ms`. */
function localDay(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Coverage per calendar day of the bot's local time (TZ, Europe/Brussels in Compose), oldest
 * first and ending with today so far. Each day is a window of its own under the rules of
 * coverageBetween(): a gap across midnight is split between its two days, and a 23- or 25-hour
 * daylight saving day counts the hours it has. Days before the archive's first reading are null,
 * never 0, and cost no query. One prepared statement serves every other day; each run is an
 * indexed range scan of that day's readings and the one before it, so the archive is never
 * loaded whole.
 */
export function dailyCoverage(
  db: DatabaseSync,
  now: number,
  firstAt: number | null,
  days: number = CALENDAR_DAYS,
): DailyCoverage[] {
  const totals = db.prepare(TOTALS);
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - (days - 1));
  const result: DailyCoverage[] = [];
  for (let index = 0; index < days; index++) {
    const from = date.getTime();
    const day = localDay(from);
    // The same wall-clock midnight a day later: 23 or 25 hours across a daylight saving change.
    date.setDate(date.getDate() + 1);
    const to = Math.min(date.getTime(), now);
    const { observedMs } = observed(from, to, firstAt);
    result.push({
      day,
      coveragePercent: observedMs ? percent(observedMs, missing(totals, from, to).missingMs) : null,
    });
  }
  return result;
}

/**
 * Coverage of [from, to], where `to` plays the part of query time: the tail after the last
 * reading up to `to` is missing once the allowance runs out. `firstAt` is the archive's first
 * reading at or before `to`; a window that ends before it was never observed.
 */
export function coverageBetween(
  db: DatabaseSync,
  from: number,
  to: number,
  firstAt: number | null,
): Coverage {
  const { observedFrom, observedMs } = observed(from, to, firstAt);
  const { gapCount, missingMs } = missing(db.prepare(TOTALS), from, to);
  const recentGaps = db
    .prepare(RECENT_GAPS)
    .all(...intervalArgs(from, to), GAP_THRESHOLD_MS)
    .map((row) => ({
      lastSeenAt: Number(row.lastSeenAt),
      resumedAt: row.resumedAt === null ? null : Number(row.resumedAt),
      durationMs: Number(row.durationMs),
    }));
  return {
    from,
    to,
    observedFrom,
    observedMs,
    coveredMs: Math.max(0, observedMs - missingMs),
    coveragePercent: percent(observedMs, missingMs),
    gapCount,
    missingMs,
    recentGaps,
  };
}

/**
 * How the previous monitor run ended, from the clean-stop marker in the private archive. The
 * marker is written on an orderly shutdown and removed at the next start, so its absence after a
 * tracked run means that run did not stop cleanly.
 */
export interface PreviousRun {
  /** The version the previous run recorded; null when it predates version tracking. */
  version: string | null;
  /** When the previous run recorded a clean stop; null when it recorded none. */
  cleanStopAt: number | null;
}

export interface StartupContext {
  previousAt: number | null;
  firstAt: number;
  bootTime: number | null;
  /** How the previous run ended; absent or null when the archive could not say. */
  previous?: PreviousRun | null;
}
