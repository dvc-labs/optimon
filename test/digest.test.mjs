import test from 'node:test';
import assert from 'node:assert/strict';
import { TelemetryStore } from '../dist/telemetry.js';
import {
  digestDueAt,
  digestWeekKey,
  digestWindow,
  isDigestWindow,
  isoWeek,
  lastWeekWindow,
  nextDigestAt,
  queryDigest,
  weekStart,
  BASELINE_WEEKS,
  LOAD_CPU_PERCENT,
  LOAD_MIN_READINGS,
} from '../dist/digest.js';
import { digestEmbed } from '../dist/embeds.js';
import { config, digestWeek, weeklyDigest } from './fixtures.mjs';
import { assertDiscordEmbed, field, plain } from './discord-limits.mjs';

// The bot container runs with TZ=Europe/Brussels; the digest follows its local clock.
process.env.TZ = 'Europe/Brussels';
const MINUTE = 60_000;
const HOUR = 3600_000;
const DAY = 86400_000;
const z = (iso) => Date.parse(iso);

test('the weekly digest falls due on Monday at 09:00 local time, across both daylight saving changes', () => {
  assert.equal(new Date(z('2026-07-01T00:00:00Z')).getTimezoneOffset(), -120, 'summer time');
  assert.equal(new Date(z('2026-12-01T00:00:00Z')).getTimezoneOffset(), -60, 'winter time');
  // Autumn: the clocks went back on Sunday 25 October 2026, so that week has 169 hours.
  const autumnDue = z('2026-10-26T08:00:00Z'); // 09:00 CET
  assert.equal(digestDueAt(autumnDue), autumnDue);
  assert.equal(digestDueAt(autumnDue + 20 * HOUR), autumnDue);
  assert.equal(digestDueAt(autumnDue - 1), z('2026-10-19T07:00:00Z'), 'the Monday before, CEST');
  assert.equal(nextDigestAt(z('2026-10-19T07:00:00Z')), autumnDue);
  assert.equal(nextDigestAt(autumnDue - 1), autumnDue);
  const autumn = digestWindow(weekStart(autumnDue));
  assert.equal(autumn.to, z('2026-10-25T23:00:00Z'), 'Monday 26 October, 00:00 CET');
  assert.equal(autumn.from, z('2026-10-18T22:00:00Z'), 'Monday 19 October, 00:00 CEST');
  assert.equal(autumn.to - autumn.from, 169 * HOUR);
  assert.equal(digestWeekKey(autumn), '2026-10-19');
  // A Sunday evening still belongs to the week that started on the Monday before.
  assert.equal(weekStart(z('2026-10-25T22:59:59Z')), autumn.from);
  // Spring: the clocks go forward on Sunday 28 March 2027, so that week has 167 hours.
  const springDue = z('2027-03-29T07:00:00Z'); // 09:00 CEST
  assert.equal(digestDueAt(springDue), springDue);
  assert.equal(nextDigestAt(z('2027-03-22T08:00:00Z')), springDue);
  const spring = digestWindow(weekStart(springDue));
  assert.deepEqual(spring, {
    baselineFrom: z('2027-02-21T23:00:00Z'),
    previousFrom: z('2027-03-14T23:00:00Z'),
    from: z('2027-03-21T23:00:00Z'),
    to: z('2027-03-28T22:00:00Z'),
  });
  assert.equal(spring.to - spring.from, 167 * HOUR);
  assert.equal(isDigestWindow(spring), true);
  assert.equal(isDigestWindow(autumn), true);
  assert.deepEqual(lastWeekWindow(springDue), spring);
});

test('digest weeks carry their ISO week number, also around the turn of the year', () => {
  for (const [day, year, week] of [
    ['2026-10-19', 2026, 43],
    ['2026-12-21', 2026, 52],
    ['2026-12-28', 2026, 53],
    ['2027-01-04', 2027, 1],
    ['2024-12-30', 2025, 1],
    ['2021-01-04', 2021, 1],
    ['2020-12-28', 2020, 53],
  ]) {
    const monday = new Date(`${day}T00:00:00`).getTime();
    assert.deepEqual(isoWeek(monday), { year, week }, day);
    assert.deepEqual(isoWeek(monday + 6 * DAY + 23 * HOUR), { year, week }, `${day} Sunday`);
  }
});

