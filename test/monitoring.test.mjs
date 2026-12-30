import test from 'node:test';
import {
  CPU_RECOVER_PERCENT,
  CPU_WARN_PERCENT,
  CPU_WARN_SAMPLES,
  CpuWatch,
  DiskWatch,
  MEMORY_CRITICAL_BYTES,
  MEMORY_CRITICAL_RECOVER_BYTES,
  MemoryCriticalWatch,
  MEMORY_SAMPLES,
  MEMORY_STALL_WARN_PERCENT,
  MemoryWatch,
  memoryWarnings,
  THROTTLE_QUIET_MINUTES,
  THROTTLE_RECENT_MINUTES,
  ThrottleWatch,
} from '../dist/monitoring.js';
import assert from 'node:assert/strict';
import { MetricsCache, SNAPSHOT_CACHE_MS, ThermalWatch } from '../dist/monitoring.js';
import { Cooldown, ReportControls } from '../dist/controls.js';
import { pressure, snapshot, throttle } from './fixtures.mjs';

test('disk alerts require sustained samples, hysteresis and confirmed delivery', () => {
  const watch = new DiskWatch();
  let at = Date.now();
  const observe = (percent, delta = 60_000) => {
    at += delta;
    return watch.observe(
      snapshot({
        capturedAt: new Date(at),
        disk:
          percent === null
            ? null
            : { total: 100, used: percent, available: 100 - percent, percent },
      }),
    );
  };
  assert.equal(observe(92), null);
  assert.equal(observe(null), null);
  assert.equal(observe(92), null);
  assert.equal(observe(93), 'hot');
  assert.equal(observe(93), 'hot', 'failed delivery leaves the transition eligible');
  watch.confirm('hot');
  assert.equal(observe(89), null);
  assert.equal(observe(85), null);
  assert.equal(observe(84), 'recovered');
  watch.confirm('recovered');
  assert.equal(observe(95), null);
  assert.equal(observe(96, 180_000), null, 'a long gap cannot establish a sustained transition');
});

test('memory alerts need three readings in a row at 90%, recover only at 80% and retry until confirmed', () => {
  assert.equal(MEMORY_SAMPLES, 3);
  const watch = new MemoryWatch();
  let at = Date.now();
  const observe = (percent, delta = 60_000) => {
    at += delta;
    return watch.observe(
      snapshot({
        capturedAt: new Date(at),
        memory:
          percent === null
            ? null
            : { total: 100, used: percent, available: 100 - percent, percent },
      }),
    );
  };
  assert.equal(observe(91), null);
  assert.equal(observe(95), null);
  assert.equal(observe(89.9), null, 'a reading below the warning level breaks the streak');
  assert.equal(observe(90), null);
  assert.equal(observe(null), null, 'an unreadable meminfo breaks the streak');
  assert.equal(observe(90), null);
  assert.equal(observe(92), null);
  assert.equal(observe(92, 151_000), null, 'a gap of over 150 seconds starts a new streak');
  assert.equal(observe(92), null);
  assert.equal(observe(93), 'hot');
  assert.equal(observe(93), 'hot', 'failed delivery leaves the transition eligible');
  watch.confirm('hot');
  assert.equal(watch.active, true);
  assert.equal(observe(95), null, 'a confirmed warning does not repeat');
  assert.equal(observe(85), null, 'between the levels is neither warning nor recovery');
  assert.equal(observe(80), null);
  assert.equal(observe(null), null, 'missing memory is no evidence of recovery');
  assert.equal(observe(70), null);
  assert.equal(observe(70), null);
  assert.equal(observe(70), 'recovered');
  watch.confirm('recovered');
  assert.equal(watch.active, false);
  assert.equal(observe(70), null);
});

