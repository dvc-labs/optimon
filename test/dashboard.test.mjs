import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir, stat, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { spawnSync, spawn } from 'node:child_process';
import { request as https } from 'node:https';
import { TelemetryStore } from '../dist/telemetry.js';
import { ArchiveReader } from '../dist/history-reader.js';
import { DashboardPublisher } from '../dist/dashboard-publisher.js';
import { queryDashboard } from '../dist/dashboard-query.js';
import {
  CALENDAR_DAYS,
  parsePublicData,
  parsePublicHistory,
  PUBLIC_BUCKETS,
  PUBLIC_FILE_LIMIT,
  PUBLIC_HISTORY_MS,
  PUBLIC_JOB_LIMIT,
  TEMPERATURE_LABEL,
} from '../dist/dashboard-data.js';
import { createDashboard } from '../dist/dashboard-server.js';
import { loadDashboardConfig } from '../dist/dashboard-config.js';
import { snapshot } from './fixtures.mjs';

// The bot writes the two halves separately so a sample never waits for the archive; tests run both.
async function publish(publisher, sample) {
  await publisher.publishLive(sample);
  await publisher.publishHistory();
}
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'optiplex-public-'));
  const dataPath = join(directory, 'public');
  const database = join(directory, 'private.sqlite');
  let now = Date.now();
  const store = await TelemetryStore.open(database);
  const publisher = new DashboardPublisher(
    dataPath,
    async () => queryDashboard(store.db, now),
    () => now,
    () => now,
  );
  const sample = () => snapshot({ capturedAt: new Date(now) });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    dataPath,
    database,
    store,
    publisher,
    sample,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}
async function serve(t, f, overrides = {}) {
  const config = {
    ...loadDashboardConfig({ PUBLIC_DATA_PATH: f.dataPath, DASHBOARD_PORT: '0' }),
    host: '127.0.0.1',
    ...overrides,
  };
  const server = await createDashboard(config, f.now);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return { server, url: `http://127.0.0.1:${server.address().port}`, config };
}
test('public projection excludes audit IDs, credentials, addresses and unknown nested fields', async (t) => {
  const f = await fixture(t);
  const secret = 'DO-NOT-PUBLISH-actor-555555555555555555';
  f.store.startCommand({
    id: 'audit-secret',
    command: 'audit',
    actorId: secret,
    guildId: 'guild-secret',
    channelId: 'channel-secret',
    startedAt: f.now(),
  });
  f.store.recordMetrics([{ at: f.now(), cpu: 10, memory: 20, temperature: 30 }]);
  await publish(f.publisher, {
    ...f.sample(),
    token: 'private-token',
    address: '192.0.2.10',
    actorId: secret,
    memory: { ...f.sample().memory, actorId: secret },
    cpuDetails: {
      ...f.sample().cpuDetails,
      actorId: secret,
      perCore: [{ id: 0, percent: 5, actorId: secret }],
    },
    memoryBreakdown: { ...f.sample().memoryBreakdown, actorId: secret },
    disk: { total: 100, used: 40, available: 60, percent: 40, actorId: secret },
    temperatures: [
      { label: 'Core 0', celsius: 31, actorId: secret },
      { label: secret, celsius: 30 },
    ],
    pressure: {
      actorId: secret,
      cpu: {
        some: { avg10: 1, avg60: 2, avg300: 3, total: 123456789, actorId: secret },
        // Even if a collector produced one, the system-wide CPU "all" line is never published.
        full: { avg10: 0, avg60: 0, avg300: 0 },
      },
      memory: {
        some: { avg10: 0, avg60: 0.5, avg300: 0.25 },
        full: { avg10: 0, avg60: 0, avg300: 0, total: 987654321 },
        actorId: secret,
      },
      io: null,
    },
    cpuClock: {
      actorId: secret,
      perCpu: [{ id: 0, packageId: 0, coreId: 0, mhz: 2573, actorId: secret }],
      averageMhz: 2573,
      minMhz: 800,
      maxMhz: 3300,
    },
    throttle: {
      actorId: secret,
      coreEvents: 3,
      packageEvents: 1,
      coreMs: 140,
      packageMs: 35,
      // The per-core counters only serve the monitor's comparison; they are never published.
      counters: { 'core 0/0': 3, 'package 0': 1 },
      recent: { coreEvents: 1, packageEvents: 0, minutes: 60, actorId: secret },
    },
  });
  const files = await readdir(f.dataPath);
  assert.deepEqual(files.sort(), ['history.json', 'metrics.json']);
  for (const file of files) {
    const value = await readFile(join(f.dataPath, file), 'utf8');
    for (const marker of [
      secret,
      'private-token',
      '192.0.2.10',
      'guild-secret',
      'channel-secret',
      'actorId',
      'commands',
      '123456789',
      '987654321',
      'counters',
      'core 0/0',
    ])
      assert.ok(!value.includes(marker), `${file} leaked ${marker}`);
    assert.equal((await stat(join(f.dataPath, file))).mode & 0o777, 0o640);
  }
  assert.ok(
    (await stat(join(f.dataPath, 'metrics.json'))).size < 2048,
    'live updates must not rewrite the history payload',
  );
  const raw = JSON.parse(await readFile(join(f.dataPath, 'metrics.json'), 'utf8'));
  assert.deepEqual(raw.live.pressure, {
    cpu: { some: { avg10: 1, avg60: 2, avg300: 3 }, full: null },
    memory: {
      some: { avg10: 0, avg60: 0.5, avg300: 0.25 },
      full: { avg10: 0, avg60: 0, avg300: 0 },
    },
    io: null,
  });
  assert.deepEqual(raw.live.cpuClock, {
    perCpu: [{ id: 0, packageId: 0, coreId: 0, mhz: 2573 }],
    averageMhz: 2573,
    minMhz: 800,
    maxMhz: 3300,
  });
  assert.deepEqual(raw.live.throttle, {
    coreEvents: 3,
    packageEvents: 1,
    coreMs: 140,
    packageMs: 35,
    recent: { coreEvents: 1, packageEvents: 0, minutes: 60 },
  });
  // An older writer has no CPU clock or throttle counts: "not reported", not an error.
  const older = parsePublicData({
    ...raw,
    live: { ...raw.live, cpuClock: undefined, throttle: undefined },
  });
  assert.equal(older.live.cpuClock, null);
  assert.equal(older.live.throttle, null);
  // Unknown fields inside them are dropped; out-of-range or fractional values are refused.
  const extra = structuredClone(raw);
  extra.live.cpuClock.perCpu[0].serial = 'secret';
  extra.live.throttle.counters = { 'core 0/0': 3 };
  assert.equal(parsePublicData(extra).live.cpuClock.perCpu[0].serial, undefined);
  assert.equal(parsePublicData(extra).live.throttle.counters, undefined);
  for (const [label, mutate] of [
    ['zero MHz', (bad) => (bad.live.cpuClock.perCpu[0].mhz = 0)],
    ['over 100 GHz', (bad) => (bad.live.cpuClock.averageMhz = 100_001)],
    ['fractional MHz', (bad) => (bad.live.cpuClock.minMhz = 800.5)],
    ['text MHz', (bad) => (bad.live.cpuClock.maxMhz = '3300')],
    ['fractional CPU id', (bad) => (bad.live.cpuClock.perCpu[0].id = 0.5)],
    [
      'over 128 CPUs',
      (bad) =>
        (bad.live.cpuClock.perCpu = Array.from({ length: 129 }, (_, id) => ({
          id,
          packageId: 0,
          coreId: id,
          mhz: 800,
        }))),
    ],
    ['negative events', (bad) => (bad.live.throttle.coreEvents = -1)],
    ['missing events', (bad) => delete bad.live.throttle.coreEvents],
    ['fractional time', (bad) => (bad.live.throttle.coreMs = 1.5)],
    ['over an hour', (bad) => (bad.live.throttle.recent.minutes = 61)],
    ['text count', (bad) => (bad.live.throttle.recent.coreEvents = '1')],
  ]) {
    const bad = structuredClone(raw);
    mutate(bad);
    assert.throws(() => parsePublicData(bad), /InvalidPublicData/, label);
  }
  raw.private = 'secret';
  raw.live.secret = 'hidden';
  raw.live.pressure.memory.full.total = 5;
  raw.live.pressure.cpu.full = { avg10: 1, avg60: 1, avg300: 1 };
  assert.equal(parsePublicData(raw).private, undefined);
  assert.equal(parsePublicData(raw).live.secret, undefined);
  assert.deepEqual(parsePublicData(raw).live.pressure.memory.full, {
    avg10: 0,
    avg60: 0,
    avg300: 0,
  });
  assert.equal(parsePublicData(raw).live.pressure.cpu.full, null);
  // An older writer has no pressure stall at all; that is "not reported", not an error.
  assert.equal(
    parsePublicData({ ...raw, live: { ...raw.live, pressure: undefined } }).live.pressure,
    null,
  );
  for (const value of [100.01, -0.01, '1', null]) {
    const bad = structuredClone(raw);
    bad.live.pressure.io = { some: { avg10: value, avg60: 0, avg300: 0 }, full: null };
    assert.throws(() => parsePublicData(bad), /InvalidPublicData/, String(value));
  }
  raw.live.cpuPercent = 101;
  assert.throws(() => parsePublicData(raw));
});

