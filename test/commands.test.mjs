import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ApplicationCommand,
  ApplicationCommandType,
  Client,
  Collection,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import {
  commandDefinitions,
  registerCommands,
  handleCommand,
  OWNER_PREFIX,
} from '../dist/commands.js';
import { STATUS_COLORS } from '../dist/embeds.js';
import { Cooldown, ReportControls } from '../dist/controls.js';
import { MetricsCache } from '../dist/monitoring.js';
import { lastWeekWindow } from '../dist/digest.js';
import {
  config,
  ownerId,
  snapshot,
  historySummary,
  telemetryStatus,
  weeklyDigest,
} from './fixtures.mjs';

function harness(settings = {}) {
  const configuration = config(settings);
  const events = [];
  const sent = [];
  const context = {
    config: configuration,
    reports: new ReportControls(),
    cache: new MetricsCache(async () => {
      events.push('read');
      return snapshot({ capturedAt: new Date() });
    }),
    reporter: {
      send: async (embed) => {
        events.push('send');
        sent.push(embed.toJSON());
      },
    },
    cooldown: new Cooldown(10_000),
    manualCooldown: new Cooldown(60_000, 1),
    gatewayPing: () => 42,
    historyStorage: {
      status: () => {
        events.push('storage-status');
        return telemetryStatus();
      },
    },
  };
  context.archive = {
    availability: async () => ({
      windows: [7, 30].map((days) => ({ days, coveragePercent: null, recentGaps: [] })),
    }),
    summary: async (minutes) => historySummary({ minutes }),
    compare: async () => ({ current: historySummary(), previous: historySummary() }),
    digest: async (window) => {
      events.push('digest');
      return weeklyDigest({ window });
    },
    recentCommands: () => [],
  };
  context.heartbeatStatus = () => ({ enabled: false, lastSuccessAt: null, failures: 0 });
  function interaction(commandName = 'stats', options = {}) {
    const calls = [];
    return {
      commandName,
      guildId: configuration.guildId,
      user: { id: ownerId },
      memberPermissions: { has: (permission) => permission === PermissionFlagsBits.Administrator },
      options: { getInteger: (key) => options[key] ?? null },
      calls,
      reply: async (payload) => {
        events.push('reply');
        calls.push(['reply', payload]);
      },
      deferReply: async (payload) => {
        events.push('defer');
        calls.push(['defer', payload]);
      },
      editReply: async (payload) => {
        events.push('edit');
        calls.push(['edit', payload]);
      },
    };
  }
  return { context, events, sent, interaction };
}

test('command registration exposes a bounded set of options and defaults owner commands to restricted', () => {
  const definitions = commandDefinitions().map((command) => command.toJSON());
  assert.deepEqual(
    definitions.map((command) => command.name),
    [
      'about',
      'stats',
      'uptime',
      'outages',
      'history',
      'compare',
      'ping',
      'vibe',
      'help',
      'diagnostics',
      'snapshot',
      'digest',
      'pause',
      'resume',
      'audit',
    ],
  );
  const ownerNames = ['diagnostics', 'snapshot', 'digest', 'pause', 'resume', 'audit'];
  for (const definition of definitions) {
    assert.ok(definition.description.length <= 100, definition.name);
    if (ownerNames.includes(definition.name)) {
      assert.equal(definition.default_member_permissions, '0');
      assert.ok(definition.description.startsWith(OWNER_PREFIX), definition.name);
    } else {
      assert.equal(definition.default_member_permissions, undefined);
      assert.ok(!definition.description.includes('Owner'), definition.name);
    }
    assert.ok(
      !definition.options.some((option) => option.type === 1 || option.type === 2),
      'all commands must be directly invokable without a subcommand or group',
    );
  }
  const pause = definitions.find((command) => command.name === 'pause').options[0];
  assert.equal(pause.min_value, 5);
  assert.equal(pause.max_value, 1440);
  for (const name of ['history', 'compare']) {
    const window = definitions.find((command) => command.name === name).options[0];
    assert.equal(window.name, 'window', 'the option offers hours and days, so it is not "hours"');
    assert.deepEqual(
      window.choices.map((choice) => [choice.name, choice.value]),
      [
        ['1 hour', 1],
        ['6 hours', 6],
        ['24 hours', 24],
        ['7 days', 168],
        ['30 days', 720],
        ['365 days', 8760],
      ],
    );
  }
});