test('memory stall warns below 90% use, and recovery needs both use and stall back down', () => {
  assert.equal(MEMORY_STALL_WARN_PERCENT, 5);
  const memoryAt = (percent) => ({ total: 100, used: percent, available: 100 - percent, percent });
  // Only "all tasks waited" over one minute counts: not the ten-second or "some" figures.
  const reading = (percent, full, some = [0, 0, 0]) =>
    snapshot({ memory: memoryAt(percent), pressure: pressure({ memory: some, memoryFull: full }) });
  assert.deepEqual(memoryWarnings(reading(50, [9, 4.99, 9], [60, 60, 60])), []);
  assert.deepEqual(memoryWarnings(reading(50, [0, 5, 0])), ['stall']);
  assert.deepEqual(memoryWarnings(reading(95, [0, 5, 0])), ['used', 'stall']);
  assert.deepEqual(memoryWarnings(snapshot({ memory: memoryAt(95), pressure: null })), ['used']);

  const watch = new MemoryWatch();
  let at = Date.now();
  const observe = (percent, stall) => {
    at += 60_000;
    return watch.observe(
      snapshot({
        capturedAt: new Date(at),
        memory: memoryAt(percent),
        pressure: stall === null ? null : pressure({ memoryFull: [0, stall, 0] }),
      }),
    );
  };
  assert.equal(observe(50, 5), null);
  assert.equal(observe(95, 0), null, 'either warning level continues the streak');
  assert.equal(observe(50, 7.2), 'hot');
  watch.confirm('hot');
  assert.equal(observe(50, 1.01), null, 'a stall above its recovery level holds the warning');
  assert.equal(observe(50, 1), null);
  assert.equal(observe(85, 0), null, 'memory use above 80% holds it too');
  assert.equal(observe(50, 0), null);
  assert.equal(observe(50, 0.5), null);
  assert.equal(observe(50, 0), 'recovered');
  watch.confirm('recovered');
  // A kernel without pressure stall information leaves the decision to memory use alone.
  for (const expected of [null, null, 'hot']) assert.equal(observe(95, null), expected);
  watch.confirm('hot');
  for (const expected of [null, null, 'recovered']) assert.equal(observe(50, null), expected);
});

test('concurrent metrics requests share a read and expire at the cache boundary', async () => {
  let now = snapshot().capturedAt.getTime();
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const cache = new MetricsCache(
    async () => {
      reads++;
      if (reads === 1) await gate;
      return snapshot({ capturedAt: new Date(now) });
    },
    () => now,
  );
  const first = cache.getSnapshot();
  const second = cache.getSnapshot();
  assert.equal(reads, 1);
  release();
  assert.equal(await first, await second);
  now += SNAPSHOT_CACHE_MS - 1;
  assert.equal(await cache.getSnapshot(), cache.last);
  assert.equal(reads, 1);
  now++;
  await cache.getSnapshot();
  assert.equal(reads, 2);
  now -= 5000;
  await cache.getSnapshot();
  assert.equal(reads, 3, 'a backwards clock must not return a future-dated snapshot');
});

test('failed collections can be retried instead of poisoning the metrics cache', async () => {
  let reads = 0;
  const result = snapshot();
  const cache = new MetricsCache(async () => {
    if (++reads === 1) throw new Error('fixture failure');
    return result;
  });
  await assert.rejects(cache.getSnapshot(), /fixture failure/);
  assert.equal(cache.last, null);
  assert.equal(await cache.getSnapshot(), result);
});

function temperatures() {
  let at = snapshot().capturedAt.getTime();
  return (value, gap = 60_000) => {
    at += gap;
    return snapshot({
      capturedAt: new Date(at),
      temperatures:
        value === null
          ? []
          : [
              { label: 'Package id 0', celsius: value - 5 },
              { label: 'Core 2', celsius: value },
            ],
    });
  };
}

test('thermal warnings use the hottest CPU sensor and hysteresis rather than one-off spikes', () => {
  const next = temperatures();
  const watch = new ThermalWatch();
  assert.equal(watch.observe(next(81)), null);
  assert.equal(watch.observe(next(79)), null);
  assert.equal(watch.observe(next(80)), null);
  assert.equal(watch.observe(next(80)), 'hot');
  watch.confirm('hot');
  assert.equal(watch.active, true);
  assert.equal(watch.observe(next(95)), null);
  assert.equal(watch.observe(next(95)), null, 'a confirmed warning must not repeat every minute');
  assert.equal(watch.observe(next(75)), null);
  assert.equal(
    watch.observe(next(76)),
    null,
    'middle-band readings interrupt consecutive recovery',
  );
  assert.equal(watch.observe(next(74)), null);
  assert.equal(watch.observe(next(75)), 'recovered');
  watch.confirm('recovered');
  assert.equal(watch.active, false);
  assert.equal(watch.observe(next(74)), null);
  assert.equal(watch.observe(next(74)), null);
});

