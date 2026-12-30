import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { ExternalHeartbeat } from '../dist/heartbeat.js';
import { MonitorRuntime } from '../dist/runtime.js';
import { DiscordConnection } from '../dist/discord-connection.js';
import { TelemetryStore } from '../dist/telemetry.js';
import { querySummary, queryComparison } from '../dist/history-query.js';
import { queryAvailability } from '../dist/availability.js';
import {
  digestWeekKey,
  digestWindow,
  nextDigestAt,
  queryDigest,
  weekStart,
} from '../dist/digest.js';
import { VERSION } from '../dist/version.js';
import { config, ownerId, snapshot, throttle } from './fixtures.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(t, overrides = {}) {
  let now = overrides.now ?? Date.now();
  let elapsed = 0;
  let temperature = 31;
  const events = [];
  const sent = [];
  const jobs = [];
  const logs = [];
  const telemetry = await TelemetryStore.open(':memory:');
  const configuration = config(overrides.config);
  const gateway = {
    applicationId: () => configuration.applicationId,
    isReady: () => true,
    ping: () => 42,
    register: async () => {
      events.push('register');
    },
    activity: (text) => {
      events.push('activity');
      assert.ok(text.length <= 128);
    },
    destroy: async () => {
      events.push('destroy');
    },
  };
  const reporter = {
    send: async (embed) => {
      events.push('send');
      sent.push(embed.toJSON());
    },
  };
  const collect = async () => {
    events.push('collect');
    return snapshot({
      capturedAt: new Date(now),
      temperatures: [{ label: 'Package id 0', celsius: temperature }],
    });
  };
  const archive = {
    summary: async (minutes) => querySummary(telemetry.db, minutes, now),
    compare: async (minutes) => queryComparison(telemetry.db, minutes, now),
    availability: async () => queryAvailability(telemetry.db, now),
    digest: async (window) => queryDigest(telemetry.db, window, now),
    close: async () => {},
  };
  overrides.seed?.(telemetry, now);
  const runtime = new MonitorRuntime(configuration, {
    telemetry,
    archive,
    gateway,
    reporter,
    collect,
    now: () => now,
    monotonic: () => elapsed,
    schedule: (task, interval, onError) => {
      // A scheduled run, then one macrotask so alerts it started in the background can settle.
      const run = async () => {
        await task();
        await new Promise((resolve) => setImmediate(resolve));
      };
      const job = { task: run, interval, onError, stopped: false };
      jobs.push(job);
      return () => {
        job.stopped = true;
        events.push('stop-timer');
      };
    },
    logger: (event, details = {}) => {
      logs.push({ event, ...details });
    },
    ...overrides.options,
  });
  t.after(() => runtime.stop());
  let sequence = 0n;
  function interaction(commandName = 'stats', options = {}) {
    const calls = [];
    return {
      id: String(100000000000000000n + sequence++),
      createdTimestamp: now,
      commandName,
      user: { id: ownerId },
      guildId: configuration.guildId,
      channelId: configuration.channelId,
      deferred: false,
      replied: false,
      options: { getInteger: (key) => options[key] ?? null },
      calls,
      async reply(payload) {
        this.replied = true;
        calls.push(['reply', payload]);
      },
      async deferReply(payload) {
        this.deferred = true;
        this.ephemeral = Boolean((payload?.flags ?? 0) & MessageFlags.Ephemeral);
        calls.push(['defer', payload]);
      },
      async editReply(payload) {
        calls.push(['edit', payload]);
      },
      async deleteReply() {
        calls.push(['delete']);
      },
      async followUp(payload) {
        calls.push(['followUp', payload]);
      },
    };
  }
  return {
    runtime,
    archive,
    telemetry,
    gateway,
    reporter,
    events,
    sent,
    jobs,
    logs,
    interaction,
    advance: () => {
      now += 60_000;
      elapsed += 60_000;
    },
    // A wall-clock correction: elapsed time does not move.
    step: (ms) => {
      now += ms;
    },
    temperature: (value) => {
      temperature = value;
    },
    now: () => now,
  };
}

async function boot(f) {
  await f.runtime.start();
  await f.runtime.discordReady();
}

test('Discord unavailable at boot never blocks durable samples, public exports or sampling health', async (t) => {
  const published = [];
  const f = await fixture(t, {
    options: {
      publisher: {
        publishLive: async (value) => {
          published.push(value);
        },
      },
    },
  });
  f.gateway.isReady = () => false;
  await f.runtime.start();
  assert.equal(f.runtime.ready, false);
  assert.equal(f.runtime.healthy, true);
  assert.equal(f.sent.length, 0);
  assert.equal(f.events.includes('register'), false);
  for (let i = 0; i < 3; i++) {
    f.advance();
    await f.jobs[0].task();
    await f.jobs[1].task();
  }
  assert.equal(f.telemetry.status().metricCount, 4);
  assert.equal(published.length, 4);
  assert.equal(
    f.runtime.reports.failures.scheduled,
    0,
    'skipped disconnected reports are not failed deliveries',
  );
  f.gateway.isReady = () => true;
  await f.runtime.discordReady();
  await f.runtime.discordReady();
  assert.equal(f.runtime.ready, true);
  assert.equal(f.sent.length, 1);
});

test('interactive cache refreshes cannot disguise a stalled background sampler as healthy', async (t) => {
  const f = await fixture(t);
  await boot(f);
  assert.equal(f.runtime.healthy, true);
  for (let i = 0; i < 3; i++) f.advance();
  await f.runtime.cache.getSnapshot();
  assert.equal(
    f.runtime.healthy,
    false,
    'only a completed background sample renews sampling health',
  );
  await f.runtime.sample();
  assert.equal(f.runtime.healthy, true);
});

