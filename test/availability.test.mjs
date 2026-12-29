import test from 'node:test';
import assert from 'node:assert/strict';
import { TelemetryStore } from '../dist/telemetry.js';
import {
  coverageBetween,
  dailyCoverage,
  queryAvailability,
  COVERAGE_GRACE_MS,
  GAP_THRESHOLD_MS,
} from '../dist/availability.js';
import { CALENDAR_DAYS } from '../dist/dashboard-data.js';
import { outagesEmbed, statsEmbed, uptimeEmbed } from '../dist/embeds.js';
import { VERSION } from '../dist/version.js';
import { config, snapshot } from './fixtures.mjs';

// The bot container runs with TZ=Europe/Brussels; the coverage calendar follows its local days.
process.env.TZ = 'Europe/Brussels';

const MINUTE = 60_000;
const HOUR = 3600_000;
const DAY = 86400_000;
const now = Date.parse('2026-10-26T12:00:00Z');
/** Local midnight at the start of the day of `ms`, `days` days later. */
function midnight(ms, days = 0) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + days);
  return date.getTime();
}
/** One reading a minute over [from, to], except inside the given [start, end) gaps. */
function cadence(from, to, gaps = [], spacing = MINUTE) {
  const times = [];
  for (let at = from; at <= to; at += spacing)
    if (!gaps.some(([start, end]) => at > start && at < end)) times.push(at);
  return times;
}
async function archive(t, times = []) {
  const store = await TelemetryStore.open(':memory:');
  t.after(() => store.close());
  store.recordMetrics(times.map((at) => ({ at, cpu: 5, memory: 10, temperature: 31 })));
  return store;
}

test('regular cadence stays fully covered across minute phases, drift and query times', async (t) => {
  const start = now - 7 * DAY;
  for (const spacing of [60_000, 61_000, 61_500, 62_000]) {
    for (const phase of [0, 29_999, 59_999]) {
      const times = [];
      for (let at = start + phase; at <= now; at += spacing) times.push(at);
      const store = await archive(t, times);
      // Exercise a young archive too: a minute-boundary phase error is much larger there.
      for (const queryAt of [
        times[3],
        times[3] + spacing - 1,
        times.at(-1),
        times.at(-1) + spacing - 1,
      ]) {
        for (const window of queryAvailability(store.db, queryAt).windows) {
          assert.equal(window.coveragePercent, 100, `${spacing} ms cadence, ${phase} ms phase`);
          assert.equal(window.gapCount, 0);
          assert.equal(window.missingMs, 0);
        }
      }
    }
  }
});

test('an empty archive has unknown coverage, not invented zero availability or an outage', async (t) => {
  const store = await archive(t);
  const result = queryAvailability(store.db, now);
  assert.equal(result.firstAt, null);
  assert.equal(result.lastAt, null);
  for (const window of result.windows) {
    assert.equal(window.coveragePercent, null);
    assert.equal(window.observedMs, 0);
    assert.equal(window.coveredMs, 0);
    assert.equal(window.missingMs, 0);
    assert.equal(window.gapCount, 0);
    assert.deepEqual(window.recentGaps, []);
  }
});

test('coverage starts at first observation, handles overlapping sample allowances and ignores future readings', async (t) => {
  const store = await archive(t, [now - 2 * MINUTE, now - 2 * MINUTE + 1000, now, now + MINUTE]);
  const result = queryAvailability(store.db, now);
  assert.equal(result.lastAt, now);
  for (const window of result.windows) {
    assert.equal(window.observedFrom, now - 2 * MINUTE);
    assert.equal(window.observedMs, 2 * MINUTE);
    assert.equal(window.coveredMs, COVERAGE_GRACE_MS + 1000);
    assert.equal(window.missingMs, 2 * MINUTE - COVERAGE_GRACE_MS - 1000);
    assert.equal(window.coveragePercent, 75.8);
    assert.equal(
      window.gapCount,
      0,
      'short missed samples affect coverage but are not extended gaps',
    );
  }
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(store.lastMetricAt(now), now);
});

