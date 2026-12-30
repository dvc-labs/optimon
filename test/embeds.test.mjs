import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aboutEmbed,
  alertText,
  auditEmbed,
  comparisonEmbed,
  cooldownEmbed,
  deniedEmbed,
  diagnosticsEmbed,
  digestEmbed,
  diskEmbed,
  failureEmbed,
  helpEmbed,
  historyEmbed,
  memoryEmbed,
  notReadyEmbed,
  outagesEmbed,
  pausedEmbed,
  pingEmbed,
  replacedEmbed,
  resumedEmbed,
  snapshotPostedEmbed,
  statsEmbed,
  storageRecoveryField,
  thermalEmbed,
  throttleEmbed,
  uptimeEmbed,
  vibeEmbed,
  FOOTER,
  BRAND_COLOR,
  STATUS_COLORS,
} from '../dist/embeds.js';
import {
  MEMORY_RECOVER_PERCENT,
  MEMORY_STALL_WARN_PERCENT,
  MEMORY_WARN_PERCENT,
  THERMAL_WARN_C,
  THERMAL_RECOVER_C,
  THROTTLE_QUIET_MINUTES,
} from '../dist/monitoring.js';
import { VERSION } from '../dist/version.js';
import { nextDigestAt } from '../dist/digest.js';
import {
  config,
  cpuClock,
  ownerId,
  pressure,
  snapshot,
  historySummary,
  telemetryStatus,
  throttle,
  weeklyDigest,
} from './fixtures.mjs';
import { assertDiscordEmbed, field, plain } from './discord-limits.mjs';

const DAY = 86400_000;
const at = snapshot().capturedAt.getTime();
const failures = {
  scheduled: 0,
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
};
const GIB = 1024 ** 3;
/** Memory at a given share of 8 GiB in use. */
function memoryAt(percent) {
  const used = (percent / 100) * 8 * GIB;
  return { total: 8 * GIB, used, available: 8 * GIB - used, percent };
}

function diagnostics(overrides = {}) {
  return {
    rss: 100 * 1024 ** 2,
    heapUsed: 20 * 1024 ** 2,
    heapTotal: 30 * 1024 ** 2,
    gatewayMs: 42,
    now: at + 2000,
    reports: { pausedUntil: null, lastReportAt: null, failures: { ...failures } },
    historyStorage: telemetryStatus({ lastSavedAt: at }),
    ...overrides,
  };
}

function window(days, overrides = {}) {
  return {
    days,
    from: at - days * DAY,
    to: at,
    observedFrom: at - days * DAY,
    observedMs: days * DAY,
    coveredMs: days * DAY,
    coveragePercent: 100,
    gapCount: 0,
    missingMs: 0,
    recentGaps: [],
    ...overrides,
  };
}

function availability(windows = [window(7), window(30)]) {
  return { generatedAt: at, firstAt: at - 30 * DAY, lastAt: at, windows, daily: daily() };
}

/** The 90-day calendar ending on 24 October 2026, oldest first, with the given coverage. */
function daily(coverage = (i) => (i < 70 ? null : 100)) {
  const last = Date.parse('2026-10-24T00:00:00Z');
  return Array.from({ length: 90 }, (_, i) => ({
    day: new Date(last - (89 - i) * DAY).toISOString().slice(0, 10),
    coveragePercent: coverage(i),
  }));
}

test('every embed has the shared footer, a timestamp and Discord-valid field lengths', () => {
  const cfg = config();
  const data = snapshot();
  const summary = historySummary();
  const gappy = window(7, {
    coveragePercent: 82.7,
    gapCount: 1,
    missingMs: 3.5 * 60_000,
    recentGaps: [{ lastSeenAt: at - DAY, resumedAt: at - DAY + 300_000, durationMs: 210_000 }],
  });
  const startup = statsEmbed(data, cfg, true, null).addFields(storageRecoveryField());
  const embeds = {
    about: aboutEmbed(cfg),
    help: helpEmbed(cfg),
    history: historyEmbed(summary),
    emptyHistory: historyEmbed(
      historySummary({ count: 0, cpu: null, memory: null, temperature: null }),
    ),
    audit: auditEmbed([]),
    compare: comparisonEmbed({ current: summary, previous: summary }),
    ping: pingEmbed(42, 57),
    uptime: uptimeEmbed(data, cfg),
    uptimeWithCoverage: uptimeEmbed(data, cfg, availability([gappy, window(30)])),
    outages: outagesEmbed(gappy),
    outagesWithStrip: outagesEmbed(gappy, daily()),
    noOutages: outagesEmbed(window(30)),
    vibe: vibeEmbed(data, cfg),
    stats: statsEmbed(data, cfg),
    startup,
    thermalHot: thermalEmbed('hot', data, cfg),
    thermalRecovered: thermalEmbed('recovered', data, cfg),
    diskHot: diskEmbed(
      'hot',
      snapshot({ disk: { total: 100, used: 91, available: 9, percent: 91 } }),
      cfg,
    ),
    diskRecovered: diskEmbed('recovered', data, cfg),
    memoryHot: memoryEmbed('hot', snapshot({ memory: memoryAt(93) }), cfg),
    memoryRecovered: memoryEmbed('recovered', data, cfg),
    memoryStalled: memoryEmbed(
      'hot',
      snapshot({ pressure: pressure({ memoryFull: [9, 7.2, 3] }) }),
      cfg,
    ),
    memoryUnreported: memoryEmbed(
      'hot',
      snapshot({ memory: null, swap: null, memoryBreakdown: null }),
      cfg,
    ),
    throttleHot: throttleEmbed(
      'hot',
      snapshot({ throttle: throttle({ core: 3, pkg: 1, coreMs: 1400, packageMs: 350 }) }),
      cfg,
      { startedAt: at - 120_000, lastAt: at, coreEvents: 3, packageEvents: 1 },
    ),
    throttleRecovered: throttleEmbed('recovered', data, cfg),
    throttleUnreported: throttleEmbed(
      'hot',
      snapshot({ cpuClock: null, throttle: null, temperatures: [] }),
      cfg,
    ),
    diagnostics: diagnosticsEmbed(data, cfg, diagnostics()),
    digest: digestEmbed(weeklyDigest(), cfg),
    deniedGuild: deniedEmbed('guild'),
    deniedOwner: deniedEmbed('owner'),
    ownerOff: deniedEmbed('owner-disabled'),
    cooldown: cooldownEmbed(1000),
    snapshotCooldown: cooldownEmbed(59_000, true),
    notReady: notReadyEmbed(),
    replaced: replacedEmbed(),
    paused: pausedEmbed(at + 3600_000, cfg),
    resumed: resumedEmbed(cfg, true),
    notPaused: resumedEmbed(cfg, false),
    posted: snapshotPostedEmbed(cfg),
    failed: failureEmbed(new Error('private-fixture-detail')),
  };
  assert.ok(FOOTER.includes(`v${VERSION}`));
  assert.equal(FOOTER, `Optimon · v${VERSION} · dvc.labs`, 'one separator throughout');
  for (const [label, embed] of Object.entries(embeds)) {
    const payload = assertDiscordEmbed(embed, label);
    const json = JSON.stringify(payload);
    assert.ok(!json.includes(cfg.token), label);
    assert.ok(!json.includes(cfg.adminId), label);
    assert.ok(!json.includes('private-fixture-detail'), label);
    assert.ok(!json.includes('Unavailable'), `${label}: uses the shared empty-state words`);
  }
  assert.match(field(startup.toJSON(), 'Storage recovery'), /preserved separately/);
});