test('a resumed gateway completes interrupted registration and restores commands, reports and heartbeats', async (t) => {
  let pings = 0;
  const heartbeat = new ExternalHeartbeat('https://example.invalid/fixture', async () => {
    pings++;
    return new Response(null, { status: 200 });
  });
  const f = await fixture(t, { options: { heartbeat } });
  let connected = true;
  let registrations = 0;
  let waits = 0;
  f.gateway.isReady = () => connected;
  f.gateway.register = async () => {
    if (++registrations === 1) {
      connected = false;
      throw new Error('interrupted registration');
    }
  };
  const connection = new DiscordConnection(
    {
      login: async () => {},
      destroy: async () => {},
      isReady: () => connected,
      prepare: () => f.runtime.discordReady(),
    },
    () => {},
    f.now,
    async () => {
      f.advance();
      await f.jobs[0].task();
      if (++waits === 2) {
        connected = true;
        connection.resumed(0, 0);
      }
    },
  );
  t.after(() => connection.stop());
  await f.runtime.start();
  await connection.ready();
  assert.equal(registrations, 2);
  assert.equal(f.telemetry.status().metricCount, 3, 'sampling continues across setup disconnects');
  assert.equal(f.runtime.ready, true);
  assert.equal(pings, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(await f.runtime.dispatch(f.interaction('about')), true);
  await f.jobs[1].task();
  assert.equal(f.sent.length, 2, 'scheduled reports resume too');
});

test('disk delivery failures retry and alerts continue during a scheduled-report pause', async (t) => {
  let used = 92;
  const f = await fixture(t, {
    options: {
      collect: async () =>
        snapshot({
          capturedAt: new Date(f.now()),
          disk: { total: 100, used, available: 100 - used, percent: used },
        }),
    },
  });
  await boot(f);
  f.runtime.reports.pause(60);
  const send = f.reporter.send;
  let reject = true;
  f.reporter.send = async (embed) => {
    if (reject) throw new Error('private failure');
    await send(embed);
  };
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.disk.active, false);
  assert.equal(f.runtime.reports.failures.disk, 1);
  assert.ok(f.logs.some((entry) => entry.event === 'disk_notification_failed'));
  reject = false;
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.disk.active, true);
  used = 80;
  f.advance();
  await f.jobs[0].task();
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.disk.active, false);
  assert.equal(f.sent.at(-1).title, 'Recovered · Disk space');
});

test('memory alerts need no setting, retry failed delivery and continue during a report pause', async (t) => {
  let percent = 93;
  const f = await fixture(t, {
    config: { THERMAL_ALERTS_ENABLED: 'false', DISK_ALERTS_ENABLED: 'false' },
    options: {
      collect: async () =>
        snapshot({
          capturedAt: new Date(f.now()),
          // Real bytes: at 93% of 8 GiB, 573 MiB is left, above the critical 256 MiB.
          memory: {
            total: 8 * 1024 ** 3,
            used: (percent / 100) * 8 * 1024 ** 3,
            available: ((100 - percent) / 100) * 8 * 1024 ** 3,
            percent,
          },
        }),
    },
  });
  await boot(f);
  f.runtime.reports.pause(60);
  const send = f.reporter.send;
  let reject = true;
  const texts = [];
  f.reporter.send = async (embed, options) => {
    if (reject) throw new Error('private failure');
    texts.push(options?.alert);
    await send(embed);
  };
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.memory.active, false, 'two readings are not yet sustained');
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.memory.active, false);
  assert.equal(f.runtime.reports.failures.memory, 1);
  assert.ok(f.logs.some((entry) => entry.event === 'memory_notification_failed'));
  assert.ok(!JSON.stringify(f.logs).includes('private failure'));
  reject = false;
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.memory.active, true);
  assert.equal(f.sent.at(-1).title, 'Warning · Memory');
  assert.deepEqual(texts.at(-1), {
    text: 'Warning: optiplex memory 93.0% used, at or above the 90.0% warning level for three readings in a row.',
    mention: true,
  });
  percent = 60;
  for (let i = 0; i < 3; i++) {
    f.advance();
    await f.jobs[0].task();
  }
  assert.equal(f.runtime.memory.active, false);
  assert.equal(f.sent.at(-1).title, 'Recovered · Memory');
  assert.equal(texts.at(-1).mention, false, 'recoveries mention nobody');
  assert.ok(f.logs.some((entry) => entry.event === 'memory_notification_sent'));
});

/** A runtime whose collector reports `core` throttle events since boot on one core. */
async function throttling(t, config) {
  let core = 4;
  const published = [];
  const f = await fixture(t, {
    config,
    options: {
      collect: async () => {
        const counted = throttle({ core, pkg: 0, coreMs: core * 10, recent: null });
        return snapshot({ capturedAt: new Date(f.now()), throttle: counted });
      },
      publisher: { publishLive: async (value) => published.push(value) },
    },
  });
  return { f, published, throttle: (value) => (core = value) };
}

test('throttle alerts warn once per episode, retry failed delivery and recover after a quiet half hour', async (t) => {
  const { f, published, throttle: set } = await throttling(t);
  await boot(f);
  const send = f.reporter.send;
  let reject = true;
  const texts = [];
  f.reporter.send = async (embed, options) => {
    if (embed.toJSON().title.includes('throttling') && reject) throw new Error('private failure');
    texts.push(options?.alert);
    await send(embed);
  };
  // Events from before the monitor started set the baseline; only a rise is news.
  assert.equal(f.runtime.throttle.episode, null);
  set(6);
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.throttle.active, false);
  assert.equal(f.runtime.reports.failures.throttle, 1);
  assert.ok(f.logs.some((entry) => entry.event === 'throttle_notification_failed'));
  assert.ok(!JSON.stringify(f.logs).includes('private failure'));
  reject = false;
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.throttle.active, true);
  assert.equal(f.sent.at(-1).title, 'Warning · CPU throttling');
  assert.deepEqual(texts.at(-1), {
    text: 'Warning: optiplex CPU throttled to stay within its thermal limits: 2 core events and 0 package events.',
    mention: true,
  });
  // The public export carries the events of the last hour, counted by the monitor.
  assert.deepEqual(published.at(-1).throttle.recent, {
    coreEvents: 2,
    packageEvents: 0,
    minutes: 2,
  });
  const warnings = f.sent.length;
  set(9);
  // The new events land in the first of these readings; the last is 29 minutes after it.
  for (let minute = 0; minute < 30; minute++) {
    f.advance();
    await f.jobs[0].task();
  }
  assert.equal(f.sent.length, warnings, 'more throttling in the episode does not warn again');
  assert.equal(f.runtime.throttle.episode.coreEvents, 5);
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.throttle.active, false);
  assert.equal(f.sent.at(-1).title, 'Recovered · CPU throttling');
  assert.equal(texts.at(-1).mention, false, 'recoveries mention nobody');
  assert.ok(f.logs.some((entry) => entry.event === 'throttle_notification_sent'));
  // /stats reads the same count from the shared snapshot; the monitor has watched 33 minutes.
  const stats = f.interaction('stats');
  await f.runtime.dispatch(stats);
  const reply = stats.calls.find(([kind]) => kind === 'edit')[1].embeds[0].toJSON();
  assert.match(
    reply.fields.find((field) => field.name === 'CPU clock and thermal throttling').value,
    /9 core events \(90\sms\) and 0 package events since boot · \*\*5 core events and 0 package events in the last 33\smin\*\*/,
  );
});

test('throttle alerts follow THERMAL_ALERTS_ENABLED, while the recent count is still kept', async (t) => {
  const { f, published, throttle: set } = await throttling(t, { THERMAL_ALERTS_ENABLED: 'false' });
  await boot(f);
  set(8);
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.throttle.active, false);
  assert.ok(!f.sent.some((embed) => embed.title.includes('throttling')));
  assert.equal(published.at(-1).throttle.recent.coreEvents, 4);
});

