import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { MonitorRuntime } from '../dist/runtime.js';
import { TelemetryStore } from '../dist/telemetry.js';
import { querySummary, queryComparison } from '../dist/history-query.js';
import { queryAvailability } from '../dist/availability.js';
import { STATUS_COLORS } from '../dist/embeds.js';
import { config, ownerId, snapshot } from './fixtures.mjs';

const ROLE = '444444444444444444';

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(t, { settings, reading = () => ({}), options = {} } = {}) {
  let now = Date.now();
  let temperature = 31;
  const sent = [];
  const logs = [];
  const jobs = [];
  const activities = [];
  const telemetry = await TelemetryStore.open(':memory:');
  const configuration = config(settings);
  const gateway = {
    applicationId: () => configuration.applicationId,
    isReady: () => true,
    ping: () => 42,
    register: async () => {},
    activity: (text) => activities.push(text),
    destroy: async () => {},
  };
  const reporter = {
    send: async (embed, alert) => {
      sent.push({ embed: embed.toJSON(), alert });
    },
  };
  const archive = {
    summary: async (minutes) => querySummary(telemetry.db, minutes, now),
    compare: async (minutes) => queryComparison(telemetry.db, minutes, now),
    availability: async () => queryAvailability(telemetry.db, now),
    close: async () => {},
  };
  const runtime = new MonitorRuntime(configuration, {
    telemetry,
    archive,
    gateway,
    reporter,
    collect: async () =>
      snapshot({
        capturedAt: new Date(now),
        temperatures: [{ label: 'Package id 0', celsius: temperature }],
        ...reading(),
      }),
    now: () => now,
    schedule: (task) => {
      jobs.push(task);
      return () => {};
    },
    logger: (event, details = {}) => logs.push({ event, ...details }),
    ...options,
  });
  t.after(() => runtime.stop());
  let sequence = 0;
  function interaction(commandName = 'stats', values = {}) {
    const calls = [];
    return {
      id: `fixture-${++sequence}`,
      createdTimestamp: now,
      commandName,
      user: { id: ownerId },
      guildId: configuration.guildId,
      channelId: configuration.channelId,
      deferred: false,
      replied: false,
      ephemeral: null,
      options: { getInteger: (key) => values[key] ?? null },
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
    telemetry,
    gateway,
    reporter,
    archive,
    sent,
    logs,
    jobs,
    activities,
    interaction,
    sample: async () => {
      now += 60_000;
      await jobs[0]();
    },
    temperature: (value) => {
      temperature = value;
    },
  };
}

function title(call) {
  return call[1].embeds[0].toJSON().title;
}

test('a failed startup notice counts once, as a startup failure', async (t) => {
  const f = await fixture(t);
  f.reporter.send = async () => {
    throw new Error('Missing Access');
  };
  await f.runtime.start();
  await f.runtime.discordReady();
  assert.deepEqual(f.runtime.reports.status().failures, {
    scheduled: 0,
    startup: 1,
    manual: 0,
    thermal: 0,
    disk: 0,
  });
  assert.ok(f.logs.some((entry) => entry.event === 'startup_notification_failed'));
});

test('the Discord activity uses the shared labels and number formats', async (t) => {
  const f = await fixture(t);
  await f.runtime.start();
  await f.runtime.discordReady();
  assert.equal(f.activities.at(-1), 'optiplex · 31.0\u00a0°C · CPU 5.0% · Memory 12.5%');
});
