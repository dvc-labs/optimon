/**
 * One fixed locale for every number Optimon prints in Discord, so a reading looks the same for
 * every viewer and matches the dashboard: en-GB grouping ("24,944"), one decimal for
 * temperatures and percentages, two for load, MiB below 1 GiB and GiB with one decimal above.
 * Discord <t:…> timestamps already follow each viewer's own language and time zone.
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

/** One decimal, except exactly 0 and 100: "0%", "16.5%", "100%". */
export function formatPercent(value: number): string {
  if (value === 0 || value === 100) return `${whole.format(value)}%`;
  return `${signed(oneDecimal.format(value), value)}%`;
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
 * The dashboard's span format: "5 d 18 h", "4 h 12 min", "12 min". Spans round to the nearest
 * minute; less than a minute reads "under a minute" and nothing at all reads "none".
 */
export function formatSpan(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) return 'none';
  if (seconds < 60) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return `${formatCount(days)}${NBSP}d ${hours}${NBSP}h`;
  if (hours) return `${hours}${NBSP}h ${rest}${NBSP}min`;
  return `${rest}${NBSP}min`;
}

/** "every minute", "every 60 minutes"; see capitalise() for the start of a sentence. */
export function everyMinutes(minutes: number): string {
  return minutes === 1 ? 'every minute' : `every ${plural(minutes, 'minute')}`;
}

export function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A Discord timestamp that each viewer sees in their own language and time zone. */
export function timestamp(ms: number, style: 'f' | 'F' | 'R' | 't' | 'd' = 'R'): string {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/** A full date and time followed by a relative time: "<t:…:f> (<t:…:R>)". */
export function when(ms: number): string {
  return `${timestamp(ms, 'f')} (${timestamp(ms)})`;
}