test('owner commands are not registered without ADMIN_ID, and earlier ones are retired', async () => {
  const names = commandDefinitions({ owner: false }).map((command) => command.name);
  assert.deepEqual(names, [
    'about',
    'stats',
    'uptime',
    'outages',
    'history',
    'compare',
    'ping',
    'vibe',
    'help',
  ]);
  const guildId = config().guildId;
  const registered = new Map([
    ['owner', { id: 'owner', name: 'diagnostics', type: ApplicationCommandType.ChatInput }],
    ['legacy', { id: 'legacy', name: 'optiplex', type: ApplicationCommandType.ChatInput }],
    ['context', { id: 'context', name: 'audit', type: ApplicationCommandType.User }],
  ]);
  const created = [];
  const deleted = [];
  await registerCommands(
    {
      fetch: async () => registered,
      create: async (definition) => {
        created.push(definition.name);
      },
      delete: async (id) => {
        assert.equal(created.length, 9, 'replacements first');
        deleted.push(id);
      },
    },
    guildId,
    { owner: false },
  );
  assert.deepEqual(created, names);
  assert.deepEqual(deleted, ['owner', 'legacy'], 'other command types are left alone');
});

test('registration retires only the old slash-command groups and is safe to repeat', async () => {
  const guildId = config().guildId;
  const registered = new Map([
    ['old-public', { id: 'old-public', name: 'optiplex', type: ApplicationCommandType.ChatInput }],
    [
      'old-owner',
      { id: 'old-owner', name: 'optiplex-admin', type: ApplicationCommandType.ChatInput },
    ],
    ['other', { id: 'other', name: 'another-command', type: ApplicationCommandType.ChatInput }],
    ['context', { id: 'context', name: 'optiplex', type: ApplicationCommandType.User }],
  ]);
  const created = [];
  const deleted = [];
  const manager = {
    create: async (definition, guild) => {
      assert.equal(guild, guildId);
      created.push(definition.name);
    },
    fetch: async (options) => {
      assert.deepEqual(options, { guildId });
      return registered;
    },
    delete: async (id, guild) => {
      assert.equal(guild, guildId);
      assert.equal(created.length, 15, 'register every replacement before retiring the old groups');
      deleted.push(id);
      registered.delete(id);
    },
  };
  await registerCommands(manager, guildId);
  assert.deepEqual(deleted, ['old-public', 'old-owner']);
  assert.equal(registered.has('other'), true);
  assert.equal(registered.has('context'), true);
  await registerCommands(manager, guildId);
  assert.equal(created.length, 30);
  assert.deepEqual(deleted, ['old-public', 'old-owner']);
});

test('failed command registration does not delete the old groups', async () => {
  let fetched = false;
  let deleted = false;
  const failure = new Error('fixture registration failure');
  await assert.rejects(
    registerCommands(
      {
        create: async (definition) => {
          if (definition.name === 'history') throw failure;
        },
        fetch: async () => {
          fetched = true;
          return new Map();
        },
        delete: async () => {
          deleted = true;
        },
      },
      config().guildId,
    ),
    failure,
  );
  assert.equal(fetched, true);
  assert.equal(deleted, false);
});

test('unchanged commands require only one fetch and preserve unrelated application commands', async () => {
  const client = new Client({ intents: [] });
  const registered = new Collection(
    commandDefinitions().map((builder, index) => {
      const id = String(100000000000000000n + BigInt(index));
      const data = {
        ...JSON.parse(JSON.stringify(builder.toJSON())),
        id,
        application_id: config().applicationId,
        version: '888888888888888888',
        type: ApplicationCommandType.ChatInput,
        nsfw: false,
      };
      return [id, new ApplicationCommand(client, data, null, config().guildId)];
    }),
  );
  registered.set('unrelated', {
    id: 'unrelated',
    type: ApplicationCommandType.ChatInput,
    name: 'unrelated',
  });
  registered.set('context', { id: 'context', type: ApplicationCommandType.User, name: 'optiplex' });
  let fetches = 0;
  const writes = [];
  const manager = {
    fetch: async () => {
      fetches++;
      return registered;
    },
    create: async (definition) => {
      writes.push(definition.name);
    },
    delete: async () => {
      assert.fail('unrelated commands must be preserved');
    },
  };
  await registerCommands(manager, config().guildId);
  assert.equal(fetches, 1);
  assert.deepEqual(writes, []);
  registered.find((command) => command.name === 'stats').description = 'old definition';
  await registerCommands(manager, config().guildId);
  assert.equal(fetches, 2);
  assert.deepEqual(writes, ['stats']);
  await client.destroy();
});

