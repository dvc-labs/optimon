import { MessageFlags, type ChatInputCommandInteraction, type EmbedBuilder } from 'discord.js';
import type { Config } from './config.js';
import type { SnapshotPublisher } from './dashboard-publisher.js';
import {
  handleCommand,
  isKnownCommand,
  isRetiredCommand,
  type CommandContext,
} from './commands.js';
import { Cooldown, ReportControls, type PostKind } from './controls.js';
import {
  alertText,
  cpuEmbed,
  digestEmbed,
  diskEmbed,
  failureEmbed,
  jobEmbed,
  memoryCriticalEmbed,
  memoryEmbed,
  notReadyEmbed,
  statsEmbed,
  storageRecoveryField,
  thermalEmbed,
  throttleEmbed,
} from './embeds.js';
import { formatPercent, formatTemperature } from './format.js';
import { LABELS } from './glossary.js';
import type { AlertKind } from './alert-log.js';
import type { PreviousRun, StartupContext } from './availability.js';
import {
  DIGEST_CATCH_UP_MS,
  digestDueAt,
  digestWeekKey,
  digestWindow,
  weekStart,
} from './digest.js';
import type { ConnectionStatus } from './discord-connection.js';
import { withDeadline } from './deadline.js';
import { ExternalHeartbeat } from './heartbeat.js';
import { pointFromSnapshot } from './history.js';
import type { HistoryReader } from './history-query.js';
import {
  JOB_DIRECTORY_WARN,
  JOB_NOTICE_RETRY_MS,
  jobNoticeDue,
  jobStatus,
  readJobRecords,
} from './jobs.js';
import { log, safeError } from './log.js';
import { hottestTemperature, type Snapshot } from './metrics.js';
import {
  CpuWatch,
  DiskWatch,
  MemoryCriticalWatch,
  MemoryWatch,
  MetricsCache,
  SAMPLE_INTERVAL_MS,
  ThermalWatch,
  ThrottleWatch,
  type ThermalEvent,
} from './monitoring.js';
import type { AlertMessage, BotReporter, ChannelAccess } from './reporter.js';
import { scheduleReports } from './scheduler.js';
import type { CommandOutcome, TelemetryStore } from './telemetry.js';
import { VERSION } from './version.js';

/**
 * Every bot-initiated channel post gets this deadline, shorter than the sample interval. A send that
 * outlives it (a REST timeout chain or a long 429 wait) is aborted and an alert retries on a later
 * sample; the sampler itself never waits for Discord.
 */
export const DELIVERY_TIMEOUT_MS = 50_000;
/** Shutdown waits this long for in-flight work, then closes storage and Discord regardless. */
export const SHUTDOWN_GRACE_MS = 5000;
/** How often the runtime checks whether the weekly digest is due: it posts within a minute. */
export const DIGEST_CHECK_MS = 60_000;
/** After a failed digest query or post, the next attempt waits this long (within its day). */
export const DIGEST_RETRY_MS = 15 * 60_000;

export interface RuntimeGateway {
  applicationId(): string;
  isReady(): boolean;
  ping(): number;
  register(): Promise<void>;
  activity(text: string): void;
  destroy(): Promise<void>;
}
interface RuntimeOptions {
  gateway: RuntimeGateway;
  telemetry: TelemetryStore;
  archive: HistoryReader;
  reporter: Pick<BotReporter, 'send'> & Partial<Pick<BotReporter, 'missingPermissions'>>;
  collect: () => Promise<Snapshot>;
  heartbeat?: ExternalHeartbeat;
  publisher?: SnapshotPublisher;
  connectionStatus?: () => ConnectionStatus;
  schedule?: typeof scheduleReports;
  logger?: typeof log;
  now?: () => number;
  /** Elapsed-time clock for intervals; a wall-clock step back must not postpone them. */
  monotonic?: () => number;
  deliveryTimeoutMs?: number;
  shutdownGraceMs?: number;
}

