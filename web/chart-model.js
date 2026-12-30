// Pure helpers behind the charts and the status line. Nothing here touches the DOM, so
// `node --test` exercises exactly the code the browser runs.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** One reading per minute. */
export const SAMPLE_MS = MINUTE;
/** Keep in step with PUBLIC_STALE_MS in src/dashboard-data.ts. */
export const STALE_MS = 180_000;
/** Over 3.5 minutes without readings is a gap, as GAP_THRESHOLD_MS in src/availability.ts. */
export const GAP_MS = 210_000;
/**
 * The verdict thresholds: a CPU this busy is working hard, memory this full runs short, and a
 * memory stall this long (every running task waiting for memory, share of the last minute)
 * stalls work. Keep the memory levels in step with the memory alert in src/monitoring.ts.
 */
export const CPU_BUSY_PERCENT = 80;
export const MEMORY_SHORT_PERCENT = 90;
export const MEMORY_STALL_PERCENT = 5;

// ---------------------------------------------------------------------------------------------
// Formatting. The page is English, so every number and date uses one fixed locale, never the
// browser's: a Dutch browser must not mix "24.944" into English sentences.
// ---------------------------------------------------------------------------------------------

export const LOCALE = 'en-GB';
const NBSP = '\u00a0';
const WJ = '\u2060';
const tenths = new Intl.NumberFormat(LOCALE, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const hundredths = new Intl.NumberFormat(LOCALE, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const whole = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });

/** Counts get thousands separators: 24,944. */
export const formatCount = (n) => whole.format(n);

/** "1 gap", "2 gaps", "24,944 readings". */
export function plural(n, singular, many = `${singular}s`) {
  return `${formatCount(n)} ${n === 1 ? singular : many}`;
}

/** One decimal: "7.6", "0.0". */
export const formatTenths = (value) => tenths.format(value + 0);

/** A percentage without its sign: one decimal, except that 0 and 100 need none. */
export function percentValue(value) {
  const text = formatTenths(value);
  return text === '0.0' ? '0' : text === '100.0' ? '100' : text;
}

/** "0%", "12.5%", "100%". */
export const formatPercent = (value) => `${percentValue(value)}%`;

/** Temperatures always carry one decimal, so a column never mixes "28 °C" and "28.2 °C". */
export const formatTemperature = (celsius) => `${formatTenths(celsius)}${NBSP}°C`;

/** Load averages always carry two decimals. */
export const formatLoad = (value) => hundredths.format(value);

/** A CPU clock in whole MHz with separators: "2,573 MHz", "800 MHz". */
export const formatFrequency = (mhz) => `${formatCount(mhz)}${NBSP}MHz`;

/**
 * A short duration, such as time spent throttled: whole milliseconds below a second ("350 ms"),
 * seconds with one decimal below a minute ("1.4 s"), and the span format from there ("4 min").
 */
export function formatDuration(ms) {
  if (ms < 999.5) return `${formatCount(ms)}${NBSP}ms`;
  if (ms < 59_950) return `${formatTenths(ms / 1000)}${NBSP}s`;
  return formatSpan(ms);
}

/** Whole MiB below 1024 MiB, otherwise GiB with one decimal. */
export function formatBytes(bytes) {
  const mib = bytes / 1024 ** 2;
  if (Math.round(mib) < 1024) return { value: whole.format(mib), unit: 'MiB' };
  return { value: formatTenths(mib / 1024), unit: 'GiB' };
}
export function formatSize(bytes) {
  const { value, unit } = formatBytes(bytes);
  return `${value}${NBSP}${unit}`;
}

/** The metrics the public history carries: their names, readings and scale ticks. */
export const METRIC_SPECS = {
  cpu: { name: 'CPU', format: formatPercent, tick: (v) => `${v}%` },
  memory: { name: 'Memory', format: formatPercent, tick: (v) => `${v}%` },
  temperature: { name: 'Temperature', format: formatTemperature, tick: (v) => `${v}${NBSP}°C` },
  memoryStall: { name: 'Memory stall', format: formatPercent, tick: (v) => `${v}%` },
};

export const WINDOWS = [
  { key: '1h', minutes: 60, label: '1h', phrase: 'the last hour' },
  { key: '6h', minutes: 360, label: '6h', phrase: 'the last 6 hours' },
  { key: '24h', minutes: 1440, label: '24h', phrase: 'the last 24 hours' },
  { key: '7d', minutes: 10080, label: '7d', phrase: 'the last 7 days' },
  { key: '30d', minutes: 43200, label: '30d', phrase: 'the last 30 days' },
  { key: '365d', minutes: 525600, label: '1y', phrase: 'the last year' },
  { key: 'all', minutes: 0, label: 'All', phrase: 'everything recorded so far' },
];

/**
 * A window wider than the archive is mostly empty (a 10-day-old archive would fill 3 of the
 * 96 slices of "1y"), so only offer windows the recorded history actually covers.
 */
export function availableWindows(history) {
  if (!history || history.firstAt === null || history.lastAt === null) return [];
  const span = history.lastAt - history.firstAt;
  return WINDOWS.filter((w) => w.minutes === 0 || w.minutes * MINUTE <= span * 1.05).map(
    (w) => w.key,
  );
}

