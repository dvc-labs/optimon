import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseCpu,
  cpuUsage,
  parseMemory,
  parseSwap,
  parseLoad,
  parseUptime,
  readTemperatures,
  collectSnapshot,
  cpuDetails,
  parseHostState,
  parseMemoryBreakdown,
  diskFromStatfs,
  readDisk,
  parsePressure,
  readCpuSysfs,
  CPU_SYSFS_LIMIT,
} from '../dist/metrics.js';

test('CPU sampling excludes double-counted guest counters and includes iowait in idle', () => {
  const before = parseCpu('cpu  100 0 50 800 50 0 0 0 90 0\ncpu0 1 2 3 4\ncpu1 1 2 3 4\n');
  const after = parseCpu('cpu  120 0 60 860 60 0 0 0 100 0\ncpu0 1 2 3 4\ncpu1 1 2 3 4\n');
  assert.equal(before.total, 1000n);
  assert.equal(before.cores, 2);
  assert.equal(cpuUsage(before, after), 30);
  assert.equal(cpuUsage(before, before), null);
  assert.equal(cpuUsage(after, before), null);
});

test('memory usage uses MemAvailable, so reclaimable cache is not all counted as used', () => {
  const memory = parseMemory(
    'MemTotal: 8000000 kB\nMemFree: 1000000 kB\nMemAvailable: 6000000 kB\n',
  );
  assert.equal(memory.percent, 25);
  assert.equal(memory.total, 8000000 * 1024);
  assert.throws(() => parseMemory('MemTotal: 1 kB\nMemAvailable: 2 kB\n'));
  assert.throws(() => parseMemory('MemTotal: 8000000 kB\n'));
});

test('load averages and host uptime are parsed independently of bot uptime', () => {
  assert.deepEqual(parseLoad('0.05 0.10 0.20 1/250 1234'), [0.05, 0.1, 0.2]);
  assert.equal(parseUptime('86400.52 410000.00'), 86400.52);
  assert.throws(() => parseUptime(''));
  assert.throws(() => parseLoad('bad data'));
});