export class MonitorRuntime {
  readonly reports = new ReportControls();
  readonly thermal = new ThermalWatch();
  readonly disk = new DiskWatch();
  readonly memory = new MemoryWatch();
  readonly cpu = new CpuWatch();
  readonly memoryCritical = new MemoryCriticalWatch();
  readonly throttle = new ThrottleWatch();
  readonly cache: MetricsCache;
  private readonly context: CommandContext;
  private readonly heartbeat: ExternalHeartbeat;
  private readonly schedule: typeof scheduleReports;
  private readonly logger: typeof log;
  private tasks = new Set<Promise<unknown>>();
  private stopping = false;
  private initialized = false;
  private discordInitialized = false;
  private firstSample: StartupContext | null = null;
  private lastSampleAt: number | null = null;
  private readonly previousAt: number | null;
  private startup: Promise<void> | null = null;
  private discordStartup: Promise<void> | null = null;
  private shutdown: Promise<void> | null = null;
  private nextAuditCleanup: number | null = null;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly deliveryTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  // Aborted at shutdown: pending Discord sends stop instead of holding the process open.
  private readonly halt = new AbortController();
  private readonly alerts = new Map<AlertKind, Promise<void>>();
  private historyExport: Promise<void> | null = null;
  /** The running scan of the job directory; a sample never starts a second one. */
  private jobScan: Promise<void> | null = null;
  /** Refused job files of the last scan, so a bad file is logged once, not every minute. */
  private jobsRefused = 0;
  /** Whether the job directory was last seen above its size warning, to log that once. */
  private jobsLarge = false;
  /**
   * Notices Discord accepted whose marker could not be stored yet, with when they were posted.
   * The next scan stores only the marker, so a storage failure does not post a notice twice
   * while this process runs. The list is in memory: a restart before the marker is stored can
   * post the notice once more.
   */
  private readonly jobNoticesPosted = new Map<string, number>();
  private stopSamples: (() => void) | null = null;
  private stopReports: (() => void) | null = null;
  private stopDigest: (() => void) | null = null;
  private readonly previousRun: PreviousRun | null;
  /** The last digest week posted or skipped, once read from the archive. */
  private digestDone: string | null | undefined = undefined;
  private digestRetryAt = 0;
  private channel: ChannelAccess = { checkedAt: null, missing: [], error: null };

  constructor(
    private readonly config: Config,
    private readonly options: RuntimeOptions,
  ) {
    this.logger = options.logger ?? log;
    this.schedule = options.schedule ?? scheduleReports;
    this.heartbeat = options.heartbeat ?? new ExternalHeartbeat(config.heartbeatUrl);
    const now = options.now ?? Date.now;
    this.now = now;
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.deliveryTimeoutMs = options.deliveryTimeoutMs ?? DELIVERY_TIMEOUT_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.previousAt = options.telemetry.lastMetricAt(now());
    // How the previous run ended, read once per start and before the first sample. Reading it
    // also removes its clean-stop marker, so a later crash of this run cannot pass for clean.
    let previousRun: PreviousRun | null = null;
    try {
      previousRun = options.telemetry.beginRun(VERSION, now());
    } catch (error) {
      this.logger('previous_run_read_failed', safeError(error));
    }
    this.previousRun = previousRun;
    this.cache = new MetricsCache(async () => {
      const snapshot = await options.collect();
      if (snapshot.unavailable.length)
        this.logger('metrics_unavailable', { readings: snapshot.unavailable });
      // Every reading, a command's too, moves the throttle baseline and gets the events of the
      // last hour, so /stats, the dashboard and the alert agree.
      return snapshot.throttle
        ? {
            ...snapshot,
            throttle: { ...snapshot.throttle, recent: this.throttle.record(snapshot) },
          }
        : snapshot;
    }, now);
    this.context = {
      config,
      cache: this.cache,
      reports: this.reports,
      // /snapshot posts through the same deadline and shutdown abort as reports and alerts.
      reporter: { send: (embed) => this.deliver(embed) },
      cooldown: new Cooldown(10_000),
      manualCooldown: new Cooldown(60_000, 1),
      gatewayPing: () => options.gateway.ping(),
      historyStorage: options.telemetry,
      archive: {
        summary: (minutes) => options.archive.summary(minutes),
        compare: (minutes) => options.archive.compare(minutes),
        availability: () => options.archive.availability(),
        digest: (window) => options.archive.digest(window),
        recentCommands: (limit) => options.telemetry.recentCommands(limit),
      },
      heartbeatStatus: () => this.heartbeat.status(),
      exportStatus: () => options.publisher?.status?.() ?? null,
      connectionStatus: () => options.connectionStatus?.() ?? null,
      channelAccess: () => this.checkChannel(),
    };
  }

