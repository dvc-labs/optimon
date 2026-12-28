import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

let instance = 0;
async function client(t, fetcher) {
  const scheduled = new Map();
  const elements = new Map();
  const listeners = new Map();
  const destinations = [];
  let next = 0;
  const element = (id) => {
    if (!elements.has(id)) {
      let text = '';
      elements.set(id, {
        hidden: true,
        disabled: false,
        innerHTML: '',
        writes: [],
        closed: 0,
        attributes: new Map(),
        listeners: new Map(),
        // Every write to a live region can be spoken, so the fake counts them.
        get textContent() {
          return text;
        },
        set textContent(value) {
          text = value;
          this.writes.push(value);
        },
        setAttribute(name, value) {
          this.attributes.set(name, String(value));
        },
        removeAttribute(name) {
          this.attributes.delete(name);
        },
        getAttribute(name) {
          return this.attributes.get(name) ?? null;
        },
        addEventListener(name, fn) {
          this.listeners.set(name, fn);
        },
        showModal() {},
        close() {
          this.closed++;
        },
      });
    }
    return elements.get(id);
  };
  const document = {
    hidden: false,
    getElementById: element,
    addEventListener: (name, fn) => listeners.set(name, fn),
  };
  const originals = new Map(
    ['document', 'window'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  globalThis.document = document;
  globalThis.window = {
    location: { replace: (path) => destinations.push(path) },
    addEventListener: (name, fn) => listeners.set(name, fn),
  };
  t.after(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    scheduled.set(++next, { fn, ms });
    return next;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => scheduled.delete(id));
  t.mock.method(globalThis, 'fetch', fetcher);
  const path = new URL('../web/availability.js', import.meta.url).href;
  const source = (
    await readFile(new URL('../fallback/fallback.js', import.meta.url), 'utf8')
  ).replace('/assets/availability.js?v=__ASSET_VERSION__', path);
  await import(
    `data:text/javascript;base64,${Buffer.from(source).toString('base64')}#${++instance}`
  );
  return {
    element,
    document,
    scheduled,
    listeners,
    destinations,
    check: () => element('retry').listeners.get('click')(),
  };
}

test('the real fallback client polls without cookies and returns home only after a fresh sample', async (t) => {
  let response = { status: { state: 'stale', ageSeconds: 900 }, data: { schema: 1 } };
  let fallback = false;
  const calls = [];
  const ui = await client(t, async (path, options) => {
    calls.push({ path, options });
    return new Response(JSON.stringify(response), {
      headers: fallback ? { 'X-Optimon-Fallback': '1' } : {},
    });
  });
  assert.equal(ui.element('retry').hidden, false);
  assert.equal(ui.element('refresh').hidden, true);
  assert.equal(ui.element('privacy-open').hidden, false);
  assert.ok([...ui.scheduled.values()].some((timer) => timer.ms === 30_000));
  const automatic = [...ui.scheduled.values()].find((timer) => timer.ms === 30_000);
  await automatic.fn();
  assert.deepEqual(ui.destinations, []);
  response = { status: { state: 'live', ageSeconds: 0 }, data: { schema: 1 } };
  fallback = true;
  await ui.check();
  assert.deepEqual(ui.destinations, [], 'an offline-origin response is never live');
  fallback = false;
  await ui.check();
  assert.deepEqual(ui.destinations, ['/']);
  for (const call of calls) {
    assert.equal(call.path, '/api/live');
    assert.equal(call.options.credentials, 'omit');
    assert.equal(call.options.cache, 'no-store');
    assert.equal(call.options.redirect, 'error');
  }
});

test('the fallback client bounds requests, avoids overlapping checks and stops while hidden', async (t) => {
  let resolve;
  let calls = 0;
  let signal;
  const ui = await client(t, (_path, options) => {
    calls++;
    signal = options.signal;
    return new Promise((done) => {
      resolve = done;
    });
  });
  const pending = ui.check();
  await ui.check();
  assert.equal(calls, 1);
  // Busy, but still focusable: disabling the focused button would send focus to the page.
  assert.equal(ui.element('retry').disabled, false);
  assert.equal(ui.element('retry').getAttribute('aria-disabled'), 'true');
  assert.equal(ui.element('retry').textContent, 'Checking…');
  assert.ok([...ui.scheduled.values()].some((timer) => timer.ms === 8000));
  ui.document.hidden = true;
  ui.listeners.get('visibilitychange')();
  assert.equal(signal.aborted, true);
  await ui.check();
  assert.equal(calls, 1);
  resolve(new Response('{"status":{"state":"live","ageSeconds":0},"data":{"schema":1}}'));
  await pending;
  assert.deepEqual(ui.destinations, []);
  assert.equal(ui.scheduled.size, 0);
});

test('failed recovery checks show a safe message and keep the retry available', async (t) => {
  const ui = await client(t, async () => {
    throw new Error('private-network-detail');
  });
  await ui.check();
  assert.equal(ui.element('retry').disabled, false);
  assert.equal(ui.element('retry').getAttribute('aria-disabled'), null);
  assert.equal(ui.element('retry').textContent, 'Check again');
  assert.ok(ui.element('retry-status').textContent.includes('Checking again in 30 seconds'));
  assert.ok(!ui.element('retry-status').textContent.includes('private-network-detail'));
  assert.ok([...ui.scheduled.values()].some((timer) => timer.ms === 30_000));
});

test('automatic checks never disable the focused button and repeat no unchanged announcement', async (t) => {
  const ui = await client(
    t,
    async () => new Response('{"status":{"state":"stale","ageSeconds":900},"data":{"schema":1}}'),
  );
  const status = ui.element('retry-status');
  const retry = ui.element('retry');
  for (let i = 0; i < 3; i++) {
    const automatic = [...ui.scheduled].find(([, timer]) => timer.ms === 30_000);
    ui.scheduled.delete(automatic[0]);
    await automatic[1].fn();
    assert.equal(retry.disabled, false);
    assert.equal(retry.getAttribute('aria-disabled'), null);
  }
  assert.deepEqual(status.writes, [
    'Checking automatically every 30 seconds.',
    'No fresh readings yet. Checking again in 30 seconds.',
  ]);
  assert.equal(retry.innerHTML, '', 'the button text is plain text, without a ↗ arrow');
  assert.equal(retry.textContent, 'Check again');
});

test('only a click that starts and ends on the backdrop closes the fallback privacy dialog', async (t) => {
  const ui = await client(t, async () => new Response('{}'));
  const dialog = ui.element('privacy-dialog');
  const inside = ui.element('privacy-title');
  const fire = (name, target) => dialog.listeners.get(name)({ target });
  fire('pointerdown', inside);
  fire('click', dialog);
  fire('pointerdown', inside);
  fire('click', inside);
  assert.equal(dialog.closed, 0);
  fire('pointerdown', dialog);
  fire('click', dialog);
  assert.equal(dialog.closed, 1);
});