test('missing, duplicate and widely separated readings cannot create a thermal transition', () => {
  const next = temperatures();
  const watch = new ThermalWatch();
  const first = next(85);
  assert.equal(watch.observe(first), null);
  assert.equal(watch.observe(first), null, 'a cached timestamp counts once');
  assert.equal(watch.observe(next(null)), null);
  assert.equal(watch.observe(next(85)), null);
  assert.equal(watch.observe(next(85, 180_000)), null, 'a gap resets the streak');
  assert.equal(watch.observe(next(85, -60_000)), null, 'a backwards timestamp resets the streak');
  assert.equal(watch.observe(next(85)), 'hot');
  watch.confirm('hot');
  assert.equal(watch.observe(next(null)), null);
  assert.equal(watch.active, true, 'an unreadable sensor is not evidence of recovery');
});

test('failed thermal delivery stays unconfirmed and can retry on the next sample', () => {
  const next = temperatures();
  const watch = new ThermalWatch();
  assert.equal(watch.observe(next(85)), null);
  assert.equal(watch.observe(next(85)), 'hot');
  // Simulate failed delivery by withholding confirm().
  assert.equal(watch.active, false);
  assert.equal(watch.observe(next(85)), 'hot');
  watch.confirm('hot');
  assert.equal(watch.observe(next(70)), null);
  assert.equal(watch.observe(next(70)), 'recovered');
  assert.equal(watch.observe(next(70)), 'recovered');
  watch.confirm('recovered');
  assert.equal(watch.observe(next(70)), null);
});

test('report pauses are temporary, bounded and independent of report counters', () => {
  const reports = new ReportControls();
  assert.equal(reports.pause(5, 1000), 301000);
  assert.equal(reports.isPaused(300999), true);
  assert.equal(reports.isPaused(301000), false);
  assert.equal(reports.status(301000).pausedUntil, null);
  for (const value of [0, 4, 1441, 1.5, NaN]) assert.throws(() => reports.pause(value));
  reports.lastReportAt = 500;
  reports.recordFailure('scheduled');
  reports.recordFailure('scheduled');
  reports.recordFailure('thermal');
  reports.pause(1440);
  reports.resume();
  const status = reports.status();
  assert.deepEqual(status, {
    pausedUntil: null,
    lastReportAt: 500,
    failures: {
      scheduled: 2,
      startup: 0,
      manual: 0,
      thermal: 1,
      disk: 0,
      memory: 0,
      throttle: 0,
      cpu: 0,
      memoryCritical: 0,
      digest: 0,
      job: 0,
    },
  });
  status.failures.scheduled = 99;
  assert.equal(reports.failures.scheduled, 2, 'status() returns a copy');
  assert.deepEqual(new ReportControls().status(), {
    pausedUntil: null,
    lastReportAt: null,
    failures: {
      scheduled: 0,
      startup: 0,
      manual: 0,
      thermal: 0,
      disk: 0,
      memory: 0,
      throttle: 0,
      cpu: 0,
      memoryCritical: 0,
      digest: 0,
      job: 0,
    },
  });
});

test('cooldowns expire per user and bound their user map', () => {
  const cooldown = new Cooldown(10_000, 2);
  assert.equal(cooldown.take('a', 1000), 0);
  assert.equal(cooldown.take('a', 2000), 9000);
  assert.equal(cooldown.take('b', 2000), 0);
  assert.equal(cooldown.take('c', 3000), 0);
  assert.equal(cooldown.take('b', 3000), 9000);
  assert.equal(cooldown.take('a', 3000), 0, 'the oldest entry is evicted at capacity');
  assert.equal(cooldown.take('a', 13000), 0);
});

/** A throttle watch fed one reading a minute; counters are { 'core 0/0': n, 'package 0': m }. */
function throttleFixture() {
  const watch = new ThrottleWatch();
  let at = Date.parse('2026-10-24T12:00:00Z');
  const reading = (counters, delta = 60_000) => {
    at += delta;
    if (counters === null) return snapshot({ capturedAt: new Date(at), throttle: null });
    const core = Object.entries(counters)
      .filter(([key]) => key.startsWith('core '))
      .reduce((total, [, value]) => total + value, 0);
    const base = throttle({ core, pkg: counters['package 0'] ?? null });
    return snapshot({ capturedAt: new Date(at), throttle: { ...base, counters } });
  };
  return {
    watch,
    observe: (counters, delta) => watch.observe(reading(counters, delta)),
    record: (counters, delta) => watch.record(reading(counters, delta)),
    at: () => at,
  };
}