  get ready(): boolean {
    return (
      this.initialized &&
      this.discordInitialized &&
      !this.stopping &&
      this.options.gateway.isReady()
    );
  }

  get healthy(): boolean {
    const age = this.lastSampleAt === null ? Infinity : this.now() - this.lastSampleAt;
    return this.initialized && !this.stopping && age >= -5000 && age < 150_000;
  }

  private track<T>(task: Promise<T>): Promise<T> {
    const tracked = task.finally(() => {
      this.tasks.delete(tracked);
    });
    this.tasks.add(tracked);
    return tracked;
  }

  start(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.startup ??= this.track(this.startInternal());
    return this.startup;
  }

  private async startInternal(): Promise<void> {
    this.initialized = true;
    this.logger('monitoring_started', { version: VERSION, host: this.config.hostName });
    try {
      await this.sample();
    } catch (error) {
      this.logger('monitor_sample_failed', safeError(error));
    }
    if (this.stopping) return;
    this.stopSamples = this.schedule(
      () => this.sample(),
      SAMPLE_INTERVAL_MS,
      (error) => this.logger('monitor_sample_failed', safeError(error)),
    );
    this.stopReports = this.schedule(
      () => this.postScheduled(),
      this.config.intervalMinutes * 60_000,
      (error) => this.logger('scheduled_report_task_failed', safeError(error)),
    );
    this.stopDigest = this.schedule(
      () => this.checkDigest(),
      DIGEST_CHECK_MS,
      (error) => this.logger('weekly_digest_check_failed', safeError(error)),
    );
  }

  discordReady(): Promise<void> {
    if (this.stopping || this.discordInitialized) return Promise.resolve();
    this.discordStartup ??= this.track(this.prepareDiscord()).finally(() => {
      this.discordStartup = null;
    });
    return this.discordStartup;
  }

  private async prepareDiscord(): Promise<void> {
    await this.start();
    if (this.stopping) return;
    if (!this.options.gateway.isReady())
      throw Object.assign(new Error('Discord setup interrupted.'), {
        name: 'DiscordSetupInterrupted',
      });
    if (this.options.gateway.applicationId() !== this.config.applicationId) {
      throw Object.assign(new Error('Application ID mismatch.'), { name: 'ApplicationIdMismatch' });
    }
    await this.options.gateway.register();
    if (this.stopping) return;
    if (!this.options.gateway.isReady())
      throw Object.assign(new Error('Discord setup interrupted.'), {
        name: 'DiscordSetupInterrupted',
      });
    this.discordInitialized = true;
    this.logger('ready', {
      version: VERSION,
      host: this.config.hostName,
      reportIntervalMinutes: this.config.intervalMinutes,
      ownerControlsEnabled: this.config.adminId !== null,
      thermalAlertsEnabled: this.config.thermalAlerts,
      heartbeatEnabled: this.config.heartbeatUrl !== null,
      alertMentionsEnabled: this.config.alertRoleId !== null,
    });
    // Slash-command replies work without channel permissions; channel posts do not. Say so early.
    await this.checkChannel();
    try {
      const snapshot = await this.cache.getSnapshot();
      this.updateActivity(snapshot);
      await this.pingHeartbeat(snapshot);
      const embed = statsEmbed(snapshot, this.config, true, this.firstSample);
      if (!this.ready) return;
      const storage = this.options.telemetry.status();
      if (storage.recoveries) embed.addFields(storageRecoveryField());
      await this.deliver(embed);
      this.reports.lastReportAt = Date.now();
    } catch (error) {
      if (this.halt.signal.aborted) return;
      this.postFailed('startup', 'startup_notification_failed', error);
    }
  }

