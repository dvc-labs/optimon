import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JOB_FILE_BYTES,
  JOB_INTERRUPTED_WINDOW_MS,
  JOB_NOTICE_MIN_MS,
  JOB_NOTICE_WINDOW_MS,
  JOB_SCAN_LIMIT,
  jobNoticeDue,
  jobStatus,
  parseJobRecord,
  readJobRecords,
} from '../dist/jobs.js';
import { jobEmbed } from '../dist/embeds.js';
import { TelemetryStore } from '../dist/telemetry.js';
import { config } from './fixtures.mjs';

const start = Date.UTC(2026, 9, 24, 10, 0, 0);
const record = (overrides = {}) => ({
  schema: 1,
  id: 'build-1',
  label: 'Example build: tiles',
  startedAt: start,
  endedAt: null,
  exitCode: null,
  peakMemoryBytes: null,
  ...overrides,
});
const finished = (overrides = {}) =>
  record({
    endedAt: start + 11 * 60_000,
    exitCode: 0,
    peakMemoryBytes: Math.round(4.2 * 1024 ** 3),
    ...overrides,
  });
const text = (value) => JSON.stringify(value);

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'optimon-jobs-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('a job record is accepted only in its exact shape', () => {
  assert.deepEqual(parseJobRecord(text(record())), {
    id: 'build-1',
    label: 'Example build: tiles',
    startedAt: start,
    endedAt: null,
    exitCode: null,
    peakMemoryBytes: null,
  });
  assert.equal(parseJobRecord(text(finished())).exitCode, 0);
  const refused = {
    'not JSON': '{',
    'an array': '[]',
    'another schema': text(record({ schema: 2 })),
    'an unknown key': text({ ...record(), extra: true }),
    'a missing key': text((({ peakMemoryBytes, ...rest }) => rest)(record())),
    'an id with a slash': text(record({ id: '../build' })),
    'an id starting with a dot': text(record({ id: '.hidden' })),
    'an id over 64 characters': text(record({ id: 'a'.repeat(65) })),
    'an empty label': text(record({ label: '' })),
    'a label over 60 characters': text(record({ label: 'a'.repeat(61) })),
    'a label with a mention': text(record({ label: 'Build @everyone' })),
    'a label with markdown': text(record({ label: 'Build **bold**' })),
    'a label with a newline': text(record({ label: 'Build\nnext' })),
    'a label with an outer space': text(record({ label: ' Build' })),
    'a label with a double space': text(record({ label: 'Build  tiles' })),
    'a label with a control character': text(record({ label: 'Build\u0007' })),
    'a fractional start': text(record({ startedAt: start + 0.5 })),
    'a negative start': text(record({ startedAt: -1 })),
    'an end before the start': text(finished({ endedAt: start - 1 })),
    'an end without an exit code': text(record({ endedAt: start + 1 })),
    'an exit code without an end': text(record({ exitCode: 0 })),
    'an exit code above 255': text(finished({ exitCode: 256 })),
    'a fractional exit code': text(finished({ exitCode: 1.5 })),
    'a string peak': text(finished({ peakMemoryBytes: '4G' })),
    'a negative peak': text(finished({ peakMemoryBytes: -1 })),
    'an absurd peak': text(finished({ peakMemoryBytes: 2 ** 51 })),
  };
  for (const [reason, value] of Object.entries(refused))
    assert.equal(parseJobRecord(value), null, reason);
  // Accented letters and the separators the README names are fine.
  assert.ok(parseJobRecord(text(record({ label: 'Groot-Gent · kaart (v0.1.1)' }))));
});

test('a job succeeded or failed by its exit code, and one a boot ended was interrupted', () => {
  const boot = start + 60_000;
  assert.equal(jobStatus(parseJobRecord(text(finished())), boot), 'succeeded');
  assert.equal(jobStatus(parseJobRecord(text(finished({ exitCode: 1 }))), boot), 'failed');
  const running = parseJobRecord(text(record()));
  assert.equal(jobStatus(running, start - 60_000), 'running', 'booted before the job started');
  assert.equal(jobStatus(running, boot), 'interrupted', 'booted after the job started');
  assert.equal(jobStatus(running, null), 'running', 'without a boot time nothing is concluded');
});