test('a long gap crossing a window edge is clipped and uses its preceding real sample', async (t) => {
  const store = await archive(t, [now - 8 * DAY, now - 2 * DAY, now]);
  const result = queryAvailability(store.db, now);
  const week = result.windows[0];
  assert.equal(week.gapCount, 2);
  assert.equal(week.missingMs, 7 * DAY - COVERAGE_GRACE_MS);
  assert.equal(week.observedMs, 7 * DAY);
  assert.equal(week.coveredMs, COVERAGE_GRACE_MS);
  assert.equal(week.recentGaps[1].lastSeenAt, now - 8 * DAY);
  assert.equal(week.recentGaps[1].durationMs, 5 * DAY);
  assert.equal(week.recentGaps[0].resumedAt, now);
  assert.equal(result.windows[1].observedFrom, now - 8 * DAY);
});

test('the ongoing tail reduces coverage after the allowance but is listed only past the extended-gap threshold', async (t) => {
  const store = await archive(t, [now - GAP_THRESHOLD_MS]);
  const before = queryAvailability(store.db, now).windows[0];
  assert.equal(before.gapCount, 0);
  assert.equal(before.missingMs, GAP_THRESHOLD_MS - COVERAGE_GRACE_MS);
  const window = queryAvailability(store.db, now + 1).windows[0];
  assert.equal(window.gapCount, 1);
  assert.equal(window.recentGaps[0].resumedAt, null);
  assert.equal(window.missingMs, GAP_THRESHOLD_MS + 1 - COVERAGE_GRACE_MS);
});

test('first observation has no invented elapsed interval and a late next reading cannot extend the allowance', async (t) => {
  const store = await archive(t, [now, now + DAY]);
  const first = queryAvailability(store.db, now).windows[0];
  assert.equal(first.observedMs, 0);
  assert.equal(first.coveragePercent, null);
  assert.match(outagesEmbed(first).toJSON().fields[0].value, /waiting for elapsed monitoring time/);
  const timely = queryAvailability(store.db, now + COVERAGE_GRACE_MS).windows[0];
  assert.equal(timely.coveragePercent, 100);
  assert.equal(timely.missingMs, 0);
  const late = queryAvailability(store.db, now + COVERAGE_GRACE_MS + 1).windows[0];
  assert.equal(late.coveredMs, COVERAGE_GRACE_MS);
  assert.equal(late.missingMs, 1);
  assert.equal(late.recentGaps.length, 0);
});

test('one-hour and six-hour interruptions in a week lower time coverage by their missing duration', async (t) => {
  const start = now - 7 * DAY;
  const gapStart = start + DAY;
  for (const [hours, expectedPercent] of [
    [1, 99.4],
    [6, 96.4],
  ]) {
    const gapEnd = gapStart + hours * 3600_000;
    const times = [];
    for (let at = start; at <= now; at += MINUTE)
      if (at <= gapStart || at >= gapEnd) times.push(at);
    const store = await archive(t, times);
    const week = queryAvailability(store.db, now).windows[0];
    const missing = hours * 3600_000 - COVERAGE_GRACE_MS;
    assert.equal(week.coveragePercent, expectedPercent);
    assert.equal(week.observedMs, 7 * DAY);
    assert.equal(week.missingMs, missing);
    assert.equal(week.coveredMs + week.missingMs, week.observedMs);
    assert.equal(week.gapCount, 1);
    assert.deepEqual(week.recentGaps, [
      { lastSeenAt: gapStart, resumedAt: gapEnd, durationMs: missing },
    ]);
    const description = outagesEmbed(week).toJSON().fields[0].value;
    assert.match(
      description,
      new RegExp(`^\\*\\*${expectedPercent}%\\*\\* of 7\u00a0d 0\u00a0h observed`),
    );
    assert.doesNotMatch(description, /minute buckets|\d+\/\d+/);
  }
});

