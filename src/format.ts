/**
 * One fixed locale for every number Optimon prints in Discord, so a reading looks the same for
 * every viewer and matches the dashboard (web/chart-model.js): en-GB grouping ("24,944"), one
 * decimal for temperatures and percentages, two for load, whole MiB below 1 GiB and GiB with one
 * decimal above. test/format-fixtures.mjs holds the dashboard's own outputs, and both surfaces
 * are tested against it. Discord <t:…> timestamps follow each viewer's own language and time zone.
 */
export const LOCALE = 'en-GB';
/** Keeps a figure and its unit on one line ("45.0 °C", "7.6 GiB", "5 d 18 h"). */
export const NBSP = '\u00a0';
/** A real minus sign, not a hyphen, for negative values. */
export const MINUS = '\u2212';

const whole = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat(LOCALE, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const twoDecimals = new Intl.NumberFormat(LOCALE, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

function signed(text: string, value: number): string {
  // Intl prints a hyphen-minus; swap it for U+2212, and never print "-0.0".
  return value < 0 && /[1-9]/.test(text)
    ? `${MINUS}${text.replace(/^-/, '')}`
    : text.replace(/^-/, '');
}

/** A whole count with thousands separators: 24944 → "24,944". */
export function formatCount(value: number): string {
  return signed(whole.format(value), value);
}

/** "1 gap", "2 gaps", "24,944 readings". Irregular plurals pass their own plural form. */
export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${formatCount(count)} ${count === 1 ? singular : pluralForm}`;
}

/**
 * One decimal, except where the rounded value is 0 or 100: "0%", "16.5%", "99.9%", "100%". The
 * rounded text decides, as on the dashboard, so 99.96 prints "100%" and 0.04 prints "0%", never
 * "100.0%" or "0.0%". Thresholds keep their decimal: 90 prints "90.0%", like "80.0 °C".
 */
export function formatPercent(value: number): string {
  const text = signed(oneDecimal.format(value), value);
  return `${text === '0.0' ? '0' : text === '100.0' ? '100' : text}%`;
}

/** One decimal with a no-break space before the unit: "45.0 °C". */
export function formatTemperature(celsius: number): string {
  return `${signed(oneDecimal.format(celsius), celsius)}${NBSP}°C`;
}

/** Load averages keep two decimals: "0.25". */
export function formatLoad(value: number): string {
  return signed(twoDecimals.format(value), value);
}

/**
 * Memory and storage: whole MiB below 1 GiB, otherwise GiB with one decimal. Named after the
 * dashboard's formatSize, which prints the same text.
 */
export function formatSize(bytes: number): string {
  const mib = Math.round(bytes / MIB);
  if (Math.abs(mib) < 1024) return `${formatCount(mib)}${NBSP}MiB`;
  return `${signed(oneDecimal.format(bytes / GIB), bytes)}${NBSP}GiB`;
}

/** An explicit sign for changes: "+3.0", "−3.0", "0.0". */
export function formatDelta(value: number): string {
  const text = signed(oneDecimal.format(value), value);
  return /[1-9]/.test(text) && value > 0 ? `+${text}` : text;
}

/**
 * The dashboard's span format: "5 d 18 h", "4 h 12 min", "12 min". Spans round once, straight
 * to the nearest minute, and days are not grouped ("1000 d"), as on the dashboard. Discord adds
 * words where the dashboard prints no span: under a minute reads "under a minute" and nothing at
 * all reads "none".
 */
export function formatSpan(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) return 'none';
  if (seconds < 60) return 'under a minute';
  // Rounding to seconds first would turn 4 min 29.5 s into "5 min"; the dashboard says "4 min".
  const minutes = Math.round(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return `${days}${NBSP}d ${hours}${NBSP}h`;
  if (hours) return `${hours}${NBSP}h ${rest}${NBSP}min`;
  return `${rest}${NBSP}min`;
}

/** A CPU clock in whole MHz with separators: "2,573 MHz", "800 MHz". */
export function formatFrequency(mhz: number): string {
  return `${formatCount(mhz)}${NBSP}MHz`;
}

/**
 * A short duration, such as time spent throttled: whole milliseconds below a second ("350 ms"),
 * seconds with one decimal below a minute ("1.4 s"), and the span format from there ("4 min").
 */
export function formatDuration(ms: number): string {
  if (ms < 999.5) return `${formatCount(ms)}${NBSP}ms`;
  if (ms < 59_950) return `${signed(oneDecimal.format(ms / 1000), ms)}${NBSP}s`;
  return formatSpan(ms);
}

const calendarDay = new Intl.DateTimeFormat(LOCALE, {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
/**
 * A calendar day given as YYYY-MM-DD: "Mon, 28 Dec 2026". The day is already a date of the
 * bot's time zone, so it is printed as it is, never shifted into the viewer's or the server's.
 */
export function formatDay(day: string): string {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  return calendarDay.format(Date.UTC(year, month - 1, date));
}

/** How much of a day the archive covered, in the bands of the coverage calendar. */
export type CoverageLevel = 'full' | 'most' | 'some' | 'none' | 'unknown';
/**
 * The bands and their words, as the dashboard's calendar legend and the /outages strip name
 * them. Unknown is a day before the archive's first reading: not recorded, not a gap.
 */
export const COVERAGE_LEVELS: readonly (readonly [CoverageLevel, string])[] = [
  ['full', '99% or more'],
  ['most', '50% to 99%'],
  ['some', 'Under 50%'],
  ['none', 'No readings'],
  ['unknown', 'Not recorded yet'],
];
/** A day's band, from its coverage as printed: 98.96% prints "99.0%" and is full. */
export function coverageLevel(percent: number | null): CoverageLevel {
  if (percent === null) return 'unknown';
  const shown = Math.round(percent * 10) / 10;
  if (shown >= 99) return 'full';
  if (shown >= 50) return 'most';
  return shown > 0 ? 'some' : 'none';
}

/** "every minute", "every 60 minutes"; see capitalise() for the start of a sentence. */
export function everyMinutes(minutes: number): string {
  return minutes === 1 ? 'every minute' : `every ${plural(minutes, 'minute')}`;
}

export function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A Discord timestamp that each viewer sees in their own language and time zone. */
export function timestamp(ms: number, style: 'f' | 'F' | 'R' | 't' | 'd' | 'D' = 'R'): string {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/** A full date and time followed by a relative time: "<t:…:f> (<t:…:R>)". */
export function when(ms: number): string {
  return `${timestamp(ms, 'f')} (${timestamp(ms)})`;
}