  /** Re-reads the report channel's permissions; never throws. */
  private async checkChannel(): Promise<ChannelAccess> {
    const check = this.options.reporter.missingPermissions;
    if (!check) return this.channel;
    try {
      // The same deadline and shutdown abort as channel posts: a hung channel fetch cannot hold
      // the startup notice, a /diagnostics reply or shutdown open.
      const missing = await withDeadline(
        () => check.call(this.options.reporter),
        this.deliveryTimeoutMs,
        this.halt.signal,
      );
      this.channel = { checkedAt: this.now(), missing, error: null };
      if (missing.length) this.logger('report_channel_permissions_missing', { missing });
    } catch (error) {
      if (this.halt.signal.aborted) return this.channel;
      this.channel = {
        checkedAt: this.now(),
        missing: [],
        error: error instanceof Error ? error.name : 'Error',
      };
      this.logger('report_channel_check_failed', safeError(error));
    }
    return this.channel;
  }

  private postFailed(
    kind: PostKind,
    event: string,
    error: unknown,
    details: Record<string, unknown> = {},
  ): void {
    this.reports.recordFailure(kind);
    this.logger(event, { ...details, ...safeError(error) });
    // A lost permission is the usual cause; refresh what /diagnostics shows, without making
    // sampling, alerts or the heartbeat wait for Discord.
    if (!this.stopping && this.options.gateway.isReady())
      this.track(this.checkChannel()).catch((failure: unknown) =>
        this.logger('report_channel_check_failed', safeError(failure)),
      );
  }

  sample(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return this.track(this.sampleInternal());
  }

  private async sampleInternal(): Promise<void> {
    const snapshot = await this.cache.getSnapshot();
    if (this.stopping) return;
    this.firstSample ??= {
      previousAt: this.previousAt,
      firstAt: snapshot.capturedAt.getTime(),
      bootTime: snapshot.bootTime,
      previous: this.previousRun,
    };
    const point = pointFromSnapshot(snapshot);
    try {
      this.options.telemetry.recordMetrics(point ? [point] : []);
    } catch (error) {
      this.logger('metric_archive_write_failed', safeError(error));
    }
    // Start the live projection now and await it last. The history export and Discord alerts run
    // in the background: a slow archive query or a rate-limited send cannot delay the next sample,
    // the external heartbeat or the health record.
    const live = this.exportLive(snapshot);
    this.exportHistory();
    if (this.nextAuditCleanup === null || this.monotonic() >= this.nextAuditCleanup) {
      try {
        const removed = this.options.telemetry.pruneCommands(
          this.config.auditRetentionDays,
          this.now(),
        );
        if (removed) this.logger('audit_records_expired', { records: removed });
        this.nextAuditCleanup = this.monotonic() + 3600_000;
      } catch (error) {
        this.nextAuditCleanup = this.monotonic() + 15 * 60_000;
        this.logger('audit_retention_failed', safeError(error));
      }
    }
    this.scanJobs(snapshot);
    this.updateActivity(snapshot);
    if (this.config.thermalAlerts) {
      this.alert('thermal', this.thermal.observe(snapshot), snapshot);
      // Throttling is the CPU's own answer to heat, so the thermal setting covers it too.
      this.alert('throttle', this.throttle.observe(snapshot), snapshot);
    }
    if (this.config.diskAlerts) this.alert('disk', this.disk.observe(snapshot), snapshot);
    // Memory alerts need no setting: they read the meminfo the monitor reads anyway. Nor do the
    // CPU and critical memory alerts, for the same reason.
    this.alert('memory', this.memory.observe(snapshot), snapshot);
    this.alert('memoryCritical', this.memoryCritical.observe(snapshot), snapshot);
    this.alert('cpu', this.cpu.observe(snapshot), snapshot);
    await this.pingHeartbeat(snapshot);
    await live;
    this.lastSampleAt = snapshot.capturedAt.getTime();
  }

