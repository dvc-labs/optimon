import test from 'node:test';
import assert from 'node:assert/strict';

// Tick placement depends on the local zone. Pin one that changes its clocks inside the test data.
process.env.TZ = 'Europe/Brussels';

const {
  DAY,
  HOUR,
  MINUTE,
  GAP_MS,
  MEMORY_SHORT_PERCENT,
  MEMORY_STALL_PERCENT,
  METRIC_SPECS,
  SPARK_HEIGHT,
  SPARK_WIDTH,
  availableWindows,
  calendarSummary,
  calendarWeeks,
  clockSentence,
  coverageLevel,
  coverageSentence,
  cpuRows,
  dayCoverageText,
  formatDay,
  sampleCountSentence,
  seriesStart,
  defaultWindow,
  describeAge,
  describeMachine,
  formatBytes,
  formatCount,
  formatLoad,
  formatPercent,
  formatSize,
  formatSpan,
  formatTemperature,
  freshness,
  gapBetween,
  nearestIndex,
  niceTicks,
  pageTitle,
  parseViewState,
  plural,
  pressureRows,
  readingStates,
  runsAndGaps,
  sparkCaption,
  sparkLabel,
  sparkPeriod,
  sparkWindow,
  sparkline,
  statusChip,
  summarySentence,
  temperatureBar,
  throttleSentence,
  timeTicks,
  valueScale,
  viewStateHash,
  visibleGaps,
} = await import('../web/chart-model.js');
const { MEMORY_STALL_WARN_PERCENT, MEMORY_WARN_PERCENT } = await import('../dist/monitoring.js');
const NBSP = '\u00a0';
const WJ = '\u2060';

/** What queryDashboard produces: 96 slice averages that are null where a slice holds no sample. */
function slices(from, to, present = () => true) {
  const width = (to - from) / 96;
  return Array.from({ length: 96 }, (_, i) => {
    const start = Math.ceil(from + width * i);
    const end = Math.ceil(from + width * (i + 1));
    const hasMinute = Math.floor((end - 1) / MINUTE) > Math.floor((start - 1) / MINUTE);
    return {
      at: Math.floor((start + end) / 2),
      cpu: hasMinute && present(i) ? 2 + (i % 5) : null,
    };
  });
}

test('only windows the archive actually covers are offered, and 24h is the default when it is', () => {
  const at = Date.UTC(2026, 9, 24, 12);
  const history = (days) => ({ firstAt: at - days * DAY, lastAt: at });
  assert.deepEqual(availableWindows(history(10)), ['1h', '6h', '24h', '7d', 'all']);
  assert.deepEqual(availableWindows(history(400)), ['1h', '6h', '24h', '7d', '30d', '365d', 'all']);
  assert.deepEqual(availableWindows({ firstAt: at - 40 * MINUTE, lastAt: at }), ['all']);
  assert.deepEqual(availableWindows({ firstAt: null, lastAt: null }), []);
  assert.deepEqual(availableWindows(null), []);
  assert.equal(defaultWindow(['1h', '6h', '24h', '7d', 'all']), '24h');
  assert.equal(defaultWindow(['1h', '6h', 'all']), '6h');
  assert.equal(defaultWindow(['all']), 'all');
});

test('CPU and memory scales fit the data instead of a flat 0-100 axis', () => {
  assert.deepEqual(valueScale('cpu', [1.4, 2.1, 3.0]).ticks, [0, 5, 10]);
  assert.equal(valueScale('cpu', [1.4, 27]).max, 40);
  assert.equal(valueScale('memory', [12.1, 13.8]).max, 20);
  assert.deepEqual(valueScale('cpu', [96, 99]).ticks, [0, 25, 50, 75, 100]);
  assert.deepEqual(valueScale('cpu', []).ticks, [0, 25, 50, 75, 100]);
  for (const metric of ['cpu', 'memory', 'memoryStall'])
    assert.equal(valueScale(metric, [5]).min, 0);
  // Memory stall is mostly near zero: a quiet host reads 0-10%, not a full 0-100 axis.
  assert.deepEqual(valueScale('memoryStall', [0, 0, 0.4]).ticks, [0, 5, 10]);
  assert.equal(valueScale('memoryStall', [0, 22]).max, 30);
});

test('the temperature scale follows the data and only includes the warning line when it is near', () => {
  const calm = valueScale('temperature', [31, 38], 80);
  assert.ok(calm.min <= 29 && calm.max >= 40 && calm.max < 80);
  const hot = valueScale('temperature', [55, 72], 80);
  assert.ok(hot.max >= 80, 'a reading within 15 degrees of the threshold brings it into view');
  const flat = valueScale('temperature', [40, 40], 80);
  assert.ok(flat.max - flat.min >= 10);
  assert.deepEqual(
    niceTicks(0, 31).ticks.map((v) => v % 10),
    [0, 0, 0, 0, 0],
  );
});

test('time ticks land on local clock boundaries, including across the autumn clock change', () => {
  // 2026-10-25 03:00 -> 02:00 in Europe/Brussels: this window is 25 hours long.
  const from = new Date(2026, 9, 24, 12, 0).getTime();
  const to = new Date(2026, 9, 25, 12, 0).getTime();
  assert.equal(to - from, 25 * HOUR);
  const day = timeTicks(from, to, 6);
  assert.ok(day.ticks.length >= 3 && day.ticks.length <= 6);
  for (const tick of day.ticks) {
    const when = new Date(tick);
    assert.equal(when.getMinutes(), 0);
    assert.equal(when.getHours() % 6, 0, `${when.toString()} should sit on a six-hour boundary`);
  }
  const hour = timeTicks(to - HOUR, to, 6);
  assert.ok(hour.ticks.length >= 3 && hour.ticks.length <= 6);
  for (const tick of hour.ticks) assert.equal(new Date(tick).getMinutes() % hour.step, 0);
  const week = timeTicks(to - 7 * DAY, to, 6);
  assert.equal(week.unit, 'd');
  for (const tick of week.ticks) assert.equal(new Date(tick).getHours(), 0);
  const month = timeTicks(to - 30 * DAY, to, 6);
  for (const tick of month.ticks)
    assert.equal(new Date(tick).getDay(), 1, 'weekly ticks are Mondays');
  const year = timeTicks(to - 400 * DAY, to, 6);
  assert.equal(year.unit, 'M');
  for (const tick of year.ticks) assert.equal(new Date(tick).getDate(), 1);
  assert.ok(year.ticks.length <= 6);
  assert.deepEqual(timeTicks(to, from).ticks, []);
});

