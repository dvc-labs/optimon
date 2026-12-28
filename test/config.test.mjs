import test from 'node:test';
import assert from 'node:assert/strict';
import { isAbsolute, resolve } from 'node:path';
import { loadConfig } from '../dist/config.js';
import { safeError } from '../dist/log.js';

const env = {
  DISCORD_TOKEN: 'not-a-real-token',
  APPLICATION_ID: '111111111111111111',
  GUILD_ID: '222222222222222222',
  CHANNEL_ID: '333333333333333333',
};

test('bot reports default to sixty minutes with only the bot token and public IDs', () => {
  const config = loadConfig(env);
  assert.equal(config.intervalMinutes, 60);
  assert.equal(config.procPath, '/host-metrics/proc');
});

test('the CPU tree has no setting: the Compose bind, or the host itself when /proc is the host', () => {
  assert.equal(loadConfig(env).cpuPath, '/host-metrics/cpu');
  // A variable of that name does not exist; setting one changes nothing.
  assert.equal(loadConfig({ ...env, HOST_CPU_PATH: '/elsewhere' }).cpuPath, '/host-metrics/cpu');
  // A bot started on the host itself reads the host's own tree, as it reads its own /proc.
  assert.equal(loadConfig({ ...env, HOST_PROC_PATH: '/proc' }).cpuPath, '/sys/devices/system/cpu');
  assert.equal(loadConfig({ ...env, HOST_PROC_PATH: '/proc/' }).cpuPath, '/sys/devices/system/cpu');
  assert.equal(loadConfig({ ...env, HOST_PROC_PATH: '/srv/proc' }).cpuPath, '/host-metrics/cpu');
});

test('application IDs stay exact strings and the retired CLIENT_ID alias is ignored', () => {
  assert.equal(
    loadConfig({ ...env, CLIENT_ID: '444444444444444444' }).applicationId,
    env.APPLICATION_ID,
  );
  assert.throws(
    () => loadConfig({ ...env, APPLICATION_ID: '1.111111111111111e+17' }),
    /Discord ID/,
  );
});

test('a missing application ID names APPLICATION_ID, even when an old CLIENT_ID is still set', () => {
  for (const blank of [
    {},
    { APPLICATION_ID: '' },
    { APPLICATION_ID: ' ', CLIENT_ID: env.APPLICATION_ID },
  ]) {
    const values = { ...env, ...blank };
    if (!('APPLICATION_ID' in blank)) delete values.APPLICATION_ID;
    assert.throws(
      () => loadConfig(values),
      (error) => {
        assert.equal(error.message, 'Missing APPLICATION_ID.');
        return true;
      },
    );
  }
});

test('missing secrets fail clearly, and a leftover report interval cannot change the fixed hour', () => {
  assert.throws(() => loadConfig({ ...env, DISCORD_TOKEN: '' }), /Missing DISCORD_TOKEN/);
  for (const value of ['30', '0', '1441', 'NaN']) {
    assert.equal(loadConfig({ ...env, STATS_INTERVAL_MINUTES: value }).intervalMinutes, 60);
  }
});

test('owner controls default off and accept only an exact Discord user ID', () => {
  assert.equal(loadConfig(env).adminId, null);
  assert.equal(loadConfig({ ...env, ADMIN_ID: '  ' }).adminId, null);
  assert.equal(
    loadConfig({ ...env, ADMIN_ID: ' 444444444444444444 ' }).adminId,
    '444444444444444444',
  );
  for (const invalid of [
    'owner',
    '1.111111111111111e17',
    '00000000000000000',
    '18446744073709551616',
  ]) {
    assert.throws(
      () => loadConfig({ ...env, ADMIN_ID: invalid }),
      (error) => {
        assert.equal(error.message, 'ADMIN_ID must be a Discord ID stored as a string.');
        return true;
      },
    );
  }
});

test('thermal alerts default on and reject ambiguous configuration values', () => {
  assert.equal(loadConfig(env).thermalAlerts, true);
  assert.equal(loadConfig({ ...env, THERMAL_ALERTS_ENABLED: ' FALSE ' }).thermalAlerts, false);
  for (const invalid of ['yes', '0', 'maybe']) {
    assert.throws(
      () => loadConfig({ ...env, THERMAL_ALERTS_ENABLED: invalid }),
      /THERMAL_ALERTS_ENABLED/,
    );
  }
});