test('every embed stays within Discord limits in its largest form', () => {
  // The report interval is fixed at 60 minutes and the environment cannot change it, so set a
  // day-long interval on the object to keep the longest schedule wording within the limits.
  const cfg = {
    ...config({
      HOST_NAME: 'h'.repeat(64),
      DASHBOARD_PUBLIC_URL: 'https://dashboard.test',
      HEARTBEAT_URL: 'https://example.invalid/fixture',
      HOST_DISK_PATH: '/host-metrics/disk',
      ALERT_ROLE_ID: '444444444444444444',
      AUDIT_RETENTION_DAYS: '3650',
    }),
    intervalMinutes: 1440,
  };
  const temperatures = Array.from({ length: 12 }, (_, i) => ({
    label: `${i ? `Core ${i}` : 'Package id 0'} ${'x'.repeat(50)}`.slice(0, 64),
    celsius: 99.9 + i,
  }));
  const big = snapshot({
    cores: 128,
    hostUptime: 3650 * 86400,
    botUptime: 3650 * 86400,
    runnableTasks: 123456,
    cpuDetails: {
      iowaitPercent: 99.9,
      stealPercent: 99.9,
      perCore: Array.from({ length: 128 }, (_, id) => ({ id: id + 4000, percent: 99.9 })),
    },
    memory: { total: 2 ** 50, used: 2 ** 49, available: 2 ** 49, percent: 50 },
    swap: { total: 2 ** 50, free: 2 ** 49, used: 2 ** 49, percent: 50 },
    disk: { total: 2 ** 52, used: 2 ** 51, available: 2 ** 51, percent: 50 },
    load: [1234.56, 1234.56, 1234.56],
    temperatures,
    pressure: pressure({
      cpu: [100, 100, 100],
      memory: [100, 100, 100],
      memoryFull: [100, 100, 100],
    }),
    cpuClock: {
      ...cpuClock(Array.from({ length: 128 }, () => 99999)),
      perCpu: Array.from({ length: 128 }, (_, id) => ({
        id: id + 4000,
        packageId: 2 ** 31,
        coreId: 2 ** 31,
        mhz: 99999,
      })),
    },
    throttle: throttle({
      core: Number.MAX_SAFE_INTEGER,
      pkg: Number.MAX_SAFE_INTEGER,
      coreMs: Number.MAX_SAFE_INTEGER,
      packageMs: Number.MAX_SAFE_INTEGER,
      recent: {
        coreEvents: Number.MAX_SAFE_INTEGER,
        packageEvents: Number.MAX_SAFE_INTEGER,
        minutes: 60,
      },
    }),
    unavailable: [
      'CPU usage',
      'Memory',
      'Host swap',
      'Host uptime',
      'Load averages',
      'CPU temperatures',
      'Host boot/process counters',
      'Memory breakdown',
      'Disk space',
      'CPU pressure',
      'Memory pressure',
      'I/O pressure',
      'CPU clock',
      'Thermal throttle counters',
    ],
  });
  const gaps = window(30, {
    observedFrom: at - 29 * DAY,
    coveragePercent: 12.3,
    gapCount: 123456,
    missingMs: 25 * DAY,
    recentGaps: Array.from({ length: 5 }, (_, i) => ({
      lastSeenAt: at - (i + 2) * DAY,
      resumedAt: i ? at - (i + 1) * DAY : null,
      durationMs: DAY - 1,
    })),
  });
  const metric = { count: 525600, min: 0.1, mean: 55.5, max: 150, graph: '█'.repeat(24) };
  const year = historySummary({
    minutes: 525600,
    count: 525600,
    cpu: { ...metric },
    memory: { ...metric },
    temperature: { ...metric },
    memoryStall: { ...metric, max: 100 },
  });
  const entries = Array.from({ length: 20 }, (_, index) => ({
    command: 'diagnostics',
    outcome: 'interrupted',
    actorId: ownerId,
    startedAt: at - index * 60_000,
    finishedAt: at,
    durationMs: 123456789,
  }));
  const startup = statsEmbed(big, cfg, true, {
    previousAt: at - 400 * DAY,
    firstAt: at,
    bootTime: at - DAY,
    previous: { version: 'x'.repeat(32), cleanStopAt: null },
  }).addFields(storageRecoveryField());
  const counters = {
    scheduled: 999999,
    startup: 999999,
    manual: 999999,
    thermal: 999999,
    disk: 999999,
    memory: 999999,
    throttle: 999999,
    cpu: 0,
    memoryCritical: 0,
    digest: 999999,
  };
  const embeds = {
    about: aboutEmbed(cfg, { pausedUntil: at + DAY, lastReportAt: at, failures: counters }),
    help: helpEmbed(cfg),
    history: historyEmbed(year),
    audit: auditEmbed(entries),
    compare: comparisonEmbed({ current: year, previous: year }),
    uptime: uptimeEmbed(big, cfg, availability([gaps, gaps])),
    outages: outagesEmbed(
      gaps,
      // The longest day names (September) at both ends of the strip.
      daily((i) => [100, 99, 50, 0.1, 0, null][i % 6]).map((entry, i) =>
        i === 60
          ? { ...entry, day: '2026-09-23' }
          : i === 89
            ? { ...entry, day: '2026-09-30' }
            : entry,
      ),
    ),
    vibe: vibeEmbed(big, cfg),
    stats: statsEmbed(big, cfg),
    startup,
    thermal: thermalEmbed('hot', big, cfg),
    disk: diskEmbed('hot', big, cfg),
    memory: memoryEmbed('hot', big, cfg),
    throttle: throttleEmbed('hot', big, cfg, {
      startedAt: at,
      lastAt: at,
      coreEvents: Number.MAX_SAFE_INTEGER,
      packageEvents: Number.MAX_SAFE_INTEGER,
    }),
    diagnostics: diagnosticsEmbed(big, cfg, {
      ...diagnostics(),
      rss: 2 ** 40,
      heapUsed: 2 ** 40,
      heapTotal: 2 ** 40,
      gatewayMs: 123456,
      now: at + 999999 * 1000,
      reports: { pausedUntil: at + DAY, lastReportAt: at, failures: counters },
      historyStorage: telemetryStatus({
        healthy: false,
        lastSavedAt: at,
        firstAt: at - 3650 * DAY,
        metricCount: 999999999,
        commandCount: 999999999,
        recoveries: 999999,
        pendingSamples: 999999,
        droppedSamples: 999999,
        auditFailures: 999999,
      }),
      heartbeat: { enabled: true, lastSuccessAt: at, failures: 999999 },
      dashboard: {
        liveHealthy: false,
        historyHealthy: false,
        lastLiveAt: at,
        lastHistoryAt: at,
        liveFailures: 999999,
        historyFailures: 999999,
      },
      connection: {
        connected: true,
        loginFailures: 999999,
        registrationFailures: 999999,
        reconnects: 999999,
        lastReadyAt: at,
        lastDisconnectAt: at,
        lastResumeAt: at,
      },
      channel: {
        checkedAt: at,
        missing: [
          'View Channel',
          'Send Messages',
          'Embed Links',
          'Mention All Roles (or make the alert role mentionable)',
        ],
        error: null,
      },
    }),
    paused: pausedEmbed(nextDigestAt(at) + DAY, cfg, nextDigestAt(at) - 1),
    digest: digestEmbed(weeklyDigest(), cfg),
  };
  for (const [label, embed] of Object.entries(embeds)) assertDiscordEmbed(embed, label);
  assert.match(embeds.paused.toJSON().description, /weekly digest due <t:\d+:f> is skipped\.$/);
  const detail = field(embeds.stats.toJSON(), 'CPU detail');
  assert.match(
    detail,
    /\d+ more logical CPUs and \d+ more sensors not shown\.$/,
    'a long per-CPU list is cut, not overflowing',
  );
  assert.match(detail, /CPU 4000/);
  assert.equal(embeds.audit.toJSON().fields.length, 20);
});

