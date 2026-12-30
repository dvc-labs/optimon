import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ALERT_LOG_KEY,
  ALERT_LOG_SINCE_KEY,
  appendAlert,
  isTimestamp,
  parseAlertLog,
  type AlertKind,
} from './alert-log.js';
import type { PreviousRun } from './availability.js';
import { HISTORY_LIMIT, isHistoryPoint, roundMetric, type HistoryPoint } from './history.js';
import { JOB_ID, JOB_STATUSES, type Job, type JobEnd } from './jobs.js';
import { readLegacyHistory } from './legacy-history.js';
import type { ThermalEvent } from './monitoring.js';
import { hasColumn } from './range-query.js';

export type CommandOutcome = 'ok' | 'denied' | 'cooldown' | 'failed' | 'interrupted';
export interface CommandAudit {
  id: string;
  command: string;
  actorId: string;
  guildId: string;
  channelId: string | null;
  startedAt: number;
  finishedAt: number | null;
  outcome: CommandOutcome | 'started';
  durationMs: number | null;
}
export interface TelemetryStatus {
  healthy: boolean;
  lastSavedAt: number | null;
  metricCount: number;
  commandCount: number;
  firstAt: number | null;
  recoveries: number;
  pendingSamples: number;
  auditFailures: number;
  droppedSamples: number;
}
type RecoveryLogger = (event: string) => void;

/** A version as package.json writes it; anything else in the metadata is ignored. */
const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,32}$/;
function storedVersion(value: unknown): string | null {
  return typeof value === 'string' && VERSION_PATTERN.test(value) ? value : null;
}
function storedTime(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return null;
  const at = Number(value);
  return isTimestamp(at) ? at : null;
}

/** A stored job row as a plain object, with its integer columns as numbers. */
function toJob(row: Record<string, unknown>): Job {
  const number = (value: unknown): number | null => (value === null ? null : Number(value));
  return {
    id: String(row.id),
    label: String(row.label),
    startedAt: Number(row.startedAt),
    endedAt: number(row.endedAt),
    exitCode: number(row.exitCode),
    peakMemoryBytes: number(row.peakMemoryBytes),
    status: row.status as Job['status'],
  };
}

function namedError(name: string): Error {
  return Object.assign(new Error(name), { name });
}
function quarantine(path: string): void {
  const suffix = `.corrupt-${Date.now()}-${randomUUID()}`;
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(file)) continue;
    if (!lstatSync(file).isFile()) throw namedError('UnsafeTelemetryPath');
    renameSync(file, `${file}${suffix}`);
    chmodSync(`${file}${suffix}`, 0o600);
  }
}
function isCorrupt(error: unknown): boolean {
  const e = error as { name?: string; errcode?: number };
  return e.name === 'CorruptTelemetryDatabase' || e.errcode === 11 || e.errcode === 26;
}

/** The database keeps all samples; only the recent read cache and retry buffer are bounded. */
export class TelemetryStore {
  private readonly db: DatabaseSync;
  private pending = new Map<number, HistoryPoint>();
  private metricsHealthy = true;
  private auditHealthy = true;
  private auditFailures = 0;
  private metricCount = 0;
  private commandCount = 0;
  private lastSavedAt: number | null = null;
  private closed = false;
  private droppedSamples = 0;

