import { Worker } from 'node:worker_threads';
import type { PublicHistory } from './dashboard-data.js';
import type { MonitoringAvailability } from './availability.js';
import { isDigestWindow, type DigestWindow, type WeeklyDigest } from './digest.js';
import {
  EXPORT_TIMEOUT_MS,
  HISTORY_WINDOWS,
  QUERY_CACHE_MS,
  QUERY_TIMEOUT_MS,
  type HistorySummary,
} from './history.js';
import type { HistoryComparison, HistoryReader, QueryKind, QueryResult } from './history-query.js';

interface QueryMessage {
  id: number;
  kind: QueryKind;
  minutes: number;
  now: number;
  window?: DigestWindow;
}
interface Pending {
  key: string;
  message: QueryMessage;
  requestedAt: number;
  promise: Promise<QueryResult>;
  timer: NodeJS.Timeout | null;
  // The worker this request was posted to; a re-post after a retirement must not duplicate it.
  sentTo: Worker | null;
  resolve(value: QueryResult): void;
  reject(error: Error): void;
}
function namedError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

/**
 * One lazy read-only worker; twelve command queries, availability, one weekly digest and one
 * coalesced public export. The export has its own budget: when it runs out, only the export
 * fails, and users' queries queued behind it run again on a replacement worker with fresh
 * deadlines.
 */