test('history defaults to a local data directory and explicit overrides must be absolute', () => {
  assert.equal(loadConfig(env).historyFile, resolve('data/history.json'));
  assert.equal(isAbsolute(loadConfig(env).historyFile), true);
  assert.equal(
    loadConfig({ ...env, HISTORY_FILE: '/app/data/history.json' }).historyFile,
    '/app/data/history.json',
  );
  assert.throws(
    () => loadConfig({ ...env, HISTORY_FILE: 'relative-secret-path/history.json' }),
    (error) => error.message === 'HISTORY_FILE must be an absolute path.',
  );
});

test('error diagnostics omit tokens, request URLs and request bodies', () => {
  const sensitiveUrl = `https://discord.com/api/channels/${env.CHANNEL_ID}/messages?secret=private-value`;
  const error = Object.assign(new Error(`Secret ${env.DISCORD_TOKEN} ${sensitiveUrl}`), {
    name: 'DiscordAPIError',
    code: 50013,
    status: 403,
    requestBody: { token: env.DISCORD_TOKEN },
    url: sensitiveUrl,
  });
  const result = JSON.stringify(safeError(error));
  assert.match(result, /50013/);
  assert.ok(!result.includes(env.DISCORD_TOKEN));
  assert.ok(!result.includes(sensitiveUrl));
  assert.ok(!result.includes('requestBody'));
});

test('audit retention defaults to 90 days, can be disabled and rejects ambiguous values', () => {
  assert.equal(loadConfig(env).auditRetentionDays, 90);
  assert.equal(loadConfig({ ...env, AUDIT_RETENTION_DAYS: '0' }).auditRetentionDays, 0);
  assert.equal(loadConfig({ ...env, AUDIT_RETENTION_DAYS: '30' }).auditRetentionDays, 30);
  for (const value of ['-1', '1.5', '3651', 'forever'])
    assert.throws(
      () => loadConfig({ ...env, AUDIT_RETENTION_DAYS: value }),
      /AUDIT_RETENTION_DAYS/,
    );
});

test('public exports stay outside private data directories and are disabled for local bot starts by default', () => {
  assert.equal(loadConfig(env).publicDataPath, null);
  const base = {
    ...env,
    DATABASE_FILE: '/app/data/optiplex.sqlite',
    HISTORY_FILE: '/app/data/history.json',
  };
  for (const path of ['relative', '/app/data', '/app/data/public', '/app', '/'])
    assert.throws(() => loadConfig({ ...base, PUBLIC_DATA_PATH: path }), /PUBLIC_DATA_PATH/);
  assert.equal(
    loadConfig({ ...base, PUBLIC_DATA_PATH: '/app/public-data' }).publicDataPath,
    '/app/public-data',
  );
});

test('optional disk and dashboard-link settings reject unsafe or ambiguous values', () => {
  assert.equal(loadConfig(env).diskPath, null);
  assert.equal(loadConfig(env).diskAlerts, true);
  assert.equal(loadConfig(env).dashboardUrl, null);
  assert.equal(loadConfig({ ...env, DISK_ALERTS_ENABLED: 'false' }).diskAlerts, false);
  for (const path of ['/', 'relative/path'])
    assert.throws(() => loadConfig({ ...env, HOST_DISK_PATH: path }), /HOST_DISK_PATH/);
  assert.throws(() => loadConfig({ ...env, DISK_ALERTS_ENABLED: 'yes' }), /DISK_ALERTS_ENABLED/);
  assert.equal(
    loadConfig({ ...env, DASHBOARD_PUBLIC_URL: 'https://dashboard.test/' }).dashboardUrl,
    'https://dashboard.test',
  );
  for (const url of [
    'http://dashboard.test',
    'https://private:secret@dashboard.test',
    'https://dashboard.test/a',
    'https://dashboard.test/?secret=value',
  ]) {
    assert.throws(
      () => loadConfig({ ...env, DASHBOARD_PUBLIC_URL: url }),
      (error) =>
        error.message.includes('DASHBOARD_PUBLIC_URL') && !error.message.includes('secret'),
    );
  }
});