export function defaultWindow(keys) {
  if (keys.includes('24h')) return '24h';
  return [...keys].reverse().find((key) => key !== 'all') ?? 'all';
}

export const METRIC_KEYS = ['cpu', 'memory', 'temperature', 'memoryStall'];

/**
 * Where a metric's series begins. Earlier time is "not recorded yet", never a gap: the archive
 * before its first reading, and for memory stall, which was archived later, everything before its
 * first reading. With no memory stall reading at all, nothing in any window is missing.
 */
export function seriesStart(history, metric) {
  if (metric !== 'memoryStall') return history?.firstAt ?? null;
  return history?.memoryStallFirstAt ?? Number.POSITIVE_INFINITY;
}

/**
 * The chosen period and metric live in the URL fragment ("#7d/temperature"), so a link can be
 * shared and a reload keeps the view. The fragment never reaches the server. Anything that is
 * not exactly a known period, a known metric or "period/metric" is ignored (null), so other
 * fragments such as "#main" leave the view alone.
 */
export function parseViewState(hash) {
  const parts = String(hash ?? '')
    .replace(/^#/, '')
    .split('/');
  if (parts.length > 2 || !parts[0]) return null;
  const isWindow = (key) => WINDOWS.some((w) => w.key === key);
  if (parts.length === 1) {
    if (isWindow(parts[0])) return { window: parts[0], metric: null };
    if (METRIC_KEYS.includes(parts[0])) return { window: null, metric: parts[0] };
    return null;
  }
  const [window, metric] = parts;
  return isWindow(window) && METRIC_KEYS.includes(metric) ? { window, metric } : null;
}

export function viewStateHash(window, metric) {
  return window ? `#${window}/${metric}` : `#${metric}`;
}

/** Round the range outward to tidy tick values. Steps are 1, 2, 5 or 10 times a power of ten. */
export function niceTicks(min, max, count = 4) {
  const span = max - min || 1;
  const rough = span / count;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough) ?? 10 * power;
  const low = Math.floor(min / step) * step;
  const high = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = low; v <= high + step / 1000; v += step) ticks.push(Number(v.toFixed(6)));
  return { min: low, max: high, ticks };
}

const PERCENT = { min: 0, max: 100, ticks: [0, 25, 50, 75, 100] };

/**
 * CPU, memory and memory stall start at zero but only run as high as the data needs (an idle
 * server would otherwise be a flat line at the bottom of a 0-100 chart). Temperature follows its
 * own range and includes the warning threshold once readings get anywhere near it.
 */
export function valueScale(metric, values, warnC = null) {
  const finite = values.filter((v) => Number.isFinite(v));
  if (!finite.length) return metric === 'temperature' ? niceTicks(20, 60) : PERCENT;
  const low = Math.min(...finite);
  const high = Math.max(...finite);
  if (metric === 'temperature') {
    const top = warnC !== null && high >= warnC - 15 ? Math.max(high, warnC) : high;
    const bottom = Math.floor(low - 2);
    return niceTicks(bottom, Math.max(Math.ceil(top + 2), bottom + 10));
  }
  const scale = niceTicks(0, Math.max(high * 1.15, metric === 'memory' ? 20 : 10));
  return scale.max > 100 ? PERCENT : scale;
}

const TICK_STEPS = [
  ['m', 10],
  ['m', 15],
  ['m', 30],
  ['m', 60],
  ['m', 120],
  ['m', 180],
  ['m', 360],
  ['m', 720],
  ['d', 1],
  ['d', 2],
  ['d', 7],
  ['d', 14],
  ['M', 1],
  ['M', 3],
  ['M', 6],
  ['M', 12],
];
const UNIT_MS = { m: MINUTE, d: DAY, M: 30 * DAY };

function generateTicks(unit, n, from, to) {
  const out = [];
  const start = new Date(from);
  start.setHours(0, 0, 0, 0);
  if (unit === 'm') {
    // Local-clock arithmetic, so 06:00 stays 06:00 on the day the clocks change.
    for (const day = new Date(start); day.getTime() <= to; day.setDate(day.getDate() + 1))
      for (let minute = 0; minute < 1440; minute += n) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minute).getTime();
        if (at >= from && at <= to) out.push(at);
      }
  } else if (unit === 'd') {
    if (n >= 7) start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); // weeks start on Monday
    for (const day = new Date(start); day.getTime() <= to; day.setDate(day.getDate() + n))
      if (day.getTime() >= from) out.push(day.getTime());
  } else {
    start.setDate(1);
    start.setMonth(Math.floor(start.getMonth() / n) * n);
    for (const month = new Date(start); month.getTime() <= to; month.setMonth(month.getMonth() + n))
      if (month.getTime() >= from) out.push(month.getTime());
  }
  // A nonexistent local time during the spring jump resolves to the next hour.
  // Deduplicate it against that hour's real tick and keep timestamps ordered.
  return [...new Set(out)].sort((a, b) => a - b);
}

