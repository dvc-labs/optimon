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
    send: async (embed, options = {}) => {
      sent.push({ embed: embed.toJSON(), alert: options.alert });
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
      // A scheduled run, then one macrotask so alerts it started in the background can settle.
      jobs.push(async () => {
        await task();
        await new Promise((resolve) => setImmediate(resolve));
      });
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

test('a command that arrives before setup finishes gets a private "still starting" reply', async (t) => {
  const f = await fixture(t);
  const gate = deferred();
  const entered = deferred();
  f.gateway.register = async () => {
    entered.resolve();
    await gate.promise;
  };
  await f.runtime.start();
  const setup = f.runtime.discordReady();
  await entered.promise;
  assert.equal(f.runtime.ready, false);
  const early = f.interaction('stats');
  assert.equal(await f.runtime.dispatch(early), true, 'answered, not dropped');
  assert.equal(early.calls.length, 1);
  const [method, payload] = early.calls[0];
  assert.equal(method, 'reply');
  assert.equal(payload.flags, MessageFlags.Ephemeral);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  const embed = payload.embeds[0].toJSON();
  assert.equal(embed.title, 'Still starting');
  assert.equal(embed.color, STATUS_COLORS.muted);
  assert.match(embed.description, /Try again in a minute/);
  assert.ok(f.logs.some((entry) => entry.event === 'interaction_before_ready'));
  assert.equal(f.telemetry.status().commandCount, 0, 'nothing ran, so nothing is audited');
  const retired = f.interaction('optiplex');
  assert.equal(await f.runtime.dispatch(retired), true);
  assert.equal(title(retired.calls[0]), 'Still starting');
  assert.equal(await f.runtime.dispatch(f.interaction('another-bot-command')), false);
  gate.resolve();
  await setup;
  const later = f.interaction('stats');
  await f.runtime.dispatch(later);
  assert.deepEqual(
    later.calls.map(([name]) => name),
    ['defer', 'edit'],
  );
});

test('an application ID mismatch keeps answering, and shutdown stops answering', async (t) => {
  const f = await fixture(t);
  f.gateway.applicationId = () => '999999999999999999';
  await f.runtime.start();
  await assert.rejects(f.runtime.discordReady(), { name: 'ApplicationIdMismatch' });
  for (let attempt = 0; attempt < 3; attempt++) {
    const request = f.interaction('help');
    assert.equal(await f.runtime.dispatch(request), true);
    assert.equal(title(request.calls[0]), 'Still starting');
  }
  const failing = f.interaction('stats');
  failing.reply = async () => {
    throw new Error('private-fixture-detail');
  };
  assert.equal(await f.runtime.dispatch(failing), true);
  assert.ok(f.logs.some((entry) => entry.event === 'interaction_response_failed'));
  assert.ok(!JSON.stringify(f.logs).includes('private-fixture-detail'));
  const stopping = f.runtime.stop();
  assert.equal(await f.runtime.dispatch(f.interaction('stats')), false);
  await stopping;
});

test('a failed public command removes its public reply and explains the failure privately', async (t) => {
  const f = await fixture(t);
  await f.runtime.start();
  await f.runtime.discordReady();
  f.archive.summary = async () => {
    throw Object.assign(new Error('private-fixture-detail'), { name: 'ArchiveQueryTimeout' });
  };
  const request = f.interaction('history');
  await f.runtime.dispatch(request);
  assert.deepEqual(
    request.calls.map(([name]) => name),
    ['defer', 'delete', 'followUp'],
  );
  const followUp = request.calls[2][1];
  assert.equal(followUp.flags, MessageFlags.Ephemeral);
  assert.deepEqual(followUp.allowedMentions, { parse: [] });
  const embed = followUp.embeds[0].toJSON();
  assert.equal(embed.title, 'Command failed');
  assert.equal(embed.color, STATUS_COLORS.error);
  assert.match(embed.description, /History is busy/);
  assert.ok(!JSON.stringify(embed).includes('private-fixture-detail'));
  assert.equal(f.telemetry.recentCommands()[0].outcome, 'failed');
  // If the public reply cannot be removed, it is edited into the short failure note instead.
  const stuck = f.interaction('compare');
  f.archive.compare = f.archive.summary;
  stuck.deleteReply = async () => {
    throw new Error('Unknown Message');
  };
  await f.runtime.dispatch(stuck);
  assert.deepEqual(
    stuck.calls.map(([name]) => name),
    ['defer', 'edit'],
  );
  assert.equal(title(stuck.calls[1]), 'Command failed');
});

test('a failed owner command edits its private reply', async (t) => {
  const f = await fixture(t);
  await f.runtime.start();
  await f.runtime.discordReady();
  f.reporter.send = async () => {
    throw Object.assign(new Error('Missing Permissions'), { name: 'DiscordAPIError', code: 50013 });
  };
  const request = f.interaction('snapshot');
  await f.runtime.dispatch(request);
  assert.deepEqual(
    request.calls.map(([name]) => name),
    ['defer', 'edit'],
  );
  assert.match(request.calls[1][1].embeds[0].toJSON().description, /lacks a permission/);
  assert.equal(f.runtime.reports.status().failures.manual, 1);
});

test('warnings carry a text line and mention only the alert role; recoveries mention nobody', async (t) => {
  const f = await fixture(t, { settings: { ALERT_ROLE_ID: ROLE } });
  f.temperature(82);
  await f.runtime.start();
  await f.runtime.discordReady();
  assert.equal(f.sent.length, 1, 'startup notice');
  assert.equal(f.sent[0].alert, undefined, 'the startup notice mentions nobody');
  await f.sample();
  const warning = f.sent.at(-1);
  assert.equal(warning.embed.title, 'Warning · CPU temperature');
  assert.deepEqual(warning.alert, {
    text: 'Warning: optiplex CPU at 82.0\u00a0°C on CPU package, at or above the 80.0\u00a0°C warning level for two readings in a row.',
    mention: true,
  });
  f.temperature(70);
  await f.sample();
  await f.sample();
  const recovery = f.sent.at(-1);
  assert.equal(recovery.embed.title, 'Recovered · CPU temperature');
  assert.equal(recovery.alert.mention, false);
  assert.match(recovery.alert.text, /^Recovered: optiplex CPU back at 70\.0/);
  await f.jobs[1]();
  assert.equal(f.sent.at(-1).embed.title, 'Host snapshot');
  assert.equal(f.sent.at(-1).alert, undefined, 'scheduled snapshots never mention anyone');
});

test('disk warnings use the same text and mention rules', async (t) => {
  const f = await fixture(t, {
    settings: { HOST_DISK_PATH: '/host-metrics/disk', ALERT_ROLE_ID: ROLE },
    reading: () => ({ disk: { total: 100, used: 92, available: 8, percent: 92 } }),
  });
  await f.runtime.start();
  await f.runtime.discordReady();
  await f.sample();
  const warning = f.sent.at(-1);
  assert.equal(warning.embed.title, 'Warning · Disk space');
  assert.deepEqual(warning.alert, {
    text: 'Warning: optiplex root filesystem 92.0% used, at or above the 90.0% warning level for two readings in a row.',
    mention: true,
  });
});

test('report-channel permissions are checked at setup, after a failed post and for diagnostics', async (t) => {
  const f = await fixture(t);
  let missing = ['Embed Links'];
  let checks = 0;
  f.reporter.missingPermissions = async () => {
    checks++;
    return missing;
  };
  await f.runtime.start();
  await f.runtime.discordReady();
  assert.equal(checks, 1, 'checked once at setup');
  assert.deepEqual(
    f.logs.find((entry) => entry.event === 'report_channel_permissions_missing').missing,
    ['Embed Links'],
  );
  f.reporter.send = async () => {
    throw new Error('Missing Permissions');
  };
  await f.jobs[1]();
  assert.equal(checks, 2, 'a failed post re-checks the channel');
  assert.deepEqual(f.runtime.reports.status().failures, {
    scheduled: 1,
    startup: 0,
    manual: 0,
    thermal: 0,
    disk: 0,
    memory: 0,
    throttle: 0,
    cpu: 0,
    memoryCritical: 0,
    digest: 0,
    job: 0,
  });
  missing = [];
  const request = f.interaction('diagnostics');
  await f.runtime.dispatch(request);
  const reports = request.calls[1][1].embeds[0]
    .toJSON()
    .fields.find((field) => field.name === 'Reports and alerts').value;
  assert.match(reports, /Report channel: View Channel, Send Messages and Embed Links granted/);
  assert.match(reports, /Channel post failures: scheduled 1 · startup 0/);
});

test('a report channel that cannot be checked shows why in diagnostics, without details', async (t) => {
  const f = await fixture(t);
  f.reporter.missingPermissions = async () => {
    throw Object.assign(new Error('private-fixture-detail'), { name: 'ReportChannelMismatch' });
  };
  await f.runtime.start();
  await f.runtime.discordReady();
  const request = f.interaction('diagnostics');
  await f.runtime.dispatch(request);
  assert.match(
    request.calls[1][1].embeds[0]
      .toJSON()
      .fields.find((field) => field.name === 'Reports and alerts').value,
    /Report channel: not found as a text channel in this server/,
  );
  assert.ok(f.logs.some((entry) => entry.event === 'report_channel_check_failed'));
  assert.ok(!JSON.stringify(f.logs).includes('private-fixture-detail'));
});

test('a report-channel check that hangs gives up at the delivery deadline', async (t) => {
  const f = await fixture(t, { options: { deliveryTimeoutMs: 40 } });
  f.reporter.missingPermissions = () => new Promise(() => {});
  await f.runtime.start();
  await f.runtime.discordReady();
  assert.equal(f.sent.length, 1, 'the startup notice still goes out after the deadline');
  const failure = f.logs.find((entry) => entry.event === 'report_channel_check_failed');
  assert.equal(failure.name, 'DeadlineExceeded');
  const request = f.interaction('diagnostics');
  await f.runtime.dispatch(request);
  assert.match(
    request.calls[1][1].embeds[0]
      .toJSON()
      .fields.find((field) => field.name === 'Reports and alerts').value,
    /Report channel: could not be checked; see the bot logs/,
  );
});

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
    memory: 0,
    throttle: 0,
    cpu: 0,
    memoryCritical: 0,
    digest: 0,
    job: 0,
  });
  assert.ok(f.logs.some((entry) => entry.event === 'startup_notification_failed'));
});

test('the Discord activity uses the shared labels and number formats', async (t) => {
  const f = await fixture(t);
  await f.runtime.start();
  await f.runtime.discordReady();
  assert.equal(f.activities.at(-1), 'optiplex · 31.0\u00a0°C · CPU 5.0% · Memory 12.5%');
});

test('the Discord activity rounds 0 and 100 the way the dashboard does', async (t) => {
  const f = await fixture(t, {
    reading: () => ({
      cpuPercent: 99.96,
      memory: {
        total: 8 * 1024 ** 3,
        used: 3 * 1024 ** 2,
        available: 8 * 1024 ** 3,
        percent: 0.04,
      },
    }),
  });
  await f.runtime.start();
  await f.runtime.discordReady();
  assert.equal(f.activities.at(-1), 'optiplex · 31.0\u00a0°C · CPU 100% · Memory 0%');
});
