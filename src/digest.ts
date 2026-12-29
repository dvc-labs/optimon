import type { DatabaseSync } from 'node:sqlite';
import {
  ALERT_KINDS,
  ALERT_LOG_KEY,
  ALERT_LOG_SINCE_KEY,
  isTimestamp,
  parseAlertLog,
  type AlertKind,
} from './alert-log.js';
import { coverageBetween, type Coverage } from './availability.js';
import { spanSummary, type SpanSummary } from './history-query.js';

const DAY = 86400_000;
/**
 * The weekly digest falls due on Mondays at this hour of the bot's local time. Compose sets
 * TZ=Europe/Brussels, so it stays at 09:00 there across daylight saving changes.
 */
export const DIGEST_HOUR = 9;
/** A digest missed while the bot was down or disconnected is still posted within a day. */
export const DIGEST_CATCH_UP_MS = DAY;
/** "Under load" for the cooling line: readings at or above this CPU share. */
export const LOAD_CPU_PERCENT = 80;
/** Fewer readings under load than this, in either period, give no comparison. */
export const LOAD_MIN_READINGS = 10;
/** The weeks before the digest week that the cooling line compares against. */
export const BASELINE_WEEKS = 4;

/** Local-midnight boundaries: the digest week is [from, to), the week before [previousFrom, from). */
export interface DigestWindow {
  baselineFrom: number;
  previousFrom: number;
  from: number;
  to: number;
}
/** Warnings posted per alert kind. */
export type AlertCounts = Record<AlertKind, number>;
export interface DigestWeek {
  from: number;
  to: number;
  summary: SpanSummary;
  coverage: Coverage;
  /** Null when the alert log had not started by the end of this week. */
  warnings: AlertCounts | null;
}
/** The hottest CPU sensor in readings at or above LOAD_CPU_PERCENT, with their mean CPU. */
export interface LoadTemperature {
  count: number;
  temperature: number | null;
  peak: number | null;
  cpu: number | null;
}
export interface WeeklyDigest {
  generatedAt: number;
  window: DigestWindow;
  current: DigestWeek;
  previous: DigestWeek;
  /** From when the alert log holds every alert: earlier warnings were not recorded in full. */
  alertsSince: number | null;
  underLoad: { current: LoadTemperature; baseline: LoadTemperature };
}

function namedError(name: string): Error {
  return Object.assign(new Error(name), { name });
}
/** The same local wall-clock time `days` later: 23 or 25 hours across a daylight saving change. */
function shiftDays(ms: number, days: number): number {
  const date = new Date(ms);
  date.setDate(date.getDate() + days);
  return date.getTime();
}
function atHour(ms: number, hour: number): number {
  const date = new Date(ms);
  date.setHours(hour, 0, 0, 0);
  return date.getTime();
}

/** Local midnight at the start of the Monday on or before `ms`. */
export function weekStart(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date.getTime();
}

/** The most recent Monday 09:00 at or before `now`. */
export function digestDueAt(now: number): number {
  const monday = weekStart(now);
  const due = atHour(monday, DIGEST_HOUR);
  return due <= now ? due : atHour(shiftDays(monday, -7), DIGEST_HOUR);
}

/** The first Monday 09:00 after `now`. */
export function nextDigestAt(now: number): number {
  const monday = weekStart(now);
  const due = atHour(monday, DIGEST_HOUR);
  return due > now ? due : atHour(shiftDays(monday, 7), DIGEST_HOUR);
}

/** The calendar week that ends at `to` (a local Monday midnight), and the weeks before it. */
export function digestWindow(to: number): DigestWindow {
  return {
    baselineFrom: shiftDays(to, -7 * (BASELINE_WEEKS + 1)),
    previousFrom: shiftDays(to, -14),
    from: shiftDays(to, -7),
    to,
  };
}

/** The digest of the last complete week before `now`, as /digest previews it. */
export function lastWeekWindow(now: number): DigestWindow {
  return digestWindow(weekStart(now));
}

