// CI runs this script through stdin inside /app in two replacement containers.
import assert from 'node:assert/strict';
import { access, lstat, readdir, stat, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { backupDatabase } from './dist/backup.js';
import { ArchiveReader } from './dist/history-reader.js';
import { TelemetryStore } from './dist/telemetry.js';
import { VERSION } from './dist/version.js';

assert.notEqual(process.getuid(), 0, 'the image must keep its non-root user');
assert.ok((await assertRootOwnedCode('/app', ['/app/data', '/app/public-data'])) > 100);
for (const path of ['/app/data', '/app/public-data'])
  assert.equal((await stat(path)).uid, process.getuid(), `${path} is the app user's data path`);
await access('/usr/local/bin/npm'); // The bot keeps npm for `npm run backup`.
await assert.rejects(writeFile('/app/package.json', 'must not be writable'), { code: 'EROFS' });
// Code and dependencies must be root-owned and not writable by the app user, even if the root
// filesystem were mounted read-write. Symbolic links carry no permissions of their own.
async function assertRootOwnedCode(root, skip = []) {
  const pending = [root];
  let checked = 0;
  while (pending.length) {
    const path = pending.pop();
    if (skip.includes(path)) continue;
    const info = await lstat(path);
    const writable =
      !info.isSymbolicLink() &&
      ((info.gid === process.getgid() && info.mode & 0o020) || info.mode & 0o002);
    assert.ok(info.uid === 0 && !writable, `${path} must be root-owned and read-only for the app`);
    checked++;
    if (info.isDirectory()) for (const name of await readdir(path)) pending.push(`${path}/${name}`);
  }
  return checked;
}
const path = '/app/data/optiplex.sqlite';
const legacy = '/app/data/history.json';
const now = Date.now();
if (process.env.HISTORY_SMOKE_PHASE === 'save') {
  await writeFile(
    legacy,
    JSON.stringify({
      version: 1,
      points: [{ at: now - 2 * 86400_000, cpu: 10, memory: 20, temperature: 30 }],
    }),
    { mode: 0o600 },
  );
}
const store = await TelemetryStore.open(path, legacy);
// The save phase starts a fresh volume; the restore phase follows the save phase's clean stop.
const previous = store.beginRun(VERSION);
const reader = new ArchiveReader(path);
assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 2);
assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 250);
if (process.env.HISTORY_SMOKE_PHASE === 'save') {
  assert.equal(
    store.status().metricCount,
    1,
    'legacy history must be migrated even when older than 24h',
  );
  store.recordMetrics([{ at: now, cpu: 12.5, memory: 25, temperature: 31, memoryStall: 1.5 }]);
  store.startCommand({
    id: '444444444444444444',
    command: 'stats',
    actorId: '555555555555555555',
    guildId: '222222222222222222',
    channelId: '333333333333333333',
    startedAt: now,
  });
  store.finishCommand('444444444444444444', 'ok', now + 100, 100);
  assert.deepEqual(previous, { version: null, cleanStopAt: null });
} else {
  assert.equal(process.env.HISTORY_SMOKE_PHASE, 'restore');
  assert.equal(
    store.status().metricCount,
    2,
    'a replacement container must retain the entire archive',
  );
  assert.equal((await reader.summary(10080)).count, 2);
  assert.equal((await reader.summary(1440)).cpu.mean, 12.5);
  // Memory stall survives too; the migrated legacy reading has none, which is not a zero.
  assert.deepEqual(
    [
      (await reader.summary(10080)).memoryStall.mean,
      (await reader.summary(10080)).memoryStall.count,
    ],
    [1.5, 1],
  );
  assert.equal(store.recentCommands()[0].outcome, 'ok');
  assert.equal(store.status().commandCount, 1);
  assert.equal(previous.version, VERSION);
  assert.ok(
    previous.cleanStopAt > now - 600_000 && previous.cleanStopAt <= Date.now(),
    'the replacement container sees the clean stop the previous one recorded',
  );
}
await backupDatabase(path);
const snapshot = await backupDatabase(path);
const snapshotUri = pathToFileURL(snapshot);
snapshotUri.searchParams.set('immutable', '1');
const backup = new DatabaseSync(snapshotUri.href, { readOnly: true });
assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM metrics').get().n, 2);
assert.equal(backup.prepare('SELECT COUNT(memoryStall) AS n FROM metrics').get().n, 1);
assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 1);
assert.equal(backup.prepare('SELECT outcome FROM commands').get().outcome, 'ok');
backup.close();
assert.equal(store.status().healthy, true);
assert.equal((await stat(path)).mode & 0o777, 0o600);
assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
assert.equal((await stat(`${legacy}.migrated`)).mode & 0o777, 0o600);
await reader.close();
store.recordCleanStop(VERSION);
store.close();
console.log(
  `${process.env.HISTORY_SMOKE_PHASE}: SQLite WAL archive, migration, audit, backup and clean-stop marker verified; non-root and read-only root`,
);
