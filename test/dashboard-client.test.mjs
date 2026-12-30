import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';

let instance = 0;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NBSP = '\u00a0';
const WJ = '\u2060';
function reading(ageSeconds = 0, overrides = {}) {
  const at = Date.now() - ageSeconds * 1000;
  return {
    status: { state: ageSeconds > 180 ? 'stale' : 'live', ageSeconds },
    data: {
      schema: 1,
      version: '0.3.1',
      generatedAt: at,
      historyGeneratedAt: at,
      thermalWarnC: 80,
      thermalRecoverC: 75,
      live: {
        capturedAt: at,
        hostUptime: 3600,
        botUptime: 600,
        cpuPercent: 4.2,
        cores: 6,
        memory: { used: 1024 ** 3, total: 8 * 1024 ** 3, available: 7 * 1024 ** 3, percent: 12.5 },
        swap: null,
        load: [0.1, 0.2, 0.3],
        temperatures: [{ label: 'Package id 0', celsius: 31 }],
        ...overrides,
      },
      history: { firstAt: at - 10 * MINUTE },
    },
  };
}
function history(at) {
  const aggregate = { count: 2, min: 4, mean: 4.5, max: 5 };
  return {
    generatedAt: at,
    firstAt: at - 10 * MINUTE,
    lastAt: at,
    totalSamples: 2,
    windows: [
      {
        key: 'all',
        from: at - 10 * MINUTE,
        to: at + 1,
        count: 2,
        cpu: aggregate,
        memory: aggregate,
        temperature: aggregate,
        points: [0, 1].map((i) => ({
          at: at - i * MINUTE,
          cpu: 4 + i,
          memory: 12,
          temperature: 31,
        })),
      },
    ],
  };
}

/** An eight-day archive: it offers 1h, 6h, 24h, 7d and All, but not 30d or 1y. */
function weekArchive(at) {
  const aggregate = { count: 2, min: 30, mean: 31, max: 32 };
  const window = (key, minutes) => ({
    key,
    from: at - minutes * MINUTE,
    to: at + 1,
    count: 2,
    cpu: aggregate,
    memory: aggregate,
    temperature: aggregate,
    points: [1, 0].map((i) => ({ at: at - i * MINUTE, cpu: 4 + i, memory: 12, temperature: 31 })),
  });
  return {
    generatedAt: at,
    firstAt: at - 8 * DAY,
    lastAt: at,
    totalSamples: 24944,
    windows: [
      window('1h', 60),
      window('6h', 360),
      window('24h', 1440),
      window('7d', 10080),
      window('all', 8 * 1440),
    ],
  };
}

/** Run the actual entry module: imports, polling, status changes and history rendering. */
async function client(t, fetcher, { hash = '' } = {}) {
  const scheduled = new Map();
  const intervals = new Map();
  const elements = new Map();
  const windowListeners = new Map();
  const replaced = [];
  let sequence = 0;
  let now = 1000;
  const node = () => ({
    hidden: false,
    textContent: '',
    dataset: {},
    style: {},
    children: [],
    attributes: new Map(),
    listeners: new Map(),
    closed: 0,
    parentElement: { toggleAttribute() {} },
    clientWidth: 640,
    clientHeight: 280,
    addEventListener(name, fn) {
      this.listeners.set(name, fn);
    },
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    },
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    },
    toggleAttribute() {},
    replaceChildren(...children) {
      this.children = children;
    },
    append(...children) {
      this.children.push(...children);
    },
    showModal() {},
    close() {
      this.closed++;
    },
    contains() {
      return false;
    },
  });
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) elements.set(match[1], node());
  const element = (id) => {
    assert.ok(elements.has(id), `dashboard element ${id} exists in the real HTML`);
    return elements.get(id);
  };
  // The real period and metric buttons, so clicks and aria-pressed can be followed.
  const buttons = [...html.matchAll(/<button[^>]*\bdata-(window|metric)="([^"]+)"/g)].map(
    ([, kind, key]) => Object.assign(node(), { dataset: { [kind]: key } }),
  );
  const button = (kind, key) => buttons.find((b) => b.dataset[kind] === key);
  const document = {
    hidden: false,
    title: 'optimon: live readings from a home server',
    body: { dataset: {} },
    getElementById: element,
    querySelectorAll: (selector) =>
      buttons.filter((b) => b.dataset[selector.match(/^\[data-(window|metric)\]$/)?.[1]]),
    addEventListener() {},
    createElement: node,
    createElementNS: node,
  };
  const location = { hash };
  const globals = {
    document,
    window: {
      location,
      history: {
        state: null,
        replaceState(_state, _title, url) {
          replaced.push(url);
          location.hash = url;
        },
      },
      addEventListener(name, fn) {
        windowListeners.set(name, fn);
      },
    },
    ResizeObserver: class {
      observe() {}
    },
    requestAnimationFrame() {},
    cancelAnimationFrame() {},
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    scheduled.set(++sequence, { fn, ms });
    return sequence;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => scheduled.delete(id));
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    intervals.set(++sequence, { fn, ms });
    return sequence;
  });
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'fetch', fetcher);
  let source = await readFile(new URL('../web/dashboard.js', import.meta.url), 'utf8');
  for (const file of ['chart-model.js', 'availability.js'])
    source = source.replace(
      `./${file}?v=__ASSET_VERSION__`,
      new URL(`../web/${file}`, import.meta.url).href,
    );
  source += '\n//# sourceURL=optimon-dashboard-client.js';
  await import(
    `data:text/javascript;base64,${Buffer.from(source).toString('base64')}#${++instance}`
  );
  await setImmediate();
  return {
    element,
    document,
    button,
    location,
    replaced,
    pressed: () =>
      buttons
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => Object.values(b.dataset)[0]),
    click: (kind, key) => button(kind, key).listeners.get('click')(),
    navigate(next) {
      location.hash = next;
      windowListeners.get('hashchange')();
    },
    async poll() {
      const timer = [...scheduled].find(([, timer]) => timer.ms === 30_000);
      assert.ok(timer, 'the real client scheduled its next poll');
      scheduled.delete(timer[0]);
      await timer[1].fn();
    },
    tick(ms) {
      now += ms;
      for (const timer of intervals.values()) timer.fn();
    },
  };
}

test('a new visitor with a three-day-old export sees labelled stale readings and loaded history', async (t) => {
  const payload = reading(3 * 86400);
  let historyCalls = 0;
  const ui = await client(t, async (path) => {
    if (path === '/api/history') historyCalls++;
    return Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload);
  });
  assert.equal(ui.document.body.dataset.state, 'stale');
  assert.equal(ui.element('verdict').textContent, 'No fresh readings.');
  assert.match(ui.element('reading-age').textContent, /Last recorded readings.*3 days ago/);
  assert.equal(ui.element('reading-age').hidden, false);
  assert.equal(ui.element('current-readings').hidden, false);
  assert.equal(historyCalls, 1);
  assert.ok(ui.element('table-body').children.length > 0, 'history renders after the stale state');
});

test('an open tab turns stale as readings age even if the next export never arrives', async (t) => {
  const payload = reading();
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  assert.equal(ui.document.body.dataset.state, 'live');
  ui.tick(190_000);
  assert.equal(ui.document.body.dataset.state, 'stale');
  assert.match(ui.element('reading-age').textContent, /Last recorded readings/);
  assert.equal(ui.element('reading-age').hidden, false);
  assert.match(ui.element('detail').textContent, /last one arrived 3 minutes ago/);
});

test('one failed poll labels cached readings as reconnecting and a good poll clears the warning', async (t) => {
  const payload = reading();
  let failed = false;
  const ui = await client(t, async (path) => {
    if (path === '/api/live' && failed)
      return Response.json({ data: null }, { status: 503, headers: { 'X-Optimon-Fallback': '1' } });
    return Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload);
  });
  failed = true;
  await ui.poll();
  assert.equal(ui.document.body.dataset.state, 'reconnecting');
  assert.equal(ui.element('current-readings').hidden, false);
  assert.equal(ui.element('temperature-readings').hidden, false);
  assert.equal(ui.element('offline-readings').hidden, true);
  assert.equal(ui.element('reading-age').hidden, false);
  assert.match(ui.element('reading-age').textContent, /Last recorded readings/);
  assert.equal(ui.element('notice').hidden, false);
  failed = false;
  await ui.poll();
  assert.equal(ui.document.body.dataset.state, 'live');
  assert.equal(ui.element('reading-age').hidden, true);
  assert.equal(ui.element('notice').hidden, true);
});