test('failed first history read retries on the next sample, while live exports and diagnostics stay accurate', async (t) => {
  const f = await fixture(t);
  let attempts = 0;
  const publisher = new DashboardPublisher(
    f.dataPath,
    async () => {
      if (++attempts === 1) throw new Error('cold archive');
      return queryDashboard(f.store.db, f.now());
    },
    f.now,
    f.now,
  );
  await assert.rejects(publish(publisher, f.sample()), /cold archive/);
  assert.equal(publisher.status().liveHealthy, true);
  assert.equal(publisher.status().historyHealthy, false);
  assert.equal(publisher.status().historyFailures, 1);
  assert.ok((await readFile(join(f.dataPath, 'metrics.json'), 'utf8')).includes('"schema":1'));
  f.advance(60_000);
  await publish(publisher, f.sample());
  assert.equal(attempts, 2);
  assert.equal(publisher.status().historyHealthy, true);
  assert.equal(publisher.status().lastHistoryAt, f.now());
  assert.ok(await readFile(join(f.dataPath, 'history.json'), 'utf8'));
  f.advance(60_000);
  await publish(publisher, f.sample());
  assert.equal(attempts, 2, 'five-minute cadence begins only after a successful export');
});

test('failed history file promotion retries without waiting five minutes; live validation failures are counted too', async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.dataPath, 'history.json'), { recursive: true });
  await assert.rejects(publish(f.publisher, f.sample()));
  assert.equal(f.publisher.status().historyFailures, 1);
  await rm(join(f.dataPath, 'history.json'), { recursive: true });
  f.advance(60_000);
  await publish(f.publisher, f.sample());
  assert.equal(f.publisher.status().historyHealthy, true);
  await assert.rejects(publish(f.publisher, { ...f.sample(), cpuPercent: 101 }));
  assert.equal(f.publisher.status().liveFailures, 1);
  assert.equal(f.publisher.status().liveHealthy, false);
  await publish(f.publisher, f.sample());
  assert.equal(f.publisher.status().liveHealthy, true);
});
test('public archive keeps bounded chart points, missing buckets and all-time data older than a year', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([
    { at: f.now() - 800 * 86400_000, cpu: 80, memory: 70, temperature: 40 },
    { at: f.now() - 120_000, cpu: 10, memory: 20, temperature: 30, memoryStall: 0 },
    { at: f.now() - 60_000, cpu: null, memory: 30, temperature: null, memoryStall: 4 },
  ]);
  const result = queryDashboard(f.store.db, f.now());
  // Memory stall began with the second reading; the first is from before it was archived.
  assert.equal(result.memoryStallFirstAt, f.now() - 120_000);
  assert.deepEqual(result.windows[0].memoryStall, { count: 2, min: 0, mean: 2, max: 4 });
  assert.equal(result.windows.at(-1).memoryStall.count, 2);
  assert.ok(
    result.windows[0].points.some((p) => p.memoryStall === 0),
    'a measured zero stays 0',
  );
  assert.ok(result.windows.at(-1).points.some((p) => p.memoryStall === null));
  // A history from an older writer has no memory stall at all: absent reads as none.
  const older = structuredClone(result);
  delete older.memoryStallFirstAt;
  for (const window of older.windows) {
    delete window.memoryStall;
    for (const point of window.points) delete point.memoryStall;
  }
  const parsed = parsePublicHistory(older);
  assert.equal(parsed.memoryStallFirstAt, null);
  assert.ok(parsed.windows.every((w) => w.memoryStall === null));
  assert.ok(parsed.windows.every((w) => w.points.every((p) => p.memoryStall === null)));
  const bad = structuredClone(result);
  bad.windows[0].points[0].memoryStall = 100.5;
  assert.throws(() => parsePublicHistory(bad), /InvalidPublicData/);
  assert.equal(result.totalSamples, 3);
  assert.equal(result.windows.length, 7);
  assert.equal(result.windows.find((w) => w.key === '365d').count, 2);
  assert.equal(result.windows.at(-1).count, 3);
  const hour = result.windows[0];
  assert.equal(hour.cpu.mean, 10);
  assert.equal(hour.memory.mean, 25);
  assert.equal(hour.cpu.count, 1);
  for (const window of result.windows) assert.equal(window.points.length, PUBLIC_BUCKETS);
  assert.ok(hour.points.some((p) => p.cpu === null));
  assert.ok(hour.points.some((p) => p.cpu === 10));
  assert.equal(result.firstAt, f.now() - 800 * 86400_000);
});
// A seeded archive over 400 days with irregular spacing, missing readings and future rows.
function irregularArchive(end) {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const reading = (low, high, missing) =>
    random() < missing ? null : Math.round((low + random() * (high - low)) * 10) / 10;
  const points = [];
  for (
    let at = end - 400 * 86400_000;
    at <= end + 180_000;
    at += 900_000 + Math.floor(random() * 600_000)
  )
    points.push({
      at,
      cpu: reading(0, 100, 0.1),
      memory: reading(0, 100, 0.05),
      temperature: reading(20, 95, 0.2),
      // Memory stall is archived only for the last 200 days.
      ...(at > end - 200 * 86400_000 ? { memoryStall: reading(0, 30, 0.1) } : {}),
    });
  return points;
}
const RANGE_SQL = /FROM metrics WHERE at>=\? AND at<\?$/;
// Records every [from, to) range read through the bucket statement.
function recordRanges(db, ranges) {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare')
        return (sql) => {
          const statement = target.prepare(sql);
          if (!RANGE_SQL.test(sql)) return statement;
          return {
            get: (from, to) => {
              ranges.push([from, to]);
              return statement.get(from, to);
            },
          };
        };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
test('window aggregates come from the bucket reads, match a direct scan and read each row once', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics(irregularArchive(f.now()));
  const ranges = [];
  const result = queryDashboard(recordRanges(f.store.db, ranges), f.now());
  const direct = f.store.db.prepare(
    `SELECT COUNT(*) AS n, ${['cpu', 'memory', 'temperature', 'memoryStall']
      .map(
        (c) =>
          `COUNT(${c}) AS ${c}Count, MIN(${c}) AS ${c}Min, AVG(${c}) AS ${c}Mean, MAX(${c}) AS ${c}Max`,
      )
      .join(',')} FROM metrics WHERE at>=? AND at<?`,
  );
  for (const window of result.windows) {
    const row = direct.get(window.from, window.to);
    assert.equal(window.count, row.n, window.key);
    for (const c of ['cpu', 'memory', 'temperature', 'memoryStall']) {
      if (!row[`${c}Count`]) {
        assert.equal(window[c], null);
        continue;
      }
      assert.equal(window[c].count, row[`${c}Count`]);
      assert.equal(window[c].min, row[`${c}Min`]);
      assert.equal(window[c].max, row[`${c}Max`]);
      assert.ok(Math.abs(window[c].mean - row[`${c}Mean`]) <= 0.05 + 1e-9, `${window.key} ${c}`);
    }
  }
  const total = f.store.db
    .prepare('SELECT COUNT(*) AS n, MIN(at) AS firstAt, MAX(at) AS lastAt FROM metrics WHERE at<=?')
    .get(f.now());
  assert.equal(result.totalSamples, total.n);
  assert.equal(result.firstAt, total.firstAt);
  assert.equal(result.lastAt, total.lastAt);
  assert.ok(result.windows.at(-1).count > result.windows.find((w) => w.key === '365d').count);
  const count = f.store.db.prepare('SELECT COUNT(*) AS n FROM metrics WHERE at>=? AND at<?');
  const rowsRead = ranges.reduce((sum, [from, to]) => sum + count.get(from, to).n, 0);
  assert.equal(
    rowsRead,
    result.windows.reduce((sum, window) => sum + window.count, 0),
    'no second aggregate scan per window',
  );
  assert.equal(ranges.length, result.windows.length * PUBLIC_BUCKETS);
  assert.ok(
    JSON.stringify(result).length < PUBLIC_FILE_LIMIT / 2,
    'four series of 96 slices in seven windows leave the export well within its size limit',
  );
});

