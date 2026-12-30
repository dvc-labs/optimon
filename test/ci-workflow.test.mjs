import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { TelemetryStore } from '../dist/telemetry.js';
import { DashboardPublisher } from '../dist/dashboard-publisher.js';
import { queryDashboard } from '../dist/dashboard-query.js';
import { createDashboard } from '../dist/dashboard-server.js';
import { loadDashboardConfig } from '../dist/dashboard-config.js';
import { VERSION } from '../dist/version.js';
import { snapshot } from './fixtures.mjs';

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const workflowText = await read('.github/workflows/ci.yml');
const workflow = parse(workflowText);
const dependabot = parse(await read('.github/dependabot.yml'));
const pkg = JSON.parse(await read('package.json'));
const lock = JSON.parse(await read('package-lock.json'));
const deployPkg = JSON.parse(await read('deploy/package.json'));
const deployLock = JSON.parse(await read('deploy/package-lock.json'));
const verify = workflow.jobs.verify;
const deploy = workflow.jobs['deploy-production'];
const ORIGIN = 'https://dashboard.davevancauwenberghe.be';

function stepNamed(job, name) {
  const step = job.steps.find((candidate) => candidate.name === name);
  assert.ok(step, `missing step "${name}"`);
  return step;
}

// Docker's .dockerignore rules, for a denylist and an allowlist alike: the last matching line
// wins, `!` re-includes, a line also covers everything below a matching directory, `**/` spans
// any number of directories and `*` and `?` stay within one.
const wildcards = new Map([
  ['**/', '(?:.*/)?'],
  ['**', '.*'],
  ['*', '[^/]*'],
  ['?', '[^/]'],
]);
function dockerIgnores(rules, path) {
  let ignored = false;
  for (const line of rules.split('\n').map((text) => text.trim())) {
    if (!line || line.startsWith('#')) continue;
    const include = line.startsWith('!');
    const glob = line.slice(include ? 1 : 0).replace(/^\/+|\/+$/g, '');
    const source = glob
      .split(/(\*\*\/|\*\*|\*|\?)/)
      .map((part) => wildcards.get(part) ?? part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
      .join('');
    const pattern = new RegExp(`^${source}$`);
    const parts = path.split('/');
    if (parts.some((_, index) => pattern.test(parts.slice(0, index + 1).join('/')))) {
      ignored = !include;
    }
  }
  return ignored;
}

test('CI uses a read-only token and never runs untrusted pull request code with secrets', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(Object.hasOwn(workflow.on, 'pull_request_target'), false);
  assert.equal(Object.hasOwn(workflow.on, 'workflow_run'), false);
  const checkout = verify.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['persist-credentials'], false);
  for (const [name, job] of Object.entries(workflow.jobs))
    if (Object.hasOwn(job, 'permissions'))
      assert.ok(!JSON.stringify(job.permissions).includes('write'), `${name} asks for write`);
});

test('every action is GitHub-owned, pinned to a full commit SHA and labelled with its release', () => {
  const uses = [...workflowText.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/gm)];
  assert.ok(uses.length >= 2);
  for (const [, ref, comment] of uses) {
    assert.match(ref, /^(actions|github)\/[\w.-]+@[0-9a-f]{40}$/);
    // The exact release, so a reviewer and zizmor can compare it with the pinned commit.
    assert.match(comment, /^ # v\d+\.\d+\.\d+$/, `${ref} needs its exact release as a comment`);
  }
});

test('CI runs for pull requests, main, a weekly schedule and on demand', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), [
    'pull_request',
    'push',
    'schedule',
    'workflow_dispatch',
  ]);
  assert.deepEqual(workflow.on.push, { branches: ['main'] });
  assert.equal(workflow.on.schedule.length, 1);
  // Minute, hour, any day of the month, any month, one fixed weekday.
  assert.match(workflow.on.schedule[0].cron, /^\d{1,2} \d{1,2} \* \* [0-6]$/);
});

test('only pull request runs cancel a superseded run', () => {
  assert.equal(
    workflow.concurrency['cancel-in-progress'],
    "${{ github.event_name == 'pull_request' }}",
  );
  // A scheduled or manual run on main must not replace a queued push run, which would skip its deploy.
  assert.equal(workflow.concurrency.group, 'ci-${{ github.event_name }}-${{ github.ref }}');
});