test('stats lead with short inline readings and name the hottest sensor that sets the colour', () => {
  const data = snapshot({
    temperatures: [
      { label: 'Package id 0', celsius: 78 },
      { label: 'Core 0', celsius: 76.5 },
      { label: 'Core 3', celsius: 81 },
    ],
    cpuDetails: {
      iowaitPercent: 0.5,
      stealPercent: 0,
      perCore: [
        { id: 0, percent: 3 },
        { id: 1, percent: 100 },
        { id: 2, percent: null },
      ],
    },
    disk: {
      total: 100 * 1024 ** 3,
      used: 45.2 * 1024 ** 3,
      available: 4.5 * 1024 ** 3,
      percent: 90.9,
    },
  });
  const result = statsEmbed(data, config()).toJSON();
  assert.equal(result.title, 'Host snapshot');
  assert.equal(result.color, STATUS_COLORS.warn);
  assert.deepEqual(
    result.fields.filter((item) => item.inline).map((item) => item.name),
    ['CPU', 'Memory', 'Hottest CPU sensor', 'Load 1/5/15 min', 'Host uptime', 'Monitor uptime'],
  );
  for (const item of result.fields.filter((value) => value.inline))
    assert.ok(item.value.length <= 18, `${item.name} fits a narrow column: ${item.value}`);
  assert.equal(plain(field(result, 'Hottest CPU sensor')), '81.0 °C · Core 3');
  assert.equal(field(result, 'CPU'), '5.0%');
  assert.equal(field(result, 'Memory'), '12.5% used');
  assert.equal(field(result, 'Load 1/5/15 min'), '0.10 / 0.20 / 0.30');
  assert.equal(plain(field(result, 'Host uptime')), '1 d 1 h');
  assert.equal(field(result, 'Monitor uptime'), 'under a minute');
  // The amber colour is explained in words too, for colour-blind and screen-reader users.
  assert.match(
    plain(result.description),
    /81\.0 °C on Core 3.*at or above the 80\.0 °C warning level/,
  );
  assert.equal(
    plain(field(result, 'Memory and swap')),
    'Memory: 1.0 GiB of 8.0 GiB used · 7.0 GiB available\nSwap: 0 MiB of 4.0 GiB used (0%)',
  );
  assert.equal(
    plain(field(result, 'Root filesystem')),
    '90.9% of usable space used · 45.2 GiB used · 4.5 GiB available',
  );
  const detail = plain(field(result, 'CPU detail'));
  assert.match(detail, /^6 logical CPUs · I\/O wait 0\.5% · steal 0% · 1 runnable task\n```\n/);
  // Busy and clock per logical CPU, beside the sensors; a dash where a CPU reported none.
  assert.match(
    detail,
    /```\n +Busy +Clock +Temperature\nCPU 0 +3\.0% +2,573 MHz +Package +78\.0 °C\nCPU 1 +100% +– +Core 0 +76\.5 °C\nCPU 2 +– +– +Core 3 +81\.0 °C\n```$/,
  );
  assert.equal(
    plain(field(result, 'CPU clock and thermal throttling')),
    'Clock: 2,573 MHz on average, a recent estimate (hardware 800–3,300 MHz)\nThrottling: none since boot',
  );
  assert.ok(!result.fields.some((item) => item.name === 'Not reported'));
  // Pressure stall: one-minute averages, "all" only where it means something.
  assert.equal(
    plain(field(result, 'Pressure stall · 1-minute average')),
    [
      'Share of time tasks waited: some = at least one task, all = every running task at once.',
      '```',
      'Waiting      1 min',
      'CPU some      2.3%',
      'Memory some   0.1%',
      'Memory all      0%',
      'I/O some      0.4%',
      'I/O all       0.2%',
      '```',
    ].join('\n'),
  );
  const partial = statsEmbed(
    snapshot({ pressure: { ...pressure(), io: null }, unavailable: ['I/O pressure'] }),
    config(),
  ).toJSON();
  assert.match(
    plain(field(partial, 'Pressure stall · 1-minute average')),
    /I\/O some +–\nI\/O all +–/,
  );
  assert.equal(field(partial, 'Not reported'), 'I/O pressure stall');
  const none = statsEmbed(snapshot({ pressure: null }), config()).toJSON();
  assert.ok(!none.fields.some((item) => item.name.startsWith('Pressure stall')));
});

test('stats give the CPU clock and thermal throttling since boot and lately, never a made-up zero', () => {
  const name = 'CPU clock and thermal throttling';
  const text = (overrides) =>
    plain(field(statsEmbed(snapshot(overrides), config()).toJSON(), name));
  const counted = { core: 3, pkg: 1, coreMs: 1400, packageMs: 350 };
  assert.equal(
    text({
      throttle: throttle({ ...counted, recent: { coreEvents: 2, packageEvents: 0, minutes: 60 } }),
    }),
    'Clock: 2,573 MHz on average, a recent estimate (hardware 800–3,300 MHz)\n' +
      'Throttling: 3 core events (1.4 s) and 1 package event (350 ms) since boot · **2 core events and 0 package events in the last hour**',
  );
  // A monitor that has run for 12 minutes cannot speak for the whole hour.
  assert.match(
    text({
      throttle: throttle({ ...counted, recent: { coreEvents: 0, packageEvents: 0, minutes: 12 } }),
    }),
    /since boot · none in the last 12 min$/,
  );
  assert.match(
    text({
      throttle: throttle({ ...counted, recent: { coreEvents: 0, packageEvents: 0, minutes: 0 } }),
    }),
    /Throttling: 3 core events \(1\.4 s\) and 1 package event \(350 ms\) since boot$/,
  );
  // A CPU without package thermal status has no package counter: it is left out, not zero.
  assert.match(
    text({
      throttle: throttle({ core: 3, pkg: null, coreMs: null, packageMs: null, recent: null }),
    }),
    /Throttling: 3 core events since boot$/,
  );
  assert.equal(
    text({ cpuClock: cpuClock([null]), throttle: null }),
    'Clock: Not reported\nThrottling: Not reported',
  );
  const hardware = text({ cpuClock: cpuClock([1200, 3300], { minMhz: null, maxMhz: null }) });
  assert.match(hardware, /^Clock: 2,250 MHz on average, a recent estimate\n/);
  // Without a clock the CPU table has no clock column; without the CPU tree there is no field.
  const unclocked = statsEmbed(snapshot({ cpuClock: cpuClock([null]) }), config()).toJSON();
  assert.doesNotMatch(field(unclocked, 'CPU detail'), /Clock/);
  const none = statsEmbed(
    snapshot({
      cpuClock: null,
      throttle: null,
      unavailable: ['CPU clock', 'Thermal throttle counters'],
    }),
    config(),
  ).toJSON();
  assert.ok(!none.fields.some((item) => item.name === name));
  assert.equal(field(none, 'Not reported'), 'CPU clock, Thermal throttle counters');
  // The clock column follows the CPU tree's own ids, also where /proc/stat has none.
  const extra = statsEmbed(
    snapshot({ cpuClock: cpuClock([2573, 800]), cpuDetails: null }),
    config(),
  ).toJSON();
  assert.match(plain(field(extra, 'CPU detail')), /CPU 0 +– +2,573 MHz[^\n]*\nCPU 1 +– +800 MHz/);
});

test('readings that round to 0 or 100 and sizes near 1 GiB print what the dashboard prints', () => {
  const MIB = 1024 ** 2;
  const edge = snapshot({
    cpuPercent: 99.96,
    memory: { total: 8 * 1024 ** 3, used: 3 * MIB, available: 8189 * MIB, percent: 0.04 },
    swap: { total: 4 * 1024 ** 3, free: 3 * 1024 ** 3, used: 1023.4 * MIB, percent: 24.98 },
    cpuDetails: {
      iowaitPercent: 0.04,
      stealPercent: 0,
      perCore: [
        { id: 0, percent: 99.96 },
        { id: 1, percent: 99.94 },
      ],
    },
    disk: { total: 2048 * MIB, used: 1023.5 * MIB, available: 1024.5 * MIB, percent: 49.98 },
  });
  const result = statsEmbed(edge, config()).toJSON();
  assert.equal(field(result, 'CPU'), '100%');
  assert.equal(field(result, 'Memory'), '0% used');
  assert.equal(
    plain(field(result, 'Memory and swap')),
    'Memory: 3 MiB of 8.0 GiB used · 8.0 GiB available\nSwap: 1,023 MiB of 4.0 GiB used (25.0%)',
  );
  assert.equal(
    plain(field(result, 'Root filesystem')),
    '50.0% of usable space used · 1.0 GiB used · 1.0 GiB available',
  );
  const detail = plain(field(result, 'CPU detail'));
  assert.match(detail, /I\/O wait 0% · steal 0%/);
  assert.match(detail, /^CPU 0 +100% +2,573 MHz +Package 31\.0 °C$/m);
  assert.match(detail, /^CPU 1 +99\.9% +–$/m);
  assert.equal(
    plain(field(vibeEmbed(edge, config()).toJSON(), 'The actual readings')),
    'CPU: 100%\nMemory: 0% used\nHottest CPU sensor: 31.0 °C · Package',
  );
  const history = historyEmbed(
    historySummary({
      cpu: { count: 3, min: 0.04, mean: 50, max: 99.96, graph: '▁'.repeat(24) },
    }),
  ).toJSON();
  assert.match(
    field(history, 'CPU'),
    /Min \*\*0%\*\* · average \*\*50\.0%\*\* · peak \*\*100%\*\*/,
  );
  const previous = historySummary({
    cpu: { count: 1, min: 0, mean: 99.96, max: 99.96, graph: '' },
  });
  const current = historySummary({ cpu: { count: 1, min: 0, mean: 0.04, max: 0.04, graph: '' } });
  assert.equal(
    plain(field(comparisonEmbed({ current, previous }).toJSON(), 'CPU')),
    '100% → 0% · Δ \u221299.9 percentage points',
  );
});