  /**
   * Reads the job directory in the background, at most one scan at a time, so a slow or large
   * directory never delays a sample. Storage failures are logged and retried on the next sample.
   */
  private scanJobs(snapshot: Snapshot): void {
    const directory = this.config.jobsPath;
    if (directory === null || this.jobScan || this.stopping) return;
    this.jobScan = this.track(this.scanJobsInternal(directory, snapshot.bootTime))
      .catch((error: unknown) => this.logger('job_records_failed', safeError(error)))
      .finally(() => {
        this.jobScan = null;
      });
  }

  private async scanJobsInternal(directory: string, bootTime: number | null): Promise<void> {
    const scan = await readJobRecords(directory);
    if (this.stopping) return;
    if (scan.refused !== this.jobsRefused) {
      this.jobsRefused = scan.refused;
      if (scan.refused) this.logger('job_records_refused', { files: scan.refused });
    }
    if (scan.total > JOB_DIRECTORY_WARN !== this.jobsLarge) {
      this.jobsLarge = scan.total > JOB_DIRECTORY_WARN;
      if (this.jobsLarge) this.logger('job_directory_large', { files: scan.total });
    }
    const telemetry = this.options.telemetry;
    const changed = telemetry.recordJobs(
      scan.records.map((record) => ({ ...record, status: jobStatus(record, bootTime) })),
      this.now(),
    );
    const interrupted = bootTime === null ? 0 : telemetry.interruptJobsBefore(bootTime, this.now());
    if (changed || interrupted) this.logger('job_records_stored', { changed, interrupted });
    await this.noticeJobs();
  }

  /** Stores a notice's marker; on failure the id waits in jobNoticesPosted for the next scan. */
  private recordJobNotice(id: string, at: number): void {
    try {
      this.options.telemetry.markJobNotice(id, at);
      this.jobNoticesPosted.delete(id);
    } catch (error) {
      this.jobNoticesPosted.set(id, at);
      this.logger('job_notice_record_failed', { job: id, ...safeError(error) });
    }
  }

  /**
   * Posts a notice for each job that left 'running', once: a long job that ended, or one a boot
   * interrupted. Whether a job deserves one is judged by when the bot first saw it end, so a
   * retry keeps that answer. A job not worth a notice, or one that ended while reports were
   * paused, is marked so it is never considered again. A failed post is retried on later scans
   * for up to a day after the end was seen.
   */
  private async noticeJobs(): Promise<void> {
    for (const [id, at] of [...this.jobNoticesPosted]) this.recordJobNotice(id, at);
    for (const job of this.options.telemetry.jobsAwaitingNotice()) {
      if (this.stopping) return;
      if (this.jobNoticesPosted.has(job.id)) continue;
      if (!jobNoticeDue(job, job.endSeenAt)) {
        this.recordJobNotice(job.id, 0);
        continue;
      }
      if (this.now() - job.endSeenAt > JOB_NOTICE_RETRY_MS) {
        this.recordJobNotice(job.id, 0);
        this.logger('job_notice_skipped', { job: job.id, reason: 'expired' });
        continue;
      }
      if (this.reports.isPaused()) {
        this.recordJobNotice(job.id, 0);
        this.logger('job_notice_skipped', { job: job.id, reason: 'paused' });
        continue;
      }
      if (!this.ready) return;
      try {
        await this.deliver(jobEmbed(job, this.config));
      } catch (error) {
        if (this.halt.signal.aborted) return;
        this.postFailed('job', 'job_notice_failed', error, { job: job.id });
        return;
      }
      this.logger('job_notice_sent', { job: job.id, status: job.status });
      this.recordJobNotice(job.id, this.now());
    }
  }

