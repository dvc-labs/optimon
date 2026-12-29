// Run inside the public-only image with --network none, read-only FS and test certs.
import assert from 'node:assert/strict';
import { access, lstat, readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { request } from 'node:https';
import { loadDashboardConfig } from './dist/dashboard-config.js';
import { createDashboard } from './dist/dashboard-server.js';
import { parsePublicData } from './dist/dashboard-data.js';
// Code and dependencies must be root-owned and not writable by the app user, even if the root
// filesystem were mounted read-write. Symbolic links carry no permissions of their own.
async function assertRootOwnedCode(root, skip = []) {
  const pending = [root];
  let checked = 0;
  while (pending.length) {
    const path = pending.pop();
    if (skip.includes(path)) continue;
    const info = await lstat(path);
    const writable =
      !info.isSymbolicLink() &&
      ((info.gid === process.getgid() && info.mode & 0o020) || info.mode & 0o002);
    assert.ok(info.uid === 0 && !writable, `${path} must be root-owned and read-only for the app`);
    checked++;
    if (info.isDirectory()) for (const name of await readdir(path)) pending.push(`${path}/${name}`);
  }
  return checked;
}
assert.equal(process.getuid(), 1000);
for (const path of [
  '/app/data',
  '/app/node_modules/discord.js',
  '/app/dist/telemetry.js',
  '/app/dist/config.js',
  '/app/scripts/preview.mjs',
])
  await assert.rejects(access(path), { code: 'ENOENT' });
for (const path of [
  '/usr/local/bin/npm',
  '/usr/local/bin/npx',
  '/usr/local/bin/corepack',
  '/usr/local/lib/node_modules/npm',
])
  await assert.rejects(access(path), { code: 'ENOENT' }, `${path} is not needed at run time`);
// public-data and tls are mounted in; public-data stays node-owned in the image so a new shared
// volume remains writable for the bot.
assert.ok((await assertRootOwnedCode('/app', ['/app/public-data', '/app/tls'])) > 10);
assert.equal(process.env.DISCORD_TOKEN, undefined);
assert.equal(process.env.ADMIN_ID, undefined);
const config = loadDashboardConfig();
const server = await createDashboard(config);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const ca = await readFile(config.tls.ca);
const get = (path) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port: server.address().port,
        servername: 'dashboard.test',
        ca,
        path,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
try {
  const health = await get('/healthz');
  assert.equal(health.status, 200);
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.ok(page.body.includes('https://dashboard.test/assets/preview.png'));
  assert.ok(page.headers['strict-transport-security']);
  assert.ok(!page.headers['content-security-policy'].includes('unsafe-inline'));
  // The last hour sits in the reading rows; the separate trends section is gone.
  for (const metric of ['cpu', 'memory', 'temperature'])
    assert.match(page.body, new RegExp(`<svg\\s+id="spark-${metric}"[^>]*\\srole="img"`));
  assert.ok(!page.body.includes('Recent trends'));
  const api = await get('/api/metrics');
  assert.equal(api.status, 200);
  const data = JSON.parse(api.body);
  assert.equal(data.status.state, 'live');
  assert.equal(parsePublicData(data.data).live.cores, 6);
  // The README badge: Shields endpoint JSON from the same snapshot (no sensors in this fixture).
  const badge = await get('/api/badge');
  assert.equal(badge.status, 200);
  assert.equal(badge.headers['cache-control'], 'public, max-age=60');
  assert.deepEqual(JSON.parse(badge.body), {
    schemaVersion: 1,
    label: 'optiplex',
    message: 'live',
    color: 'brightgreen',
  });
  assert.equal((await get('/private.sqlite')).status, 404);
  assert.equal((await get('/api/audit')).status, 404);
  console.log(
    'Public dashboard: verified TLS, metrics, badge, privacy isolation and hardened 128 MiB container passed.',
  );
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
