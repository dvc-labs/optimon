import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const workflowText = await read('.github/workflows/ci.yml');
const workflow = parse(workflowText);
const verify = workflow.jobs.verify;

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

test('every action is GitHub-owned and pinned to a full commit SHA', () => {
  const uses = [...workflowText.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/gm)];
  assert.ok(uses.length >= 2);
  for (const [, ref] of uses) assert.match(ref, /^(actions|github)\/[\w.-]+@[0-9a-f]{40}$/);
});

test('only pull request runs cancel a superseded run', () => {
  assert.equal(
    workflow.concurrency['cancel-in-progress'],
    "${{ github.event_name == 'pull_request' }}",
  );
  // A scheduled or manual run on main must not replace a queued push run, which would skip its deploy.
  assert.equal(workflow.concurrency.group, 'ci-${{ github.event_name }}-${{ github.ref }}');
});