test('repeated failures hide current readings, retain history and recover cleanly through stale data', async (t) => {
  let payload = reading();
  let failed = false;
  const ui = await client(t, async (path) => {
    if (path === '/api/live' && failed) throw new Error('unreachable');
    return Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload);
  });
  const table = [...ui.element('table-body').children];
  failed = true;
  await ui.poll();
  await ui.poll();
  assert.equal(ui.document.body.dataset.state, 'unavailable');
  assert.equal(ui.element('verdict').textContent, 'Can’t load readings right now.');
  assert.ok(!ui.element('detail').textContent.includes('home server is unreachable'));
  assert.equal(ui.element('current-readings').hidden, true);
  assert.equal(ui.element('temperature-readings').hidden, true);
  assert.equal(ui.element('offline-readings').hidden, false);
  assert.deepEqual(ui.element('table-body').children, table, 'cached history stays on screen');
  failed = false;
  payload = reading(3 * 86400);
  await ui.poll();
  assert.equal(ui.document.body.dataset.state, 'stale');
  assert.equal(ui.element('verdict').textContent, 'No fresh readings.');
  assert.equal(ui.element('current-readings').hidden, false);
  assert.equal(ui.element('temperature-readings').hidden, false);
  assert.equal(ui.element('offline-readings').hidden, true);
  assert.match(ui.element('reading-age').textContent, /3 days ago/);
  payload = reading();
  await ui.poll();
  assert.equal(ui.document.body.dataset.state, 'live');
  assert.equal(ui.element('reading-age').hidden, true);
});

test('unreadable metrics display dashes while a measured zero remains a real reading', async (t) => {
  let payload = reading(0, { cpuPercent: null, memory: null, temperatures: [] });
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  for (const id of ['cpu-value', 'memory-value', 'temp-value'])
    assert.equal(ui.element(id).textContent, '–');
  assert.match(ui.element('memory-context').textContent, /Not reported/);
  for (const id of ['cpu-bar', 'memory-bar', 'temp-bar', 'swap-bar'])
    assert.equal(ui.element(id).hidden, true, `${id} is hidden rather than announcing 0%`);
  payload = reading(0, { cpuPercent: 0 });
  await ui.poll();
  assert.equal(ui.element('cpu-value').textContent, '0');
  assert.equal(ui.element('cpu-bar').hidden, false, 'a measured zero keeps its bar');
});

test('a new visitor without any successful response immediately sees unavailable readings', async (t) => {
  const ui = await client(t, async () => Response.json({ data: null }, { status: 503 }));
  assert.equal(ui.document.body.dataset.state, 'unavailable');
  assert.equal(ui.element('verdict').textContent, 'Can’t load readings right now.');
  assert.equal(ui.element('current-readings').hidden, true);
  assert.ok(!ui.element('announce').textContent.includes('home server is unreachable'));
  assert.equal(ui.element('temperature-readings').hidden, true);
  assert.equal(ui.element('offline-readings').hidden, false);
});

test('a healthy home app waiting for its first export keeps the no-readings message across polls', async (t) => {
  let payload = null;
  const ui = await client(t, async (path) => {
    if (!payload)
      return Response.json(
        { status: { state: 'unavailable' }, data: null },
        { status: 503, headers: { 'X-Optimon-Origin': 'dashboard' } },
      );
    return Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload);
  });
  for (let i = 0; i < 3; i++) {
    assert.equal(ui.document.body.dataset.state, 'unavailable');
    assert.equal(ui.element('verdict').textContent, 'No readings yet.');
    assert.match(ui.element('detail').textContent, /dashboard is responding/);
    assert.equal(ui.element('current-readings').hidden, true);
    await ui.poll();
  }
  payload = reading();
  await ui.poll();
  assert.equal(ui.document.body.dataset.state, 'live');
  assert.equal(ui.element('current-readings').hidden, false);
});

test('only a fallback-marked response attributes an outage to home, and later network errors clear that claim', async (t) => {
  const payload = reading();
  let mode = 'live';
  const ui = await client(t, async (path) => {
    if (path === '/api/live') {
      if (mode === 'network') throw new TypeError('Failed to fetch');
      if (mode === 'fallback')
        return Response.json(
          { status: { state: 'unavailable' }, data: null },
          { status: 503, headers: { 'X-Optimon-Fallback': '1' } },
        );
    }
    return Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload);
  });
  mode = 'fallback';
  await ui.poll();
  assert.equal(ui.element('verdict').textContent, 'Reconnecting…');
  await ui.poll();
  assert.equal(ui.element('verdict').textContent, 'optiplex is currently unreachable.');
  assert.match(ui.element('announce').textContent, /home server is unreachable/);
  mode = 'network';
  await ui.poll();
  assert.equal(ui.element('verdict').textContent, 'Can’t load readings right now.');
  assert.ok(!ui.element('announce').textContent.includes('home server is unreachable'));
  assert.equal(ui.element('current-readings').hidden, true);
  assert.ok(!ui.element('notice').textContent.includes('connection was lost'));
  mode = 'live';
  await ui.poll();
  assert.equal(ui.document.body.dataset.state, 'live');
  assert.equal(ui.element('current-readings').hidden, false);
});

test('new live details preserve measured zero, unknown per-core values and optional disk visibility', async (t) => {
  let payload = reading(0, {
    cpuDetails: {
      iowaitPercent: 0,
      stealPercent: null,
      perCore: [
        { id: 0, percent: 0 },
        { id: 1, percent: null },
      ],
    },
    runnableTasks: 0,
    memoryBreakdown: { free: 0 },
    disk: { used: 0, available: 10 * 1024 ** 3, total: 10 * 1024 ** 3, percent: 0 },
  });
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  assert.equal(ui.element('row-disk').hidden, false);
  assert.equal(ui.element('disk-value').textContent, '0');
  assert.equal(ui.element('disk-unit').textContent, 'MiB');
  assert.match(ui.element('cpu-detail-note').textContent, /I\/O wait 0%.*Steal not reported/);
  const cores = ui.element('cpu-core-rows').children;
  assert.equal(cores[0].children[0].textContent, 'CPU 0');
  assert.equal(cores[0].children[1].textContent, '0%');
  assert.equal(cores[1].children[1].textContent, '–');
  assert.match(ui.element('process-note').textContent, /^0 runnable tasks/);
  assert.equal(ui.element('memory-detail-rows').children[0].children[1].textContent, '0\u00a0MiB');
  payload = reading(0, { disk: null });
  await ui.poll();
  assert.equal(ui.element('row-disk').hidden, true);
});

test('pressure stall keeps a measured zero, shows a dash for what was not reported, and no CPU "all"', async (t) => {
  const averages = (avg10, avg60, avg300) => ({ avg10, avg60, avg300 });
  let payload = reading(0, {
    pressure: {
      cpu: { some: averages(1.36, 2.38, 2.75), full: null },
      memory: { some: averages(0, 0.05, 0.01), full: averages(0, 0, 0) },
      io: null,
    },
  });
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  const rows = () =>
    ui.element('pressure-rows').children.map((row) => row.children.map((cell) => cell.textContent));
  assert.deepEqual(rows(), [
    ['CPU · some', '1.4%', '2.4%', '2.8%'],
    ['Memory · some', '0%', '0.1%', '0%'],
    ['Memory · all', '0%', '0%', '0%'],
    ['I/O · some', '–', '–', '–'],
    ['I/O · all', '–', '–', '–'],
  ]);
  assert.equal(ui.element('pressure-rows').children[0].children[0].scope, 'row');
  assert.match(
    ui.element('pressure-note').textContent,
    /From 5\.0% on “Memory · all” over 1 minute/,
  );
  assert.equal(ui.element('verdict').textContent, 'All quiet.');
  // An older export without pressure stall: no rows, and the page says why.
  payload = reading();
  await ui.poll();
  assert.deepEqual(rows(), []);
  assert.match(ui.element('pressure-note').textContent, /^Pressure stall was not reported\./);
});

