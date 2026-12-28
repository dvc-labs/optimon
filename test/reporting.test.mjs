import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { REST } from 'discord.js';
import { aboutEmbed, statsEmbed, FOOTER } from '../dist/embeds.js';
import { loadConfig } from '../dist/config.js';
import { isHealthy } from '../dist/health.js';
import { scheduleReports } from '../dist/scheduler.js';
import { BotReporter } from '../dist/reporter.js';

const config = loadConfig({
  DISCORD_TOKEN: 'not-a-real-token',
  APPLICATION_ID: '1562643787510063217',
  GUILD_ID: '1562082957022204006',
  CHANNEL_ID: '1562960345860153444',
});
const snapshot = {
  capturedAt: new Date('2026-10-23T00:00:00Z'),
  hostUptime: 90000,
  botUptime: 30,
  cpuPercent: 5,
  cores: 6,
  memory: { total: 8 * 1024 ** 3, used: 1024 ** 3, available: 7 * 1024 ** 3, percent: 12.5 },
  swap: { total: 4 * 1024 ** 3, free: 4 * 1024 ** 3, used: 0, percent: 0 },
  load: [0.1, 0.2, 0.3],
  temperatures: [{ label: 'Package id 0', celsius: 31 }],
  unavailable: [],
};

test('about, startup and stats share branding and distinguish host and process uptimes', () => {
  const embeds = [
    aboutEmbed(config),
    statsEmbed(snapshot, config, true),
    statsEmbed(snapshot, config),
  ];
  for (const embed of embeds) {
    const payload = embed.toJSON();
    assert.equal(payload.footer.text, FOOTER);
    assert.ok(payload.timestamp);
    assert.ok(!JSON.stringify(payload).includes(config.token));
  }
  const startup = embeds[1].toJSON();
  assert.match(startup.description, /first recorded start/);
  assert.equal(startup.fields.find((field) => field.name === 'Host uptime').value, '1d 1h 0m');
  assert.equal(startup.fields.find((field) => field.name === 'Bot uptime').value, '0h 0m');
  assert.equal(
    embeds[0].toJSON().fields.find((field) => field.name === 'Scheduled reports').value,
    `Every 60 minutes in <#${config.channelId}>`,
  );
});

const reportChannel = (overrides = {}) => ({
  id: config.channelId,
  guildId: config.guildId,
  isSendable: () => true,
  isDMBased: () => false,
  ...overrides,
});
test('bot delivery rejects missing, mismatched, DM and unsendable channels before posting metrics', async () => {
  let sends = 0;
  const channel = reportChannel();
  const rest = {
    post: async () => {
      sends++;
    },
  };
  for (const invalid of [
    null,
    { ...channel, id: '1562960345860153445' },
    { ...channel, guildId: '1562082957022204007' },
    { ...channel, isDMBased: () => true },
    { ...channel, isSendable: () => false },
  ]) {
    const reporter = new BotReporter({ channels: { fetch: async () => invalid }, rest }, config);
    await assert.rejects(reporter.send(statsEmbed(snapshot, config)), {
      name: 'ReportChannelMismatch',
    });
  }
  assert.equal(sends, 0);
});

test('startup and scheduled snapshots use the bot channel and disable mentions', async () => {
  const payloads = [];
  const fetchedIds = [];
  const reporter = new BotReporter(
    {
      channels: {
        fetch: async (id) => {
          fetchedIds.push(id);
          return reportChannel();
        },
      },
      rest: {
        post: async (route, request) => {
          payloads.push({ route, ...request });
        },
      },
    },
    config,
  );
  await reporter.send(statsEmbed(snapshot, config, true));
  await reporter.send(statsEmbed(snapshot, config));
  assert.deepEqual(fetchedIds, [config.channelId, config.channelId]);
  assert.equal(payloads.length, 2);
  for (const payload of payloads) {
    assert.equal(payload.route, `/channels/${config.channelId}/messages`);
    assert.deepEqual(payload.body.allowed_mentions, { parse: [] });
    assert.equal(payload.body.embeds.length, 1);
    assert.equal(payload.body.embeds[0].footer.text, FOOTER);
  }
});

test('bot delivery propagates permission failures so the scheduler can log and retry later', async () => {
  const failure = Object.assign(new Error('Missing permissions'), { code: 50013 });
  const reporter = new BotReporter(
    {
      channels: { fetch: async () => reportChannel() },
      rest: {
        post: async () => {
          throw failure;
        },
      },
    },
    config,
  );
  await assert.rejects(reporter.send(statsEmbed(snapshot, config)), failure);
});