  private deliver(embed: EmbedBuilder, alert?: AlertMessage): Promise<void> {
    return withDeadline(
      (signal) => this.options.reporter.send(embed, alert ? { signal, alert } : { signal }),
      this.deliveryTimeoutMs,
      this.halt.signal,
    );
  }

  private alert(kind: AlertKind, event: ThermalEvent | null, snapshot: Snapshot): void {
    // One delivery per watch at a time. While it is pending, the next sample observes the same
    // transition again, and a second send would duplicate it. hot/recovered stay in order because
    // a watch only reports 'recovered' after 'hot' was confirmed, and vice versa.
    if (!event || !this.ready || this.alerts.has(kind)) return;
    const episode = this.throttle.episode;
    const embed =
      kind === 'throttle'
        ? throttleEmbed(event, snapshot, this.config, episode)
        : {
            thermal: thermalEmbed,
            disk: diskEmbed,
            memory: memoryEmbed,
            cpu: cpuEmbed,
            memoryCritical: memoryCriticalEmbed,
          }[kind](event, snapshot, this.config);
    // Warnings may mention the alert role; recoveries mention nobody.
    const message = {
      text: alertText(kind, event, snapshot, this.config, episode),
      mention: event === 'hot',
    };
    const delivery = this.track(this.deliverAlert(kind, event, embed, message)).finally(() => {
      this.alerts.delete(kind);
    });
    this.alerts.set(kind, delivery);
  }

  private async deliverAlert(
    kind: AlertKind,
    event: ThermalEvent,
    embed: EmbedBuilder,
    message: AlertMessage,
  ) {
    try {
      await this.deliver(embed, message);
      // Commit only after Discord accepted it; a failed or expired send retries on a later sample.
      this[kind].confirm(event);
      this.logger(`${kind}_notification_sent`, { state: event });
      // The weekly digest counts the warnings that went out.
      try {
        this.options.telemetry.recordAlert(kind, event, this.now());
      } catch (error) {
        this.logger('alert_record_failed', { kind, ...safeError(error) });
      }
    } catch (error) {
      if (this.halt.signal.aborted) return;
      this.postFailed(kind, `${kind}_notification_failed`, error, { state: event });
    }
  }

  private updateActivity(snapshot: Snapshot): void {
    if (!this.ready) return;
    const temperature = hottestTemperature(snapshot);
    // The same names and number formats as /stats and the dashboard.
    const readings = [
      temperature === null ? null : formatTemperature(temperature),
      snapshot.cpuPercent === null ? null : `${LABELS.cpu} ${formatPercent(snapshot.cpuPercent)}`,
      snapshot.memory === null
        ? null
        : `${LABELS.memory} ${formatPercent(snapshot.memory.percent)}`,
    ].filter(Boolean);
    try {
      this.options.gateway.activity(
        `${this.config.hostName} · ${readings.join(' · ') || 'readings unavailable'}`.slice(0, 128),
      );
    } catch (error) {
      this.logger('discord_activity_failed', safeError(error));
    }
  }

  private async pingHeartbeat(snapshot: Snapshot): Promise<void> {
    if (
      this.ready &&
      (snapshot.cpuPercent !== null || snapshot.memory !== null || snapshot.temperatures.length > 0)
    ) {
      try {
        await this.heartbeat.ping();
      } catch (error) {
        this.logger('external_heartbeat_failed', safeError(error));
      }
    }
  }

  private async exportLive(snapshot: Snapshot): Promise<void> {
    if (!this.options.publisher) return;
    try {
      await this.options.publisher.publishLive(snapshot);
    } catch (error) {
      this.logger('dashboard_export_failed', { export: 'live', ...safeError(error) });
    }
  }

