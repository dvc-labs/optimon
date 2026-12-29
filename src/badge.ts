/**
 * The README's live status badge, in the Shields.io endpoint format
 * (https://shields.io/badges/endpoint-badge). It says no more than /api/live already does:
 * whether the readings are current, and the hottest temperature. The dashboard and the
 * fallback serve it, and the Worker in deploy/ answers "offline" with the same JSON when both
 * are out of reach. This module has no imports, so the fallback image needs only this file.
 */
export interface Badge {
  schemaVersion: 1;
  label: string;
  message: string;
  color: string;
}
/** live and hot carry the hottest temperature; the dashboard status chip uses the same words. */
export type BadgeState = 'live' | 'hot' | 'stale' | 'unavailable' | 'offline';

export const BADGE_PATH = '/api/badge';
/**
 * A minute, as long as the dashboard's own polls are apart. Shields keeps an endpoint badge for
 * at least five minutes anyway, so the origin sees about one request per cache, not per view.
 */
export const BADGE_CACHE = 'public, max-age=60';

const MESSAGES: Record<BadgeState, string> = {
  live: 'live',
  hot: 'hot',
  stale: 'stale',
  unavailable: 'no readings',
  offline: 'offline',
};
/** Shields colour names: grey means the badge cannot vouch for current readings. */
const COLORS: Record<BadgeState, string> = {
  live: 'brightgreen',
  hot: 'orange',
  stale: 'yellow',
  unavailable: 'lightgrey',
  offline: 'lightgrey',
};

/** `temperature` is the formatted hottest reading; only live and hot show it. */
export function statusBadge(state: BadgeState, temperature: string | null = null): Badge {
  const message =
    temperature !== null && (state === 'live' || state === 'hot')
      ? `${MESSAGES[state]} · ${temperature}`
      : MESSAGES[state];
  return { schemaVersion: 1, label: 'optiplex', message, color: COLORS[state] };
}
