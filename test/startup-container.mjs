// CI only: run the real entry point with no network and no real credentials.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

Object.assign(process.env, {
  DISCORD_TOKEN: 'ci.offline.not-a-real-token',
  APPLICATION_ID: '111111111111111111',
  GUILD_ID: '222222222222222222',
  CHANNEL_ID: '333333333333333333',
  DATABASE_FILE: '/tmp/optimon-private/optiplex.sqlite',
  HISTORY_FILE: '/tmp/optimon-private/history.json',
  PUBLIC_DATA_PATH: '/tmp/optimon-public',
  HOST_PROC_PATH: '/host-metrics/proc',
  TEMP_SENSOR_PATH: '/no-sensors-in-ci',
});
await import('./dist/index.js');
let metrics;
for (let i = 0; i < 100; i++) {
  try {
    metrics = JSON.parse(await readFile('/tmp/optimon-public/metrics.json', 'utf8'));
    const health = JSON.parse(await readFile('/tmp/optimon-health.json', 'utf8'));
    await readFile('/tmp/optimon-public/history.json', 'utf8');
    if (health.ready && health.discordReady === false) break;
    metrics = null;
  } catch {
    metrics = null;
  }
  await delay(100);
}
assert.ok(metrics, 'sampling and public history must start while Discord is unreachable');
assert.notEqual(metrics.live.cpuPercent, null);
assert.notEqual(metrics.live.memory, null);
// Pressure stall comes through the read-only binds when the runner's kernel has it, and is
// otherwise absent: the empty placeholder files in the image must never pass for a reading.
if (process.env.PRESSURE_EXPECTED === 'true') {
  for (const resource of ['cpu', 'memory', 'io'])
    assert.ok(metrics.live.pressure?.[resource]?.some, `${resource} pressure stall is published`);
  assert.equal(metrics.live.pressure.cpu.full, null, 'system-wide CPU "all" is never published');
  assert.ok(metrics.live.pressure.memory.full, 'memory "all" is published');
  await assert.rejects(
    writeFile('/host-metrics/proc/pressure/memory', 'some 150000 1000000'),
    { code: 'EROFS' },
    'the bind is read-only, so no pressure trigger can be registered',
  );
} else assert.equal(metrics.live.pressure, null);
// The CPU sysfs tree comes through one read-only bind. It always lists the online CPUs; the clock
// and the throttle counters only where the runner has them, and they are never invented.
const cpuBind = (await readFile('/proc/self/mountinfo', 'utf8'))
  .split('\n')
  .find((line) => line.split(' ')[4] === '/host-metrics/cpu');
assert.ok(cpuBind?.split(' ')[5].split(',').includes('ro'), 'the CPU sysfs bind is read-only');
assert.ok(metrics.live.cpuClock?.perCpu.length > 0, 'the bound CPU tree lists the online CPUs');
if (process.env.CPU_CLOCK_EXPECTED === 'true')
  assert.ok(metrics.live.cpuClock.averageMhz > 0, 'the CPU clock is published');
else assert.equal(metrics.live.cpuClock.averageMhz, null, 'no CPU clock is invented');
if (process.env.THROTTLE_EXPECTED === 'true') {
  assert.ok(Number.isInteger(metrics.live.throttle?.coreEvents), 'throttle counts are published');
  assert.equal(metrics.live.throttle.counters, undefined, 'per-core counters stay private');
} else assert.equal(metrics.live.throttle, null);
const db = new DatabaseSync('/tmp/optimon-private/optiplex.sqlite', { readOnly: true });
assert.ok(db.prepare('SELECT COUNT(*) AS n FROM metrics').get().n > 0);
assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
// The running monitor recorded its version and holds no clean-stop marker until it stops.
const { version } = JSON.parse(await readFile('/app/package.json', 'utf8'));
const metadata = (key) =>
  db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value ?? null;
assert.equal(metadata('last_version'), version);
assert.equal(metadata('clean_stop_at'), null);
db.close();
console.log(
  'Real offline startup persisted a host sample, published live/history exports and reported sampling health.',
);
process.kill(process.pid, 'SIGTERM');
