import {
  COVERAGE_LEVELS,
  HOUR,
  LOCALE,
  MEMORY_STALL_PERCENT,
  METRIC_SPECS as METRICS,
  SAMPLE_MS,
  SPARK_HEIGHT,
  SPARK_WIDTH,
  WINDOWS,
  availableWindows,
  calendarSummary,
  calendarWeeks,
  clockSentence,
  coverageSentence,
  cpuRows,
  dayCoverageText,
  defaultWindow,
  describeAge,
  describeMachine,
  formatBytes,
  formatDay,
  formatFrequency,
  formatLoad,
  formatPercent,
  formatSize,
  formatSpan,
  formatTemperature,
  formatTenths,
  freshness,
  gapBetween,
  capitalFirst,
  hottestReading,
  jobAt,
  jobOutcome,
  jobLines,
  jobSpans,
  jobsSentence,
  memoryStall,
  nearestIndex,
  pageTitle,
  parseViewState,
  percentValue,
  plural,
  pressureRows,
  readingStates,
  runsAndGaps,
  sampleCountSentence,
  sensorName,
  seriesStart,
  sparkCaption,
  sparkLabel,
  sparkline,
  sparkPeriod,
  sparkWindow,
  statusChip,
  visibleGaps,
  summarySentence,
  temperatureBar,
  throttleSentence,
  timeTicks,
  valueScale,
  viewStateHash,
} from './chart-model.js?v=__ASSET_VERSION__';
import { isFallbackResponse } from './availability.js?v=__ASSET_VERSION__';

const POLL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 8_000;
const SVG_NS = 'http://www.w3.org/2000/svg';