test('an observation before a window can cover its leading edge; an expired one leaves the whole window missing', async (t) => {
  const start = now - 7 * DAY;
  const near = await archive(t, [start - 30_000]);
  const partlyCovered = queryAvailability(near.db, now).windows[0];
  assert.equal(partlyCovered.coveredMs, COVERAGE_GRACE_MS - 30_000);
  assert.equal(partlyCovered.missingMs, 7 * DAY - partlyCovered.coveredMs);
  const old = await archive(t, [start - DAY]);
  const uncovered = queryAvailability(old.db, now).windows[0];
  assert.equal(uncovered.coveredMs, 0);
  assert.equal(uncovered.coveragePercent, 0);
  assert.equal(uncovered.missingMs, 7 * DAY);
  assert.equal(uncovered.recentGaps[0].durationMs, uncovered.missingMs);
});

test('recent gaps are bounded and availability does not publish the command audit', async (t) => {
  const store = await archive(
    t,
    Array.from({ length: 20 }, (_, i) => now - i * 10 * MINUTE),
  );
  store.startCommand({
    id: 'secret',
    command: 'about',
    actorId: 'private-actor',
    guildId: 'private-guild',
    channelId: null,
    startedAt: now,
  });
  const availability = queryAvailability(store.db, now);
  assert.equal(availability.windows[0].gapCount, 19);
  assert.equal(availability.windows[0].recentGaps.length, 5);
  assert.ok(!JSON.stringify(availability).includes('private-actor'));
  assert.match(outagesEmbed(availability.windows[0]).toJSON().description, /no cause is inferred/);
  const uptime = uptimeEmbed(snapshot(), config(), availability).toJSON();
  assert.match(uptime.description, /not proven host uptime/);
  assert.match(
    uptime.fields.find((field) => field.name === 'Monitoring coverage · 7 days').value,
    /· 19 gaps longer than/,
  );
});

test('the calendar has 90 local days ending today, each with the window rules of the 7/30-day figures', async (t) => {
  const from = now - 20 * DAY;
  // A four-hour gap across midnight, a 30-minute one and an ongoing tail of a few minutes.
  const crossing = midnight(now, -5) - 2 * HOUR;
  const gaps = [
    [crossing, crossing + 4 * HOUR],
    [now - 3 * DAY, now - 3 * DAY + 30 * MINUTE],
  ];
  const store = await archive(t, cadence(from, now - 5 * MINUTE, gaps));
  const result = queryAvailability(store.db, now);
  const days = result.daily;
  assert.equal(days.length, CALENDAR_DAYS);
  assert.equal(days.at(-1).day, '2026-10-26');
  assert.equal(days[0].day, '2026-07-29');
  // Every day is a coverage window of its own, ending at the next local midnight or now.
  const firstAt = result.firstAt;
  days.forEach((entry, index) => {
    const start = midnight(now, index - (CALENDAR_DAYS - 1));
    const end = Math.min(midnight(start, 1), now);
    assert.equal(
      entry.coveragePercent,
      coverageBetween(store.db, start, end, firstAt).coveragePercent,
      entry.day,
    );
  });
  // The gap across midnight is split: each side loses its own part, the 90 s allowance once.
  const before = days.at(-7);
  const after = days.at(-6);
  assert.equal(before.day, '2026-10-20');
  assert.equal(before.coveragePercent, Math.round(((22 * HOUR + 90_000) / DAY) * 1000) / 10);
  assert.equal(after.coveragePercent, Math.round(((22 * HOUR) / DAY) * 1000) / 10);
  // Today counts until now, and the tail after the allowance is missing.
  const today = now - midnight(now);
  assert.equal(
    days.at(-1).coveragePercent,
    Math.round(((today - 5 * MINUTE + 90_000) / today) * 1000) / 10,
  );
  // Days before the first reading are unknown, never 0; the first day counts from that reading.
  const first = days.findIndex((entry) => entry.coveragePercent !== null);
  assert.equal(days[first].day, '2026-10-06');
  assert.ok(days.slice(0, first).every((entry) => entry.coveragePercent === null));
  assert.equal(days[first].coveragePercent, 100);
  assert.ok(!JSON.stringify(days).includes('private'));
});