test('a one-hour chart is not broken into fragments just because slices are shorter than samples', () => {
  const to = Date.UTC(2026, 9, 24, 20, 43, 30);
  const from = to - HOUR;
  const points = slices(from, to);
  const empty = points.filter((p) => p.cpu === null).length;
  assert.ok(empty > 30, `the real export leaves ${empty} of 96 slices empty at 1h`);
  const { runs, gaps } = runsAndGaps(points, 'cpu', from, to);
  assert.equal(runs.length, 1);
  assert.equal(gaps.length, 0);
  assert.equal(runs[0].length, 96 - empty);
  // One genuinely missing minute is not an outage either.
  const missingMinute = slices(from, to, (i) => i !== 40 && i !== 41);
  assert.equal(runsAndGaps(missingMinute, 'cpu', from, to).gaps.length, 0);
  // The chart uses the same 3.5-minute gap as the availability summary.
  assert.equal(GAP_MS, 210_000);
  const gapsWithout = (missing) => {
    const points = Array.from({ length: 60 }, (_, n) => ({
      at: from + n * MINUTE + 30_000,
      cpu: missing(n) ? null : 3,
    }));
    return runsAndGaps(points, 'cpu', from, to).gaps.length;
  };
  // Two missing readings leave three minutes between neighbours: not a gap. Three leave four.
  const twoMissing = (n) => n === 30 || n === 31;
  const threeMissing = (n) => n >= 30 && n <= 32;
  assert.equal(gapsWithout(twoMissing), 0);
  assert.equal(gapsWithout(threeMissing), 1);
});

test('real outages become gaps, with leading and trailing missing time reported too', () => {
  const to = Date.UTC(2026, 9, 24, 20, 43, 30);
  const from = to - DAY;
  const points = slices(from, to, (i) => i < 40 || i > 52);
  const { runs, gaps } = runsAndGaps(points, 'cpu', from, to);
  assert.equal(runs.length, 2);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].from, points[39].at);
  assert.equal(gaps[0].to, points[53].at);
  assert.ok(gaps[0].to - gaps[0].from > 3 * HOUR);
  const young = runsAndGaps(
    slices(from, to, (i) => i >= 60),
    'cpu',
    from,
    to,
  );
  assert.equal(young.runs.length, 1);
  assert.equal(young.gaps[0].from, from);
  const silent = runsAndGaps(
    slices(from, to, (i) => i < 70),
    'cpu',
    from,
    to,
  );
  assert.equal(silent.gaps.at(-1).to, to);
  assert.deepEqual(
    runsAndGaps(
      slices(from, to, () => false),
      'cpu',
      from,
      to,
    ),
    {
      runs: [],
      gaps: [{ from, to }],
    },
  );
});

/** One exported window: 96 slices over `minutes`, with an aggregate per metric. */
function exportedWindow(key, to, minutes, present = () => true, value = (i) => 2 + (i % 5)) {
  const from = to - minutes * MINUTE;
  const points = slices(from, to, present).map((p, i) => ({
    at: p.at,
    cpu: p.cpu === null ? null : value(i),
    memory: p.cpu === null ? null : 12,
    temperature: p.cpu === null ? null : 30 + value(i),
  }));
  const aggregate = (metric) => {
    const values = points.map((p) => p[metric]).filter((v) => v !== null);
    if (!values.length) return null;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return { count: values.length, min: Math.min(...values), mean, max: Math.max(...values) };
  };
  return {
    key,
    from,
    to,
    count: points.length,
    cpu: aggregate('cpu'),
    memory: aggregate('memory'),
    temperature: aggregate('temperature'),
    points,
  };
}

test('the sparklines show the last hour, or all of an archive younger than that', () => {
  const to = Date.UTC(2026, 9, 24, 20, 43, 30);
  const week = {
    firstAt: to - 8 * DAY,
    lastAt: to,
    windows: [exportedWindow('1h', to, 60), exportedWindow('all', to, 8 * 1440)],
  };
  assert.equal(sparkWindow(week).key, '1h');
  const young = { firstAt: to - 40 * MINUTE, lastAt: to, windows: week.windows };
  assert.equal(sparkWindow(young).key, 'all');
  assert.equal(sparkWindow(null), null);
  const clock = (at) =>
    new Date(at).toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
    });
  assert.deepEqual(sparkPeriod(week.windows[0], clock), {
    shown: '19:43–20:43',
    spoken: 'last hour to 20:43',
  });
  assert.equal(
    sparkPeriod({ ...week.windows[1], from: to - 40 * MINUTE }, clock).spoken,
    'since 20:03',
  );
  assert.deepEqual(sparkPeriod(null, clock), { shown: null, spoken: null });
});

test('a sparkline breaks at gaps instead of bridging them, and dots a lone reading', () => {
  const to = Date.UTC(2026, 9, 24, 20, 43, 30);
  // Readings stop for slices 20-31, and slice 62 stands alone between two empty stretches.
  const present = (i) => !(i >= 20 && i <= 31) && !(i >= 50 && i <= 61) && !(i >= 63 && i <= 74);
  const window = exportedWindow('1h', to, 60, (i) => present(i) || i === 62);
  window.points[62] = { ...window.points[62], cpu: 4, memory: 12, temperature: 34 };
  const model = sparkline(window, 'cpu', 80, to - 8 * DAY);
  assert.equal(model.empty, false);
  assert.deepEqual(model.scale.ticks, [0, 5, 10]);
  assert.equal(model.lines.length, 3);
  assert.equal(model.dots.length, 1);
  assert.equal(model.gaps.length, 3);
  const xs = (d) => [...d.matchAll(/[ML]([\d.]+),/g)].map(([, x]) => Number(x));
  for (const gap of model.gaps) {
    assert.ok(gap.x1 > gap.x0);
    for (const line of model.lines)
      assert.ok(
        xs(line).every((x) => x <= gap.x0 || x >= gap.x1),
        'no line point falls inside a gap',
      );
  }
  assert.ok(model.dots[0].x > model.gaps[1].x0 && model.dots[0].x < model.gaps[2].x1);
  // Every mark stays inside the box the page stretches.
  for (const line of model.lines)
    for (const [, x, y] of line.matchAll(/[ML]([\d.]+),([\d.]+)/g)) {
      assert.ok(Number(x) >= 0 && Number(x) <= SPARK_WIDTH);
      assert.ok(Number(y) >= 0 && Number(y) <= SPARK_HEIGHT);
    }
  // Each run's fill is the same line closed down to the bottom of the scale.
  assert.equal(model.areas.length, model.lines.length);
  model.areas.forEach((area, i) => {
    assert.ok(area.startsWith(model.lines[i]));
    assert.match(area.slice(model.lines[i].length), /^L[\d.]+,37L[\d.]+,37Z$/);
  });
  assert.equal(model.baseline, SPARK_HEIGHT - 3);
  assert.equal(model.warn, null, 'only temperature has a warning line');
});

test('time before the archive began is not a sparkline gap', () => {
  const to = Date.UTC(2026, 9, 24, 20, 43, 30);
  // An archive that began 20 minutes into the hour: the first third of the slices is empty.
  const window = exportedWindow('1h', to, 60, (i) => i >= 32);
  const firstAt = window.points[32].at - 20_000;
  assert.equal(sparkline(window, 'cpu', 80, firstAt).gaps.length, 0);
  assert.equal(sparkline(window, 'cpu', 80).gaps.length, 1, 'without firstAt it would be a gap');
});