test('sampling starts before Discord setup; ready wiring registers and posts only once', async (t) => {
  const f = await fixture(t);
  await Promise.all([f.runtime.start(), f.runtime.start()]);
  await f.runtime.discordReady();
  await f.runtime.discordReady();
  assert.equal(f.runtime.ready, true);
  assert.deepEqual(f.events, ['collect', 'register', 'activity', 'send']);
  assert.equal(f.telemetry.status().metricCount, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].title, 'Optimon is online');
  assert.deepEqual(
    f.jobs.map((job) => job.interval),
    [60_000, 60 * 60_000, 60_000],
    'samples, hourly reports and the weekly digest check',
  );
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.telemetry.status().metricCount, 2);
  await f.jobs[1].task();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].title, 'Host snapshot');
});

test('thermal send failures have dedicated logs and diagnostic counters and retry before confirmation', async (t) => {
  const f = await fixture(t);
  f.temperature(82);
  await boot(f);
  let rejectThermal = true;
  const send = f.reporter.send;
  f.reporter.send = async (embed) => {
    if (embed.toJSON().title.includes('temperature') && rejectThermal) {
      throw Object.assign(new Error('fixture-private-token-or-endpoint'), {
        name: 'DiscordAPIError',
        status: 403,
      });
    }
    await send(embed);
  };
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.thermal.active, false);
  assert.equal(f.runtime.reports.failures.thermal, 1);
  assert.equal(f.runtime.reports.failures.scheduled, 0, 'each failed post counts once');
  assert.equal(f.logs.filter((entry) => entry.event === 'thermal_notification_failed').length, 1);
  assert.equal(
    f.logs.some((entry) => entry.event === 'monitor_sample_failed'),
    false,
  );
  assert.ok(!JSON.stringify(f.logs).includes('fixture-private-token-or-endpoint'));
  const alertLog = () =>
    JSON.parse(
      f.telemetry.db.prepare("SELECT value FROM metadata WHERE key='alert_log'").get()?.value ??
        '[]',
    );
  assert.deepEqual(alertLog(), [], 'an alert that did not go out is not logged');
  rejectThermal = false;
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.thermal.active, true);
  assert.deepEqual(alertLog(), [[f.now(), 'thermal', 'hot']], 'the weekly digest counts it');
  f.temperature(70);
  f.advance();
  await f.jobs[0].task();
  rejectThermal = true;
  f.advance();
  await f.jobs[0].task();
  assert.equal(
    f.runtime.thermal.active,
    true,
    'failed recovery delivery must stay unconfirmed too',
  );
  rejectThermal = false;
  f.advance();
  await f.jobs[0].task();
  assert.equal(f.runtime.thermal.active, false);
  assert.equal(f.runtime.reports.failures.thermal, 2);
  const diagnostics = f.interaction('diagnostics');
  await f.runtime.dispatch(diagnostics);
  const fields = diagnostics.calls[1][1].embeds[0].toJSON().fields;
  assert.match(
    fields.find((field) => field.name === 'Reports and alerts').value,
    /Channel post failures: scheduled 0 · startup 0 · manual 0 · thermal 2 · disk 0 · memory 0 · throttle 0/,
  );
  await f.jobs[1].task();
  assert.equal(f.sent.at(-1).title, 'Host snapshot');
});

test('pausing channel reports does not pause durable samples, thermal alerts or the external heartbeat', async (t) => {
  let pings = 0;
  const heartbeat = new ExternalHeartbeat('https://example.invalid/fixture', async () => {
    pings++;
    return new Response(null, { status: 200 });
  });
  const f = await fixture(t, {
    config: { HEARTBEAT_URL: 'https://example.invalid/fixture' },
    options: { heartbeat },
  });
  f.temperature(82);
  await boot(f);
  f.runtime.reports.pause(60);
  f.advance();
  await f.jobs[0].task();
  await f.jobs[1].task();
  assert.equal(pings, 2);
  assert.equal(f.telemetry.status().metricCount, 2);
  assert.equal(f.runtime.thermal.active, true);
  assert.equal(f.sent.length, 2, 'only startup and the hot warning should have posted');
});

test('external failures are redacted and unavailable readings or disconnected Discord do not claim health', async (t) => {
  const endpoint = 'https://example.invalid/private-heartbeat-token';
  let calls = 0;
  const heartbeat = new ExternalHeartbeat(endpoint, async () => {
    calls++;
    throw new TypeError(`failed to fetch ${endpoint}`);
  });
  let available = true;
  const f = await fixture(t, {
    config: { HEARTBEAT_URL: endpoint },
    options: {
      heartbeat,
      collect: async () =>
        snapshot({
          capturedAt: new Date(f.now()),
          cpuPercent: available ? 5 : null,
          memory: null,
          temperatures: [],
          unavailable: ['memory', 'temperature'],
        }),
    },
  });
  await boot(f);
  assert.equal(calls, 1);
  assert.equal(f.logs.at(-1).event, 'external_heartbeat_failed');
  assert.ok(!JSON.stringify(f.logs).includes(endpoint));
  available = false;
  f.advance();
  await f.jobs[0].task();
  available = true;
  f.gateway.isReady = () => false;
  f.advance();
  await f.jobs[0].task();
  assert.equal(calls, 1);
  assert.equal(f.runtime.ready, false);
});

test('shutdown stops scheduling immediately, drains in-flight delivery, then flushes and closes before disconnecting', async (t) => {
  const f = await fixture(t);
  await boot(f);
  const gate = deferred();
  const entered = deferred();
  f.reporter.send = async () => {
    f.events.push('send-enter');
    entered.resolve();
    await gate.promise;
    f.events.push('send-done');
  };
  f.archive.close = async () => {
    f.events.push('reader-close');
  };
  const flush = f.telemetry.flush.bind(f.telemetry);
  f.telemetry.flush = () => {
    f.events.push('flush');
    flush();
  };
  const marker = f.telemetry.recordCleanStop.bind(f.telemetry);
  f.telemetry.recordCleanStop = (...args) => {
    f.events.push('marker');
    marker(...args);
  };
  const close = f.telemetry.close.bind(f.telemetry);
  f.telemetry.close = () => {
    f.events.push('close');
    close();
  };
  const pending = f.jobs[1].task();
  await entered.promise;
  const stopped = f.runtime.stop();
  assert.equal(f.runtime.ready, false);
  assert.ok(f.jobs.every((job) => job.stopped));
  assert.equal(f.events.includes('close'), false);
  assert.equal(f.events.includes('destroy'), false);
  assert.equal(await f.runtime.dispatch(f.interaction('stats')), false);
  gate.resolve();
  await Promise.all([pending, stopped]);
  // The clean-stop marker is the last write: after the final flush, before the archive closes.
  assert.deepEqual(f.events.slice(-6), [
    'send-done',
    'reader-close',
    'flush',
    'marker',
    'close',
    'destroy',
  ]);
  await f.runtime.stop();
  assert.equal(f.events.filter((event) => event === 'close').length, 1);
  assert.equal(f.events.filter((event) => event === 'marker').length, 1);
});