test('reporting resolves the current Discord client after an initial-login replacement', async () => {
  const sent = [];
  const make = (number) => ({
    channels: { fetch: async () => reportChannel() },
    rest: {
      post: async () => {
        sent.push(number);
      },
    },
  });
  let client = make(1);
  const reporter = new BotReporter(() => client, config);
  client = make(2);
  await reporter.send(statsEmbed(snapshot, config));
  assert.deepEqual(sent, [2]);
});

// A real discord.js REST manager whose transport is faked: no network, no real token.
function rateLimitedRest() {
  const delivered = [];
  let limited = true;
  const makeRequest = async (url, init) => {
    init.signal?.throwIfAborted();
    if (limited) {
      limited = false;
      // Discord asks the client to wait; the REST queue sleeps through it and ignores aborts.
      return new Response(
        JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.3, global: false }),
        {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': '0.3',
            'x-ratelimit-limit': '5',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset-after': '0.3',
          },
        },
      );
    }
    delivered.push(JSON.parse(init.body).embeds[0].title);
    return new Response(JSON.stringify({ id: '1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const rest = new REST({ retries: 2, timeout: 15_000, offset: 0, makeRequest }).setToken(
    'fixture-token-never-send',
  );
  return { rest, delivered };
}

test('an aborted delivery is never posted late, even while queued behind a rate limit', async () => {
  const { rest, delivered } = rateLimitedRest();
  const reporter = new BotReporter(
    { channels: { fetch: async () => reportChannel() }, rest },
    config,
  );
  const embed = (title) => aboutEmbed(config).setTitle(title);
  // The first post meets a 429 and holds the channel route while it waits.
  const report = reporter.send(embed('report'));
  await delay(50);
  const deadline = new AbortController();
  const alert = reporter.send(embed('alert'), { signal: deadline.signal });
  await delay(20);
  deadline.abort(Object.assign(new Error('Deadline exceeded.'), { name: 'DeadlineExceeded' }));
  const aborted = Date.now();
  await assert.rejects(alert, { name: 'DeadlineExceeded' });
  assert.ok(Date.now() - aborted < 150, 'a queued request leaves the queue at once');
  await report;
  assert.deepEqual(delivered, ['report'], 'the expired alert was not delivered after the wait');
  await assert.rejects(reporter.send(embed('late'), { signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  assert.deepEqual(delivered, ['report']);
});

test('an abort during a rate-limit wait drops the request instead of sending it afterwards', async () => {
  const { rest, delivered } = rateLimitedRest();
  const reporter = new BotReporter(
    { channels: { fetch: async () => reportChannel() }, rest },
    config,
  );
  const deadline = new AbortController();
  const alert = reporter.send(aboutEmbed(config).setTitle('alert'), { signal: deadline.signal });
  await delay(50);
  deadline.abort();
  await assert.rejects(alert, { name: 'AbortError' });
  assert.deepEqual(delivered, []);
  await reporter.send(aboutEmbed(config).setTitle('next'));
  assert.deepEqual(delivered, ['next'], 'later posts still go through');
});

test('report scheduling waits a full interval, never overlaps and stops cleanly', async () => {
  let runs = 0;
  let active = 0;
  let maximum = 0;
  let release;
  const firstStarted = new Promise((resolve) => {
    release = resolve;
  });
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const stop = scheduleReports(
    async () => {
      runs++;
      active++;
      maximum = Math.max(maximum, active);
      release();
      await gate;
      active--;
    },
    10,
    () => {},
  );
  try {
    assert.equal(runs, 0);
    await firstStarted;
    await delay(30);
    assert.equal(runs, 1);
    assert.equal(maximum, 1);
    stop();
    finish();
    await delay(30);
    assert.equal(runs, 1);
  } finally {
    stop();
    finish();
  }
});

test('health checks require sampling readiness and a fresh process heartbeat', () => {
  assert.equal(isHealthy({ ready: true, updatedAt: 1000 }, 2000), true);
  assert.equal(isHealthy({ ready: true, updatedAt: 1000 }, 100000), false);
  assert.equal(isHealthy({ ready: false, updatedAt: 1000 }, 2000), false);
  assert.equal(isHealthy({ ready: true, updatedAt: NaN }, 2000), false);
  assert.equal(isHealthy({ ready: true, updatedAt: 100000 }, 2000), false);
});