test('a series that began inside a slice shows no sliver of hatching where it began', () => {
  const to = Date.UTC(2026, 11, 28, 23, 0);
  const from = to - 10 * DAY;
  const slice = (to - from) / 96;
  const points = Array.from({ length: 96 }, (_, i) => ({
    at: from + slice * (i + 0.5),
    memoryStall: i >= 70 ? 0.2 : null,
  }));
  const { gaps } = runsAndGaps(points, 'memoryStall', from, to);
  assert.equal(gaps.length, 1, 'the time before is a leading gap to runsAndGaps');
  // Archived from an hour into slice 70: what is left before its midpoint is less than a slice.
  const began = from + slice * 70 + HOUR;
  assert.deepEqual(visibleGaps(gaps, began, from, to, points.length), []);
  assert.equal(visibleGaps(gaps, from, from, to, points.length).length, 1);
  assert.deepEqual(visibleGaps(gaps, null, from, to, points.length), gaps);
  // A real outage after the start stays a gap.
  points[80].memoryStall = null;
  points[81].memoryStall = null;
  const outage = runsAndGaps(points, 'memoryStall', from, to).gaps;
  assert.equal(visibleGaps(outage, began, from, to, points.length).length, 1);
});

test('memory stall starts where it was first archived, and with no reading nothing is missing', () => {
  const history = { firstAt: 1000, memoryStallFirstAt: 5000 };
  assert.equal(seriesStart(history, 'cpu'), 1000);
  assert.equal(seriesStart(history, 'memoryStall'), 5000);
  assert.equal(seriesStart({ firstAt: 1000, memoryStallFirstAt: null }, 'memoryStall'), Infinity);
  assert.equal(seriesStart({ firstAt: 1000 }, 'memoryStall'), Infinity, 'an older export');
  assert.equal(seriesStart(null, 'cpu'), null);
  const to = Date.UTC(2026, 9, 24, 20, 43, 30);
  // CPU for the whole hour, memory stall only for the last 20 minutes: it began then.
  const window = exportedWindow('1h', to, 60);
  for (const [i, point] of window.points.entries())
    point.memoryStall = i >= 64 && point.cpu !== null ? 0.5 : null;
  window.memoryStall = { count: 20, min: 0.5, mean: 0.5, max: 0.5 };
  const began = window.points[64].at - 20_000;
  const model = sparkline(
    window,
    'memoryStall',
    80,
    seriesStart({ firstAt: window.from, memoryStallFirstAt: began }, 'memoryStall'),
  );
  assert.equal(model.gaps.length, 0, 'the time before memory stall was archived is not a gap');
  assert.equal(model.empty, false);
  assert.equal(sparkline(window, 'memoryStall', 80, window.from).gaps.length, 1);
  assert.equal(sparkline(window, 'memoryStall', 80, Infinity).gaps.length, 0);
  assert.equal(METRIC_SPECS.memoryStall.name, 'Memory stall');
  assert.equal(METRIC_SPECS.memoryStall.format(0.04), '0%');
});

test('the temperature sparkline draws the warning level once its scale stretches to it', () => {
  const to = Date.UTC(2026, 9, 24, 20, 43, 30);
  const calm = sparkline(exportedWindow('1h', to, 60), 'temperature', 80);
  assert.equal(calm.warn, null);
  assert.equal(calm.warnY, null);
  const warm = exportedWindow(
    '1h',
    to,
    60,
    () => true,
    (i) => 36 + (i % 5),
  );
  const model = sparkline(warm, 'temperature', 80);
  assert.equal(model.warn, 80);
  assert.ok(model.warnY > 0 && model.warnY < model.baseline);
  assert.ok(model.scale.max >= 80);
  assert.match(
    sparkCaption('temperature', model, '19:43–20:43'),
    /^19:43–\u206020:43 · peak\s70\.0\s°C · scale\s\d+\s°C–\u2060\d+\s°C · dashed\sline:\s80\.0\s°C\swarning$/,
  );
  assert.equal(
    sparkLabel('temperature', model, 'last hour to 20:43'),
    `Temperature, last hour to 20:43: average ${METRIC_SPECS.temperature.format(warm.temperature.mean)}, peak 70.0${NBSP}°C. Warning level 80.0${NBSP}°C.`,
  );
});

test('sparkline words: period, peak and scale shown; average, peak and gaps spoken', () => {
  const to = Date.UTC(2026, 9, 24, 20, 43, 30);
  const window = exportedWindow('1h', to, 60, (i) => i < 20 || i > 31);
  const model = sparkline(window, 'cpu', 80, to - DAY);
  const caption = sparkCaption('cpu', model, '19:43–20:43');
  // No-break spaces and a word joiner after each dash: lines break only between the parts.
  assert.equal(caption, `19:43–${WJ}20:43 · peak${NBSP}6.0% · scale${NBSP}0%–${WJ}10%`);
  assert.equal(
    sparkLabel('cpu', model, 'last hour to 20:43'),
    `CPU, last hour to 20:43: average ${formatPercent(window.cpu.mean)}, peak 6.0%. 1 gap without readings.`,
  );
  const none = sparkline({ ...window, memory: null }, 'memory', 80);
  assert.equal(none.empty, true);
  assert.deepEqual(
    [none.lines, none.areas, none.dots, none.gaps, none.warnY],
    [[], [], [], [], null],
  );
  assert.equal(sparkCaption('memory', none, '19:43–20:43'), `19:43–${WJ}20:43 · no${NBSP}readings`);
  assert.equal(
    sparkLabel('memory', none, 'last hour to 20:43'),
    'Memory, last hour to 20:43: no readings.',
  );
  const waiting = sparkline(null, 'cpu', 80);
  assert.equal(sparkCaption('cpu', waiting, null), 'Waiting for history.');
  assert.equal(sparkLabel('cpu', waiting, null), 'CPU: waiting for history.');
});

test('the pointer picks the closest drawn point', () => {
  assert.equal(nearestIndex([10, 20, 30], 12), 0);
  assert.equal(nearestIndex([10, 20, 30], 26), 2);
  assert.equal(nearestIndex([10, 20, 30], 1000), 2);
  assert.equal(nearestIndex([], 5), -1);
});

test('freshness trusts the server clock, so a wrong visitor clock cannot fake a stale page', () => {
  const live = { state: 'live', ageSeconds: 10 };
  // A visitor whose clock is a year out: only the difference between two of its own readings counts.
  const received = Date.UTC(2031, 0, 1);
  assert.deepEqual(freshness(live, received, received + 5000), {
    state: 'live',
    age: 15_000,
    connected: true,
  });
  // 10 s old when it arrived: still live at 175 s, stale once past 180 s.
  assert.equal(freshness(live, received, received + 165_000).state, 'live');
  assert.equal(freshness(live, received, received + 171_000).state, 'stale');
  assert.equal(freshness({ state: 'stale', ageSeconds: 4000 }, received, received).state, 'stale');
  assert.equal(freshness(live, received, received + 91_000).connected, false);
});