test('spans round once, straight to minutes, and never group days', () => {
  const gap = {
    lastSeenAt: at - DAY,
    resumedAt: at - DAY + 269_500,
    durationMs: 4 * 60_000 + 29_500,
  };
  const result = outagesEmbed(
    window(7, { coveragePercent: 99.9, gapCount: 1, missingMs: 89_500, recentGaps: [gap] }),
  ).toJSON();
  // Rounding to seconds first turned 4 min 29.5 s into "5 min" and 89.5 s into "2 min".
  assert.match(plain(field(result, 'Gap 1 of 1')), / · about 4 min missing$/);
  assert.match(plain(field(result, 'Monitoring coverage')), / · about 1 min missing · /);
  const old = snapshot({ hostUptime: (1000 * 24 + 5) * 3600 });
  assert.equal(plain(field(statsEmbed(old, config()).toJSON(), 'Host uptime')), '1000 d 5 h');
});

test('stats colour, server mood, thermal notices and diagnostics share the alert thresholds', () => {
  const hot = snapshot({ temperatures: [{ label: 'Package id 0', celsius: THERMAL_WARN_C }] });
  const below = snapshot({
    temperatures: [{ label: 'Package id 0', celsius: THERMAL_WARN_C - 0.1 }],
  });
  assert.equal(statsEmbed(hot, config()).toJSON().color, STATUS_COLORS.warn);
  assert.equal(statsEmbed(below, config()).toJSON().color, BRAND_COLOR);
  assert.doesNotMatch(statsEmbed(below, config()).toJSON().description, /warning level/);
  assert.match(vibeEmbed(hot, config()).toJSON().description, /Toasty/);
  assert.doesNotMatch(vibeEmbed(below, config()).toJSON().description, /Toasty/);
  assert.match(
    plain(thermalEmbed('hot', hot, config()).toJSON().description),
    new RegExp(`${THERMAL_WARN_C}\\.0 °C`),
  );
  assert.match(
    plain(thermalEmbed('recovered', below, config()).toJSON().description),
    new RegExp(`${THERMAL_RECOVER_C}\\.0 °C`),
  );
  // Memory: the same 90% sets the stats colour, the mood, the alert and the diagnostics line.
  const full = snapshot({ memory: memoryAt(MEMORY_WARN_PERCENT) });
  const almost = snapshot({ memory: memoryAt(MEMORY_WARN_PERCENT - 0.1) });
  const stats = statsEmbed(full, config()).toJSON();
  assert.equal(stats.color, STATUS_COLORS.warn);
  assert.match(
    plain(stats.description),
    /\*\*90\.0% of memory in use\*\*: at or above the 90\.0% warning level\. A channel alert is posted once three readings in a row reach it\./,
  );
  assert.equal(statsEmbed(almost, config()).toJSON().color, BRAND_COLOR);
  assert.doesNotMatch(statsEmbed(almost, config()).toJSON().description, /memory in use/);
  assert.match(vibeEmbed(full, config()).toJSON().description, /The memory would like a word/);
  assert.doesNotMatch(vibeEmbed(almost, config()).toJSON().description, /memory/);
  assert.match(
    plain(memoryEmbed('hot', full, config()).toJSON().description),
    new RegExp(`at least \\*\\*${MEMORY_WARN_PERCENT}\\.0%\\*\\* in three background readings`),
  );
  assert.match(
    plain(memoryEmbed('recovered', { ...almost, pressure: null }, config()).toJSON().description),
    new RegExp(
      `at or below \\*\\*${MEMORY_RECOVER_PERCENT}\\.0%\\*\\* in three background readings`,
    ),
  );
  assert.match(
    field(diagnosticsEmbed(full, config(), diagnostics()).toJSON(), 'Reports and alerts'),
    /Memory alerts: On · 90\.0% used or 5\.0% stall warning \/ 80\.0% and 1\.0% recovery, three readings in a row\n/,
  );
  // Memory stall: every running task waiting for memory over the last minute, from 5%.
  const stalled = snapshot({
    pressure: pressure({ memoryFull: [0, MEMORY_STALL_WARN_PERCENT, 0] }),
  });
  const flowing = snapshot({
    pressure: pressure({ memoryFull: [60, MEMORY_STALL_WARN_PERCENT - 0.01, 60] }),
  });
  const warned = statsEmbed(stalled, config()).toJSON();
  assert.equal(warned.color, STATUS_COLORS.warn);
  assert.match(
    plain(warned.description),
    /\*\*Every running task waited for memory 5\.0% of the last minute\*\*: at or above the 5\.0% warning level\./,
  );
  assert.equal(statsEmbed(flowing, config()).toJSON().color, BRAND_COLOR);
  assert.match(vibeEmbed(stalled, config()).toJSON().description, /The memory would like a word/);
  assert.match(
    plain(memoryEmbed('hot', stalled, config()).toJSON().description),
    /every running task waited for memory at least \*\*5\.0%\*\* of the last minute, in three background readings/,
  );
  assert.match(
    field(
      diagnosticsEmbed(snapshot({ pressure: null }), config(), diagnostics()).toJSON(),
      'Reports and alerts',
    ),
    /three readings in a row · stall not reported, so memory use alone decides/,
  );
});

test('unreadable collectors are listed with the names Discord shows', () => {
  const result = statsEmbed(
    snapshot({
      cpuPercent: null,
      memory: null,
      swap: null,
      load: null,
      temperatures: [],
      cpuDetails: null,
      runnableTasks: null,
      pressure: null,
      unavailable: [
        'CPU usage',
        'Memory',
        'Host swap',
        'CPU temperatures',
        'Memory breakdown',
        'CPU pressure',
        'Memory pressure',
        'I/O pressure',
      ],
    }),
    config(),
  ).toJSON();
  for (const name of ['CPU', 'Memory', 'Hottest CPU sensor', 'Load 1/5/15 min'])
    assert.equal(field(result, name), 'Not reported');
  assert.equal(plain(field(result, 'Memory and swap')), 'Memory: Not reported\nSwap: Not reported');
  assert.equal(
    field(result, 'Not reported'),
    'CPU, Memory, Swap, CPU temperatures, Memory detail, CPU pressure stall, Memory pressure stall, I/O pressure stall',
  );
  assert.equal(
    field(
      statsEmbed(snapshot({ swap: { total: 0, free: 0, used: 0, percent: 0 } }), config()).toJSON(),
      'Memory and swap',
    ).split('\n')[1],
    'Swap: Off (no swap space)',
  );
});