test('a day without readings after the archive began is 0%, and an empty archive is unknown throughout', async (t) => {
  const empty = await archive(t);
  const unknown = queryAvailability(empty.db, now).daily;
  assert.equal(unknown.length, CALENDAR_DAYS);
  assert.ok(unknown.every((entry) => entry.coveragePercent === null));
  // Off for two whole days: they are observed and empty, not unknown.
  const store = await archive(t, cadence(now - 10 * DAY, now, [[now - 6 * DAY, now - 3 * DAY]]));
  const days = queryAvailability(store.db, now).daily;
  const byDay = Object.fromEntries(days.map((entry) => [entry.day, entry.coveragePercent]));
  assert.equal(byDay['2026-10-21'], 0);
  assert.equal(byDay['2026-10-22'], 0);
  assert.equal(byDay['2026-10-15'], null);
  assert.equal(byDay['2026-10-16'], 100);
  // Readings from the future are ignored, as in the windows.
  store.recordMetrics([{ at: now + DAY, cpu: 5, memory: 10, temperature: 31 }]);
  assert.deepEqual(queryAvailability(store.db, now).daily, days);
});

test('calendar days follow the local clock across daylight saving: 25 and 23 hours long', async (t) => {
  // Autumn: 25 October 2026 has 25 hours in Brussels; an hour without readings is 1/25 of it.
  const autumn = midnight(Date.parse('2026-10-25T12:00:00Z'));
  assert.equal(midnight(autumn, 1) - autumn, 25 * HOUR);
  const autumnNow = midnight(autumn, 2) + 12 * HOUR;
  const store = await archive(
    t,
    cadence(autumn - DAY, autumnNow, [[autumn + 10 * HOUR, autumn + 11 * HOUR]]),
  );
  const days = dailyCoverage(store.db, autumnNow, autumn - DAY, 4);
  assert.deepEqual(
    days.map((entry) => entry.day),
    ['2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27'],
  );
  assert.equal(
    days[1].coveragePercent,
    Math.round(((24 * HOUR + 90_000) / (25 * HOUR)) * 1000) / 10,
  );
  assert.equal(days[2].coveragePercent, 100);
  // Spring: 29 March 2026 has 23 hours; with readings all day it is fully covered.
  const spring = midnight(Date.parse('2026-03-29T12:00:00Z'));
  assert.equal(midnight(spring, 1) - spring, 23 * HOUR);
  const springNow = midnight(spring, 1) + 12 * HOUR;
  const march = await archive(t, cadence(spring - DAY, springNow));
  const springDays = dailyCoverage(march.db, springNow, spring - DAY, 3);
  assert.deepEqual(
    springDays.map((entry) => [entry.day, entry.coveragePercent]),
    [
      ['2026-03-28', 100],
      ['2026-03-29', 100],
      ['2026-03-30', 100],
    ],
  );
});

test('startup notices distinguish first start, monitor restart and a boot during an observed gap', () => {
  const reading = snapshot({ capturedAt: new Date(now) });
  const first = statsEmbed(reading, config(), true, {
    previousAt: null,
    firstAt: now,
    bootTime: now - DAY,
  }).toJSON();
  assert.equal(first.title, 'Optimon is online');
  assert.match(first.description, /first recorded start/);
  const restarted = statsEmbed(reading, config(), true, {
    previousAt: now - MINUTE,
    firstAt: now,
    bootTime: now - DAY,
  }).toJSON();
  assert.equal(restarted.title, 'Monitor restarted');
  assert.match(restarted.description, /already-running host/);
  const rebooted = statsEmbed(reading, config(), true, {
    previousAt: now - 3 * 3600_000,
    firstAt: now,
    bootTime: now - MINUTE,
  }).toJSON();
  assert.equal(rebooted.title, 'Monitoring resumed');
  assert.match(rebooted.description, /3\u00a0h 0\u00a0min.*reboot since the previous reading/);
  assert.match(rebooted.description, /does not prove/);
  const unknown = statsEmbed(reading, config(), true, {
    previousAt: now - DAY,
    firstAt: now,
    bootTime: null,
  }).toJSON();
  assert.match(unknown.description, /cause is unknown/);
});