/** Tick times on tidy local boundaries: the smallest step that gives at most `maxTicks`. */
export function timeTicks(from, to, maxTicks = 6) {
  if (!(to > from) || maxTicks < 2) return { unit: 'm', step: 0, ticks: [] };
  let best = { unit: 'M', step: 12, ticks: [] };
  for (const [unit, n] of TICK_STEPS) {
    if ((to - from) / (n * UNIT_MS[unit]) > maxTicks * 3) continue; // far too dense; skip the work
    best = { unit, step: n, ticks: generateTicks(unit, n, from, to) };
    if (best.ticks.length <= maxTicks) break;
  }
  return best;
}

/**
 * Split bucket averages into continuous runs and the gaps between them. Points are placed by
 * time, and a gap is a real stretch without readings: longer than the 3.5 minutes the
 * availability summary counts as a gap, and longer than 1.5 slices. That matters at "1h", where
 * the slices (37.5 s) are shorter than the sample interval, so most of the 96 slices are empty
 * even though nothing is missing.
 */
export function gapLimit(from, to, count) {
  return Math.max(GAP_MS, ((to - from) / Math.max(1, count)) * 1.5);
}

export function runsAndGaps(points, key, from, to) {
  const limit = gapLimit(from, to, points.length);
  const runs = [];
  const gaps = [];
  let run = [];
  let previous = null;
  for (const point of points) {
    const value = point[key];
    if (value === null || value === undefined) continue;
    if (previous && point.at - previous.at > limit) {
      runs.push(run);
      gaps.push({ from: previous.at, to: point.at });
      run = [];
    }
    run.push({ at: point.at, value });
    previous = point;
  }
  if (!previous) return { runs: [], gaps: [{ from, to }] };
  runs.push(run);
  const first = runs[0][0].at;
  if (first - from > limit) gaps.unshift({ from, to: first });
  if (to - previous.at > limit) gaps.push({ from: previous.at, to });
  return { runs, gaps };
}

/**
 * The gaps to draw. Time before a series began (`earliest`: the archive's first reading, or memory
 * stall's) is not missing, so a gap starts no earlier; what is left must still be a gap by the
 * rule above, or a series that began mid-slice would show a sliver of hatching.
 */
export function visibleGaps(gaps, earliest, from, to, count) {
  const limit = gapLimit(from, to, count);
  return gaps
    .map((gap) => ({ from: Math.max(gap.from, earliest ?? gap.from), to: gap.to }))
    .filter((gap) => gap.to - gap.from > limit);
}

/** The drawn gaps a keyboard step from one reading to another jumps over, as one total span. */
export function gapBetween(gaps, fromAt, toAt) {
  const low = Math.min(fromAt, toAt);
  const high = Math.max(fromAt, toAt);
  let total = 0;
  for (const gap of gaps) if (gap.from >= low && gap.to <= high) total += gap.to - gap.from;
  return total;
}

// ---------------------------------------------------------------------------------------------
// Sparklines in the reading rows: the last hour, with the gap rules of the history chart. The
// coordinates fill a fixed SPARK_WIDTH × SPARK_HEIGHT box; the page stretches it sideways
// (preserveAspectRatio="none") and keeps the strokes unscaled.
// ---------------------------------------------------------------------------------------------

export const SPARK_WIDTH = 300;
export const SPARK_HEIGHT = 40;
/** Room for half a stroke and a round line end, so nothing is cut off at the edges. */
const SPARK_PAD = 3;

/** The last hour, or everything recorded while the archive is younger than an hour. */
export function sparkWindow(history) {
  const key = availableWindows(history).includes('1h') ? '1h' : 'all';
  return history?.windows?.find((w) => w.key === key) ?? null;
}

/**
 * The period of a sparkline in both forms: shown under the line ("21:07–22:07") and spoken in
 * its text alternative ("last hour to 22:07"). `clock` formats a time; no window, no period.
 */
export function sparkPeriod(window, clock) {
  if (!window) return { shown: null, spoken: null };
  const start = clock(window.from);
  const end = clock(window.to - 1);
  return {
    shown: `${start}–${end}`,
    spoken: window.key === '1h' ? `last hour to ${end}` : `since ${start}`,
  };
}

const tenth = (n) => Math.round(n * 10) / 10;

/**
 * One reading's sparkline: a line and a filled area per continuous run, a dot per lone reading,
 * a band per gap (never a line across it) and the warning level once the temperature scale
 * stretches to it. Time before the archive began (`firstAt`) is not a gap.
 */