  private constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (existsSync(path)) {
        if (!lstatSync(path).isFile()) throw namedError('UnsafeTelemetryPath');
      } else closeSync(openSync(path, 'ax', 0o600));
      chmodSync(path, 0o600);
    }
    this.db = new DatabaseSync(path, { timeout: 250, defensive: true, allowExtension: false });
    try {
      const check = this.db.prepare('PRAGMA quick_check').get();
      if (!check || Object.values(check)[0] !== 'ok') throw namedError('CorruptTelemetryDatabase');
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version !== 0 && version !== 1) throw namedError('UnsupportedTelemetrySchema');
      if (
        version === 0 &&
        Number(
          this.db
            .prepare(
              "SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            )
            .get()?.n,
        )
      ) {
        throw namedError('UnsupportedTelemetrySchema');
      }
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
        PRAGMA cache_size=-4096; PRAGMA wal_autocheckpoint=256; PRAGMA journal_size_limit=1048576;`);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`CREATE TABLE IF NOT EXISTS metrics (
          at INTEGER PRIMARY KEY CHECK(at >= 0 AND at <= 8640000000000000),
          cpu REAL CHECK(cpu BETWEEN 0 AND 100), memory REAL CHECK(memory BETWEEN 0 AND 100),
          temperature REAL CHECK(temperature BETWEEN -30 AND 150)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS commands (
          id TEXT PRIMARY KEY, command TEXT NOT NULL, actorId TEXT NOT NULL,
          guildId TEXT NOT NULL, channelId TEXT, startedAt INTEGER NOT NULL,
          finishedAt INTEGER, outcome TEXT NOT NULL, durationMs INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS commands_time ON commands(startedAt DESC);
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;`);
        // Job records came later, as an added table rather than a new user_version: an older
        // image opens this database, never reads the table and leaves it alone, so a rollback
        // keeps working. endSeenAt is when the bot first saw the job leave 'running'; notifiedAt
        // is when its Discord notice went out, and 0 means none was due.
        this.db.exec(`CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 64),
          label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 60),
          startedAt INTEGER NOT NULL CHECK(startedAt BETWEEN 0 AND 8640000000000000),
          endedAt INTEGER CHECK(endedAt IS NULL OR endedAt BETWEEN startedAt AND 8640000000000000),
          exitCode INTEGER CHECK(exitCode IS NULL OR exitCode BETWEEN 0 AND 255),
          peakMemoryBytes INTEGER CHECK(peakMemoryBytes IS NULL OR peakMemoryBytes >= 0),
          status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','interrupted')),
          endSeenAt INTEGER CHECK(endSeenAt IS NULL OR endSeenAt >= 0),
          notifiedAt INTEGER CHECK(notifiedAt IS NULL OR notifiedAt >= 0)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS jobs_time ON jobs(startedAt DESC);`);
        // Memory stall came later, as an added nullable column rather than a new user_version:
        // an older image still opens, reads and writes this database (its inserts leave the column
        // NULL), so a rollback keeps working. Existing rows stay NULL; they were never measured.
        if (!hasColumn(this.db, 'metrics', 'memoryStall'))
          this.db.exec(
            'ALTER TABLE metrics ADD COLUMN memoryStall REAL CHECK(memoryStall BETWEEN 0 AND 100)',
          );
        this.db.exec('PRAGMA user_version=1; COMMIT');
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
      this.db.prepare("UPDATE commands SET outcome='interrupted' WHERE outcome='started'").run();
      this.metricCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM metrics').get()?.n);
      this.commandCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM commands').get()?.n);
      const last = this.db
        .prepare("SELECT value FROM metadata WHERE key='last_saved_at'")
        .get()?.value;
      this.lastSavedAt = last === undefined ? null : Number(last);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  static async open(
    path: string,
    legacyFile?: string,
    onRecovery: RecoveryLogger = () => {},
  ): Promise<TelemetryStore> {
    let store: TelemetryStore;
    try {
      store = new TelemetryStore(path);
    } catch (error) {
      if (path === ':memory:' || !isCorrupt(error)) throw error;
      quarantine(path);
      store = new TelemetryStore(path);
      store.recovered();
      onRecovery('telemetry_database_quarantined');
    }
    try {
      if (
        legacyFile &&
        !store.db.prepare("SELECT value FROM metadata WHERE key='legacy_imported'").get()
      ) {
        let points: HistoryPoint[] = [];
        const source = existsSync(legacyFile) ? legacyFile : `${legacyFile}.migrated`;
        if (existsSync(source)) {
          try {
            points = await readLegacyHistory(source);
          } catch (error) {
            if ((error as Error).name !== 'InvalidHistoryFile') throw error;
            quarantine(source);
            store.recovered();
            onRecovery('legacy_history_quarantined');
          }
        }
        store.importLegacy(points);
      }
      // This is deliberately outside the import transaction and is safe to retry after a crash.
      if (legacyFile && existsSync(legacyFile) && !existsSync(`${legacyFile}.migrated`)) {
        try {
          renameSync(legacyFile, `${legacyFile}.migrated`);
        } catch {
          onRecovery('legacy_history_copy_kept');
        }
      }
      return store;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  private recovered(): void {
    this.db
      .prepare(
        "INSERT INTO metadata(key,value) VALUES('recoveries','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1",
      )
      .run();
  }

  private transaction(operation: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      operation();
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private importLegacy(points: readonly HistoryPoint[]): void {
    let inserted = 0;
    const savedAt = points.length ? Date.now() : null;
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO metrics(at,cpu,memory,temperature) VALUES(?,?,?,?)',
    );
    // Rows and the import marker commit together. Timestamp primary keys also make retries safe.
    this.transaction(() => {
      for (const p of points) {
        inserted += Number(
          insert.run(p.at, roundMetric(p.cpu), roundMetric(p.memory), roundMetric(p.temperature))
            .changes,
        );
      }
      this.db.prepare("INSERT INTO metadata(key,value) VALUES('legacy_imported','1')").run();
      if (savedAt !== null)
        this.db
          .prepare(
            "INSERT INTO metadata(key,value) VALUES('last_saved_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          )
          .run(String(savedAt));
    });
    this.metricCount += inserted;
    if (savedAt !== null) this.lastSavedAt = savedAt;
  }

  recordMetrics(points: readonly HistoryPoint[]): void {
    for (const point of points) {
      if (!isHistoryPoint(point)) throw namedError('InvalidMetricSample');
      this.pending.set(point.at, {
        at: point.at,
        cpu: roundMetric(point.cpu),
        memory: roundMetric(point.memory),
        temperature: roundMetric(point.temperature),
        memoryStall: roundMetric(point.memoryStall ?? null),
      });
      if (this.pending.size >= HISTORY_LIMIT) this.flush();
    }
    // A disk failure must not turn an indefinite archive into an unbounded RAM queue.
    this.flush();
  }

  flush(): void {
    if (!this.pending.size) return;
    let inserted = 0;
    try {
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO metrics(at,cpu,memory,temperature,memoryStall) VALUES(?,?,?,?,?)',
      );
      this.transaction(() => {
        for (const p of this.pending.values())
          inserted += Number(
            insert.run(p.at, p.cpu, p.memory, p.temperature, p.memoryStall ?? null).changes,
          );
        this.db
          .prepare(
            "INSERT INTO metadata(key,value) VALUES('last_saved_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          )
          .run(String(Date.now()));
      });
      this.metricCount += inserted;
      this.pending.clear();
      this.metricsHealthy = true;
      this.lastSavedAt = Date.now();
    } catch (error) {
      this.metricsHealthy = false;
      while (this.pending.size > HISTORY_LIMIT) {
        this.pending.delete(this.pending.keys().next().value!);
        this.droppedSamples++;
      }
      throw error;
    }
  }

  startCommand(entry: Omit<CommandAudit, 'finishedAt' | 'outcome' | 'durationMs'>): void {
    try {
      const result = this.db
        .prepare(
          "INSERT OR IGNORE INTO commands(id,command,actorId,guildId,channelId,startedAt,outcome) VALUES(?,?,?,?,?,?,'started')",
        )
        .run(
          entry.id,
          entry.command,
          entry.actorId,
          entry.guildId,
          entry.channelId,
          entry.startedAt,
        );
      this.commandCount += Number(result.changes);
      this.auditHealthy = true;
    } catch (error) {
      this.auditFailures++;
      this.auditHealthy = false;
      throw error;
    }
  }

  finishCommand(
    id: string,
    outcome: CommandOutcome,
    finishedAt = Date.now(),
    durationMs = 0,
  ): void {
    try {
      const result = this.db
        .prepare(
          "UPDATE commands SET outcome=?,finishedAt=?,durationMs=? WHERE id=? AND outcome='started'",
        )
        .run(outcome, finishedAt, Math.max(0, Math.round(durationMs)), id);
      if (!Number(result.changes) && !this.db.prepare('SELECT id FROM commands WHERE id=?').get(id))
        throw namedError('AuditRecordMissing');
      this.auditHealthy = true;
    } catch (error) {
      this.auditFailures++;
      this.auditHealthy = false;
      throw error;
    }
  }

  pruneCommands(days: number, now = Date.now()): number {
    if (!Number.isInteger(days) || days < 0 || days > 3650)
      throw namedError('InvalidAuditRetention');
    if (days === 0) return 0;
    try {
      const result = this.db
        .prepare('DELETE FROM commands WHERE startedAt < ?')
        .run(now - days * 86400_000);
      const deleted = Number(result.changes);
      this.commandCount -= deleted;
      this.auditHealthy = true;
      return deleted;
    } catch (error) {
      this.auditFailures++;
      this.auditHealthy = false;
      throw error;
    }
  }

  recentCommands(limit = 10): CommandAudit[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw namedError('InvalidAuditLimit');
    return this.db
      .prepare('SELECT * FROM commands ORDER BY startedAt DESC,id DESC LIMIT ?')
      .all(limit) as unknown as CommandAudit[];
  }

  /**
   * Stores the records of one scan. A row is written only when something about it changed, so a
   * directory of unchanged records costs no writes. A finished or interrupted job never goes back
   * to running: a later scan without a boot time cannot tell an interruption from a running job.
   * The first scan that sees a job ended stores `now` as its endSeenAt. Returns how many rows
   * were added or changed.
   */
  recordJobs(jobs: readonly Job[], now = Date.now()): number {
    if (!isTimestamp(now)) throw namedError('InvalidJobRecord');
    for (const job of jobs)
      if (!JOB_ID.test(job.id) || !JOB_STATUSES.includes(job.status))
        throw namedError('InvalidJobRecord');
    if (!jobs.length) return 0;
    let changed = 0;
    const upsert = this.db.prepare(
      `INSERT INTO jobs(id,label,startedAt,endedAt,exitCode,peakMemoryBytes,status,endSeenAt)
       VALUES(?,?,?,?,?,?,?,CASE WHEN ?7<>'running' THEN ?8 END)
       ON CONFLICT(id) DO UPDATE SET label=excluded.label, startedAt=excluded.startedAt,
         endedAt=excluded.endedAt, exitCode=excluded.exitCode,
         peakMemoryBytes=excluded.peakMemoryBytes, status=excluded.status,
         endSeenAt=COALESCE(jobs.endSeenAt, excluded.endSeenAt)
       WHERE (jobs.status='running' OR excluded.status<>'running')
         AND (jobs.label IS NOT excluded.label OR jobs.startedAt IS NOT excluded.startedAt
           OR jobs.endedAt IS NOT excluded.endedAt OR jobs.exitCode IS NOT excluded.exitCode
           OR jobs.peakMemoryBytes IS NOT excluded.peakMemoryBytes
           OR jobs.status IS NOT excluded.status)`,
    );
    this.transaction(() => {
      for (const job of jobs)
        changed += Number(
          upsert.run(
            job.id,
            job.label,
            job.startedAt,
            job.endedAt,
            job.exitCode,
            job.peakMemoryBytes,
            job.status,
            now,
          ).changes,
        );
    });
    return changed;
  }

  /**
   * A job still marked running that started before the host booted was ended by that boot, also
   * when its record was removed before the monitor saw it again. Returns how many were marked.
   */
  interruptJobsBefore(bootTime: number, now = Date.now()): number {
    if (!isTimestamp(bootTime) || !isTimestamp(now)) throw namedError('InvalidBootTime');
    return Number(
      this.db
        .prepare(
          "UPDATE jobs SET status='interrupted', endSeenAt=COALESCE(endSeenAt,?) WHERE status='running' AND startedAt < ?",
        )
        .run(now, bootTime).changes,
    );
  }

  /** Jobs that left 'running' and were not yet decided on for a notice, oldest first. */
  jobsAwaitingNotice(limit = 5): JobEnd[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw namedError('InvalidJobLimit');
    return this.db
      .prepare(
        `SELECT id,label,startedAt,endedAt,exitCode,peakMemoryBytes,status,endSeenAt FROM jobs
         WHERE notifiedAt IS NULL AND status<>'running'
         ORDER BY COALESCE(endedAt,startedAt),id LIMIT ?`,
      )
      .all(limit)
      .map((row) => ({ ...toJob(row), endSeenAt: Number(row.endSeenAt) }));
  }

  /** Records that a job's notice was posted at `at`, or with 0 that none was due. */
  markJobNotice(id: string, at: number): void {
    if (!JOB_ID.test(id) || !isTimestamp(at)) throw namedError('InvalidJobNotice');
    this.db.prepare('UPDATE jobs SET notifiedAt=? WHERE id=? AND notifiedAt IS NULL').run(at, id);
  }

  /** The latest jobs by start time, for the diagnostics and the dashboard export. */
  recentJobs(limit = 10): Job[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw namedError('InvalidJobLimit');
    return this.db
      .prepare(
        'SELECT id,label,startedAt,endedAt,exitCode,peakMemoryBytes,status FROM jobs ORDER BY startedAt DESC,id DESC LIMIT ?',
      )
      .all(limit)
      .map(toJob);
  }

  private metadata(key: string): string | undefined {
    const value = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value;
    return typeof value === 'string' ? value : undefined;
  }

  private setMetadata(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, value);
  }

  /**
   * Called once per start, before the first sample. Returns how the previous run ended and
   * consumes its clean-stop marker, so the marker is read only once. Records this run's version,
   * and when the alert log began if it had not yet. Keys in the existing metadata table: no new
   * table, column or user_version, so an older image still opens the archive.
   */
  beginRun(version: string, now = Date.now()): PreviousRun {
    if (!VERSION_PATTERN.test(version)) throw namedError('InvalidVersion');
    let previous: PreviousRun = { version: null, cleanStopAt: null };
    this.transaction(() => {
      const cleanStopAt = storedTime(this.metadata('clean_stop_at'));
      previous = {
        version:
          storedVersion(this.metadata('clean_stop_version')) ??
          storedVersion(this.metadata('last_version')),
        cleanStopAt,
      };
      this.db
        .prepare("DELETE FROM metadata WHERE key IN ('clean_stop_at','clean_stop_version')")
        .run();
      this.setMetadata('last_version', version);
      this.db
        .prepare('INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)')
        .run(ALERT_LOG_SINCE_KEY, String(now));
    });
    return previous;
  }

  /** The clean-stop marker: written last on an orderly shutdown, after the final flush. */
  recordCleanStop(version: string, at = Date.now()): void {
    if (!VERSION_PATTERN.test(version) || !isTimestamp(at)) throw namedError('InvalidCleanStop');
    this.transaction(() => {
      this.setMetadata('clean_stop_at', String(at));
      this.setMetadata('clean_stop_version', version);
    });
  }

  /**
   * Adds a delivered alert to the bounded six-week log the weekly digest counts. When the log
   * loses alerts, by its 500 bound or because the stored value was damaged, the time from which
   * it is complete moves later, so the digest marks those weeks as partly or not recorded instead
   * of counting too few.
   */
  recordAlert(kind: AlertKind, event: ThermalEvent, at = Date.now()): void {
    if (!isTimestamp(at)) throw namedError('InvalidAlertRecord');
    this.transaction(() => {
      const stored = this.metadata(ALERT_LOG_KEY);
      const log = parseAlertLog(stored);
      const { value, completeFrom } = appendAlert(log, { at, kind, event });
      this.setMetadata(ALERT_LOG_KEY, value);
      const damaged = stored !== undefined && log.length === 0 && stored !== '[]';
      const from = damaged ? at : completeFrom;
      const since = storedTime(this.metadata(ALERT_LOG_SINCE_KEY));
      if (from !== null && (since === null || from > since))
        this.setMetadata(ALERT_LOG_SINCE_KEY, String(from));
    });
  }

  /** The week (its local Monday, YYYY-MM-DD) of the last weekly digest posted or skipped. */
  digestWeek(): string | null {
    const week = this.metadata('digest_last_week');
    return week !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(week) ? week : null;
  }

  recordDigestWeek(week: string): void {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) throw namedError('InvalidDigestWeek');
    this.setMetadata('digest_last_week', week);
  }

  status(): TelemetryStatus {
    const first = this.db.prepare('SELECT MIN(at) AS at FROM metrics').get()?.at;
    return {
      healthy: this.metricsHealthy && this.auditHealthy,
      lastSavedAt: this.lastSavedAt,
      metricCount: this.metricCount,
      commandCount: this.commandCount,
      firstAt: first === null ? null : Number(first),
      recoveries: Number(
        this.db.prepare("SELECT value FROM metadata WHERE key='recoveries'").get()?.value ?? 0,
      ),
      pendingSamples: this.pending.size,
      auditFailures: this.auditFailures,
      droppedSamples: this.droppedSamples,
    };
  }

  lastMetricAt(now = Date.now()): number | null {
    const at = this.db.prepare('SELECT MAX(at) AS at FROM metrics WHERE at<=?').get(now)!.at;
    return at === null ? null : Number(at);
  }

  close(): void {
    if (this.closed) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      this.db.close();
      this.closed = true;
    }
  }
}