test('the export keeps exactly the CPU sensor labels the public validator accepts', async (t) => {
  const f = await fixture(t);
  const labels = ['Package id 0', 'Core 3', 'temp1', 'Composite', 'Core 0 extra', 'nvme temp1'];
  await f.publisher.publishLive({
    ...f.sample(),
    temperatures: labels.map((label, index) => ({ label, celsius: 30 + index })),
  });
  const raw = JSON.parse(await readFile(join(f.dataPath, 'metrics.json'), 'utf8'));
  const kept = raw.live.temperatures.map((t) => t.label);
  assert.deepEqual(kept, ['Package id 0', 'Core 3', 'temp1']);
  for (const label of labels) assert.equal(TEMPERATURE_LABEL.test(label), kept.includes(label));
  assert.deepEqual(
    parsePublicData(raw).live.temperatures.map((t) => t.label),
    kept,
  );
});

test('public history runs in the query worker and coalesces with a fixed cache entry', async (t) => {
  const f = await fixture(t);
  const reader = new ArchiveReader(f.database, f.now);
  t.after(() => reader.close());
  f.store.recordMetrics([{ at: f.now(), cpu: 10, memory: 20, temperature: 30 }]);
  const [a, b] = await Promise.all([reader.dashboard(), reader.dashboard()]);
  assert.equal(a.totalSamples, 1);
  a.windows[0].cpu.mean = 99;
  assert.equal(b.windows[0].cpu.mean, 10);
  assert.equal(reader.pending.size, 0);
  assert.equal(reader.cache.size, 1);
});