test('shutdown during collection drains it without writing or sending after storage closes', async (t) => {
  const gate = deferred();
  const entered = deferred();
  const f = await fixture(t, {
    options: {
      collect: async () => {
        entered.resolve();
        await gate.promise;
        return snapshot();
      },
    },
  });
  const started = f.runtime.start();
  await entered.promise;
  const stopped = f.runtime.stop();
  gate.resolve();
  await Promise.all([started, stopped]);
  assert.equal(f.sent.length, 0);
  assert.equal(f.jobs.length, 0);
  assert.equal(f.events.at(-1), 'destroy');
});

test('recognized guild slash commands are durably audited for success, denial, cooldown and failure', async (t) => {
  const f = await fixture(t);
  await boot(f);
  const success = f.interaction('about');
  await f.runtime.dispatch(success);
  const cooldown = f.interaction('about');
  await f.runtime.dispatch(cooldown);
  const denied = f.interaction('audit');
  denied.user.id = '555555555555555555';
  await f.runtime.dispatch(denied);
  const failed = f.interaction('stats');
  failed.user.id = '999999999999999999';
  failed.editReply = async () => {
    throw new Error('private-fixture-message');
  };
  await f.runtime.dispatch(failed);
  const entries = f.telemetry.recentCommands();
  const outcome = (request) => entries.find((entry) => entry.id === request.id);
  assert.equal(outcome(success).outcome, 'ok');
  assert.equal(outcome(cooldown).outcome, 'cooldown');
  assert.equal(outcome(denied).outcome, 'denied');
  assert.equal(outcome(failed).outcome, 'failed');
  assert.equal(outcome(success).startedAt, success.createdTimestamp);
  assert.ok(outcome(success).finishedAt >= success.createdTimestamp);
  assert.ok(outcome(success).durationMs >= 0);
  assert.ok(!JSON.stringify(f.logs).includes('private-fixture-message'));
  assert.equal(denied.calls[0][1].flags, MessageFlags.Ephemeral);
  const foreign = f.interaction('stats');
  foreign.guildId = '666666666666666666';
  await f.runtime.dispatch(foreign);
  assert.equal(await f.runtime.dispatch(f.interaction('other-command')), false);
  assert.equal(f.telemetry.status().commandCount, 4);
});

test('failed owner interactions keep private replies and audit errors do not disable the command handler', async (t) => {
  const f = await fixture(t);
  await boot(f);
  f.telemetry.startCommand = () => {
    throw new Error('audit disk problem');
  };
  f.telemetry.finishCommand = () => {
    throw new Error('audit disk problem');
  };
  f.reporter.send = async () => {
    throw new Error('private send failure');
  };
  const request = f.interaction('snapshot');
  await f.runtime.dispatch(request);
  assert.equal(request.calls[0][1].flags, MessageFlags.Ephemeral);
  assert.equal(request.calls[1][0], 'edit');
  assert.match(request.calls[1][1].embeds[0].toJSON().title, /Command failed/);
  assert.equal(f.logs.filter((entry) => entry.event === 'command_audit_failed').length, 2);
  assert.equal(f.runtime.reports.failures.manual, 1);
});

test('application mismatch and failed registration leave sampling running and setup can retry', async (t) => {
  const mismatch = await fixture(t);
  mismatch.gateway.applicationId = () => '888888888888888888';
  await mismatch.runtime.start();
  await assert.rejects(mismatch.runtime.discordReady(), { name: 'ApplicationIdMismatch' });
  assert.equal(mismatch.jobs.length, 3);
  assert.equal(mismatch.telemetry.status().metricCount, 1);
  assert.equal(mismatch.sent.length, 0);
  assert.equal(mismatch.runtime.ready, false);
  assert.equal(mismatch.runtime.healthy, true);
  mismatch.temperature(85);
  mismatch.advance();
  await mismatch.jobs[0].task();
  mismatch.advance();
  await mismatch.jobs[0].task();
  assert.equal(mismatch.sent.length, 0, 'an unverified application may not send alerts');
  assert.equal(mismatch.events.includes('activity'), false);
  const early = mismatch.interaction('stats');
  assert.equal(await mismatch.runtime.dispatch(early), true, 'answered as still starting');
  assert.equal(early.calls[0][1].embeds[0].toJSON().title, 'Still starting');
  const failed = await fixture(t);
  failed.gateway.register = async () => {
    throw new Error('fixture registration failure');
  };
  await failed.runtime.start();
  await assert.rejects(failed.runtime.discordReady(), /registration failure/);
  failed.advance();
  await failed.jobs[0].task();
  assert.equal(failed.telemetry.status().metricCount, 2);
  assert.equal(failed.runtime.healthy, true);
  failed.gateway.register = async () => {};
  await failed.runtime.discordReady();
  assert.equal(failed.runtime.ready, true);
  assert.equal(failed.sent.length, 1);
});

test('startup and hourly audit maintenance expire old command records while metrics persist', async (t) => {
  const f = await fixture(t);
  f.telemetry.recordMetrics([
    { at: f.now() - 400 * 86400_000, cpu: 1, memory: 2, temperature: 30 },
  ]);
  f.telemetry.startCommand({
    id: 'old',
    command: 'stats',
    actorId: '123',
    guildId: config().guildId,
    channelId: null,
    startedAt: f.now() - 91 * 86400_000,
  });
  f.telemetry.finishCommand('old', 'ok');
  await boot(f);
  assert.equal(f.telemetry.status().commandCount, 0);
  assert.equal(f.telemetry.status().metricCount, 2);
  assert.ok(f.logs.some((entry) => entry.event === 'audit_records_expired' && entry.records === 1));
  f.telemetry.startCommand({
    id: 'late-backfill',
    command: 'stats',
    actorId: '123',
    guildId: config().guildId,
    channelId: null,
    startedAt: f.now() - 91 * 86400_000,
  });
  for (let i = 0; i < 60; i++) f.advance();
  await f.jobs[0].task();
  assert.equal(f.telemetry.status().commandCount, 0);
  assert.equal(f.telemetry.status().metricCount, 3);
});

