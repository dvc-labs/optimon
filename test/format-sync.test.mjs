import test from 'node:test';
import assert from 'node:assert/strict';
import * as discord from '../dist/format.js';
import * as dashboard from '../web/chart-model.js';
import { SHARED_FORMATS } from './format-fixtures.mjs';

// One table, two implementations: Discord and the dashboard must print the same text for the
// same reading. The expected outputs are the dashboard's own (see format-fixtures.mjs).

const call = (name, args) => `${name}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`;

for (const [name, cases] of Object.entries(SHARED_FORMATS)) {
  test(`Discord ${name} prints what the dashboard prints`, () => {
    for (const [args, expected] of cases)
      assert.equal(discord[name](...args), expected, call(name, args));
  });

  test(`the dashboard ${name} prints the shared fixtures`, (t) => {
    // A formatter the dashboard does not export is reported as skipped, never as passing.
    if (typeof dashboard[name] !== 'function') {
      t.skip(`web/chart-model.js does not export ${name}`);
      return;
    }
    for (const [args, expected] of cases)
      assert.equal(dashboard[name](...args), expected, call(name, args));
  });
}

test('Discord and the dashboard name the coverage bands with the same words, in the same order', () => {
  assert.deepEqual(
    discord.COVERAGE_LEVELS.map((entry) => [...entry]),
    dashboard.COVERAGE_LEVELS.map((entry) => [...entry]),
  );
  assert.deepEqual(
    discord.COVERAGE_LEVELS.map(([level]) => level),
    ['full', 'most', 'some', 'none', 'unknown'],
  );
});
