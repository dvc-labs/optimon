import type { ThermalEvent } from './monitoring.js';

/** Every kind of channel alert, in the order the weekly digest lists them. */
export const ALERT_KINDS = ['thermal', 'throttle', 'memory', 'disk'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export interface AlertRecord {
  at: number;
  kind: AlertKind;
  event: ThermalEvent;
}
/** The metadata key of the alert log, and of the time it began; no new table or column. */
export const ALERT_LOG_KEY = 'alert_log';
export const ALERT_LOG_SINCE_KEY = 'alert_log_since';
/** The weekly digest needs two weeks; six leave room for a late or repeated digest. */
export const ALERT_LOG_MS = 42 * 86400_000;
/** A hard bound on the stored log, whatever the alert rate. */
export const ALERT_LOG_LIMIT = 500;
/** A stored value larger than this is ignored rather than parsed. */
const MAX_LOG_CHARS = 64 * 1024;

/** A stored millisecond timestamp, within the range a JavaScript Date accepts. */
export function isTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 8_640_000_000_000_000
  );
}

/**
 * The stored log is a JSON array of [at, kind, event] entries. Anything else, and any entry that
 * does not fit, is dropped: the log feeds a digest, never a decision, so it fails soft.
 */
export function parseAlertLog(value: unknown): AlertRecord[] {
  if (typeof value !== 'string' || value.length > MAX_LOG_CHARS) return [];
  let entries: unknown;
  try {
    entries = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown): AlertRecord[] => {
    if (!Array.isArray(entry) || entry.length !== 3) return [];
    const [at, kind, event] = entry as unknown[];
    return isTimestamp(at) &&
      (ALERT_KINDS as readonly unknown[]).includes(kind) &&
      (event === 'hot' || event === 'recovered')
      ? [{ at, kind: kind as AlertKind, event }]
      : [];
  });
}

/** The log with one more record, without entries older than six weeks and at most 500 long. */
export function appendAlert(log: readonly AlertRecord[], record: AlertRecord): string {
  const kept = [...log, record]
    .filter((entry) => entry.at > record.at - ALERT_LOG_MS)
    .sort((a, b) => a.at - b.at)
    .slice(-ALERT_LOG_LIMIT);
  return JSON.stringify(kept.map((entry) => [entry.at, entry.kind, entry.event]));
}