test('failed audit cleanup backs off for fifteen minutes while sampling continues, then returns to hourly cadence', async (t) => {
  const f = await fixture(t);
  const prune = f.telemetry.pruneCommands.bind(f.telemetry);
  let attempts = 0;
  let failing = true;
  f.telemetry.pruneCommands = (...args) => {
    attempts++;
    if (failing) throw new Error('fixture storage failure');
    return prune(...args);
  };
  await boot(f);
  assert.equal(attempts, 1);
  for (let i = 0; i < 14; i++) {
    f.advance();
    await f.jobs[0].task();
  }
  assert.equal(attempts, 1);
  assert.equal(f.telemetry.status().metricCount, 15);
  f.advance();
  await f.jobs[0].task();
  assert.equal(attempts, 2);
  assert.equal(f.logs.filter((e) => e.event === 'audit_retention_failed').length, 2);
  failing = false;
  for (let i = 0; i < 15; i++) f.advance();
  await f.jobs[0].task();
  assert.equal(attempts, 3);
  for (let i = 0; i < 59; i++) f.advance();
  await f.jobs[0].task();
  assert.equal(attempts, 3);
  f.advance();
  await f.jobs[0].task();
  assert.equal(attempts, 4);
});

test('public exporting receives host readings, and export failure does not stop alerts or sampling', async (t) => {
  const published = [];
  const f = await fixture(t, {
    options: {
      publisher: {
        publishLive: async (value) => {
          published.push(value);
          throw new Error('export failed');
        },
      },
    },
  });
  await boot(f);
  assert.equal(published.length, 1);
  assert.equal(published[0].cpuPercent, 5);
  assert.ok(f.logs.some((entry) => entry.event === 'dashboard_export_failed'));
  assert.equal(f.runtime.ready, true);
  assert.ok(f.sent.length > 0, 'Discord delivery survives projection failure');
  await f.runtime.sample();
  assert.equal(published.length, 2);
});

test('a slow public history export never delays the next sample, the heartbeat or Discord activity', async (t) => {
  let pings = 0;
  const heartbeat = new ExternalHeartbeat('https://example.invalid/fixture', async () => {
    pings++;
    return new Response(null, { status: 200 });
  });
  const entered = deferred();
  const release = deferred();
  let exports = 0;
  let live = 0;
  const f = await fixture(t, {
    config: { HEARTBEAT_URL: 'https://example.invalid/fixture' },
    options: {
      heartbeat,
      publisher: {
        publishLive: async () => {
          live++;
        },
        publishHistory: async () => {
          if (++exports === 2) {
            entered.resolve();
            await release.promise;
          }
        },
      },
    },
  });
  await boot(f);
  f.advance();
  await f.runtime.sample();
  await entered.promise;
  for (let i = 0; i < 2; i++) {
    f.advance();
    await f.runtime.sample();
  }
  assert.equal(live, 4, 'every sample still writes the live projection');
  assert.equal(exports, 2, 'one history export at a time; a stuck one is not stacked');
  assert.equal(pings, 4, 'the heartbeat does not wait for the archive query behind the export');
  assert.ok(f.events.includes('activity'));
  assert.equal(f.runtime.healthy, true);
  release.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  f.advance();
  await f.runtime.sample();
  assert.equal(exports, 3, 'the next sample may start a new export once the slow one settles');
});

test('a failed history export is logged without failing the sample', async (t) => {
  const f = await fixture(t, {
    options: {
      publisher: {
        publishLive: async () => {},
        publishHistory: async () => {
          throw Object.assign(new Error('private archive path'), { name: 'ArchiveQueryTimeout' });
        },
      },
    },
  });
  await boot(f);
  await new Promise((resolve) => setImmediate(resolve));
  const failure = f.logs.find((entry) => entry.event === 'dashboard_export_failed');
  assert.equal(failure.export, 'history');
  assert.equal(failure.name, 'ArchiveQueryTimeout');
  assert.ok(!JSON.stringify(f.logs).includes('private archive path'));
  assert.equal(f.runtime.healthy, true);
});

function hangingSend(f, match) {
  const attempts = [];
  const send = f.reporter.send;
  f.reporter.send = async (embed, options = {}) => {
    if (!match(embed.toJSON().title)) return send(embed, options);
    const attempt = { title: embed.toJSON().title, signal: options.signal, release: deferred() };
    attempts.push(attempt);
    // Like a request sleeping through a 429: it ignores the abort until it is released.
    await attempt.release.promise;
    f.events.push('send-done');
  };
  return attempts;
}

test('sampling, the heartbeat and health continue while a Discord alert send hangs', async (t) => {
  let pings = 0;
  const heartbeat = new ExternalHeartbeat('https://example.invalid/fixture', async () => {
    pings++;
    return new Response(null, { status: 200 });
  });
  const f = await fixture(t, {
    config: { HEARTBEAT_URL: 'https://example.invalid/fixture' },
    options: { heartbeat, deliveryTimeoutMs: 40 },
  });
  f.temperature(82);
  await boot(f);
  const attempts = hangingSend(f, (title) => title.includes('temperature'));
  for (let i = 0; i < 3; i++) {
    f.advance();
    await f.jobs[0].task();
  }
  assert.equal(attempts.length, 1, 'a pending alert is not sent again by the next samples');
  assert.equal(f.telemetry.status().metricCount, 4);
  assert.equal(pings, 4);
  assert.equal(f.runtime.healthy, true);
  assert.equal(f.runtime.thermal.active, false);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(attempts[0].signal.aborted, true, 'the deadline aborts the request');
  assert.equal(attempts[0].signal.reason.name, 'DeadlineExceeded');
  assert.equal(f.runtime.reports.failures.thermal, 1);
  const failure = f.logs.find((entry) => entry.event === 'thermal_notification_failed');
  assert.equal(failure.name, 'DeadlineExceeded');
  assert.equal(failure.state, 'hot');
  f.advance();
  await f.jobs[0].task();
  assert.equal(attempts.length, 2, 'an expired alert retries on a later sample');
  attempts[1].release.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runtime.thermal.active, true);
  assert.ok(f.logs.some((entry) => entry.event === 'thermal_notification_sent'));
  attempts[0].release.resolve();
});

test('hot and recovered stay in order while the hot alert is still being delivered', async (t) => {
  const f = await fixture(t);
  f.temperature(82);
  await boot(f);
  const attempts = hangingSend(f, (title) => /temperature/i.test(title));
  f.advance();
  await f.jobs[0].task();
  assert.equal(attempts.length, 1);
  f.temperature(60);
  for (let i = 0; i < 2; i++) {
    f.advance();
    await f.jobs[0].task();
  }
  assert.equal(attempts.length, 1, 'recovered cannot overtake an unconfirmed hot alert');
  attempts[0].release.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runtime.thermal.active, true);
  for (let i = 0; i < 2; i++) {
    f.advance();
    await f.jobs[0].task();
  }
  assert.equal(attempts.length, 2);
  assert.match(attempts[1].title, /recovered/i);
  attempts[1].release.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runtime.thermal.active, false);
});

