import { opendir, readFile, readdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

interface CpuTicks {
  total: bigint;
  idle: bigint;
  iowait: bigint;
  steal: bigint;
}
export interface CpuCounters extends CpuTicks {
  cores: number;
  perCore: { id: number; ticks: CpuTicks }[];
}
export interface CpuDetails {
  iowaitPercent: number | null;
  stealPercent: number | null;
  perCore: { id: number; percent: number | null }[];
}
export interface MemoryBreakdown {
  free: number | null;
  cached: number | null;
  buffers: number | null;
  slab: number | null;
  reclaimableSlab: number | null;
  unreclaimableSlab: number | null;
  kernelStack: number | null;
  pageTables: number | null;
}
export interface Memory {
  total: number;
  available: number;
  used: number;
  percent: number;
}
export interface Swap {
  total: number;
  free: number;
  used: number;
  percent: number;
}
export interface Temperature {
  label: string;
  celsius: number;
}
/** Pressure stall averages: the share of time (0-100%) over the last 10, 60 and 300 seconds. */
export interface PressureAverages {
  avg10: number;
  avg60: number;
  avg300: number;
}
/**
 * One /proc/pressure file. `some`: at least one task waited for the resource. `full`: every
 * non-idle task waited at once; null when the kernel has no such line or it means nothing.
 */
export interface Pressure {
  some: PressureAverages;
  full: PressureAverages | null;
}
export interface PressureSet {
  cpu: Pressure | null;
  memory: Pressure | null;
  io: Pressure | null;
}
/** One logical CPU from /sys/devices/system/cpu: its place in the topology and its clock. */
export interface CpuClockReading {
  id: number;
  /** topology/physical_package_id and topology/core_id; null when the kernel has no topology. */
  packageId: number | null;
  coreId: number | null;
  /** cpufreq/scaling_cur_freq in MHz: the kernel's recent estimate, not a boost promise. */
  mhz: number | null;
}
export interface CpuClock {
  /** Online logical CPUs in id order, at most 128. */
  perCpu: CpuClockReading[];
  /** The mean of the per-CPU clocks that could be read; null when none could. */
  averageMhz: number | null;
  /** The hardware range (cpuinfo_min_freq and cpuinfo_max_freq) across these CPUs. */
  minMhz: number | null;
  maxMhz: number | null;
}
/** Throttle events counted by the monitor itself, over the last hour or since it started. */
export interface ThrottleRecent {
  coreEvents: number;
  /** Null when the kernel has no package counter (CPUs without package thermal status). */
  packageEvents: number | null;
  /** How far back the count reaches: 60, or less when the monitor has run for less. */
  minutes: number;
}
/**
 * The kernel's thermal throttle counters since boot (thermal_throttle/). Hyper-threads of one
 * core report the same core events, so each physical core counts once; each package counts
 * once too. Package events can also come from the board (PROCHOT), not only heat.
 */
export interface ThrottleCounters {
  coreEvents: number;
  /** Null when the kernel has no package counter (CPUs without package thermal status). */
  packageEvents: number | null;
  /** Time spent throttled since boot; null when the kernel does not report it. */
  coreMs: number | null;
  packageMs: number | null;
  /**
   * The event counters behind the sums, by physical core and by package. Private: the monitor
   * compares them between readings, so a CPU going offline cannot pass for new events.
   */
  counters: Record<string, number>;
  /** Filled in by the monitor (see ThrottleWatch); null until it has read the counters. */
  recent: ThrottleRecent | null;
}
export interface Snapshot {
  capturedAt: Date;
  hostUptime: number | null;
  botUptime: number;
  cpuPercent: number | null;
  cores: number | null;
  memory: Memory | null;
  swap: Swap | null;
  load: number[] | null;
  temperatures: Temperature[];
  unavailable: string[];
  bootTime: number | null;
  runnableTasks: number | null;
  cpuDetails: CpuDetails | null;
  memoryBreakdown: MemoryBreakdown | null;
  disk: Memory | null;
  /** Pressure stall information (PSI); null when none of the three files could be read. */
  pressure: PressureSet | null;
  /** Per-CPU clock and topology; null when the CPU sysfs tree has no online CPU to read. */
  cpuClock: CpuClock | null;
  /** Thermal throttle counters; null when the kernel reports none (VMs, other CPUs). */
  throttle: ThrottleCounters | null;
}

function cpuTicks(line: string | undefined): CpuTicks {
  const values = line?.trim().split(/\s+/).slice(1, 9);
  if (!values || values.length !== 8 || values.some((value) => !/^\d+$/.test(value))) {
    throw new Error('Invalid CPU counters.');
  }
  const counters = values.map((value) => BigInt(value));
  // guest and guest_nice are already included in user and nice: never add them again.
  return {
    total: counters.reduce((sum, value) => sum + value, 0n),
    idle: counters[3]! + counters[4]!,
    iowait: counters[4]!,
    steal: counters[7]!,
  };
}

export function parseCpu(text: string): CpuCounters {
  const lines = text.split('\n');
  const perCore: CpuCounters['perCore'] = [];
  const coreLines = lines.filter((value) => /^cpu\d+\s/.test(value));
  for (const line of coreLines.slice(0, 128)) {
    try {
      const id = Number(/^cpu(\d+)/.exec(line)![1]);
      if (id <= 4095) perCore.push({ id, ticks: cpuTicks(line) });
    } catch {
      // An absent/partial per-core row need not hide the aggregate reading.
    }
  }
  return {
    ...cpuTicks(lines.find((value) => /^cpu\s/.test(value))),
    cores: coreLines.length,
    perCore,
  };
}

export function cpuUsage(before: CpuTicks, after: CpuTicks): number | null {
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  if (total <= 0n || idle < 0n || idle > total) return null;
  return Math.max(0, Math.min(100, (Number(total - idle) / Number(total)) * 100));
}

export function cpuDetails(before: CpuCounters, after: CpuCounters): CpuDetails {
  const total = after.total - before.total;
  const fraction = (key: 'iowait' | 'steal'): number | null => {
    const delta = after[key] - before[key];
    // Linux documents that iowait can decrease. Such a delta is unknown, not a made-up zero.
    return total <= 0n || delta < 0n || delta > total
      ? null
      : (Number(delta) / Number(total)) * 100;
  };
  return {
    iowaitPercent: fraction('iowait'),
    stealPercent: fraction('steal'),
    perCore: after.perCore.map((core) => {
      const previous = before.perCore.find((value) => value.id === core.id);
      return { id: core.id, percent: previous ? cpuUsage(previous.ticks, core.ticks) : null };
    }),
  };
}

export function parseHostState(text: string): {
  bootTime: number | null;
  runnableTasks: number | null;
} {
  const counter = (name: string): number | null => {
    const match = new RegExp(`^${name} (\\d+)$`, 'm').exec(text);
    const value = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const boot = counter('btime');
  return {
    bootTime: boot === null || !Number.isSafeInteger(boot * 1000) ? null : boot * 1000,
    runnableTasks: counter('procs_running'),
  };
}

export function parseMemoryBreakdown(text: string): MemoryBreakdown {
  const value = (name: string): number | null => {
    const match = new RegExp(`^${name}:\\s+(\\d+)\\s+kB$`, 'm').exec(text);
    const bytes = match ? Number(match[1]) * 1024 : NaN;
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  };
  return {
    free: value('MemFree'),
    cached: value('Cached'),
    buffers: value('Buffers'),
    slab: value('Slab'),
    reclaimableSlab: value('SReclaimable'),
    unreclaimableSlab: value('SUnreclaim'),
    kernelStack: value('KernelStack'),
    pageTables: value('PageTables'),
  };
}

export function diskFromStatfs(value: {
  bsize: bigint;
  blocks: bigint;
  bfree: bigint;
  bavail: bigint;
}): Memory {
  const { bsize, blocks, bfree, bavail } = value;
  if (
    bsize <= 0n ||
    blocks <= 0n ||
    bfree < 0n ||
    bfree > blocks ||
    bavail < 0n ||
    bavail > bfree ||
    blocks * bsize > BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw new Error('Invalid disk counters.');
  const total = Number(blocks * bsize);
  const used = Number((blocks - bfree) * bsize);
  const available = Number(bavail * bsize);
  // Like df: exclude filesystem blocks reserved for root from the usable denominator.
  return {
    total,
    used,
    available,
    percent: used + available ? (used / (used + available)) * 100 : 100,
  };
}

export async function readDisk(path: string): Promise<Memory> {
  const target = resolve(path);
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  const mounted = mounts.split('\n').some((line) => {
    const mount = line
      .split(' ')[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    return mount === target && line.split(' ')[5]?.split(',').includes('ro');
  });
  if (!mounted)
    throw new Error('An empty, dedicated disk bind mount with read-only access is required.');
  const directory = await opendir(target);
  try {
    if (await directory.read()) throw new Error('An empty, dedicated disk bind mount is required.');
  } finally {
    await directory.close();
  }
  return diskFromStatfs(await statfs(target, { bigint: true }));
}

export function parseMemory(text: string): Memory {
  const values = new Map<string, number>();
  for (const line of text.split('\n')) {
    const match = /^(MemTotal|MemAvailable):\s+(\d+)\s+kB$/.exec(line.trim());
    if (match) values.set(match[1]!, Number(match[2]) * 1024);
  }
  const total = values.get('MemTotal');
  const available = values.get('MemAvailable');
  if (total === undefined || available === undefined || total <= 0 || available > total) {
    throw new Error('Invalid memory counters.');
  }
  const used = total - available;
  return { total, available, used, percent: (used / total) * 100 };
}

export function parseSwap(text: string): Swap {
  const values = new Map<string, number>();
  for (const line of text.split('\n')) {
    const match = /^(SwapTotal|SwapFree):\s+(\d+)\s+kB$/.exec(line.trim());
    if (match) values.set(match[1]!, Number(match[2]) * 1024);
  }
  const total = values.get('SwapTotal');
  const free = values.get('SwapFree');
  if (
    total === undefined ||
    free === undefined ||
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(free) ||
    free > total
  )
    throw new Error('Invalid swap counters.');
  const used = total - free;
  return { total, free, used, percent: total === 0 ? 0 : (used / total) * 100 };
}

const PRESSURE_LINE =
  /^(some|full) avg10=(\d{1,3}\.\d{2}) avg60=(\d{1,3}\.\d{2}) avg300=(\d{1,3}\.\d{2}) total=(\d+)$/;

/**
 * A /proc/pressure/{cpu,memory,io} file. Each line is checked whole; the averages must be
 * percentages and the microsecond total a whole number. The total itself is not kept: it only
 * counts up since boot. A `some` line is required, `full` is optional (CPU lacks it before Linux
 * 5.13).
 */
export function parsePressure(text: string): Pressure {
  const lines = new Map<string, PressureAverages>();
  for (const line of text.trim().split('\n')) {
    const match = PRESSURE_LINE.exec(line.trim());
    const values = match ? [match[2], match[3], match[4]].map(Number) : [];
    if (
      !match ||
      lines.has(match[1]!) ||
      values.some((value) => !(value >= 0 && value <= 100)) ||
      !Number.isSafeInteger(Number(match[5]))
    )
      throw new Error('Invalid pressure stall counters.');
    lines.set(match[1]!, { avg10: values[0]!, avg60: values[1]!, avg300: values[2]! });
  }
  const some = lines.get('some');
  if (!some) throw new Error('Invalid pressure stall counters.');
  return { some, full: lines.get('full') ?? null };
}

/** At most this many logical CPUs are read, as /proc/stat per-core rows are bounded. */
export const CPU_SYSFS_LIMIT = 128;
/** A clock outside 1 MHz–100 GHz is a garbled file, not a reading. */
const MAX_KHZ = 100_000_000;

/** One whole, non-negative number from a sysfs file; null when it is missing or garbled. */
async function sysfsNumber(path: string): Promise<number | null> {
  try {
    const text = (await readFile(path, 'utf8')).trim();
    const value = /^\d{1,16}$/.test(text) ? Number(text) : NaN;
    return Number.isSafeInteger(value) ? value : null;
  } catch {
    return null;
  }
}
const mhz = (khz: number | null): number | null =>
  khz !== null && khz > 0 && khz <= MAX_KHZ ? Math.round(khz / 1000) : null;
const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

/**
 * Per-CPU clock and topology, and the thermal throttle counters, from a read-only bind of the
 * host's /sys/devices/system/cpu. Only these files are opened, for each online cpuN: cpufreq/
 * scaling_cur_freq, cpuinfo_min_freq and cpuinfo_max_freq; topology/core_id and
 * physical_package_id; thermal_throttle/{core,package}_throttle_count and _total_time_ms; and
 * `online` to skip offline CPUs. A missing or garbled file is null, never zero: a VM, another CPU
 * or an older kernel lacks some of them. Throws when the tree holds no online CPU at all, which
 * is what an unbound, empty placeholder looks like.
 */
export async function readCpuSysfs(
  root: string,
): Promise<{ clock: CpuClock; throttle: ThrottleCounters | null }> {
  const ids = (await readdir(root))
    .filter((name) => /^cpu\d{1,4}$/.test(name))
    .map((name) => Number(name.slice(3)))
    .filter((id) => id <= 4095)
    .sort((a, b) => a - b)
    .slice(0, CPU_SYSFS_LIMIT);
  const cpus = (
    await Promise.all(
      ids.map(async (id) => {
        const file = (...path: string[]) => sysfsNumber(join(root, `cpu${id}`, ...path));
        // cpu0 usually has no "online" file: it cannot be taken offline.
        if ((await file('online')) === 0) return null;
        const [cur, min, max, packageId, coreId, core, coreMs, pkg, packageMs] = await Promise.all([
          file('cpufreq', 'scaling_cur_freq'),
          file('cpufreq', 'cpuinfo_min_freq'),
          file('cpufreq', 'cpuinfo_max_freq'),
          file('topology', 'physical_package_id'),
          file('topology', 'core_id'),
          file('thermal_throttle', 'core_throttle_count'),
          file('thermal_throttle', 'core_throttle_total_time_ms'),
          file('thermal_throttle', 'package_throttle_count'),
          file('thermal_throttle', 'package_throttle_total_time_ms'),
        ]);
        return { id, cur, min, max, packageId, coreId, core, coreMs, pkg, packageMs };
      }),
    )
  ).filter((cpu) => cpu !== null);
  if (!cpus.length) throw new Error('No online CPUs in the CPU sysfs tree.');
  const perCpu = cpus.map(({ id, packageId, coreId, cur }) => ({
    id,
    packageId,
    coreId,
    mhz: mhz(cur),
  }));
  const clocks = perCpu.map((cpu) => cpu.mhz).filter((value) => value !== null);
  const mins = cpus.map((cpu) => mhz(cpu.min)).filter((value) => value !== null);
  const maxes = cpus.map((cpu) => mhz(cpu.max)).filter((value) => value !== null);
  const minMhz = mins.length ? Math.min(...mins) : null;
  const maxMhz = maxes.length ? Math.max(...maxes) : null;
  const range = minMhz !== null && maxMhz !== null && minMhz > maxMhz ? null : { minMhz, maxMhz };
  const clock: CpuClock = {
    perCpu,
    averageMhz: clocks.length ? Math.round(sum(clocks) / clocks.length) : null,
    minMhz: range?.minMhz ?? null,
    maxMhz: range?.maxMhz ?? null,
  };
  // Siblings of one core and CPUs of one package repeat the same events: keep the highest
  // count of each group, then add the groups up.
  const groups = new Map<string, { events: number; ms: number | null }>();
  const keep = (key: string, events: number | null, ms: number | null) => {
    if (events === null) return;
    const group = groups.get(key);
    groups.set(key, {
      events: Math.max(group?.events ?? 0, events),
      ms: ms === null ? (group?.ms ?? null) : Math.max(group?.ms ?? 0, ms),
    });
  };
  for (const cpu of cpus) {
    const pkg = cpu.packageId ?? 'unknown';
    keep(`core ${pkg}/${cpu.coreId ?? `cpu${cpu.id}`}`, cpu.core, cpu.coreMs);
    keep(`package ${pkg}`, cpu.pkg, cpu.packageMs);
  }
  const of = (kind: string) => [...groups].filter(([key]) => key.startsWith(`${kind} `));
  const cores = of('core');
  if (!cores.length) return { clock, throttle: null };
  const packages = of('package');
  const time = (list: typeof cores) =>
    list.some(([, group]) => group.ms !== null)
      ? sum(list.map(([, group]) => group.ms ?? 0))
      : null;
  return {
    clock,
    throttle: {
      coreEvents: sum(cores.map(([, group]) => group.events)),
      packageEvents: packages.length ? sum(packages.map(([, group]) => group.events)) : null,
      coreMs: time(cores),
      packageMs: packages.length ? time(packages) : null,
      counters: Object.fromEntries([...groups].map(([key, group]) => [key, group.events])),
      recent: null,
    },
  };
}

export function hottestTemperature(snapshot: Snapshot): number | null {
  return snapshot.temperatures.length
    ? Math.max(...snapshot.temperatures.map((sensor) => sensor.celsius))
    : null;
}

export function parseUptime(text: string): number {
  const value = Number(text.trim().split(/\s+/)[0]);
  if (!Number.isFinite(value) || value < 0 || text.trim() === '')
    throw new Error('Invalid uptime.');
  return value;
}

export function parseLoad(text: string): number[] {
  const values = text.trim().split(/\s+/).slice(0, 3).map(Number);
  if (values.length !== 3 || values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error('Invalid load averages.');
  }
  return values;
}

export async function readTemperatures(root: string): Promise<Temperature[]> {
  const result: Temperature[] = [];
  const directories = (await readdir(root)).filter((name) => /^hwmon\d+$/.test(name)).sort();
  for (const directory of directories) {
    const path = join(root, directory);
    if ((await readFile(join(path, 'name'), 'utf8')).trim() !== 'coretemp') continue;
    const files = (await readdir(path))
      .filter((name) => /^temp\d+_input$/.test(name))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    for (const file of files) {
      try {
        const raw = (await readFile(join(path, file), 'utf8')).trim();
        if (!/^-?\d+$/.test(raw)) continue;
        const celsius = Number(raw) / 1000;
        if (!Number.isFinite(celsius) || celsius < -30 || celsius > 150) continue;
        const fallback = file.replace('_input', '');
        const label = await readFile(join(path, file.replace('_input', '_label')), 'utf8')
          .then((value) => value.trim().slice(0, 64))
          .catch(() => fallback);
        result.push({ label, celsius });
      } catch {
        /* One unavailable sensor must not hide the other sensors. */
      }
    }
  }
  return result.slice(0, 12);
}

export async function collectSnapshot(
  procPath: string,
  sensorPath: string,
  diskPath: string | null = null,
  cpuPath: string | null = null,
): Promise<Snapshot> {
  const unavailable: string[] = [];
  async function read<T>(name: string, operation: () => Promise<T>): Promise<T | null> {
    try {
      return await operation();
    } catch {
      unavailable.push(name);
      return null;
    }
  }
  const memoryText = readFile(join(procPath, 'meminfo'), 'utf8');
  const statText = readFile(join(procPath, 'stat'), 'utf8');
  const pressure = (file: string) => async () =>
    parsePressure(await readFile(join(procPath, 'pressure', file), 'utf8'));
  // One pass over the CPU tree serves both readings; each is reported unavailable on its own.
  const cpuSysfs = cpuPath ? readCpuSysfs(cpuPath).catch(() => null) : null;
  const [
    cpu,
    memory,
    swap,
    hostUptime,
    load,
    temperatures,
    hostState,
    breakdown,
    disk,
    cpuPressure,
    memoryPressure,
    ioPressure,
    cpuClock,
    throttle,
  ] = await Promise.all([
    read('CPU usage', async () => {
      const before = parseCpu(await statText);
      await delay(1000);
      const after = parseCpu(await readFile(join(procPath, 'stat'), 'utf8'));
      const percent = cpuUsage(before, after);
      if (percent === null) throw new Error('CPU counters did not advance.');
      return { percent, cores: after.cores || null, details: cpuDetails(before, after) };
    }),
    read('Memory', async () => parseMemory(await memoryText)),
    read('Host swap', async () => parseSwap(await memoryText)),
    read('Host uptime', async () => parseUptime(await readFile(join(procPath, 'uptime'), 'utf8'))),
    read('Load averages', async () => parseLoad(await readFile(join(procPath, 'loadavg'), 'utf8'))),
    read('CPU temperatures', async () => {
      const values = await readTemperatures(sensorPath);
      if (!values.length) throw new Error('No readable coretemp sensors.');
      return values;
    }),
    read('Host boot/process counters', async () => parseHostState(await statText)),
    read('Memory breakdown', async () => parseMemoryBreakdown(await memoryText)),
    diskPath ? read('Disk space', () => readDisk(diskPath)) : Promise.resolve(null),
    // A missing file is unavailable, never replaced by the container's own view.
    read('CPU pressure', pressure('cpu')),
    read('Memory pressure', pressure('memory')),
    read('I/O pressure', pressure('io')),
    // The per-CPU topology stays useful without a clock (it maps CPUs to core sensors), but a
    // tree with no clock at all is still reported: never a made-up zero.
    cpuSysfs
      ? read('CPU clock', async () => {
          const clock = (await cpuSysfs)?.clock;
          if (!clock) throw new Error('No readable CPU sysfs tree.');
          if (clock.averageMhz === null) unavailable.push('CPU clock');
          return clock;
        })
      : Promise.resolve(null),
    cpuSysfs
      ? read('Thermal throttle counters', async () => {
          const counters = (await cpuSysfs)?.throttle;
          if (!counters) throw new Error('No readable thermal throttle counters.');
          return counters;
        })
      : Promise.resolve(null),
  ]);
  return {
    capturedAt: new Date(),
    hostUptime,
    botUptime: process.uptime(),
    cpuPercent: cpu?.percent ?? null,
    cores: cpu?.cores ?? null,
    memory,
    swap,
    load,
    temperatures: temperatures ?? [],
    unavailable,
    bootTime: hostState?.bootTime ?? null,
    runnableTasks: hostState?.runnableTasks ?? null,
    cpuDetails: cpu?.details ?? null,
    memoryBreakdown: breakdown,
    disk,
    pressure:
      cpuPressure || memoryPressure || ioPressure
        ? {
            // The kernel reports system-wide CPU "full" as zero: it has no meaning, so drop it.
            cpu: cpuPressure && { some: cpuPressure.some, full: null },
            memory: memoryPressure,
            io: ioPressure,
          }
        : null,
    cpuClock,
    throttle,
  };
}