test('owner authorization fails closed even when the caller has Discord Administrator', async () => {
  for (const settings of [{}, { ADMIN_ID: '' }]) {
    for (const command of ['diagnostics', 'snapshot', 'digest', 'pause', 'resume', 'audit']) {
      const { context, interaction, events, sent } = harness(settings);
      const request = interaction(command);
      request.user.id = '555555555555555555';
      assert.equal(request.memberPermissions.has(PermissionFlagsBits.Administrator), true);
      await handleCommand(request, context);
      assert.deepEqual(events, ['reply']);
      assert.equal(request.calls[0][1].flags, MessageFlags.Ephemeral);
      assert.deepEqual(request.calls[0][1].allowedMentions, { parse: [] });
      const denial = request.calls[0][1].embeds[0].toJSON();
      assert.equal(denial.title, 'Owner only');
      assert.equal(denial.color, STATUS_COLORS.muted);
      assert.equal(context.reports.isPaused(), false);
      assert.equal(context.cache.last, null);
      assert.equal(sent.length, 0);
    }
  }
  const { context, interaction, events } = harness({ ADMIN_ID: '' });
  await handleCommand(interaction('diagnostics'), context);
  assert.deepEqual(events, ['reply'], 'the intended owner is denied too when ADMIN_ID is blank');
});

test('guild and DM checks run before metrics or owner controls', async () => {
  for (const guildId of [null, '666666666666666666']) {
    for (const { name: command } of commandDefinitions().map((definition) => definition.toJSON())) {
      const { context, interaction, events } = harness();
      const request = interaction(command);
      request.guildId = guildId;
      await handleCommand(request, context);
      assert.deepEqual(events, ['reply']);
      assert.equal(request.calls[0][1].flags, MessageFlags.Ephemeral);
      assert.equal(context.reports.isPaused(), false);
    }
  }
});

test('live stats acknowledge before collecting and commands do not add history samples', async () => {
  const { context, interaction, events } = harness();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  context.cache = new MetricsCache(async () => {
    events.push('read');
    await gate;
    return snapshot();
  });
  const request = interaction();
  const pending = handleCommand(request, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['defer', 'read']);
  release();
  assert.equal(await pending, true);
  assert.deepEqual(events, ['defer', 'read', 'edit']);
  assert.deepEqual(request.calls[0][1], {});
});

test('about, help, history and Discord ping work without host readings', async () => {
  for (const command of ['about', 'help', 'history', 'compare', 'outages', 'ping']) {
    const { context, interaction, events } = harness();
    const request = interaction(command);
    await handleCommand(request, context);
    assert.deepEqual(events, ['defer', 'edit']);
    assert.deepEqual(request.calls[1][1].allowedMentions, { parse: [] });
    // Answers that concern only the asker stay out of the channel.
    assert.deepEqual(
      request.calls[0][1],
      ['about', 'help', 'ping'].includes(command) ? { flags: MessageFlags.Ephemeral } : {},
    );
  }
});

test('/outages adds the 30-day strip from the archive calendar to either window', async () => {
  const { context, interaction } = harness();
  context.cooldown = new Cooldown(0);
  const daily = Array.from({ length: 90 }, (_, i) => ({
    day: new Date(Date.UTC(2026, 9, 1) + i * 86400_000).toISOString().slice(0, 10),
    coveragePercent: i < 75 ? null : 100,
  }));
  context.archive.availability = async () => ({
    windows: [7, 30].map((days) => ({ days, coveragePercent: null, recentGaps: [] })),
    daily,
  });
  for (const days of [7, 30]) {
    const request = interaction('outages', { days });
    await handleCommand(request, context);
    const embed = request.calls[1][1].embeds[0];
    const json = typeof embed.toJSON === 'function' ? embed.toJSON() : embed;
    assert.equal(json.title, `Monitoring gaps · ${days} days`);
    const strip = json.fields.find((item) => item.name === 'Daily coverage · 30 days');
    assert.match(strip.value, /^`·{15}█{15}`\n/);
  }
});