test('shutdown flushes and closes storage before slow tasks, then aborts them', async (t) => {
  const f = await fixture(t, { options: { shutdownGraceMs: 20 } });
  await boot(f);
  const attempts = hangingSend(f, () => true);
  f.archive.close = async () => {
    f.events.push('reader-close');
  };
  const flush = f.telemetry.flush.bind(f.telemetry);
  f.telemetry.flush = () => {
    f.events.push('flush');
    flush();
  };
  const close = f.telemetry.close.bind(f.telemetry);
  f.telemetry.close = () => {
    f.events.push('close');
    close();
  };
  const report = f.jobs[1].task();
  const failures = f.runtime.reports.status().failures;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 1);
  const started = Date.now();
  await f.runtime.stop();
  assert.ok(Date.now() - started < 2000, 'a hung send cannot hold shutdown open');
  assert.deepEqual(f.events.slice(-4), ['reader-close', 'flush', 'close', 'destroy']);
  assert.equal(f.events.includes('send-done'), false);
  assert.equal(attempts[0].signal.aborted, true, 'remaining sends are aborted at shutdown');
  assert.ok(f.logs.some((entry) => entry.event === 'shutdown_tasks_abandoned' && entry.tasks >= 1));
  await report;
  assert.deepEqual(
    f.runtime.reports.status().failures,
    failures,
    'a send cancelled by shutdown is not a failure',
  );
  attempts[0].release.resolve();
});

test('audit cleanup follows elapsed time, so a wall-clock step back does not postpone it', async (t) => {
  const f = await fixture(t);
  const prune = f.telemetry.pruneCommands.bind(f.telemetry);
  let attempts = 0;
  f.telemetry.pruneCommands = (...args) => {
    attempts++;
    return prune(...args);
  };
  await boot(f);
  assert.equal(attempts, 1);
  f.step(-2 * 3600_000);
  for (let i = 0; i < 59; i++) {
    f.advance();
    await f.jobs[0].task();
  }
  assert.equal(attempts, 1);
  f.advance();
  await f.jobs[0].task();
  assert.equal(attempts, 2, 'the hourly prune runs an hour of elapsed time later');
  f.step(3 * 3600_000);
  f.advance();
  await f.jobs[0].task();
  assert.equal(attempts, 2, 'a step forward does not make it run early either');
});

test('a stop after a fatal error leaves no clean-stop marker, and a failed marker write is logged', async (t) => {
  const fatal = await fixture(t);
  await boot(fatal);
  const marked = [];
  fatal.telemetry.recordCleanStop = (...args) => marked.push(args);
  await fatal.runtime.stop({ clean: false });
  assert.deepEqual(marked, []);
  const failing = await fixture(t);
  await boot(failing);
  failing.telemetry.recordCleanStop = () => {
    throw Object.assign(new Error('fixture-disk-detail'), { name: 'SqliteError' });
  };
  await failing.runtime.stop();
  assert.ok(failing.logs.some((entry) => entry.event === 'clean_stop_record_failed'));
  assert.ok(!JSON.stringify(failing.logs).includes('fixture-disk-detail'));
  assert.equal(failing.events.at(-1), 'destroy', 'shutdown still closes and disconnects');
});

test('the startup notice reports an update after a clean stop, or a run that did not stop cleanly', async (t) => {
  const updated = await fixture(t, {
    seed: (telemetry, now) => {
      telemetry.recordMetrics([{ at: now - 60_000, cpu: 5, memory: 10, temperature: 31 }]);
      telemetry.beginRun('0.0.1', now - 3600_000);
      telemetry.recordCleanStop('0.0.1', now - 30_000);
    },
  });
  await boot(updated);
  assert.equal(updated.sent[0].title, `Updated to v${VERSION}`);
  assert.match(updated.sent[0].description, /Updated from \*\*v0\.0\.1\*\* to /);
  assert.match(updated.sent[0].description, /stopped cleanly less than a minute before this start/);
  // This start consumed the marker and recorded its own version.
  assert.deepEqual(updated.telemetry.beginRun(VERSION), { version: VERSION, cleanStopAt: null });
  const crashed = await fixture(t, {
    seed: (telemetry, now) => {
      telemetry.recordMetrics([{ at: now - 60_000, cpu: 5, memory: 10, temperature: 31 }]);
      telemetry.beginRun(VERSION, now - 3600_000);
    },
  });
  await boot(crashed);
  assert.equal(crashed.sent[0].title, 'Monitor restarted');
  assert.match(crashed.sent[0].description, /\*\*The previous monitor did not stop cleanly\*\*/);
  // An archive the run cannot read the marker from still starts, without a claim either way.
  const unreadable = await fixture(t, {
    seed: (telemetry, now) => {
      telemetry.recordMetrics([{ at: now - 60_000, cpu: 5, memory: 10, temperature: 31 }]);
      telemetry.beginRun = () => {
        throw Object.assign(new Error('fixture'), { name: 'SqliteError' });
      };
    },
  });
  await boot(unreadable);
  assert.equal(unreadable.sent[0].title, 'Monitor restarted');
  assert.doesNotMatch(unreadable.sent[0].description, /cleanly/);
  assert.ok(unreadable.logs.some((entry) => entry.event === 'previous_run_read_failed'));
});

/** Monday 09:00 local time after the fixture Saturday, and the digest week that ends then. */
const DIGEST_DUE = nextDigestAt(Date.parse('2026-10-24T12:00:00Z'));
const DIGEST_WEEK = digestWeekKey(digestWindow(weekStart(DIGEST_DUE)));
const digests = (f) => f.sent.filter((embed) => embed.title.startsWith('Weekly digest'));

test('the weekly digest posts once at Monday 09:00 and is never posted twice for a week', async (t) => {
  const f = await fixture(t, { now: DIGEST_DUE - 60_000 });
  await boot(f);
  const check = f.jobs[2];
  assert.equal(check.interval, 60_000);
  await check.task();
  assert.equal(digests(f).length, 0, 'not before 09:00');
  f.advance();
  await check.task();
  assert.equal(digests(f).length, 1);
  assert.match(digests(f)[0].title, /^Weekly digest · week \d{1,2}, \d{4}$/);
  assert.equal(f.telemetry.digestWeek(), DIGEST_WEEK);
  assert.ok(
    f.logs.some((entry) => entry.event === 'weekly_digest_sent' && entry.week === DIGEST_WEEK),
  );
  assert.equal(f.runtime.reports.lastReportAt !== null, true);
  for (let i = 0; i < 3; i++) {
    f.advance();
    await check.task();
  }
  assert.equal(digests(f).length, 1);
});