test('drift-tolerant time coverage survives publication, validation and the public history API', async (t) => {
  const f = await fixture(t);
  const firstAt = f.now() - 100 * 61_500;
  f.store.recordMetrics(
    Array.from({ length: 101 }, (_, index) => ({
      at: firstAt + index * 61_500,
      cpu: null,
      memory: null,
      temperature: null,
    })),
  );
  await publish(f.publisher, f.sample());
  const { url } = await serve(t, f);
  const response = await fetch(`${url}/api/history`);
  assert.equal(response.status, 200);
  const result = await response.json();
  for (const window of result.availability.windows) {
    assert.equal(window.coveragePercent, 100);
    assert.equal(window.observedMs, f.now() - firstAt);
    assert.equal(window.coveredMs, window.observedMs);
    assert.equal(window.missingMs, 0);
    assert.equal(window.gapCount, 0);
    assert.equal(window.recordedMinutes, undefined);
    assert.equal(window.expectedMinutes, undefined);
  }
  const all = result.windows.find((window) => window.key === 'all');
  assert.equal(all.count, 101, 'all-null samples still establish that monitoring ran');
  assert.equal(all.cpu, null, 'coverage never invents actual sensor measurements');
  // The calendar: 90 days ending today, full where observed and unknown before the archive.
  const daily = result.availability.daily;
  assert.equal(daily.length, CALENDAR_DAYS);
  assert.deepEqual(Object.keys(daily[0]), ['day', 'coveragePercent']);
  const observed = daily.filter((entry) => entry.coveragePercent !== null);
  assert.ok(observed.length >= 1 && observed.length <= 2);
  assert.ok(observed.every((entry) => entry.coveragePercent === 100));
  assert.equal(daily.at(-1).coveragePercent, 100);
  assert.ok(daily.slice(0, -2).every((entry) => entry.coveragePercent === null));
  assert.deepEqual(parsePublicHistory(result).availability.daily, daily);
});

test('the public coverage calendar is bounded and validated, and an older export has none', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics(
    Array.from({ length: 200 }, (_, index) => ({
      at: f.now() - 100 * 86400_000 + index * 12 * 3600_000,
      cpu: 5,
      memory: 10,
      temperature: 31,
    })),
  );
  const history = queryDashboard(f.store.db, f.now());
  const daily = history.availability.daily;
  assert.equal(daily.length, CALENDAR_DAYS);
  // About 4 KB of the 256 KiB export limit.
  assert.ok(JSON.stringify(daily).length < 5 * 1024);
  assert.ok(daily.every(({ day }) => /^\d{4}-\d{2}-\d{2}$/.test(day)));
  const parsed = (change) => {
    const copy = structuredClone(history);
    change(copy.availability);
    return parsePublicHistory(copy).availability;
  };
  // Unknown properties are dropped, never forwarded.
  assert.deepEqual(parsed((a) => (a.daily[0].note = 'private')).daily[0], {
    day: daily[0].day,
    coveragePercent: daily[0].coveragePercent,
  });
  // An export from before the calendar parses, without one.
  assert.equal(parsed((a) => delete a.daily).daily, null);
  for (const [name, change] of Object.entries({
    'too many days': (a) => a.daily.unshift({ day: '2000-01-01', coveragePercent: null }),
    'an impossible date': (a) => (a.daily[0].day = '2026-02-30'),
    'a date with a time': (a) => (a.daily[0].day = `${a.daily[0].day}T00:00`),
    'a number instead of a date': (a) => (a.daily[0].day = 20261228),
    'days out of order': (a) => a.daily.reverse(),
    'a repeated day': (a) => (a.daily[1].day = a.daily[0].day),
    'coverage over 100%': (a) => (a.daily.at(-1).coveragePercent = 100.1),
    'negative coverage': (a) => (a.daily.at(-1).coveragePercent = -1),
    'coverage as text': (a) => (a.daily.at(-1).coveragePercent = '100'),
    'not a list': (a) => (a.daily = { length: 1 }),
  }))
    assert.throws(() => parsed(change), /InvalidPublicData/, name);
});
test('repeated history failures back off up to fifteen minutes while live readings stay current', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  let failing = true;
  const p = new DashboardPublisher(
    f.dataPath,
    async () => {
      calls++;
      if (failing) throw new Error('archive unavailable');
      return queryDashboard(f.store.db, f.now());
    },
    f.now,
    f.now,
  );
  const minute = async () => {
    f.advance(60_000);
    await p.publishLive(f.sample());
    await p.publishHistory().catch(() => {});
    assert.equal(
      JSON.parse(await readFile(join(f.dataPath, 'metrics.json'), 'utf8')).live.capturedAt,
      f.now(),
      'each sample still publishes its live reading',
    );
  };
  await assert.rejects(publish(p, f.sample()), /archive unavailable/);
  // Retries wait 1, 2, 4, 8, then 15 minutes (the cap), measured from each failure.
  const attempts = [];
  for (let minutes = 1; minutes <= 46; minutes++) {
    const before = calls;
    await minute();
    if (calls > before) attempts.push(minutes);
  }
  assert.deepEqual(attempts, [1, 3, 7, 15, 30, 45]);
  assert.equal(p.status().historyFailures, 7);
  assert.equal(p.status().historyHealthy, false);
  failing = false;
  for (let minutes = 47; minutes <= 60; minutes++) await minute();
  assert.equal(p.status().historyHealthy, true, 'the capped retry recovers on its own');
  const recovered = calls;
  for (let minutes = 0; minutes < 4; minutes++) await minute();
  assert.equal(calls, recovered, 'success returns to the five-minute cadence');
  await minute();
  assert.equal(calls, recovered + 1);
});

test('history export intervals follow elapsed time, so a wall-clock step back does not postpone them', async (t) => {
  const f = await fixture(t);
  let wall = f.now();
  let elapsed = 0;
  let calls = 0;
  const p = new DashboardPublisher(
    f.dataPath,
    async () => {
      calls++;
      return queryDashboard(f.store.db, wall);
    },
    () => wall,
    () => elapsed,
  );
  await publish(p, f.sample());
  assert.equal(calls, 1);
  wall -= 3600_000;
  elapsed += PUBLIC_HISTORY_MS - 1;
  await publish(p, f.sample());
  assert.equal(calls, 1);
  elapsed += 1;
  await publish(p, f.sample());
  assert.equal(calls, 2, 'due after five minutes of elapsed time despite the step back');
  assert.equal(p.status().lastHistoryAt, wall, 'reported times stay wall-clock times');
});