test('ages and spans read as plain English', () => {
  assert.equal(describeAge(0), 'just now');
  assert.equal(describeAge(4000), 'just now');
  assert.equal(describeAge(5000), '5 seconds ago');
  assert.equal(describeAge(20_000), '20 seconds ago');
  assert.equal(describeAge(90_000), '2 minutes ago');
  assert.equal(describeAge(3 * HOUR), '3 hours ago');
  assert.equal(describeAge(5 * DAY), '5 days ago');
  assert.equal(formatSpan(9 * DAY + 23 * HOUR), '9 d 23 h');
  assert.equal(formatSpan(5 * HOUR + 14 * MINUTE), '5 h 14 min');
  assert.equal(formatSpan(12 * MINUTE), '12 min');
});

test('summary and sample-count sentences do not infer uptime from a nominal cadence', () => {
  const format = (v) => `${v.toFixed(1)}%`;
  const aggregate = { count: 1440, min: 1.4, mean: 2.7, max: 27 };
  assert.equal(
    summarySentence('cpu', '24h', aggregate, format),
    'Over the last 24 hours, CPU use averaged 2.7%, peaked at 27.0% and never went below 1.4%.',
  );
  assert.equal(
    summarySentence('memory', 'all', aggregate, format),
    'Across everything recorded so far, memory use averaged 2.7%, peaked at 27.0% and never went below 1.4%.',
  );
  assert.equal(
    summarySentence('temperature', '1h', aggregate, (v) => `${v.toFixed(1)} °C`),
    'Over the last hour, the CPU ran at 2.7 °C on average, peaked at 27.0 °C and never cooled below 1.4 °C.',
  );
  assert.equal(
    summarySentence('memoryStall', '7d', { count: 10, min: 0, mean: 0.4, max: 6 }, format),
    'Over the last 7 days, at least one task waited for memory 0.4% of the time on average, and 6.0% at the most.',
  );
  assert.match(summarySentence('cpu', '7d', null, format), /no readings/);
  for (const count of [1260, 1404, 1440]) {
    const text = sampleCountSentence(count);
    assert.ok(text.startsWith(`${count.toLocaleString('en-GB')} archived readings`));
    assert.match(text, /this count is not an uptime measurement/);
    assert.doesNotMatch(text, /%|minutes in this period have|samples/);
  }
  assert.match(sampleCountSentence(1), /^1 archived reading in/);
  assert.match(sampleCountSentence(24944), /^24,944 archived readings in/);
  assert.equal(sampleCountSentence(0), 'No archived readings in this period.');
});

test('spring clock-change ticks are unique and ordered when a missing hour normalizes forward', () => {
  const from = new Date(2026, 2, 29, 1, 0).getTime();
  const to = new Date(2026, 2, 29, 4, 0).getTime();
  assert.equal(to - from, 2 * HOUR);
  const { ticks } = timeTicks(from, to, 8);
  assert.ok(ticks.length >= 3);
  assert.equal(
    new Set(ticks).size,
    ticks.length,
    '02:xx and 03:xx must not produce duplicate 03:xx ticks',
  );
  for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i] > ticks[i - 1]);
});

test('status verdicts do not call missing core readings quiet, and alarms keep priority', () => {
  const data = {
    thermalWarnC: 80,
    thermalRecoverC: 75,
    live: {
      hostUptime: 3600,
      cpuPercent: 5,
      memory: { percent: 20 },
      temperatures: [{ label: 'Core 0', celsius: 31 }],
    },
  };
  assert.equal(describeMachine(data, 1000).verdict, 'All quiet.');
  const partial = { ...data, live: { ...data.live, temperatures: [] } };
  assert.equal(describeMachine(partial, 1000).verdict, 'Some readings unavailable.');
  assert.match(describeMachine(partial, 1000).detail, /temperatures/);
  const missing = { ...partial, live: { ...partial.live, cpuPercent: null, memory: null } };
  assert.equal(describeMachine(missing, 1000).verdict, 'Readings unavailable.');
  const hot = {
    ...missing,
    live: { ...missing.live, temperatures: [{ label: 'Core 0', celsius: 82 }] },
  };
  assert.equal(describeMachine(hot, 1000).verdict, 'Running hot.');
  assert.equal(
    describeMachine({ ...partial, live: { ...partial.live, memory: { percent: 95 } } }, 1000)
      .verdict,
    'Short on memory.',
  );
  assert.equal(
    describeMachine({ ...partial, live: { ...partial.live, cpuPercent: 90 } }, 1000).verdict,
    'Working hard.',
  );
  assert.match(
    describeMachine(hot, 1000).detail,
    /^Core 0 is at 82\.0\s°C, above the 80\.0\s°C warning/,
  );
  assert.deepEqual(readingStates(hot), {
    cpu: false,
    cpuWarn: false,
    memory: false,
    memoryCritical: false,
    memoryStall: false,
    temperature: true,
    throttled: false,
  });
  assert.deepEqual(
    readingStates({ ...data, live: { ...data.live, cpuPercent: 80, memory: { percent: 90 } } }),
    {
      cpu: true,
      cpuWarn: false,
      memory: true,
      memoryCritical: false,
      memoryStall: false,
      temperature: false,
      throttled: false,
    },
  );
  // Stalled work: every running task waiting for memory over the last minute, from 5%. It
  // outranks a full but quiet memory, and the temperature alarm keeps the top spot.
  const stalled = (avg60, live = data.live) => ({
    ...data,
    live: {
      ...live,
      pressure: {
        cpu: null,
        memory: { some: { avg10: 0, avg60: 0, avg300: 0 }, full: { avg10: 50, avg60, avg300: 0 } },
        io: null,
      },
    },
  });
  const short = { ...data.live, memory: { percent: 95 } };
  assert.equal(describeMachine(stalled(5, short), 1000).verdict, 'Memory is stalling work.');
  assert.match(
    describeMachine(stalled(7.21, short), 1000).detail,
    /^Every running task waited for memory 7\.2% of the last minute, with 95\.0% of memory in use\. Read/,
  );
  assert.match(
    describeMachine(stalled(5, { ...data.live, memory: null }), 1000).detail,
    /^Every running task waited for memory 5\.0% of the last minute\. Read/,
  );
  assert.equal(describeMachine(stalled(4.99, short), 1000).verdict, 'Short on memory.');
  assert.equal(describeMachine(stalled(4.99), 1000).verdict, 'All quiet.');
  assert.equal(describeMachine(stalled(50, hot.live), 1000).verdict, 'Running hot.');
  assert.equal(readingStates(stalled(5)).memoryStall, true);
  assert.equal(readingStates(stalled(4.99)).memoryStall, false);
});

test('the dashboard warns at the same memory levels as the Discord memory alert', () => {
  assert.equal(MEMORY_SHORT_PERCENT, MEMORY_WARN_PERCENT);
  assert.equal(MEMORY_STALL_PERCENT, MEMORY_STALL_WARN_PERCENT);
});