/** The digest week's local Monday as YYYY-MM-DD: what the archive keeps to never post it twice. */
export function digestWeekKey(window: DigestWindow): string {
  const date = new Date(window.from);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The ISO 8601 week of the local date of `ms`: weeks start on Monday, week 1 holds 4 January. */
export function isoWeek(ms: number): { year: number; week: number } {
  const date = new Date(ms);
  // The local calendar date as a UTC day, so a daylight saving change cannot shift the count.
  const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const thursday = day + (3 - ((date.getDay() + 6) % 7)) * DAY;
  const year = new Date(thursday).getUTCFullYear();
  return { year, week: Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY)) + 1 };
}

/** A window this module made: ordered boundaries a week (four weeks for the baseline) apart. */
export function isDigestWindow(value: unknown): value is DigestWindow {
  if (typeof value !== 'object' || value === null) return false;
  const { baselineFrom, previousFrom, from, to } = value as Record<string, unknown>;
  if (![baselineFrom, previousFrom, from, to].every(isTimestamp)) return false;
  const span = (a: number, b: number, days: number) =>
    b - a >= days * DAY - 3600_000 && b - a <= days * DAY + 3600_000;
  return (
    span(previousFrom as number, from as number, 7) &&
    span(from as number, to as number, 7) &&
    span(baselineFrom as number, from as number, 7 * BASELINE_WEEKS)
  );
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/**
 * Runs in the read-only query worker: two week summaries (24 indexed bucket reads each), their
 * coverage, two load-filtered primary-key range scans and the small alert log. Nothing here
 * loads the archive into memory, and nothing reaches the public export.
 */
export function queryDigest(
  db: DatabaseSync,
  window: DigestWindow,
  now = Date.now(),
): WeeklyDigest {
  if (!isDigestWindow(window)) throw namedError('UnsupportedHistoryWindow');
  const first = db.prepare('SELECT MIN(at) AS at FROM metrics WHERE at<=?').get(window.to)!.at;
  const firstAt = nullableNumber(first);
  // Every archive this bot wrote has the metadata table; a bare one without it has no alert log.
  const hasMetadata =
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='metadata'").get() !==
    undefined;
  const metadata = (key: string) =>
    hasMetadata ? db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value : undefined;
  const log = parseAlertLog(metadata(ALERT_LOG_KEY));
  const since = metadata(ALERT_LOG_SINCE_KEY);
  const alertsSince =
    typeof since === 'string' && /^\d{1,16}$/.test(since) && isTimestamp(Number(since))
      ? Number(since)
      : null;
  const warnings = (from: number, to: number): AlertCounts | null => {
    if (alertsSince === null || alertsSince >= to) return null;
    const counts = Object.fromEntries(ALERT_KINDS.map((kind) => [kind, 0])) as AlertCounts;
    for (const record of log)
      if (record.event === 'hot' && record.at >= from && record.at < to) counts[record.kind]++;
    return counts;
  };
  const week = (from: number, to: number): DigestWeek => ({
    from,
    to,
    summary: spanSummary(db, from, to),
    coverage: coverageBetween(db, from, to, firstAt),
    warnings: warnings(from, to),
  });
  const load = db.prepare(
    `SELECT COUNT(*) AS n, AVG(temperature) AS temperature, MAX(temperature) AS peak,
      AVG(cpu) AS cpu FROM metrics
      WHERE at>=? AND at<? AND cpu>=? AND temperature IS NOT NULL`,
  );
  const underLoad = (from: number, to: number): LoadTemperature => {
    const row = load.get(from, to, LOAD_CPU_PERCENT)!;
    return {
      count: Number(row.n),
      temperature: nullableNumber(row.temperature),
      peak: nullableNumber(row.peak),
      cpu: nullableNumber(row.cpu),
    };
  };
  return {
    generatedAt: now,
    window: { ...window },
    current: week(window.from, window.to),
    previous: week(window.previousFrom, window.from),
    alertsSince,
    underLoad: {
      current: underLoad(window.from, window.to),
      baseline: underLoad(window.baselineFrom, window.from),
    },
  };
}