test('only windows made for the digest reach the worker', () => {
  const window = digestWindow(weekStart(z('2026-12-28T08:00:00Z')));
  assert.equal(isDigestWindow(window), true);
  for (const bad of [
    null,
    {},
    { ...window, to: undefined },
    { ...window, from: window.to, to: window.from },
    { ...window, to: window.to + 0.5 },
    { ...window, to: window.from + 30 * DAY },
    { ...window, baselineFrom: window.previousFrom },
    { ...window, to: -1 },
  ])
    assert.equal(isDigestWindow(bad), false, JSON.stringify(bad));
  assert.throws(() => queryDigest(null, { ...window, from: window.to }), {
    name: 'UnsupportedHistoryWindow',
  });
});

/** An archive with a full current week, half a previous week and some hard work in each. */
async function archive(t, window) {
  const store = await TelemetryStore.open(':memory:');
  t.after(() => store.close());
  // The alert log began well before both weeks.
  store.beginRun('0.0.1', window.previousFrom - DAY);
  const points = [];
  // Previous week: every minute for three and a half days, then nothing until this week.
  for (let at = window.previousFrom; at < window.previousFrom + 3.5 * DAY; at += MINUTE)
    points.push({ at, cpu: 5, memory: 30, temperature: 38 });
  // The four weeks before hold the baseline: 30 readings at high load.
  for (let i = 0; i < 30; i++)
    points.push({
      at: window.baselineFrom + DAY + i * MINUTE,
      cpu: 85,
      memory: 30,
      temperature: 66,
    });
  // This week: every minute; twenty readings at high load and five at high load without a sensor.
  let index = 0;
  for (let at = window.from; at < window.to; at += MINUTE, index++) {
    const busy = index >= 600 && index < 620;
    const blind = index >= 700 && index < 705;
    points.push({
      at,
      cpu: busy ? 90 : blind ? 95 : 10,
      memory: 40,
      temperature: blind ? null : busy ? 70 : 40,
      memoryStall: 0.5,
    });
  }
  store.recordMetrics(points);
  store.recordAlert('thermal', 'hot', window.from + HOUR);
  store.recordAlert('thermal', 'recovered', window.from + 2 * HOUR);
  store.recordAlert('memory', 'hot', window.from + 3 * HOUR);
  store.recordAlert('throttle', 'hot', window.previousFrom + HOUR);
  // After the week: not this digest's business.
  store.recordAlert('disk', 'hot', window.to + HOUR);
  return { store, points };
}