const $ = (id) => document.getElementById(id);
// Dates use the same fixed locale as the numbers (a 24-hour clock), in the visitor's time zone.
const clock = new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit' });
const dayMonth = new Intl.DateTimeFormat(LOCALE, { day: 'numeric', month: 'short' });
const monthOnly = new Intl.DateTimeFormat(LOCALE, { month: 'short' });
const monthYear = new Intl.DateTimeFormat(LOCALE, { month: 'short', year: 'numeric' });
const dateOnly = new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium' });
const stamp = new Intl.DateTimeFormat(LOCALE, {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});
const shortStamp = new Intl.DateTimeFormat(LOCALE, {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

const setText = (id, value) => {
  $(id).textContent = value;
};

/** Show a reading, or an en dash (with its unit hidden) when the machine did not report one. */
function setValue(id, value) {
  const empty = value === null || value === undefined;
  setText(id, empty ? '–' : value);
  $(id).parentElement.toggleAttribute('data-empty', empty);
}

/** A size in MiB or GiB: the unit beside the value follows the size. */
function setSize(name, bytes) {
  const size = bytes === null || bytes === undefined ? null : formatBytes(bytes);
  setValue(`${name}-value`, size?.value);
  if (size) setText(`${name}-unit`, size.unit);
}

/** A missing reading has no bar: an empty determinate bar would announce 0%. */
function setBar(id, value) {
  const bar = $(id);
  bar.hidden = value === null || value === undefined;
  bar.value = value ?? 0;
}

/**
 * The temperature bar on its fixed 0 °C–100 °C scale, with a mark at the warning level. The bar
 * speaks the temperature, not a percentage; the mark is placed through the CSSOM, which the
 * strict CSP allows, and is hidden when the level is off the scale.
 */
function renderTemperatureBar(celsius, warnC) {
  const bar = temperatureBar(celsius, warnC);
  $('temp-scale').hidden = !bar;
  setBar('temp-bar', bar?.value);
  if (bar) $('temp-bar').setAttribute('aria-valuetext', bar.valueText);
  const tick = $('temp-warn-tick');
  tick.hidden = !bar || bar.warnAt === null;
  if (!tick.hidden) tick.style.left = `${bar.warnAt}%`;
  return bar;
}

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

let live = null; // { data, status, receivedAt, preview }
// The public archive. It shadows window.history, so the URL is always written through window.
let history = null;
let failures = 0;
let windowKey = null;
// A period asked for by the URL. It waits for the archive, which decides what is offered.
let requestedWindow = null;
let metric = 'cpu';
let selectedAt = null; // survives a history refresh, so the tooltip does not jump
let view = null; // geometry of the chart as last drawn
let lastState = null;
let requestId = 0;
let inflight = null;
let generation = 0;
let pollTimer = 0;
let readingsUnavailable = false;
let failureReason = null; // 'fallback', 'waiting', or unknown; only the latest failed poll counts.

// ---------------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------------

function setState(state, message) {
  document.body.dataset.state = state;
  // Only a change between fresh and out-of-date is worth interrupting a screen reader for.
  // The first state after loading is not a change.
  const states = ['live', 'stale', 'reconnecting', 'offline', 'unavailable'];
  const flipped = states.includes(lastState) && state !== lastState;
  if (flipped && states.includes(state) && message) setText('announce', message);
  lastState = state;
}

function setNotice(message, demo = false) {
  const element = $('notice');
  element.hidden = !message;
  element.dataset.demo = String(demo);
  element.textContent = message ?? '';
}

function renderStatusText() {
  $('current-readings').hidden = readingsUnavailable;
  $('temperature-readings').hidden = readingsUnavailable;
  $('offline-readings').hidden = !readingsUnavailable;
  // Uptimes from the last reading would contradict an unreachable machine.
  $('monitor-note').hidden = readingsUnavailable;
  if (readingsUnavailable) {
    if (failureReason === 'fallback') {
      setState('offline', 'The home server is unreachable.');
      setText('verdict', 'optiplex is currently unreachable.');
      setText(
        'detail',
        'The machine, the monitor or its connection may be unavailable. This page will reconnect automatically.',
      );
    } else if (failureReason === 'waiting') {
      setState('unavailable', 'Waiting for the first readings.');
      setText('verdict', live ? 'No fresh readings yet.' : 'No readings yet.');
      setText(
        'detail',
        'The dashboard is responding, but no readings are available yet. This page will keep trying.',
      );
    } else {
      setState('unavailable', 'Readings cannot be loaded right now.');
      setText('verdict', 'Can’t load readings right now.');
      setText(
        'detail',
        'Your connection, the dashboard or the monitor may be unavailable. This page will keep trying.',
      );
    }
    // The offline notice under the status already says what the graphs show; one is enough.
    setNotice(null);
    return;
  }
  if (!live) {
    setState('loading');
    setText('verdict', 'optimon');
    setText('detail', 'Loading the latest reading.');
    setNotice(null);
    return;
  }
  const f = freshness(live.status, live.receivedAt, performance.now());
  $('reading-age').hidden = f.state !== 'stale' && !failures;
  if (f.state === 'stale' || failures)
    setText(
      'reading-age',
      `Last recorded readings, received ${describeAge(f.age)}. These are not current readings.`,
    );
  if (f.state === 'stale') {
    setState('stale', 'These readings are out of date.');
    setText('verdict', 'No fresh readings.');
    setText(
      'detail',
      `The last one arrived ${describeAge(f.age)}. The machine, the monitor or the connection may be down; this page can't tell which.`,
    );
  } else if (failures) {
    setState('reconnecting', 'The latest update could not be loaded. Reconnecting.');
    setText('verdict', 'Reconnecting…');
    setText(
      'detail',
      `Showing the last reading, received ${describeAge(f.age)}. Trying again shortly.`,
    );
  } else {
    setState('live', 'Readings are current again.');
    const { verdict, detail } = describeMachine(live.data, f.age);
    setText('verdict', verdict);
    setText('detail', detail);
  }
  if (failures || !f.connected)
    setNotice(
      "The latest update couldn't be loaded. These are the last readings received; the page keeps trying.",
    );
  else if (live.preview)
    setNotice('Local preview with made-up sample data. This is not the real machine.', true);
  else setNotice(null);
}

/** The chip and the tab title repeat the status in a few words; neither is a live region. */
function renderChip() {
  const chip = statusChip(lastState, live?.data ?? null);
  $('status-chip').dataset.state = chip.state;
  setText('status-text', chip.text);
  document.body.dataset.hot = String(chip.state === 'hot');
  document.title = pageTitle(chip, $('verdict').textContent);
}

function renderStatus() {
  renderStatusText();
  renderChip();
}

// ---------------------------------------------------------------------------------------------
// Current readings
// ---------------------------------------------------------------------------------------------

function renderLive() {
  const { data } = live;
  const now = data.live;
  const reading = hottestReading(data);
  const states = readingStates(data);
  for (const [row, hot] of [
    ['row-cpu', states.cpu || states.throttled],
    ['row-memory', states.memory || states.memoryStall || states.memoryCritical],
    ['row-temperature', states.temperature],
    ['row-stall', states.memoryStall],
  ])
    $(row).dataset.state = hot ? 'hot' : 'ok';
  const cpus = now.cores ? plural(now.cores, 'logical CPU') : '';

  setValue('cpu-value', now.cpuPercent === null ? null : percentValue(now.cpuPercent));
  setBar('cpu-bar', now.cpuPercent);
  setText(
    'cpu-context',
    [
      cpus,
      states.cpuWarn ? 'at full load' : states.cpu ? 'working hard' : null,
      states.throttled ? 'throttled lately' : null,
    ]
      .filter(Boolean)
      .join(' · '),
  );

  const memory = now.memory;
  setSize('memory', memory?.used);
  setBar('memory-bar', memory?.percent);
  const memoryFlags = [
    states.memoryCritical ? 'critically low' : states.memory ? 'short on memory' : null,
    states.memoryStall ? 'stalling work' : null,
  ].filter(Boolean);
  setText(
    'memory-context',
    memory
      ? [
          `${formatPercent(memory.percent)} of ${formatSize(memory.total)}, ${formatSize(memory.available)} available`,
          ...memoryFlags,
        ].join(' · ')
      : ['Not reported.', ...memoryFlags].join(' · '),
  );

  setValue('temp-value', reading ? formatTenths(reading.celsius) : null);
  const bar = renderTemperatureBar(reading?.celsius, data.thermalWarnC);
  const level = formatTemperature(data.thermalWarnC);
  // The orange mark is a line at the warning level the words name; the bar's accessible name
  // gives its 0-100 °C scale, so the visible words stay short.
  setText(
    'temp-context',
    !reading
      ? 'No readable sensors.'
      : states.temperature
        ? `${sensorName(reading.label)}, above the ${level} warning level.`
        : `${sensorName(reading.label)}. Warning level ${level}.`,
  );

  // The reading the archive keeps: some task waiting for memory, over the last ten seconds.
  const waiting = now.pressure?.memory?.some.avg10 ?? null;
  setValue('stall-value', waiting === null ? null : percentValue(waiting));
  const stall = memoryStall(data);
  setText(
    'stall-context',
    waiting === null
      ? 'Not reported.'
      : [
          'Share of the last 10 s in which a task waited for memory.',
          stall === null
            ? null
            : `All tasks at once: ${formatPercent(stall)} of the last minute${states.memoryStall ? ', stalling work' : ''}.`,
        ]
          .filter(Boolean)
          .join(' '),
  );

  const load = now.load;
  setValue('load-value', load ? formatLoad(load[0]) : null);
  setText(
    'load-context',
    load
      ? `Averages over 1, 5 and 15 minutes: ${load.map(formatLoad).join(', ')}.`
      : 'Not reported.',
  );

  const swap = now.swap;
  setSize('swap', swap?.used);
  setBar('swap-bar', swap && swap.total > 0 ? swap.percent : null);
  setText(
    'swap-context',
    !swap
      ? 'Not reported.'
      : swap.total === 0
        ? 'No swap space is set up.'
        : `${formatPercent(swap.percent)} of ${formatSize(swap.total)}`,
  );
  const disk = now.disk;
  $('row-disk').hidden = !disk;
  setSize('disk', disk?.used);
  setBar('disk-bar', disk?.percent);
  setText(
    'disk-context',
    disk
      ? `${formatPercent(disk.percent)} of usable root filesystem space; ${formatSize(disk.available)} available. Reserved blocks are excluded from the percentage.`
      : 'Not reported.',
  );
  const details = now.cpuDetails;
  const percent = (v) => (v === null || v === undefined ? 'not reported' : formatPercent(v));
  setText(
    'cpu-detail-note',
    details
      ? `I/O wait ${percent(details.iowaitPercent)}. Steal ${percent(details.stealPercent)}. One-second readings, not interval averages.`
      : 'CPU detail was not reported.',
  );
  setText('cpu-clock-note', clockSentence(data));
  const throttle = throttleSentence(data);
  setText('cpu-throttle-note', throttle.text);
  $('cpu-throttle-note').dataset.hot = String(throttle.hot);
  // One row per logical CPU, with its core's temperature where the topology names the core.
  const coreRows = $('cpu-core-rows');
  coreRows.replaceChildren();
  for (const cpu of cpuRows(data)) {
    const row = document.createElement('tr');
    row.dataset.hot = String(cpu.hot);
    const name = document.createElement('th');
    name.scope = 'row';
    name.textContent = `CPU ${cpu.id}`;
    // A dash for what the machine did not report, as in the pressure table.
    const cells = [
      cpu.percent === null ? '–' : formatPercent(cpu.percent),
      cpu.mhz === null ? '–' : formatFrequency(cpu.mhz),
      cpu.celsius === null ? '–' : formatTemperature(cpu.celsius),
    ].map((text) => {
      const cell = document.createElement('td');
      cell.textContent = text;
      return cell;
    });
    // The warning colour is never the only signal; the Temperatures section flags it visibly.
    if (cpu.hot) {
      const flag = document.createElement('span');
      flag.className = 'sr-only';
      flag.textContent = ', above warning';
      cells[2].append(flag);
    }
    row.append(name, ...cells);
    coreRows.append(row);
  }
  const tasks =
    now.runnableTasks === null || now.runnableTasks === undefined
      ? 'Runnable tasks not reported.'
      : `${plural(now.runnableTasks, 'runnable task')}.`;
  setText(
    'process-note',
    `${tasks}${now.cores && now.load ? ` One-minute load per logical CPU: ${formatLoad(now.load[0] / now.cores)}.` : ''}`,
  );
  const memoryRows = $('memory-detail-rows');
  memoryRows.replaceChildren();
  for (const [key, label] of [
    ['free', 'Free'],
    ['cached', 'Page cache'],
    ['buffers', 'Buffers'],
    ['slab', 'Slab'],
    ['reclaimableSlab', 'Reclaimable slab'],
    ['unreclaimableSlab', 'Unreclaimable slab'],
    ['kernelStack', 'Kernel stacks'],
    ['pageTables', 'Page tables'],
  ]) {
    const row = document.createElement('tr');
    const name = document.createElement('td');
    name.textContent = label;
    const value = document.createElement('td');
    const bytes = now.memoryBreakdown?.[key];
    value.textContent = bytes === null || bytes === undefined ? '–' : formatSize(bytes);
    row.append(name, value);
    memoryRows.append(row);
  }

  renderPressure(data);

  const rows = [...now.temperatures].sort(
    (a, b) =>
      Number(b.label.startsWith('Package')) - Number(a.label.startsWith('Package')) ||
      a.label.localeCompare(b.label, LOCALE, { numeric: true }),
  );
  const body = $('sensor-rows');
  body.replaceChildren();
  for (const sensor of rows) {
    const hot = sensor.celsius >= data.thermalWarnC;
    const row = document.createElement('tr');
    if (sensor.label.startsWith('Package')) row.dataset.package = '';
    row.dataset.hot = String(hot);
    const label = document.createElement('td');
    label.textContent = sensorName(sensor.label);
    // Words as well as colour, so a screen reader or a colour-blind visitor knows which is hot.
    if (hot) {
      const flag = document.createElement('span');
      flag.className = 'flag';
      flag.textContent = ' · above warning';
      label.append(flag);
    }
    const value = document.createElement('td');
    value.textContent = formatTemperature(sensor.celsius);
    row.append(label, value);
    body.append(row);
  }
  if (!rows.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 2;
    cell.textContent = 'No readable temperature sensors.';
    row.append(cell);
    body.append(row);
  }
  setText(
    'sensor-note',
    `Counted as cool again at ${formatTemperature(data.thermalRecoverC)} or below.`,
  );

  setText(
    'monitor-note',
    `Host uptime: ${now.hostUptime === null ? 'not reported' : formatSpan(now.hostUptime * 1000)}. Monitor uptime: ${formatSpan(now.botUptime * 1000)}. Readings every minute.`,
  );
  renderArchiveNote();
}

/** The pressure stall table in the host detail: a dash for what the machine did not report. */
function renderPressure(data) {
  const reported = Boolean(data.live.pressure);
  const stall = memoryStall(data);
  setText(
    'pressure-note',
    !reported
      ? 'Pressure stall was not reported. It needs Linux pressure stall information (PSI).'
      : stall === null
        ? 'The share of time tasks waited for each resource.'
        : `The share of time tasks waited for each resource. From ${formatPercent(MEMORY_STALL_PERCENT)} on “Memory · all” over 1 minute, memory is stalling work.`,
  );
  const body = $('pressure-rows');
  body.replaceChildren();
  if (!reported) return;
  for (const row of pressureRows(data)) {
    const line = document.createElement('tr');
    line.dataset.hot = String(row.hot);
    const name = document.createElement('th');
    name.scope = 'row';
    name.textContent = row.label;
    if (row.hot) {
      const flag = document.createElement('span');
      flag.className = 'flag';
      flag.textContent = ' · above warning';
      name.append(flag);
    }
    line.append(name);
    for (const value of row.values) {
      const cell = document.createElement('td');
      cell.textContent = value === null ? '–' : formatPercent(value);
      line.append(cell);
    }
    body.append(line);
  }
}

function renderArchiveNote() {
  if (!live) return;
  setText(
    'version',
    history?.firstAt != null
      ? `optimon v${live.data.version}. ${plural(history.totalSamples, 'reading')} since ${dateOnly.format(new Date(history.firstAt))}.`
      : `optimon v${live.data.version}`,
  );
}

function renderAvailability() {
  const availability = history?.availability;
  for (const days of [7, 30]) {
    const period = availability?.windows.find((value) => value.days === days);
    setText(
      `availability-${days}`,
      period?.coveragePercent === null || period?.coveragePercent === undefined
        ? '–'
        : formatPercent(period.coveragePercent),
    );
    setText(
      `availability-${days}-note`,
      coverageSentence(
        period,
        period?.observedFrom == null ? '' : shortStamp.format(period.observedFrom),
      ),
    );
  }
  setText(
    'availability-updated',
    availability
      ? `Archive summary as of ${stamp.format(availability.generatedAt)}.`
      : 'Availability will appear after a compatible history export.',
  );
  const list = $('gap-list');
  list.replaceChildren();
  const gaps = availability?.windows.find((value) => value.days === 30)?.recentGaps ?? [];
  for (const gap of gaps) {
    const item = document.createElement('li');
    item.textContent = `Last reading ${stamp.format(gap.lastSeenAt)}; ${gap.resumedAt === null ? 'no newer reading at export time' : `next reading ${stamp.format(gap.resumedAt)}`}. About ${formatSpan(gap.durationMs)} without readings within the window.`;
    list.append(item);
  }
  if (!gaps.length) {
    const item = document.createElement('li');
    item.textContent =
      availability?.firstAt === null || !availability
        ? 'No recorded history yet.'
        : 'No gaps over 3.5 minutes in the observed 30-day period.';
    list.append(item);
  }
}

// ---------------------------------------------------------------------------------------------
// Coverage calendar: one square per day, Monday at the top of each week's column
// ---------------------------------------------------------------------------------------------

// The drawn calendar: its squares by day index, the days, and the selected index (-1: none).
let calendar = null;

function renderCalendarLegend() {
  const legend = $('calendar-legend');
  legend.replaceChildren();
  for (const [level, words] of COVERAGE_LEVELS) {
    const item = document.createElement('li');
    const swatch = document.createElement('span');
    swatch.className = 'calendar-swatch';
    swatch.dataset.level = level;
    const label = document.createElement('span');
    label.textContent = words;
    item.append(swatch, label);
    legend.append(item);
  }
}

/** "Mon, 28 Dec 2026", or with "(so far)" for the last day, which runs until the export. */
function dayHeading(index) {
  const day = formatDay(calendar.entries[index].day);
  return index === calendar.entries.length - 1 ? `${day} (so far)` : day;
}

function renderCalendar() {
  const daily = history?.availability?.daily ?? null;
  const keep = calendar?.entries[calendar.selected]?.day ?? null;
  clearDay();
  calendar = null;
  setText('calendar-summary', calendarSummary(daily));
  const grid = $('calendar-grid');
  const rows = $('calendar-rows');
  grid.replaceChildren();
  rows.replaceChildren();
  // Nothing to step through: no focus stop and no empty box.
  $('calendar').hidden = !daily?.length;
  if (!daily?.length) return;
  const { weeks, months } = calendarWeeks(daily);
  // Placed through the CSSOM, which the strict CSP allows: column 1 holds the weekday names,
  // row 1 the month names.
  const place = (element, column, row) => {
    element.style.gridColumn = column;
    element.style.gridRow = row;
    grid.append(element);
  };
  for (const [row, name] of [
    [0, 'Mon'],
    [2, 'Wed'],
    [4, 'Fri'],
  ]) {
    const label = document.createElement('span');
    label.className = 'calendar-weekday';
    label.textContent = name;
    place(label, '1', String(row + 2));
  }
  for (const month of months) {
    const label = document.createElement('span');
    label.className = 'calendar-month';
    label.textContent = month.label;
    place(label, `${month.column + 2} / span 2`, '1');
  }
  const cells = [];
  weeks.forEach((week, column) =>
    week.forEach((day, row) => {
      if (!day) return;
      const cell = document.createElement('span');
      cell.className = 'calendar-cell';
      cell.dataset.level = day.level;
      cell.dataset.index = String(day.index);
      cells[day.index] = cell;
      place(cell, String(column + 2), String(row + 2));
    }),
  );
  calendar = { cells, entries: daily, selected: -1 };
  // The same days in words, newest first, for reading and for screen readers.
  for (let index = daily.length - 1; index >= 0; index--) {
    const row = document.createElement('tr');
    const head = document.createElement('th');
    head.scope = 'row';
    head.textContent = dayHeading(index);
    const value = document.createElement('td');
    value.textContent = dayCoverageText(daily[index].coveragePercent);
    row.append(head, value);
    rows.append(row);
  }
  const index = keep === null ? -1 : daily.findIndex((entry) => entry.day === keep);
  if (index >= 0) selectDay(index);
}

function selectDay(index, { speak = false } = {}) {
  const cell = calendar?.cells[index];
  if (!cell) return;
  const previous = calendar.cells[calendar.selected];
  if (previous) delete previous.dataset.selected;
  calendar.selected = index;
  cell.dataset.selected = 'true';
  const heading = dayHeading(index);
  const detail = dayCoverageText(calendar.entries[index].coveragePercent);
  const tip = $('calendar-tip');
  const strong = document.createElement('strong');
  strong.textContent = heading;
  const span = document.createElement('span');
  span.textContent = detail;
  tip.replaceChildren(strong, span);
  tip.hidden = false;
  // Above the square, or below it in the top rows; never past either side of the box.
  const half = tip.offsetWidth / 2;
  const x = cell.offsetLeft + cell.offsetWidth / 2;
  tip.style.left = `${Math.max(half, Math.min($('calendar').clientWidth - half, x))}px`;
  const above = cell.offsetTop - tip.offsetHeight - 6;
  tip.style.top = `${above >= 0 ? above : cell.offsetTop + cell.offsetHeight + 6}px`;
  if (speak) setText('calendar-live', `${heading}: ${detail}.`);
}

function clearDay() {
  $('calendar-tip').hidden = true;
  if (!calendar) return;
  const previous = calendar.cells[calendar.selected];
  if (previous) delete previous.dataset.selected;
  calendar.selected = -1;
}

// ---------------------------------------------------------------------------------------------
// Sparklines: the last hour in each reading row
// ---------------------------------------------------------------------------------------------

function renderSparklines() {
  const recent = sparkWindow(history);
  const period = sparkPeriod(recent, (at) => clock.format(at));
  const warnC = live?.data.thermalWarnC ?? null;
  for (const metric of ['cpu', 'memory', 'temperature', 'memoryStall']) {
    const model = sparkline(recent, metric, warnC, seriesStart(history, metric));
    const chart = $(`spark-${metric}`);
    chart.setAttribute('aria-label', sparkLabel(metric, model, period.spoken));
    setText(`spark-${metric}-note`, sparkCaption(metric, model, period.shown));
    chart.replaceChildren();
    // Stretches without readings are hatched, as in the history chart; no line crosses them.
    if (model.gaps.length) {
      const pattern = svg('pattern', {
        id: `spark-${metric}-hatch`,
        width: 6,
        height: 6,
        patternUnits: 'userSpaceOnUse',
        patternTransform: 'rotate(45)',
      });
      pattern.append(svg('line', { x1: 0, y1: 0, x2: 0, y2: 6, class: 'spark-hatch' }));
      const defs = svg('defs');
      defs.append(pattern);
      chart.append(defs);
    }
    for (const gap of model.gaps)
      chart.append(
        svg('rect', {
          x: gap.x0,
          y: 0,
          width: Math.max(0, gap.x1 - gap.x0),
          height: SPARK_HEIGHT,
          fill: `url(#spark-${metric}-hatch)`,
        }),
      );
    for (const d of model.areas) chart.append(svg('path', { d, class: 'spark-area' }));
    if (model.warnY !== null)
      chart.append(
        svg('line', {
          x1: 0,
          x2: SPARK_WIDTH,
          y1: model.warnY,
          y2: model.warnY,
          class: 'spark-warn',
        }),
      );
    for (const d of model.lines) chart.append(svg('path', { d, class: 'spark-line' }));
    // A lone reading is a zero-length line: its round ends draw a dot that stays round when the
    // box is stretched.
    for (const dot of model.dots)
      chart.append(
        svg('path', { d: `M${dot.x},${dot.y}L${dot.x},${dot.y}`, class: 'spark-line spark-dot' }),
      );
  }
}

// ---------------------------------------------------------------------------------------------
// History chart
// ---------------------------------------------------------------------------------------------

function currentWindow() {
  return history && windowKey ? (history.windows.find((w) => w.key === windowKey) ?? null) : null;
}

function svg(tag, attributes = {}, text) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

function tickLabel(at, unit, span) {
  const date = new Date(at);
  if (unit === 'M') return date.getMonth() === 0 ? monthYear.format(date) : monthOnly.format(date);
  if (unit === 'd') return dayMonth.format(date);
  const midnight = date.getHours() === 0 && date.getMinutes() === 0;
  return midnight && span > 12 * HOUR ? dayMonth.format(date) : clock.format(date);
}

function renderChart() {
  const box = $('chart');
  const canvas = $('chart-svg');
  const keep = selectedAt;
  clearSelection();
  selectedAt = keep;
  canvas.replaceChildren();
  view = null;
  const w = currentWindow();
  const width = Math.round(box.clientWidth);
  const height = Math.round(box.clientHeight);
  const empty = $('chart-empty');
  if (width < 80 || height < 80) return;
  canvas.setAttribute('viewBox', `0 0 ${width} ${height}`);

  const spec = METRICS[metric];
  if (!w || !(w.to > w.from)) {
    empty.hidden = false;
    empty.textContent = history
      ? 'Nothing recorded for this period yet.'
      : 'Waiting for the first history export.';
    return;
  }

  const values = w.points.map((p) => p[metric]).filter((v) => v !== null && v !== undefined);
  const scale = valueScale(metric, values, live?.data.thermalWarnC ?? null);
  const labels = scale.ticks.map((t) => spec.tick(t));
  const left = Math.ceil(Math.max(...labels.map((l) => l.length)) * 7.4) + 14;
  const right = width - 10;
  const top = 14;
  const bottom = height - 30;
  const x = (t) => left + ((t - w.from) / (w.to - w.from)) * (right - left);
  const y = (v) => bottom - ((v - scale.min) / (scale.max - scale.min)) * (bottom - top);
  const span = w.to - w.from;

  const { runs, gaps } = runsAndGaps(w.points, metric, w.from, w.to);
  const drawn = runs.flat().map((p) => ({ at: p.at, value: p.value, x: x(p.at), y: y(p.value) }));
  empty.hidden = drawn.length > 0;
  if (!drawn.length) empty.textContent = `No ${spec.name.toLowerCase()} readings in this period.`;

  const defs = svg('defs');
  const hatch = svg('pattern', {
    id: 'gap-hatch',
    width: 7,
    height: 7,
    patternUnits: 'userSpaceOnUse',
    patternTransform: 'rotate(45)',
  });
  hatch.append(svg('line', { x1: 0, y1: 0, x2: 0, y2: 7, class: 'hatch-line' }));
  defs.append(hatch);
  canvas.append(defs);

  scale.ticks.forEach((tick, i) => {
    canvas.append(
      svg('line', { x1: left, x2: right, y1: y(tick), y2: y(tick), class: i ? 'grid' : 'axis' }),
      svg(
        'text',
        { x: left - 8, y: y(tick) + 4, 'text-anchor': 'end', class: 'tick-label' },
        labels[i],
      ),
    );
  });

  const maxTicks = Math.max(2, Math.min(7, Math.floor((right - left) / 96)));
  const time = timeTicks(w.from, w.to, maxTicks);
  for (const tick of time.ticks) {
    const px = x(tick);
    const anchor = px < left + 22 ? 'start' : px > right - 22 ? 'end' : 'middle';
    canvas.append(
      svg('line', { x1: px, x2: px, y1: bottom, y2: bottom + 5, class: 'axis' }),
      svg(
        'text',
        { x: px, y: bottom + 21, 'text-anchor': anchor, class: 'tick-label' },
        tickLabel(tick, time.unit, span),
      ),
    );
  }

  // Stretches with no readings are hatched. Time before the archive began, or before memory stall
  // was recorded, is not an outage.
  const earliest = seriesStart(history, metric) ?? w.from;
  const drawnGaps = [];
  for (const { from, to } of visibleGaps(gaps, earliest, w.from, w.to, w.points.length)) {
    const x0 = Math.max(left, x(from));
    const x1 = Math.min(right, x(to));
    drawnGaps.push({ from, to, x0, x1 });
    canvas.append(
      svg('rect', { x: x0, y: top, width: x1 - x0, height: bottom - top, fill: 'url(#gap-hatch)' }),
    );
    if (x1 - x0 >= 120) {
      const mid = (x0 + x1) / 2;
      canvas.append(
        svg('rect', {
          x: mid - 46,
          y: (top + bottom) / 2 - 11,
          width: 92,
          height: 22,
          class: 'gap-label-bg',
        }),
        svg(
          'text',
          { x: mid, y: (top + bottom) / 2 + 5, 'text-anchor': 'middle', class: 'gap-label' },
          'No readings',
        ),
      );
    }
  }

  // Jobs on the host: a light band behind the line and a bar above the plot, from start to end.
  // An interrupted job has no known end and gets a thin mark where it started.
  const drawnJobs = [];
  for (const job of jobSpans(history.jobs, w.from, w.to, history.generatedAt)) {
    // At least 2 px wide; at the right edge the mark grows to the left instead of shrinking.
    const start = Math.max(left, x(job.from));
    const width = Math.max(2, Math.min(right, x(job.to)) - start);
    const x1 = Math.min(right, start + width);
    const x0 = x1 - width;
    drawnJobs.push({ ...job, x0, x1 });
    const kind = `job-${job.status}`;
    canvas.append(
      svg('rect', {
        x: x0,
        y: top,
        width: x1 - x0,
        height: bottom - top,
        class: `job-band ${kind}`,
      }),
      svg('rect', { x: x0, y: top - 9, width: x1 - x0, height: 5, class: `job-bar ${kind}` }),
    );
  }

  // The CPU warning level, and on the memory chart the critical level as a share of this host's
  // memory: dashed like the temperature's, and only when the scale reaches them.
  const levels = [];
  const cpuWarn = live?.data.cpuWarnPercent;
  if (metric === 'cpu' && cpuWarn != null)
    levels.push([cpuWarn, `Warning level ${formatPercent(cpuWarn)}`]);
  const critical = live?.data.memoryCriticalBytes;
  const total = live?.data.live.memory?.total;
  if (metric === 'memory' && critical != null && total > critical)
    levels.push([100 * (1 - critical / total), `Critical: ${formatSize(critical)} available`]);
  for (const [level, label] of levels) {
    if (level > scale.max || level < scale.min) continue;
    canvas.append(
      svg('line', { x1: left, x2: right, y1: y(level), y2: y(level), class: 'warn-line' }),
      svg('text', { x: right, y: y(level) - 6, 'text-anchor': 'end', class: 'warn-label' }, label),
    );
  }

  const warn = live?.data.thermalWarnC;
  if (metric === 'temperature' && warn != null && warn <= scale.max && warn >= scale.min) {
    canvas.append(
      svg('line', { x1: left, x2: right, y1: y(warn), y2: y(warn), class: 'warn-line' }),
      svg(
        'text',
        { x: right, y: y(warn) - 6, 'text-anchor': 'end', class: 'warn-label' },
        `Warning level ${formatTemperature(warn)}`,
      ),
    );
  }

  for (const run of runs) {
    if (run.length === 1) {
      canvas.append(svg('circle', { cx: x(run[0].at), cy: y(run[0].value), r: 2.5, class: 'dot' }));
      continue;
    }
    const d = run
      .map((p, i) => `${i ? 'L' : 'M'}${x(p.at).toFixed(1)},${y(p.value).toFixed(1)}`)
      .join('');
    canvas.append(svg('path', { d, class: 'series' }));
  }

  const cursor = svg('line', { y1: top, y2: bottom, class: 'cursor' });
  const marker = svg('circle', { r: 4.5, class: 'marker' });
  cursor.setAttribute('visibility', 'hidden');
  marker.setAttribute('visibility', 'hidden');
  canvas.append(cursor, marker);

  view = {
    width,
    height,
    left,
    right,
    top,
    bottom,
    drawn,
    xs: drawn.map((p) => p.x),
    gaps: drawnGaps,
    jobs: drawnJobs,
    slice: span / Math.max(1, w.points.length),
    cursor,
    marker,
    selected: -1,
  };
  if (selectedAt !== null && drawn.length)
    select(
      nearestIndex(
        drawn.map((p) => p.at),
        selectedAt,
      ),
    );
}

function showTip(x, y, lines) {
  const tip = $('tip');
  tip.replaceChildren();
  const heading = document.createElement('strong');
  heading.textContent = lines[0];
  const detail = document.createElement('span');
  detail.textContent = lines[1];
  tip.append(heading, detail);
  tip.hidden = false;
  const half = tip.offsetWidth / 2;
  const clampedX = Math.max(half + 2, Math.min(view.width - half - 2, x));
  tip.style.left = `${clampedX}px`;
  const above = y - tip.offsetHeight - 12;
  tip.style.top = `${Math.max(0, y < view.height / 2 || above < 0 ? y + 14 : above)}px`;
}

function select(index, { speak = false } = {}) {
  if (!view || !view.drawn[index]) return;
  const previous = view.drawn[view.selected] ?? null;
  const point = view.drawn[index];
  const spec = METRICS[metric];
  view.selected = index;
  selectedAt = point.at;
  view.cursor.setAttribute('x1', point.x);
  view.cursor.setAttribute('x2', point.x);
  view.cursor.setAttribute('visibility', 'visible');
  view.marker.setAttribute('cx', point.x);
  view.marker.setAttribute('cy', point.y);
  view.marker.setAttribute('visibility', 'visible');
  const average = view.slice > 1.5 * SAMPLE_MS ? ` · ${formatSpan(view.slice)} average` : '';
  const heading = stamp.format(point.at);
  const job = jobAt(view.jobs, point.at);
  const detail = `${spec.name} ${spec.format(point.value)}${average}${job ? ` · during ${job.label}` : ''}`;
  showTip(point.x, point.y, [heading, detail]);
  if (!speak) return;
  // The arrow keys step over stretches without readings; say so instead of jumping silently.
  const skipped = previous ? gapBetween(view.gaps, previous.at, point.at) : 0;
  setText(
    'chart-live',
    `${heading}: ${detail}.${skipped ? ` Jumped over a gap of ${formatSpan(skipped)} without readings.` : ''}`,
  );
}

function selectGap(gap, x) {
  if (!view) return;
  selectedAt = null;
  view.selected = -1;
  view.cursor.setAttribute('visibility', 'hidden');
  view.marker.setAttribute('visibility', 'hidden');
  showTip(x, view.top + 8, [
    'No readings',
    `${shortStamp.format(gap.from)} to ${shortStamp.format(gap.to)}`,
  ]);
}

/** A job's bar above the plot: its name, how it went and its memory peak. */
function selectJob(job, x) {
  if (!view) return;
  selectedAt = null;
  view.selected = -1;
  view.cursor.setAttribute('visibility', 'hidden');
  view.marker.setAttribute('visibility', 'hidden');
  showTip(x, view.top, jobLines(job, history.generatedAt));
}

function clearSelection() {
  selectedAt = null;
  $('tip').hidden = true;
  if (view) {
    view.selected = -1;
    view.cursor.setAttribute('visibility', 'hidden');
    view.marker.setAttribute('visibility', 'hidden');
  }
}

function pointAt(event) {
  if (!view) return;
  const box = $('chart-svg').getBoundingClientRect();
  const x = event.clientX - box.left;
  const y = event.clientY - box.top;
  // Above the plot, the bars of the jobs; the latest to start wins where they overlap.
  const job = y < view.top ? view.jobs.findLast((j) => x >= j.x0 - 3 && x <= j.x1 + 3) : undefined;
  const gap = view.gaps.find((g) => x >= g.x0 && x <= g.x1);
  if (job) selectJob(job, x);
  else if (gap) selectGap(gap, x);
  else if (view.drawn.length) select(nearestIndex(view.xs, x));
}

// ---------------------------------------------------------------------------------------------
// History text and table
// ---------------------------------------------------------------------------------------------

function renderHistoryText() {
  const w = currentWindow();
  const spec = METRICS[metric];
  if (!w) {
    setText('summary', '');
    setText('chart-note', '');
    return;
  }
  setText('summary', summarySentence(metric, w.key, w[metric], spec.format));
  const notes = [sampleCountSentence(w.count)];
  const slice = (w.to - w.from) / Math.max(1, w.points.length);
  if (slice > 1.5 * SAMPLE_MS)
    notes.push(
      `The line shows the average of each ${formatSpan(slice)} slice, so a short peak looks lower on it than the highest single reading.`,
    );
  const { gaps } = runsAndGaps(w.points, metric, w.from, w.to);
  const start = seriesStart(history, metric);
  if (visibleGaps(gaps, start, w.from, w.to, w.points.length).length)
    notes.push('Hatched stretches have no readings.');
  if (metric === 'memoryStall' && start === Number.POSITIVE_INFINITY)
    notes.push('Memory stall has no archived readings yet.');
  else if (metric === 'memoryStall' && start > w.from)
    notes.push(
      `Memory stall is archived since ${shortStamp.format(start)}; the time before has no reading and is not a gap.`,
    );
  const jobs = jobsSentence(
    jobSpans(history.jobs, w.from, w.to, history.generatedAt),
    history.generatedAt,
  );
  if (jobs) notes.push(jobs);
  if (live && live.data.generatedAt - history.generatedAt > 600_000)
    notes.push(
      `The history is ${formatSpan(live.data.generatedAt - history.generatedAt)} behind the live readings.`,
    );
  setText('chart-note', notes.join(' '));
}

function renderTable() {
  const w = currentWindow();
  const body = $('table-body');
  body.replaceChildren();
  if (!w) return;
  const wide = w.to - w.from > 36 * HOUR;
  const fmt = wide ? shortStamp : clock;
  const cell = (text, header = false) => {
    const element = document.createElement(header ? 'th' : 'td');
    if (header) element.scope = 'row';
    element.textContent = text;
    return element;
  };
  const keys = ['cpu', 'memory', 'temperature', 'memoryStall'];
  // An older export has no memory stall at all; that reads as no reading, like a gap.
  const value = (point, key) => point[key] ?? null;
  for (const point of w.points) {
    if (keys.every((key) => value(point, key) === null)) continue;
    const row = document.createElement('tr');
    row.append(
      cell(fmt.format(point.at), true),
      ...keys.map((key) =>
        cell(value(point, key) === null ? '–' : METRICS[key].format(value(point, key))),
      ),
    );
    body.append(row);
  }
  const phrase = WINDOWS.find((x) => x.key === w.key)?.phrase ?? '';
  setText(
    'table-caption',
    `Averages per time slice over ${phrase}. Slices without a reading are left out.`,
  );
}

// ---------------------------------------------------------------------------------------------
// Period and metric, mirrored in the URL fragment
// ---------------------------------------------------------------------------------------------

/** Take the period and metric from a shared link. Other fragments (#main) are not views. */
function readViewState() {
  const state = parseViewState(window.location.hash);
  if (!state) return false;
  if (state.metric) metric = state.metric;
  if (state.window) requestedWindow = state.window;
  return true;
}

/** Keep the URL in step with the view. replaceState adds no history entry and never reloads. */
function writeViewState() {
  const hash = viewStateHash(windowKey ?? requestedWindow, metric);
  if (window.location.hash !== hash) window.history.replaceState(window.history.state, '', hash);
}

function syncControls() {
  const keys = availableWindows(history);
  for (const button of document.querySelectorAll('[data-window]'))
    button.hidden = !keys.includes(button.dataset.window);
  // One option is not a choice: a young archive only offers "All", so show no control at all.
  $('windows').hidden = keys.length < 2;
  // A shared period is applied once the archive is known. One it does not cover yet (a link
  // to "1y" while the archive is young) falls back quietly, and the URL says what is shown.
  let resolved = false;
  if (requestedWindow && keys.length) {
    if (keys.includes(requestedWindow)) windowKey = requestedWindow;
    requestedWindow = null;
    resolved = true;
  }
  if (!keys.includes(windowKey)) windowKey = keys.length ? defaultWindow(keys) : null;
  if (resolved && parseViewState(window.location.hash)) writeViewState();
  for (const button of document.querySelectorAll('[data-window]'))
    button.setAttribute('aria-pressed', String(button.dataset.window === windowKey));
  for (const button of document.querySelectorAll('[data-metric]'))
    button.setAttribute('aria-pressed', String(button.dataset.metric === metric));
}

/** Every job of the period, also those the sentence leaves out, for keyboards and screen readers. */
function renderJobs() {
  const w = currentWindow();
  const jobs = w ? jobSpans(history.jobs, w.from, w.to, history.generatedAt) : [];
  const body = $('jobs-body');
  body.replaceChildren();
  $('jobs-details').hidden = jobs.length === 0;
  if (!jobs.length) return;
  // A clock time alone only for a time on the last day of the period; a job may start long
  // before the period it overlaps, and then its date matters.
  const lastDay = new Date(w.to - 1).toDateString();
  const when = (at) =>
    w.to - w.from <= 36 * HOUR && new Date(at).toDateString() === lastDay
      ? clock.format(at)
      : shortStamp.format(at);
  const cell = (text, header = false) => {
    const element = document.createElement(header ? 'th' : 'td');
    if (header) element.scope = 'row';
    element.textContent = text;
    return element;
  };
  for (const job of jobs) {
    const ended =
      job.endedAt !== null
        ? when(job.endedAt)
        : job.status === 'running'
          ? 'Still running'
          : 'Not recorded';
    const row = document.createElement('tr');
    row.append(
      cell(job.label, true),
      cell(when(job.startedAt)),
      cell(ended),
      cell(capitalFirst(jobOutcome(job, history.generatedAt))),
      cell(job.peakMemoryBytes === null ? '–' : formatSize(job.peakMemoryBytes)),
    );
    body.append(row);
  }
  const phrase = WINDOWS.find((x) => x.key === w.key)?.phrase ?? '';
  setText('jobs-caption', `${plural(jobs.length, 'job')} over ${phrase}, oldest first.`);
}

function renderHistory() {
  renderArchiveNote();
  renderAvailability();
  renderCalendar();
  renderSparklines();
  syncControls();
  renderChart();
  renderHistoryText();
  renderTable();
  renderJobs();
}

for (const button of document.querySelectorAll('[data-window]'))
  button.addEventListener('click', () => {
    windowKey = button.dataset.window;
    requestedWindow = null;
    selectedAt = null;
    renderHistory();
    writeViewState();
  });
for (const button of document.querySelectorAll('[data-metric]'))
  button.addEventListener('click', () => {
    metric = button.dataset.metric;
    renderHistory();
    writeViewState();
  });
window.addEventListener('hashchange', () => {
  if (!readViewState()) return;
  selectedAt = null;
  renderHistory();
});

const chartBox = $('chart');
chartBox.addEventListener('pointerdown', pointAt);
chartBox.addEventListener('pointermove', (event) => {
  if (event.pointerType !== 'touch' || event.buttons) pointAt(event);
});
chartBox.addEventListener('pointerleave', (event) => {
  if (event.pointerType !== 'touch') clearSelection();
});
// A touch selection stays until the next tap lands somewhere else.
document.addEventListener('pointerdown', (event) => {
  if (!chartBox.contains(event.target)) clearSelection();
});
chartBox.addEventListener('blur', clearSelection);
chartBox.addEventListener('keydown', (event) => {
  if (!view?.drawn.length) return;
  const last = view.drawn.length - 1;
  let next = null;
  if (event.key === 'ArrowLeft') next = view.selected < 0 ? last : Math.max(0, view.selected - 1);
  else if (event.key === 'ArrowRight')
    next = view.selected < 0 ? last : Math.min(last, view.selected + 1);
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = last;
  else if (event.key === 'Escape') {
    clearSelection();
    return;
  } else return;
  event.preventDefault();
  select(next, { speak: true });
});

const calendarBox = $('calendar');
/** The day index of the square under the pointer, or -1 between squares. */
const dayAt = (event) => {
  const index = event.target?.dataset?.index;
  return index === undefined ? -1 : Number(index);
};
calendarBox.addEventListener('pointerdown', (event) => {
  const index = dayAt(event);
  if (index >= 0) selectDay(index);
  else clearDay();
});
calendarBox.addEventListener('pointermove', (event) => {
  if (event.pointerType === 'touch') return;
  const index = dayAt(event);
  if (index >= 0 && index !== calendar?.selected) selectDay(index);
});
calendarBox.addEventListener('pointerleave', (event) => {
  if (event.pointerType !== 'touch') clearDay();
});
// A tapped day stays until the next tap lands somewhere else.
document.addEventListener('pointerdown', (event) => {
  if (!calendarBox.contains(event.target)) clearDay();
});
calendarBox.addEventListener('blur', clearDay);
// Up and down step a day, left and right a week, as the squares are laid out.
const DAY_STEPS = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 };
calendarBox.addEventListener('keydown', (event) => {
  if (!calendar) return;
  const last = calendar.entries.length - 1;
  const step = DAY_STEPS[event.key];
  let next;
  if (step !== undefined)
    next = calendar.selected < 0 ? last : Math.min(last, Math.max(0, calendar.selected + step));
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = last;
  else if (event.key === 'Escape') {
    clearDay();
    return;
  } else return;
  event.preventDefault();
  selectDay(next, { speak: true });
});

let frame = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    if (
      !view ||
      view.width !== Math.round(chartBox.clientWidth) ||
      view.height !== Math.round(chartBox.clientHeight)
    )
      renderChart();
  });
}).observe(chartBox);

