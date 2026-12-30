// Local visual QA only. No Discord login, production database, secrets or external requests.
//   npm run build && node scripts/preview.mjs [--port 3000] [--host 0.0.0.0]
//     [--scenario normal|young|stale|hot|stall|critical]
// normal: 64 days of history: a week away, two weeks switched off at night and three outages,
// so the coverage calendar shows every band and days before the archive. young: forty minutes.
// stale: the last reading is 25 minutes old. hot: the CPU package is above the warning level,
// all cores run near their top clock and the CPU throttled in the last hour.
// stall: memory is nearly full and every running task waits for it: memory is stalling work.
// Memory stall history covers the last three days, as after an upgrade.
// critical: the last half hour at full CPU, and memory under the critical 256 MiB available.
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createDashboard } from '../dist/dashboard-server.js';
import { loadDashboardConfig } from '../dist/dashboard-config.js';
import { createFallback, loadFallbackConfig } from '../dist/fallback-server.js';
import { queryDashboard } from '../dist/dashboard-query.js';
import { VERSION } from '../dist/version.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    host: { type: 'string' },
    scenario: { type: 'string' },
    strictPort: { type: 'boolean' },
  },
});
const port = Number(process.env.PORT || values.port || '3000');
// Loopback by default; pass --host 0.0.0.0 to reach it from a VM, container or phone.
const host = values.host || '127.0.0.1';
const scenario = values.scenario || 'normal';
if (!['normal', 'young', 'stale', 'hot', 'stall', 'critical'].includes(scenario)) {
  console.error('--scenario must be normal, young, stale, hot, stall or critical.');
  process.exit(1);
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const directory = await mkdtemp(join(tmpdir(), 'optimon-preview-'));
const started = Date.now();
const firstMinute = Math.floor(
  (started - (scenario === 'young' ? 40 * MINUTE : 64 * DAY)) / MINUTE,
);

// Deterministic, so two runs draw the same pictures.
let seed = 7;
const noise = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;

/** Whether the monitor was running at a moment; no noise, so asking never changes the data. */
function recorded(at) {
  const date = new Date(at);
  const hour = date.getHours() + date.getMinutes() / 60;
  const ago = (started - at) / DAY;
  // A three-hour outage and a twelve-minute one.
  if ((ago > 5.5 && ago < 5.625) || (ago > 1.1 && ago < 1.108)) return false;
  // Older history for the coverage calendar: a week away, then two weeks switched off at night,
  // and an afternoon without readings.
  if ((ago > 40 && ago < 47) || (ago > 20 && ago < 34 && hour > 1 && hour < 7)) return false;
  return !(ago > 52.4 && ago < 52.6);
}
/** One minute of an idle home server: a nightly backup, a small midday job, a rare spike. */
function reading(at) {
  if (!recorded(at)) return null;
  const date = new Date(at);
  const hour = date.getHours() + date.getMinutes() / 60;
  const ago = (started - at) / DAY;
  let cpu = 1.4 + noise() * 1.6 + (noise() < 0.03 ? noise() * 18 : 0);
  if (hour > 3 && hour < 3.4) cpu += 18 + noise() * 8;
  if (hour > 12 && hour < 12.1) cpu += 6;
  let memory =
    12.3 + Math.sin(ago * 1.7) * 0.8 + noise() * 0.3 + (hour > 3 && hour < 3.4 ? 1.5 : 0);
  // In the stall scenario memory filled up over the last half hour, as the live reading says.
  if (scenario === 'stall' && started - at < 30 * MINUTE) memory = 90.5 + noise() * 1.5;
  if (scenario === 'critical' && started - at < 30 * MINUTE) {
    cpu = 97.5 + noise() * 2.5;
    memory = 97 + noise() * 0.6;
  }
  const temperature =
    31 + 4 * Math.sin(((hour - 9) / 24) * Math.PI * 2) + cpu * 0.28 + noise() * 0.8;
  // Memory stall is archived for the last three days only, as after an upgrade: mostly zero, a
  // little during the nightly backup. In the stall scenario the last half hour is starved.
  let stall = null;
  if (ago < 3) {
    stall = noise() < 0.02 ? noise() * 0.8 : 0;
    if (hour > 3 && hour < 3.4) stall += 0.6 + noise() * 1.6;
    if (scenario === 'stall' && started - at < 30 * MINUTE) stall = 14 + noise() * 12;
  }
  // Now and then the sensor read fails and only the temperature is missing.
  return [
    +cpu.toFixed(1),
    +memory.toFixed(1),
    noise() < 0.004 ? null : +temperature.toFixed(1),
    stall === null ? null : +stall.toFixed(1),
  ];
}

const archive = new DatabaseSync(':memory:');
archive.exec(
  'CREATE TABLE metrics (at INTEGER PRIMARY KEY, cpu REAL, memory REAL, temperature REAL, memoryStall REAL) STRICT',
);
const insert = archive.prepare(
  'INSERT INTO metrics (at, cpu, memory, temperature, memoryStall) VALUES (?, ?, ?, ?, ?)',
);
// Job records, as a tool on the host would write them, on the same pattern as the readings: the
// nightly backup at 03:00, a short midday export, one that failed, one a restart interrupted (in
// the three-hour outage five and a half days ago) and one still running.
archive.exec(
  'CREATE TABLE jobs (id TEXT PRIMARY KEY, label TEXT, startedAt INTEGER, endedAt INTEGER, exitCode INTEGER, peakMemoryBytes INTEGER, status TEXT) STRICT',
);
const job = archive.prepare(
  'INSERT INTO jobs (id, label, startedAt, endedAt, exitCode, peakMemoryBytes, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
);
const MIB = 1024 ** 2;
// Local calendar days, so a time zone west of UTC does not skip today's backup.
const firstDay = new Date(firstMinute * MINUTE);
firstDay.setHours(0, 0, 0, 0);
for (
  const midnight = firstDay;
  midnight.getTime() < started;
  midnight.setDate(midnight.getDate() + 1)
) {
  const day = `${midnight.getFullYear()}-${midnight.getMonth() + 1}-${midnight.getDate()}`;
  const at = (hours, minutes) => {
    const moment = new Date(midnight);
    moment.setHours(hours, minutes, 0, 0);
    return moment.getTime();
  };
  const backup = at(3, 0);
  // Skip the days the readings are switched off at night or away: nothing ran then.
  if (recorded(backup + MINUTE) && backup + 24 * MINUTE < started)
    job.run(
      `backup-${day}`,
      'Nightly backup',
      backup,
      backup + 24 * MINUTE,
      0,
      1180 * MIB,
      'succeeded',
    );
  const report = at(12, 0);
  const failed = midnight.getDate() === 17;
  if (recorded(report + MINUTE) && report + 6 * MINUTE < started)
    job.run(
      `report-${day}`,
      'Report export',
      report,
      report + (failed ? 2 : 6) * MINUTE,
      failed ? 1 : 0,
      310 * MIB,
      failed ? 'failed' : 'succeeded',
    );
}
if (scenario !== 'young') {
  const cut = started - 5.6 * DAY;
  job.run('cut', 'Map build: tiles', cut, null, null, null, 'interrupted');
}
// The running job has a long name (57 of the 60 characters allowed), so the tooltip must wrap.
job.run(
  'now',
  'Load test: all six cores and 5 GiB of memory (18 minutes)',
  started - 7 * MINUTE,
  null,
  null,
  null,
  'running',
);

let filledTo = firstMinute - 1;
function fill(until) {
  archive.exec('BEGIN');
  for (let minute = filledTo + 1; minute * MINUTE <= until; minute++, filledTo = minute - 1) {
    const sample = reading(minute * MINUTE);
    if (sample) insert.run(minute * MINUTE, ...sample);
  }
  archive.exec('COMMIT');
}
fill(started - 20_000);

async function publishHistory() {
  const now = Date.now();
  fill(now - 20_000);
  await writeFile(join(directory, 'history.json'), JSON.stringify(queryDashboard(archive, now)));
}

/** Pressure stall averages (10 s, 1 min, 5 min) as the kernel prints them: two decimals. */
const averages = (avg10, avg60, avg300) => ({ avg10, avg60, avg300 });

async function update() {
  const at = scenario === 'stale' ? started - 25 * MINUTE : Date.now();
  const hot = scenario === 'hot';
  const stall = scenario === 'stall';
  const critical = scenario === 'critical';
  const cores = [29, 31, 30, 28, 29, 27].map((celsius) => (hot ? celsius + 47 : celsius));
  // The clock of an idle intel_pstate machine is bursty: one core at its floor, others higher.
  const clocks = hot ? [3012, 2998, 3005, 2987, 3001, 2994] : [2573, 800, 1896, 2310, 1205, 3092];
  await writeFile(
    join(directory, 'metrics.json'),
    JSON.stringify({
      schema: 1,
      version: VERSION,
      generatedAt: at,
      thermalWarnC: 80,
      thermalRecoverC: 75,
      // The levels the bot alerts on (CPU_WARN_PERCENT, MEMORY_CRITICAL_BYTES in monitoring.ts).
      cpuWarnPercent: 95,
      memoryCriticalBytes: 256 * 1024 ** 2,
      live: {
        capturedAt: at,
        hostUptime: 10 * 86400 - 1800 + Math.round((Date.now() - started) / 1000),
        botUptime: 5 * 3600 + 14 * 60,
        cpuPercent: critical ? 99.2 : hot ? 71.4 : +(1.5 + noise() * 3).toFixed(1),
        cores: 6,
        bootTime: started - 10 * DAY,
        runnableTasks: hot ? 4 : 1,
        cpuDetails: {
          iowaitPercent: 0.3,
          stealPercent: 0,
          perCore: cores.map((_, id) => ({ id, percent: hot ? 65 + id : 1 + id })),
        },
        memoryBreakdown: {
          free: stall ? 190000000 : 6800000000,
          cached: stall ? 310000000 : 450000000,
          buffers: 35000000,
          slab: 120000000,
          reclaimableSlab: 30000000,
          unreclaimableSlab: 90000000,
          kernelStack: 5000000,
          pageTables: 7500000,
        },
        cpuClock: {
          perCpu: clocks.map((mhz, id) => ({ id, packageId: 0, coreId: id, mhz })),
          averageMhz: Math.round(clocks.reduce((total, mhz) => total + mhz, 0) / clocks.length),
          minMhz: 800,
          maxMhz: 3300,
        },
        throttle: hot
          ? {
              coreEvents: 14,
              packageEvents: 3,
              coreMs: 2140,
              packageMs: 610,
              recent: { coreEvents: 4, packageEvents: 1, minutes: 60 },
            }
          : {
              coreEvents: 0,
              packageEvents: 0,
              coreMs: 0,
              packageMs: 0,
              recent: { coreEvents: 0, packageEvents: 0, minutes: 60 },
            },
        disk: { total: 250000000000, used: 10000000000, available: 228000000000, percent: 4.2 },
        memory: critical
          ? { total: 8136000000, used: 7926000000, available: 210000000, percent: 97.4 }
          : stall
            ? { total: 8136000000, used: 7480000000, available: 656000000, percent: 91.9 }
            : { total: 8136000000, used: 1002000000, available: 7134000000, percent: 12.3 },
        swap: stall
          ? { total: 4294967296, used: 1288490189, available: 3006477107, percent: 30 }
          : { total: 4294967296, used: 0, available: 4294967296, percent: 0 },
        pressure: {
          cpu: {
            some: hot ? averages(18.42, 15.17, 9.63) : averages(0.61, 0.88, 1.12),
            full: null,
          },
          memory: stall
            ? { some: averages(24.13, 19.62, 8.41), full: averages(9.84, 7.21, 3.06) }
            : { some: averages(0, 0.02, 0.01), full: averages(0, 0, 0) },
          io: stall
            ? { some: averages(12.5, 10.08, 4.4), full: averages(6.02, 4.87, 2.1) }
            : { some: averages(0.21, 0.4, 0.33), full: averages(0.1, 0.19, 0.17) },
        },
        load: hot ? [4.12, 3.77, 2.9] : [0.08, 0.11, 0.09],
        temperatures: [
          { label: 'Package id 0', celsius: hot ? 82 : 34 },
          ...cores.map((celsius, i) => ({ label: `Core ${i}`, celsius })),
        ],
      },
      history: null,
    }),
  );
}
await publishHistory();
await update();
const server = await createDashboard(
  loadDashboardConfig({ DASHBOARD_PORT: String(port), PUBLIC_DATA_PATH: directory }),
);
const fallback = await createFallback(loadFallbackConfig());
const [fallbackApplication] = fallback.listeners('request');
let homeAvailable = true;
// A same-origin, development-only frame exercises actual mobile media queries.
// The production server keeps frame-ancestors 'none' and has no preview routes.
const ogCard = (await readFile(new URL('./og-card.html', import.meta.url), 'utf8')).replaceAll(
  '../web/fonts/',
  '/assets/fonts/',
);
const [application] = server.listeners('request');
server.removeAllListeners('request');
server.on('request', (request, response) => {
  response.setHeader('X-Optimon-Preview', 'sample-data');
  if (request.url?.startsWith('/__preview/control?')) {
    const mode = new URL(request.url, 'http://localhost').searchParams.get('mode');
    if (mode === 'offline' || mode === 'online') homeAvailable = mode === 'online';
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ preview: true, homeAvailable }));
    return;
  }
  if (request.url === '/__preview/og-card') {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(ogCard);
    return;
  }
  if (request.url?.startsWith('/__preview')) {
    const width = new URL(request.url, 'http://localhost').searchParams.get('width');
    const size = ['320', '390', '768'].includes(width) ? width : '390';
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(
      `<!doctype html><html lang="en"><title>Optimon responsive preview</title><body style="margin:0;background:#171719;color:#e8e9eb;font:14px system-ui"><p style="text-align:center">LOCAL SAMPLE DATA · <a style="color:#26bcc5" href="/__preview?width=320">320px</a> · <a style="color:#26bcc5" href="/__preview?width=390">390px</a> · <a style="color:#26bcc5" href="/__preview?width=768">768px</a> · <a style="color:#26bcc5" href="/">Desktop</a></p><form action="/__preview/control" target="preview-control" style="text-align:center;margin:0 0 12px"><button name="mode" value="offline">Simulate home outage</button> <button name="mode" value="online">Restore sample readings</button></form><iframe name="preview-control" title="Preview control result" hidden></iframe><iframe title="Mobile dashboard" src="/" width="${size}" height="900" style="display:block;margin:auto;border:1px solid #444;height:calc(100vh - 100px)"></iframe></body></html>`,
    );
    return;
  }
  const writeHead = response.writeHead.bind(response);
  response.writeHead = (status, headers) =>
    writeHead(status, {
      ...headers,
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': headers['Content-Security-Policy'].replace(
        "frame-ancestors 'none'",
        "frame-ancestors 'self'",
      ),
    });
  (homeAvailable ? application : fallbackApplication)(request, response);
});
server.listen(port, host, () =>
  console.log(
    `Local: http://${host === '0.0.0.0' ? 'localhost' : host}:${port} (sample data only)`,
  ),
);
const timer = setInterval(() => {
  if (scenario !== 'stale') update().catch(console.error);
}, 30_000);
const historyTimer = setInterval(() => {
  if (scenario !== 'stale') publishHistory().catch(console.error);
}, 300_000);
async function stop() {
  clearInterval(timer);
  clearInterval(historyTimer);
  server.closeAllConnections();
  server.close();
  await rm(directory, { recursive: true, force: true });
  process.exit(0);
}
process.once('SIGTERM', () => {
  stop().catch(console.error);
});
process.once('SIGINT', () => {
  stop().catch(console.error);
});
