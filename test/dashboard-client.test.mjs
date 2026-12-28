import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';

let instance = 0;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NBSP = '\u00a0';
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
  assert.equal(cores[0].children[1].textContent, '0%');
  assert.equal(cores[1].children[1].textContent, 'not reported');
  assert.match(ui.element('process-note').textContent, /^0 runnable tasks/);
  assert.equal(ui.element('memory-detail-rows').children[0].children[1].textContent, '0\u00a0MiB');
  payload = reading(0, { disk: null });
  await ui.poll();
  assert.equal(ui.element('row-disk').hidden, true);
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
    'Averages over 1, 5 and 15 minutes: 0.08, 0.20, 1,234.50, on 1 logical CPU.',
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
  assert.match(html, /class="skip-link" href="#main"/);
  assert.match(html, /<main id="main">/);
  // The link names where it goes, not just the logo letters.
  assert.match(html, /class="wordmark"[^>]*aria-label="dvc\., the author’s website"/);
  assert.match(html, /<h3 id="cpu-detail-title">CPU detail<\/h3>/);
  assert.match(html, /<h3 id="memory-detail-title">Memory detail<\/h3>/);
  assert.match(html, /8&nbsp;GB of DDR4/);
  assert.match(html, /256&nbsp;GB SATA SSD/);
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

test('the temperature trend draws the warning level its scale stretches to, and keeps "No readings" clear', async (t) => {
  const payload = reading(0, { temperatures: [{ label: 'Package id 0', celsius: 70 }] });
  const archive = history(payload.data.generatedAt);
  const [window] = archive.windows;
  window.temperature = { count: 2, min: 66, mean: 68, max: 70 };
  window.memory = null;
  window.points = window.points.map((point, i) => ({
    ...point,
    memory: null,
    temperature: 66 + 4 * i,
  }));
  const ui = await client(t, async (path) =>
    Response.json(path === '/api/history' ? archive : payload),
  );
  const drawn = (id, name) =>
    ui.element(id).children.filter((c) => c.getAttribute('class') === name);
  assert.equal(drawn('trend-temperature', 'trend-warn-line').length, 1);
  assert.match(
    ui.element('trend-temperature-note').textContent,
    /^Scale 60\s°C–85\s°C · peak 70\.0\s°C · dashed line: 80\.0\s°C warning$/,
  );
  assert.equal(drawn('trend-cpu', 'trend-warn-line').length, 0);
  const grid = (id) => drawn(id, 'trend-grid-line').map((line) => line.getAttribute('y1'));
  assert.deepEqual(grid('trend-cpu'), ['10', '48', '86']);
  assert.deepEqual(
    grid('trend-memory'),
    ['10', '86'],
    'no gridline through the "No readings" text',
  );
  assert.equal(drawn('trend-memory', 'trend-empty').length, 1);
});