test('the CPU detail gives each CPU its clock and its core temperature, and names recent throttling', async (t) => {
  const throttle = (recent) => ({
    coreEvents: 3,
    packageEvents: 1,
    coreMs: 1400,
    packageMs: 350,
    recent,
  });
  let payload = reading(0, {
    cpuDetails: {
      iowaitPercent: 0,
      stealPercent: 0,
      perCore: [
        { id: 0, percent: 1 },
        { id: 1, percent: 0 },
        { id: 2, percent: 7.5 },
      ],
    },
    // Hyper-threads 0 and 1 share core 0; cpu2 sits on core 4.
    cpuClock: {
      perCpu: [
        { id: 0, packageId: 0, coreId: 0, mhz: 2573 },
        { id: 1, packageId: 0, coreId: 0, mhz: 800 },
        { id: 2, packageId: 0, coreId: 4, mhz: null },
      ],
      averageMhz: 1687,
      minMhz: 800,
      maxMhz: 3300,
    },
    throttle: throttle({ coreEvents: 0, packageEvents: 0, minutes: 60 }),
    temperatures: [
      { label: 'Package id 0', celsius: 40 },
      { label: 'Core 0', celsius: 38 },
      { label: 'Core 4', celsius: 82 },
    ],
  });
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  const rows = () =>
    ui.element('cpu-core-rows').children.map((row) => row.children.map((cell) => cell.textContent));
  assert.deepEqual(rows(), [
    ['CPU 0', '1.0%', `2,573${NBSP}MHz`, `38.0${NBSP}°C`],
    ['CPU 1', '0%', `800${NBSP}MHz`, `38.0${NBSP}°C`],
    ['CPU 2', '7.5%', '–', `82.0${NBSP}°C`],
  ]);
  const hot = ui.element('cpu-core-rows').children[2];
  assert.equal(hot.dataset.hot, 'true');
  assert.equal(hot.children[3].children[0].textContent, ', above warning');
  assert.equal(hot.children[0].scope, 'row');
  assert.equal(
    ui.element('cpu-clock-note').textContent,
    `Clock 1,687${NBSP}MHz on average, a recent estimate that moves with the load. Hardware range 800–${WJ}3,300${NBSP}MHz.`,
  );
  assert.equal(
    ui.element('cpu-throttle-note').textContent,
    `Thermal throttling: 3 core events (1.4${NBSP}s) and 1 package event (350${NBSP}ms) since boot; none in the last hour.`,
  );
  assert.equal(ui.element('cpu-throttle-note').dataset.hot, 'false');
  assert.equal(ui.element('row-cpu').dataset.state, 'ok');
  assert.equal(ui.element('cpu-context').textContent, '6 logical CPUs');
  // Throttling in the last hour: in words in the CPU row and the detail, and in colour.
  payload = reading(0, { throttle: throttle({ coreEvents: 2, packageEvents: 0, minutes: 60 }) });
  await ui.poll();
  assert.equal(ui.element('row-cpu').dataset.state, 'hot');
  assert.equal(ui.element('cpu-context').textContent, '6 logical CPUs · throttled lately');
  assert.match(
    ui.element('cpu-throttle-note').textContent,
    /^Thermal throttling in the last hour: 2 core events and 0 package events\./,
  );
  assert.equal(ui.element('cpu-throttle-note').dataset.hot, 'true');
  // An older export without the CPU tree or counters: no guessed core, and the page says so.
  payload = reading(0, {
    cpuDetails: { iowaitPercent: 0, stealPercent: 0, perCore: [{ id: 0, percent: 4 }] },
  });
  await ui.poll();
  assert.deepEqual(rows(), [['CPU 0', '4.0%', '–', '–']]);
  assert.equal(ui.element('cpu-clock-note').textContent, 'The CPU clock was not reported.');
  assert.equal(ui.element('cpu-throttle-note').textContent, 'Thermal throttling was not reported.');
  assert.equal(ui.element('row-cpu').dataset.state, 'ok');
});

test('stalled memory is named in words as well as colour', async (t) => {
  const averages = (avg10, avg60, avg300) => ({ avg10, avg60, avg300 });
  const payload = reading(0, {
    pressure: {
      cpu: { some: averages(0, 0, 0), full: null },
      memory: { some: averages(30, 22.5, 9), full: averages(9.84, 7.21, 3.06) },
      io: { some: averages(0, 0, 0), full: averages(0, 0, 0) },
    },
  });
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  assert.equal(ui.element('verdict').textContent, 'Memory is stalling work.');
  assert.match(
    ui.element('detail').textContent,
    /^Every running task waited for memory 7\.2% of the last minute, with 12\.5% of memory in use\./,
  );
  assert.equal(ui.element('row-memory').dataset.state, 'hot');
  assert.equal(
    ui.element('memory-context').textContent,
    `12.5% of 8.0${NBSP}GiB, 7.0${NBSP}GiB available · stalling work`,
  );
  const stalled = ui.element('pressure-rows').children[2];
  assert.equal(stalled.dataset.hot, 'true');
  assert.equal(stalled.children[0].children[0].textContent, ' · above warning');
  assert.equal(ui.element('pressure-rows').children[1].dataset.hot, 'false');
  assert.equal(ui.document.title, `31.0${NBSP}°C · Memory is stalling work · optimon`);
});

test('availability renders observed coverage and dated monitoring gaps as historical data', async (t) => {
  const payload = reading();
  const at = payload.data.generatedAt;
  const archive = history(at);
  archive.availability = {
    generatedAt: at,
    firstAt: at - 3600_000,
    lastAt: at,
    windows: [7, 30].map((days) => ({
      days,
      observedFrom: at - 3600_000,
      coveragePercent: 50,
      observedMs: 60 * MINUTE,
      coveredMs: 30 * MINUTE,
      missingMs: 30 * MINUTE,
      gapCount: 1,
      recentGaps: [
        { lastSeenAt: at - 3600_000, resumedAt: at - 30 * MINUTE, durationMs: 28.5 * MINUTE },
      ],
    })),
  };
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  assert.equal(ui.element('availability-7').textContent, '50.0%');
  // Elapsed time, not observed time: the sentence says how much of it had no readings.
  assert.match(
    ui.element('availability-30-note').textContent,
    /^Over the last 1\sh 0\smin \(since .+\), about 30\smin had no readings, beyond the 90-second allowance/,
  );
  assert.match(ui.element('availability-30-note').textContent, /\. 1 gap over 3\.5 minutes\.$/);
  assert.doesNotMatch(ui.element('availability-30-note').textContent, /observed|gaps over|NaN/);
  assert.match(ui.element('availability-updated').textContent, /^Archive summary as of/);
  assert.match(
    ui.element('gap-list').children[0].textContent,
    /next reading.*29\smin without readings/,
  );
});

test('the coverage calendar draws a square per day with its words, and unknown is never 0%', async (t) => {
  const payload = reading();
  const at = payload.data.generatedAt;
  const archive = history(at);
  // Ten days to Tuesday 29 December, as the machine counts them: two before the archive, a day
  // off, then partial and full days.
  const coverage = [null, null, 0, 12.5, 75, 99.2, 100, 100, 100, 87.5];
  archive.availability = {
    generatedAt: at,
    firstAt: at - 8 * DAY,
    lastAt: at,
    windows: [7, 30].map((days) => ({
      days,
      observedFrom: at - days * DAY,
      coveragePercent: 90,
      observedMs: days * DAY,
      coveredMs: days * DAY * 0.9,
      missingMs: days * DAY * 0.1,
      gapCount: 1,
      recentGaps: [],
    })),
    daily: coverage.map((coveragePercent, i) => ({
      day: `2026-12-${20 + i}`,
      coveragePercent,
    })),
  };
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  assert.equal(ui.element('calendar').hidden, false);
  assert.equal(
    ui.element('calendar-summary').textContent,
    'Sun, 20 Dec 2026 to Tue, 29 Dec 2026 (so far): 4 days at 99% or more, 2 days at 50% to 99%, 1 day under 50% and 1 day without readings. 2 days came before the archive began.',
  );
  // Weekday names in the first column, months above, then one square per day in its week.
  const children = ui.element('calendar-grid').children;
  const named = (name) => children.filter((child) => child.className === name);
  assert.deepEqual(
    named('calendar-weekday').map((child) => [child.textContent, child.style.gridRow]),
    [
      ['Mon', '2'],
      ['Wed', '4'],
      ['Fri', '6'],
    ],
  );
  assert.deepEqual(
    named('calendar-month').map((child) => [child.textContent, child.style.gridColumn]),
    [['Dec', '2 / span 2']],
  );
  const cells = named('calendar-cell');
  assert.deepEqual(
    cells.map((cell) => cell.dataset.level),
    ['unknown', 'unknown', 'none', 'some', 'most', 'full', 'full', 'full', 'full', 'most'],
  );
  // Sunday 20 December closes the first week; Monday 21 December opens the second.
  assert.deepEqual(
    cells.slice(0, 2).map((cell) => [cell.style.gridColumn, cell.style.gridRow]),
    [
      ['2', '8'],
      ['3', '2'],
    ],
  );
  // The table: newest first, every day in words.
  const rows = ui
    .element('calendar-rows')
    .children.map((row) => row.children.map((cell) => cell.textContent));
  assert.equal(rows.length, 10);
  assert.deepEqual(rows[0], ['Tue, 29 Dec 2026 (so far)', '87.5% covered']);
  assert.deepEqual(rows.at(-3), ['Tue, 22 Dec 2026', 'No readings']);
  assert.deepEqual(rows.at(-1), ['Sun, 20 Dec 2026', 'Not recorded yet']);
  assert.ok(rows.every(([, words]) => !/^0%/.test(words)));
  // The legend names every band in words beside its swatch.
  assert.deepEqual(
    ui
      .element('calendar-legend')
      .children.map((item) => [item.children[0].dataset.level, item.children[1].textContent]),
    [
      ['full', '99% or more'],
      ['most', '50% to 99%'],
      ['some', 'Under 50%'],
      ['none', 'No readings'],
      ['unknown', 'Not recorded yet'],
    ],
  );
  // Keyboard: the first key picks the last day; up and down step a day, left and right a week.
  const keydown = ui.element('calendar').listeners.get('keydown');
  const press = (key) => keydown({ key, preventDefault() {} });
  press('ArrowLeft');
  assert.equal(
    ui.element('calendar-live').textContent,
    'Tue, 29 Dec 2026 (so far): 87.5% covered.',
  );
  assert.equal(cells[9].dataset.selected, 'true');
  press('ArrowLeft');
  assert.equal(ui.element('calendar-live').textContent, 'Tue, 22 Dec 2026: No readings.');
  assert.equal(cells[9].dataset.selected, undefined);
  press('ArrowDown');
  assert.equal(ui.element('calendar-live').textContent, 'Wed, 23 Dec 2026: 12.5% covered.');
  press('ArrowUp');
  press('ArrowUp');
  assert.equal(ui.element('calendar-live').textContent, 'Mon, 21 Dec 2026: Not recorded yet.');
  press('Home');
  assert.equal(ui.element('calendar-live').textContent, 'Sun, 20 Dec 2026: Not recorded yet.');
  press('ArrowLeft');
  assert.equal(cells[0].dataset.selected, 'true', 'the first day stays the first');
  // The same words in the tooltip, for a pointer.
  ui.element('calendar').listeners.get('pointerdown')({ target: cells[5] });
  assert.equal(ui.element('calendar-tip').hidden, false);
  assert.deepEqual(
    ui.element('calendar-tip').children.map((child) => child.textContent),
    ['Fri, 25 Dec 2026', '99.2% covered'],
  );
  press('Escape');
  assert.equal(ui.element('calendar-tip').hidden, true);
  assert.equal(cells[5].dataset.selected, undefined);
});