test('history and compare read the window option in hours', async () => {
  const { context, interaction } = harness();
  const asked = [];
  context.archive.summary = async (minutes) => {
    asked.push(['summary', minutes]);
    return historySummary({ minutes });
  };
  context.archive.compare = async (minutes) => {
    asked.push(['compare', minutes]);
    return { current: historySummary({ minutes }), previous: historySummary({ minutes }) };
  };
  context.cooldown = new Cooldown(0);
  await handleCommand(interaction('history'), context);
  await handleCommand(interaction('history', { window: 8760 }), context);
  await handleCommand(interaction('compare'), context);
  await handleCommand(interaction('compare', { window: 168 }), context);
  assert.deepEqual(asked, [
    ['summary', 60],
    ['summary', 525600],
    ['compare', 1440],
    ['compare', 10080],
  ]);
});

test('every owner reply is private and only the explicit snapshot command posts publicly', async () => {
  for (const command of ['diagnostics', 'snapshot', 'digest', 'pause', 'resume', 'audit']) {
    const { context, interaction, sent } = harness();
    const request = interaction(command);
    await handleCommand(request, context);
    assert.equal(request.calls[0][0], 'defer');
    assert.equal(request.calls[0][1].flags, MessageFlags.Ephemeral);
    assert.deepEqual(request.calls[1][1].allowedMentions, { parse: [] });
    assert.equal(sent.length, command === 'snapshot' ? 1 : 0);
    if (command === 'snapshot') {
      assert.ok(context.reports.lastReportAt);
      assert.match(
        request.calls[1][1].embeds[0].toJSON().description,
        new RegExp(context.config.channelId),
      );
    }
    if (command === 'pause') {
      assert.equal(context.reports.isPaused(), true);
      assert.match(
        request.calls[1][1].embeds[0].toJSON().description,
        /thermal alerts, memory alerts and CPU alerts continue/,
      );
    }
  }
});

test('/digest previews last week privately, with the embed the Monday post uses', async () => {
  const { context, interaction, events, sent } = harness({
    DASHBOARD_PUBLIC_URL: 'https://dashboard.test',
  });
  const asked = [];
  const digest = context.archive.digest;
  context.archive.digest = async (window) => {
    asked.push(window);
    return digest(window);
  };
  const before = Date.now();
  const request = interaction('digest');
  await handleCommand(request, context);
  assert.deepEqual(events, ['defer', 'digest', 'edit']);
  assert.equal(request.calls[0][1].flags, MessageFlags.Ephemeral);
  assert.equal(sent.length, 0, 'a preview never posts in the channel');
  // The last complete Monday-to-Monday week before now, in the bot's local time.
  const expected = lastWeekWindow(before);
  assert.deepEqual(asked, [expected]);
  assert.ok(expected.to <= before && before - expected.to < 7 * 86400_000);
  const embed = request.calls[1][1].embeds[0].toJSON();
  assert.match(embed.title, /^Weekly digest · week \d{1,2}, \d{4}$/);
  assert.equal(embed.fields.at(-1).value, '[Live readings and history](https://dashboard.test/)');
});

test('the global manual-post cooldown prevents channel spam without disabling the scheduler', async () => {
  const { context, interaction, sent } = harness();
  context.cooldown = new Cooldown(0);
  await handleCommand(interaction('snapshot'), context);
  const second = interaction('snapshot');
  await handleCommand(second, context);
  assert.equal(sent.length, 1);
  assert.match(second.calls[1][1].embeds[0].toJSON().title, /cooldown/);
  assert.equal(context.reports.isPaused(), false);
});