test('owner diagnostics group status into sections and count each failed channel post once', () => {
  const data = snapshot();
  const result = diagnosticsEmbed(data, config(), {
    ...diagnostics({ now: at + 1000 }),
    reports: {
      pausedUntil: null,
      lastReportAt: null,
      failures: {
        scheduled: 0,
        startup: 2,
        manual: 0,
        thermal: 1,
        disk: 3,
        memory: 4,
        throttle: 5,
      },
    },
    historyStorage: telemetryStatus({ metricCount: 24969, firstAt: at - DAY }),
    dashboard: {
      liveHealthy: true,
      historyHealthy: false,
      lastLiveAt: at,
      lastHistoryAt: null,
      liveFailures: 0,
      historyFailures: 2,
    },
    connection: {
      connected: true,
      loginFailures: 2,
      registrationFailures: 1,
      reconnects: 3,
      lastReadyAt: at - 3600_000,
      lastDisconnectAt: at - 60_000,
      lastResumeAt: at,
    },
    channel: { checkedAt: at, missing: ['Embed Links'], error: null },
  }).toJSON();
  assert.deepEqual(
    result.fields.map((item) => item.name),
    [
      'Bot process',
      'History storage',
      'Reports and alerts',
      'Command audit',
      'Discord session',
      'Dashboard exports',
      'External heartbeat',
      'Pressure stall',
      'Readings not reported',
    ],
  );
  assert.equal(
    plain(field(result, 'Pressure stall')),
    [
      'Share of time tasks waited: some = at least one task, all = every running task at once. The memory alert watches "Memory all" over 1 minute.',
      '```',
      'Waiting      10 s  1 min  5 min',
      'CPU some     1.5%   2.3%   2.8%',
      'Memory some  0.1%   0.1%     0%',
      'Memory all     0%     0%     0%',
      'I/O some     0.3%   0.4%   0.4%',
      'I/O all      0.1%   0.2%   0.2%',
      '```',
    ].join('\n'),
  );
  assert.equal(
    field(
      diagnosticsEmbed(snapshot({ pressure: null }), config(), diagnostics()).toJSON(),
      'Pressure stall',
    ),
    'Not reported',
  );
  assert.ok(result.fields.every((item) => !item.inline));
  const reports = plain(field(result, 'Reports and alerts'));
  assert.match(
    reports,
    /Channel post failures: scheduled 0 · startup 2 · manual 0 · thermal 1 · disk 3 · memory 4 · throttle 5/,
  );
  assert.match(
    reports,
    /Throttle alerts: On · the first new throttle event warns; 30 minutes without one recovers/,
  );
  assert.match(
    plain(
      field(
        diagnosticsEmbed(snapshot({ throttle: null }), config(), diagnostics()).toJSON(),
        'Reports and alerts',
      ),
    ),
    /Throttle alerts: Inactive \(throttle counters not reported\)/,
  );
  assert.match(reports, /Report channel: missing Embed Links/);
  assert.match(reports, /Scheduled reports: Every 60 minutes/);
  assert.match(reports, /Thermal alerts: On · 80\.0 °C warning \/ 75\.0 °C recovery/);
  assert.match(reports, /Disk alerts: Inactive \(no disk mount\)/, 'no mount means no disk alerts');
  assert.match(reports, /Alert mentions: Off/);
  assert.match(plain(field(result, 'Bot process')), /snapshot age: 1 second$/);
  assert.match(field(result, 'History storage'), /24,969 readings since <t:\d+:f>/);
  const session = field(result, 'Discord session');
  assert.match(session, new RegExp(`Session started: <t:${(at - 3600_000) / 1000}:R>`));
  assert.doesNotMatch(session, /Connected/);
  assert.match(session, /Login failures: 2 · setup failures: 1 · reconnects: 3/);
  assert.match(
    field(result, 'Dashboard exports'),
    /^Live: Healthy · failures 0.*\nHistory: Failed · failures 2 · last success None yet$/,
  );
  assert.equal(field(result, 'External heartbeat'), 'Off');
  assert.equal(field(result, 'Readings not reported'), 'None');
  const mounted = diagnosticsEmbed(
    data,
    config({ HOST_DISK_PATH: '/host-metrics/disk', ALERT_ROLE_ID: '444444444444444444' }),
    diagnostics(),
  ).toJSON();
  assert.match(
    field(mounted, 'Reports and alerts'),
    /Disk alerts: On · 90\.0% warning \/ 85\.0% recovery/,
  );
  assert.match(
    field(mounted, 'Reports and alerts'),
    /Alert mentions: <@&444444444444444444> on warnings/,
  );
  assert.match(field(mounted, 'Reports and alerts'), /Report channel: not checked yet/);
  const off = diagnosticsEmbed(
    data,
    config({ DISK_ALERTS_ENABLED: 'false', THERMAL_ALERTS_ENABLED: 'false' }),
    {
      ...diagnostics(),
      channel: { checkedAt: at, missing: [], error: 'ReportChannelMismatch' },
    },
  ).toJSON();
  assert.match(
    field(off, 'Reports and alerts'),
    /Thermal alerts: Off\nDisk alerts: Off\nThrottle alerts: Off\nCPU alerts: On · 95\.0% warning in five readings in a row \/ 80\.0% recovery in two readings in a row\nCritical memory: On · under 256\sMiB available \/ above 512\sMiB recovery, two readings in a row\nMemory alerts: On/,
    'memory alerts have no setting; throttle alerts follow the thermal setting',
  );
  assert.match(field(off, 'Reports and alerts'), /Report channel: not found as a text channel/);
});

test('owner diagnostics distinguish retained history from transient process state and report failed saves', () => {
  const data = snapshot();
  const degraded = diagnosticsEmbed(
    data,
    config(),
    diagnostics({
      historyStorage: telemetryStatus({ healthy: false, lastSavedAt: null }),
    }),
  ).toJSON();
  assert.match(degraded.description, /persisted history/);
  const status = field(degraded, 'History storage');
  assert.match(status, /Read-only worker|read-only worker/);
  assert.match(status, /Degraded/);
  assert.match(status, /None yet/);
  const healthy = diagnosticsEmbed(data, config(), diagnostics()).toJSON();
  assert.match(field(healthy, 'History storage'), /Healthy/);
});

test('uptime keeps host boot and monitor start separate and states coverage caveats once', () => {
  const data = snapshot({ bootTime: null });
  const result = uptimeEmbed(data, config()).toJSON();
  assert.equal(plain(field(result, 'Host uptime')), '1 d 1 h');
  assert.equal(field(result, 'Monitor uptime'), 'under a minute');
  assert.equal(
    field(uptimeEmbed(snapshot({ botUptime: 0.2 }), config()).toJSON(), 'Monitor uptime'),
    'under a minute',
    'a fresh process is not "none"',
  );
  assert.match(
    field(result, 'Estimated host boot'),
    new RegExp(`^<t:${Math.floor(at / 1000 - 90000)}:f> \\(<t:\\d+:R>\\)$`),
  );
  assert.match(field(result, 'Monitor started'), new RegExp(String(Math.floor(at / 1000 - 30))));
  assert.equal(
    field(
      uptimeEmbed(snapshot({ hostUptime: null, bootTime: null }), config()).toJSON(),
      'Estimated host boot',
    ),
    'Not reported',
  );
  assert.ok(field(uptimeEmbed(snapshot(), config()).toJSON(), 'Host boot'));
  const covered = uptimeEmbed(
    data,
    config(),
    availability([
      window(7, { coveragePercent: 99.5, gapCount: 1, missingMs: 50 * 60_000 }),
      window(30),
    ]),
  ).toJSON();
  assert.match(covered.description, /not proven host uptime/);
  assert.equal(covered.description.match(/90 seconds/g).length, 1);
  assert.equal(
    plain(field(covered, 'Monitoring coverage · 7 days')),
    '**99.5%** of 7 d 0 h observed · about 50 min missing · 1 gap longer than 3.5 minutes',
  );
  assert.equal(
    plain(field(covered, 'Monitoring coverage · 30 days')),
    '**100%** of 30 d 0 h observed · nothing missing · 0 gaps longer than 3.5 minutes',
  );
});

test('outages list one line per gap, say how many are shown and state caveats once', () => {
  const gaps = Array.from({ length: 5 }, (_, i) => ({
    lastSeenAt: at - (i + 2) * DAY,
    resumedAt: i ? at - (i + 1) * DAY - 3600_000 : null,
    durationMs: i ? DAY - 3600_000 - 90_000 : 30_000,
  }));
  const result = outagesEmbed(
    window(30, {
      observedFrom: at - 20 * DAY,
      coveragePercent: 87.5,
      gapCount: 19,
      missingMs: 4 * DAY,
      recentGaps: gaps,
    }),
  ).toJSON();
  assert.equal(result.title, 'Monitoring gaps · 30 days');
  assert.match(result.description, /no cause is inferred/);
  assert.match(result.description, /Showing the 5 most recent of 19 gaps\.$/);
  assert.deepEqual(
    result.fields.map((item) => item.name),
    [
      'Monitoring coverage',
      'Gap 1 of 19',
      'Gap 2 of 19',
      'Gap 3 of 19',
      'Gap 4 of 19',
      'Gap 5 of 19',
    ],
  );
  assert.match(field(result, 'Monitoring coverage'), /observed since <t:\d+:f>/);
  assert.match(
    field(result, 'Gap 1 of 19'),
    /^<t:\d+:f> → no reading since · under a minute missing$/,
  );
  assert.match(
    plain(field(result, 'Gap 2 of 19')),
    /^<t:\d+:f> → <t:\d+:f> · about 22 h 59 min missing$/,
  );
  for (const item of result.fields.slice(1)) assert.ok(!item.value.includes('\n'));
  const single = outagesEmbed(
    window(7, { coveragePercent: 99, gapCount: 1, missingMs: 60_000, recentGaps: [gaps[1]] }),
  ).toJSON();
  assert.doesNotMatch(single.description, /Showing/);
  assert.match(field(single, 'Monitoring coverage'), /· 1 gap longer than/);
  assert.equal(field(single, 'Gap 1 of 1').split('\n').length, 1);
  assert.equal(
    plain(field(outagesEmbed(window(7)).toJSON(), 'Gaps')),
    'No gaps longer than 3.5 minutes in the observed period.',
  );
  assert.equal(
    field(
      outagesEmbed(
        window(7, { observedFrom: null, coveragePercent: null, observedMs: 0 }),
      ).toJSON(),
      'Gaps',
    ),
    'None yet: no archived readings.',
  );
});