  private exportHistory(): void {
    const publisher = this.options.publisher;
    if (!publisher?.publishHistory || this.historyExport) return;
    this.historyExport = this.track(
      publisher.publishHistory().catch((error: unknown) => {
        if (!this.stopping)
          this.logger('dashboard_export_failed', { export: 'history', ...safeError(error) });
      }),
    ).finally(() => {
      this.historyExport = null;
    });
  }

  postScheduled(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return this.track(this.postInternal());
  }

  private async postInternal(): Promise<void> {
    if (!this.ready || this.reports.isPaused()) return;
    try {
      const snapshot = await this.cache.getSnapshot();
      if (!this.ready || this.reports.isPaused()) return;
      await this.deliver(statsEmbed(snapshot, this.config));
      this.reports.lastReportAt = Date.now();
      this.logger('stats_report_sent');
    } catch (error) {
      if (this.halt.signal.aborted) return;
      this.postFailed('scheduled', 'stats_report_failed', error);
    }
  }

  /**
   * Posts the weekly digest once it is due (Monday 09:00 local time) and not yet posted, while
   * Discord is ready. A digest missed while the bot was down or disconnected goes out within a
   * day of its due time; after that it waits for the next week. The posted week is kept in the
   * archive, so a restart never posts it twice. Like the hourly reports, a pause skips it.
   */
  checkDigest(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return this.track(this.digestInternal());
  }

  private async digestInternal(): Promise<void> {
    if (!this.ready || this.monotonic() < this.digestRetryAt) return;
    const now = this.now();
    const due = digestDueAt(now);
    if (now - due >= DIGEST_CATCH_UP_MS) return;
    const window = digestWindow(weekStart(due));
    const week = digestWeekKey(window);
    if (this.digestDone === undefined) this.digestDone = this.options.telemetry.digestWeek();
    if (this.digestDone === week) return;
    if (this.reports.isPaused()) {
      this.markDigest(week);
      this.logger('weekly_digest_skipped', { week, reason: 'paused' });
      return;
    }
    let embed: EmbedBuilder;
    try {
      embed = digestEmbed(await this.options.archive.digest(window), this.config);
    } catch (error) {
      if (this.stopping) return;
      this.digestRetryAt = this.monotonic() + DIGEST_RETRY_MS;
      this.logger('weekly_digest_query_failed', { week, ...safeError(error) });
      return;
    }
    // A pause that began during the query skips it on the next check.
    if (!this.ready || this.reports.isPaused()) return;
    try {
      await this.deliver(embed);
    } catch (error) {
      if (this.halt.signal.aborted) return;
      this.digestRetryAt = this.monotonic() + DIGEST_RETRY_MS;
      this.postFailed('digest', 'weekly_digest_failed', error, { week });
      return;
    }
    this.markDigest(week);
    this.reports.lastReportAt = Date.now();
    this.logger('weekly_digest_sent', { week });
  }

  private markDigest(week: string): void {
    this.digestDone = week;
    try {
      this.options.telemetry.recordDigestWeek(week);
    } catch (error) {
      // This process still remembers it; only a restart within the day could post it again.
      this.logger('weekly_digest_record_failed', safeError(error));
    }
  }

  dispatch(interaction: ChatInputCommandInteraction): Promise<boolean> {
    const name = interaction.commandName;
    if (this.stopping || (!isKnownCommand(name) && !isRetiredCommand(name)))
      return Promise.resolve(false);
    // Between ClientReady and finished registration (or forever after an application ID
    // mismatch), answer instead of leaving Discord to say "The application did not respond".
    if (!this.ready) return this.track(this.notReady(interaction));
    return this.track(this.dispatchInternal(interaction));
  }

