import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createServer as httpServer, type ServerResponse, type IncomingMessage } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { dirname, join } from 'node:path';
import {
  PUBLIC_FILE_LIMIT,
  PUBLIC_STALE_MS,
  parsePublicData,
  parsePublicHistory,
  type PublicData,
} from './dashboard-data.js';
import type { DashboardConfig } from './dashboard-config.js';
import { entityTag, matchesTag, loadDashboardAssets, publicHeaders } from './dashboard-assets.js';
import { BADGE_CACHE, BADGE_PATH, statusBadge, type Badge } from './badge.js';
import { formatTemperature } from './format.js';

interface SendOptions {
  cache?: string;
  etag?: string;
}

export async function createDashboard(config: DashboardConfig, now: () => number = Date.now) {
  const { staticAssets, assetVersion } = await loadDashboardAssets(config);
  let cached: PublicData | null = null;
  let liveStamp = '';
  let historyStamp = '';
  // Serialised once per change, not per request: the full snapshot for /api/metrics, the live
  // part for /api/live and the tagged history body for /api/history.
  let metricsJson = '';
  let liveJson = '';
  let historyBody: string | null = null;
  let historyTag = '';
  let loadedAt = -Infinity;
  let reading: Promise<void> | null = null;
  const historyFile = join(dirname(config.dataFile), 'history.json');
  /** Returns the parsed file, or only its stamp when it is unchanged since `known`. */
  async function readPublicFile(
    path: string,
    known: string,
  ): Promise<{ stamp: string; value?: unknown }> {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.size > BigInt(PUBLIC_FILE_LIMIT))
        throw new Error('InvalidPublicData');
      // The publisher replaces each file by an atomic rename, so the same inode, size and
      // modification time mean the same content: skip reading, parsing and validating it again.
      const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      if (stamp === known) return { stamp };
      const data = await file.readFile('utf8');
      if (Buffer.byteLength(data) > PUBLIC_FILE_LIMIT) throw new Error('InvalidPublicData');
      return { stamp, value: JSON.parse(data) as unknown };
    } finally {
      await file.close();
    }
  }
  async function refresh(): Promise<void> {
    if (now() - loadedAt < 5000) return;
    if (reading) return reading;
    reading = (async () => {
      try {
        const live = await readPublicFile(config.dataFile, liveStamp);
        const data = live.value === undefined ? cached : parsePublicData(live.value);
        let history = cached?.history ?? null;
        let historyChanged = false;
        try {
          const file = await readPublicFile(historyFile, historyStamp);
          if (file.value !== undefined) {
            history = parsePublicHistory(file.value);
            historyStamp = file.stamp;
            historyChanged = true;
          }
        } catch {
          /* Keep the last validated history. */
        }
        if (data && (live.value !== undefined || historyChanged)) {
          const { history: _previous, ...current } = data;
          cached = { ...current, history };
          metricsJson = JSON.stringify(cached);
          liveJson = JSON.stringify({
            ...current,
            historyGeneratedAt: history?.generatedAt ?? null,
          });
          if (historyChanged || historyBody === null) {
            historyBody = history ? JSON.stringify(history) : null;
            historyTag = historyBody ? entityTag(historyBody) : '';
          }
        }
        liveStamp = live.stamp;
      } catch {
        /* Keep the last validated snapshot and let its timestamp become stale. */
      }
      loadedAt = now();
    })();
    try {
      await reading;
    } finally {
      reading = null;
    }
  }
  function statusOf(data: PublicData): { state: 'live' | 'stale'; ageSeconds: number } {
    const age = now() - data.live.capturedAt;
    return {
      state: age >= -5000 && age <= PUBLIC_STALE_MS ? 'live' : 'stale',
      ageSeconds: Math.max(0, Math.floor(age / 1000)),
    };
  }
  /** The README badge: the status chip's words, from the same validated snapshot as /api/live. */
  function badgeOf(data: PublicData | null): Badge {
    if (!data) return statusBadge('unavailable');
    if (statusOf(data).state === 'stale') return statusBadge('stale');
    let hottest: number | null = null;
    for (const reading of data.live.temperatures)
      if (hottest === null || reading.celsius > hottest) hottest = reading.celsius;
    if (hottest === null) return statusBadge('live');
    return statusBadge(hottest >= data.thermalWarnC ? 'hot' : 'live', formatTemperature(hottest));
  }
  function send(
    response: ServerResponse,
    method: string,
    status: number,
    type: string,
    body: Buffer | string,
    options: SendOptions = {},
  ): void {
    const notModified = status === 304;
    response.writeHead(status, {
      ...(notModified ? {} : { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) }),
      'Cache-Control': options.cache ?? 'no-store',
      ...(options.etag ? { ETag: options.etag } : {}),
      ...publicHeaders('dashboard', Boolean(config.tls)),
    });
    response.end(method === 'HEAD' || notModified ? undefined : body);
  }
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method || '';
    if (method !== 'GET' && method !== 'HEAD') {
      response.setHeader('Allow', 'GET, HEAD');
      send(response, method, 405, 'text/plain', 'Method not allowed');
      return;
    }
    const target = request.url || '';
    const queryStart = target.indexOf('?');
    const path = queryStart < 0 ? target : target.slice(0, queryStart);
    if (path.length > 1024) {
      send(response, method, 414, 'text/plain', 'URI too long');
      return;
    }
    const requestedVersion =
      queryStart < 0 ? null : new URLSearchParams(target.slice(queryStart + 1)).get('v');
    const conditional = request.headers['if-none-match'];
    if (path === '/healthz') {
      send(response, method, 200, 'application/json', '{"ok":true}');
      return;
    }
    if (path === '/robots.txt') {
      send(response, method, 200, 'text/plain', 'User-agent: *\nAllow: /\n', {
        cache: 'public, max-age=3600',
      });
      return;
    }
    if (path === '/api/metrics' || path === '/api/live') {
      await refresh();
      if (!cached) {
        send(
          response,
          method,
          503,
          'application/json',
          '{"status":{"state":"unavailable"},"data":null}',
        );
        return;
      }
      // /api/metrics is the complete snapshot, kept for the Worker and fallback contract. /api/live
      // omits the ~45 KB history, which only changes every few minutes, and says when a newer
      // history is available. Only the small status is serialised per request.
      send(
        response,
        method,
        200,
        'application/json',
        `{"status":${JSON.stringify(statusOf(cached))},"data":${path === '/api/metrics' ? metricsJson : liveJson}}`,
      );
      return;
    }
    if (path === BADGE_PATH) {
      await refresh();
      // Always 200: Shields shows an error badge for any other status, and "no readings" is
      // itself the answer while the first export is missing.
      send(response, method, 200, 'application/json', JSON.stringify(badgeOf(cached)), {
        cache: BADGE_CACHE,
      });
      return;
    }
    if (path === '/api/history') {
      await refresh();
      if (!historyBody) {
        send(response, method, 503, 'application/json', '{"history":null}');
        return;
      }
      const options = { cache: 'no-cache', etag: historyTag };
      if (matchesTag(conditional, historyTag))
        send(response, method, 304, 'application/json', '', options);
      else send(response, method, 200, 'application/json', historyBody, options);
      return;
    }
    const asset = staticAssets.get(path);
    if (asset) {
      const cache =
        asset.policy === 'page'
          ? 'no-cache'
          : asset.policy === 'versioned' && requestedVersion === assetVersion
            ? 'public, max-age=31536000, immutable'
            : asset.policy === 'static'
              ? 'public, max-age=3600'
              : 'public, max-age=300';
      const options = { cache, etag: asset.etag };
      if (matchesTag(conditional, asset.etag)) send(response, method, 304, asset.type, '', options);
      else send(response, method, 200, asset.type, asset.body, options);
      return;
    }
    send(response, method, 404, 'text/plain', 'Not found');
  }
  const listener = (request: IncomingMessage, response: ServerResponse): void => {
    handle(request, response).catch(() => {
      if (!response.headersSent)
        send(response, request.method || '', 503, 'text/plain', 'Temporarily unavailable');
      else response.destroy();
    });
  };
  const options = {
    maxHeaderSize: 8192,
    headersTimeout: 10_000,
    requestTimeout: 10_000,
    keepAliveTimeout: 5000,
  };
  const server = config.tls
    ? httpsServer(
        {
          ...options,
          minVersion: 'TLSv1.2',
          cert: await readFile(config.tls.cert),
          key: await readFile(config.tls.key),
        },
        listener,
      )
    : httpServer(options, listener);
  server.maxConnections = 64;
  server.maxRequestsPerSocket = 100;
  server.maxHeadersCount = 40;
  return server;
}