test('a digest missed while the bot was down goes out within a day, once, and not later', async (t) => {
  const late = await fixture(t, { now: DIGEST_DUE + 20 * 3600_000 });
  await boot(late);
  await late.jobs[2].task();
  assert.equal(digests(late).length, 1, 'twenty hours late is still in time');
  // Posted before a restart: the archive remembers the week.
  const restarted = await fixture(t, {
    now: DIGEST_DUE + 3600_000,
    seed: (telemetry) => telemetry.recordDigestWeek(DIGEST_WEEK),
  });
  await boot(restarted);
  await restarted.jobs[2].task();
  assert.equal(digests(restarted).length, 0);
  const missed = await fixture(t, { now: DIGEST_DUE + 25 * 3600_000 });
  await boot(missed);
  await missed.jobs[2].task();
  assert.equal(digests(missed).length, 0, 'more than a day late: wait for next Monday');
  // Discord not ready at 09:00: the digest waits for it instead of being lost.
  const offline = await fixture(t, { now: DIGEST_DUE });
  await boot(offline);
  offline.gateway.isReady = () => false;
  await offline.jobs[2].task();
  assert.equal(digests(offline).length, 0);
  offline.gateway.isReady = () => true;
  offline.advance();
  await offline.jobs[2].task();
  assert.equal(digests(offline).length, 1);
});

test('a report pause skips the weekly digest for that week, like the hourly reports', async (t) => {
  const f = await fixture(t, { now: DIGEST_DUE });
  await boot(f);
  f.runtime.reports.pause(60);
  await f.jobs[2].task();
  assert.equal(digests(f).length, 0);
  assert.equal(
    f.telemetry.digestWeek(),
    DIGEST_WEEK,
    'a skipped week stays skipped after a restart',
  );
  assert.ok(
    f.logs.some((entry) => entry.event === 'weekly_digest_skipped' && entry.reason === 'paused'),
  );
  f.runtime.reports.resume();
  f.advance();
  await f.jobs[2].task();
  assert.equal(digests(f).length, 0);
});

test('a failed digest counts as a digest failure and retries after fifteen minutes', async (t) => {
  const f = await fixture(t, { now: DIGEST_DUE });
  await boot(f);
  const send = f.reporter.send;
  let attempts = 0;
  let reject = true;
  f.reporter.send = async (embed) => {
    if (embed.toJSON().title.startsWith('Weekly digest')) {
      attempts++;
      if (reject)
        throw Object.assign(new Error('fixture-private-detail'), {
          name: 'DiscordAPIError',
          code: 50013,
        });
    }
    await send(embed);
  };
  await f.jobs[2].task();
  assert.equal(attempts, 1);
  assert.equal(f.runtime.reports.failures.digest, 1);
  assert.equal(f.runtime.reports.failures.scheduled, 0);
  assert.equal(f.telemetry.digestWeek(), null, 'not delivered, so not done');
  assert.ok(!JSON.stringify(f.logs).includes('fixture-private-detail'));
  reject = false;
  for (let minute = 1; minute < 15; minute++) {
    f.advance();
    await f.jobs[2].task();
  }
  assert.equal(attempts, 1, 'no retry within fifteen minutes');
  f.advance();
  await f.jobs[2].task();
  assert.equal(attempts, 2);
  assert.equal(digests(f).length, 1);
  assert.equal(f.telemetry.digestWeek(), DIGEST_WEEK);
  // A failed archive query retries the same way, without counting a channel post failure.
  const slow = await fixture(t, { now: DIGEST_DUE });
  await boot(slow);
  slow.archive.digest = async () => {
    throw Object.assign(new Error('fixture'), { name: 'ArchiveQueryTimeout' });
  };
  await slow.jobs[2].task();
  assert.equal(slow.runtime.reports.failures.digest, 0);
  assert.ok(slow.logs.some((entry) => entry.event === 'weekly_digest_query_failed'));
});

async function jobDirectory(t) {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'optimon-runtime-jobs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function writeJob(directory, record) {
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await writeFile(
    join(directory, `${record.id}.json`),
    JSON.stringify({
      schema: 1,
      label: 'Example build',
      endedAt: null,
      exitCode: null,
      peakMemoryBytes: null,
      ...record,
    }),
  );
}
async function waitFor(check, what) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}
const jobTitles = (f) => f.sent.map((embed) => embed.title).filter((title) => /^Job /.test(title));

test('a long job that ends gets one notice; short and long-past jobs only enter the history', async (t) => {
  const directory = await jobDirectory(t);
  const f = await fixture(t, { config: { JOBS_PATH: directory } });
  const now = f.now();
  await writeJob(directory, {
    id: 'long',
    label: 'Map build: tiles',
    startedAt: now - 12 * 60_000,
    endedAt: now - 60_000,
    exitCode: 0,
    peakMemoryBytes: 4 * 1024 ** 3,
  });
  await writeJob(directory, { id: 'short', startedAt: now - 30_000, endedAt: now, exitCode: 0 });
  await writeJob(directory, {
    id: 'past',
    startedAt: now - 4 * 3600_000,
    endedAt: now - 3 * 3600_000,
    exitCode: 0,
  });
  await boot(f);
  await waitFor(() => f.telemetry.recentJobs().length === 3, 'the first scan');
  // The first scan may finish before or after Discord is ready; either way the notice goes out once.
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => jobTitles(f).length === 1, 'the notice');
  assert.deepEqual(jobTitles(f), ['Job finished · Map build: tiles']);
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => f.telemetry.jobsAwaitingNotice().length === 0, 'every job decided');
  assert.equal(jobTitles(f).length, 1, 'a notice goes out once');
  assert.ok(f.logs.some((entry) => entry.event === 'job_notice_sent' && entry.job === 'long'));
  assert.equal(f.logs.filter((entry) => entry.event === 'job_records_failed').length, 0);
});

test('a job that a boot interrupted gets a notice, and a missing directory is quiet', async (t) => {
  const directory = await jobDirectory(t);
  // The fixture's host booted at 11:00 UTC on 23 October; this job started at 10:00 and never ended.
  const f = await fixture(t, {
    now: Date.UTC(2026, 9, 23, 12, 0, 0),
    config: { JOBS_PATH: directory },
  });
  await writeJob(directory, {
    id: 'cut',
    label: 'Test run',
    startedAt: Date.UTC(2026, 9, 23, 10, 0, 0),
  });
  await boot(f);
  await waitFor(() => f.telemetry.recentJobs().length === 1, 'the first scan');
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => jobTitles(f).length === 1, 'the notice');
  assert.deepEqual(jobTitles(f), ['Job interrupted · Test run']);
  assert.equal(f.telemetry.recentJobs()[0].status, 'interrupted');

  const quiet = await fixture(t, { config: { JOBS_PATH: `${directory}/missing` } });
  await boot(quiet);
  quiet.advance();
  await quiet.jobs[0].task();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(quiet.logs.filter((entry) => /^job_/.test(entry.event)).length, 0);
});