test('a notice is due for long jobs that just ended and for recent interruptions only', () => {
  const job = (overrides) => ({
    ...parseJobRecord(text(finished())),
    status: 'succeeded',
    ...overrides,
  });
  const ended = start + 11 * 60_000;
  assert.equal(jobNoticeDue(job(), ended + 1000), true);
  assert.equal(jobNoticeDue(job({ status: 'failed', exitCode: 2 }), ended), true);
  assert.equal(
    jobNoticeDue(job({ endedAt: start + JOB_NOTICE_MIN_MS - 1 }), ended),
    false,
    'shorter than the notice minimum',
  );
  assert.equal(jobNoticeDue(job(), ended + JOB_NOTICE_WINDOW_MS + 1), false, 'ended too long ago');
  const interrupted = { ...parseJobRecord(text(record())), status: 'interrupted' };
  assert.equal(jobNoticeDue(interrupted, start + 60_000), true);
  assert.equal(jobNoticeDue(interrupted, start + JOB_INTERRUPTED_WINDOW_MS + 1), false);
  assert.equal(jobNoticeDue({ ...interrupted, status: 'running' }, start), false);
});

test('a scan reads the newest records and refuses links, large files and names that do not match', async (t) => {
  const dir = await directory(t);
  assert.deepEqual(await readJobRecords(join(dir, 'missing')), {
    records: [],
    refused: 0,
    total: 0,
  });
  await writeFile(join(dir, 'build-1.json'), text(finished()));
  await writeFile(join(dir, 'build-2.json'), text(record({ id: 'build-2' })));
  await writeFile(join(dir, 'wrong-name.json'), text(record({ id: 'build-3' })));
  await writeFile(join(dir, 'broken.json'), '{');
  await writeFile(join(dir, 'large.json'), ' '.repeat(JOB_FILE_BYTES + 1));
  await writeFile(join(dir, 'notes.txt'), text(record({ id: 'notes' })));
  await writeFile(join(dir, '.hidden.json'), text(record({ id: 'hidden' })));
  const elsewhere = await directory(t);
  await writeFile(join(elsewhere, 'linked.json'), text(record({ id: 'linked' })));
  await symlink(join(elsewhere, 'linked.json'), join(dir, 'linked.json'));
  const scan = await readJobRecords(dir);
  assert.deepEqual(scan.records.map((entry) => entry.id).sort(), ['build-1', 'build-2']);
  // Refused: the wrong name, the broken and the large file. A link, a .txt or a dot file is
  // never opened at all.
  assert.equal(scan.refused, 3);
});

test('a FIFO named like a record is never opened, so it cannot hold the scan', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const dir = await directory(t);
  await writeFile(join(dir, 'build-1.json'), text(finished()));
  assert.equal(spawnSync('mkfifo', [join(dir, 'pipe.json')]).status, 0);
  const scan = await readJobRecords(dir);
  assert.deepEqual(
    scan.records.map((entry) => entry.id),
    ['build-1'],
  );
  assert.equal(scan.total, 1, 'only regular files count');
});

test('a scan reads the newest records across the whole directory, whatever order it lists them in', async (t) => {
  const dir = await directory(t);
  // Well over any listing cut-off: the newest must be found wherever readdir puts them.
  const count = 1200;
  const id = (i) => `job-${String(i).padStart(4, '0')}`;
  for (let i = 0; i < count; i++) {
    const path = join(dir, `${id(i)}.json`);
    await writeFile(path, text(record({ id: id(i), startedAt: start + i })));
    const seconds = (start + i * 1000) / 1000;
    await utimes(path, seconds, seconds);
  }
  let scan = await readJobRecords(dir);
  assert.equal(scan.total, count);
  assert.equal(scan.records.length, JOB_SCAN_LIMIT);
  assert.equal(scan.refused, 0);
  assert.deepEqual(
    scan.records.map((entry) => entry.id).sort(),
    Array.from({ length: JOB_SCAN_LIMIT }, (_, i) => id(count - JOB_SCAN_LIMIT + i)),
  );
  // An old record that changes is the newest again and is read on the next scan.
  const touched = join(dir, `${id(3)}.json`);
  await writeFile(touched, text(finished({ id: id(3), startedAt: start + 3 })));
  const later = (start + count * 1000) / 1000;
  await utimes(touched, later, later);
  scan = await readJobRecords(dir);
  assert.equal(scan.records[0].id, id(3));
  assert.equal(scan.records[0].exitCode, 0);
});