export class ArchiveReader implements HistoryReader {
  private worker: Worker | null = null;
  private stopping = false;
  private closing: Promise<void> | null = null;
  private retiring: Promise<void> | null = null;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private cache = new Map<string, { at: number; result: QueryResult }>();
  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {}
  summary(minutes: number): Promise<HistorySummary> {
    return this.request('summary', minutes) as Promise<HistorySummary>;
  }
  compare(minutes: number): Promise<HistoryComparison> {
    return this.request('compare', minutes) as Promise<HistoryComparison>;
  }
  dashboard(): Promise<PublicHistory> {
    return this.request('dashboard', 0) as Promise<PublicHistory>;
  }
  availability(): Promise<MonitoringAvailability> {
    return this.request('availability', 0) as Promise<MonitoringAvailability>;
  }
  /** The weekly digest; one cache entry at a time, for the most recently asked week. */
  digest(window: DigestWindow): Promise<WeeklyDigest> {
    if (!isDigestWindow(window)) return Promise.reject(namedError('UnsupportedHistoryWindow'));
    const { baselineFrom, previousFrom, from, to } = window;
    return this.request('digest', 0, {
      baselineFrom,
      previousFrom,
      from,
      to,
    }) as Promise<WeeklyDigest>;
  }
  private request(kind: QueryKind, minutes: number, window?: DigestWindow): Promise<QueryResult> {
    if (this.stopping) return Promise.reject(namedError('ArchiveReaderClosed'));
    // Only the digest carries a window, and it always does.
    if (
      (kind === 'digest') !== (window !== undefined) ||
      (kind === 'dashboard' || kind === 'availability' || kind === 'digest'
        ? minutes !== 0
        : !(HISTORY_WINDOWS as readonly number[]).includes(minutes))
    )
      return Promise.reject(namedError('UnsupportedHistoryWindow'));
    const now = this.now();
    const key = window
      ? `${kind}:${window.baselineFrom}:${window.previousFrom}:${window.from}:${window.to}`
      : `${kind}:${minutes}`;
    const cached = this.cache.get(key);
    if (cached && now >= cached.at && now - cached.at < QUERY_CACHE_MS)
      return Promise.resolve(structuredClone(cached.result));
    for (const request of this.pending.values())
      if (request.key === key) return request.promise.then((value) => structuredClone(value));
    let resolve!: Pending['resolve'];
    let reject!: Pending['reject'];
    const promise = new Promise<QueryResult>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const id = ++this.sequence;
    const message: QueryMessage = window
      ? { id, kind, minutes, now, window }
      : { id, kind, minutes, now };
    // A query queued behind the export starts its own deadline when the export settles.
    const waiting = kind !== 'dashboard' && this.exporting();
    const request: Pending = {
      key,
      message,
      requestedAt: now,
      promise,
      resolve,
      reject,
      timer: null,
      sentTo: null,
    };
    this.pending.set(id, request);
    if (!waiting) this.arm(id, request);
    this.post(id);
    return promise.then((value) => structuredClone(value));
  }
  private exporting(): boolean {
    for (const request of this.pending.values())
      if (request.message.kind === 'dashboard') return true;
    return false;
  }
  private arm(id: number, request: Pending): void {
    if (request.timer) clearTimeout(request.timer);
    request.timer = setTimeout(
      () => this.expire(id),
      request.message.kind === 'dashboard' ? EXPORT_TIMEOUT_MS : QUERY_TIMEOUT_MS,
    );
  }
  /** After the export settles, every remaining query was queued behind it: restart its deadline. */
  private rearmQueries(): void {
    for (const [id, request] of this.pending)
      if (request.message.kind !== 'dashboard') this.arm(id, request);
  }
  private expire(id: number): void {
    const request = this.pending.get(id);
    if (!request) return;
    if (request.message.kind !== 'dashboard') {
      this.fail(namedError('ArchiveQueryTimeout'));
      return;
    }
    // The worker is still busy with the export and cannot be interrupted. Fail only the export,
    // retire the worker and run the queries that were waiting behind it on a replacement.
    if (request.timer) clearTimeout(request.timer);
    this.pending.delete(id);
    request.reject(namedError('ArchiveQueryTimeout'));
    const worker = this.worker;
    this.worker = null;
    if (worker) this.retire(worker);
    this.rearmQueries();
    for (const queued of this.pending.keys()) this.post(queued);
  }
  private post(id: number): void {
    const request = this.pending.get(id);
    if (this.stopping || !request) return;
    if (this.retiring) {
      this.retiring
        .then(() => this.post(id))
        .catch(() => {
          if (this.pending.has(id)) this.fail(namedError('ArchiveReaderUnavailable'));
        });
      return;
    }
    try {
      const worker = this.getWorker();
      if (request.sentTo === worker) return;
      worker.postMessage(request.message);
      request.sentTo = worker;
    } catch {
      this.fail(namedError('ArchiveReaderUnavailable'));
    }
  }
  private retire(worker: Worker): void {
    const retired = worker.terminate().then(() => {});
    this.retiring = retired;
    retired.then(
      () => {
        if (this.retiring === retired) this.retiring = null;
      },
      () => {},
    );
  }
  private getWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./history-worker.js', import.meta.url), {
      workerData: { path: this.path },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 32 },
    });
    this.worker = worker;
    worker.on(
      'message',
      (message: { id: number; result?: QueryResult; error?: Record<string, string | number> }) => {
        if (this.worker !== worker) return;
        const request = this.pending.get(message.id);
        if (!request) return;
        if (request.timer) clearTimeout(request.timer);
        this.pending.delete(message.id);
        if (message.result) {
          // A new digest week replaces the last one, so the cache stays bounded.
          if (request.message.kind === 'digest')
            for (const key of this.cache.keys())
              if (key.startsWith('digest:')) this.cache.delete(key);
          this.cache.set(request.key, { at: request.requestedAt, result: message.result });
          request.resolve(message.result);
        } else request.reject(Object.assign(namedError('ArchiveQueryFailed'), message.error));
        if (request.message.kind === 'dashboard') this.rearmQueries();
      },
    );
    worker.on('error', () => {
      if (this.worker === worker) this.fail(namedError('ArchiveReaderUnavailable'));
    });
    worker.on('exit', () => {
      if (this.worker === worker) this.fail(namedError('ArchiveReaderUnavailable'));
    });
    return worker;
  }
  private fail(error: Error): void {
    const worker = this.worker;
    this.worker = null;
    this.cache.clear();
    for (const request of this.pending.values()) {
      if (request.timer) clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    if (worker) this.retire(worker);
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    const worker = this.worker;
    this.worker = null;
    for (const request of this.pending.values()) {
      if (request.timer) clearTimeout(request.timer);
      request.reject(namedError('ArchiveReaderClosed'));
    }
    this.pending.clear();
    this.cache.clear();
    if (worker) this.retire(worker);
    this.closing = this.retiring ?? Promise.resolve();
    return this.closing;
  }
}