test('/outages draws the last 30 days as a strip in the calendar bands, oldest first, with a legend', () => {
  const levels = [100, 99.2, 75, 12.5, 0, null];
  const result = outagesEmbed(
    window(30),
    daily((i) => levels[i % levels.length]),
  ).toJSON();
  assert.deepEqual(
    result.fields.map((item) => item.name),
    ['Monitoring coverage', 'Daily coverage · 30 days', 'Gaps'],
  );
  const [strip, span, legend] = field(result, 'Daily coverage · 30 days').split('\n');
  // One character per day: the 30 days from 25 September to 24 October.
  const marks = strip.match(/^`(.+)`$/)[1];
  assert.equal([...marks].length, 30);
  assert.equal(marks, '██▓▒░·'.repeat(5));
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(
    span,
    `Fri, 25 Sept 2026 → Sat, 24 Oct 2026 (today so far), one character per day in ${zone} time.`,
  );
  // The dashboard's legend words, and a dot for days before the archive, never a 0%.
  assert.equal(
    legend,
    '`█` 99% or more · `▓` 50% to 99% · `▒` under 50% · `░` no readings · `·` not recorded yet',
  );
  // A shorter calendar draws what it has; none at all, or an older reader, draws no strip.
  const young = outagesEmbed(window(7), daily().slice(-3)).toJSON();
  assert.match(field(young, 'Daily coverage · 30 days'), /^`███`\n/);
  for (const value of [[], null, undefined])
    assert.ok(
      !outagesEmbed(window(7), value)
        .toJSON()
        .fields.some((item) => item.name.startsWith('Daily coverage')),
    );
});

test('history uses readings, counts with separators and an honest empty state', () => {
  const one = historySummary({ minutes: 60 });
  const result = historyEmbed(one).toJSON();
  assert.equal(result.title, 'History · last hour');
  assert.match(result.description, /^1 reading in this window\./);
  assert.match(
    result.description,
    /Graph scale: 0–100% or 0–100\u00a0°C, and 0–10% for memory stall; higher values saturate the graph\.$/,
  );
  assert.match(
    field(result, 'Memory stall · some task waiting'),
    /^`▁+`\nMin \*\*5\.0%\*\* · average \*\*5\.0%\*\* · peak \*\*5\.0%\*\*\n1 reading$/,
  );
  // Readings from before memory stall was archived have none: that is said, never shown as 0.
  assert.equal(
    field(
      historyEmbed(historySummary({ memoryStall: null })).toJSON(),
      'Memory stall · some task waiting',
    ),
    'No memory stall readings in this window. Readings from before it was archived have none.',
  );
  assert.match(
    field(result, 'CPU'),
    /Min \*\*5\.0%\*\* · average \*\*5\.0%\*\* · peak \*\*5\.0%\*\*\n1 reading$/,
  );
  assert.match(plain(field(result, 'Hottest CPU sensor')), /Min \*\*5\.0 °C\*\*/);
  const range = field(result, 'First and last reading');
  assert.match(range, /survives restarts/);
  assert.match(range, /Offline periods appear as gaps/);
  const many = historyEmbed(
    historySummary({
      minutes: 525600,
      count: 525600,
      cpu: { count: 24969, min: 0, mean: 12.25, max: 100, graph: '▁'.repeat(24) },
    }),
  ).toJSON();
  assert.equal(many.title, 'History · last 365 days');
  assert.match(many.description, /^525,600 readings/);
  assert.match(
    field(many, 'CPU'),
    /Min \*\*0%\*\* · average \*\*12\.3%\*\* · peak \*\*100%\*\*\n24,969 readings$/,
  );
  const empty = historyEmbed(
    historySummary({
      minutes: 360,
      count: 0,
      firstAt: null,
      lastAt: null,
      cpu: null,
      memory: null,
      temperature: null,
    }),
  ).toJSON();
  assert.equal(
    empty.description,
    'No readings in the last 6 hours; monitoring may have been offline. See `/outages`.',
  );
  assert.equal(empty.fields, undefined, 'no row of empty metric fields');
  assert.match(JSON.stringify(helpEmbed(config()).toJSON()), /history stays on disk/);
});

test('comparisons use days for long windows, explicit signs and a real minus', () => {
  const previous = historySummary({ minutes: 525600, count: 24969 });
  const current = historySummary({ minutes: 525600, cpu: { ...previous.cpu, mean: 8 } });
  const result = comparisonEmbed({ current, previous }).toJSON();
  assert.equal(result.title, 'Compare · last 365 days');
  assert.equal(plain(field(result, 'CPU')), '5.0% → 8.0% · Δ +3.0 percentage points');
  current.cpu.mean = 2;
  assert.equal(
    plain(field(comparisonEmbed({ current, previous }).toJSON(), 'CPU')),
    '5.0% → 2.0% · Δ \u22123.0 percentage points',
  );
  assert.match(field(result, 'Previous window'), /^24,969 readings\n/);
  assert.match(field(result, 'This window'), /^1 reading\n/);
  const none = comparisonEmbed({
    current,
    previous: historySummary({ count: 0, firstAt: null, lastAt: null, cpu: null }),
  }).toJSON();
  assert.equal(field(none, 'Previous window'), 'No readings in this window');
  assert.match(field(none, 'CPU'), /Both windows need readings/);
  current.memoryStall = { ...previous.memoryStall, mean: 0.25 };
  assert.equal(
    plain(field(comparisonEmbed({ current, previous }).toJSON(), 'Memory stall')),
    '5.0% → 0.3% · Δ \u22124.8 percentage points',
  );
  assert.match(
    field(
      comparisonEmbed({ current, previous: { ...previous, memoryStall: null } }).toJSON(),
      'Memory stall',
    ),
    /Both windows need readings/,
  );
});