test('command cooldowns apply per person and per command', async () => {
  const { context, interaction, events } = harness();
  await handleCommand(interaction('stats'), context);
  const repeated = interaction('stats');
  await handleCommand(repeated, context);
  assert.equal(repeated.calls[0][0], 'reply');
  assert.equal(repeated.calls[0][1].flags, MessageFlags.Ephemeral);
  const cooldown = repeated.calls[0][1].embeds[0].toJSON();
  assert.equal(cooldown.title, 'Cooldown');
  assert.equal(cooldown.color, STATUS_COLORS.muted);
  assert.match(cooldown.description, /Try again in 10 seconds\.$/);
  const other = interaction('stats');
  other.user.id = '555555555555555555';
  await handleCommand(other, context);
  assert.equal(other.calls[0][0], 'defer');
  const help = interaction('help');
  await handleCommand(help, context);
  assert.equal(help.calls[0][0], 'defer', '/help after /stats is not a repeat');
  assert.equal(events.filter((event) => event === 'read').length, 1);
});

test('resume says so when nothing was paused, and pause names what keeps running', async () => {
  const { context, interaction } = harness();
  context.cooldown = new Cooldown(0);
  const idle = interaction('resume');
  await handleCommand(idle, context);
  assert.equal(idle.calls[1][1].embeds[0].toJSON().title, 'Reports were not paused');
  const pause = interaction('pause', { minutes: 30 });
  await handleCommand(pause, context);
  assert.match(
    pause.calls[1][1].embeds[0].toJSON().description,
    /<t:\d+:f> \(<t:\d+:R>\)\.\nSampling, thermal alerts, memory alerts and CPU alerts continue\. A bot restart clears the pause\./,
  );
  const resume = interaction('resume');
  await handleCommand(resume, context);
  assert.equal(resume.calls[1][1].embeds[0].toJSON().title, 'Scheduled reports resumed');
  assert.equal(context.reports.isPaused(), false);
});

test('retired command names get a private pointer to the new commands', async () => {
  for (const name of ['optiplex', 'optiplex-admin']) {
    const { context, interaction, events } = harness();
    const outcomes = [];
    context.auditOutcome = (value) => outcomes.push(value);
    const request = interaction(name);
    assert.equal(await handleCommand(request, context), true);
    assert.deepEqual(events, ['reply']);
    assert.equal(request.calls[0][1].flags, MessageFlags.Ephemeral);
    const embed = request.calls[0][1].embeds[0].toJSON();
    assert.equal(embed.title, 'Command replaced');
    assert.match(embed.description, /`\/stats`/);
    assert.deepEqual(outcomes, ['denied']);
  }
});

test('a failed forced post records a failure without claiming success', async () => {
  const { context, interaction } = harness();
  context.reporter.send = async () => {
    throw new Error('fixture permission failure');
  };
  const request = interaction('snapshot');
  await assert.rejects(handleCommand(request, context), /fixture permission failure/);
  assert.equal(context.reports.lastReportAt, null);
  assert.equal(context.reports.failures.manual, 1);
  assert.equal(context.reports.failures.scheduled, 0);
  assert.deepEqual(
    request.calls.map(([method]) => method),
    ['defer'],
  );
});

test('unknown commands are ignored instead of acknowledging another handler’s command', async () => {
  const { context, interaction, events } = harness();
  assert.equal(await handleCommand(interaction('another-bot-command'), context), false);
  assert.deepEqual(events, []);
});

test('the README command tables match the picker descriptions and mark every owner command', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const section = readme.slice(readme.indexOf('## Commands'), readme.indexOf('## Setup'));
  const owner = section.indexOf('### Owner-only commands');
  assert.ok(owner > 0);
  const rows = (text) =>
    new Map(
      [...text.matchAll(/^\| `\/([a-z-]+)[^`]*` \| (.+) \|$/gm)].map((match) => [
        match[1],
        match[2],
      ]),
    );
  const publicRows = rows(section.slice(0, owner));
  const ownerRows = rows(section.slice(owner));
  for (const command of commandDefinitions().map((definition) => definition.toJSON())) {
    const isOwner = command.default_member_permissions === '0';
    const table = isOwner ? ownerRows : publicRows;
    const row = table.get(command.name);
    assert.ok(row, `/${command.name} is in the ${isOwner ? 'owner-only' : 'public'} table`);
    assert.ok(
      row.startsWith(command.description.replace(OWNER_PREFIX, '')),
      `/${command.name}: "${row}" starts with the picker text`,
    );
  }
  assert.equal(publicRows.size + ownerRows.size, commandDefinitions().length);
  for (const name of ['history', 'compare'])
    assert.match(section, new RegExp(`\`/${name} window:`), 'examples use the window option');
});