test('pressure stall rows show every line the machine reported, and never a CPU "all"', () => {
  const averages = (avg10, avg60, avg300) => ({ avg10, avg60, avg300 });
  const data = {
    live: {
      pressure: {
        cpu: { some: averages(1, 2, 3), full: averages(9, 9, 9) },
        memory: { some: averages(0, 0.5, 0.25), full: averages(9, 5, 1) },
        io: null,
      },
    },
  };
  assert.deepEqual(pressureRows(data), [
    { label: 'CPU · some', values: [1, 2, 3], hot: false },
    { label: 'Memory · some', values: [0, 0.5, 0.25], hot: false },
    { label: 'Memory · all', values: [9, 5, 1], hot: true },
    { label: 'I/O · some', values: [null, null, null], hot: false },
    { label: 'I/O · all', values: [null, null, null], hot: false },
  ]);
  data.live.pressure.memory.full = null;
  assert.equal(pressureRows(data)[2].hot, false);
  assert.deepEqual(pressureRows(data)[2].values, [null, null, null]);
});

/** Live data with per-CPU busy, the CPU tree and coretemp sensors. */
function cpuData({ perCpu, temperatures, busy = [], ...live } = {}) {
  return {
    thermalWarnC: 80,
    thermalRecoverC: 75,
    live: {
      cpuDetails: { perCore: busy.map((percent, id) => ({ id, percent })) },
      cpuClock: perCpu && { perCpu, averageMhz: 2000, minMhz: 800, maxMhz: 3300 },
      temperatures: temperatures ?? [],
      ...live,
    },
  };
}

test('each logical CPU gets the temperature of its own core, through the topology, or none', () => {
  const sensors = [
    { label: 'Package id 0', celsius: 40 },
    { label: 'Core 0', celsius: 38 },
    { label: 'Core 1', celsius: 81 },
    { label: 'Core 4', celsius: 36 },
  ];
  // Two hyper-threads per core, and core ids with a gap: cpu3 is not "Core 3".
  const perCpu = [0, 0, 1, 4].map((coreId, id) => ({ id, packageId: 0, coreId, mhz: 2000 + id }));
  const rows = cpuRows(cpuData({ perCpu, temperatures: sensors, busy: [1, 2, 0, null] }));
  assert.deepEqual(rows, [
    { id: 0, percent: 1, mhz: 2000, celsius: 38, hot: false },
    { id: 1, percent: 2, mhz: 2001, celsius: 38, hot: false },
    { id: 2, percent: 0, mhz: 2002, celsius: 81, hot: true },
    { id: 3, percent: null, mhz: 2003, celsius: 36, hot: false },
  ]);
  // Two packages each have a "Core 0": no sensor can be matched to a CPU with certainty.
  const twoPackages = perCpu.map((cpu, id) => ({ ...cpu, packageId: id < 2 ? 0 : 1 }));
  const doubled = [
    ...sensors,
    { label: 'Package id 1', celsius: 41 },
    { label: 'Core 0', celsius: 39 },
  ];
  assert.ok(
    cpuRows(cpuData({ perCpu: twoPackages, temperatures: doubled })).every(
      (row) => row.celsius === null,
    ),
  );
  // Even a lone sensor label is no match without one known package.
  const unknown = perCpu.map((cpu) => ({ ...cpu, packageId: null, coreId: null }));
  assert.ok(
    cpuRows(cpuData({ perCpu: unknown, temperatures: sensors })).every(
      (row) => row.celsius === null,
    ),
  );
  // An older export without the CPU tree: busy only, never a guessed "Core N".
  assert.deepEqual(cpuRows(cpuData({ temperatures: sensors, busy: [5] })), [
    { id: 0, percent: 5, mhz: null, celsius: null, hot: false },
  ]);
  // A CPU the tree lists but /proc/stat does not, and the other way round, both get a row.
  assert.deepEqual(
    cpuRows(cpuData({ perCpu: [{ id: 1, packageId: 0, coreId: 1, mhz: 900 }], busy: [3] })).map(
      (row) => [row.id, row.percent, row.mhz],
    ),
    [
      [0, 3, null],
      [1, null, 900],
    ],
  );
});

test('the clock and throttling read as plain sentences, and only recent throttling is flagged', () => {
  const clock = (cpuClock) => clockSentence({ live: { cpuClock } });
  assert.equal(
    clock({ perCpu: [], averageMhz: 2573, minMhz: 800, maxMhz: 3300 }),
    `Clock 2,573${NBSP}MHz on average, a recent estimate that moves with the load. Hardware range 800–${WJ}3,300${NBSP}MHz.`,
  );
  assert.equal(
    clock({ perCpu: [], averageMhz: 2573, minMhz: null, maxMhz: 3300 }),
    `Clock 2,573${NBSP}MHz on average, a recent estimate that moves with the load.`,
  );
  assert.equal(clock({ perCpu: [], averageMhz: null }), 'The CPU clock was not reported.');
  assert.equal(clock(undefined), 'The CPU clock was not reported.');
  const counts = (throttle) => throttleSentence({ live: { throttle } });
  const since = { coreEvents: 3, packageEvents: 1, coreMs: 1400, packageMs: 350 };
  assert.deepEqual(counts(null), { text: 'Thermal throttling was not reported.', hot: false });
  assert.deepEqual(counts({ ...since, coreEvents: 0, packageEvents: 0, recent: null }), {
    text: 'Thermal throttling: none since boot.',
    hot: false,
  });
  assert.deepEqual(counts({ ...since, recent: { coreEvents: 0, packageEvents: 0, minutes: 60 } }), {
    text: `Thermal throttling: 3 core events (1.4${NBSP}s) and 1 package event (350${NBSP}ms) since boot; none in the last hour.`,
    hot: false,
  });
  assert.deepEqual(
    counts({ ...since, recent: { coreEvents: 0, packageEvents: 0, minutes: 12 } }).text,
    `Thermal throttling: 3 core events (1.4${NBSP}s) and 1 package event (350${NBSP}ms) since boot; none in the last 12${NBSP}min.`,
  );
  assert.deepEqual(counts({ ...since, recent: { coreEvents: 2, packageEvents: 1, minutes: 60 } }), {
    text: `Thermal throttling in the last hour: 2 core events and 1 package event. Since boot: 3 core events (1.4${NBSP}s) and 1 package event (350${NBSP}ms).`,
    hot: true,
  });
  // The monitor has not watched yet, or the CPU has no package counter.
  assert.equal(
    counts({ ...since, recent: { coreEvents: 0, packageEvents: 0, minutes: 0 } }).text,
    `Thermal throttling: 3 core events (1.4${NBSP}s) and 1 package event (350${NBSP}ms) since boot.`,
  );
  assert.equal(
    counts({ coreEvents: 2, packageEvents: null, coreMs: null, packageMs: null, recent: null })
      .text,
    'Thermal throttling: 2 core events since boot.',
  );
  const live = { cpuPercent: 5, memory: { percent: 20 }, temperatures: [] };
  const throttled = (recent) => ({
    thermalWarnC: 80,
    live: { ...live, throttle: { ...since, recent } },
  });
  assert.equal(
    readingStates(throttled({ coreEvents: 0, packageEvents: 1, minutes: 60 })).throttled,
    true,
  );
  assert.equal(
    readingStates(throttled({ coreEvents: 0, packageEvents: 0, minutes: 60 })).throttled,
    false,
  );
  assert.equal(readingStates(throttled(null)).throttled, false);
  assert.equal(readingStates({ thermalWarnC: 80, live }).throttled, false);
});