test('an export without the calendar shows none and says so, with no empty stop for the keyboard', async (t) => {
  const payload = reading();
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  assert.equal(ui.element('calendar').hidden, true);
  assert.match(ui.element('calendar-summary').textContent, /after a compatible history export/);
  assert.deepEqual(ui.element('calendar-grid').children, []);
  assert.deepEqual(ui.element('calendar-rows').children, []);
  ui.element('calendar').listeners.get('keydown')({
    key: 'End',
    preventDefault() {
      assert.fail('no calendar, no key handling');
    },
  });
});

test('first archived reading waits for an elapsed interval without claiming missing history', async (t) => {
  const payload = reading();
  const at = payload.data.generatedAt;
  const archive = history(at);
  archive.availability = {
    generatedAt: at,
    firstAt: at,
    lastAt: at,
    windows: [7, 30].map((days) => ({
      days,
      observedFrom: at,
      observedMs: 0,
      coveredMs: 0,
      missingMs: 0,
      coveragePercent: null,
      gapCount: 0,
      recentGaps: [],
    })),
  };
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  assert.equal(ui.element('availability-7').textContent, '–');
  assert.match(
    ui.element('availability-7-note').textContent,
    /waiting for elapsed monitoring time/,
  );
  assert.doesNotMatch(ui.element('availability-7-note').textContent, /No archived readings/);
  assert.match(
    ui.element('chart-note').textContent,
    /archived readings.*not an uptime measurement/,
  );
});

test('an unreachable home shows one notice and no uptimes from the last reading', async (t) => {
  const payload = reading();
  let failed = false;
  const ui = await client(t, async (path) => {
    if (path === '/api/live' && failed)
      return Response.json(
        { status: { state: 'unavailable' }, data: null },
        { status: 503, headers: { 'X-Optimon-Fallback': '1' } },
      );
    return Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload);
  });
  assert.equal(ui.element('monitor-note').hidden, false);
  failed = true;
  await ui.poll();
  await ui.poll();
  assert.equal(ui.document.body.dataset.state, 'offline');
  // The offline note replaces the readings; no second warning repeats it above them.
  assert.equal(ui.element('offline-readings').hidden, false);
  assert.equal(ui.element('notice').hidden, true);
  assert.equal(ui.element('monitor-note').hidden, true);
  failed = false;
  await ui.poll();
  assert.equal(ui.element('monitor-note').hidden, false);
});

test('numbers, sizes and counts use one en-GB style with real plurals and logical CPUs', async (t) => {
  const payload = reading(0, {
    cores: 1,
    runnableTasks: 1,
    cpuPercent: 100,
    memory: {
      used: 512 * 1024 ** 2,
      total: 8 * 1024 ** 3,
      available: 7.5 * 1024 ** 3,
      percent: 6.25,
    },
    swap: { used: 0, total: 4 * 1024 ** 3, available: 4 * 1024 ** 3, percent: 0 },
    load: [0.08, 0.2, 1234.5],
    temperatures: [{ label: 'Package id 0', celsius: 28 }],
  });
  const archive = { ...history(payload.data.generatedAt), totalSamples: 24944 };
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  assert.equal(ui.element('cpu-value').textContent, '100');
  assert.equal(ui.element('cpu-context').textContent, '1 logical CPU · working hard');
  assert.equal(ui.element('memory-value').textContent, '512');
  assert.equal(ui.element('memory-unit').textContent, 'MiB');
  assert.equal(
    ui.element('memory-context').textContent,
    `6.3% of 8.0${NBSP}GiB, 7.5${NBSP}GiB available`,
  );
  assert.equal(ui.element('swap-value').textContent, '0');
  assert.equal(ui.element('swap-unit').textContent, 'MiB');
  assert.equal(ui.element('swap-context').textContent, `0% of 4.0${NBSP}GiB`);
  assert.equal(ui.element('temp-value').textContent, '28.0');
  assert.equal(ui.element('sensor-rows').children[0].children[1].textContent, `28.0${NBSP}°C`);
  assert.equal(ui.element('load-value').textContent, '0.08');
  assert.equal(
    ui.element('load-context').textContent,
    'Averages over 1, 5 and 15 minutes: 0.08, 0.20, 1,234.50.',
  );
  assert.equal(
    ui.element('process-note').textContent,
    '1 runnable task. One-minute load per logical CPU: 0.08.',
  );
  assert.match(ui.element('version').textContent, /^optimon v0\.3\.1\. 24,944 readings since /);
  assert.doesNotMatch(ui.element('cpu-context').textContent, /cores/);
});

test('hot readings are named in words as well as colour', async (t) => {
  const payload = reading(0, {
    cpuPercent: 85,
    memory: {
      used: 7.5 * 1024 ** 3,
      total: 8 * 1024 ** 3,
      available: 0.5 * 1024 ** 3,
      percent: 93.75,
    },
    temperatures: [
      { label: 'Core 0', celsius: 31 },
      { label: 'Package id 0', celsius: 82 },
    ],
  });
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  for (const row of ['row-cpu', 'row-memory', 'row-temperature'])
    assert.equal(ui.element(row).dataset.state, 'hot', row);
  assert.equal(ui.element('cpu-context').textContent, '6 logical CPUs · working hard');
  assert.equal(
    ui.element('memory-context').textContent,
    `93.8% of 8.0${NBSP}GiB, 512${NBSP}MiB available · short on memory`,
  );
  assert.equal(
    ui.element('temp-context').textContent,
    `CPU package, above the 80.0${NBSP}°C warning level.`,
  );
  const [hot, cool] = ui.element('sensor-rows').children;
  assert.equal(hot.dataset.hot, 'true');
  assert.equal(hot.children[0].children[0].textContent, ' · above warning');
  assert.equal(cool.dataset.hot, 'false');
  assert.equal(cool.children[0].children.length, 0);
  assert.equal(ui.element('status-chip').dataset.state, 'hot');
  assert.equal(ui.element('status-text').textContent, `Hot · 82.0${NBSP}°C`);
  assert.equal(ui.document.title, `82.0${NBSP}°C · Running hot · optimon`);
  assert.equal(ui.document.body.dataset.hot, 'true');
});