test('a rising throttle counter warns at once, once per episode, and recovers after a quiet half hour', () => {
  assert.equal(THROTTLE_QUIET_MINUTES, 30);
  const f = throttleFixture();
  const counters = (core, pkg) => ({ 'core 0/0': core, 'package 0': pkg });
  // Events from before the monitor started are not news: the first reading is the baseline.
  assert.equal(f.observe(counters(7, 2)), null);
  assert.equal(f.observe(counters(7, 2)), null);
  assert.equal(f.observe(counters(9, 3)), 'hot');
  assert.deepEqual(f.watch.episode, {
    startedAt: f.at(),
    lastAt: f.at(),
    coreEvents: 2,
    packageEvents: 1,
  });
  assert.equal(f.observe(counters(9, 3)), 'hot', 'failed delivery leaves the warning eligible');
  f.watch.confirm('hot');
  assert.equal(f.watch.active, true);
  // More throttling in the same episode adds to it but does not warn again.
  assert.equal(f.observe(counters(10, 3)), null);
  assert.equal(f.watch.episode.coreEvents, 3);
  const last = f.at();
  for (let minute = 1; minute < THROTTLE_QUIET_MINUTES; minute++)
    assert.equal(f.observe(counters(10, 3)), null, `quiet for ${minute} minutes`);
  // An unreadable counter is no evidence that the CPU stopped throttling.
  assert.equal(f.observe(null), null);
  assert.equal(f.at() - last, THROTTLE_QUIET_MINUTES * 60_000);
  assert.equal(f.observe(counters(10, 3), 0), 'recovered');
  assert.equal(f.observe(counters(10, 3)), 'recovered', 'a failed recovery stays eligible');
  f.watch.confirm('recovered');
  assert.equal(f.watch.active, false);
  assert.equal(f.watch.episode, null);
  assert.equal(f.observe(counters(10, 3)), null);
  assert.equal(f.observe(counters(10, 4)), 'hot', 'a new episode warns again');
});

test('falling counters and CPUs that come or go move the throttle baseline without an alert', () => {
  const f = throttleFixture();
  assert.equal(f.observe({ 'core 0/0': 5, 'core 0/1': 4, 'package 0': 2 }), null);
  // A reboot restarts the counters: lower numbers are a new baseline, not negative events.
  assert.equal(f.observe({ 'core 0/0': 0, 'core 0/1': 0, 'package 0': 0 }), null);
  // A CPU that comes online brings its count since boot; that is not a new event.
  assert.equal(f.observe({ 'core 0/0': 0, 'core 0/1': 0, 'core 0/2': 40, 'package 0': 0 }), null);
  // And one that goes offline takes its counter along.
  assert.equal(f.observe({ 'core 0/0': 0, 'package 0': 0 }), null);
  assert.equal(f.watch.episode, null);
  assert.equal(f.observe({ 'core 0/0': 1, 'package 0': 0 }), 'hot');
  // Without a package counter, the episode says so instead of counting zero package events.
  const g = throttleFixture();
  g.observe({ 'core 0/0': 1 });
  assert.equal(g.observe({ 'core 0/0': 2 }), 'hot');
  assert.equal(g.watch.episode.packageEvents, null);
});

test('throttling that returns while the recovery is being sent starts a new episode', () => {
  const f = throttleFixture();
  const counters = (core) => ({ 'core 0/0': core, 'package 0': 0 });
  f.observe(counters(0));
  assert.equal(f.observe(counters(1)), 'hot');
  f.watch.confirm('hot');
  assert.equal(f.observe(counters(1), THROTTLE_QUIET_MINUTES * 60_000), 'recovered');
  // The recovery is still in flight when the CPU throttles again.
  assert.equal(f.observe(counters(4)), null);
  f.watch.confirm('recovered');
  assert.equal(f.watch.active, false);
  assert.equal(f.watch.episode?.coreEvents, 3);
  assert.equal(f.observe(counters(4)), 'hot');
});