export function sparkline(window, metric, warnC = null, firstAt = null) {
  const aggregate = window?.[metric] ?? null;
  const baseline = SPARK_HEIGHT - SPARK_PAD;
  if (!window || !aggregate || !(window.to > window.from))
    return {
      empty: true,
      aggregate: null,
      scale: null,
      warn: null,
      warnY: null,
      baseline,
      lines: [],
      areas: [],
      dots: [],
      gaps: [],
    };
  const values = window.points.map((p) => p[metric]).filter((v) => v !== null && v !== undefined);
  const scale = valueScale(metric, values, warnC);
  const x = (at) =>
    SPARK_PAD + ((at - window.from) / (window.to - window.from)) * (SPARK_WIDTH - 2 * SPARK_PAD);
  const y = (v) =>
    baseline - ((v - scale.min) / (scale.max - scale.min)) * (SPARK_HEIGHT - 2 * SPARK_PAD);
  const { runs, gaps } = runsAndGaps(window.points, metric, window.from, window.to);
  const earliest = Math.max(window.from, firstAt ?? window.from);
  const warn =
    metric === 'temperature' && warnC !== null && warnC >= scale.min && warnC <= scale.max
      ? warnC
      : null;
  const lines = runs
    .filter((run) => run.length > 1)
    .map((run) => run.map((p) => [tenth(x(p.at)), tenth(y(p.value))]));
  const path = (line) => line.map(([px, py], i) => `${i ? 'L' : 'M'}${px},${py}`).join('');
  return {
    empty: false,
    aggregate,
    scale,
    warn,
    warnY: warn === null ? null : tenth(y(warn)),
    baseline,
    lines: lines.map(path),
    // The same runs closed down to the bottom of the scale: a soft fill that shows where it is.
    areas: lines.map(
      (line) => `${path(line)}L${line.at(-1)[0]},${baseline}L${line[0][0]},${baseline}Z`,
    ),
    dots: runs
      .filter((run) => run.length === 1)
      .map(([p]) => ({ x: tenth(x(p.at)), y: tenth(y(p.value)) })),
    gaps: visibleGaps(gaps, earliest, window.from, window.to, window.points.length).map((gap) => ({
      ...gap,
      x0: tenth(x(gap.from)),
      x1: tenth(x(gap.to)),
    })),
  };
}

/** No-break spaces, and a word joiner after each en dash, where a line could otherwise break. */
const together = (text) => text.replaceAll(' ', NBSP).replaceAll('–', `–${WJ}`);

/**
 * The line under a sparkline: its period ("21:07–22:07"), peak and scale. Each part keeps its
 * words together. Without a period there is no history yet.
 */
export function sparkCaption(metric, model, period) {
  if (!period) return 'Waiting for history.';
  if (model.empty) return [period, 'no readings'].map(together).join(' · ');
  const spec = METRIC_SPECS[metric];
  const parts = [
    period,
    `peak ${spec.format(model.aggregate.max)}`,
    `scale ${spec.tick(model.scale.min)}–${spec.tick(model.scale.max)}`,
  ];
  if (model.warn !== null) parts.push(`dashed line: ${formatTemperature(model.warn)} warning`);
  return parts.map(together).join(' · ');
}

/**
 * The text alternative: the period ("last hour to 22:07") with its average and peak, the warning
 * line and any gaps.
 */
export function sparkLabel(metric, model, period) {
  const spec = METRIC_SPECS[metric];
  if (!period) return `${spec.name}: waiting for history.`;
  if (model.empty) return `${spec.name}, ${period}: no readings.`;
  const warn = model.warn === null ? '' : ` Warning level ${formatTemperature(model.warn)}.`;
  const gaps = model.gaps.length ? ` ${plural(model.gaps.length, 'gap')} without readings.` : '';
  return `${spec.name}, ${period}: average ${spec.format(model.aggregate.mean)}, peak ${spec.format(model.aggregate.max)}.${warn}${gaps}`;
}

/** Index of the position closest to x. `positions` must be sorted ascending. */
export function nearestIndex(positions, x) {
  let best = -1;
  let distance = Infinity;
  for (let i = 0; i < positions.length; i++) {
    const d = Math.abs(positions[i] - x);
    if (d < distance) {
      distance = d;
      best = i;
    }
  }
  return best;
}

/**
 * Age comes from the server's own clock (ageSeconds at the moment it answered) plus the time
 * since the answer arrived. A visitor's wrong clock can no longer make fresh data look stale.
 */
export function freshness(status, receivedAt, now) {
  const age = Math.max(0, status.ageSeconds * 1000 + (now - receivedAt));
  const sinceAnswer = now - receivedAt;
  return {
    state: status.state === 'stale' || age > STALE_MS ? 'stale' : 'live',
    age,
    // No answer for 90 s means we cannot say what the machine is doing, only what we last saw.
    connected: sinceAnswer <= 90_000,
  };
}