test('the temperature bar spans 0 °C to 100 °C with a mark at the published warning level', async (t) => {
  let payload = reading(0, { temperatures: [{ label: 'Package id 0', celsius: 46 }] });
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload),
  );
  const bar = ui.element('temp-bar');
  const tick = ui.element('temp-warn-tick');
  // 46 °C fills 46% of the bar, not 46/80 of it, and says so in degrees rather than percent.
  assert.equal(bar.hidden, false);
  assert.equal(ui.element('temp-scale').hidden, false);
  assert.equal(bar.value, 46);
  assert.equal(bar.getAttribute('aria-valuetext'), `46.0${NBSP}°C`);
  assert.equal(tick.hidden, false);
  assert.equal(tick.style.left, '80%');
  assert.equal(ui.element('temp-context').textContent, `CPU package. Warning level 80.0${NBSP}°C.`);

  // The mark and the words follow the level the export publishes.
  payload = reading(0, { temperatures: [{ label: 'Package id 0', celsius: 71 }] });
  payload.data.thermalWarnC = 70;
  await ui.poll();
  assert.equal(bar.value, 71);
  assert.equal(tick.style.left, '70%');
  assert.equal(ui.element('row-temperature').dataset.state, 'hot');
  assert.equal(
    ui.element('temp-context').textContent,
    `CPU package, above the 70.0${NBSP}°C warning level.`,
  );

  // Past the end of the scale the bar is full and the reading keeps its real value.
  payload = reading(0, { temperatures: [{ label: 'Core 3', celsius: 104.6 }] });
  await ui.poll();
  assert.equal(bar.value, 100);
  assert.equal(bar.getAttribute('aria-valuetext'), `104.6${NBSP}°C`);
  assert.equal(tick.style.left, '80%');

  // A level off the scale gets no mark, and the words do not mention one.
  payload = reading(0, { temperatures: [{ label: 'Package id 0', celsius: 46 }] });
  payload.data.thermalWarnC = 120;
  await ui.poll();
  assert.equal(tick.hidden, true);
  assert.equal(bar.hidden, false);
  assert.equal(
    ui.element('temp-context').textContent,
    `CPU package. Warning level 120.0${NBSP}°C.`,
  );

  // No sensor, no bar and no mark.
  payload = reading(0, { temperatures: [] });
  await ui.poll();
  assert.equal(bar.hidden, true);
  assert.equal(ui.element('temp-scale').hidden, true);
  assert.equal(tick.hidden, true);
  assert.equal(ui.element('temp-context').textContent, 'No readable sensors.');
});

test('the status chip and tab title name every state, and the first load is not announced', async (t) => {
  const payload = reading();
  let mode = 'live';
  const ui = await client(t, async (path) => {
    if (path === '/api/live' && mode === 'fallback')
      return Response.json(
        { status: { state: 'unavailable' }, data: null },
        { status: 503, headers: { 'X-Optimon-Fallback': '1' } },
      );
    return Response.json(path === '/api/history' ? history(payload.data.generatedAt) : payload);
  });
  const chip = () => [
    ui.element('status-chip').dataset.state,
    ui.element('status-text').textContent,
    ui.document.title,
  ];
  assert.deepEqual(chip(), ['live', `Live · 31.0${NBSP}°C`, `31.0${NBSP}°C · All quiet · optimon`]);
  assert.equal(ui.document.body.dataset.hot, 'false');
  assert.equal(ui.element('announce').textContent, '', 'loading, then live, is not a change');
  mode = 'fallback';
  await ui.poll();
  assert.deepEqual(chip(), ['reconnecting', 'Reconnecting', 'Reconnecting · optimon']);
  await ui.poll();
  assert.deepEqual(chip(), ['offline', 'Unreachable', 'Unreachable · optimon']);
  mode = 'live';
  await ui.poll();
  assert.equal(chip()[0], 'live');
  ui.tick(190_000);
  assert.deepEqual(chip(), ['stale', 'Stale', 'Stale · optimon']);
});

test('a waiting dashboard says so in the chip without claiming home is unreachable', async (t) => {
  const ui = await client(t, async () =>
    Response.json(
      { status: { state: 'unavailable' }, data: null },
      { status: 503, headers: { 'X-Optimon-Origin': 'dashboard' } },
    ),
  );
  assert.equal(ui.element('status-chip').dataset.state, 'unavailable');
  assert.equal(ui.element('status-text').textContent, 'No readings');
  assert.equal(ui.document.title, 'No readings · optimon');
});

test('a shared link selects its period once history arrives, and choices rewrite the fragment', async (t) => {
  const payload = reading();
  let archiveReady = false;
  const ui = await client(
    t,
    async (path) => {
      if (path !== '/api/history') return Response.json(payload);
      return archiveReady
        ? Response.json(weekArchive(payload.data.generatedAt))
        : new Response('', { status: 500 });
    },
    { hash: '#7d/temperature' },
  );
  // No archive yet, so no period can be chosen; the request waits instead of being reset.
  assert.deepEqual(ui.pressed(), ['temperature']);
  archiveReady = true;
  await ui.poll();
  assert.deepEqual(ui.pressed(), ['7d', 'temperature']);
  assert.match(
    ui.element('summary').textContent,
    /^Over the last 7 days, the CPU ran at 31\.0\s°C on average/,
  );
  assert.deepEqual(ui.replaced, [], 'a valid shared link is left as it is');
  ui.click('window', 'all');
  assert.deepEqual(ui.pressed(), ['all', 'temperature']);
  assert.equal(ui.location.hash, '#all/temperature');
  ui.click('metric', 'memory');
  assert.equal(ui.location.hash, '#all/memory');
  assert.deepEqual(ui.replaced, ['#all/temperature', '#all/memory']);
  ui.navigate('#24h/cpu');
  assert.deepEqual(ui.pressed(), ['24h', 'cpu']);
  // The skip link's #main is not a view, so it leaves the choice alone.
  ui.navigate('#main');
  assert.deepEqual(ui.pressed(), ['24h', 'cpu']);
  assert.equal(ui.replaced.length, 2);
});

test('a link to a period the archive does not cover yet falls back quietly and says so in the URL', async (t) => {
  const payload = reading();
  const ui = await client(
    t,
    async (path) =>
      Response.json(path === '/api/history' ? weekArchive(payload.data.generatedAt) : payload),
    { hash: '#365d/memory' },
  );
  assert.deepEqual(ui.pressed(), ['24h', 'memory']);
  assert.deepEqual(ui.replaced, ['#24h/memory']);
});

test('an unrelated or malformed fragment keeps the default view and is not rewritten', async (t) => {
  const payload = reading();
  const ui = await client(
    t,
    async (path) =>
      Response.json(path === '/api/history' ? weekArchive(payload.data.generatedAt) : payload),
    { hash: '#7d/bogus' },
  );
  assert.deepEqual(ui.pressed(), ['24h', 'cpu']);
  assert.deepEqual(ui.replaced, []);
});

test('keyboard steps through the chart say when they jump over a gap', async (t) => {
  const payload = reading();
  const at = payload.data.generatedAt;
  const from = at - 50 * MINUTE;
  const archive = history(at);
  archive.firstAt = from;
  const minutes = [...Array(10).keys(), ...Array.from({ length: 10 }, (_, i) => 40 + i)];
  archive.windows[0] = {
    ...archive.windows[0],
    from,
    to: at,
    points: minutes.map((m) => ({
      at: from + m * MINUTE + 30_000,
      cpu: 3,
      memory: 12,
      temperature: 31,
    })),
  };
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const keydown = ui.element('chart').listeners.get('keydown');
  const press = (key) => keydown({ key, preventDefault() {} });
  press('End');
  // The same words as the tooltip.
  assert.match(ui.element('chart-live').textContent, /^.+: CPU 3\.0% · 3\smin average\.$/);
  for (let i = 0; i < 9; i++) press('ArrowLeft');
  assert.doesNotMatch(ui.element('chart-live').textContent, /gap/);
  press('ArrowLeft');
  assert.match(
    ui.element('chart-live').textContent,
    /: CPU 3\.0% · 3\smin average\. Jumped over a gap of 31\smin without readings\.$/,
  );
  press('ArrowRight');
  assert.match(ui.element('chart-live').textContent, /Jumped over a gap of 31\smin/);
});

test('only a click that starts and ends on the backdrop closes the privacy dialog', async (t) => {
  const ui = await client(t, async () => Response.json({ data: null }, { status: 503 }));
  const dialog = ui.element('privacy-dialog');
  const text = ui.element('privacy-title');
  const fire = (name, target) => dialog.listeners.get(name)({ target });
  // Selecting text from one paragraph into the next ends on a common ancestor.
  fire('pointerdown', text);
  fire('click', dialog);
  fire('pointerdown', text);
  fire('click', text);
  assert.equal(dialog.closed, 0);
  fire('pointerdown', dialog);
  fire('click', dialog);
  assert.equal(dialog.closed, 1);
});

