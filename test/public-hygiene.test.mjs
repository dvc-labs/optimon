import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// The repository is public. Fixtures use obvious fake Discord IDs and documentation
// addresses, so a real deployment ID or a home/server address is never published.
const root = fileURLToPath(new URL('..', import.meta.url));

// Mirrors .gitignore so local secrets, private data and build output are never read.
const skippedDirectories = new Set([
  '.git',
  '.claude',
  '.secrets',
  '.wrangler',
  '.idea',
  '.vscode',
  'node_modules',
  'dist',
  'coverage',
  'data',
  'public-data',
  'tls',
  'certs',
]);
const skippedFiles = new Set(['CLAUDE.md', 'CLAUDE.local.md', '.mcp.json', 'package-lock.json']);
const skippedFile =
  /^\.env(?!\.example$)|\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pem|key|csr|crt|p12|pfx|log|tsbuildinfo|sqlite(?:-wal|-shm)?|migrated)$|\.corrupt-/i;

async function textFiles(directory, found = []) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) await textFiles(path, found);
    } else if (entry.isFile() && !skippedFiles.has(entry.name) && !skippedFile.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

const snowflake = /(?<![\w.])\d{17,20}(?![\d.])/g;
const scientificSnowflake = /(?<![\w.])(\d)\.(\d{6,})e\+?1[6-9](?!\d)/gi;
const ipv4 = /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)/g;
const ipv6 = /(?<![\w:.])[\da-f]{0,4}(?::[\da-f]{0,4}){2,7}(?![\w:])/gi;

// Obvious fakes: one repeated digit (111111111111111111), a round number used as a
// BigInt base (100000000000000000n) and 2^64, the first value above Discord's range.
const fakeSnowflake = (value) =>
  /^(\d)\1*$/.test(value) || /^[1-9]0+$/.test(value) || value === (2n ** 64n).toString();

const documentation = new BlockList();
documentation.addSubnet('192.0.2.0', 24, 'ipv4');
documentation.addSubnet('198.51.100.0', 24, 'ipv4');
documentation.addSubnet('203.0.113.0', 24, 'ipv4');
documentation.addAddress('127.0.0.1', 'ipv4');
documentation.addAddress('0.0.0.0', 'ipv4');
documentation.addSubnet('2001:db8::', 32, 'ipv6');
documentation.addAddress('::1', 'ipv6');
documentation.addAddress('::', 'ipv6');

function findings(file, text) {
  const found = [];
  const report = (index, kind) => {
    const line = text.slice(0, index).split('\n').length;
    // Name the place, never the value: CI logs of a public repository are public too.
    found.push(`${file}:${line} ${kind}`);
  };
  for (const match of text.matchAll(snowflake)) {
    if (!fakeSnowflake(match[0])) report(match.index, 'Discord ID that is not an obvious fake');
  }
  for (const match of text.matchAll(scientificSnowflake)) {
    if (!fakeSnowflake(match[1] + match[2])) report(match.index, 'Discord ID written as a number');
  }
  for (const match of text.matchAll(ipv4)) {
    if (isIP(match[0]) === 4 && !documentation.check(match[0], 'ipv4')) {
      report(match.index, 'IPv4 address outside 127.0.0.1, 0.0.0.0 and RFC 5737');
    }
  }
  for (const match of text.matchAll(ipv6)) {
    if (isIP(match[0]) === 6 && !documentation.check(match[0], 'ipv6')) {
      report(match.index, 'IPv6 address outside ::1, :: and 2001:db8::/32');
    }
  }
  return found;
}

test('the checks recognise real-looking IDs and addresses but allow obvious fakes', () => {
  // Built at runtime so this file itself holds no real-looking literal.
  const realLooking = ['1', '2', '3', '4', '5', '6'].join('').repeat(3);
  const lan = ['10', '0', '0', '7'].join('.');
  const ula = ['fd00', '', '7'].join(':');
  assert.deepEqual(findings('fixture.mjs', `id = '${realLooking}'`), [
    'fixture.mjs:1 Discord ID that is not an obvious fake',
  ]);
  assert.deepEqual(findings('fixture.mjs', `id = '1.${realLooking}e+18'`), [
    'fixture.mjs:1 Discord ID written as a number',
  ]);
  assert.deepEqual(findings('fixture.mjs', `\naddress: '${lan}'\nula: '${ula}'`), [
    'fixture.mjs:2 IPv4 address outside 127.0.0.1, 0.0.0.0 and RFC 5737',
    'fixture.mjs:3 IPv6 address outside ::1, :: and 2001:db8::/32',
  ]);
  const allowed = [
    "APPLICATION_ID: '111111111111111111'",
    'String(100000000000000000n + index)',
    "ADMIN_ID: '1.111111111111111e17'",
    `limit: '${(2n ** 64n).toString()}'`,
    "address: '192.0.2.10', 'https://[2001:db8::10]', '127.0.0.1', '0.0.0.0/0', '::1'",
    'version 4.177.0, workerd 1.20261019.1, at 07:33:25, Date.now() 1798486580000',
  ];
  assert.deepEqual(findings('fixture.mjs', allowed.join('\n')), []);
});

test('tracked text holds no real Discord IDs and no private or server addresses', async () => {
  const files = await textFiles(root);
  assert.ok(files.some((path) => path.endsWith(join('test', 'fixtures.mjs'))));
  const found = [];
  for (const path of files) {
    found.push(...findings(relative(root, path), await readFile(path, 'utf8')));
  }
  assert.deepEqual(found, []);
});