test('stored jobs change only when their record does, never go back to running, and survive a restart', async (t) => {
  const dir = await directory(t);
  const path = join(dir, 'optiplex.sqlite');
  let store = await TelemetryStore.open(path);
  const seen = start + 12 * 60_000;
  const running = { ...parseJobRecord(text(record())), status: 'running' };
  assert.equal(store.recordJobs([running], start), 1);
  assert.equal(
    store.recordJobs([running], start + 60_000),
    0,
    'an unchanged record writes nothing',
  );
  const done = { ...parseJobRecord(text(finished())), status: 'succeeded' };
  assert.equal(store.recordJobs([done], seen), 1);
  assert.equal(store.recordJobs([done], seen + 60_000), 0);
  assert.equal(
    store.recordJobs([{ ...running }], seen + 120_000),
    0,
    'a finished job does not go back to running',
  );
  assert.deepEqual(store.recentJobs(), [done]);
  assert.deepEqual(
    store.jobsAwaitingNotice(),
    [{ ...done, endSeenAt: seen }],
    'the first scan that saw the end',
  );
  store.markJobNotice('build-1', start + 12 * 60_000);
  assert.deepEqual(store.jobsAwaitingNotice(), []);
  store.close();
  store = await TelemetryStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(store.recentJobs(), [done], 'jobs are archived with the metrics');
  assert.deepEqual(
    store.jobsAwaitingNotice(),
    [],
    'a notice is decided once, also across restarts',
  );
  assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 1);
  assert.throws(() => store.recordJobs([{ ...done, id: '../x' }]), { name: 'InvalidJobRecord' });
  assert.throws(() => store.recordJobs([{ ...done, status: 'lost' }]), {
    name: 'InvalidJobRecord',
  });
});

test('a boot interrupts jobs that were still running before it, also once their record is gone', async (t) => {
  const store = await TelemetryStore.open(':memory:');
  t.after(() => store.close());
  store.recordJobs([
    { ...parseJobRecord(text(record({ id: 'before' }))), status: 'running' },
    {
      ...parseJobRecord(text(record({ id: 'after', startedAt: start + 120_000 }))),
      status: 'running',
    },
  ]);
  assert.equal(store.interruptJobsBefore(start + 60_000, start + 90_000), 1);
  assert.equal(store.jobsAwaitingNotice()[0].endSeenAt, start + 90_000);
  assert.deepEqual(
    store.recentJobs().map((job) => [job.id, job.status]),
    [
      ['after', 'running'],
      ['before', 'interrupted'],
    ],
  );
  assert.equal(store.interruptJobsBefore(start + 60_000, start + 150_000), 0);
});

test('an older image opens a database with the jobs table, and this one adds it to an older database', async (t) => {
  const dir = await directory(t);
  const path = join(dir, 'optiplex.sqlite');
  let store = await TelemetryStore.open(path);
  store.db.exec('DROP TABLE jobs; DROP INDEX IF EXISTS jobs_time');
  store.close();
  store = await TelemetryStore.open(path);
  t.after(() => store.close());
  assert.ok(
    store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='jobs'").get(),
    'the table is added without a new schema version',
  );
});

test('the job notice names the job, its result, duration and peak, and escapes its label', () => {
  const configuration = config();
  const embed = (overrides) =>
    jobEmbed(
      { ...parseJobRecord(text(finished())), status: 'succeeded', ...overrides },
      configuration,
    ).toJSON();
  const ok = embed({ label: 'Map_build: tiles' });
  assert.equal(ok.title, 'Job finished · Map\\_build: tiles');
  assert.match(ok.description, /finished on \*\*optiplex\*\* after \*\*11\u00a0min\*\*/);
  assert.equal(ok.fields.find((field) => field.name === 'Peak memory').value, '4.2\u00a0GiB');
  const failed = embed({ status: 'failed', exitCode: 3 });
  assert.equal(failed.title, 'Job failed · Example build: tiles');
  assert.match(failed.description, /exit code \*\*3\*\*/);
  const interrupted = embed({
    status: 'interrupted',
    endedAt: null,
    exitCode: null,
    peakMemoryBytes: null,
  });
  assert.equal(interrupted.title, 'Job interrupted · Example build: tiles');
  assert.equal(interrupted.fields.find((field) => field.name === 'Ended').value, 'Not recorded');
  assert.equal(
    interrupted.fields.find((field) => field.name === 'Peak memory').value,
    'Not reported',
  );
});

test('JOBS_PATH must be an absolute directory of its own', () => {
  assert.equal(config().jobsPath, null);
  assert.equal(config({ JOBS_PATH: '/host-jobs' }).jobsPath, '/host-jobs');
  for (const value of ['relative/jobs', '/', '/app/data', '/app/data/jobs', '/app'])
    assert.throws(
      () =>
        config({
          JOBS_PATH: value,
          DATABASE_FILE: '/app/data/optiplex.sqlite',
          HISTORY_FILE: '/app/data/history.json',
        }),
      /JOBS_PATH/,
      value,
    );
  assert.throws(
    () => config({ JOBS_PATH: '/app/public-data', PUBLIC_DATA_PATH: '/app/public-data' }),
    /JOBS_PATH/,
  );
});