test('the throttle events of the last hour are counted, and only as far back as the monitor watched', () => {
  assert.equal(THROTTLE_RECENT_MINUTES, 60);
  const f = throttleFixture();
  const counters = (core, pkg) => ({ 'core 0/0': core, 'package 0': pkg });
  assert.equal(f.record(null), null, 'no counters, nothing to say');
  assert.deepEqual(f.record(counters(4, 1)), { coreEvents: 0, packageEvents: 0, minutes: 0 });
  assert.deepEqual(f.record(counters(6, 1), 12 * 60_000), {
    coreEvents: 2,
    packageEvents: 0,
    minutes: 12,
  });
  assert.deepEqual(f.record(counters(6, 2), 30 * 60_000), {
    coreEvents: 2,
    packageEvents: 1,
    minutes: 42,
  });
  // Recording the same reading again, as the background sample does, changes nothing.
  assert.deepEqual(f.record(counters(6, 2), 0), { coreEvents: 2, packageEvents: 1, minutes: 42 });
  // An hour after the first events, only the later ones remain.
  assert.deepEqual(f.record(counters(6, 2), 31 * 60_000), {
    coreEvents: 0,
    packageEvents: 1,
    minutes: 60,
  });
  assert.deepEqual(f.record(counters(6, 2), 60 * 60_000), {
    coreEvents: 0,
    packageEvents: 0,
    minutes: 60,
  });
  // A reboot starts the count again.
  assert.deepEqual(f.record(counters(0, 0)), { coreEvents: 0, packageEvents: 0, minutes: 0 });
  // Without a package counter the recent count has none either.
  const g = throttleFixture();
  g.record({ 'core 0/0': 0 });
  assert.deepEqual(g.record({ 'core 0/0': 3 }), { coreEvents: 3, packageEvents: null, minutes: 1 });
});

test('CPU alerts need five readings in a row at 95% and recover after two at 80% or less', () => {
  assert.deepEqual([CPU_WARN_PERCENT, CPU_WARN_SAMPLES, CPU_RECOVER_PERCENT], [95, 5, 80]);
  const watch = new CpuWatch();
  let at = Date.now();
  const observe = (cpuPercent, delta = 60_000) => {
    at += delta;
    return watch.observe(snapshot({ capturedAt: new Date(at), cpuPercent }));
  };
  for (let i = 0; i < 4; i++) assert.equal(observe(99), null, `reading ${i + 1} of five`);
  assert.equal(observe(94.9), null, 'a reading under 95% breaks the streak');
  for (let i = 0; i < 4; i++) assert.equal(observe(100), null);
  assert.equal(observe(null), null, 'an unreadable CPU breaks the streak');
  for (let i = 0; i < 4; i++) assert.equal(observe(100), null);
  assert.equal(observe(100, 151_000), null, 'a gap of over 150 seconds starts a new streak');
  for (let i = 0; i < 3; i++) assert.equal(observe(97), null);
  assert.equal(observe(95), 'hot');
  assert.equal(observe(95), 'hot', 'failed delivery leaves the transition eligible');
  watch.confirm('hot');
  assert.equal(observe(100), null, 'a confirmed warning does not repeat');
  assert.equal(observe(85), null, 'between the levels is neither warning nor recovery');
  assert.equal(observe(80), null);
  assert.equal(observe(70), 'recovered', 'two readings at 80% or less');
  watch.confirm('recovered');
  assert.equal(watch.active, false);
});

test('critical memory warns under 256 MiB available in two readings and recovers above 512 MiB', () => {
  const MIB = 1024 ** 2;
  assert.deepEqual([MEMORY_CRITICAL_BYTES, MEMORY_CRITICAL_RECOVER_BYTES], [256 * MIB, 512 * MIB]);
  const watch = new MemoryCriticalWatch();
  let at = Date.now();
  const total = 7759 * MIB;
  const observe = (availableMib, delta = 60_000) => {
    at += delta;
    const memory =
      availableMib === null
        ? null
        : {
            total,
            used: total - availableMib * MIB,
            available: availableMib * MIB,
            percent: 100 - (100 * availableMib * MIB) / total,
          };
    return watch.observe(snapshot({ capturedAt: new Date(at), memory }));
  };
  assert.equal(observe(200), null);
  assert.equal(observe(256), null, 'exactly 256 MiB is not under it');
  assert.equal(observe(250), null);
  assert.equal(observe(null), null, 'an unreadable meminfo breaks the streak');
  assert.equal(observe(250), null);
  assert.equal(observe(120), 'hot');
  watch.confirm('hot');
  assert.equal(observe(400), null, 'between the levels is neither');
  assert.equal(observe(512), null, 'exactly 512 MiB is not above it');
  assert.equal(observe(600), null);
  assert.equal(observe(900), 'recovered');
  watch.confirm('recovered');
  assert.equal(watch.active, false);
});