test('the initial page shows dashes without bars, and the skip link targets something always shown', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const values = [...html.matchAll(/<dd class="value"([^>]*)>/g)];
  assert.ok(values.length >= 6);
  for (const [, attributes] of values) assert.match(attributes, /\bdata-empty\b/);
  const bars = [...html.matchAll(/<progress[^>]*>/g)];
  assert.ok(bars.length >= 5);
  for (const [tag] of bars) assert.match(tag, /\shidden[\s>]/);
  // The temperature bar names its fixed range; its warning mark is drawn, not read out, because
  // the words beside the bar say where the warning level is.
  const temperature = html.match(
    /<span class="bar-scale" id="temp-scale"[^>]*>([\s\S]*?)<\/span>\s*<span id="temp-context">/,
  );
  assert.ok(temperature, 'the temperature bar and its mark share a wrapper before the words');
  assert.match(temperature[0], /^<span class="bar-scale" id="temp-scale" hidden>/);
  assert.match(
    temperature[1],
    /<progress[^>]*\saria-label="Hottest sensor, on a scale from 0 to 100 °C"/,
  );
  assert.match(
    temperature[1],
    /<span class="warn-tick" id="temp-warn-tick" aria-hidden="true" hidden><\/span>/,
  );
  assert.doesNotMatch(html, /share of the warning level/);
  assert.match(html, /class="skip-link" href="#main"/);
  assert.match(html, /<main id="main">/);
  // The link names where it goes, not just the logo letters.
  assert.match(html, /class="wordmark"[^>]*aria-label="dvc\., the author’s website"/);
  // The chart data scrolls inside its box, so a keyboard must be able to reach and scroll it.
  assert.match(
    html,
    /<div class="table-scroll" tabindex="0" role="region" aria-labelledby="table-caption">/,
  );
  assert.match(html, /<caption id="table-caption">/);
  assert.match(html, /<h3 id="cpu-detail-title">CPU detail<\/h3>/);
  assert.match(html, /<h3 id="memory-detail-title">Memory detail<\/h3>/);
  assert.match(html, /8&nbsp;GB of DDR4/);
  assert.match(html, /256&nbsp;GB\s+SATA SSD/);
  // The model number does not break at its hyphen in a narrow column.
  assert.match(html, /<span class="nowrap">i5-8400T<\/span>/);
  assert.match(html, /<dialog[^>]*>\s*<div class="dialog-body">/);
  assert.match(html, /class="status-chip" id="status-chip" data-state="loading"/);
  assert.doesNotMatch(html, /aria-live[^>]*status-chip|status-chip[^>]*aria-live/);
  assert.doesNotMatch(html, /\bsamples?\b|\bmeasurements?\b/i);
});

