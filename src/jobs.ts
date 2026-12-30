import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isTimestamp } from './alert-log.js';

/**
 * Job records: long-running work on the host (a build, a test run, a data pipeline) that local
 * tools describe in a small JSON file, one per run, in a directory the monitor reads but never
 * writes. The monitor stores them next to the metrics, so its history can say what caused a peak.
 *
 * A record, named `<id>.json`:
 *
 *     { "schema": 1, "id": "build-20261229-063800", "label": "Map build: tiles",
 *       "startedAt": 1767000000000, "endedAt": null, "exitCode": null, "peakMemoryBytes": null }
 *
 * The writer creates it when the job starts and replaces it (write, then rename) when the job
 * ends, with `endedAt`, `exitCode` and, if it measured one, `peakMemoryBytes`. Times are Unix
 * milliseconds. Anything else is refused: unknown keys, another schema, an id that is not the
 * file name, or a label outside the allowed characters.
 */
export const JOB_RECORD_SCHEMA = 1;
/** The newest records by modification time that one scan reads; older ones are already stored. */
export const JOB_SCAN_LIMIT = 100;
/**
 * Every record's modification time is read on each scan, so the newest are never missed. Above
 * this many records the scan is still correct but slower, and the bot says so once in its log.
 */
export const JOB_DIRECTORY_WARN = 5000;
/** A record is a few hundred bytes; anything larger is not one. */
export const JOB_FILE_BYTES = 4096;
export const JOB_LABEL_LIMIT = 60;
export const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const JOB_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.json$/;
/** Letters, digits, spaces and a few separators: safe as Discord text and as dashboard text. */
const JOB_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} .,:·_()/+-]*$/u;
/** Peak memory is a host reading; 1 PiB is far beyond any machine this monitors. */
const PEAK_LIMIT = 2 ** 50;
const KEYS = ['schema', 'id', 'label', 'startedAt', 'endedAt', 'exitCode', 'peakMemoryBytes'];

export type JobStatus = 'running' | 'succeeded' | 'failed' | 'interrupted';
export const JOB_STATUSES: readonly JobStatus[] = ['running', 'succeeded', 'failed', 'interrupted'];

export interface JobRecord {
  id: string;
  label: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  peakMemoryBytes: number | null;
}
export interface Job extends JobRecord {
  status: JobStatus;
}

/** Whether a value is a label a record may carry; the public export validates with it too. */
export function isJobLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= JOB_LABEL_LIMIT &&
    value === value.trim() &&
    !/ {2}/.test(value) &&
    JOB_LABEL.test(value)
  );
}

/** A record as the writer stores it, or null when anything about it is wrong. */
export function parseJobRecord(text: string): JobRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== KEYS.length || !keys.every((key) => KEYS.includes(key))) return null;
  const { schema, id, label, startedAt, endedAt, exitCode, peakMemoryBytes } = record;
  if (schema !== JOB_RECORD_SCHEMA) return null;
  if (typeof id !== 'string' || !JOB_ID.test(id) || !isJobLabel(label)) return null;
  if (!isTimestamp(startedAt)) return null;
  // A finished job has both an end and an exit code; a running one has neither.
  if (endedAt === null) {
    if (exitCode !== null) return null;
  } else if (
    !isTimestamp(endedAt) ||
    endedAt < startedAt ||
    typeof exitCode !== 'number' ||
    !Number.isInteger(exitCode) ||
    exitCode < 0 ||
    exitCode > 255
  )
    return null;
  if (
    peakMemoryBytes !== null &&
    (typeof peakMemoryBytes !== 'number' ||
      !Number.isSafeInteger(peakMemoryBytes) ||
      peakMemoryBytes < 0 ||
      peakMemoryBytes > PEAK_LIMIT)
  )
    return null;
  return {
    id,
    label,
    startedAt,
    endedAt,
    exitCode: endedAt === null ? null : (exitCode as number),
    peakMemoryBytes,
  };
}

/**
 * Finished jobs succeeded or failed by their exit code. A job without an end that started before
 * the host last booted cannot still be running: the boot ended it, so it was interrupted.
 */
export function jobStatus(record: JobRecord, bootTime: number | null): JobStatus {
  if (record.endedAt !== null) return record.exitCode === 0 ? 'succeeded' : 'failed';
  return bootTime !== null && bootTime > record.startedAt ? 'interrupted' : 'running';
}

export interface JobScan {
  records: JobRecord[];
  /** Files that looked like records but were refused: too large, not regular, or invalid. */
  refused: number;
  /** Files named like a record in the directory, of which the newest were read. */
  total: number;
}

/** One file's text, or null when it is not a regular file within the size limit. */
async function readRecordFile(path: string): Promise<string | null> {
  let handle;
  try {
    // O_NONBLOCK: a FIFO swapped in after the lstat must not hold the open; isFile() refuses it.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > JOB_FILE_BYTES) return null;
    const buffer = Buffer.alloc(JOB_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > JOB_FILE_BYTES ? null : buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Reads the newest records of a directory. A missing directory means no records (the feature is
 * not set up on this host). The modification time of every record is read first, so the newest
 * are chosen across the whole directory, whatever order it lists them in. Only those are opened,
 * without following links and only up to the size limit, so a link or a large file cannot make
 * the monitor read something else.
 */
export async function readJobRecords(directory: string): Promise<JobScan> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { records: [], refused: 0, total: 0 };
    throw error;
  }
  const files: { name: string; modified: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !JOB_FILE.test(entry.name)) continue;
    try {
      const info = await lstat(join(directory, entry.name));
      if (info.isFile()) files.push({ name: entry.name, modified: info.mtimeMs });
    } catch {
      // Removed between the listing and now: the next scan no longer sees it.
    }
  }
  files.sort((a, b) => b.modified - a.modified || (a.name < b.name ? -1 : 1));
  const records: JobRecord[] = [];
  let refused = 0;
  for (const file of files.slice(0, JOB_SCAN_LIMIT)) {
    const text = await readRecordFile(join(directory, file.name));
    const record = text === null ? null : parseJobRecord(text);
    if (record && `${record.id}.json` === file.name) records.push(record);
    else refused++;
  }
  return { records, refused, total: files.length };
}

/** Finished jobs at least this long get a Discord notice; shorter ones only stay in the history. */
export const JOB_NOTICE_MIN_MS = 5 * 60_000;
/** A job that had ended longer than this before the bot saw it end gets no late notice. */
export const JOB_NOTICE_WINDOW_MS = 2 * 3600_000;
/** An interrupted job is noticed if it started within this window before the bot saw it end. */
export const JOB_INTERRUPTED_WINDOW_MS = 24 * 3600_000;
/** A notice that could not be posted is retried this long after the bot saw the job end. */
export const JOB_NOTICE_RETRY_MS = 24 * 3600_000;

/** A job that left 'running', with when the bot first saw that. */
export interface JobEnd extends Job {
  endSeenAt: number;
}

/**
 * Whether a job deserves a notice, judged at the moment the bot first saw it end, so a retry
 * after a failed post keeps the answer the first look gave.
 */
export function jobNoticeDue(job: Job, seenAt: number): boolean {
  if (job.status === 'running') return false;
  if (job.status === 'interrupted') return seenAt - job.startedAt <= JOB_INTERRUPTED_WINDOW_MS;
  const ended = job.endedAt!;
  return ended - job.startedAt >= JOB_NOTICE_MIN_MS && seenAt - ended <= JOB_NOTICE_WINDOW_MS;
}
