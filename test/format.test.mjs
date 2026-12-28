import test from 'node:test';
import assert from 'node:assert/strict';
import {
  everyMinutes,
  formatCount,
  formatDelta,
  formatLoad,
  formatPercent,
  formatSize,
  formatSpan,
  formatTemperature,
  MINUS,
  NBSP,
  plural,
  when,
} from '../dist/format.js';
import { sensorName, shortSensorName, unavailableLabels } from '../dist/glossary.js';

test('counts use en-GB thousands separators and singular or plural nouns', () => {
  assert.equal(formatCount(24944), '24,944');
  assert.equal(formatCount(525600), '525,600');
  assert.equal(plural(1, 'gap'), '1 gap');
  assert.equal(plural(0, 'gap'), '0 gaps');
  assert.equal(plural(2, 'gap'), '2 gaps');
  assert.equal(plural(24944, 'reading'), '24,944 readings');
  assert.equal(plural(1, 'logical CPU'), '1 logical CPU');
  assert.equal(everyMinutes(1), 'every minute');
  assert.equal(everyMinutes(60), 'every 60 minutes');
});

test('percentages drop the decimal only when the rounded value is 0 or 100', () => {
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(100), '100%');
  assert.equal(formatPercent(16.54), '16.5%');
  assert.equal(formatPercent(12.5), '12.5%');
  // The rule looks at the one-decimal text, as the dashboard does, not at the raw value.
  assert.equal(formatPercent(0.04), '0%', 'never "0.0%" beside a plain "0%"');
  assert.equal(formatPercent(0.05), '0.1%');
  assert.equal(formatPercent(99.94), '99.9%');
  assert.equal(formatPercent(99.95), '100%');
  assert.equal(formatPercent(99.96), '100%', 'never "100.0%" beside a plain "100%"');
  assert.equal(formatPercent(-0.04), '0%', 'never a negative zero');
  // Thresholds keep their decimal in sentences: "90.0%", like "80.0 °C".
  assert.equal(formatPercent(90), '90.0%');
});

test('temperatures, loads, deltas and sizes follow the shared dashboard conventions', () => {
  assert.equal(formatTemperature(45), `45.0${NBSP}°C`);
  assert.equal(formatTemperature(-3.25), `${MINUS}3.3${NBSP}°C`);
  assert.equal(formatLoad(0.1), '0.10');
  assert.equal(formatLoad(12.345), '12.35');
  assert.equal(formatDelta(3), '+3.0');
  assert.equal(formatDelta(-3), `${MINUS}3.0`);
  assert.equal(formatDelta(-0.01), '0.0', 'never a negative zero');
  assert.equal(formatDelta(0), '0.0');
  assert.equal(formatSize(0), `0${NBSP}MiB`);
  assert.equal(formatSize(512 * 1024 ** 2), `512${NBSP}MiB`);
  assert.equal(formatSize(1000 * 1024 ** 2), `1,000${NBSP}MiB`);
  assert.equal(formatSize(1023.4 * 1024 ** 2), `1,023${NBSP}MiB`);
  // GiB starts where the whole MiB would round to 1,024.
  assert.equal(formatSize(1023.5 * 1024 ** 2), `1.0${NBSP}GiB`, 'never "1,024 MiB"');
  assert.equal(formatSize(1023.9 * 1024 ** 2), `1.0${NBSP}GiB`);
  assert.equal(formatSize(7.58 * 1024 ** 3), `7.6${NBSP}GiB`);
  assert.equal(formatSize(1500 * 1024 ** 3), `1,500.0${NBSP}GiB`);
});

test('spans match the dashboard and name empty and sub-minute spans in words', () => {
  assert.equal(formatSpan(0), 'none');
  assert.equal(formatSpan(30_000), 'under a minute');
  assert.equal(formatSpan(59_000), 'under a minute');
  assert.equal(formatSpan(4 * 60_000), `4${NBSP}min`);
  // One rounding, straight to minutes, as on the dashboard: rounding to seconds first made
  // 4 min 29.5 s read "5 min".
  assert.equal(formatSpan(4 * 60_000 + 29_500), `4${NBSP}min`);
  assert.equal(formatSpan(89_500), `1${NBSP}min`);
  assert.equal(formatSpan(3 * 3600_000), `3${NBSP}h 0${NBSP}min`);
  assert.equal(formatSpan(90000 * 1000), `1${NBSP}d 1${NBSP}h`);
  // The live 7-day window from the review: Discord printed "5d 18h 54m", the dashboard "5 d 18 h".
  assert.equal(formatSpan(500047360), `5${NBSP}d 18${NBSP}h`);
  // Days are not grouped, as on the dashboard: "1000 d", not "1,000 d".
  assert.equal(formatSpan((1000 * 24 + 5) * 3600_000), `1000${NBSP}d 5${NBSP}h`);
  assert.equal(formatSpan(Number.NaN), 'none');
  assert.equal(when(1_700_000_000_000), '<t:1700000000:f> (<t:1700000000:R>)');
});

test('sensor and collector names match what Discord and the dashboard show', () => {
  assert.equal(sensorName('Package id 0'), 'CPU package');
  assert.equal(sensorName('Package id 1'), 'CPU package 1');
  assert.equal(sensorName('Core 3'), 'Core 3');
  assert.equal(shortSensorName('Package id 0'), 'Package');
  assert.equal(shortSensorName('Package id 1'), 'Package 1');
  assert.deepEqual(
    unavailableLabels(['CPU usage', 'Memory breakdown', 'Host boot/process counters', 'Other']),
    ['CPU', 'Memory detail', 'Host boot time and runnable tasks', 'Other'],
  );
});