test('job notices are skipped during a report pause, and a failed post is counted and retried', async (t) => {
  const directory = await jobDirectory(t);
  const f = await fixture(t, { config: { JOBS_PATH: directory } });
  const now = f.now();
  const long = (id) => ({ id, startedAt: now - 10 * 60_000, endedAt: now, exitCode: 1 });
  await boot(f);
  f.runtime.reports.pause(60, now);
  await writeJob(directory, long('paused'));
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => f.logs.some((entry) => entry.event === 'job_notice_skipped'), 'the skip');
  assert.equal(jobTitles(f).length, 0);
  f.runtime.reports.resume();

  const send = f.reporter.send;
  let failing = true;
  f.reporter.send = async (embed, options) => {
    if (failing && /^Job /.test(embed.toJSON().title)) throw new Error('Discord unavailable');
    return send(embed, options);
  };
  await writeJob(directory, long('retried'));
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => f.runtime.reports.failures.job === 1, 'the counted failure');
  failing = false;
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => jobTitles(f).length === 1, 'the retried notice');
  assert.deepEqual(jobTitles(f), ['Job failed · Example build']);
  assert.equal(f.runtime.reports.failures.job, 1);
});

test('a notice decided on when the end was first seen survives a failed post past the 2-hour mark', async (t) => {
  const directory = await jobDirectory(t);
  const f = await fixture(t, { config: { JOBS_PATH: directory } });
  const now = f.now();
  // Seen 119.5 minutes after it ended: within the window at first sight, past it a minute later.
  await writeJob(directory, {
    id: 'edge',
    startedAt: now - 130 * 60_000,
    endedAt: now - 119.5 * 60_000,
    exitCode: 0,
  });
  const send = f.reporter.send;
  let failing = true;
  f.reporter.send = async (embed, options) => {
    if (failing && /^Job /.test(embed.toJSON().title)) throw new Error('Discord unavailable');
    return send(embed, options);
  };
  await boot(f);
  await waitFor(() => f.telemetry.recentJobs().length === 1, 'the first scan');
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => f.runtime.reports.failures.job >= 1, 'the failed post');
  failing = false;
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => jobTitles(f).length === 1, 'the retried notice');
  assert.deepEqual(jobTitles(f), ['Job finished · Example build']);
});

test('a notice whose marker could not be stored is recorded later and never posted twice', async (t) => {
  const directory = await jobDirectory(t);
  const f = await fixture(t, { config: { JOBS_PATH: directory } });
  const now = f.now();
  await writeJob(directory, {
    id: 'once',
    startedAt: now - 10 * 60_000,
    endedAt: now,
    exitCode: 0,
  });
  const mark = f.telemetry.markJobNotice.bind(f.telemetry);
  let failures = 0;
  f.telemetry.markJobNotice = (id, at) => {
    if (at > 0 && failures++ < 2)
      throw Object.assign(new Error('disk full'), { name: 'SQLITE_FULL' });
    return mark(id, at);
  };
  await boot(f);
  for (let i = 0; i < 4; i++) {
    f.advance();
    await f.jobs[0].task();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await waitFor(() => f.telemetry.jobsAwaitingNotice().length === 0, 'the marker stored');
  assert.equal(jobTitles(f).length, 1, 'one notice, though its marker failed twice');
  assert.ok(f.logs.some((entry) => entry.event === 'job_notice_record_failed'));
});

test('a notice that still fails a day after the end was seen is given up', async (t) => {
  const directory = await jobDirectory(t);
  const f = await fixture(t, { config: { JOBS_PATH: directory } });
  const now = f.now();
  await writeJob(directory, {
    id: 'late',
    startedAt: now - 10 * 60_000,
    endedAt: now,
    exitCode: 0,
  });
  f.reporter.send = async (embed) => {
    if (/^Job /.test(embed.toJSON().title)) throw new Error('Discord unavailable');
  };
  await boot(f);
  await waitFor(() => f.telemetry.recentJobs().length === 1, 'the first scan');
  f.advance();
  await f.jobs[0].task();
  await waitFor(() => f.runtime.reports.failures.job >= 1, 'the failed post');
  f.step(24 * 3600_000 + 60_000);
  f.advance();
  await f.jobs[0].task();
  await waitFor(
    () =>
      f.logs.some((entry) => entry.event === 'job_notice_skipped' && entry.reason === 'expired'),
    'the expiry',
  );
  assert.equal(f.telemetry.jobsAwaitingNotice().length, 0);
});

test('the CPU and critical memory alerts post a warning with a mention and a recovery without', async (t) => {
  const MIB = 1024 ** 2;
  let cpuPercent = 99;
  let availableMib = 4000;
  const total = 7759 * MIB;
  const f = await fixture(t, {
    config: { THERMAL_ALERTS_ENABLED: 'false', DISK_ALERTS_ENABLED: 'false' },
    options: {
      collect: async () =>
        snapshot({
          capturedAt: new Date(f.now()),
          cpuPercent,
          memory: {
            total,
            used: total - availableMib * MIB,
            available: availableMib * MIB,
            percent: 100 - (100 * availableMib * MIB) / total,
          },
        }),
    },
  });
  await boot(f);
  const send = f.reporter.send;
  const texts = [];
  f.reporter.send = async (embed, options) => {
    texts.push(options?.alert);
    await send(embed);
  };
  const sample = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      f.advance();
      await f.jobs[0].task();
    }
  };
  await sample(3);
  assert.equal(f.runtime.cpu.active, false, 'the boot sample and three more are four readings');
  await sample(1);
  assert.equal(f.runtime.cpu.active, true);
  assert.equal(f.sent.at(-1).title, 'Warning · CPU load');
  assert.deepEqual(texts.at(-1), {
    text: 'Warning: optiplex CPU at 99.0%, at or above the 95.0% warning level for five readings in a row.',
    mention: true,
  });
  cpuPercent = 10;
  await sample(2);
  assert.equal(f.runtime.cpu.active, false);
  assert.equal(f.sent.at(-1).title, 'Recovered · CPU load');
  assert.equal(texts.at(-1).mention, false);

  availableMib = 200;
  await sample(2);
  assert.equal(f.runtime.memoryCritical.active, true);
  const critical = f.sent.find((embed) => embed.title === 'Critical · Memory');
  assert.ok(critical, 'a critical memory notice');
  assert.match(
    critical.description,
    /fell under \*\*256\u00a0MiB\*\* in two background readings in a row/,
  );
  assert.ok(
    texts.some(
      (m) =>
        m?.text ===
          'Critical: optiplex has only 200\u00a0MiB of memory available, under 256\u00a0MiB for two readings in a row.' &&
        m.mention,
    ),
  );
  availableMib = 4000;
  await sample(2);
  assert.equal(f.runtime.memoryCritical.active, false);
  assert.ok(f.sent.some((embed) => embed.title === 'Recovered · Critical memory'));
  assert.ok(f.logs.some((entry) => entry.event === 'cpu_notification_sent'));
  assert.ok(f.logs.some((entry) => entry.event === 'memoryCritical_notification_sent'));
});