test('numbers follow one en-GB convention whatever the browser language', () => {
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(100), '100%');
  assert.equal(formatPercent(12.34), '12.3%');
  assert.equal(formatPercent(99.96), '100%', 'never "100.0%" next to "100%"');
  assert.equal(formatPercent(0.04), '0%');
  assert.equal(formatPercent(0.06), '0.1%');
  assert.equal(formatTemperature(28), `28.0${NBSP}°C`);
  assert.equal(formatTemperature(41.56), `41.6${NBSP}°C`);
  assert.equal(formatLoad(0.08), '0.08');
  assert.equal(formatLoad(1234.5), '1,234.50');
  assert.equal(formatCount(24944), '24,944');
  assert.deepEqual(formatBytes(0), { value: '0', unit: 'MiB' });
  assert.deepEqual(formatBytes(1_002_000_000), { value: '956', unit: 'MiB' });
  assert.deepEqual(formatBytes(1023.4 * 1024 ** 2), { value: '1,023', unit: 'MiB' });
  // 1023.6 MiB would round to "1,024 MiB"; it is 1.0 GiB instead.
  assert.deepEqual(formatBytes(1023.6 * 1024 ** 2), { value: '1.0', unit: 'GiB' });
  assert.deepEqual(formatBytes(6_800_000_000), { value: '6.3', unit: 'GiB' });
  assert.equal(formatSize(8 * 1024 ** 3), `8.0${NBSP}GiB`);
  assert.equal(formatSize(4000 * 1024 ** 3), `4,000.0${NBSP}GiB`);
  assert.equal(plural(1, 'gap'), '1 gap');
  assert.equal(plural(2, 'gap'), '2 gaps');
  assert.equal(plural(0, 'runnable task'), '0 runnable tasks');
  assert.equal(plural(6, 'logical CPU'), '6 logical CPUs');
  assert.equal(plural(24944, 'reading'), '24,944 readings');
  assert.equal(describeAge(1000 * 1000), '17 minutes ago');
  assert.equal(describeAge(65 * 1000), '1 minute ago');
});

test('coverage sentences describe elapsed time without readings, with real plurals', () => {
  const base = {
    observedFrom: 1,
    observedMs: 7 * DAY,
    coveragePercent: 17.3,
    missingMs: 5 * DAY + 19 * HOUR,
    gapCount: 1,
  };
  assert.equal(
    coverageSentence(base, '21 Dec, 19:45'),
    `Over the last 7${NBSP}d 0${NBSP}h (since 21 Dec, 19:45), about 5${NBSP}d 19${NBSP}h had no readings, beyond the 90-second allowance after each reading. 1 gap over 3.5 minutes.`,
  );
  assert.match(coverageSentence({ ...base, gapCount: 4 }, 'x'), /\. 4 gaps over 3\.5 minutes\.$/);
  assert.equal(
    coverageSentence({ ...base, missingMs: 10_000, gapCount: 0 }, 'x'),
    `Over the last 7${NBSP}d 0${NBSP}h (since x), readings covered all of it, allowing 90 seconds after each reading. No gaps over 3.5 minutes.`,
  );
  assert.equal(coverageSentence(undefined, ''), 'No archived readings yet.');
  assert.equal(
    coverageSentence({ ...base, coveragePercent: null }, ''),
    'First reading archived; waiting for elapsed monitoring time.',
  );
});

test('the URL fragment carries only a known period and metric, and round-trips', () => {
  assert.deepEqual(parseViewState('#7d/temperature'), { window: '7d', metric: 'temperature' });
  assert.deepEqual(parseViewState('#all/cpu'), { window: 'all', metric: 'cpu' });
  assert.deepEqual(parseViewState('#365d'), { window: '365d', metric: null });
  assert.deepEqual(parseViewState('#memory'), { window: null, metric: 'memory' });
  for (const hash of [
    '',
    '#',
    '#main',
    '#readings-title',
    '#7d/bogus',
    '#1y/cpu',
    '#7D/cpu',
    '#7d/cpu/extra',
    '#/cpu',
    '#cpu/7d',
    '#7d%2Fcpu',
    '#constructor',
    '#__proto__/cpu',
    null,
    undefined,
  ])
    assert.equal(parseViewState(hash), null, String(hash));
  for (const { key } of [
    { key: '1h' },
    { key: '24h' },
    { key: '30d' },
    { key: '365d' },
    { key: 'all' },
  ])
    for (const metric of ['cpu', 'memory', 'temperature', 'memoryStall'])
      assert.deepEqual(parseViewState(viewStateHash(key, metric)), { window: key, metric });
  assert.deepEqual(parseViewState('#30d/memoryStall'), { window: '30d', metric: 'memoryStall' });
  assert.equal(parseViewState('#30d/memorystall'), null);
  assert.equal(viewStateHash('7d', 'temperature'), '#7d/temperature');
  assert.equal(viewStateHash(null, 'memory'), '#memory');
  // A shared period the archive does not cover yet is simply not offered.
  const young = { firstAt: Date.UTC(2026, 9, 24), lastAt: Date.UTC(2026, 10, 3) };
  assert.equal(availableWindows(young).includes(parseViewState('#365d/cpu').window), false);
  assert.equal(defaultWindow(availableWindows(young)), '24h');
});

test('keyboard steps report the drawn gaps they jump over, in either direction', () => {
  const gaps = [
    { from: 100, to: 400 },
    { from: 900, to: 1000 },
  ];
  assert.equal(gapBetween(gaps, 50, 90), 0);
  assert.equal(gapBetween(gaps, 100, 400), 300);
  assert.equal(gapBetween(gaps, 400, 100), 300);
  assert.equal(gapBetween(gaps, 0, 2000), 400);
  assert.equal(gapBetween(gaps, 150, 2000), 100, 'a gap only partly crossed is not counted');
  assert.equal(gapBetween([], 0, 10), 0);
});