test('startup notices say whether the previous run stopped cleanly and whether the version changed', () => {
  const reading = snapshot({ capturedAt: new Date(now) });
  const notice = (previous, overrides = {}) =>
    statsEmbed(reading, config(), true, {
      previousAt: now - MINUTE,
      firstAt: now,
      bootTime: now - DAY,
      previous,
      ...overrides,
    }).toJSON();
  const v = VERSION.replaceAll('.', '\\.');
  // A clean stop on an older version: an update, most likely a deployment.
  const updated = notice({ version: '0.0.1', cleanStopAt: now - 41_000 });
  assert.equal(updated.title, `Updated to v${VERSION}`);
  assert.match(
    updated.description,
    new RegExp(
      `The monitor restarted\\. Updated from \\*\\*v0\\.0\\.1\\*\\* to \\*\\*v${v}\\*\\*; the previous monitor stopped cleanly less than a minute before this start\\. The current host boot predates`,
    ),
  );
  // A clean stop on the same version: a restart or a redeploy, not a crash.
  const clean = notice({ version: VERSION, cleanStopAt: now - 3 * MINUTE });
  assert.equal(clean.title, 'Monitor restarted');
  assert.match(
    clean.description,
    new RegExp(
      `The previous monitor, also v${v}, stopped cleanly 3\u00a0min before this start: a restart or a redeploy, not a crash\\.`,
    ),
  );
  // No marker after a tracked run: it ended without a clean stop.
  const unclean = notice({ version: VERSION, cleanStopAt: null });
  assert.equal(unclean.title, 'Monitor restarted');
  assert.match(
    unclean.description,
    /\*\*The previous monitor did not stop cleanly\*\*: it was stopped forcibly, crashed, ran out of memory or the host lost power\./,
  );
  const crashedUpdate = notice(
    { version: '9.9.9', cleanStopAt: null },
    { previousAt: now - 3 * 3600_000, bootTime: now - MINUTE },
  );
  assert.equal(crashedUpdate.title, `Rolled back to v${VERSION}`);
  assert.match(
    crashedUpdate.description,
    new RegExp(
      `^Connected to Discord and monitoring \\*\\*optiplex\\*\\*\\. Monitoring resumed about \\*\\*3\u00a0h 0\u00a0min\\*\\* after the last archived reading\\. Rolled back from \\*\\*v9\\.9\\.9\\*\\* to \\*\\*v${v}\\*\\*, but \\*\\*the previous monitor did not stop cleanly\\*\\*: .* The host boot time suggests a reboot since the previous reading\\.`,
    ),
  );
  assert.equal(
    notice({ version: 'nightly', cleanStopAt: now - MINUTE }).title,
    `Now running v${VERSION}`,
  );
  // Unknown: a run from before version tracking, no context at all, or a stale marker that
  // readings archived after it contradict (an older image ran after the recorded stop).
  for (const previous of [
    { version: null, cleanStopAt: null },
    null,
    undefined,
    { version: '0.0.1', cleanStopAt: now - 2 * 3600_000 },
  ]) {
    const unknown = notice(previous);
    assert.equal(unknown.title, 'Monitor restarted', JSON.stringify(previous));
    assert.doesNotMatch(unknown.description, /cleanly|Updated|v0\.0\.1/);
  }
  // The first start in an archive has nothing to compare with.
  const first = notice({ version: '0.0.1', cleanStopAt: now - MINUTE }, { previousAt: null });
  assert.equal(first.title, 'Optimon is online');
});
