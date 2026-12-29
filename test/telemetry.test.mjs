import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupDatabase } from '../dist/backup.js';
import { HISTORY_LIMIT, HISTORY_WINDOWS } from '../dist/history.js';
import { querySummary, queryComparison } from '../dist/history-query.js';
import { TelemetryStore } from '../dist/telemetry.js';

const now = Date.now();
const point = (at = now, overrides = {}) => ({
  at,
  cpu: 12.34567,
  memory: 23.45678,
  temperature: 31.23456,
  ...overrides,
});
const command = (id = '444444444444444444', overrides = {}) => ({
  id,
  command: 'stats',
  actorId: '555555555555555555',
  guildId: '222222222222222222',
  channelId: '333333333333333333',
  startedAt: now,
  ...overrides,
});
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'optiplex-telemetry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'optiplex.sqlite');
  return { directory, path };
}

test('the archive retains every sample across restarts without keeping a second RAM history', async (t) => {
  const { path } = await fixture(t);
  let store = await TelemetryStore.open(path);
  const values = Array.from({ length: HISTORY_LIMIT + 100 }, (_, i) => point(now - i * 60_000));
  values.push(point(now - 400 * 86400_000));
  store.recordMetrics(values);
  store.recordMetrics([values[0]]);
  assert.equal(
    store.status().metricCount,
    values.length,
    'duplicate timestamps must not add another sample',
  );
  store.close();
  store = await TelemetryStore.open(path);
  t.after(() => store.close());
  assert.equal(store.status().metricCount, values.length);
  assert.equal(
    store.status().firstAt,
    now - 400 * 86400_000,
    'even data older than the longest command window stays archived',
  );
  const summary = querySummary(store.db, 10080, now);
  assert.equal(summary.count, values.length - 1);
  assert.equal(summary.cpu.min, 12.3);
  assert.equal(summary.memory.max, 23.5);
  assert.equal(summary.temperature.min, 31.2);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('v0.2.1 migration imports all retained JSON points once, including old readings, and preserves the source', async (t) => {
  const { directory, path } = await fixture(t);
  const legacy = join(directory, 'history.json');
  await writeFile(
    legacy,
    JSON.stringify({ version: 1, points: [point(now - 3 * 86400_000), point()] }),
  );
  const original = await readFile(legacy);
  let store = await TelemetryStore.open(path, legacy);
  assert.equal(store.status().metricCount, 2);
  assert.equal(querySummary(store.db, 10080, now).count, 2);
  store.close();
  assert.deepEqual(await readFile(`${legacy}.migrated`), original);
  store = await TelemetryStore.open(path, legacy);
  assert.equal(store.status().metricCount, 2);
  store.close();
});

test('the live connection uses WAL, full synchronous commits and a bounded busy timeout', async () => {
  const store = await TelemetryStore.open(':memory:');
  try {
    assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 2);
    assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 250);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
  } finally {
    store.close();
  }
});

test('a second local connection reads committed WAL data while the writer has another transaction open', async (t) => {
  const { path } = await fixture(t);
  const store = await TelemetryStore.open(path);
  const reader = new DatabaseSync(path, { readOnly: true, timeout: 250 });
  t.after(() => {
    reader.close();
    store.close();
  });
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  store.recordMetrics([point()]);
  store.db.exec('BEGIN IMMEDIATE');
  store.db.prepare('INSERT INTO metrics(at,cpu) VALUES(?,?)').run(now + 60_000, 50);
  try {
    assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM metrics').get().n, 1);
  } finally {
    store.db.exec('ROLLBACK');
  }
});

