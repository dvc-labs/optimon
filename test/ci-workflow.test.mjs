import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const workflowText = await read('.github/workflows/ci.yml');
const workflow = parse(workflowText);
const dependabot = parse(await read('.github/dependabot.yml'));
const pkg = JSON.parse(await read('package.json'));
const lock = JSON.parse(await read('package-lock.json'));
const verify = workflow.jobs.verify;

function stepNamed(job, name) {
  const step = job.steps.find((candidate) => candidate.name === name);
  assert.ok(step, `missing step "${name}"`);
  return step;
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

test('runtime advisories block CI, development advisories only warn', () => {
  const steps = verify.steps.filter((step) => /\bnpm audit\b/.test(step.run ?? ''));
  assert.equal(steps.length, 2);
  const [blocking, full] = steps;
  assert.equal(blocking.run.trim(), 'npm audit --omit=dev --audit-level=high');
  assert.equal(blocking['continue-on-error'], undefined);
  assert.match(full.run, /^if ! npm audit; then\n\s*echo "::warning /m);
});

test('the Worker is bundled with the locked wrangler from devDependencies', () => {
  const bundle = stepNamed(verify, 'Bundle the Worker without deploying or using credentials');
  assert.match(bundle.run, /^npx --no-install wrangler deploy --dry-run /);
  assert.doesNotMatch(workflowText, /wrangler@/);
  assert.ok(pkg.devDependencies.wrangler, 'wrangler must be a devDependency');
  assert.ok(lock.packages['node_modules/wrangler'].dev);
  assert.equal(Object.hasOwn(pkg.dependencies, 'wrangler'), false);
});

test('zizmor lints the workflows and Dependabot configuration from a pinned release', () => {
  const step = stepNamed(verify, 'Lint the workflows and Dependabot configuration with zizmor');
  assert.match(step.run, /^pipx run --spec zizmor==\d+\.\d+\.\d+ zizmor .* \.github$/);
  assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
});

test('Dependabot groups every ecosystem and waits out a cooldown', () => {
  const ecosystems = dependabot.updates.map((update) => update['package-ecosystem']).sort();
  assert.deepEqual(ecosystems, ['docker', 'github-actions', 'npm']);
  for (const update of dependabot.updates) {
    const name = update['package-ecosystem'];
    assert.ok(update.cooldown['default-days'] >= 7, `${name} needs a cooldown of at least a week`);
    assert.ok(Object.keys(update.groups ?? {}).length >= 1, `${name} needs a group`);
    for (const group of Object.keys(update.groups)) assert.ok(group.startsWith(name), group);
  }
  const npm = dependabot.updates.find((update) => update['package-ecosystem'] === 'npm');
  const types = Object.values(npm.groups).map((group) => group['dependency-type']);
  assert.deepEqual(types.sort(), ['development', 'production']);
  // Majors stay separate pull requests, so each gets its own review.
  for (const group of Object.values(npm.groups))
    assert.deepEqual(group['update-types'].sort(), ['minor', 'patch']);
});

test('the dashboard container fixture uses the package version, not a stale literal', () => {
  const step = stepNamed(
    verify,
    'Verify HTTPS and public isolation in a restricted dashboard container',
  );
  assert.doesNotMatch(workflowText, /version: ["']\d+\.\d+\.\d+["']/);
  assert.match(step.run, /JSON\.parse\(readFileSync\("package\.json", "utf8"\)\)/);
});