test('the digest compares two calendar weeks, with coverage, warnings and temperature under load', async (t) => {
  const window = digestWindow(weekStart(z('2026-10-26T08:00:00Z')));
  const { store, points } = await archive(t, window);
  const digest = queryDigest(store.db, window, window.to + 9 * HOUR);
  const inWeek = points.filter((p) => p.at >= window.from && p.at < window.to);
  const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
  assert.equal(digest.current.summary.count, 169 * 60);
  assert.equal(digest.current.summary.cpu.mean, mean(inWeek.map((p) => p.cpu)));
  assert.equal(digest.current.summary.cpu.max, 95);
  assert.equal(digest.current.summary.temperature.count, inWeek.length - 5);
  assert.equal(digest.current.summary.temperature.max, 70);
  assert.equal(digest.current.summary.memoryStall.mean, 0.5);
  assert.equal(digest.current.summary.cpu.graph.length, 24);
  assert.equal(digest.previous.summary.count, 3.5 * 24 * 60);
  assert.equal(digest.previous.summary.memoryStall, null, 'not archived then: none, never zero');
  // Coverage: every minute this week; the previous week stops half way.
  assert.equal(digest.current.coverage.coveragePercent, 100);
  assert.equal(digest.current.coverage.gapCount, 0);
  assert.equal(digest.current.coverage.observedMs, 169 * HOUR);
  assert.equal(digest.previous.coverage.gapCount, 1);
  assert.equal(
    digest.previous.coverage.missingMs,
    window.from - (window.previousFrom + 3.5 * DAY - MINUTE) - 90_000,
  );
  // Warnings that went out in each week; recoveries and later warnings are not counted.
  assert.deepEqual(digest.current.warnings, {
    thermal: 1,
    throttle: 0,
    cpu: 0,
    memoryCritical: 0,
    memory: 1,
    disk: 0,
  });
  assert.deepEqual(digest.previous.warnings, {
    thermal: 0,
    throttle: 1,
    cpu: 0,
    memoryCritical: 0,
    memory: 0,
    disk: 0,
  });
  assert.equal(digest.alertsSince, window.previousFrom - DAY);
  // Under load: only readings at 80% CPU or more that have a temperature.
  assert.equal(LOAD_CPU_PERCENT, 80);
  assert.equal(BASELINE_WEEKS, 4, 'the embed says "the four weeks before"');
  assert.deepEqual(digest.underLoad.current, { count: 20, temperature: 70, peak: 70, cpu: 90 });
  assert.deepEqual(digest.underLoad.baseline, { count: 30, temperature: 66, peak: 66, cpu: 85 });
  assert.equal(JSON.stringify(digest).includes('actorId'), false);

  const embed = assertDiscordEmbed(
    digestEmbed(digest, config({ DASHBOARD_PUBLIC_URL: 'https://dashboard.test' })),
    'digest',
  );
  assert.equal(embed.title, 'Weekly digest · week 43, 2026');
  assert.equal(embed.timestamp, new Date(window.to + 9 * HOUR).toISOString());
  assert.match(
    embed.description,
    new RegExp(
      `^\\*\\*optiplex\\*\\* from <t:${window.from / 1000}:D> to <t:${window.to / 1000 - 1}:D>, against the week before\\.`,
    ),
  );
  assert.match(plain(field(embed, 'CPU')), /^`[▁-█·]{24}`\nThis week: average \*\*10\.\d%\*\*/);
  assert.match(
    plain(field(embed, 'CPU')),
    /\nWeek before: average 5\.0% · peak 5\.0% · Δ average \+5\.\d percentage points$/,
  );
  assert.match(
    plain(field(embed, 'Hottest CPU sensor')),
    /This week: average \*\*40\.\d °C\*\* · peak \*\*70\.0 °C\*\*/,
  );
  assert.equal(
    plain(field(embed, 'Monitoring coverage')).split('\n')[0],
    'This week: **100%** of 7 d 1 h observed · nothing missing · 0 gaps longer than 3.5 minutes · 10,140 readings',
  );
  assert.match(field(embed, 'Monitoring coverage'), /\nWeek before: \*\*5\d\.\d%\*\* of /);
  assert.equal(
    field(embed, 'Alerts'),
    [
      'This week: 2 warnings · CPU temperature 1 · memory 1',
      'Week before: 1 warning · CPU throttling 1',
      'Warnings posted in the report channel; recoveries are not counted.',
    ].join('\n'),
  );
  assert.equal(
    plain(field(embed, 'Cooling under load')),
    [
      'Hottest CPU sensor at 80.0% CPU or more: **70.0 °C** on average this week (20 readings, CPU 90.0% on average), against 66.0 °C in the four weeks before (30 readings, CPU 85.0% on average): Δ +4.0 °C.',
      'A rise at a similar load can point to dust or a tiring fan; the room temperature matters too.',
    ].join('\n'),
  );
  assert.equal(field(embed, 'Dashboard'), '[Live readings and history](https://dashboard.test/)');
});