  private async notReady(interaction: ChatInputCommandInteraction): Promise<boolean> {
    this.logger('interaction_before_ready', { command: interaction.commandName });
    try {
      await interaction.reply({
        embeds: [notReadyEmbed()],
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      this.logger('interaction_response_failed', safeError(error));
    }
    return true;
  }

  /** Failures are private: a public "thinking…" reply is removed instead of left in the channel. */
  private async replyFailure(
    interaction: ChatInputCommandInteraction,
    error: unknown,
  ): Promise<void> {
    const payload = { embeds: [failureEmbed(error)], allowedMentions: { parse: [] as [] } };
    if (!interaction.deferred) {
      if (!interaction.replied)
        await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.ephemeral) {
      await interaction.editReply(payload);
      return;
    }
    try {
      await interaction.deleteReply();
    } catch (deleteError) {
      this.logger('interaction_response_failed', safeError(deleteError));
      await interaction.editReply(payload);
      return;
    }
    await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
  }

  private async dispatchInternal(interaction: ChatInputCommandInteraction): Promise<boolean> {
    const started = performance.now();
    let outcome: CommandOutcome = 'ok';
    // Begin Discord acknowledgement before synchronous durable audit work.
    const handling = handleCommand(interaction, {
      ...this.context,
      auditOutcome: (value) => {
        outcome = value;
      },
    });
    const auditable = interaction.guildId === this.config.guildId;
    if (auditable) {
      try {
        this.options.telemetry.startCommand({
          id: interaction.id,
          command: interaction.commandName,
          actorId: interaction.user.id,
          guildId: this.config.guildId,
          channelId: interaction.channelId,
          startedAt: interaction.createdTimestamp,
        });
      } catch (error) {
        this.logger('command_audit_failed', { phase: 'start', ...safeError(error) });
      }
    }
    try {
      await handling;
    } catch (error) {
      outcome = 'failed';
      this.logger('interaction_failed', safeError(error));
      try {
        await this.replyFailure(interaction, error);
      } catch (replyError) {
        this.logger('interaction_response_failed', safeError(replyError));
      }
    } finally {
      if (auditable) {
        try {
          this.options.telemetry.finishCommand(
            interaction.id,
            outcome,
            Date.now(),
            performance.now() - started,
          );
        } catch (error) {
          this.logger('command_audit_failed', { phase: 'finish', ...safeError(error) });
        }
      }
    }
    return true;
  }

  /**
   * An orderly stop. `clean` (the default, for SIGTERM and SIGINT) records the clean-stop marker
   * after the final flush; a stop after a fatal error passes false, so the next start reports
   * that the run did not end cleanly.
   */
  stop({ clean = true }: { clean?: boolean } = {}): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.stopping = true;
    this.initialized = false;
    this.stopSamples?.();
    this.stopReports?.();
    this.stopDigest?.();
    this.heartbeat.stop();
    this.shutdown = (async () => {
      // Give in-flight work a short chance to finish, but never let a hung Discord send or a slow
      // archive query keep storage open until the process is killed. Storage closes before the
      // gateway; destroying the client aborts remaining REST work, and late audit writes log.
      const abandoned = await this.drain(this.shutdownGraceMs);
      if (abandoned) this.logger('shutdown_tasks_abandoned', { tasks: abandoned });
      this.halt.abort();
      try {
        await this.options.archive.close();
      } catch (error) {
        this.logger('history_reader_close_failed', safeError(error));
      }
      try {
        this.options.telemetry.flush();
      } catch (error) {
        this.logger('telemetry_shutdown_flush_failed', safeError(error));
      }
      // Last write before close: only a run that got this far counts as a clean stop.
      if (clean)
        try {
          this.options.telemetry.recordCleanStop(VERSION, this.now());
        } catch (error) {
          this.logger('clean_stop_record_failed', safeError(error));
        }
      try {
        this.options.telemetry.close();
      } catch (error) {
        this.logger('telemetry_close_failed', safeError(error));
      }
      await this.options.gateway.destroy();
    })();
    return this.shutdown;
  }

  private async drain(ms: number): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    const settled = (async () => {
      while (this.tasks.size) await Promise.allSettled([...this.tasks]);
    })();
    try {
      await Promise.race([settled, expired]);
    } finally {
      clearTimeout(timer);
    }
    return this.tasks.size;
  }
}
