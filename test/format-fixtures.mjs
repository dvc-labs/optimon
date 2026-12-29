// The dashboard's own outputs for the formatters it shares with Discord, taken by running the
// dashboard's web/chart-model.js on these inputs. Discord (src/format.ts) must print the same
// text for the same input. test/format-sync.test.mjs runs this one table against both modules,
// so a formatting change on one surface fails until the other surface follows.
//
// The inputs stay where both surfaces print a value: no negative numbers (Discord prints a real
// minus sign, the dashboard has no negative readings) and no spans under a minute (Discord says
// "under a minute" or "none", the dashboard shows no span there).

const NBSP = '\u00a0';
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Formatter name → [arguments, the text the dashboard prints]. */
export const SHARED_FORMATS = {
  // One decimal; the rounded value decides whether 0 and 100 lose it. Thresholds keep it.
  formatPercent: [
    [[0], '0%'],
    [[0.04], '0%'],
    [[0.05], '0.1%'],
    [[0.06], '0.1%'],
    [[5], '5.0%'],
    [[12.34], '12.3%'],
    [[16.54], '16.5%'],
    [[85], '85.0%'],
    [[90], '90.0%'],
    [[99.94], '99.9%'],
    [[99.95], '100%'],
    [[99.96], '100%'],
    [[100], '100%'],
  ],
  // Always one decimal, thresholds included.
  formatTemperature: [
    [[0], `0.0${NBSP}°C`],
    [[28], `28.0${NBSP}°C`],
    [[41.56], `41.6${NBSP}°C`],
    [[67], `67.0${NBSP}°C`],
    [[75], `75.0${NBSP}°C`],
    [[79.96], `80.0${NBSP}°C`],
    [[80], `80.0${NBSP}°C`],
    [[100], `100.0${NBSP}°C`],
  ],
  // Always two decimals.
  formatLoad: [
    [[0], '0.00'],
    [[0.08], '0.08'],
    [[0.1], '0.10'],
    [[0.08 / 6], '0.01'],
    [[12.345], '12.35'],
    [[1234.5], '1,234.50'],
  ],
  // Whole MiB with separators below 1 GiB; GiB with one decimal once the MiB would round to 1,024.
  formatSize: [
    [[0], `0${NBSP}MiB`],
    [[512 * MIB], `512${NBSP}MiB`],
    [[1_002_000_000], `956${NBSP}MiB`],
    [[1000 * MIB], `1,000${NBSP}MiB`],
    [[1023.4 * MIB], `1,023${NBSP}MiB`],
    [[1023.5 * MIB], `1.0${NBSP}GiB`],
    [[1023.6 * MIB], `1.0${NBSP}GiB`],
    [[1024 * MIB], `1.0${NBSP}GiB`],
    [[6_800_000_000], `6.3${NBSP}GiB`],
    [[7.58 * GIB], `7.6${NBSP}GiB`],
    [[8 * GIB], `8.0${NBSP}GiB`],
    [[4000 * GIB], `4,000.0${NBSP}GiB`],
  ],
  formatCount: [
    [[0], '0'],
    [[1], '1'],
    [[999], '999'],
    [[1000], '1,000'],
    [[24944], '24,944'],
    [[525600], '525,600'],
  ],
  plural: [
    [[0, 'gap'], '0 gaps'],
    [[1, 'gap'], '1 gap'],
    [[2, 'gap'], '2 gaps'],
    [[6, 'logical CPU'], '6 logical CPUs'],
    [[0, 'runnable task'], '0 runnable tasks'],
    [[24944, 'reading'], '24,944 readings'],
  ],
  // Whole MHz with separators.
  formatFrequency: [
    [[800], `800${NBSP}MHz`],
    [[2573], `2,573${NBSP}MHz`],
    [[3300], `3,300${NBSP}MHz`],
  ],
  // Milliseconds below a second, seconds with one decimal below a minute, then the span format.
  formatDuration: [
    [[0], `0${NBSP}ms`],
    [[350], `350${NBSP}ms`],
    [[999.4], `999${NBSP}ms`],
    [[999.5], `1.0${NBSP}s`],
    [[1400], `1.4${NBSP}s`],
    [[59_940], `59.9${NBSP}s`],
    [[59_950], `1${NBSP}min`],
    [[4 * MINUTE], `4${NBSP}min`],
    [[HOUR + 5 * MINUTE], `1${NBSP}h 5${NBSP}min`],
  ],
  // Rounded once, to the nearest minute; minutes are dropped after a day; days are not grouped.
  formatSpan: [
    [[MINUTE], `1${NBSP}min`],
    [[89_500], `1${NBSP}min`],
    [[90_000], `2${NBSP}min`],
    [[4 * MINUTE + 29_500], `4${NBSP}min`],
    [[12 * MINUTE], `12${NBSP}min`],
    [[3 * HOUR], `3${NBSP}h 0${NBSP}min`],
    [[5 * HOUR + 14 * MINUTE], `5${NBSP}h 14${NBSP}min`],
    [[DAY - 1], `1${NBSP}d 0${NBSP}h`],
    [[500047360], `5${NBSP}d 18${NBSP}h`],
    [[9 * DAY + 23 * HOUR], `9${NBSP}d 23${NBSP}h`],
    [[1000 * DAY + 5 * HOUR], `1000${NBSP}d 5${NBSP}h`],
  ],
  // A calendar day of the machine, printed as it is: no time zone can move it.
  formatDay: [
    [['2026-12-28'], 'Mon, 28 Dec 2026'],
    [['2026-09-03'], 'Thu, 3 Sept 2026'],
    [['2026-10-25'], 'Sun, 25 Oct 2026'],
    [['2027-01-01'], 'Fri, 1 Jan 2027'],
  ],
  // The coverage calendar's bands, decided by the percentage as printed.
  coverageLevel: [
    [[100], 'full'],
    [[99.96], 'full'],
    [[98.96], 'full'],
    [[98.94], 'most'],
    [[50], 'most'],
    [[49.96], 'most'],
    [[49.9], 'some'],
    [[0.05], 'some'],
    [[0.04], 'none'],
    [[0], 'none'],
    [[null], 'unknown'],
  ],
};