test('the status chip and tab title share one vocabulary for every state', () => {
  const data = {
    thermalWarnC: 80,
    live: { temperatures: [{ label: 'Package id 0', celsius: 41.56 }] },
  };
  const hot = { ...data, live: { temperatures: [{ label: 'Core 1', celsius: 80 }] } };
  const live = statusChip('live', data);
  assert.deepEqual(live, {
    state: 'live',
    text: `Live · 41.6${NBSP}°C`,
    temperature: `41.6${NBSP}°C`,
  });
  assert.equal(pageTitle(live, 'All quiet.'), `41.6${NBSP}°C · All quiet · optimon`);
  const burning = statusChip('live', hot);
  assert.equal(burning.state, 'hot');
  assert.equal(burning.text, `Hot · 80.0${NBSP}°C`);
  assert.equal(pageTitle(burning, 'Running hot.'), `80.0${NBSP}°C · Running hot · optimon`);
  const noSensors = statusChip('live', { ...data, live: { temperatures: [] } });
  assert.deepEqual(noSensors, { state: 'live', text: 'Live', temperature: null });
  assert.equal(
    pageTitle(noSensors, 'Some readings unavailable.'),
    'Some readings unavailable · optimon',
  );
  for (const [state, text] of [
    ['stale', 'Stale'],
    ['reconnecting', 'Reconnecting'],
    ['offline', 'Unreachable'],
    ['unavailable', 'No readings'],
  ]) {
    // Old readings never lend the chip a temperature.
    const chip = statusChip(state, hot);
    assert.deepEqual(chip, { state, text, temperature: null });
    assert.equal(pageTitle(chip, 'Whatever the verdict says.'), `${text} · optimon`);
  }
  const loading = statusChip('loading');
  assert.equal(loading.text, 'Loading');
  assert.equal(pageTitle(loading, 'optimon'), 'optimon: live readings from a home server');
  assert.equal(statusChip('toString').state, 'loading', 'unknown states fall back to loading');
});

test('the temperature bar spans 0 °C to 100 °C and marks the warning level it is given', () => {
  assert.deepEqual(temperatureBar(46, 80), {
    value: 46,
    valueText: `46.0${NBSP}°C`,
    warnAt: 80,
  });
  // The mark follows the published warning level; nothing assumes 80 °C.
  assert.equal(temperatureBar(46, 72.5).warnAt, 72.5);
  // A hot reading fills the bar past the mark instead of stopping at it.
  assert.equal(temperatureBar(82, 80).value, 82);
  // Beyond either end the bar is full or empty, and the words keep the real reading.
  assert.deepEqual(
    [temperatureBar(104.6, 80).value, temperatureBar(104.6, 80).valueText],
    [100, `104.6${NBSP}°C`],
  );
  assert.deepEqual(
    [temperatureBar(-3, 80).value, temperatureBar(-3, 80).valueText],
    [0, `-3.0${NBSP}°C`],
  );
  // Both ends of the scale can carry the mark; a level off the scale has none.
  assert.equal(temperatureBar(46, 100).warnAt, 100);
  assert.equal(temperatureBar(46, 0).warnAt, 0);
  assert.equal(temperatureBar(46, 120).warnAt, null);
  assert.equal(temperatureBar(46, null).warnAt, null);
  assert.equal(temperatureBar(46, Number.NaN).warnAt, null);
  // No reading, no bar: an empty bar would announce 0 °C.
  for (const missing of [null, undefined, Number.NaN])
    assert.equal(temperatureBar(missing, 80), null);
});