test('about and help follow the configuration: host name, cadence, pause end and owner block', () => {
  const owner = helpEmbed(config({ DASHBOARD_PUBLIC_URL: 'https://dashboard.test' })).toJSON();
  const text = JSON.stringify(owner);
  for (const command of [
    'about',
    'stats',
    'uptime',
    'outages',
    'history',
    'compare',
    'ping',
    'vibe',
    'help',
  ])
    assert.ok(text.includes(`\`/${command}\``), `/help lists /${command}`);
  assert.match(
    field(owner, 'Live readings'),
    /load, temperatures, CPU clock and throttling, pressure stall, disk and per-CPU detail/,
  );
  assert.ok(owner.fields.some((item) => item.name === 'Owner only · private replies'));
  assert.match(
    field(owner, 'Owner only · private replies'),
    /`\/digest` — preview last week's digest privately\./,
  );
  assert.match(
    field(owner, 'How monitoring works'),
    /A weekly digest compares last week with the week before, on Monday mornings \(next <t:\d+:f>\)\./,
  );
  assert.match(field(owner, 'How monitoring works'), /10-second cooldown per person/);
  assert.match(
    field(owner, 'How monitoring works'),
    /Sampling, thermal alerts, memory alerts and CPU alerts continue during a report pause/,
  );
  assert.equal(field(owner, 'Dashboard'), '[Live readings and history](https://dashboard.test/)');
  const publicOnly = helpEmbed(config({ ADMIN_ID: '' })).toJSON();
  assert.ok(!publicOnly.fields.some((item) => item.name.startsWith('Owner')));
  assert.ok(!JSON.stringify(publicOnly).includes('/diagnostics'));
  const disk = helpEmbed(
    config({ HOST_DISK_PATH: '/host-metrics/disk', HEARTBEAT_URL: 'https://example.invalid/x' }),
  ).toJSON();
  assert.match(
    field(disk, 'How monitoring works'),
    /Sampling, thermal alerts, memory alerts, CPU alerts, disk alerts and the external heartbeat continue during a report pause/,
  );
  // Only the config object can hold a one-minute interval; it keeps the singular wording tested.
  const about = aboutEmbed({ ...config({ HOST_NAME: 'lab-box' }), intervalMinutes: 1 }).toJSON();
  assert.match(about.description, /companion for \*\*lab-box\*\*/);
  assert.doesNotMatch(about.description, /optiplex/);
  assert.match(field(about, 'Scheduled reports'), /^Every minute in <#\d+>$/);
  assert.match(field(about, 'Features'), / · Weekly digest · /);
  const next = nextDigestAt(Date.now()) / 1000;
  assert.equal(
    field(about, 'Weekly digest'),
    `Last week against the week before, on Monday mornings. Next: <t:${next}:f> (<t:${next}:R>)`,
  );
  assert.doesNotMatch(field(about, 'Features'), /•/);
  const paused = aboutEmbed(config(), {
    pausedUntil: at + DAY,
    lastReportAt: null,
    failures,
  }).toJSON();
  const seconds = (at + DAY) / 1000;
  assert.equal(
    field(paused, 'Scheduled reports'),
    `Paused until <t:${seconds}:f> (<t:${seconds}:R>)`,
  );
});

test('the server mood uses the configured host name and its real uptime', () => {
  const cfg = config({ HOST_NAME: 'lab-box' });
  const hot = vibeEmbed(
    snapshot({ temperatures: [{ label: 'Core 0', celsius: 90 }] }),
    cfg,
  ).toJSON();
  assert.match(hot.description, /I am lab-box, not an air fryer/);
  assert.match(plain(field(hot, 'The actual readings')), /Hottest CPU sensor: 90\.0 °C · Core 0/);
  const long = vibeEmbed(snapshot({ hostUptime: 200 * 86400 + 3 * 3600 }), cfg).toJSON();
  assert.match(plain(long.description), /^200 d 3 h on duty\./);
  assert.doesNotMatch(long.description, /A week/);
  const quiet = vibeEmbed(snapshot(), cfg).toJSON();
  assert.match(quiet.description, /^6 logical CPUs and a network cable/);
  assert.doesNotMatch(JSON.stringify([hot, long, quiet]), /OptiPlex|Dell/);
  const silent = vibeEmbed(
    snapshot({ cpuPercent: null, memory: null, swap: null, temperatures: [] }),
    cfg,
  );
  assert.match(silent.toJSON().description, /sensors/);
});

test('ping waits for a heartbeat in the shared wording', () => {
  assert.equal(field(pingEmbed(-1, 2).toJSON(), 'Gateway heartbeat'), 'Waiting');
  assert.equal(plain(field(pingEmbed(1234.4, 2).toJSON(), 'Gateway heartbeat')), '1,234 ms');
});

test('alerts start with Warning or Recovered and carry a plain-text line for notifications', () => {
  const cfg = config();
  const hot = snapshot({ temperatures: [{ label: 'Package id 0', celsius: 82 }] });
  const warning = thermalEmbed('hot', hot, cfg).toJSON();
  assert.equal(warning.title, 'Warning · CPU temperature');
  assert.equal(warning.color, STATUS_COLORS.warn);
  assert.match(field(warning, 'About this alert'), /No one is mentioned/);
  const recovered = thermalEmbed('recovered', snapshot(), cfg).toJSON();
  assert.equal(recovered.title, 'Recovered · CPU temperature');
  assert.equal(recovered.color, STATUS_COLORS.ok);
  assert.equal(
    plain(alertText('thermal', 'hot', hot, cfg)),
    'Warning: optiplex CPU at 82.0 °C on CPU package, at or above the 80.0 °C warning level for two readings in a row.',
  );
  assert.equal(
    plain(alertText('thermal', 'recovered', snapshot(), cfg)),
    'Recovered: optiplex CPU back at 31.0 °C on CPU package, at or below 75.0 °C.',
  );
  const full = snapshot({
    disk: { total: 100 * 1024 ** 3, used: 91 * 1024 ** 3, available: 9 * 1024 ** 3, percent: 91 },
  });
  const disk = diskEmbed('hot', full, config({ ALERT_ROLE_ID: '444444444444444444' })).toJSON();
  assert.equal(disk.title, 'Warning · Disk space');
  assert.match(disk.description, /reached at least \*\*90\.0%\*\* in two background readings/);
  assert.match(
    diskEmbed('recovered', full, cfg).toJSON().description,
    /stayed at or below \*\*85\.0%\*\* in two background readings/,
  );
  assert.equal(
    plain(field(disk, 'Root filesystem')),
    '91.0% of usable space used · 91.0 GiB used · 9.0 GiB available',
  );
  assert.match(
    field(disk, 'About this alert'),
    /Warnings mention the alert role; recoveries mention no one/,
  );
  assert.equal(diskEmbed('recovered', full, cfg).toJSON().title, 'Recovered · Disk space');
  assert.equal(
    field(diskEmbed('hot', snapshot(), cfg).toJSON(), 'Root filesystem'),
    'Not reported',
  );
  assert.equal(
    alertText('disk', 'hot', full, cfg),
    'Warning: optiplex root filesystem 91.0% used, at or above the 90.0% warning level for two readings in a row.',
  );
  assert.equal(
    alertText('disk', 'recovered', full, cfg),
    'Recovered: optiplex root filesystem back at 91.0% used, at or below 85.0%.',
  );
  const short = snapshot({
    memory: memoryAt(93.4),
    swap: { total: 4 * GIB, free: 3 * GIB, used: GIB, percent: 25 },
  });
  const memory = memoryEmbed('hot', short, cfg).toJSON();
  assert.equal(memory.title, 'Warning · Memory');
  assert.equal(memory.color, STATUS_COLORS.warn);
  assert.equal(
    plain(field(memory, 'Memory and swap')),
    'Memory: 7.5 GiB of 8.0 GiB used (93.4%) · 541 MiB available\nSwap: 1.0 GiB of 4.0 GiB used (25.0%)\nUnreclaimable kernel slab: 80 MiB',
  );
  // It says what the percentage means and why it cannot point at a container.
  assert.match(field(memory, 'Scope'), /MemAvailable/);
  assert.match(field(memory, 'Scope'), /cannot name the container/);
  const back = memoryEmbed('recovered', snapshot(), cfg).toJSON();
  assert.equal(back.title, 'Recovered · Memory');
  assert.equal(back.color, STATUS_COLORS.ok);
  assert.equal(
    plain(
      field(
        memoryEmbed(
          'hot',
          snapshot({ memory: null, swap: null, memoryBreakdown: null }),
          cfg,
        ).toJSON(),
        'Memory and swap',
      ),
    ),
    'Memory: Not reported\nSwap: Not reported\nUnreclaimable kernel slab: Not reported',
  );
  assert.equal(
    alertText('memory', 'hot', short, cfg),
    'Warning: optiplex memory 93.4% used, at or above the 90.0% warning level for three readings in a row.',
  );
  assert.equal(
    alertText('memory', 'recovered', snapshot(), cfg),
    'Recovered: optiplex memory back at 12.5% used and 0% stall, at or below 80.0% and 1.0%.',
  );
  assert.equal(
    alertText('memory', 'recovered', snapshot({ pressure: null }), cfg),
    'Recovered: optiplex memory back at 12.5% used, at or below 80.0%.',
  );
  assert.match(
    plain(memoryEmbed('recovered', snapshot(), cfg).toJSON().description),
    /stayed at or below \*\*80\.0%\*\*, and memory stall at or below \*\*1\.0%\*\*, in three background readings in a row\.$/,
  );
  const stall = pressure({ memory: [30, 22.5, 9], memoryFull: [9, 7.2, 3] });
  const stalled = snapshot({ pressure: stall });
  assert.equal(
    alertText('memory', 'hot', stalled, cfg),
    'Warning: optiplex memory stalling every running task 7.2% of the last minute, at or above the 5.0% warning level for three readings in a row.',
  );
  assert.equal(
    alertText('memory', 'hot', snapshot({ memory: memoryAt(93.4), pressure: stall }), cfg),
    'Warning: optiplex memory 93.4% used and stalling every running task 7.2% of the last minute, at or above the 90.0% and 5.0% warning levels for three readings in a row.',
  );
  const both = memoryEmbed('hot', snapshot({ memory: memoryAt(93.4), pressure: stall }), cfg);
  assert.match(
    plain(both.toJSON().description),
    /^Memory use on \*\*optiplex\*\* reached at least \*\*90\.0%\*\*, and every running task waited for memory at least \*\*5\.0%\*\* of the last minute, in three background readings in a row\.$/,
  );
  assert.equal(
    plain(field(both.toJSON(), 'Memory stall')),
    'All tasks waited 7.2% · some task waited 22.5% of the last minute',
  );
  assert.equal(
    field(memoryEmbed('hot', snapshot({ pressure: null }), cfg).toJSON(), 'Memory stall'),
    'Not reported',
  );
  assert.match(field(both.toJSON(), 'Scope'), /pressure stall information/);
});

test('a throttle alert names the events of its episode, what to check and when it recovers', () => {
  const cfg = config();
  const throttled = snapshot({
    temperatures: [{ label: 'Package id 0', celsius: 99 }],
    throttle: throttle({
      core: 5,
      pkg: 2,
      coreMs: 2140,
      packageMs: 610,
      recent: { coreEvents: 2, packageEvents: 1, minutes: 60 },
    }),
  });
  const episode = { startedAt: at - 120_000, lastAt: at, coreEvents: 2, packageEvents: 1 };
  const warning = throttleEmbed('hot', throttled, cfg, episode).toJSON();
  assert.equal(warning.title, 'Warning · CPU throttling');
  assert.equal(warning.color, STATUS_COLORS.warn);
  assert.equal(
    plain(warning.description),
    `The CPU on **optiplex** slowed itself down to stay within its thermal limits: **2 core events and 1 package event** since <t:${(at - 120_000) / 1000}:t>.`,
  );
  assert.equal(plain(field(warning, 'Hottest CPU sensor')), '99.0 °C · Package');
  assert.equal(plain(field(warning, 'CPU clock')), '2,573 MHz average');
  assert.match(
    plain(field(warning, 'Thermal throttling')),
    /^5 core events \(2\.1 s\) and 2 package events \(610 ms\) since boot · \*\*2 core events and 1 package event in the last hour\*\*$/,
  );
  assert.match(field(warning, 'What to check'), /cannot read the fan speed, so check the airflow/);
  assert.match(field(warning, 'What to check'), /PROCHOT/);
  assert.match(
    field(warning, 'About this alert'),
    /One warning per episode, and a recovery after 30 minutes without new events\. No one is mentioned\./,
  );
  const recovered = throttleEmbed(
    'recovered',
    throttled,
    config({ ALERT_ROLE_ID: '444444444444444444' }),
  ).toJSON();
  assert.equal(recovered.title, 'Recovered · CPU throttling');
  assert.equal(recovered.color, STATUS_COLORS.ok);
  assert.equal(
    plain(recovered.description),
    `No new thermal throttling on **optiplex** for **${THROTTLE_QUIET_MINUTES} minutes**.`,
  );
  assert.ok(!recovered.fields.some((item) => item.name === 'What to check'));
  assert.match(field(recovered, 'About this alert'), /Warnings mention the alert role/);
  assert.equal(
    alertText('throttle', 'hot', throttled, cfg, episode),
    'Warning: optiplex CPU throttled to stay within its thermal limits: 2 core events and 1 package event.',
  );
  // Without an episode (it cannot happen in the runtime) the last hour stands in.
  assert.equal(
    alertText('throttle', 'hot', throttled, cfg),
    'Warning: optiplex CPU throttled to stay within its thermal limits: 2 core events and 1 package event.',
  );
  assert.equal(
    alertText('throttle', 'recovered', throttled, cfg),
    'Recovered: optiplex CPU has not throttled for 30 minutes.',
  );
  const unreported = throttleEmbed(
    'hot',
    snapshot({ cpuClock: null, throttle: null }),
    cfg,
  ).toJSON();
  assert.equal(field(unreported, 'CPU clock'), 'Not reported');
  assert.equal(field(unreported, 'Thermal throttling'), 'Not reported');
  assert.match(unreported.description, /\*\*new events\*\*\.$/);
});

test('a full audit page shows mentions and readable outcomes, never command arguments', () => {
  const outcomes = ['ok', 'denied', 'cooldown', 'failed', 'interrupted', 'started'];
  const entries = outcomes.map((outcome, index) => ({
    command: 'diagnostics',
    outcome,
    actorId: ownerId,
    startedAt: at - index * 60_000,
    finishedAt: outcome === 'started' ? null : at,
    durationMs: outcome === 'started' ? null : 123456,
    arguments: 'private-fixture-never-display',
  }));
  const payload = assertDiscordEmbed(auditEmbed(entries), 'audit');
  assert.deepEqual(
    payload.fields.map((item) => item.name),
    [
      '/diagnostics · Completed',
      '/diagnostics · Denied',
      '/diagnostics · Cooldown',
      '/diagnostics · Failed',
      '/diagnostics · Interrupted by restart',
      '/diagnostics · In progress',
    ],
  );
  assert.match(payload.fields[0].value, new RegExp(`^User: <@${ownerId}>\n`));
  assert.match(plain(payload.fields[0].value), /· 123,456 ms$/);
  assert.equal(payload.fields[5].value.split('\n')[2], 'No completion recorded');
  assert.ok(!JSON.stringify(payload).includes('private-fixture-never-display'));
  assert.equal(field(auditEmbed([]).toJSON(), 'Records'), 'None yet');
});

test('refusals and waits are grey, failures are red and known failures get a hint', () => {
  for (const embed of [
    deniedEmbed('guild'),
    deniedEmbed('owner'),
    cooldownEmbed(1),
    notReadyEmbed(),
    replacedEmbed(),
    resumedEmbed(config(), false),
  ])
    assert.equal(embed.toJSON().color, STATUS_COLORS.muted);
  assert.equal(cooldownEmbed(1000).toJSON().description.endsWith('Try again in 1 second.'), true);
  assert.equal(cooldownEmbed(9001).toJSON().description.endsWith('Try again in 10 seconds.'), true);
  assert.match(
    cooldownEmbed(59_000, true).toJSON().description,
    /One manual snapshot per minute\. Try again in 59 seconds\./,
  );
  assert.equal(failureEmbed(new Error('x')).toJSON().color, STATUS_COLORS.error);
  const hint = (error) => failureEmbed(error).toJSON().description;
  const named = (name, extra = {}) =>
    Object.assign(new Error('private-fixture-detail'), { name, ...extra });
  assert.match(hint(named('ArchiveQueryTimeout')), /History is busy/);
  assert.match(hint(named('ArchiveReaderUnavailable')), /History could not be read/);
  assert.match(hint(named('ReportChannelMismatch')), /CHANNEL_ID/);
  assert.match(hint(named('DiscordAPIError', { code: 50013 })), /lacks a permission/);
  assert.match(hint(named('TypeError')), /Something went wrong/);
  assert.match(hint('not an error'), /Something went wrong/);
  assert.ok(!hint(named('ArchiveQueryTimeout')).includes('private-fixture-detail'));
  assert.equal(deniedEmbed('owner-disabled').toJSON().title, 'Owner only');
  assert.match(deniedEmbed('owner-disabled').toJSON().description, /ADMIN_ID/);
});

test('pause and resume replies match what keeps running and whether anything was paused', () => {
  const until = at + 3600_000;
  const paused = pausedEmbed(until, config()).toJSON();
  assert.equal(
    paused.description,
    `Paused until <t:${until / 1000}:f> (<t:${until / 1000}:R>).\nSampling, thermal alerts, memory alerts and CPU alerts continue. A bot restart clears the pause.`,
  );
  const everything = pausedEmbed(
    until,
    config({ HOST_DISK_PATH: '/host-metrics/disk', HEARTBEAT_URL: 'https://example.invalid/x' }),
  ).toJSON();
  assert.match(
    everything.description,
    /Sampling, thermal alerts, memory alerts, CPU alerts, disk alerts and the external heartbeat continue\./,
  );
  assert.match(
    pausedEmbed(until, config({ THERMAL_ALERTS_ENABLED: 'false' })).toJSON().description,
    /\nSampling, memory alerts and CPU alerts continue\. A bot restart clears the pause\.$/,
  );
  // A pause over Monday 09:00 skips that week's digest, and says so.
  const monday = nextDigestAt(at);
  const overDigest = pausedEmbed(monday + 3600_000, config(), monday - 3600_000).toJSON();
  assert.match(
    overDigest.description,
    new RegExp(
      `A bot restart clears the pause\\. The weekly digest due <t:${monday / 1000}:f> is skipped\\.$`,
    ),
  );
  assert.doesNotMatch(
    pausedEmbed(monday - 60_000, config(), monday - 3600_000).toJSON().description,
    /digest/,
  );
  assert.equal(resumedEmbed(config(), true).toJSON().title, 'Scheduled reports resumed');
  assert.match(
    resumedEmbed({ ...config(), intervalMinutes: 1 }, true).toJSON().description,
    /post every minute again/,
  );
  const notPaused = resumedEmbed(config(), false).toJSON();
  assert.equal(notPaused.title, 'Reports were not paused');
  assert.match(notPaused.description, /already post every 60 minutes/);
});

test('the real configuration always reports every 60 minutes, whatever a leftover setting says', () => {
  for (const leftover of [
    {},
    { STATS_INTERVAL_MINUTES: '1' },
    { STATS_INTERVAL_MINUTES: '1440' },
  ]) {
    const cfg = config(leftover);
    assert.equal(cfg.intervalMinutes, 60);
    assert.equal(
      field(aboutEmbed(cfg).toJSON(), 'Scheduled reports'),
      `Every 60 minutes in <#${cfg.channelId}>`,
    );
    assert.match(
      resumedEmbed(cfg, true).toJSON().description,
      /^Reports post every 60 minutes again,/,
    );
    assert.match(resumedEmbed(cfg, false).toJSON().description, /already post every 60 minutes\./);
  }
});