test('CI runs the Node major from .nvmrc, which the image and engines share', async () => {
  const setup = verify.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(setup.with['node-version-file'], '.nvmrc');
  assert.equal(Object.hasOwn(setup.with, 'node-version'), false);
  const major = (await read('.nvmrc')).trim();
  assert.match(major, /^\d+$/);
  const images = [...(await read('Dockerfile')).matchAll(/^FROM node:(\d+)\.\d+\.\d+-/gm)];
  assert.ok(images.length >= 1);
  for (const [, imageMajor] of images) assert.equal(imageMajor, major);
  assert.match(pkg.engines.node, new RegExp(`^>=${major}\\.\\d+\\.\\d+ <${Number(major) + 1}$`));
});

test('runtime advisories block CI, development and Worker tooling advisories only warn', () => {
  const steps = verify.steps.filter((step) => /\bnpm audit\b/.test(step.run ?? ''));
  assert.equal(steps.length, 3);
  const [blocking, full, worker] = steps;
  assert.equal(blocking.run.trim(), 'npm audit --omit=dev --audit-level=high');
  assert.equal(blocking['continue-on-error'], undefined);
  assert.match(full.run, /^if ! npm audit; then\n\s*echo "::warning /m);
  // wrangler left the root lockfile, so the root audit no longer covers it.
  assert.match(worker.run, /^if ! npm audit --prefix deploy; then\n\s*echo "::warning /m);
});

test('wrangler is locked on its own in deploy/, never in the root package the images install', async () => {
  // The Docker build stage runs npm ci on the root lockfile, on the host that also runs
  // production. wrangler's tree (workerd, sharp, esbuild) would triple what it installs.
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'])
    assert.equal(Object.hasOwn(pkg[field] ?? {}, 'wrangler'), false, `root ${field} has wrangler`);
  const rootTree = Object.keys(lock.packages).map((path) => path.replace(/^.*node_modules\//, ''));
  for (const name of ['wrangler', 'workerd', 'miniflare', 'esbuild', 'sharp'])
    assert.ok(!rootTree.includes(name), `the root lockfile still installs ${name}`);

  assert.equal(deployPkg.private, true);
  assert.equal(Object.hasOwn(deployPkg, 'scripts'), false);
  assert.equal(Object.hasOwn(deployPkg, 'dependencies'), false);
  assert.deepEqual(Object.keys(deployPkg.devDependencies), ['wrangler']);
  const version = deployPkg.devDependencies.wrangler;
  assert.match(version, /^\d+\.\d+\.\d+$/, 'wrangler must be pinned to an exact release');
  assert.equal(deployLock.lockfileVersion, 3);
  assert.deepEqual(deployLock.packages[''].devDependencies, deployPkg.devDependencies);
  assert.equal(deployLock.packages['node_modules/wrangler'].version, version);
  for (const [path, entry] of Object.entries(deployLock.packages)) {
    if (!path) continue;
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, path);
    assert.match(entry.integrity, /^sha512-/, path);
  }
  // deploy/, with its node_modules, never reaches a Docker build context, while what the
  // Dockerfile copies still does.
  const dockerignore = await read('.dockerignore');
  for (const path of [
    'deploy',
    'deploy/package.json',
    'deploy/package-lock.json',
    'deploy/worker.mjs',
    'deploy/node_modules/wrangler/package.json',
  ])
    assert.ok(dockerIgnores(dockerignore, path), `${path} reaches the Docker build context`);
  for (const path of ['package.json', 'package-lock.json', 'tsconfig.json', 'src/index.ts'])
    assert.ok(!dockerIgnores(dockerignore, path), `${path} is missing from the build context`);
});

test('CI bundles the Worker with the wrangler locked in deploy/, never a downloaded one', () => {
  const install = stepNamed(verify, 'Install the locked Worker tooling without install scripts');
  const bundle = stepNamed(verify, 'Bundle the Worker without deploying or using credentials');
  assert.equal(install.run, 'npm ci --prefix deploy --ignore-scripts --engine-strict');
  assert.ok(verify.steps.indexOf(install) < verify.steps.indexOf(bundle));
  assert.match(
    bundle.run,
    /^deploy\/node_modules\/\.bin\/wrangler deploy --dry-run --config deploy\/wrangler\.jsonc /,
  );
  assert.equal(bundle.env.WRANGLER_SEND_METRICS, 'false');
  // npx and npm exec can download a package; a version in a command bypasses the lockfile.
  assert.doesNotMatch(workflowText, /\bnpx\b|\bnpm exec\b|wrangler@/);
  const setup = verify.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.deepEqual(setup.with['cache-dependency-path'].trim().split('\n'), [
    'package-lock.json',
    'deploy/package-lock.json',
  ]);
});

test('the manual Worker deploy in FALLBACK.md uses the same locked install as CI', async () => {
  const guide = await read('FALLBACK.md');
  const section = guide.slice(guide.indexOf('## 4. Deploy the Cloudflare Worker'));
  const block = section.match(/^```bash\n([\s\S]*?)^```$/m)?.[1];
  assert.ok(block, 'missing the Worker deploy commands');
  const commands = block.trim().split('\n');
  const installAt = commands.indexOf(
    stepNamed(verify, 'Install the locked Worker tooling without install scripts').run,
  );
  const loginAt = commands.indexOf('deploy/node_modules/.bin/wrangler login');
  const deployAt = commands.indexOf(
    'deploy/node_modules/.bin/wrangler deploy --config deploy/wrangler.jsonc',
  );
  assert.ok(installAt >= 0 && installAt < loginAt && loginAt < deployAt, commands.join('\n'));
  assert.doesNotMatch(guide, /\bnpx\b|\bnpm exec\b|wrangler@/);
});

test('zizmor lints the workflows and Dependabot configuration from a pinned release', () => {
  const step = stepNamed(verify, 'Lint the workflows and Dependabot configuration with zizmor');
  assert.match(step.run, /^pipx run --spec zizmor==\d+\.\d+\.\d+ zizmor .* \.github$/);
  assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
});

test('Dependabot groups every ecosystem and waits out a cooldown', () => {
  const entries = dependabot.updates.map(
    (update) => `${update['package-ecosystem']} ${update.directory}`,
  );
  assert.deepEqual(entries.sort(), ['docker /', 'github-actions /', 'npm /', 'npm /deploy']);
  const groupNames = [];
  for (const update of dependabot.updates) {
    const name = `${update['package-ecosystem']} ${update.directory}`;
    assert.ok(update.cooldown['default-days'] >= 7, `${name} needs a cooldown of at least a week`);
    assert.ok(Object.keys(update.groups ?? {}).length >= 1, `${name} needs a group`);
    for (const group of Object.keys(update.groups)) {
      assert.ok(group.startsWith(update['package-ecosystem']), group);
      groupNames.push(group);
    }
  }
  assert.equal(new Set(groupNames).size, groupNames.length, 'group names must be unique');
  const npm = (directory) =>
    dependabot.updates.find(
      (update) => update['package-ecosystem'] === 'npm' && update.directory === directory,
    );
  const types = (update) => Object.values(update.groups).map((group) => group['dependency-type']);
  assert.deepEqual(types(npm('/')).sort(), ['development', 'production']);
  // deploy/package.json holds only wrangler, as a devDependency (the wrangler test checks it).
  assert.deepEqual(types(npm('/deploy')), ['development']);
  // Majors stay separate pull requests, so each gets its own review.
  for (const update of [npm('/'), npm('/deploy')])
    for (const group of Object.values(update.groups))
      assert.deepEqual(group['update-types'].sort(), ['minor', 'patch']);
});

test('the startup check mounts every host /proc file and the CPU sysfs tree of both Compose files read-only, as the image expects', async () => {
  // /proc files keep their path under /host-metrics; the CPU tree is the only /sys bind besides
  // the coretemp directory, whose source is configurable.
  const targets = { '/sys/devices/system/cpu': '/host-metrics/cpu' };
  const hostBinds = async (name) =>
    parse(await read(name))
      .services.optiplex.volumes.filter((volume) =>
        /^\/(proc|sys\/devices\/system)\//.test(volume.source),
      )
      .map((volume) => {
        assert.equal(volume.type, 'bind');
        assert.equal(volume.read_only, true, `${name}: ${volume.source} must be read-only`);
        assert.equal(volume.bind?.create_host_path, false, `${name}: ${volume.source}`);
        assert.equal(volume.target, targets[volume.source] ?? `/host-metrics${volume.source}`);
        return `${volume.source} -> ${volume.target}`;
      });
  const compose = await hostBinds('compose.yaml');
  assert.deepEqual(await hostBinds('compose.disk.yaml'), compose);
  for (const file of ['cpu', 'memory', 'io'])
    assert.ok(
      compose.includes(`/proc/pressure/${file} -> /host-metrics/proc/pressure/${file}`),
      `pressure stall: ${file}`,
    );
  assert.ok(compose.includes('/sys/devices/system/cpu -> /host-metrics/cpu'), 'CPU sysfs tree');
  const { run } = stepNamed(
    verify,
    'Verify real monitor startup without Discord or internet connectivity',
  );
  const loop = /for resource in ([\w ]+); do/.exec(run)[1].split(' ');
  const mounted = [...run.matchAll(/source=([^,\s"]+),target=([^,\s"]+),readonly/g)].flatMap(
    ([, source, target]) =>
      source.includes('$resource')
        ? loop.map((name) => `${source} -> ${target}`.replaceAll('$resource', name))
        : [`${source} -> ${target}`],
  );
  assert.deepEqual(mounted.sort(), [...compose].sort());
  assert.match(run, /--read-only --cap-drop ALL/);
  for (const name of ['PRESSURE_EXPECTED', 'CPU_CLOCK_EXPECTED', 'THROTTLE_EXPECTED'])
    assert.match(run, new RegExp(`--env "${name}=\\$`), name);
  // A read-only root filesystem needs each mount point to exist in the image already.
  const dockerfile = await read('Dockerfile');
  for (const bind of compose) {
    const target = bind.split(' -> ')[1];
    assert.ok(dockerfile.includes(target), `Dockerfile placeholder for ${target}`);
  }
});

test('the dashboard container fixture uses the package version, not a stale literal', () => {
  const step = stepNamed(
    verify,
    'Verify HTTPS and public isolation in a restricted dashboard container',
  );
  assert.doesNotMatch(workflowText, /version: ["']\d+\.\d+\.\d+["']/);
  assert.match(step.run, /JSON\.parse\(readFileSync\("package\.json", "utf8"\)\)/);
});

test('deploy-production runs only for verified pushes to main, one at a time', () => {
  assert.ok(deploy, 'missing deploy-production job');
  assert.equal(deploy.needs, 'verify');
  assert.equal(
    deploy.if,
    "github.event_name == 'push' && github.ref == 'refs/heads/main' && " +
      "github.repository == 'dvc-labs/optimon' && vars.DEPLOY_ENABLED == 'true'",
  );
  assert.deepEqual(deploy.environment, { name: 'production', url: `${ORIGIN}/` });
  assert.deepEqual(deploy.permissions, {});
  assert.deepEqual(deploy.concurrency, { group: 'deploy-production', 'cancel-in-progress': false });
  assert.ok(deploy['timeout-minutes'] <= 20);
  // No checkout and no third-party code next to the production secrets.
  assert.ok(deploy.steps.every((step) => !step.uses));
  assert.equal(verify.outputs.version, '${{ steps.package.outputs.version }}');
});

test('only the webhook step of deploy-production sees the Coolify secrets', () => {
  const trigger = stepNamed(deploy, 'Trigger the Coolify deploy webhook');
  assert.deepEqual(trigger.env, {
    COOLIFY_DEPLOY_URL: '${{ secrets.COOLIFY_DEPLOY_URL }}',
    COOLIFY_TOKEN: '${{ secrets.COOLIFY_TOKEN }}',
  });
  const mentions = [...workflowText.matchAll(/secrets\.\w+/g)].map((match) => match[0]);
  assert.deepEqual(mentions.sort(), ['secrets.COOLIFY_DEPLOY_URL', 'secrets.COOLIFY_TOKEN']);
  for (const step of deploy.steps) {
    // Values reach scripts through env only; an expression inside run would be injected as code.
    assert.doesNotMatch(step.run, /\$\{\{/);
    assert.doesNotMatch(step.run, /set -x|--verbose|\s-v\s|--trace/);
  }
});

/* ---- The deploy steps' shell scripts, run with fake curl and git on PATH. ---- */

// Fake curl: logs each call's arguments (and a header file's content) to call.N, then answers
// from N.code, N.exit and N.body. Once the answers run out, the last one repeats.
const FAKE_CURL = [
  '#!/bin/bash',
  'n=$(( $(cat "$FAKE_DIR/count" 2>/dev/null || echo 0) + 1 ))',
  'echo "$n" > "$FAKE_DIR/count"',
  'answer=$n',
  '[[ -e "$FAKE_DIR/$answer.code" ]] || answer=$(cat "$FAKE_DIR/last")',
  'output=/dev/stdout',
  "writeout=''",
  'log="$FAKE_DIR/call.$n"',
  'while (( $# )); do',
  '  printf "%s\\n" "$1" >> "$log"',
  '  case "$1" in',
  '    --output) output="$2" ;;',
  '    --write-out) writeout="$2" ;;',
  '    --header) if [[ "$2" == @* ]]; then { printf "file:"; cat "$(printf "%s" "$2" | cut -c2-)"; } >> "$log"; fi ;;',
  '  esac',
  '  shift',
  'done',
  'status=$(cat "$FAKE_DIR/$answer.exit")',
  'if (( status == 0 )); then',
  '  cat "$FAKE_DIR/$answer.body" > "$output"',
  '  [[ "$writeout" != "%{http_code}" ]] || cat "$FAKE_DIR/$answer.code"',
  'else',
  '  echo "curl: (6) Could not resolve host: coolify.secret-host.test" >&2',
  '  [[ "$writeout" != "%{http_code}" ]] || printf 000',
  'fi',
  'exit "$status"',
  '',
].join('\n');
// Fake git: answers ls-remote with $FAKE_HEAD, or fails like an unreachable remote.
const FAKE_GIT = [
  '#!/bin/bash',
  'printf "%s\\n" "$*" >> "$FAKE_DIR/git"',
  '[[ -n "$FAKE_HEAD" ]] || { echo "fatal: unable to access" >&2; exit 128; }',
  'printf "%s\\trefs/heads/main\\n" "$FAKE_HEAD"',
  '',
].join('\n');

/**
 * Run one workflow step's script like the runner does (bash -eo pipefail), with the step's env,
 * expressions replaced by `values`, and fake curl/git answering from `answers`.
 */
async function runStep(t, step, { values = {}, env = {}, answers = [] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'optimon-ci-step-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  const fake = join(directory, 'fake');
  await mkdir(bin);
  await mkdir(fake);
  for (const [name, body] of [
    ['curl', FAKE_CURL],
    ['git', FAKE_GIT],
  ]) {
    await writeFile(join(bin, name), body);
    await chmod(join(bin, name), 0o755);
  }
  for (const [index, answer] of answers.entries()) {
    await writeFile(join(fake, `${index + 1}.code`), String(answer.code ?? 200));
    await writeFile(join(fake, `${index + 1}.exit`), String(answer.exit ?? 0));
    await writeFile(join(fake, `${index + 1}.body`), answer.body ?? '');
  }
  await writeFile(join(fake, 'last'), String(Math.max(answers.length, 1)));
  const stepEnv = {};
  for (const [name, value] of Object.entries(step.env ?? {})) {
    if (String(value).includes('${{')) {
      assert.ok(Object.hasOwn(values, name), `the test must provide ${name}`);
      stepEnv[name] = values[name];
    } else stepEnv[name] = String(value);
  }
  const script = join(directory, 'step.sh');
  await writeFile(script, step.run);
  const output = join(directory, 'output');
  const summary = join(directory, 'summary');
  await writeFile(output, '');
  await writeFile(summary, '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: directory,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_SHA: 'a'.repeat(40),
      FAKE_DIR: fake,
      ...stepEnv,
      ...env,
    },
  });
  const files = await readdir(fake);
  const calls = await Promise.all(
    files
      .filter((name) => name.startsWith('call.'))
      .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
      .map((name) => readFile(join(fake, name), 'utf8')),
  );
  const outputs = Object.fromEntries(
    (await readFile(output, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return {
    status: result.status,
    log: result.stdout + result.stderr,
    summary: await readFile(summary, 'utf8'),
    outputs,
    calls,
  };
}

test('the verify job hands the package version to the deploy check', async (t) => {
  const step = stepNamed(verify, 'Record the package version for the deploy check');
  const result = await runStep(t, step);
  assert.equal(result.status, 0, result.log);
  assert.deepEqual(result.outputs, { version: pkg.version });
});

test('the deploy guard skips, with a summary, once main has moved past the commit', async (t) => {
  const guard = stepNamed(deploy, 'Skip when main has already moved past this commit');
  const values = { REPOSITORY_URL: 'https://github.com/dvc-labs/optimon' };
  const current = await runStep(t, guard, { values, env: { FAKE_HEAD: 'a'.repeat(40) } });
  assert.equal(current.status, 0, current.log);
  assert.deepEqual(current.outputs, { current: 'true' });
  assert.equal(current.summary, '');

  const moved = await runStep(t, guard, { values, env: { FAKE_HEAD: 'b'.repeat(40) } });
  assert.equal(moved.status, 0, moved.log);
  assert.deepEqual(moved.outputs, { current: 'false' });
  assert.match(moved.summary, /skipped/i);
  assert.match(moved.summary, /`bbbbbbb`/);
  assert.match(moved.summary, /`aaaaaaa`/);

  // When main cannot be read, deploying would be a guess: fail instead.
  const unreadable = await runStep(t, guard, { values });
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.log, /::error title=Deploy guard::/);
  assert.deepEqual(unreadable.outputs, {});
});

const SECRET_URL = 'https://coolify.secret-host.test/api/v1/deploy?uuid=secret-uuid&force=false';
const SECRET_TOKEN = '7|secret-token-value';
function assertNothingLeaks(result) {
  for (const text of [result.log, result.summary])
    for (const secret of ['secret-host', 'secret-uuid', 'secret-token', 'coolify-body'])
      assert.ok(!text.includes(secret), `"${secret}" leaked into the job log or summary`);
}

test('the webhook step fails clearly, before calling anything, when secrets are missing', async (t) => {
  const trigger = stepNamed(deploy, 'Trigger the Coolify deploy webhook');
  for (const [url, token, missing] of [
    ['', '', /COOLIFY_DEPLOY_URL and COOLIFY_TOKEN/],
    [SECRET_URL, '', /\bCOOLIFY_TOKEN\b/],
    ['', SECRET_TOKEN, /\bCOOLIFY_DEPLOY_URL\b/],
  ]) {
    const result = await runStep(t, trigger, {
      values: { COOLIFY_DEPLOY_URL: url, COOLIFY_TOKEN: token },
    });
    assert.equal(result.status, 1);
    assert.match(result.log, /::error title=Deploy secrets missing::/);
    assert.match(result.log, missing);
    assert.match(result.log, /production environment/);
    assert.equal(result.calls.length, 0);
    assertNothingLeaks(result);
  }
  const plain = await runStep(t, trigger, {
    values: { COOLIFY_DEPLOY_URL: SECRET_URL.replace('https:', 'http:'), COOLIFY_TOKEN: 'x' },
  });
  assert.equal(plain.status, 1);
  assert.match(plain.log, /must start with https:\/\//);
  assert.equal(plain.calls.length, 0);
  assertNothingLeaks(plain);
});

test('the webhook step calls Coolify over HTTPS only, with bounded retries and no leaks', async (t) => {
  const trigger = stepNamed(deploy, 'Trigger the Coolify deploy webhook');
  const values = { COOLIFY_DEPLOY_URL: SECRET_URL, COOLIFY_TOKEN: SECRET_TOKEN };
  const before = Date.now();
  const accepted = await runStep(t, trigger, {
    values,
    answers: [{ code: 200, body: '{"deployments":[{"coolify-body":"secret-uuid"}]}' }],
  });
  assert.equal(accepted.status, 0, accepted.log);
  assertNothingLeaks(accepted);
  const triggeredAt = Number(accepted.outputs['triggered-at-ms']);
  assert.ok(triggeredAt >= before - 1000 && triggeredAt <= Date.now() + 1000);
  assert.match(accepted.summary, /accepted the deploy request for `aaaaaaa` \(HTTP 200\)/);
  assert.equal(accepted.calls.length, 1);
  const args = accepted.calls[0].split('\n');
  const after = (flag) => args[args.indexOf(flag) + 1];
  // Coolify 4.7 and later answer a GET on /api/v1/deploy with 405, so the step must POST.
  assert.equal(after('--request'), 'POST');
  assert.equal(after('--data'), '');
  assert.equal(after('--proto'), '=https');
  assert.equal(after('--output'), '/dev/null');
  assert.ok(Number(after('--max-time')) <= 30);
  assert.ok(Number(after('--connect-timeout')) <= 10);
  assert.ok(Number(after('--retry')) <= 3);
  assert.equal(after('--url'), SECRET_URL);
  // The token travels in a header read from a file descriptor, never as a command-line argument.
  assert.match(accepted.calls[0], /^file:Authorization: Bearer 7\|secret-token-value$/m);
  assert.ok(!args.some((arg) => arg.startsWith('Authorization')));

  for (const [answer, message] of [
    [{ code: 401 }, /refused the token \(HTTP 401\).*COOLIFY_TOKEN/],
    [{ code: 404 }, /no resource for the URL \(HTTP 404\).*COOLIFY_DEPLOY_URL/],
    [{ code: 405 }, /does not accept this request at the URL \(HTTP 405\).*\/api\/v1\/deploy/],
    [{ code: 500 }, /answered HTTP 500/],
    [{ exit: 6 }, /could not be reached: the host name did not resolve/],
    [{ exit: 28 }, /could not be reached: the request timed out/],
  ]) {
    const result = await runStep(t, trigger, {
      values,
      answers: [{ ...answer, body: 'coolify-body secret-uuid' }],
    });
    assert.equal(result.status, 1);
    assert.match(result.log, /::error title=Deploy webhook/);
    assert.match(result.log, message);
    assertNothingLeaks(result);
  }
});

const live = ({ version = pkg.version, state = 'live', capturedAt, botUptime }) =>
  JSON.stringify({
    status: { state, ageSeconds: 4 },
    data: { schema: 1, version, generatedAt: capturedAt, live: { capturedAt, botUptime } },
  });

test('the deploy check waits for the new version from a bot started after the webhook', async (t) => {
  const check = stepNamed(deploy, 'Wait until the public dashboard reports the new bot process');
  assert.equal(check.env.DASHBOARD_ORIGIN, ORIGIN);
  assert.equal(Number(check.env.VERIFY_TIMEOUT_SECONDS), 600);
  const triggeredAt = Date.now() - 120_000;
  const values = {
    EXPECTED_VERSION: pkg.version,
    TRIGGERED_AT_MS: String(triggeredAt),
  };
  const old = { capturedAt: triggeredAt + 30_000, botUptime: 86_400 };
  const restarted = { capturedAt: triggeredAt + 90_000, botUptime: 45 };
  const result = await runStep(t, check, {
    values,
    env: { VERIFY_INTERVAL_SECONDS: '0' },
    answers: [
      { code: 530, body: '<html>origin down</html>' },
      { code: 200, body: '<html>a challenge page, not JSON</html>' },
      { body: live(old) },
      { body: live({ ...restarted, version: '0.0.1' }) },
      { body: live({ ...restarted, state: 'stale' }) },
      { body: live(restarted) },
    ],
  });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.calls.length, 6);
  for (const call of result.calls) {
    const args = call.split('\n');
    assert.equal(args[args.indexOf('--url') + 1], `${ORIGIN}/api/live`);
    assert.equal(args[args.indexOf('--proto') + 1], '=https');
  }
  assert.match(result.log, /HTTP 530/);
  assert.match(result.log, /not the expected JSON/);
  assert.doesNotMatch(result.log, /Error|could not be checked/);
  assert.match(result.log, /started before the deploy request/);
  assert.match(result.log, /version 0\.0\.1, expected/);
  assert.match(result.log, /state stale/);
  assert.match(result.summary, new RegExp(`version \`${pkg.version.replaceAll('.', '\\.')}\``));
  assert.match(result.summary, /started after the deploy request/);
});

test('the deploy check fails with a clear message when the new build never shows up', async (t) => {
  const check = stepNamed(deploy, 'Wait until the public dashboard reports the new bot process');
  const triggeredAt = Date.now() - 60_000;
  const result = await runStep(t, check, {
    values: { EXPECTED_VERSION: pkg.version, TRIGGERED_AT_MS: String(triggeredAt) },
    env: { VERIFY_TIMEOUT_SECONDS: '1', VERIFY_INTERVAL_SECONDS: '1' },
    answers: [
      {
        // An injected workflow command must not reach the log unescaped.
        body: live({ capturedAt: triggeredAt, botUptime: 600, version: '::stop-commands::x' }),
      },
    ],
  });
  assert.equal(result.status, 1);
  assert.match(result.log, /::error title=Deploy not verified::/);
  assert.match(result.log, /did not report version .* within 1 minute/);
  assert.match(result.log, /may still run the previous build/);
  assert.ok(!result.log.includes('::stop-commands::'));
  assert.ok(result.calls.length >= 1);

  const missing = await runStep(t, check, {
    values: { EXPECTED_VERSION: '', TRIGGERED_AT_MS: '' },
  });
  assert.equal(missing.status, 1);
  assert.match(missing.log, /::error title=Deploy check::/);
  assert.equal(missing.calls.length, 0);
});

test('the deploy check accepts the real /api/live answer of a freshly started bot', async (t) => {
  // Contract: the fields the check reads are those the publisher writes and the server serves.
  const directory = await mkdtemp(join(tmpdir(), 'optimon-deploy-live-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dataPath = join(directory, 'public');
  const store = await TelemetryStore.open(join(directory, 'private.sqlite'));
  t.after(() => store.close());
  const now = Date.now();
  const publisher = new DashboardPublisher(
    dataPath,
    async () => queryDashboard(store.db, now),
    () => now,
  );
  // The bot writes the live file on every sample and exports the history separately.
  await publisher.publishLive(snapshot({ capturedAt: new Date(now), botUptime: 20 }));
  await publisher.publishHistory();
  const server = await createDashboard(
    {
      ...loadDashboardConfig({ PUBLIC_DATA_PATH: dataPath, DASHBOARD_PORT: '0' }),
      host: '127.0.0.1',
    },
    () => now,
  );
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/live`);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.equal(JSON.parse(body).data.version, VERSION);

  const check = stepNamed(deploy, 'Wait until the public dashboard reports the new bot process');
  const run = (triggeredAt, env = {}) =>
    runStep(t, check, {
      values: { EXPECTED_VERSION: pkg.version, TRIGGERED_AT_MS: String(triggeredAt) },
      env: { VERIFY_INTERVAL_SECONDS: '0', ...env },
      answers: [{ body }],
    });
  const fresh = await run(now - 60_000);
  assert.equal(fresh.status, 0, fresh.log);
  // The same answer does not prove a deploy that was requested after this bot started.
  const stale = await run(now - 5_000, { VERIFY_TIMEOUT_SECONDS: '1' });
  assert.equal(stale.status, 1);
  assert.match(stale.log, /started before the deploy request/);
});

test('both Compose files mount the job records read-only, may create the directory empty, and point the bot at it', async () => {
  for (const name of ['compose.yaml', 'compose.disk.yaml']) {
    const service = parse(await read(name)).services.optiplex;
    const jobs = service.volumes.filter((volume) => volume.target === '/host-jobs');
    assert.equal(jobs.length, 1, `${name}: one job mount`);
    const [bind] = jobs;
    assert.equal(bind.type, 'bind');
    assert.equal(bind.source, '${JOBS_HOST_PATH:-/var/lib/optimon-jobs}');
    assert.equal(bind.read_only, true, `${name}: the monitor never writes job records`);
    // An empty directory only means "no jobs"; unlike a host reading it can never mislead, so a
    // host without the directory still deploys.
    assert.equal(bind.bind?.create_host_path, true, name);
    assert.equal(service.environment.JOBS_PATH, '/host-jobs', name);
    assert.equal(
      parse(await read(name)).services.dashboard.volumes.some(
        (volume) => volume.target === '/host-jobs',
      ),
      false,
      `${name}: the public dashboard container does not see job records`,
    );
  }
  assert.match(
    await read('Dockerfile'),
    /mkdir -p \/host-jobs/,
    'mount point in the read-only image',
  );
});

test('each public image copies every module its entry points import, and the dashboard not the job reader', async () => {
  const dockerfile = await read('Dockerfile');
  const stage = (name) =>
    new RegExp(`FROM \\S+ AS ${name}\\n([\\s\\S]*?)(?=\\nFROM |$)`).exec(dockerfile)[1];
  const copied = (name) =>
    new Set([...stage(name).matchAll(/\/app\/dist\/([\w-]+\.js)/g)].map((m) => m[1]));
  const entries = (name) => [...stage(name).matchAll(/"dist\/([\w-]+\.js)"/g)].map((m) => m[1]);
  // Follows the relative imports of the built files, as Node will when the image starts.
  async function closure(file, seen = new Set()) {
    if (seen.has(file)) return seen;
    seen.add(file);
    const text = await readFile(new URL(`../dist/${file}`, import.meta.url), 'utf8');
    for (const [, dependency] of text.matchAll(
      /(?:\bfrom|\bimport\s*\(?)\s*['"]\.\/([\w-]+\.js)['"]/g,
    ))
      await closure(dependency, seen);
    return seen;
  }
  for (const name of ['dashboard', 'fallback']) {
    const have = copied(name);
    assert.ok(entries(name).length >= 2, `${name}: an entry point and its healthcheck`);
    for (const entry of entries(name))
      for (const file of await closure(entry))
        assert.ok(have.has(file), `the ${name} image lacks dist/${file}, which ${entry} imports`);
  }
  assert.ok(!copied('dashboard').has('jobs.js'), 'the public image does not carry the job reader');
});