/** `count` consecutive calendar days from `first` (YYYY-MM-DD), with the given coverage. */
function days(first, count, coverage = () => 100) {
  const start = Date.parse(`${first}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => ({
    day: new Date(start + i * DAY).toISOString().slice(0, 10),
    coveragePercent: coverage(i),
  }));
}

test('the calendar puts each day in its week column, Monday on top, whatever the clock change', () => {
  // 1 October 2026 is a Thursday; the range crosses 25 October, the 25-hour day in Brussels.
  const daily = days('2026-10-01', 90);
  const { weeks, months } = calendarWeeks(daily);
  // 28 September to 3 January: 14 weeks, the last one holding only Monday and Tuesday.
  assert.equal(weeks.length, 14);
  assert.ok(weeks.every((week) => week.length === 7));
  // The first week starts on Monday 28 September: three empty slots, then Thursday.
  assert.deepEqual(
    weeks[0].map((cell) => cell?.day ?? null),
    [null, null, null, '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'],
  );
  // Sunday 25 October closes its week and Monday 26 October opens the next.
  const at = (day) => {
    const column = weeks.findIndex((week) => week.some((cell) => cell?.day === day));
    return [column, weeks[column].findIndex((cell) => cell?.day === day)];
  };
  assert.deepEqual(at('2026-10-25'), [3, 6]);
  assert.deepEqual(at('2026-10-26'), [4, 0]);
  assert.deepEqual(at('2026-12-28'), [13, 0]);
  assert.deepEqual(weeks[13].slice(2), [null, null, null, null, null]);
  // Every day appears once, in order, and the last one is marked.
  const cells = weeks.flat().filter(Boolean);
  assert.deepEqual(
    cells.map((cell) => cell.day),
    daily.map((entry) => entry.day),
  );
  assert.deepEqual(
    cells.map((cell) => cell.index),
    daily.map((_, i) => i),
  );
  assert.deepEqual(
    cells.filter((cell) => cell.last).map((cell) => cell.day),
    ['2026-12-29'],
  );
  // Months are named above the week of their first day; the first week holds 1 October, and
  // Sunday 1 November belongs to the week of 26 October.
  assert.deepEqual(months, [
    { column: 0, label: 'Oct' },
    { column: 4, label: 'Nov' },
    { column: 9, label: 'Dec' },
  ]);
  // The visitor's own time zone cannot move a day: dates are dates.
  process.env.TZ = 'Pacific/Kiritimati';
  try {
    assert.deepEqual(calendarWeeks(daily), { weeks, months });
  } finally {
    process.env.TZ = 'Europe/Brussels';
  }
});

test('the first week is named only when there is room, and no month label starts in the last week', () => {
  // From Tuesday 20 October: November starts in the second week, so the first gets no label.
  assert.deepEqual(calendarWeeks(days('2026-10-20', 50)).months, [
    { column: 1, label: 'Nov' },
    { column: 6, label: 'Dec' },
  ]);
  // From Tuesday 6 October: the next label is three weeks on, so the first week is named.
  assert.deepEqual(calendarWeeks(days('2026-10-06', 40)).months, [
    { column: 0, label: 'Oct' },
    { column: 3, label: 'Nov' },
  ]);
  // 1 December in the last column: there is no room for its label.
  assert.deepEqual(calendarWeeks(days('2026-11-10', 22)).months, [{ column: 0, label: 'Nov' }]);
  assert.deepEqual(calendarWeeks([]), { weeks: [], months: [] });
  assert.deepEqual(calendarWeeks(null), { weeks: [], months: [] });
});

test('each day falls in a band and says its coverage in words; unknown is never 0%', () => {
  const bands = [
    [100, 'full', '100% covered'],
    [99.96, 'full', '100% covered'],
    [99, 'full', '99.0% covered'],
    [98.96, 'full', '99.0% covered'],
    [98.94, 'most', '98.9% covered'],
    [50, 'most', '50.0% covered'],
    [49.9, 'some', '49.9% covered'],
    [0.1, 'some', '0.1% covered'],
    [0.04, 'none', 'No readings'],
    [0, 'none', 'No readings'],
    [null, 'unknown', 'Not recorded yet'],
  ];
  for (const [percent, level, words] of bands) {
    assert.equal(coverageLevel(percent), level, String(percent));
    assert.equal(dayCoverageText(percent), words, String(percent));
  }
  assert.equal(formatDay('2026-12-28'), 'Mon, 28 Dec 2026');
  assert.equal(formatDay('2026-09-03'), 'Thu, 3 Sept 2026');
});

test('the calendar summary counts the days in each band and those before the archive', () => {
  const levels = [null, null, 100, 100, 99.5, 75, 0, 12.5, 100];
  const summary = calendarSummary(days('2026-12-21', levels.length, (i) => levels[i]));
  assert.equal(
    summary,
    'Mon, 21 Dec 2026 to Tue, 29 Dec 2026 (so far): 4 days at 99% or more, 1 day at 50% to 99%, 1 day under 50% and 1 day without readings. 2 days came before the archive began.',
  );
  assert.equal(
    calendarSummary(days('2026-12-28', 2, () => null)),
    'Mon, 28 Dec 2026 to Tue, 29 Dec 2026 (so far): no recorded days yet. 2 days came before the archive began.',
  );
  assert.match(calendarSummary(null), /after a compatible history export/);
  assert.doesNotMatch(summary, /NaN|undefined/);
});

test('jobs are clipped to the window: running until now, interrupted only where they started', async () => {
  const { jobSpans, jobAt, jobOutcome, jobLines, jobsSentence } =
    await import('../web/chart-model.js');
  const at = Date.UTC(2026, 11, 30, 12, 0, 0);
  const job = (overrides) => ({
    label: 'Map build: tiles',
    startedAt: at - 60 * MINUTE,
    endedAt: at - 49 * MINUTE,
    status: 'succeeded',
    peakMemoryBytes: Math.round(4.2 * 1024 ** 3),
    ...overrides,
  });
  const jobs = [
    job({ startedAt: at - 300 * MINUTE, endedAt: at - 290 * MINUTE }),
    job({ startedAt: at - 125 * MINUTE, endedAt: at - 115 * MINUTE }),
    job(),
    job({
      label: 'Report export',
      startedAt: at - 30 * MINUTE,
      endedAt: at - 28 * MINUTE,
      status: 'failed',
    }),
    job({
      label: 'Test run',
      startedAt: at - 7 * MINUTE,
      endedAt: null,
      status: 'running',
      peakMemoryBytes: null,
    }),
  ];
  const spans = jobSpans(jobs, at - 2 * HOUR, at, at);
  assert.equal(spans.length, 4, 'the job five hours ago is outside the window');
  assert.equal(spans[0].from, at - 2 * HOUR, 'a job that began before the window is clipped');
  assert.equal(spans.at(-1).to, at, 'a running job lasts until now');
  assert.deepEqual(jobSpans(undefined, 0, at, at), [], 'an older export has no jobs');
  const cut = jobSpans([job({ endedAt: null, status: 'interrupted' })], at - HOUR, at, at)[0];
  assert.equal(cut.from, cut.to, 'an interrupted job has no known end');
  assert.equal(jobAt(spans, at - 55 * MINUTE).label, 'Map build: tiles');
  assert.equal(jobAt(spans, at - 40 * MINUTE), null);
  assert.equal(jobOutcome(spans[1], at), '11\u00a0min');
  assert.equal(jobOutcome(spans[2], at), 'failed after 2\u00a0min');
  assert.equal(jobOutcome(spans[3], at), 'running for 7\u00a0min');
  assert.equal(jobOutcome(cut, at), 'interrupted by a restart');
  assert.deepEqual(jobLines(spans[1], at), ['Map build: tiles', '11\u00a0min · peak 4.2\u00a0GiB']);
  assert.deepEqual(jobLines(spans.at(-1), at), ['Test run', 'Running for 7\u00a0min']);
  assert.equal(jobsSentence([], at), '');
  assert.equal(
    jobsSentence(spans.slice(1, 2), at),
    '1 job ran on the host in this period: Map build: tiles (11\u00a0min). The bands on the chart mark when, and the list of jobs below the chart gives each one.',
  );
  assert.equal(
    jobsSentence(spans, at),
    '4 jobs ran on the host in this period: Map build: tiles (10\u00a0min), Map build: tiles (11\u00a0min), Report export (failed after 2\u00a0min) and Test run (running for 7\u00a0min). The bands on the chart mark when, and the list of jobs below the chart gives each one.',
  );
  const many = jobSpans(
    Array.from({ length: 6 }, (_, i) =>
      job({ startedAt: at - (60 - i * 5) * MINUTE, endedAt: at - (58 - i * 5) * MINUTE }),
    ),
    at - HOUR,
    at,
    at,
  );
  assert.match(jobsSentence(many, at), /^6 jobs ran .*\(2\u00a0min\) and 2 earlier ones\. /);
});

test('the CPU at its warning level and memory under its critical level get their own verdicts', async () => {
  const { describeMachine, readingStates } = await import('../web/chart-model.js');
  const MIB = 1024 ** 2;
  const base = {
    thermalWarnC: 80,
    thermalRecoverC: 75,
    cpuWarnPercent: 95,
    memoryCriticalBytes: 256 * MIB,
    live: {
      cpuPercent: 97,
      memory: { total: 7759 * MIB, used: 3000 * MIB, available: 4759 * MIB, percent: 38.7 },
      temperatures: [{ label: 'Package id 0', celsius: 60 }],
      pressure: null,
      throttle: null,
      hostUptime: 3600,
    },
  };
  assert.equal(readingStates(base).cpuWarn, true);
  assert.equal(describeMachine(base, 1000).verdict, 'At full load.');
  assert.match(
    describeMachine(base, 1000).detail,
    /^The CPU is at 97\.0%, at or above the 95\.0% warning level\./,
  );
  const low = {
    ...base,
    live: {
      ...base.live,
      cpuPercent: 10,
      memory: { total: 7759 * MIB, used: 7559 * MIB, available: 200 * MIB, percent: 97.4 },
    },
  };
  assert.equal(readingStates(low).memoryCritical, true);
  assert.equal(describeMachine(low, 1000).verdict, 'Critically short on memory.');
  assert.match(
    describeMachine(low, 1000).detail,
    /^Only 200\u00a0MiB of memory is available, under the 256\u00a0MiB critical level\./,
  );
  // An export from before these levels has neither state.
  const older = { ...low, cpuWarnPercent: undefined, memoryCriticalBytes: undefined };
  assert.equal(readingStates(older).memoryCritical, false);
  assert.equal(readingStates({ ...base, cpuWarnPercent: undefined }).cpuWarn, false);
});