// ---------------------------------------------------------------------------------------------
// Privacy dialog
// ---------------------------------------------------------------------------------------------

const dialog = $('privacy-dialog');
$('privacy-open').addEventListener('click', () => dialog.showModal());
$('privacy-close').addEventListener('click', () => dialog.close());
// The dialog has no padding of its own, so only the backdrop targets it. A text selection
// dragged across paragraphs ends on their wrapper, and must also start on the backdrop.
let pressedBackdrop = false;
dialog.addEventListener('pointerdown', (event) => {
  pressedBackdrop = event.target === dialog;
});
dialog.addEventListener('click', (event) => {
  if (event.target === dialog && pressedBackdrop) dialog.close();
  pressedBackdrop = false;
});

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------

class ResponseError extends Error {
  constructor(response) {
    super(`HTTP ${response.status}`);
    this.reason = isFallbackResponse(response)
      ? 'fallback'
      : response.status === 503 && response.headers.get('X-Optimon-Origin') === 'dashboard'
        ? 'waiting'
        : null;
  }
}

async function request(path, signal, options = {}) {
  const response = await fetch(path, {
    signal,
    credentials: 'omit',
    redirect: 'error',
    ...options,
  });
  if (!response.ok || (path === '/api/live' && isFallbackResponse(response)))
    throw new ResponseError(response);
  return response;
}