test('coretemp sensors convert millidegrees and tolerate missing labels and invalid readings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'optiplex-sensors-'));
  try {
    const cpu = join(root, 'hwmon3');
    const other = join(root, 'hwmon4');
    await mkdir(cpu);
    await mkdir(other);
    await Promise.all([
      writeFile(join(cpu, 'name'), 'coretemp\n'),
      writeFile(join(cpu, 'temp1_input'), '31000\n'),
      writeFile(join(cpu, 'temp1_label'), 'Package id 0\n'),
      writeFile(join(cpu, 'temp2_input'), '27500\n'),
      writeFile(join(cpu, 'temp3_input'), 'not a temperature\n'),
      writeFile(join(cpu, 'temp4_input'), '999999999\n'),
      writeFile(join(other, 'name'), 'not-coretemp\n'),
      writeFile(join(other, 'temp1_input'), '99000\n'),
    ]);
    assert.deepEqual(await readTemperatures(root), [
      { label: 'Package id 0', celsius: 31 },
      { label: 'temp2', celsius: 27.5 },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('missing host mounts produce explicit unavailable metrics, never container fallbacks', async () => {
  const snapshot = await collectSnapshot(
    '/does-not-exist/proc',
    '/does-not-exist/hwmon',
    null,
    '/does-not-exist/cpu',
  );
  assert.equal(snapshot.memory, null);
  assert.equal(snapshot.hostUptime, null);
  assert.equal(snapshot.cpuPercent, null);
  assert.equal(snapshot.load, null);
  assert.equal(snapshot.swap, null);
  assert.equal(snapshot.pressure, null);
  assert.equal(snapshot.cpuClock, null);
  assert.equal(snapshot.throttle, null);
  assert.equal(snapshot.unavailable.length, 13);
  for (const name of [
    'CPU pressure',
    'Memory pressure',
    'I/O pressure',
    'CPU clock',
    'Thermal throttle counters',
  ])
    assert.ok(snapshot.unavailable.includes(name), name);
  assert.ok(snapshot.botUptime >= 0);
  // A collector without a CPU tree configured reads none and reports none missing.
  const without = await collectSnapshot('/does-not-exist/proc', '/does-not-exist/hwmon');
  assert.equal(without.cpuClock, null);
  assert.equal(without.unavailable.length, 11);
});

/**
 * A /sys/devices/system/cpu tree: { cpu0: { 'cpufreq/scaling_cur_freq': '2573000', ... } }. As in
 * sysfs, cpuN/cpufreq is a link to cpufreq/policyN at the top of the tree.
 */
async function cpuTree(root, cpus) {
  await mkdir(join(root, 'vulnerabilities'), { recursive: true });
  await writeFile(join(root, 'vulnerabilities', 'meltdown'), 'Not affected\n');
  for (const [cpu, files] of Object.entries(cpus)) {
    const policy = join(root, 'cpufreq', `policy${cpu.slice(3)}`);
    await mkdir(policy, { recursive: true });
    await mkdir(join(root, cpu, 'topology'), { recursive: true });
    await mkdir(join(root, cpu, 'thermal_throttle'), { recursive: true });
    await symlink(`../cpufreq/policy${cpu.slice(3)}`, join(root, cpu, 'cpufreq'));
    for (const [file, value] of Object.entries(files))
      await writeFile(join(root, cpu, file), `${value}\n`);
  }
}
const freq = (cur, min = 800000, max = 3300000) => ({
  'cpufreq/scaling_cur_freq': cur,
  'cpufreq/cpuinfo_min_freq': min,
  'cpufreq/cpuinfo_max_freq': max,
});
const topology = (packageId, coreId) => ({
  'topology/physical_package_id': packageId,
  'topology/core_id': coreId,
});
const counters = (core, coreMs, pkg, packageMs) => ({
  'thermal_throttle/core_throttle_count': core,
  ...(coreMs === undefined ? {} : { 'thermal_throttle/core_throttle_total_time_ms': coreMs }),
  ...(pkg === undefined ? {} : { 'thermal_throttle/package_throttle_count': pkg }),
  ...(packageMs === undefined
    ? {}
    : { 'thermal_throttle/package_throttle_total_time_ms': packageMs }),
});

test('the CPU tree gives each online CPU its clock and core, and counts throttling per core and package', async () => {
  const root = await mkdtemp(join(tmpdir(), 'optimon-cpu-'));
  try {
    await cpuTree(root, {
      cpu0: { ...freq(2573000), ...topology(0, 0), ...counters(2, 40, 1, 15) },
      // A hyper-thread of core 0: the same core events, counted once. Its clock is garbled.
      cpu1: { online: 1, ...freq('fast'), ...topology(0, 0), ...counters(2, 40, 1, 15) },
      // Offline CPUs are skipped, whatever their files say.
      cpu2: { online: 0, ...freq(9000000), ...topology(0, 4), ...counters(99, 99, 99, 99) },
      // Ids sort as numbers, and a missing time file is unknown rather than zero.
      cpu10: { online: 1, ...freq(800000), ...topology(0, 1), ...counters(5, undefined, 1) },
    });
    const { clock, throttle } = await readCpuSysfs(root);
    assert.deepEqual(clock, {
      perCpu: [
        { id: 0, packageId: 0, coreId: 0, mhz: 2573 },
        { id: 1, packageId: 0, coreId: 0, mhz: null },
        { id: 10, packageId: 0, coreId: 1, mhz: 800 },
      ],
      averageMhz: 1687,
      minMhz: 800,
      maxMhz: 3300,
    });
    assert.deepEqual(throttle, {
      coreEvents: 7,
      packageEvents: 1,
      coreMs: 40,
      packageMs: 15,
      counters: { 'core 0/0': 2, 'package 0': 1, 'core 0/1': 5 },
      recent: null,
    });
    // collectSnapshot reports both, and nothing missing from this tree.
    const snapshot = await collectSnapshot(
      join(root, 'no-proc'),
      join(root, 'no-hwmon'),
      null,
      root,
    );
    assert.deepEqual(snapshot.cpuClock, clock);
    assert.deepEqual(snapshot.throttle, throttle);
    assert.ok(!snapshot.unavailable.includes('CPU clock'));
    assert.ok(!snapshot.unavailable.includes('Thermal throttle counters'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a CPU tree without a clock or throttle counters reports them unavailable, never zero', async () => {
  const root = await mkdtemp(join(tmpdir(), 'optimon-cpu-vm-'));
  try {
    // A virtual machine: topology, but no cpufreq and no thermal_throttle files.
    await cpuTree(root, { cpu0: topology(0, 0), cpu1: topology(0, 1) });
    const vm = await collectSnapshot(join(root, 'no-proc'), join(root, 'no-hwmon'), null, root);
    assert.deepEqual(vm.cpuClock, {
      perCpu: [
        { id: 0, packageId: 0, coreId: 0, mhz: null },
        { id: 1, packageId: 0, coreId: 1, mhz: null },
      ],
      averageMhz: null,
      minMhz: null,
      maxMhz: null,
    });
    assert.equal(vm.throttle, null);
    assert.ok(vm.unavailable.includes('CPU clock'));
    assert.ok(vm.unavailable.includes('Thermal throttle counters'));
    // The image's empty placeholder, where no tree was bound, is no reading at all.
    const empty = join(root, 'placeholder');
    await mkdir(empty);
    await assert.rejects(readCpuSysfs(empty), /No online CPUs/);
    const unbound = await collectSnapshot(
      join(root, 'no-proc'),
      join(root, 'no-hwmon'),
      null,
      empty,
    );
    assert.equal(unbound.cpuClock, null);
    assert.equal(unbound.throttle, null);
    assert.ok(unbound.unavailable.includes('CPU clock'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('garbled CPU files are unknown, an inverted hardware range is dropped and older CPUs have no package counter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'optimon-cpu-bad-'));
  try {
    await cpuTree(root, {
      cpu0: { ...freq(0, 3300000, 800000), ...topology('x', -1), ...counters(3) },
      cpu1: {
        ...freq(-5, 3300000, 800000),
        ...topology(0, 1),
        'thermal_throttle/core_throttle_count': 'lots',
      },
      cpu2: {
        ...freq('99999999999999999', 3300000, 800000),
        ...topology(0, 2),
        ...counters(1, 10),
      },
      // Surrounding white space is fine; a value above 100 GHz is not a clock.
      cpu3: { ...freq(100000001, 3300000, 800000), ...topology(0, 3), ...counters(' 4') },
    });
    const { clock, throttle } = await readCpuSysfs(root);
    assert.deepEqual(
      clock.perCpu.map((cpu) => cpu.mhz),
      [null, null, null, null],
    );
    assert.equal(clock.averageMhz, null);
    assert.equal(clock.minMhz, null, 'a minimum above the maximum is no range');
    assert.equal(clock.maxMhz, null);
    assert.deepEqual(clock.perCpu[0], { id: 0, packageId: null, coreId: null, mhz: null });
    // Without a package counter there are no package events: not zero, unknown.
    assert.equal(throttle.packageEvents, null);
    assert.equal(throttle.packageMs, null);
    assert.equal(throttle.coreEvents, 3 + 1 + 4);
    assert.equal(throttle.coreMs, 10);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the CPU tree is read for at most 128 logical CPUs, in numeric order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'optimon-cpu-many-'));
  try {
    await cpuTree(
      root,
      Object.fromEntries(
        Array.from({ length: CPU_SYSFS_LIMIT + 2 }, (_, id) => [
          `cpu${id}`,
          { ...freq(1000000 + id * 1000), ...topology(0, id) },
        ]),
      ),
    );
    await mkdir(join(root, 'cpu4096'));
    const { clock } = await readCpuSysfs(root);
    assert.equal(CPU_SYSFS_LIMIT, 128);
    assert.equal(clock.perCpu.length, 128);
    assert.deepEqual(
      clock.perCpu.slice(0, 3).map((cpu) => cpu.id),
      [0, 1, 2],
    );
    assert.equal(clock.perCpu.at(-1).id, 127);
    assert.equal(clock.perCpu.at(-1).mhz, 1127);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const PSI = {
  cpu: 'some avg10=1.25 avg60=2.50 avg300=2.75 total=3300000000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
  memory:
    'some avg10=0.00 avg60=0.05 avg300=0.01 total=500000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=480000\n',
  io: 'some avg10=12.50 avg60=100.00 avg300=0.38 total=170000000\nfull avg10=0.00 avg60=7.21 avg300=0.35 total=160000000\n',
};

test('pressure stall lines are parsed whole: percentages, an optional full line, no totals kept', () => {
  assert.deepEqual(parsePressure(PSI.io), {
    some: { avg10: 12.5, avg60: 100, avg300: 0.38 },
    full: { avg10: 0, avg60: 7.21, avg300: 0.35 },
  });
  // Kernels before 5.13 print no full line for the CPU.
  assert.deepEqual(parsePressure('some avg10=0.10 avg60=0.20 avg300=0.30 total=12\n'), {
    some: { avg10: 0.1, avg60: 0.2, avg300: 0.3 },
    full: null,
  });
  for (const bad of [
    '',
    'full avg10=0.00 avg60=0.00 avg300=0.00 total=0',
    'some avg10=100.01 avg60=0.00 avg300=0.00 total=0',
    'some avg10=-1.00 avg60=0.00 avg300=0.00 total=0',
    'some avg10=1.00 avg60=0.00 avg300=0.00 total=-5',
    'some avg10=1 avg60=0.00 avg300=0.00 total=0',
    'some avg10=1.00 avg60=0.00 total=0',
    'some avg10=1.00 avg60=0.00 avg300=0.00 total=99999999999999999999',
    'some avg10=1.00 avg60=0.00 avg300=0.00 total=0 extra=1',
    'some avg10=1.00 avg60=0.00 avg300=0.00 total=0\nsome avg10=1.00 avg60=0.00 avg300=0.00 total=0',
    'some avg10=1.00 avg60=0.00 avg300=0.00 total=0\ngarbage',
  ])
    assert.throws(() => parsePressure(bad), /Invalid pressure stall/, JSON.stringify(bad));
});

test('pressure stall comes from the three host files; CPU "full" and missing files are never invented', async () => {
  const root = await mkdtemp(join(tmpdir(), 'optimon-pressure-'));
  try {
    await mkdir(join(root, 'pressure'));
    await writeFile(join(root, 'pressure', 'cpu'), PSI.cpu);
    await writeFile(join(root, 'pressure', 'memory'), PSI.memory);
    const partial = await collectSnapshot(root, join(root, 'no-hwmon'));
    assert.deepEqual(partial.pressure, {
      cpu: { some: { avg10: 1.25, avg60: 2.5, avg300: 2.75 }, full: null },
      memory: {
        some: { avg10: 0, avg60: 0.05, avg300: 0.01 },
        full: { avg10: 0, avg60: 0, avg300: 0 },
      },
      io: null,
    });
    assert.ok(partial.unavailable.includes('I/O pressure'));
    assert.ok(!partial.unavailable.includes('Memory pressure'));
    await writeFile(join(root, 'pressure', 'io'), 'not a pressure file\n');
    const garbled = await collectSnapshot(root, join(root, 'no-hwmon'));
    assert.equal(garbled.pressure.io, null);
    assert.ok(garbled.unavailable.includes('I/O pressure'));
    await writeFile(join(root, 'pressure', 'io'), PSI.io);
    const full = await collectSnapshot(root, join(root, 'no-hwmon'));
    assert.equal(full.pressure.io.full.avg60, 7.21);
    assert.ok(!full.unavailable.some((name) => name.endsWith('pressure')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('swap reports usage and handles hosts with no configured swap', () => {
  const swap = parseSwap('SwapTotal: 4194304 kB\nSwapFree: 3145728 kB\n');
  assert.equal(swap.total, 4 * 1024 ** 3);
  assert.equal(swap.used, 1024 ** 3);
  assert.equal(swap.percent, 25);
  assert.deepEqual(parseSwap('SwapTotal: 0 kB\nSwapFree: 0 kB'), {
    total: 0,
    free: 0,
    used: 0,
    percent: 0,
  });
  assert.throws(() => parseSwap('SwapTotal: 1 kB\nSwapFree: 2 kB'));
  assert.throws(() => parseSwap('SwapTotal: 1 kB'));
});

test('per-core samples, iowait and steal use the same one-second counter deltas', () => {
  const before = parseCpu(
    'cpu 100 0 50 800 50 0 0 0\ncpu0 50 0 25 400 25 0 0 0\ncpu1 50 0 25 400 25 0 0 0\n',
  );
  const after = parseCpu(
    'cpu 120 0 60 860 55 0 0 5\ncpu0 60 0 30 430 25 0 0 5\ncpu1 60 0 30 430 30 0 0 0\n',
  );
  assert.deepEqual(cpuDetails(before, after), {
    iowaitPercent: 5,
    stealPercent: 5,
    perCore: [
      { id: 0, percent: 40 },
      { id: 1, percent: 30 },
    ],
  });
  const decreased = { ...after, iowait: 1n };
  assert.equal(cpuDetails(before, decreased).iowaitPercent, null);
  const hotplugged = parseCpu('cpu 120 0 60 860 55 0 0 5\ncpu2 1 0 1 100 0 0 0 0\n');
  assert.equal(cpuDetails(before, hotplugged).perCore[0].percent, null);
});

test('boot time and runnable tasks are host counters, not an invented boot count', () => {
  assert.deepEqual(parseHostState('btime 1793000000\nprocs_running 2\n'), {
    bootTime: 1793000000000,
    runnableTasks: 2,
  });
  assert.deepEqual(parseHostState('btime nope\nprocs_running -1\n'), {
    bootTime: null,
    runnableTasks: null,
  });
  assert.equal(parseMemoryBreakdown('MemFree: 10 kB\nSReclaimable: 20 kB\n').free, 10240);
  assert.equal(
    parseMemoryBreakdown('MemFree: 10 kB\nSReclaimable: 20 kB\n').reclaimableSlab,
    20480,
  );
  assert.equal(parseMemoryBreakdown('').slab, null);
});

test('disk percentages account for reserved blocks and reject impossible counters', () => {
  const disk = diskFromStatfs({ bsize: 4096n, blocks: 100n, bfree: 20n, bavail: 10n });
  assert.equal(disk.total, 409600);
  assert.equal(disk.used, 327680);
  assert.equal(disk.available, 40960);
  assert.ok(Math.abs(disk.percent - 88.88888888888889) < 0.0001);
  assert.throws(() => diskFromStatfs({ bsize: 4096n, blocks: 100n, bfree: 20n, bavail: 21n }));
});

test('an ordinary empty directory is refused instead of silently reporting the container filesystem', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'optimon-not-a-mount-'));
  try {
    await assert.rejects(readDisk(directory), /dedicated disk bind mount/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