test('the stylesheet keeps focus rings whole, only column headers sticky and contrast themes usable', async () => {
  const css = await readFile(new URL('../web/dashboard.css', import.meta.url), 'utf8');
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`))?.[1] ?? '';
  };
  assert.match(rule(':focus-visible'), /outline: 2px solid var\(--live\);\s*outline-offset: 3px;/);
  assert.match(rule('.segmented'), /border-radius/);
  assert.doesNotMatch(rule('.segmented'), /overflow/);
  assert.match(rule('.segmented button:focus-visible'), /position: relative;\s*z-index: 1;/);
  assert.match(rule('.segmented button:first-child'), /border-radius/);
  assert.match(rule('.segmented button:last-child'), /border-radius/);
  assert.doesNotMatch(rule('th'), /sticky/);
  assert.match(rule('thead th'), /position: sticky;/);
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.match(
    css,
    /\[aria-pressed='true'\] \{\s*forced-color-adjust: none;\s*background: Highlight;/,
  );
  assert.match(css, /@media \(max-height: 500px\) \{\s*\.chart \{\s*height: min\(16rem, 70vh\);/);
});

test('calendar squares stand out from the page, no readings is hatched and contrast themes keep the bands', async () => {
  const css = await readFile(new URL('../web/dashboard.css', import.meta.url), 'utf8');
  const [screen, forced] = css.split('@media (forced-colors: active)');
  const band = (level, from) =>
    from.match(
      new RegExp(
        `:is\\(\\.calendar-cell, \\.calendar-swatch\\)\\[data-level='${level}'\\] \\{([^}]*)\\}`,
      ),
    )?.[1] ?? '';
  const variable = (name) => css.match(new RegExp(`--${name}: (#[0-9a-f]{6})`))[1];
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const paper = luminance(variable('paper'));
  // Each square with readings has at least 3:1 against the page, and darker means fewer.
  const fills = ['full', 'most', 'some'].map((level) => {
    const fill = band(level, screen).match(/background: (#[0-9a-f]{6}|var\(--(\w+)\))/);
    return luminance(fill[1].startsWith('#') ? fill[1] : variable(fill[2]));
  });
  for (const fill of fills) assert.ok((fill + 0.05) / (paper + 0.05) >= 3, String(fill));
  assert.ok(fills[0] > fills[1] && fills[1] > fills[2]);
  // No readings is hatched in the gap colour, as the charts hatch their gaps.
  assert.match(band('none', screen), /repeating-linear-gradient\(135deg, var\(--hatch\)/);
  assert.match(band('unknown', screen), /box-shadow: inset 0 0 0 1px var\(--rule\)/);
  // The tooltip is placed against the calendar box.
  assert.match(css, /\.calendar \{\s*position: relative;/);
  // In a contrast theme every band still looks different, in system colours.
  assert.match(forced, /\.calendar-cell,\s*\.calendar-swatch \{\s*forced-color-adjust: none;/);
  const looks = ['full', 'most', 'some', 'none', 'unknown'].map((level) => band(level, forced));
  assert.equal(new Set(looks).size, 5);
  assert.ok(looks.every((look) => /CanvasText|GrayText/.test(look)));
});

test('the warning mark sits on the temperature bar in the warning colour and in contrast themes', async () => {
  const css = await readFile(new URL('../web/dashboard.css', import.meta.url), 'utf8');
  const rule = (selector, from = css) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return from.match(new RegExp(`(?:^|\\n)\\s*${escaped} \\{([^}]*)\\}`))?.[1] ?? '';
  };
  // The wrapper is as wide as the bar, so a percentage from the left lands on the scale.
  assert.match(rule('.bar-scale'), /position: relative;/);
  const tick = rule('.warn-tick');
  assert.match(tick, /position: absolute;/);
  assert.match(tick, /background: var\(--warn\);/);
  // Taller than the bar, so it stays visible where a hot bar fills past it in the same colour.
  assert.match(tick, /height: 10px;/);
  assert.match(tick, /translate: -50% -50%;/);
  assert.match(tick, /box-shadow: 0 0 0 1px var\(--paper\);/);
  const forced = css.slice(css.indexOf('@media (forced-colors: active)'));
  const contrast = rule('.warn-tick', forced);
  assert.match(contrast, /forced-color-adjust: none;/);
  assert.match(contrast, /background: CanvasText;/);
  assert.match(contrast, /box-shadow: 0 0 0 1px Canvas;/);
  assert.match(contrast, /height: 12px;/);
});

test('each reading row draws its last hour: breaks and hatching at gaps, the warning line, words', async (t) => {
  const payload = reading(0, { temperatures: [{ label: 'Package id 0', celsius: 70 }] });
  const archive = weekArchive(payload.data.generatedAt);
  const [hour] = archive.windows;
  const missing = (m) => m >= 20 && m < 30;
  hour.points = Array.from({ length: 60 }, (_, m) => ({
    at: hour.from + m * MINUTE + 30_000,
    cpu: missing(m) ? null : 3,
    memory: null,
    temperature: missing(m) ? null : 66 + (m % 5),
  }));
  hour.cpu = { count: 50, min: 3, mean: 3, max: 3 };
  hour.memory = null;
  hour.temperature = { count: 50, min: 66, mean: 68, max: 70 };
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const marks = (metric, name) =>
    ui.element(`spark-${metric}`).children.filter((c) => c.getAttribute('class') === name);
  const hatched = (metric) =>
    ui
      .element(`spark-${metric}`)
      .children.filter((c) => c.getAttribute('fill') === `url(#spark-${metric}-hatch)`);
  // The gap is a break in the line and its fill, and a hatched band; never a line across it.
  assert.equal(marks('cpu', 'spark-line').length, 2);
  assert.equal(marks('cpu', 'spark-area').length, 2);
  assert.equal(hatched('cpu').length, 1);
  assert.equal(marks('cpu', 'spark-warn').length, 0);
  assert.equal(marks('temperature', 'spark-warn').length, 1);
  assert.match(
    ui.element('spark-temperature-note').textContent,
    /^\d\d:\d\d–\u2060\d\d:\d\d · peak\s70\.0\s°C · scale\s60\s°C–\u206085\s°C · dashed\sline:\s80\.0\s°C\swarning$/,
  );
  assert.match(
    ui.element('spark-cpu').getAttribute('aria-label'),
    /^CPU, last hour to \d\d:\d\d: average 3\.0%, peak 3\.0%\. 1 gap without readings\.$/,
  );
  assert.match(
    ui.element('spark-temperature').getAttribute('aria-label'),
    /^Temperature, last hour to \d\d:\d\d: average 68\.0\s°C, peak 70\.0\s°C\. Warning level 80\.0\s°C\. 1 gap without readings\.$/,
  );
  // No memory readings in the hour: nothing drawn, and words that say so.
  assert.deepEqual(ui.element('spark-memory').children, []);
  assert.match(
    ui.element('spark-memory-note').textContent,
    /^\d\d:\d\d–\u2060\d\d:\d\d · no\sreadings$/,
  );
  assert.match(
    ui.element('spark-memory').getAttribute('aria-label'),
    /^Memory, last hour to \d\d:\d\d: no readings\.$/,
  );
});

test('memory stall has a reading row with its last hour, a chart metric and a table column', async (t) => {
  const averages = (avg10, avg60, avg300) => ({ avg10, avg60, avg300 });
  const payload = reading(0, {
    pressure: {
      cpu: { some: averages(1, 1, 1), full: null },
      memory: { some: averages(0.4, 0.2, 0.1), full: averages(0, 0, 0) },
      io: { some: averages(0, 0, 0), full: averages(0, 0, 0) },
    },
  });
  const archive = weekArchive(payload.data.generatedAt);
  // Memory stall was first archived 40 minutes ago: before that is not a gap.
  archive.memoryStallFirstAt = payload.data.generatedAt - 40 * MINUTE;
  for (const window of archive.windows) {
    window.points = Array.from({ length: 60 }, (_, m) => {
      const at = window.to - 1 - (59 - m) * MINUTE;
      return { at, cpu: 3, memory: 12, temperature: 31, memoryStall: m >= 20 ? m % 3 : null };
    });
    window.memoryStall = { count: 40, min: 0, mean: 1, max: 2 };
  }
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  assert.equal(ui.element('stall-value').textContent, '0.4');
  assert.equal(
    ui.element('stall-context').textContent,
    'Share of the last 10 s in which a task waited for memory. All tasks at once: 0% of the last minute.',
  );
  assert.equal(ui.element('row-stall').dataset.state, 'ok');
  const hatched = ui
    .element('spark-memoryStall')
    .children.filter((c) => c.getAttribute('fill') === 'url(#spark-memoryStall-hatch)');
  assert.equal(hatched.length, 0, 'the time before memory stall was archived is not hatched');
  assert.match(
    ui.element('spark-memoryStall').getAttribute('aria-label'),
    /^Memory stall, last hour to \d\d:\d\d: average 1\.0%, peak 2\.0%\.$/,
  );
  assert.match(ui.element('spark-memoryStall-note').textContent, /scale\s0%–\u206010%$/);
  ui.click('metric', 'memoryStall');
  assert.deepEqual(ui.pressed(), ['24h', 'memoryStall']);
  assert.equal(ui.location.hash, '#24h/memoryStall');
  assert.match(
    ui.element('summary').textContent,
    /^Over the last 24 hours, at least one task waited for memory 1\.0% of the time on average, and 2\.0% at the most\.$/,
  );
  assert.match(
    ui.element('chart-note').textContent,
    /Memory stall is archived since .+; the time before has no reading and is not a gap\./,
  );
  assert.doesNotMatch(ui.element('chart-note').textContent, /Hatched/);
  const rows = ui.element('table-body').children;
  assert.equal(rows.length, 60, 'rows with any reading stay');
  assert.deepEqual(
    rows
      .at(-1)
      .children.slice(1)
      .map((cell) => cell.textContent),
    ['3.0%', '12.0%', `31.0${NBSP}°C`, '2.0%'],
  );
  assert.equal(rows[0].children[4].textContent, '–', 'before it was archived: a dash, not 0%');
  // An export with no memory stall at all says so instead of drawing an empty chart as a gap.
  delete archive.memoryStallFirstAt;
  for (const window of archive.windows) {
    delete window.memoryStall;
    for (const point of window.points) delete point.memoryStall;
  }
  archive.generatedAt += 1;
  payload.data.historyGeneratedAt = archive.generatedAt;
  await ui.poll();
  assert.match(ui.element('chart-note').textContent, /Memory stall has no archived readings yet\./);
  assert.equal(ui.element('table-body').children.at(-1).children[4].textContent, '–');
});

test('a young archive draws everything recorded so far, and a lone reading as a dot', async (t) => {
  const payload = reading();
  const archive = history(payload.data.generatedAt);
  const [all] = archive.windows;
  // Nine minutes apart in a ten-minute archive: more than 1.5 slices, so two lone readings.
  all.points = [9.5, 0.5].map((ago) => ({
    at: payload.data.generatedAt - ago * MINUTE,
    cpu: 4,
    memory: 12,
    temperature: 31,
  }));
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const classes = ui.element('spark-cpu').children.map((c) => c.getAttribute('class'));
  assert.equal(classes.filter((name) => name === 'spark-line spark-dot').length, 2);
  assert.match(ui.element('spark-cpu').getAttribute('aria-label'), /^CPU, since \d\d:\d\d: /);
});

test('the page has no separate trends section; the four rows with history carry a sparkline', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /Recent trends|id="trend-|class="trends"/);
  const rows = Object.fromEntries(
    [...html.matchAll(/<div class="reading" id="(row-[a-z]+)"[^>]*>([\s\S]*?)<\/div>/g)].map(
      ([, id, body]) => [id, body],
    ),
  );
  assert.deepEqual(Object.keys(rows), [
    'row-cpu',
    'row-memory',
    'row-temperature',
    'row-stall',
    'row-load',
    'row-swap',
    'row-disk',
  ]);
  for (const [row, metric, name] of [
    ['row-cpu', 'cpu', 'CPU'],
    ['row-memory', 'memory', 'Memory'],
    ['row-temperature', 'temperature', 'Temperature'],
    ['row-stall', 'memoryStall', 'Memory stall'],
  ]) {
    assert.match(
      rows[row],
      new RegExp(
        `<dd class="spark">\\s*<svg\\s+id="spark-${metric}"\\s+viewBox="0 0 300 40"\\s+preserveAspectRatio="none"\\s+role="img"\\s+aria-label="${name}: waiting for history\\."`,
      ),
    );
    assert.match(rows[row], new RegExp(`id="spark-${metric}-note">Waiting for history\\.<`));
  }
  // The public history has no load or swap series, so those rows have nothing to draw.
  for (const row of ['row-load', 'row-swap', 'row-disk']) assert.doesNotMatch(rows[row], /spark/);
  // The strict CSP allows no inline styles or scripts.
  assert.doesNotMatch(html, /\sstyle=|<style|<script(?![^>]*\ssrc=)/);
});

test('wide screens get a wider page, a sparkline column, full bars and a three-column lower part', async () => {
  const css = await readFile(new URL('../web/dashboard.css', import.meta.url), 'utf8');
  const wide = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blocks = [...css.matchAll(/@media \(min-width: 80rem\) \{([\s\S]*?)\n\}/g)].map(
      ([, body]) => body,
    );
    for (const body of blocks) {
      const match = body.match(new RegExp(`\\n  ${escaped} \\{([^}]*)\\}`));
      if (match) return match[1];
    }
    return '';
  };
  assert.match(css, /--column: 68rem;/);
  assert.match(css, /--measure: 40rem;/);
  assert.match(wide(':root'), /--column: 90rem;/);
  assert.match(
    wide('.reading'),
    /grid-template-columns: 10rem 13rem minmax\(0, 1fr\) minmax\(0, 1fr\);\s*grid-template-areas: 'label value context spark';/,
  );
  assert.match(wide('.spark'), /grid-area: spark;/);
  assert.match(wide('.lower-sections'), /grid-template-columns: minmax\(0, 1\.4fr\)/);
  assert.match(css, /'availability notes sensors'\s*'availability hardware sensors'/);
  const progress = css.match(/\nprogress \{([^}]*)\}/)[1];
  assert.match(progress, /width: 100%;/);
  assert.doesNotMatch(progress, /max-width/, 'a bar fills its context column');
  // Rows without a history use the free column for words; their bars keep the common width.
  assert.match(wide('.reading:not(:has(.spark)) .context'), /grid-column: 3 \/ -1;/);
  assert.match(wide('.reading:not(:has(.spark)) progress'), /width: calc\(50% - 0\.75rem\);/);
  // Phones keep the sparkline under the context line, across the row.
  assert.match(css, /\n\.spark \{\s*grid-column: 1 \/ -1;/);
  assert.doesNotMatch(css, /\.trend/);
  assert.match(css, /\.reading\[data-state='hot'\] \.spark-line \{\s*stroke: var\(--warn\);/);
  const forced = css.slice(css.indexOf('@media (forced-colors: active)'));
  assert.match(forced, /\.spark-line,[\s\S]*?\.spark-warn \{\s*stroke: CanvasText;/);
  assert.match(forced, /\.spark-area,[^{]*\{\s*fill: none;/);
});

test('jobs on the host get a band and a bar on the chart, appear in the tooltip and are named in the text', async (t) => {
  const payload = reading();
  const at = payload.data.generatedAt;
  const from = at - 50 * MINUTE;
  const archive = history(at);
  archive.firstAt = from;
  archive.windows[0] = {
    ...archive.windows[0],
    from,
    to: at,
    points: Array.from({ length: 50 }, (_, m) => ({
      at: from + m * MINUTE + 30_000,
      cpu: 3,
      memory: 12,
      temperature: 31,
    })),
  };
  archive.jobs = [
    {
      label: 'Map build: tiles',
      startedAt: from + 10 * MINUTE,
      endedAt: from + 25 * MINUTE,
      status: 'succeeded',
      peakMemoryBytes: 4 * 1024 ** 3,
    },
    {
      label: 'Report export',
      startedAt: from + 30 * MINUTE,
      endedAt: from + 33 * MINUTE,
      status: 'failed',
      peakMemoryBytes: null,
    },
  ];
  archive.generatedAt = at;
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const classes = ui.element('chart-svg').children.map((c) => c.getAttribute('class') ?? '');
  assert.equal(classes.filter((c) => c.startsWith('job-band')).length, 2);
  assert.equal(classes.filter((c) => c.startsWith('job-bar')).length, 2);
  assert.ok(classes.includes('job-bar job-failed'), 'a failed job is marked as such');
  assert.match(
    ui.element('chart-note').textContent,
    /2 jobs ran on the host in this period: Map build: tiles \(15\smin\) and Report export \(failed after 3\smin\)\. The bands on the chart mark when, and the list of jobs below the chart gives each one\./,
  );
  const keydown = ui.element('chart').listeners.get('keydown');
  const press = (key) => keydown({ key, preventDefault() {} });
  press('Home');
  for (let i = 0; i < 15; i++) press('ArrowRight');
  assert.match(ui.element('chart-live').textContent, /CPU 3\.0% · during Map build: tiles\.$/);
  // Minute 27.5: between the two jobs.
  for (let i = 0; i < 12; i++) press('ArrowRight');
  assert.doesNotMatch(ui.element('chart-live').textContent, /during/);
  for (let i = 0; i < 3; i++) press('ArrowRight');
  assert.match(ui.element('chart-live').textContent, /during Report export\.$/);
  // Every job, with what the tooltip gives, without a pointer.
  assert.equal(ui.element('jobs-details').hidden, false);
  const rows = ui
    .element('jobs-body')
    .children.map((row) => row.children.map((cell) => cell.textContent));
  assert.equal(rows.length, 2);
  assert.equal(rows[0][0], 'Map build: tiles');
  assert.deepEqual(rows[0].slice(3), ['15\u00a0min', '4.0\u00a0GiB']);
  assert.deepEqual(rows[1].slice(3), ['Failed after 3\u00a0min', '–']);
  assert.equal(
    ui.element('jobs-caption').textContent,
    '2 jobs over everything recorded so far, oldest first.',
  );
});

test('an export without jobs draws no bands and adds no sentence', async (t) => {
  const payload = reading();
  const archive = history(payload.data.generatedAt);
  delete archive.jobs;
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const classes = ui.element('chart-svg').children.map((c) => c.getAttribute('class') ?? '');
  assert.equal(classes.filter((c) => c.startsWith('job-')).length, 0);
  assert.doesNotMatch(ui.element('chart-note').textContent, /jobs? ran/);
  assert.equal(ui.element('jobs-details').hidden, true, 'no empty jobs list');
});

test('a job that began on an earlier day than the period shows its date in the jobs list', async (t) => {
  const payload = reading();
  const at = payload.data.generatedAt;
  const from = at - 50 * MINUTE;
  const archive = history(at);
  archive.firstAt = from;
  archive.windows[0] = {
    ...archive.windows[0],
    from,
    to: at,
    points: Array.from({ length: 50 }, (_, m) => ({
      at: from + m * MINUTE + 30_000,
      cpu: 3,
      memory: 12,
      temperature: 31,
    })),
  };
  archive.jobs = [
    {
      label: 'Long import',
      startedAt: at - 2 * 86_400_000,
      // The end of the period itself is on its last day, whatever the clock says.
      endedAt: at - 1,
      status: 'succeeded',
      peakMemoryBytes: null,
    },
  ];
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const [row] = ui
    .element('jobs-body')
    .children.map((r) => r.children.map((cell) => cell.textContent));
  const started = row[1];
  const ended = row[2];
  assert.notEqual(started, ended);
  assert.match(started, /\d{1,2} [A-Z][a-z]{2}/, 'the start, two days back, carries its date');
  assert.match(ended, /^\d{2}:\d{2}$/, 'the end, on the last day of the period, is a clock time');
});

test('a running job at the right edge of a long period still gets a visible mark', async (t) => {
  const payload = reading();
  const at = payload.data.generatedAt;
  const from = at - 64 * 86_400_000;
  const archive = history(at);
  archive.firstAt = from;
  archive.windows[0] = {
    ...archive.windows[0],
    from,
    to: at,
    points: Array.from({ length: 96 }, (_, i) => ({
      at: from + (i + 0.5) * ((at - from) / 96),
      cpu: 3,
      memory: 12,
      temperature: 31,
    })),
  };
  archive.jobs = [
    {
      label: 'Test run',
      startedAt: at - 7 * MINUTE,
      endedAt: null,
      status: 'running',
      peakMemoryBytes: null,
    },
  ];
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  // A 64-day archive opens on 24h; the export of this test only has the "all" window.
  ui.click('window', 'all');
  const bar = ui
    .element('chart-svg')
    .children.find((c) => c.getAttribute('class') === 'job-bar job-running');
  assert.ok(bar, 'the running job is drawn');
  assert.equal(Number(bar.getAttribute('width')), 2, 'not shrunk at the right edge');
  assert.ok(Number(bar.getAttribute('x')) + 2 <= 640, 'within the chart');
});

test('the CPU chart shows the 95% warning level and the memory chart the critical level, when the scale reaches them', async (t) => {
  const payload = reading();
  payload.data.cpuWarnPercent = 95;
  payload.data.memoryCriticalBytes = 256 * 1024 ** 2;
  const at = payload.data.generatedAt;
  const from = at - 50 * MINUTE;
  const archive = history(at);
  archive.firstAt = from;
  archive.windows[0] = {
    ...archive.windows[0],
    from,
    to: at,
    points: Array.from({ length: 50 }, (_, m) => ({
      at: from + m * MINUTE + 30_000,
      cpu: 99,
      memory: 98,
      temperature: 31,
    })),
  };
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const labels = () =>
    ui
      .element('chart-svg')
      .children.filter((c) => c.getAttribute('class') === 'warn-label')
      .map((c) => c.textContent);
  assert.deepEqual(labels(), ['Warning level 95.0%']);
  const classes = ui.element('chart-svg').children.map((c) => c.getAttribute('class'));
  assert.ok(
    classes.indexOf('warn-label') > classes.lastIndexOf('series'),
    'the label is drawn after the series, so the series never covers it',
  );
  ui.click('metric', 'memory');
  // 256 MiB of 8 GiB is 3.125% available, so the line sits at 96.9% in use.
  assert.deepEqual(labels(), ['Critical: 256\u00a0MiB available']);
  const line = ui
    .element('chart-svg')
    .children.find((c) => c.getAttribute('class') === 'warn-line');
  assert.ok(line, 'a dashed line for the critical level');
  ui.click('metric', 'temperature');
  assert.deepEqual(labels(), [], 'no CPU or memory level on the temperature chart at 31 °C');
});

test('an export without the CPU and memory levels draws no lines for them', async (t) => {
  const payload = reading();
  const at = payload.data.generatedAt;
  const archive = history(at);
  archive.windows[0].points = archive.windows[0].points.map((p) => ({ ...p, cpu: 99 }));
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const labels = ui
    .element('chart-svg')
    .children.filter((c) => c.getAttribute('class') === 'warn-label');
  assert.equal(labels.length, 0);
});