/** History changes every five minutes, so it is fetched only when /api/live says there is more. */
async function syncHistory(signal) {
  const wanted = live.data.historyGeneratedAt;
  if (wanted === null || wanted === undefined || history?.generatedAt === wanted) return;
  try {
    const next = await (await request('/api/history', signal, { cache: 'no-cache' })).json();
    if (signal.aborted) return;
    if (!Array.isArray(next?.windows)) throw new Error('Unsupported history');
    history = next;
    renderHistory();
  } catch {
    // Keep whatever history is already on screen; the next poll tries again.
  }
}

async function poll() {
  const id = ++requestId;
  inflight?.abort();
  const controller = new AbortController();
  inflight = controller;
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await request('/api/live', controller.signal, { cache: 'no-store' });
    const payload = await response.json();
    if (id !== requestId) return;
    if (payload?.data?.schema !== 1 || !payload.status) throw new Error('Unsupported data');
    live = {
      data: payload.data,
      status: payload.status,
      receivedAt: performance.now(),
      preview: response.headers.get('X-Optimon-Preview') === 'sample-data',
    };
    failures = 0;
    readingsUnavailable = false;
    failureReason = null;
    renderLive();
    renderStatus();
    await syncHistory(controller.signal);
    if (id === requestId) renderHistoryText();
  } catch (error) {
    if (id !== requestId || document.hidden) return;
    failures++;
    // A browser/network/parse failure cannot establish that the home origin is unreachable.
    failureReason = error instanceof ResponseError ? error.reason : null;
    // One slow response must not hide a previously loaded reading. Label it during the retry.
    readingsUnavailable = !live || failures >= 2;
    renderStatus();
  } finally {
    clearTimeout(timeout);
    if (inflight === controller) inflight = null;
  }
}

async function cycle(current) {
  if (current !== generation || document.hidden) return;
  await poll();
  if (current === generation && !document.hidden)
    pollTimer = setTimeout(() => cycle(current), POLL_MS);
}

function restart() {
  generation++;
  clearTimeout(pollTimer);
  inflight?.abort();
  if (!document.hidden) cycle(generation);
}

document.addEventListener('visibilitychange', restart);
window.addEventListener('online', restart);
setInterval(() => {
  if (!document.hidden) renderStatus();
}, 10_000);

readViewState();
renderCalendarLegend();
renderStatus();
renderHistory();
restart();