test('concurrent history refreshes share one archive query', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const p = new DashboardPublisher(
    f.dataPath,
    async () => {
      calls++;
      await gate;
      return queryDashboard(f.store.db, f.now());
    },
    f.now,
    f.now,
  );
  const first = p.publishHistory();
  const second = p.publishHistory();
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test('HTTP API reconstructs an allowlist and does not serve private files or arbitrary routes', async (t) => {
  const f = await fixture(t);
  await publish(f.publisher, f.sample());
  const privateId = 'PRIVATE-IDENTIFIER-12345';
  const file = join(f.dataPath, 'metrics.json');
  const raw = JSON.parse(await readFile(file, 'utf8'));
  raw.actorId = privateId;
  raw.live.token = privateId;
  await writeFile(file, JSON.stringify(raw));
  const { url } = await serve(t, f);
  const response = await fetch(`${url}/api/metrics`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const body = await response.text();
  assert.ok(!body.includes(privateId));
  assert.ok(!body.includes('actorId'));
  assert.equal(JSON.parse(body).status.state, 'live');
  for (const path of [
    '/api/audit',
    '/__preview',
    '/metrics.json',
    '/history.json',
    '/private.sqlite',
    '/.env',
    '/../private.sqlite',
    '/%2e%2e/private.sqlite',
    '//etc/passwd',
    '/assets/../private.sqlite',
  ])
    assert.equal((await fetch(url + path)).status, 404, path);
  const blocked = await fetch(`${url}/api/metrics`, { method: 'POST', body: 'anything' });
  assert.equal(blocked.status, 405);
  assert.equal(blocked.headers.get('allow'), 'GET, HEAD');
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  // The README badge is rebuilt from the validated snapshot, never from the raw file.
  const badge = await fetch(`${url}/api/badge?cacheBust=1`);
  assert.equal(badge.status, 200);
  const badgeBody = await badge.text();
  assert.ok(!badgeBody.includes(privateId));
  assert.deepEqual(Object.keys(JSON.parse(badgeBody)), [
    'schemaVersion',
    'label',
    'message',
    'color',
  ]);
  assert.equal(badge.headers.get('access-control-allow-origin'), null);
  assert.ok(badge.headers.get('content-security-policy').includes("default-src 'none'"));
  const badgeHead = await fetch(`${url}/api/badge`, { method: 'HEAD' });
  assert.equal(badgeHead.status, 200);
  assert.equal(await badgeHead.text(), '');
  const badgePost = await fetch(`${url}/api/badge`, { method: 'POST', body: 'anything' });
  assert.equal(badgePost.status, 405);
  for (const path of ['/api/badge/', '/api/badge.json', '/api/badges'])
    assert.equal((await fetch(url + path)).status, 404, path);
});
test('missing exports return 503, retained values become stale, and an invalid export cannot replace validated data', async (t) => {
  const f = await fixture(t);
  const { url } = await serve(t, f);
  assert.equal((await fetch(`${url}/api/metrics`)).status, 503);
  await publish(f.publisher, f.sample());
  f.advance(5001);
  assert.equal((await (await fetch(`${url}/api/metrics`)).json()).status.state, 'live');
  await writeFile(join(f.dataPath, 'metrics.json'), 'broken');
  f.advance(180_001);
  const stale = await (await fetch(`${url}/api/metrics`)).json();
  assert.equal(stale.status.state, 'stale');
  assert.equal(stale.data.live.cpuPercent, 5);
  // The badge follows the same retained snapshot: stale, not a new reading.
  assert.equal((await (await fetch(`${url}/api/badge`)).json()).message, 'stale');
});

test('the README badge is Shields endpoint JSON: live or hot with a temperature, stale, or no readings', async (t) => {
  const f = await fixture(t);
  const { url } = await serve(t, f);
  const badge = async () => {
    const response = await fetch(`${url}/api/badge`);
    assert.equal(response.status, 200, 'Shields shows an error badge for any other status');
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=60');
    assert.equal(response.headers.get('x-optimon-origin'), 'dashboard');
    return response.json();
  };
  // A cold start without an export says so, in grey, instead of failing.
  assert.deepEqual(await badge(), {
    schemaVersion: 1,
    label: 'optiplex',
    message: 'no readings',
    color: 'lightgrey',
  });
  await publish(f.publisher, f.sample());
  f.advance(5001);
  assert.deepEqual(await badge(), {
    schemaVersion: 1,
    label: 'optiplex',
    message: 'live · 31.0\u00a0°C',
    color: 'brightgreen',
  });
  // The hottest sensor decides, at the published warning level, as the status chip does.
  await f.publisher.publishLive(
    snapshot({
      capturedAt: new Date(f.now()),
      temperatures: [
        { label: 'Core 0', celsius: 79.9 },
        { label: 'Package id 0', celsius: 80 },
      ],
    }),
  );
  f.advance(5001);
  assert.deepEqual(await badge(), {
    schemaVersion: 1,
    label: 'optiplex',
    message: 'hot · 80.0\u00a0°C',
    color: 'orange',
  });
  // No temperature sensor: live without a figure, never a made-up one.
  await f.publisher.publishLive(snapshot({ capturedAt: new Date(f.now()), temperatures: [] }));
  f.advance(5001);
  assert.equal((await badge()).message, 'live');
  f.advance(180_001);
  assert.deepEqual(await badge(), {
    schemaVersion: 1,
    label: 'optiplex',
    message: 'stale',
    color: 'yellow',
  });
});
test('oversized or symlinked exports fail without following a path outside the public volume', async (t) => {
  const f = await fixture(t);
  await publish(f.publisher, f.sample());
  await writeFile(join(f.dataPath, 'metrics.json'), ' '.repeat(PUBLIC_FILE_LIMIT + 1));
  let endpoint = await serve(t, f);
  assert.equal((await fetch(`${endpoint.url}/api/metrics`)).status, 503);
  await rm(join(f.dataPath, 'metrics.json'));
  await symlink(f.database, join(f.dataPath, 'metrics.json'));
  endpoint = await serve(t, f);
  assert.equal((await fetch(`${endpoint.url}/api/metrics`)).status, 503);
});
test('HTML includes escaped canonical/social URLs, usable assets, CSP, a 1200x630 card and a 1024x1024 icon', async (t) => {
  const f = await fixture(t);
  const { url } = await serve(t, f);
  const response = await fetch(url);
  const html = await response.text();
  assert.ok(html.includes('https://dashboard.davevancauwenberghe.be/assets/preview.png'));
  assert.ok(!html.includes('__PUBLIC_URL__'));
  assert.ok(html.includes('summary_large_image'));
  assert.ok(html.includes('width=device-width'));
  assert.ok(!html.includes('manifest'));
  assert.ok(response.headers.get('content-security-policy').includes("script-src 'self'"));
  assert.ok(!response.headers.get('content-security-policy').includes('unsafe-inline'));
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.ok(response.headers.get('x-robots-tag').includes('noindex'));
  const png = Buffer.from(await (await fetch(`${url}/assets/preview.png`)).arrayBuffer());
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
  // The PNG icon serves iOS home screens and link previews that do not read SVG icons.
  assert.ok(html.includes('<link rel="apple-touch-icon" href="/assets/icon.png" />'));
  const icon = await fetch(`${url}/assets/icon.png`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  const iconPng = Buffer.from(await icon.arrayBuffer());
  assert.equal(iconPng.readUInt32BE(16), 1024);
  assert.equal(iconPng.readUInt32BE(20), 1024);
  for (const path of [
    '/assets/dashboard.css',
    '/assets/dashboard.js',
    '/favicon.svg',
    '/robots.txt',
    '/healthz',
  ])
    assert.equal((await fetch(url + path)).status, 200);
});
test('dashboard configuration rejects incomplete TLS and unsafe canonical URLs', () => {
  for (const url of [
    'http://example.com',
    'https://user:secret@example.com',
    'https://example.com/path',
    'https://example.com/?x=1',
  ])
    assert.throws(() => loadDashboardConfig({ DASHBOARD_PUBLIC_URL: url }));
  assert.throws(() => loadDashboardConfig({ DASHBOARD_TLS_CERT: '/only-cert.pem' }));
  assert.throws(() => loadDashboardConfig({ PUBLIC_DATA_PATH: 'relative' }));
  assert.throws(() => loadDashboardConfig({ DASHBOARD_PORT: 'NaN' }));
});
test('HTTPS and the healthcheck verify the origin certificate hostname and trust chain', async (t) => {
  const f = await fixture(t);
  await publish(f.publisher, f.sample());
  const cert = join(f.directory, 'cert.pem'),
    key = join(f.directory, 'key.pem');
  const generated = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=dashboard.test',
      '-addext',
      'subjectAltName=DNS:dashboard.test',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(generated.status, 0, generated.stderr);
  const { server } = await serve(t, f, {
    tls: { cert, key, ca: cert },
    publicUrl: 'https://dashboard.test',
  });
  const request = (servername) =>
    new Promise((resolve, reject) => {
      const req = https(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path: '/healthz',
          servername,
          ca: undefined,
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
  await assert.rejects(request('dashboard.test'));
  const ca = await readFile(cert);
  const status = await new Promise((resolve, reject) => {
    const req = https(
      {
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/healthz',
        servername: 'dashboard.test',
        ca,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 200);
  await assert.rejects(
    new Promise((resolve, reject) => {
      const req = https(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path: '/healthz',
          servername: 'wrong.test',
          ca,
        },
        (res) => {
          res.resume();
          resolve();
        },
      );
      req.on('error', reject);
      req.end();
    }),
  );
  const child = spawn(process.execPath, ['dist/dashboard-healthcheck.js'], {
    cwd: resolve('.'),
    env: {
      PATH: process.env.PATH,
      DASHBOARD_PUBLIC_URL: 'https://dashboard.test',
      DASHBOARD_PORT: String(server.address().port),
      PUBLIC_DATA_PATH: f.dataPath,
      DASHBOARD_TLS_CERT: cert,
      DASHBOARD_TLS_KEY: key,
      DASHBOARD_TLS_CA: cert,
    },
    stdio: 'pipe',
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});
test('the healthcheck verifies an IP-literal public URL against the certificate IP SAN', async (t) => {
  // Since Node 25 an IP address as TLS ServerName throws (DEP0123), so the probe must not send
  // the IP as SNI, yet it still has to reject a certificate that does not name that address.
  const f = await fixture(t);
  await publish(f.publisher, f.sample());
  const cert = join(f.directory, 'ip-cert.pem'),
    key = join(f.directory, 'ip-key.pem');
  const generated = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=optimon-ip-test',
      '-addext',
      'subjectAltName=IP:192.0.2.10,IP:2001:db8::10',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(generated.status, 0, generated.stderr);
  const { server } = await serve(t, f, {
    tls: { cert, key, ca: cert },
    publicUrl: 'https://192.0.2.10',
  });
  const probe = async (publicUrl) => {
    const child = spawn(process.execPath, ['dist/dashboard-healthcheck.js'], {
      cwd: resolve('.'),
      env: {
        PATH: process.env.PATH,
        DASHBOARD_PUBLIC_URL: publicUrl,
        DASHBOARD_PORT: String(server.address().port),
        PUBLIC_DATA_PATH: f.dataPath,
        DASHBOARD_TLS_CERT: cert,
        DASHBOARD_TLS_KEY: key,
        DASHBOARD_TLS_CA: cert,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    const [code] = await once(child, 'close');
    return { code, stderr };
  };
  for (const url of ['https://192.0.2.10', 'https://[2001:db8::10]']) {
    const { code, stderr } = await probe(url);
    assert.equal(code, 0, `${url}: ${stderr}`);
    assert.ok(!stderr.includes('DEP0123'), `${url}: ${stderr}`);
  }
  for (const url of ['https://192.0.2.11', 'https://[2001:db8::11]', 'https://dashboard.test'])
    assert.equal((await probe(url)).code, 1, url);
});
test('the live endpoint stays small and history is fetched separately with a validator', async (t) => {
  const f = await fixture(t);
  const { url } = await serve(t, f);
  assert.equal((await fetch(`${url}/api/live`)).status, 503);
  assert.equal((await fetch(`${url}/api/history`)).status, 503);
  f.store.recordMetrics([{ at: f.now(), cpu: 10, memory: 20, temperature: 30 }]);
  await publish(f.publisher, f.sample());
  f.advance(5001);
  const live = await fetch(`${url}/api/live`);
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('cache-control'), 'no-store');
  const body = await live.json();
  assert.equal(body.status.state, 'live');
  assert.equal(body.data.history, undefined);
  assert.equal(body.data.live.cpuPercent, 5);
  assert.equal(typeof body.data.historyGeneratedAt, 'number');
  assert.ok(JSON.stringify(body).length < 2048, 'live polls must not carry the history');
  const history = await fetch(`${url}/api/history`);
  assert.equal(history.status, 200);
  assert.equal(history.headers.get('cache-control'), 'no-cache');
  const etag = history.headers.get('etag');
  assert.match(etag, /^"[\w-]+"$/);
  const parsed = await history.json();
  assert.equal(parsed.generatedAt, body.data.historyGeneratedAt);
  assert.equal(parsed.windows.length, 7);
  const unchanged = await fetch(`${url}/api/history`, { headers: { 'if-none-match': etag } });
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal(
    (await fetch(`${url}/api/history`, { headers: { 'if-none-match': '"x"' } })).status,
    200,
  );
  const full = await (await fetch(`${url}/api/metrics`)).json();
  assert.equal(full.data.history.generatedAt, parsed.generatedAt);
});
test('unchanged exports are not re-read or re-parsed on every five-second refresh', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([{ at: f.now(), cpu: 10, memory: 20, temperature: 30 }]);
  await publish(f.publisher, f.sample());
  const { url } = await serve(t, f);
  const parse = JSON.parse;
  const parsed = { live: 0, history: 0 };
  t.mock.method(JSON, 'parse', function (text, ...rest) {
    if (typeof text === 'string' && text.includes('"windows":')) parsed.history++;
    else if (typeof text === 'string' && text.includes('"schema":1')) parsed.live++;
    return parse.call(this, text, ...rest);
  });
  const first = await (await fetch(`${url}/api/history`)).text();
  assert.deepEqual(parsed, { live: 1, history: 1 });
  for (let i = 0; i < 3; i++) {
    f.advance(5001);
    assert.equal(await (await fetch(`${url}/api/history`)).text(), first);
    assert.equal((await fetch(`${url}/api/live`)).status, 200);
  }
  assert.deepEqual(parsed, { live: 1, history: 1 }, 'unchanged files are only stat-checked');
  f.advance(PUBLIC_HISTORY_MS);
  f.store.recordMetrics([{ at: f.now(), cpu: 30, memory: 40, temperature: 50 }]);
  await publish(f.publisher, f.sample());
  f.advance(5001);
  const next = await (await fetch(`${url}/api/history`)).text();
  assert.notEqual(next, first, 'a replaced export is picked up on the next refresh');
  assert.equal(parse(next).lastAt, f.now() - 5001);
  assert.deepEqual(parsed, { live: 2, history: 2 });
});

test('/api/metrics keeps the full snapshot but serialises it once per change, not per request', async (t) => {
  const f = await fixture(t);
  f.store.recordMetrics([{ at: f.now(), cpu: 10, memory: 20, temperature: 30 }]);
  await publish(f.publisher, f.sample());
  const { url } = await serve(t, f);
  const stringify = JSON.stringify;
  let snapshots = 0;
  const full = (value) =>
    value !== null && typeof value === 'object' && 'live' in value && value.history;
  t.mock.method(JSON, 'stringify', function (value, ...rest) {
    if (full(value) || full(value?.data)) snapshots++;
    return stringify.call(this, value, ...rest);
  });
  const bodies = [];
  for (let i = 0; i < 3; i++) {
    const response = await fetch(`${url}/api/metrics`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    bodies.push(await response.text());
  }
  f.advance(5001);
  bodies.push(await (await fetch(`${url}/api/metrics`)).text());
  assert.equal(snapshots, 1);
  for (const body of bodies) {
    const value = JSON.parse(body);
    assert.deepEqual(Object.keys(value), ['status', 'data']);
    assert.equal(value.status.state, 'live');
    assert.equal(parsePublicData(value.data).history.totalSamples, 1);
  }
  assert.equal(
    JSON.parse(bodies.at(-1)).status.ageSeconds,
    5,
    'the status is still computed per request',
  );
});

test('assets are cached by content hash and revalidate cheaply, while data is never cached', async (t) => {
  const f = await fixture(t);
  const { url } = await serve(t, f);
  const page = await fetch(url);
  const html = await page.text();
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const version = /\/assets\/dashboard\.css\?v=([\w-]+)/.exec(html)?.[1];
  assert.ok(version, 'the stylesheet URL carries a content hash');
  assert.ok(html.includes(`/assets/dashboard.js?v=${version}`));
  assert.ok(!html.includes('__ASSET_VERSION__'));
  const script = await fetch(`${url}/assets/dashboard.js?v=${version}`);
  assert.ok(!(await script.text()).includes('__ASSET_VERSION__'));
  const css = await fetch(`${url}/assets/dashboard.css?v=${version}`);
  assert.equal(css.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(
    (await fetch(`${url}/assets/dashboard.css?v=an-older-build`)).headers.get('cache-control'),
    'public, max-age=300',
  );
  assert.equal(
    (await fetch(`${url}/assets/preview.png`)).headers.get('cache-control'),
    'public, max-age=3600',
  );
  const revalidated = await fetch(`${url}/assets/dashboard.css`, {
    headers: { 'if-none-match': css.headers.get('etag') },
  });
  assert.equal(revalidated.status, 304);
  assert.equal(
    (await fetch(url, { headers: { 'if-none-match': page.headers.get('etag') } })).status,
    304,
  );
  for (const path of ['/healthz', '/api/live', '/api/metrics'])
    assert.equal((await fetch(url + path)).headers.get('cache-control'), 'no-store', path);
});
test('the dashboard listens on loopback unless an address is chosen explicitly', () => {
  assert.equal(loadDashboardConfig({}).host, '127.0.0.1');
  assert.equal(loadDashboardConfig({ DASHBOARD_BIND: '0.0.0.0' }).host, '0.0.0.0');
  assert.equal(loadDashboardConfig({ DASHBOARD_BIND: '::1' }).host, '::1');
  assert.throws(() => loadDashboardConfig({ DASHBOARD_BIND: 'localhost' }), /DASHBOARD_BIND/);
  assert.throws(() => loadDashboardConfig({ DASHBOARD_BIND: '0.0.0.0/0' }), /DASHBOARD_BIND/);
});
test('everything the page, stylesheet and script point at is served, and nothing in web/ is left out', async (t) => {
  const f = await fixture(t);
  const { url } = await serve(t, f);
  const here = (path) => new URL(path, `${url}/`);
  const fetched = async (address) => {
    const response = await fetch(address);
    assert.equal(response.status, 200, `${address} should be served`);
    const body = Buffer.from(await response.arrayBuffer());
    assert.ok(body.length > 0, `${address} should not be empty`);
    return { response, body };
  };
  const { body: page } = await fetched(url);
  const html = page.toString();
  // Links in the page, including the absolute social image URL, which points back at this server.
  const references = [...html.matchAll(/\b(?:href|src|content)="([^"]+)"/g)]
    .map((match) => match[1])
    .filter(
      (value) =>
        value.startsWith('/assets/') ||
        value === '/favicon.svg' ||
        value.startsWith('https://dashboard.davevancauwenberghe.be/assets/'),
    )
    .map((value) => value.replace('https://dashboard.davevancauwenberghe.be', ''));
  assert.ok(references.length >= 5, 'the page references its stylesheet, script, fonts and images');
  for (const reference of references) await fetched(here(reference));
  // Fonts named in the stylesheet are resolved against the stylesheet, as a browser would.
  const stylesheet = references.find((value) => value.startsWith('/assets/dashboard.css'));
  const { body: css } = await fetched(here(stylesheet));
  const fonts = [...css.toString().matchAll(/url\('([^']+)'\)/g)].map((match) => match[1]);
  assert.ok(fonts.length >= 2);
  for (const font of fonts) {
    const { response } = await fetched(new URL(font, here(stylesheet)));
    assert.equal(response.headers.get('content-type'), 'font/woff2');
  }
  assert.ok(!css.toString().includes('__ASSET_VERSION__'));
  // Modules the script imports, resolved against the script.
  const script = references.find((value) => value.startsWith('/assets/dashboard.js'));
  const { body: code } = await fetched(here(script));
  const imports = [...code.toString().matchAll(/from '(\.[^']+)'/g)].map((match) => match[1]);
  assert.ok(imports.length >= 1);
  for (const module of imports) {
    const { response } = await fetched(new URL(module, here(script)));
    assert.match(response.headers.get('content-type'), /javascript/);
  }
  // Every file under web/ has a route: adding one without registering it fails here.
  const root = resolve('web');
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = join(entry.parentPath, entry.name).slice(root.length + 1);
    const route =
      name === 'index.html' ? '/' : name === 'favicon.svg' ? '/favicon.svg' : `/assets/${name}`;
    const { body } = await fetched(here(route));
    if (/\.(png|woff2|txt)$/.test(name))
      assert.deepEqual(body, await readFile(join(root, name)), `${route} matches web/${name}`);
  }
});

test('the public export lists jobs by name, time, outcome and peak only: the last year, at most 200, none under a minute', async (t) => {
  const f = await fixture(t);
  const now = f.now();
  const job = (id, startedAt, endedAt, overrides = {}) => ({
    id,
    label: 'Example build',
    startedAt,
    endedAt,
    exitCode: endedAt === null ? null : 0,
    peakMemoryBytes: 512 * 1024 ** 2,
    status: endedAt === null ? 'running' : 'succeeded',
    ...overrides,
  });
  f.store.recordJobs(
    [
      job('user-name-in-id', now - 3 * 3600_000, now - 2 * 3600_000),
      job('short', now - 3600_000, now - 3600_000 + 30_000),
      job('old', now - 400 * 86400_000, now - 399 * 86400_000),
      job('cut', now - 500 * 86400_000, null, { status: 'interrupted', peakMemoryBytes: null }),
      job('failed', now - 30 * 60_000, now - 20 * 60_000, { exitCode: 3, status: 'failed' }),
      job('now', now - 5 * 60_000, null, { peakMemoryBytes: null }),
    ],
    now,
  );
  let { jobs } = queryDashboard(f.store.db, now);
  assert.deepEqual(jobs, [
    {
      label: 'Example build',
      startedAt: now - 3 * 3600_000,
      endedAt: now - 2 * 3600_000,
      status: 'succeeded',
      peakMemoryBytes: 512 * 1024 ** 2,
    },
    {
      label: 'Example build',
      startedAt: now - 30 * 60_000,
      endedAt: now - 20 * 60_000,
      status: 'failed',
      peakMemoryBytes: 512 * 1024 ** 2,
    },
    {
      label: 'Example build',
      startedAt: now - 5 * 60_000,
      endedAt: null,
      status: 'running',
      peakMemoryBytes: null,
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(jobs),
    /user-name-in-id|exitCode/,
    'no id or exit code is published',
  );
  f.store.recordJobs(
    Array.from({ length: PUBLIC_JOB_LIMIT + 10 }, (_, i) =>
      job(`many-${i}`, now - 86400_000 - i * 600_000, now - 86400_000 - i * 600_000 + 120_000),
    ),
    now,
  );
  ({ jobs } = queryDashboard(f.store.db, now));
  assert.equal(jobs.length, PUBLIC_JOB_LIMIT, 'the newest, up to the limit');
  assert.equal(jobs.at(-1).status, 'running');
  assert.ok(
    jobs.every((entry, i) => i === 0 || entry.startedAt >= jobs[i - 1].startedAt),
    'oldest first',
  );
});

test('the public validator keeps only the job fields, reads an older export as no jobs, and refuses bad jobs', async (t) => {
  const f = await fixture(t);
  const now = f.now();
  const history = queryDashboard(f.store.db, now);
  const valid = {
    label: 'Example build',
    startedAt: now - 3600_000,
    endedAt: now - 1800_000,
    status: 'succeeded',
    peakMemoryBytes: null,
  };
  const parsed = (jobs) => parsePublicHistory({ ...structuredClone(history), jobs }).jobs;
  assert.deepEqual(
    parsed([{ ...valid, id: 'private', exitCode: 0 }]),
    [valid],
    'unknown fields are dropped',
  );
  const older = structuredClone(history);
  delete older.jobs;
  assert.deepEqual(parsePublicHistory(older).jobs, []);
  for (const [name, jobs] of Object.entries({
    'not a list': { length: 1 },
    'too many': Array.from({ length: PUBLIC_JOB_LIMIT + 1 }, () => valid),
    'out of order': [valid, { ...valid, startedAt: valid.startedAt - 1 }],
    'a label with markdown': [{ ...valid, label: '**bold**' }],
    'a label as a number': [{ ...valid, label: 7 }],
    'an unknown status': [{ ...valid, status: 'lost' }],
    'finished without an end': [{ ...valid, endedAt: null }],
    'running with an end': [{ ...valid, status: 'running' }],
    'an end before the start': [{ ...valid, endedAt: valid.startedAt - 1 }],
    'a negative peak': [{ ...valid, peakMemoryBytes: -1 }],
  }))
    assert.throws(() => parsed(jobs), /InvalidPublicData/, name);
});

test('the public export carries the CPU and critical memory levels, and an older one reads as none', async (t) => {
  const f = await fixture(t);
  await publish(f.publisher, f.sample());
  const data = JSON.parse(await readFile(join(f.dataPath, 'metrics.json'), 'utf8'));
  assert.equal(data.cpuWarnPercent, 95);
  assert.equal(data.memoryCriticalBytes, 256 * 1024 ** 2);
  const older = structuredClone(data);
  delete older.cpuWarnPercent;
  delete older.memoryCriticalBytes;
  const parsed = parsePublicData(older);
  assert.equal(parsed.cpuWarnPercent, null);
  assert.equal(parsed.memoryCriticalBytes, null);
  for (const [name, change] of Object.entries({
    'a CPU level above 100%': (d) => (d.cpuWarnPercent = 101),
    'a CPU level as text': (d) => (d.cpuWarnPercent = '95'),
    'a critical level of zero': (d) => (d.memoryCriticalBytes = 0),
  })) {
    const copy = structuredClone(data);
    change(copy);
    assert.throws(() => parsePublicData(copy), /InvalidPublicData/, name);
  }
});