test('SIGKILL during schema creation, the memory stall column or on either side of the import commit leaves migration restartable', async (t) => {
  for (const phase of ['schema', 'column', 'before-import-commit', 'after-import-commit']) {
    const { directory, path } = await fixture(t);
    const legacy = join(directory, 'history.json');
    await writeFile(
      legacy,
      JSON.stringify({ version: 1, points: [point(now - 3 * 86400_000), point()] }),
    );
    const original = await readFile(legacy);
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { DatabaseSync } from 'node:sqlite';
      import { TelemetryStore } from './dist/telemetry.js';
      const phase = process.argv[3];
      const execute = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (
          (phase === 'schema' && sql.includes('CREATE TABLE IF NOT EXISTS metrics')) ||
          (phase === 'column' && sql.startsWith('ALTER TABLE metrics ADD COLUMN memoryStall'))
        ) {
          execute.call(this, sql);
          process.kill(process.pid, 'SIGKILL');
        }
        if (sql === 'COMMIT' && phase === 'before-import-commit') process.kill(process.pid, 'SIGKILL');
        const result = execute.call(this, sql);
        if (sql === 'COMMIT' && phase === 'after-import-commit') process.kill(process.pid, 'SIGKILL');
        return result;
      };
      await TelemetryStore.open(process.argv[1], process.argv[2]);
    `,
        path,
        legacy,
        phase,
      ],
      { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 5000 },
    );
    assert.equal(child.signal, 'SIGKILL', `${phase}: ${child.stderr}`);
    const recovered = await TelemetryStore.open(path, legacy);
    assert.equal(
      recovered.status().metricCount,
      2,
      `${phase}: exactly one copy of every imported reading`,
    );
    assert.equal(recovered.status().recoveries, 0, 'an interrupted transaction is not corruption');
    assert.equal(recovered.db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(
      recovered.db
        .prepare("SELECT COUNT(*) AS n FROM pragma_table_info('metrics') WHERE name='memoryStall'")
        .get().n,
      1,
      `${phase}: the column is added exactly once`,
    );
    recovered.close();
    const repeated = await TelemetryStore.open(path, legacy);
    assert.equal(repeated.status().metricCount, 2);
    repeated.close();
    assert.deepEqual(await readFile(`${legacy}.migrated`), original);
  }
});

// The schema an image from before memory stall creates, and the statements it runs.
const OLDER_SCHEMA = `BEGIN IMMEDIATE;
  CREATE TABLE IF NOT EXISTS metrics (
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
  CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  PRAGMA user_version=1; COMMIT;`;
const OLDER_INSERT = 'INSERT OR IGNORE INTO metrics(at,cpu,memory,temperature) VALUES(?,?,?,?)';

test('an archive from before memory stall gains the column under user_version 1, and an older image still uses it', async (t) => {
  const { path } = await fixture(t);
  const older = new DatabaseSync(path);
  older.exec(OLDER_SCHEMA);
  older.prepare(OLDER_INSERT).run(now - 120_000, 10, 20, 30);
  older.close();

  let store = await TelemetryStore.open(path);
  const columns = () =>
    store.db
      .prepare("SELECT name, type FROM pragma_table_info('metrics')")
      .all()
      .map(({ name, type }) => `${name} ${type}`);
  assert.deepEqual(columns(), [
    'at INTEGER',
    'cpu REAL',
    'memory REAL',
    'temperature REAL',
    'memoryStall REAL',
  ]);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
  store.recordMetrics([point(now - 60_000, { memoryStall: 2.345 })]);
  assert.deepEqual(
    store.db
      .prepare('SELECT memoryStall FROM metrics ORDER BY at')
      .all()
      .map((row) => row.memoryStall),
    [null, 2.3],
    'the reading from before stays unmeasured, not zero',
  );
  // STRICT typing and the range check apply to the added column as to the others.
  assert.throws(() => store.db.prepare('INSERT INTO metrics(at,memoryStall) VALUES(1,101)').run());
  assert.throws(() => store.db.prepare("INSERT INTO metrics(at,memoryStall) VALUES(2,'x')").run());
  store.close();

  // A rollback to an image from before: its schema script, inserts and reads keep working.
  const rolledBack = new DatabaseSync(path);
  rolledBack.exec(OLDER_SCHEMA);
  rolledBack.prepare(OLDER_INSERT).run(now, 11, 21, 31);
  assert.equal(
    rolledBack.prepare('SELECT COUNT(cpu) AS n FROM metrics WHERE at>=? AND at<?').get(0, now + 1)
      .n,
    3,
  );
  rolledBack.prepare('SELECT at,cpu,memory,temperature FROM metrics LIMIT 0').all();
  rolledBack.close();

  store = await TelemetryStore.open(path);
  t.after(() => store.close());
  assert.equal(store.status().metricCount, 3);
  assert.deepEqual(columns().length, 5, 'reopening does not add the column twice');
  const summary = querySummary(store.db, 60, now);
  assert.equal(summary.count, 3);
  assert.equal(summary.memoryStall.count, 1, 'rows written during the rollback have no stall');
  assert.equal(summary.memoryStall.mean, 2.3);
});

test('corrupt legacy history is quarantined byte-for-byte and monitoring gets a usable database', async (t) => {
  const { directory, path } = await fixture(t);
  const legacy = join(directory, 'history.json');
  const content = 'corrupted fixture with private contents';
  await writeFile(legacy, content);
  const events = [];
  const store = await TelemetryStore.open(path, legacy, (event) => events.push(event));
  t.after(() => store.close());
  store.recordMetrics([point()]);
  assert.equal(store.status().metricCount, 1);
  assert.equal(store.status().recoveries, 1);
  assert.deepEqual(events, ['legacy_history_quarantined']);
  const quarantined = (await readdir(directory)).find((name) =>
    name.startsWith('history.json.corrupt-'),
  );
  assert.ok(quarantined);
  assert.equal(await readFile(join(directory, quarantined), 'utf8'), content);
  assert.equal((await stat(join(directory, quarantined))).mode & 0o777, 0o600);
});

test('a corrupt SQLite database is preserved separately before a fresh archive is created', async (t) => {
  const { directory, path } = await fixture(t);
  const original = Buffer.from('this is not a SQLite database');
  await writeFile(path, original);
  const events = [];
  const store = await TelemetryStore.open(path, undefined, (event) => events.push(event));
  t.after(() => store.close());
  assert.deepEqual(events, ['telemetry_database_quarantined']);
  assert.equal(store.status().recoveries, 1);
  store.recordMetrics([point()]);
  assert.equal(store.status().metricCount, 1);
  const preserved = (await readdir(directory)).find((name) =>
    name.startsWith('optiplex.sqlite.corrupt-'),
  );
  assert.deepEqual(await readFile(join(directory, preserved)), original);
});

test('unsupported database formats and symbolic links are not overwritten or silently reset', async (t) => {
  const { directory, path } = await fixture(t);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version=2; CREATE TABLE future(value TEXT);');
  db.close();
  const original = await readFile(path);
  await assert.rejects(TelemetryStore.open(path), { name: 'UnsupportedTelemetrySchema' });
  assert.deepEqual(await readFile(path), original);
  assert.equal(
    (await readdir(directory)).some((name) => name.includes('.corrupt-')),
    false,
  );
  const linked = join(directory, 'linked.sqlite');
  await symlink(path, linked);
  await assert.rejects(TelemetryStore.open(linked), { name: 'UnsafeTelemetryPath' });
  assert.deepEqual(await readFile(path), original);
});

test('all comparison windows have distinct boundaries, bounded graph buckets and honest missing values', async () => {
  for (const minutes of HISTORY_WINDOWS) {
    const store = await TelemetryStore.open(':memory:');
    try {
      const from = now - minutes * 60_000;
      store.recordMetrics([
        point(from - minutes * 60_000 - 1, { cpu: 99 }),
        point(from - minutes * 60_000, { cpu: 10, memory: null, temperature: null }),
        point(from - 1, { cpu: 20, memory: null, temperature: null }),
        point(from, { cpu: 30, memory: null }),
        point(now, { cpu: 50 }),
        point(now + 1, { cpu: 99 }),
      ]);
      const { current, previous } = queryComparison(store.db, minutes, now);
      assert.equal(previous.count, 2);
      assert.equal(previous.cpu.mean, 15);
      assert.equal(previous.temperature, null);
      assert.equal(current.count, 2);
      assert.equal(current.cpu.mean, 40);
      assert.equal(current.cpu.graph.length, 24);
      assert.equal(current.cpu.graph[0], '▃');
      assert.equal(current.cpu.graph[23], '▅');
      assert.match(current.cpu.graph, /·/);
      assert.equal(current.memory.count, 1);
      assert.equal(querySummary(store.db, minutes, now).count, current.count);
      assert.throws(() => querySummary(store.db, 42, now), { name: 'UnsupportedHistoryWindow' });
    } finally {
      store.close();
    }
  }
});

test('history summaries derive their totals from the 24 bucket reads and match a direct scan', async () => {
  const store = await TelemetryStore.open(':memory:');
  try {
    let seed = 11;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const reading = (missing) => (random() < missing ? null : Math.round(random() * 1000) / 10);
    const points = [];
    for (
      let at = now - 2 * 525600 * 60_000;
      at <= now + 120_000;
      at += 1_200_000 + Math.floor(random() * 900_000)
    )
      points.push({ at, cpu: reading(0.1), memory: reading(0.05), temperature: reading(0.2) });
    store.recordMetrics(points);
    const columns = ['cpu', 'memory', 'temperature'];
    const direct = store.db.prepare(
      `SELECT COUNT(*) AS n, MIN(at) AS firstAt, MAX(at) AS lastAt, ${columns
        .map(
          (c) =>
            `COUNT(${c}) AS ${c}Count, MIN(${c}) AS ${c}Min, AVG(${c}) AS ${c}Mean, MAX(${c}) AS ${c}Max`,
        )
        .join(',')} FROM metrics WHERE at>=? AND at<?`,
    );
    for (const minutes of HISTORY_WINDOWS) {
      const summary = querySummary(store.db, minutes, now);
      const row = direct.get(now - minutes * 60_000, now + 1);
      assert.equal(summary.count, row.n);
      assert.equal(summary.firstAt, row.firstAt);
      assert.equal(summary.lastAt, row.lastAt);
      for (const c of columns) {
        if (!row[`${c}Count`]) {
          assert.equal(summary[c], null);
          continue;
        }
        assert.equal(summary[c].count, row[`${c}Count`]);
        assert.equal(summary[c].min, row[`${c}Min`]);
        assert.equal(summary[c].max, row[`${c}Max`]);
        assert.ok(Math.abs(summary[c].mean - row[`${c}Mean`]) < 1e-9, `${minutes} ${c}`);
        assert.equal(summary[c].graph.length, 24);
      }
    }
  } finally {
    store.close();
  }
});

test('committed metrics and command starts survive SIGKILL without a shutdown hook', async (t) => {
  const { path } = await fixture(t);
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { TelemetryStore } from './dist/telemetry.js';
    const store = await TelemetryStore.open(process.argv[1]);
    store.recordMetrics(JSON.parse(process.argv[2]));
    store.startCommand(JSON.parse(process.argv[3]));
    process.kill(process.pid, 'SIGKILL');
  `,
      path,
      JSON.stringify([point()]),
      JSON.stringify(command()),
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const store = await TelemetryStore.open(path);
  t.after(() => store.close());
  assert.equal(store.status().metricCount, 1);
  assert.equal(store.status().commandCount, 1);
  const [audit] = store.recentCommands();
  assert.equal(audit.actorId, command().actorId, 'Discord IDs stay strings without precision loss');
  assert.equal(audit.outcome, 'interrupted');
  assert.equal(audit.finishedAt, null, 'a killed command must not look successfully completed');
});

test('a SIGKILL leaves no clean-stop marker, and a clean stop is reported once, at the next start', async (t) => {
  const { path } = await fixture(t);
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { TelemetryStore } from './dist/telemetry.js';
    const store = await TelemetryStore.open(process.argv[1]);
    store.beginRun('0.0.1');
    store.recordMetrics(JSON.parse(process.argv[2]));
    process.kill(process.pid, 'SIGKILL');
  `,
      path,
      JSON.stringify([point()]),
    ],
    { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  let store = await TelemetryStore.open(path);
  assert.deepEqual(store.beginRun('0.0.2', now), { version: '0.0.1', cleanStopAt: null });
  store.recordCleanStop('0.0.2', now + 1000);
  store.close();
  store = await TelemetryStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(store.beginRun('0.0.2', now + 2000), {
    version: '0.0.2',
    cleanStopAt: now + 1000,
  });
  assert.deepEqual(
    store.beginRun('0.0.3', now + 3000),
    { version: '0.0.2', cleanStopAt: null },
    'the marker is consumed: a crash after this start cannot pass for a clean stop',
  );
  const keys = store.db
    .prepare('SELECT key FROM metadata ORDER BY key')
    .all()
    .map((row) => row.key);
  assert.ok(!keys.includes('clean_stop_at') && !keys.includes('clean_stop_version'));
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
  // The alert log began at the first tracked start, in the killed process, and keeps that time.
  const since = Number(
    store.db.prepare("SELECT value FROM metadata WHERE key='alert_log_since'").get().value,
  );
  assert.ok(
    since > now && ![now + 2000, now + 3000].includes(since),
    'set by the first run, not by a later one',
  );
  // Damaged metadata reads as unknown, never as a clean stop or a strange version.
  store.db
    .prepare(
      "INSERT INTO metadata(key,value) VALUES('clean_stop_at','soon'),('clean_stop_version','**bold**') ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run();
  store.db.prepare("UPDATE metadata SET value='<@&1>' WHERE key='last_version'").run();
  assert.deepEqual(store.beginRun('0.0.3'), { version: null, cleanStopAt: null });
  assert.throws(() => store.beginRun('bad version'), { name: 'InvalidVersion' });
  assert.throws(() => store.recordCleanStop('0.0.3', -1), { name: 'InvalidCleanStop' });
});

test('the alert log keeps six weeks of posted alerts, at most 500, and survives damage', async (t) => {
  const { path } = await fixture(t);
  let store = await TelemetryStore.open(path);
  const day = 86400_000;
  const read = () =>
    JSON.parse(store.db.prepare("SELECT value FROM metadata WHERE key='alert_log'").get().value);
  store.recordAlert('thermal', 'hot', now - 50 * day);
  store.recordAlert('memory', 'hot', now - day);
  store.recordAlert('memory', 'recovered', now);
  assert.deepEqual(read(), [
    [now - day, 'memory', 'hot'],
    [now, 'memory', 'recovered'],
  ]);
  const since = () =>
    store.db.prepare("SELECT value FROM metadata WHERE key='alert_log_since'").get()?.value;
  assert.equal(since(), undefined, 'dropping by age leaves the log complete for every digest week');
  for (let i = 1; i <= 510; i++) store.recordAlert('throttle', 'hot', now + i);
  const log = read();
  assert.equal(log.length, 500);
  assert.deepEqual(log.at(-1), [now + 510, 'throttle', 'hot']);
  // The 500 bound dropped now - day, now and now + 1 to now + 10: complete only after those.
  assert.equal(since(), String(now + 11));
  store.db.prepare("UPDATE metadata SET value='{not json' WHERE key='alert_log'").run();
  store.recordAlert('disk', 'hot', now + 1000);
  assert.deepEqual(read(), [[now + 1000, 'disk', 'hot']]);
  assert.equal(since(), String(now + 1000), 'a damaged log is complete only from the next alert');
  assert.throws(() => store.recordAlert('disk', 'hot', Number.NaN), { name: 'InvalidAlertRecord' });
  // The digest week survives a restart, so the same week is never posted twice.
  assert.equal(store.digestWeek(), null);
  store.recordDigestWeek('2026-12-21');
  assert.throws(() => store.recordDigestWeek('last week'), { name: 'InvalidDigestWeek' });
  store.close();
  store = await TelemetryStore.open(path);
  t.after(() => store.close());
  assert.equal(store.digestWeek(), '2026-12-21');
  assert.equal(store.status().metricCount, 0, 'the metadata never adds metric rows');
});

test('audit outcomes, timestamps and durations persist without arguments or credentials', async (t) => {
  const { path } = await fixture(t);
  let store = await TelemetryStore.open(path);
  const outcomes = ['ok', 'denied', 'cooldown', 'failed'];
  outcomes.forEach((outcome, index) => {
    const entry = command(String(BigInt(command().id) + BigInt(index)), { startedAt: now + index });
    store.startCommand({ ...entry, token: 'must-not-persist', arguments: 'not-stored' });
    store.startCommand(entry);
    store.finishCommand(entry.id, outcome, now + 1000 + index, 1000.4);
    store.finishCommand(entry.id, 'failed', now + 2000, 2000);
  });
  assert.equal(store.status().commandCount, outcomes.length);
  store.close();
  store = await TelemetryStore.open(path);
  t.after(() => store.close());
  const entries = store.recentCommands(20);
  assert.deepEqual(
    entries.map((entry) => entry.outcome),
    outcomes.toReversed(),
  );
  assert.equal(entries[0].finishedAt, now + 1003);
  assert.equal(entries[0].durationMs, 1000);
  assert.equal(entries[0].token, undefined);
  assert.equal(entries[0].arguments, undefined);
  for (const limit of [0, 21, 1.5])
    assert.throws(() => store.recentCommands(limit), { name: 'InvalidAuditLimit' });
});

test('a busy database degrades diagnostics and retries pending metrics after the writer lock clears', async (t) => {
  const { path } = await fixture(t);
  const store = await TelemetryStore.open(path);
  const lock = new DatabaseSync(path);
  t.after(() => {
    lock.close();
    store.close();
  });
  lock.exec('BEGIN IMMEDIATE');
  assert.throws(() => store.recordMetrics([point(now - 60_000)]));
  assert.equal(store.status().healthy, false);
  assert.equal(store.status().pendingSamples, 1);
  assert.equal(store.status().lastSavedAt, null);
  assert.throws(() => store.startCommand(command()));
  assert.equal(store.status().auditFailures, 1);
  lock.exec('ROLLBACK');
  store.recordMetrics([point()]);
  assert.equal(store.status().metricCount, 2);
  assert.equal(store.status().pendingSamples, 0);
  store.startCommand(command());
  store.finishCommand(command().id, 'ok');
  assert.equal(store.status().healthy, true);
  assert.throws(() => store.finishCommand('missing', 'ok'), { name: 'AuditRecordMissing' });
  assert.equal(store.status().auditFailures, 2);
});

test('prolonged storage failure bounds the retry buffer and exposes any dropped unsaved samples', async (t) => {
  const { path } = await fixture(t);
  const store = await TelemetryStore.open(path);
  const lock = new DatabaseSync(path);
  t.after(() => {
    lock.close();
    store.close();
  });
  lock.exec('BEGIN IMMEDIATE');
  const values = Array.from({ length: HISTORY_LIMIT }, (_, i) =>
    point(now - (HISTORY_LIMIT - i) * 60_000),
  );
  assert.throws(() => store.recordMetrics(values));
  assert.throws(() => store.recordMetrics([point()]));
  assert.equal(store.status().pendingSamples, HISTORY_LIMIT);
  assert.equal(store.status().droppedSamples, 1);
  lock.exec('ROLLBACK');
  store.flush();
  assert.equal(store.status().metricCount, HISTORY_LIMIT);
  assert.equal(store.status().healthy, true);
});

test('backups are consistent standalone SQLite snapshots while the live WAL writer remains open', async (t) => {
  const { path } = await fixture(t);
  const store = await TelemetryStore.open(path);
  t.after(() => store.close());
  store.recordMetrics([point()]);
  store.startCommand(command());
  store.finishCommand(command().id, 'ok');
  const destination = await backupDatabase(path);
  assert.equal((await stat(destination)).mode & 0o777, 0o600);
  store.recordMetrics([point(now + 60_000)]);
  const copy = new DatabaseSync(destination, { readOnly: true });
  try {
    assert.equal(copy.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM metrics').get().n, 1);
    assert.equal(copy.prepare('SELECT outcome FROM commands').get().outcome, 'ok');
  } finally {
    copy.close();
  }
  await backupDatabase(path);
  const updated = new DatabaseSync(destination, { readOnly: true });
  try {
    assert.equal(updated.prepare('SELECT COUNT(*) AS n FROM metrics').get().n, 2);
  } finally {
    updated.close();
  }
});

test('failed backup leaves a previous snapshot intact and cleans its temporary file', async (t) => {
  const { directory, path } = await fixture(t);
  const store = await TelemetryStore.open(path);
  store.recordMetrics([point()]);
  store.close();
  const destination = await backupDatabase(path);
  const before = await readFile(destination);
  await writeFile(path, 'broken database');
  await assert.rejects(backupDatabase(path));
  assert.deepEqual(await readFile(destination), before);
  assert.equal(
    (await readdir(directory)).some((name) => name.endsWith('.tmp')),
    false,
  );
});

test('audit retention deletes only records older than the boundary and never removes metrics', async (t) => {
  const { path } = await fixture(t);
  let store = await TelemetryStore.open(path);
  const cutoff = now - 90 * 86400_000;
  store.recordMetrics([point(now - 400 * 86400_000)]);
  store.startCommand(command('old', { startedAt: cutoff - 1 }));
  store.finishCommand('old', 'ok');
  store.startCommand(command('boundary', { startedAt: cutoff }));
  store.finishCommand('boundary', 'denied');
  store.startCommand(command('recent', { startedAt: now }));
  store.finishCommand('recent', 'failed');
  assert.equal(store.pruneCommands(0, now), 0);
  assert.equal(store.pruneCommands(90, now), 1);
  assert.equal(store.pruneCommands(90, now), 0);
  assert.equal(store.status().commandCount, 2);
  assert.equal(store.status().metricCount, 1);
  store.close();
  store = await TelemetryStore.open(path);
  try {
    assert.deepEqual(
      store.recentCommands().map((c) => c.id),
      ['recent', 'boundary'],
    );
    assert.equal(store.status().metricCount, 1);
  } finally {
    store.close();
  }
});

test('secure deletion scrubs expired IDs from checkpointed database pages and a fresh WAL-aware snapshot', async (t) => {
  const { path } = await fixture(t);
  const store = await TelemetryStore.open(path);
  t.after(() => store.close());
  assert.equal(store.db.prepare('PRAGMA secure_delete').get().secure_delete, 1);
  const marker = '999999999999999999';
  for (let i = 0; i < 50; i++)
    store.startCommand(
      command(`expired-${i}`, { actorId: marker, startedAt: now - 91 * 86400_000 }),
    );
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.ok(
    (await readFile(path)).includes(marker),
    'control: the ID was physically stored before pruning',
  );
  assert.equal(store.pruneCommands(90, now), 50);
  const snapshot = await backupDatabase(path);
  assert.equal(
    (await readFile(snapshot)).includes(marker),
    false,
    'fresh backups must not copy deleted-cell remnants',
  );
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal(
    (await readFile(path)).includes(marker),
    false,
    'checkpointing writes the scrubbed pages to the main file',
  );
  assert.equal(store.status().commandCount, 0);
});