export function describeAge(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${plural(seconds, 'second')} ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${plural(minutes, 'minute')} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${plural(hours, 'hour')} ago`;
  return `${plural(Math.round(hours / 24), 'day')} ago`;
}

/** "9 d 23 h", "5 h 14 min", "12 min". Non-breaking spaces keep each figure with its unit. */
export function formatSpan(ms) {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return `${days}${NBSP}d ${hours}${NBSP}h`;
  if (hours) return `${hours}${NBSP}h ${rest}${NBSP}min`;
  return `${rest}${NBSP}min`;
}

/** A sentence, not four tiles: what the period looked like, in plain words. */
export function summarySentence(metric, windowKey, aggregate, format) {
  if (!aggregate) return 'There are no readings for this metric in this period.';
  const window = WINDOWS.find((w) => w.key === windowKey);
  const lead = windowKey === 'all' ? 'Across everything recorded so far' : `Over ${window.phrase}`;
  const [mean, peak, floor] = [aggregate.mean, aggregate.max, aggregate.min].map(format);
  if (metric === 'temperature')
    return `${lead}, the CPU ran at ${mean} on average, peaked at ${peak} and never cooled below ${floor}.`;
  if (metric === 'memoryStall')
    return `${lead}, at least one task waited for memory ${mean} of the time on average, and ${peak} at the most.`;
  const name = metric === 'cpu' ? 'CPU use' : 'memory use';
  return `${lead}, ${name} averaged ${mean}, peaked at ${peak} and never went below ${floor}.`;
}

/** A count alone cannot establish time coverage when the real sampling cadence drifts. */
export function sampleCountSentence(count) {
  if (!count) return 'No archived readings in this period.';
  return `${plural(count, 'archived reading')} in this period. Readings are taken about once a minute; this count is not an uptime measurement.`;
}

/**
 * One monitoring-coverage window in words. The window is elapsed time since `since` (a
 * formatted date), not time that was actually observed, so the sentence says how much of it
 * had no readings.
 */
export function coverageSentence(period, since) {
  if (period?.observedFrom === null || period?.observedFrom === undefined)
    return 'No archived readings yet.';
  if (period.coveragePercent === null)
    return 'First reading archived; waiting for elapsed monitoring time.';
  const lead = `Over the last ${formatSpan(period.observedMs)} (since ${since})`;
  const missing =
    Math.round(period.missingMs / MINUTE) > 0
      ? `about ${formatSpan(period.missingMs)} had no readings, beyond the 90-second allowance after each reading`
      : 'readings covered all of it, allowing 90 seconds after each reading';
  const gaps = period.gapCount ? plural(period.gapCount, 'gap') : 'No gaps';
  return `${lead}, ${missing}. ${gaps} over 3.5 minutes.`;
}

// ---------------------------------------------------------------------------------------------
// The coverage calendar: one square per day. Keep the bands and words in step with the /outages
// strip in src/embeds.ts (test/format-sync.test.mjs checks both against one table).
// ---------------------------------------------------------------------------------------------

const calendarDay = new Intl.DateTimeFormat(LOCALE, {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
const calendarMonth = new Intl.DateTimeFormat(LOCALE, { month: 'short', timeZone: 'UTC' });
const conjunction = new Intl.ListFormat(LOCALE, { style: 'long', type: 'conjunction' });

/** A YYYY-MM-DD day as a number of days since 1970-01-01, free of any time zone. */
function dayNumber(day) {
  const [year, month, date] = day.split('-').map(Number);
  return Date.UTC(year, month - 1, date) / DAY;
}

/**
 * A calendar day given as YYYY-MM-DD: "Mon, 28 Dec 2026". The export's days are already the
 * machine's calendar days, so a visitor in another time zone sees the same date.
 */
export const formatDay = (day) => calendarDay.format(dayNumber(day) * DAY);

/** The calendar's bands and their legend words; unknown is a day before the archive began. */
export const COVERAGE_LEVELS = [
  ['full', '99% or more'],
  ['most', '50% to 99%'],
  ['some', 'Under 50%'],
  ['none', 'No readings'],
  ['unknown', 'Not recorded yet'],
];

/** A day's band, from its coverage as printed: 98.96% prints "99.0%" and is full. */
export function coverageLevel(percent) {
  if (percent === null || percent === undefined) return 'unknown';
  const shown = Math.round(percent * 10) / 10;
  if (shown >= 99) return 'full';
  if (shown >= 50) return 'most';
  return shown > 0 ? 'some' : 'none';
}

/** What one day's square says in words: "87.5% covered", "No readings", "Not recorded yet". */
export function dayCoverageText(percent) {
  const level = coverageLevel(percent);
  if (level === 'unknown') return 'Not recorded yet';
  if (level === 'none') return 'No readings';
  return `${formatPercent(percent)} covered`;
}

/**
 * The calendar grid: one column per week, Monday at the top, in date order. `daily` is oldest
 * first, as the export has it. Days are dates, not instants, so a daylight saving change cannot
 * move a square. Slots before the first day and after the last stay null. A month is named above
 * the week that holds its first day, and the first week gets its month too when the next label
 * leaves room; a label needs two columns, so none starts in the last one.
 */
export function calendarWeeks(daily) {
  if (!daily?.length) return { weeks: [], months: [] };
  const first = dayNumber(daily[0].day);
  // 1 January 1970 was a Thursday: (n + 3) % 7 counts days since Monday.
  const monday = first - ((first + 3) % 7);
  const weeks = [];
  daily.forEach((entry, index) => {
    const offset = dayNumber(entry.day) - monday;
    const column = Math.floor(offset / 7);
    while (weeks.length <= column) weeks.push(Array(7).fill(null));
    weeks[column][offset % 7] = {
      index,
      day: entry.day,
      coveragePercent: entry.coveragePercent,
      level: coverageLevel(entry.coveragePercent),
      last: index === daily.length - 1,
    };
  });
  const label = (day) => calendarMonth.format(dayNumber(day) * DAY);
  const months = [];
  weeks.forEach((week, column) => {
    const start = week.find((cell) => cell?.day.endsWith('-01'));
    if (start && column < weeks.length - 1) months.push({ column, label: label(start.day) });
  });
  if ((months[0]?.column ?? Infinity) >= 2 && weeks.length > 1)
    months.unshift({ column: 0, label: label(weeks[0].find(Boolean).day) });
  return { weeks, months };
}

/**
 * The calendar in one sentence: its span, and how many days fell in each band. The last day is
 * counted until the export, so it reads "so far".
 */
export function calendarSummary(daily) {
  if (!daily?.length) return 'The calendar will appear after a compatible history export.';
  const counts = Object.fromEntries(COVERAGE_LEVELS.map(([level]) => [level, 0]));
  for (const entry of daily) counts[coverageLevel(entry.coveragePercent)]++;
  const parts = [
    counts.full && `${plural(counts.full, 'day')} at 99% or more`,
    counts.most && `${plural(counts.most, 'day')} at 50% to 99%`,
    counts.some && `${plural(counts.some, 'day')} under 50%`,
    counts.none && `${plural(counts.none, 'day')} without readings`,
  ].filter(Boolean);
  const span = `${formatDay(daily[0].day)} to ${formatDay(daily.at(-1).day)} (so far)`;
  const observed = parts.length ? conjunction.format(parts) : 'no recorded days yet';
  const before = counts.unknown
    ? ` ${plural(counts.unknown, 'day')} came before the archive began.`
    : '';
  return `${span}: ${observed}.${before}`;
}

export function hottestReading(data) {
  let best = null;
  for (const reading of data.live.temperatures)
    if (!best || reading.celsius > best.celsius) best = reading;
  return best;
}

export function sensorName(label) {
  return label.replace(/^Package id 0$/, 'CPU package').replace(/^Package id /, 'CPU package ');
}

/** The temperature bar in the reading row always spans this range, whatever the warning level. */
const TEMPERATURE_BAR = { min: 0, max: 100 };

/**
 * The temperature bar: the reading as a share of 0 °C–100 °C, its words for a screen reader, where
 * the warning level `warnC` sits on the bar as a share of its width, and the words that say what
 * that mark is. A level off the scale gets no mark (null). A reading beyond either end fills or
 * empties the bar; its words keep the real temperature. No reading, no bar: an empty bar would
 * announce 0 °C.
 */
export function temperatureBar(celsius, warnC) {
  if (!Number.isFinite(celsius)) return null;
  const { min, max } = TEMPERATURE_BAR;
  const share = (value) => ((value - min) / (max - min)) * 100;
  const warnAt = Number.isFinite(warnC) && warnC >= min && warnC <= max ? share(warnC) : null;
  return {
    value: Math.min(100, Math.max(0, share(celsius))),
    valueText: formatTemperature(celsius),
    warnAt,
  };
}

/** The pressure stall table: which resource and line each row shows. CPU has no "all" line. */
export const PRESSURE_ROWS = [
  { label: 'CPU · some', resource: 'cpu', line: 'some' },
  { label: 'Memory · some', resource: 'memory', line: 'some' },
  { label: 'Memory · all', resource: 'memory', line: 'full' },
  { label: 'I/O · some', resource: 'io', line: 'some' },
  { label: 'I/O · all', resource: 'io', line: 'full' },
];

/** Every running task waiting for memory, as a share of the last minute; null if not reported. */
export function memoryStall(data) {
  return data.live.pressure?.memory?.full?.avg60 ?? null;
}

/**
 * The pressure stall rows with their 10-second, one-minute and five-minute averages (null where
 * the machine reported none). The memory "all" row is hot from the alert's level.
 */
export function pressureRows(data) {
  const stall = memoryStall(data);
  return PRESSURE_ROWS.map((row) => {
    const line = data.live.pressure?.[row.resource]?.[row.line] ?? null;
    return {
      label: row.label,
      values: ['avg10', 'avg60', 'avg300'].map((key) => line?.[key] ?? null),
      hot:
        row.resource === 'memory' &&
        row.line === 'full' &&
        stall !== null &&
        stall >= MEMORY_STALL_PERCENT,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// CPU clock and thermal throttling. Keep the wording in step with /stats in src/embeds.ts.
// ---------------------------------------------------------------------------------------------

/**
 * One row per logical CPU, from /proc/stat (busy) and the CPU tree (clock and topology), in id
 * order. A CPU gets the temperature of its physical core only where the topology says which core
 * that is and exactly one "Core N" sensor matches: on a machine with more than one CPU package,
 * every package has its own "Core 0", so nothing is matched there. A logical CPU number is not a
 * core number: hyper-threads share a core, and core ids can have gaps.
 */
export function cpuRows(data) {
  const now = data.live;
  const clocks = new Map((now.cpuClock?.perCpu ?? []).map((cpu) => [cpu.id, cpu]));
  const busy = new Map((now.cpuDetails?.perCore ?? []).map((core) => [core.id, core.percent]));
  const packages = new Set((now.cpuClock?.perCpu ?? []).map((cpu) => cpu.packageId));
  const onePackage = packages.size === 1 && !packages.has(null);
  const sensors = new Map();
  for (const sensor of now.temperatures)
    sensors.set(sensor.label, sensors.has(sensor.label) ? null : sensor.celsius);
  return [...new Set([...busy.keys(), ...clocks.keys()])]
    .sort((a, b) => a - b)
    .map((id) => {
      const coreId = clocks.get(id)?.coreId ?? null;
      const celsius =
        onePackage && coreId !== null ? (sensors.get(`Core ${coreId}`) ?? null) : null;
      return {
        id,
        percent: busy.get(id) ?? null,
        mhz: clocks.get(id)?.mhz ?? null,
        celsius,
        hot: celsius !== null && celsius >= data.thermalWarnC,
      };
    });
}

/**
 * "Clock 2,573 MHz on average, a recent estimate that moves with the load. Hardware range
 * 800–3,300 MHz." The range does not break at its dash.
 */
export function clockSentence(data) {
  const clock = data.live.cpuClock;
  if (!clock || clock.averageMhz === null) return 'The CPU clock was not reported.';
  const range =
    clock.minMhz !== null && clock.maxMhz !== null
      ? ` Hardware range ${formatCount(clock.minMhz)}–${WJ}${formatFrequency(clock.maxMhz)}.`
      : '';
  return `Clock ${formatFrequency(clock.averageMhz)} on average, a recent estimate that moves with the load.${range}`;
}

/** "2 core events and 1 package event", with the time spent throttled where it is known. */
function throttleEvents(core, pkg, coreMs = null, packageMs = null) {
  const part = (count, kind, ms) =>
    `${plural(count, `${kind} event`)}${count && ms !== null ? ` (${formatDuration(ms)})` : ''}`;
  const parts = [part(core, 'core', coreMs)];
  if (pkg !== null) parts.push(part(pkg, 'package', packageMs));
  return parts.join(' and ');
}

/** Throttle events the monitor counted lately; 0 when none, null when it cannot say yet. */
export function recentThrottling(data) {
  const recent = data.live.throttle?.recent;
  if (!recent || recent.minutes < 1) return null;
  return recent.coreEvents + (recent.packageEvents ?? 0);
}

/**
 * Thermal throttling in words, since boot and over the last hour (or as long as the monitor has
 * watched), and whether it is recent enough to flag.
 */
export function throttleSentence(data) {
  const throttle = data.live.throttle;
  if (!throttle) return { text: 'Thermal throttling was not reported.', hot: false };
  if (!throttle.coreEvents && !throttle.packageEvents)
    return { text: 'Thermal throttling: none since boot.', hot: false };
  const boot = `${throttleEvents(throttle.coreEvents, throttle.packageEvents, throttle.coreMs, throttle.packageMs)} since boot`;
  const recent = throttle.recent;
  const count = recentThrottling(data);
  if (count === null) return { text: `Thermal throttling: ${boot}.`, hot: false };
  const span =
    recent.minutes >= 60 ? 'the last hour' : `the last ${formatSpan(recent.minutes * MINUTE)}`;
  return count
    ? {
        text: `Thermal throttling in ${span}: ${throttleEvents(recent.coreEvents, recent.packageEvents)}. Since boot: ${boot.replace(/ since boot$/, '')}.`,
        hot: true,
      }
    : { text: `Thermal throttling: ${boot}; none in ${span}.`, hot: false };
}

/** Which current readings are past the same thresholds the verdicts use. */
export function readingStates(data) {
  const reading = hottestReading(data);
  const { live: now } = data;
  const stall = memoryStall(data);
  const cpuWarn = data.cpuWarnPercent ?? null;
  const critical = data.memoryCriticalBytes ?? null;
  return {
    cpu: now.cpuPercent !== null && now.cpuPercent >= CPU_BUSY_PERCENT,
    /** At or above the level the bot warns at (after five readings in a row). */
    cpuWarn: cpuWarn !== null && now.cpuPercent !== null && now.cpuPercent >= cpuWarn,
    memory: Boolean(now.memory && now.memory.percent >= MEMORY_SHORT_PERCENT),
    /** Under the critical level of available memory; an older export has none. */
    memoryCritical: Boolean(critical !== null && now.memory && now.memory.available < critical),
    memoryStall: stall !== null && stall >= MEMORY_STALL_PERCENT,
    temperature: Boolean(reading && reading.celsius >= data.thermalWarnC),
    throttled: Boolean(recentThrottling(data)),
  };
}

export function describeMachine(data, age) {
  const reading = hottestReading(data);
  const { live: now } = data;
  const states = readingStates(data);
  const read = `Read ${describeAge(age)}.`;
  const uptime =
    now.hostUptime === null
      ? ''
      : ` Up for ${formatSpan(now.hostUptime * 1000)} without a restart.`;
  if (states.temperature)
    return {
      verdict: 'Running hot.',
      detail: `${sensorName(reading.label)} is at ${formatTemperature(reading.celsius)}, above the ${formatTemperature(data.thermalWarnC)} warning level. ${read}`,
    };
  // Almost nothing left outranks everything but heat: the kernel may soon stop processes.
  if (states.memoryCritical)
    return {
      verdict: 'Critically short on memory.',
      detail: `Only ${formatSize(now.memory.available)} of memory is available, under the ${formatSize(data.memoryCriticalBytes)} critical level. ${read}`,
    };
  // Stalled work outranks a high percentage: a full but quiet memory can be harmless.
  if (states.memoryStall)
    return {
      verdict: 'Memory is stalling work.',
      detail: `Every running task waited for memory ${formatPercent(memoryStall(data))} of the last minute${now.memory ? `, with ${formatPercent(now.memory.percent)} of memory in use` : ''}. ${read}`,
    };
  if (states.memory)
    return {
      verdict: 'Short on memory.',
      detail: `${formatPercent(now.memory.percent)} of memory is in use. ${read}`,
    };
  if (states.cpuWarn)
    return {
      verdict: 'At full load.',
      detail: `The CPU is at ${formatPercent(now.cpuPercent)}, at or above the ${formatPercent(data.cpuWarnPercent)} warning level. ${read}`,
    };
  if (states.cpu)
    return {
      verdict: 'Working hard.',
      detail: `The CPU is at ${formatPercent(now.cpuPercent)}. ${read}`,
    };
  if (reading && reading.celsius > data.thermalRecoverC)
    return {
      verdict: 'Warm, but within limits.',
      detail: `The hottest sensor is at ${formatTemperature(reading.celsius)}; the warning level is ${formatTemperature(data.thermalWarnC)}. ${read}`,
    };
  const missing = [
    now.cpuPercent === null ? 'CPU use' : null,
    now.memory === null ? 'memory use' : null,
    reading === null ? 'temperatures' : null,
  ].filter(Boolean);
  if (missing.length)
    return {
      verdict: missing.length === 3 ? 'Readings unavailable.' : 'Some readings unavailable.',
      detail: `${read} Not reported: ${missing.join(', ')}.`,
    };
  return { verdict: 'All quiet.', detail: `${read}${uptime}` };
}

// ---------------------------------------------------------------------------------------------
// Status chip and tab title. One vocabulary for the dashboard and the fallback page.
// ---------------------------------------------------------------------------------------------

export const DEFAULT_TITLE = 'optimon: live readings from a home server';
const STATUS_LABELS = {
  loading: 'Loading',
  live: 'Live',
  hot: 'Hot',
  stale: 'Stale',
  reconnecting: 'Reconnecting',
  offline: 'Unreachable',
  unavailable: 'No readings',
};

/**
 * The chip next to the wordmark: a state (it picks the dot and its colour) and the words that
 * carry the same meaning without colour. Only current readings get a temperature.
 */
export function statusChip(state, data = null) {
  const known = Object.hasOwn(STATUS_LABELS, state) ? state : 'loading';
  const reading = known === 'live' && data ? hottestReading(data) : null;
  if (!reading) return { state: known, text: STATUS_LABELS[known], temperature: null };
  const temperature = formatTemperature(reading.celsius);
  const chip = reading.celsius >= data.thermalWarnC ? 'hot' : 'live';
  return { state: chip, text: `${STATUS_LABELS[chip]} · ${temperature}`, temperature };
}

/** "34.0 °C · All quiet · optimon" for current readings, "Stale · optimon" otherwise. */
export function pageTitle(chip, verdict) {
  if (chip.state === 'loading') return DEFAULT_TITLE;
  if (chip.state !== 'live' && chip.state !== 'hot') return `${chip.text} · optimon`;
  const words = String(verdict ?? '')
    .trim()
    .replace(/[.…]+$/, '');
  return [chip.temperature, words, 'optimon'].filter(Boolean).join(' · ');
}

/**
 * The jobs of an export that overlap a window, clipped to it, oldest first. A running job lasts
 * until now; an interrupted one has no known end, so it shows only where it started.
 */
export function jobSpans(jobs, from, to, now) {
  if (!Array.isArray(jobs)) return [];
  return jobs.flatMap((job) => {
    const end = job.endedAt ?? (job.status === 'running' ? now : job.startedAt);
    if (end < from || job.startedAt > to) return [];
    return [{ ...job, from: Math.max(from, job.startedAt), to: Math.min(to, end) }];
  });
}

/** The job that ran at a moment: the latest to start of those that cover it, or null. */
export function jobAt(spans, at) {
  let found = null;
  for (const span of spans) if (span.from <= at && at <= span.to) found = span;
  return found;
}

/** How a job went, in a few words: "11 min", "failed after 2 min", "running for 3 min". */
export function jobOutcome(job, now) {
  if (job.status === 'interrupted') return 'interrupted by a restart';
  if (job.status === 'running') return `running for ${formatSpan(now - job.startedAt)}`;
  const took = formatDuration(job.endedAt - job.startedAt);
  return job.status === 'failed' ? `failed after ${took}` : took;
}

/** One job for a tooltip: its name, then how it went and its memory peak. */
export function jobLines(job, now) {
  const peak = job.peakMemoryBytes === null ? '' : ` · peak ${formatSize(job.peakMemoryBytes)}`;
  return [job.label, `${capitalFirst(jobOutcome(job, now))}${peak}`];
}

/** "failed after 2 min" becomes "Failed after 2 min". */
export function capitalFirst(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The jobs of a window for the text alternative: up to four by name, then how many more. */
export function jobsSentence(spans, now) {
  if (!spans.length) return '';
  const named = spans.slice(-4).map((job) => `${job.label} (${jobOutcome(job, now)})`);
  const more = spans.length - named.length;
  const list =
    named.length === 1
      ? named[0]
      : `${named.slice(0, -1).join(', ')}${more ? ', ' : ' and '}${named.at(-1)}`;
  const tail = more ? ` and ${plural(more, 'earlier one')}` : '';
  return `${plural(spans.length, 'job')} ran on the host in this period: ${list}${tail}. The bands on the chart mark when, and the list of jobs below the chart gives each one.`;
}
