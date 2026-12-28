import { readFileSync } from 'node:fs';
import { request as https } from 'node:https';
import { request as http } from 'node:http';
import { isIP } from 'node:net';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import { loadDashboardConfig } from './dashboard-config.js';

try {
  const config = loadDashboardConfig();
  // The probe dials loopback but verifies the certificate against the public origin. An IP
  // address may not be the TLS ServerName (RFC 6066; DEP0123 throws since Node 25), so an
  // IP-literal origin sends no SNI and is matched against the certificate's IP SAN instead.
  const host = new URL(config.publicUrl).hostname.replace(/^\[(.*)\]$/, '$1');
  const request = (config.tls ? https : http)(
    {
      hostname: '127.0.0.1',
      port: config.port,
      path: '/healthz',
      timeout: 3000,
      ...(config.tls
        ? {
            ca: readFileSync(config.tls.ca),
            ...(isIP(host) ? {} : { servername: host }),
            checkServerIdentity: (_: string, cert: PeerCertificate) =>
              checkServerIdentity(host, cert),
          }
        : {}),
    },
    (response) => {
      response.resume();
      process.exitCode = response.statusCode === 200 ? 0 : 1;
    },
  );
  request.once('error', () => {
    process.exitCode = 1;
  });
  request.once('timeout', () => {
    request.destroy();
    process.exitCode = 1;
  });
  request.end();
} catch {
  process.exitCode = 1;
}