test('a quiet week says there was not enough load, and an empty archive says so plainly', async (t) => {
  const store = await TelemetryStore.open(':memory:');
  t.after(() => store.close());
  const window = digestWindow(weekStart(z('2026-12-28T08:00:00Z')));
  const empty = queryDigest(store.db, window, window.to);
  assert.equal(empty.current.summary.count, 0);
  assert.equal(empty.current.coverage.observedFrom, null);
  assert.equal(empty.current.warnings, null, 'no alert log yet: not recorded, not zero');
  assert.equal(empty.alertsSince, null);
  const embed = assertDiscordEmbed(digestEmbed(empty, config()), 'empty digest');
  assert.equal(field(embed, 'CPU'), 'This week: no readings\nWeek before: no readings');
  assert.equal(
    field(embed, 'Memory stall · some task waiting'),
    'No memory stall readings in either week. Readings from before it was archived have none.',
  );
  assert.equal(
    field(embed, 'Monitoring coverage'),
    'This week: no archived readings\nWeek before: no archived readings',
  );
  assert.match(field(embed, 'Alerts'), /^This week: not recorded\nWeek before: not recorded\n/);
  assert.equal(
    plain(field(embed, 'Cooling under load')),
    `Not enough load to compare: 0 readings at 80.0% CPU or more this week and 0 readings in the four weeks before; each needs at least ${LOAD_MIN_READINGS}.`,
  );
  assert.ok(!embed.fields.some((item) => item.name === 'Dashboard'));
  // The alert log began during this week: the week before was not recorded, this one partly.
  store.beginRun('0.0.1', window.from + DAY);
  const recent = digestEmbed(queryDigest(store.db, window, window.to), config()).toJSON();
  const since = Math.floor((window.from + DAY) / 1000);
  assert.equal(
    field(recent, 'Alerts').split('\n').slice(0, 2).join('\n'),
    `This week: no warnings (recorded since <t:${since}:f>)\nWeek before: not recorded; the log is complete since <t:${since}:f>`,
  );
  // A burst past the 500-entry bound drops warnings: the counts are partial, never silently short.
  for (let i = 0; i <= 500; i++) store.recordAlert('thermal', 'hot', window.from + 2 * DAY + i);
  const burst = queryDigest(store.db, window, window.to);
  assert.equal(burst.alertsSince, window.from + 2 * DAY + 1);
  assert.equal(burst.current.warnings.thermal, 500);
  assert.equal(burst.previous.warnings, null);
  const burstSince = Math.floor((window.from + 2 * DAY + 1) / 1000);
  assert.ok(
    field(digestEmbed(burst, config()).toJSON(), 'Alerts')
      .split('\n')[0]
      .endsWith(`(recorded since <t:${burstSince}:f>)`),
  );
});

test('the digest stays within Discord limits in its largest form', () => {
  const metric = { count: 999999999, min: 0, mean: 99.9, max: 150, graph: '█'.repeat(24) };
  const summary = {
    count: 999999999,
    firstAt: 0,
    lastAt: 0,
    cpu: { ...metric },
    memory: { ...metric },
    temperature: { ...metric },
    memoryStall: { ...metric },
  };
  const warnings = {
    thermal: Number.MAX_SAFE_INTEGER,
    throttle: Number.MAX_SAFE_INTEGER,
    memory: Number.MAX_SAFE_INTEGER,
    disk: Number.MAX_SAFE_INTEGER,
  };
  const base = weeklyDigest();
  const week = (from, to) =>
    digestWeek(from, to, {
      summary,
      warnings,
      coverage: {
        ...digestWeek(from, to).coverage,
        observedFrom: from + 1000,
        coveragePercent: 0.1,
        gapCount: Number.MAX_SAFE_INTEGER,
        missingMs: to - from - 1,
      },
    });
  const load = { count: 999999999, temperature: 149.9, peak: 150, cpu: 99.9 };
  const digest = weeklyDigest({
    current: week(base.window.from, base.window.to),
    previous: week(base.window.previousFrom, base.window.from),
    alertsSince: base.window.from + 1,
    underLoad: { current: load, baseline: { ...load, temperature: -30 } },
  });
  const cfg = config({ HOST_NAME: 'h'.repeat(64), DASHBOARD_PUBLIC_URL: 'https://dashboard.test' });
  const embed = assertDiscordEmbed(digestEmbed(digest, cfg), 'largest digest');
  assert.equal(embed.fields.length, 8);
});
