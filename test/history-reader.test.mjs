import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArchiveReader } from '../dist/history-reader.js';
import { Worker } from 'node:worker_threads';
import {
  EXPORT_TIMEOUT_MS,
  HISTORY_WINDOWS,
  QUERY_CACHE_MS,
  QUERY_TIMEOUT_MS,
} from '../dist/history.js';
import { TelemetryStore } from '../dist/telemetry.js';
import { digestWindow, lastWeekWindow } from '../dist/digest.js';

async function fixture(t, create = true) {
  const directory = await mkdtemp(join(tmpdir(), 'optiplex-query-'));
  let now = Date.now();
  const path = join(directory, 'optiplex.sqlite');
  const store = create ? await TelemetryStore.open(path) : null;
  const reader = new ArchiveReader(path, () => now);
  t.after(async () => {
    await reader.close();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    store,
    reader,
    path,
    now: () => now,
    advance: () => {
      now += QUERY_CACHE_MS;
    },
  };
}
const point = (at, cpu = 10) => ({ at, cpu, memory: 20, temperature: 30 });

test('concurrent queries coalesce, cached results are isolated and new data appears after the TTL', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([point(f.now())]);
  const [a, b] = await Promise.all([f.reader.summary(60), f.reader.summary(60)]);
  assert.equal(a.count, 1);
  a.cpu.mean = 999;
  assert.equal(b.cpu.mean, 10);
  f.store.recordMetrics([point(f.now() - 1, 20)]);
  assert.equal((await f.reader.summary(60)).count, 1);
  f.advance();
  const refreshed = await f.reader.summary(60);
  assert.equal(refreshed.count, 2);
  assert.equal(refreshed.cpu.mean, 15);
});
test('all allowed windows and comparisons have a fixed cache/queue bound', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([point(f.now())]);
  const requests = HISTORY_WINDOWS.flatMap((m) => [f.reader.summary(m), f.reader.compare(m)]);
  assert.equal(f.reader.pending.size, 12);
  await Promise.all(requests);
  assert.equal(f.reader.cache.size, 12);
  assert.equal(f.reader.pending.size, 0);
  await assert.rejects(f.reader.summary(42), { name: 'UnsupportedHistoryWindow' });
});
test('the query worker cannot mark an active command interrupted or modify the writer state', async (t) => {
  const f = await fixture(t);
  f.store.startCommand({
    id: '123',
    command: 'stats',
    actorId: '456',
    guildId: '789',
    channelId: null,
    startedAt: f.now(),
  });
  await f.reader.summary(60);
  assert.equal(f.store.recentCommands()[0].outcome, 'started');
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, 1);
  f.store.recordMetrics([point(f.now())]);
  assert.equal((await f.reader.compare(60)).current.count, 1);
});
test('the read-only worker answers from an archive without the memory stall column', async (t) => {
  // Only the writer migrates. The worker must never name the column in an archive that lacks it,
  // such as one an older image created and nothing has opened for writing since.
  const f = await fixture(t, false);
  const older = new DatabaseSync(f.path);
  older.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=1;
    CREATE TABLE metrics (at INTEGER PRIMARY KEY, cpu REAL, memory REAL, temperature REAL) STRICT;`);
  older.prepare('INSERT INTO metrics VALUES (?,?,?,?)').run(f.now(), 10, 20, 30);
  older.close();
  const summary = await f.reader.summary(60);
  assert.equal(summary.count, 1);
  assert.equal(summary.cpu.mean, 10);
  assert.equal(summary.memoryStall, null);
  assert.equal((await f.reader.compare(60)).current.memoryStall, null);
  const history = await f.reader.dashboard();
  assert.equal(history.memoryStallFirstAt, null);
  assert.ok(history.windows.every((w) => w.memoryStall === null));
  assert.ok(history.windows.every((w) => w.points.every((p) => p.memoryStall === null)));
  const digest = await f.reader.digest(lastWeekWindow(f.now()));
  assert.equal(digest.current.summary.memoryStall, null);
  assert.equal(digest.alertsSince, null, 'no metadata table: no alert log, not an error');
});

test('the weekly digest runs in the read-only worker, keeps one cache entry and refuses other windows', async (t) => {
  const f = await fixture(t);
  const window = lastWeekWindow(f.now());
  f.store.recordMetrics([point(window.from + 60_000), point(window.previousFrom + 60_000, 30)]);
  f.store.beginRun('0.0.1', window.previousFrom);
  f.store.recordAlert('memory', 'hot', window.from + 3600_000);
  const [a, b] = await Promise.all([f.reader.digest(window), f.reader.digest(window)]);
  assert.equal(a.current.summary.count, 1);
  assert.equal(a.previous.summary.cpu.mean, 30);
  assert.deepEqual(a.current.warnings, {
    thermal: 0,
    throttle: 0,
    cpu: 0,
    memoryCritical: 0,
    memory: 1,
    disk: 0,
  });
  a.current.summary.count = 99;
  assert.equal(b.current.summary.count, 1, 'callers get their own copy');
  assert.equal(f.reader.pending.size, 0);
  await f.reader.digest(digestWindow(window.from));
  assert.equal(
    [...f.reader.cache.keys()].filter((key) => key.startsWith('digest:')).length,
    1,
    'an earlier week replaces the cached one',
  );
  await assert.rejects(f.reader.digest({ ...window, from: window.to }), {
    name: 'UnsupportedHistoryWindow',
  });
  await assert.rejects(f.reader.request('digest', 0), { name: 'UnsupportedHistoryWindow' });
  await assert.rejects(f.reader.request('summary', 60, window), {
    name: 'UnsupportedHistoryWindow',
  });
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, 1);
});

test('cold year-long comparisons allow main-thread timers to run while SQLite scans the archive', async (t) => {
  const f = await fixture(t);
  // More than a year at one sample/minute; setup is outside the responsiveness check.
  f.store.db
    .prepare(
      `WITH RECURSIVE samples(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM samples WHERE n<599999)
 INSERT INTO metrics(at,cpu,memory,temperature) SELECT ?-n*60000,n%100,25,30 FROM samples`,
    )
    .run(f.now());
  await f.reader.summary(60); // Warm up the worker, leaving the year-long cache cold.
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
  }, 1);
  let result;
  try {
    result = await f.reader.compare(525600);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks > 0, 'the Discord event loop must remain responsive during a cold query');
  assert.equal(result.current.count + result.previous.count, 600000);
  assert.equal(result.current.cpu.graph.length, 24);
});
test('the public export and its 90-day coverage calendar leave main-thread timers running', async (t) => {
  const f = await fixture(t);
  // More than a year at one sample/minute, with the last 20 days missing every other hour.
  f.store.db
    .prepare(
      `WITH RECURSIVE samples(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM samples WHERE n<599999)
 INSERT INTO metrics(at,cpu,memory,temperature)
 SELECT ?-n*60000,n%100,25,30 FROM samples WHERE n>=28800 OR (n/60)%2=0`,
    )
    .run(f.now());
  await f.reader.summary(60);
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
  }, 1);
  let history;
  try {
    history = await f.reader.dashboard();
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks > 0, 'the Discord event loop must remain responsive during the export');
  const daily = history.availability.daily;
  assert.equal(daily.length, 90);
  assert.ok(daily.every((entry) => entry.coveragePercent !== null));
  // Days well inside the archive and before the hourly gaps are fully covered; the last ones
  // lose about half of each day.
  assert.ok(daily.slice(0, 60).every((entry) => entry.coveragePercent === 100));
  for (const entry of daily.slice(-15, -1))
    assert.ok(entry.coveragePercent > 45 && entry.coveragePercent < 55, entry.day);
});

test('worker startup failures are redacted and the next query can start a fresh worker', async (t) => {
  const f = await fixture(t, false);
  await assert.rejects(f.reader.summary(60), (error) => {
    assert.equal(error.name, 'ArchiveReaderUnavailable');
    assert.ok(!error.message.includes(f.path));
    return true;
  });
  const writer = await TelemetryStore.open(f.path);
  try {
    writer.recordMetrics([point(f.now())]);
    assert.equal((await f.reader.summary(60)).count, 1);
  } finally {
    await f.reader.close();
    writer.close();
  }
});
test('closing the reader rejects pending work, prevents new queries and terminates the worker', async (t) => {
  const f = await fixture(t);
  const pending = assert.rejects(f.reader.summary(525600), { name: 'ArchiveReaderClosed' });
  await f.reader.close();
  await pending;
  await assert.rejects(f.reader.summary(60), { name: 'ArchiveReaderClosed' });
  assert.equal(f.reader.worker, null);
});

test('a stuck live worker times out all queued requests and the next query uses a replacement', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([point(f.now())]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const suppress = t.mock.method(Worker.prototype, 'postMessage', () => {});
  const a = assert.rejects(f.reader.summary(525600), { name: 'ArchiveQueryTimeout' });
  const oldWorker = f.reader.worker;
  const b = assert.rejects(f.reader.compare(525600), { name: 'ArchiveQueryTimeout' });
  t.mock.timers.tick(QUERY_TIMEOUT_MS);
  suppress.mock.restore();
  t.mock.timers.reset();
  await Promise.all([a, b]);
  assert.equal(f.reader.pending.size, 0);
  assert.equal((await f.reader.summary(60)).count, 1);
  assert.notEqual(f.reader.worker, oldWorker);
  assert.equal(oldWorker.threadId, -1, 'replacement must wait for the old worker to terminate');
});

test('an export that runs out of its own budget fails alone; user queries behind it still answer', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([point(f.now() - 6 * 3600_000), point(f.now())]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The first worker never answers: it is stuck on the export, with the users' queries queued.
  const suppress = t.mock.method(Worker.prototype, 'postMessage', () => {});
  const exported = assert.rejects(f.reader.dashboard(), { name: 'ArchiveQueryTimeout' });
  const stuck = f.reader.worker;
  const history = f.reader.summary(60);
  const uptime = f.reader.availability();
  assert.ok(EXPORT_TIMEOUT_MS > QUERY_TIMEOUT_MS);
  t.mock.timers.tick(QUERY_TIMEOUT_MS);
  assert.equal(
    f.reader.pending.size,
    3,
    'waiting behind the export does not use up a query deadline',
  );
  suppress.mock.restore();
  t.mock.timers.tick(EXPORT_TIMEOUT_MS - QUERY_TIMEOUT_MS);
  await exported;
  const [summary, availability] = await Promise.all([history, uptime]);
  t.mock.timers.reset();
  assert.equal(summary.count, 1);
  assert.equal(availability.windows[0].gapCount, 1);
  assert.notEqual(f.reader.worker, stuck);
  assert.equal(stuck.threadId, -1, 'the stuck worker was retired');
  assert.equal(f.reader.pending.size, 0);
});

test('queries queued behind a finished export get a fresh deadline of their own', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([point(f.now())]);
  await f.reader.summary(60); // Start the worker.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const post = Worker.prototype.postMessage;
  const held = [];
  const hold = t.mock.method(Worker.prototype, 'postMessage', function (message) {
    held.push([this, message]);
  });
  const exported = f.reader.dashboard();
  const queued = f.reader.compare(60);
  t.mock.timers.tick(QUERY_TIMEOUT_MS - 1);
  hold.mock.restore();
  assert.deepEqual(
    held.map(([, message]) => message.kind),
    ['dashboard', 'compare'],
  );
  // The export finishes just inside its budget. Only then is it the compare's turn, which keeps
  // a full deadline of its own instead of the time it spent waiting.
  post.call(...held[0]);
  assert.equal((await exported).totalSamples, 1);
  t.mock.timers.tick(QUERY_TIMEOUT_MS - 1);
  assert.equal(f.reader.pending.size, 1);
  post.call(...held[1]);
  assert.equal((await queued).current.count, 1);
  t.mock.timers.reset();
});

test('successful and closed requests clear deadlines so stale timers cannot retire a healthy worker', async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.reader.summary(60);
  const worker = f.reader.worker;
  t.mock.timers.tick(QUERY_TIMEOUT_MS * 2);
  assert.equal(f.reader.worker, worker);
  assert.equal((await f.reader.compare(60)).current.count, 0);
  const suppress = t.mock.method(Worker.prototype, 'postMessage', () => {});
  const pending = assert.rejects(f.reader.summary(360), { name: 'ArchiveReaderClosed' });
  const closing = f.reader.close();
  t.mock.timers.tick(QUERY_TIMEOUT_MS * 2);
  suppress.mock.restore();
  t.mock.timers.reset();
  await Promise.all([pending, closing]);
  assert.equal(f.reader.worker, null);
});

test('availability runs in the read-only worker, coalesces and refreshes after the cache TTL', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([point(f.now() - 6 * 3600_000), point(f.now())]);
  const [a, b] = await Promise.all([f.reader.availability(), f.reader.availability()]);
  assert.equal(a.windows[0].gapCount, 1);
  a.windows[0].recentGaps.length = 0;
  assert.equal(b.windows[0].recentGaps.length, 1);
  assert.equal(f.reader.pending.size, 0);
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, 1);
  f.advance();
  const history = await f.reader.dashboard();
  assert.equal(history.availability.lastAt, b.lastAt);
  assert.ok(history.availability.generatedAt > b.generatedAt);
});
