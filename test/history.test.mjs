import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_STALL_GRAPH_MAX,
  historyGraph,
  isHistoryPoint,
  pointFromSnapshot,
} from '../dist/history.js';
import { pressure, snapshot } from './fixtures.mjs';

test('periodic snapshots become compact readings rounded to one decimal', () => {
  const data = snapshot({
    cpuPercent: 12.345,
    memory: { percent: 23.456 },
    temperatures: [{ celsius: 31.234 }, { celsius: 40.156 }],
  });
  assert.deepEqual(pointFromSnapshot(data), {
    at: data.capturedAt.getTime(),
    cpu: 12.3,
    memory: 23.5,
    temperature: 40.2,
    // Memory stall: some task waiting for memory, ten-second average (memory "some" avg10).
    memoryStall: 0.1,
  });
  assert.equal(data.cpuPercent, 12.345, 'thermal/live data is not modified');
  const stalled = snapshot({
    pressure: pressure({ memory: [12.34, 99, 99], memoryFull: [50, 50, 50] }),
  });
  assert.equal(pointFromSnapshot(stalled).memoryStall, 12.3);
});
test('missing metrics stay null and invalid snapshots do not reach storage', () => {
  const data = snapshot({ cpuPercent: null, memory: null, temperatures: [] });
  assert.equal(pointFromSnapshot(data).cpu, null);
  assert.equal(pointFromSnapshot(snapshot({ pressure: null })).memoryStall, null);
  const noMemory = { ...pressure(), memory: null };
  assert.equal(pointFromSnapshot(snapshot({ pressure: noMemory })).memoryStall, null);
  for (const value of [
    snapshot({ capturedAt: new Date('invalid') }),
    snapshot({ cpuPercent: Infinity }),
    snapshot({ cpuPercent: 101 }),
  ])
    assert.equal(pointFromSnapshot(value), null);
});
test('history input validates timestamps and finite metric ranges', () => {
  const valid = pointFromSnapshot(snapshot());
  assert.equal(isHistoryPoint(valid), true);
  for (const invalid of [
    null,
    {},
    { ...valid, at: -1 },
    { ...valid, at: 1.5 },
    { ...valid, cpu: NaN },
    { ...valid, memory: 101 },
    { ...valid, temperature: 151 },
    { ...valid, memoryStall: 100.1 },
    { ...valid, memoryStall: -1 },
    { ...valid, memoryStall: '1' },
  ])
    assert.equal(isHistoryPoint(invalid), false);
  // Readings from before memory stall was archived, and legacy JSON, have none at all.
  const { memoryStall, ...older } = valid;
  assert.equal(memoryStall, 0.1);
  assert.equal(isHistoryPoint(older), true);
  assert.equal(isHistoryPoint({ ...valid, memoryStall: null }), true);
});
test('fixed-scale graphs retain gaps, zero values and saturated temperatures', () => {
  assert.equal(historyGraph([null, 0, 25, 50, 100, 150, -20]), '·▁▃▅██▁');
  // Memory stall is mostly near zero: its graph runs 0-10%, and more saturates.
  assert.equal(MEMORY_STALL_GRAPH_MAX, 10);
  assert.equal(historyGraph([null, 0, 2.5, 5, 10, 40], MEMORY_STALL_GRAPH_MAX), '·▁▃▅██');
});
