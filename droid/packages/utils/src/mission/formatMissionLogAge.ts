import { formatCompactElapsed } from '../format/dates';

import type { FormatMissionLogAgeOptions } from './types';

/**
 * A mission log entry's age in English, e.g. "5m", "3h", "2d" ("5m ago" with
 * `withAgoSuffix`), or '' for an invalid timestamp so callers can fall back
 * with `||`.
 */
export function formatMissionLogAge(
  timestamp: string,
  options?: FormatMissionLogAgeOptions
): string {
  if (!Number.isFinite(new Date(timestamp).getTime())) return '';
  const withAgoSuffix = options?.withAgoSuffix ?? false;
  const label = formatCompactElapsed(timestamp, 'en', {
    now: options?.nowMs,
    underMinuteLabel: withAgoSuffix ? '<1m' : 'now',
  });
  return withAgoSuffix ? `${label} ago` : label;
}
