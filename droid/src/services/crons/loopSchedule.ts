import { MetaError } from '@factory/logging/errors';
import { isCronRepresentableIntervalMs } from '@factory/utils/crons';

import type { ParsedDuration } from '@/services/crons/types';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const DURATION_PATTERN =
  /^(\d+(?:\.\d{1,2})?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i;

function multiplierForUnit(unit: string): number {
  const normalized = unit.toLowerCase();
  if (normalized.startsWith('s')) return 1_000;
  if (normalized.startsWith('m')) return MINUTE_MS;
  if (normalized.startsWith('h')) return HOUR_MS;
  return DAY_MS;
}

export function parseDuration(text: string): ParsedDuration | null {
  const match = DURATION_PATTERN.exec(text.trim());
  if (!match) {
    return null;
  }
  const [whole, fraction = ''] = match[1].split('.');
  const centiUnits = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  const intervalMs = Number(
    (centiUnits * BigInt(multiplierForUnit(match[2]))) / 100n
  );
  return { intervalMs, consumedText: match[0] };
}

function anchoredSteps(step: number, offset: number, span: number): string {
  if (offset === 0) {
    return `*/${step}`;
  }
  const values: number[] = [];
  for (let value = offset; value < span; value += step) {
    values.push(value);
  }
  return values.join(',');
}

/**
 * Convert an interval to a cron expression anchored to the creation time, so
 * the next fire is always a full interval away instead of snapped to the next
 * wall-clock boundary (e.g. a 15m loop created at :55 yields
 * "10,25,40,55 * * * *", not "*\/15 * * * *").
 *
 * Anchoring uses UTC fields because Bun.cron evaluates expressions in UTC
 * (CronRegistry stores schedules with timezone "UTC"); local-field anchoring
 * would shift hour and daily schedules by the timezone offset.
 */
export function intervalToCron(
  intervalMs: number,
  anchor: Date = new Date()
): string {
  if (!isCronRepresentableIntervalMs(intervalMs)) {
    throw new MetaError('Loop interval cannot be represented exactly as cron', {
      reason: 'unrepresentable_cron_interval',
    });
  }

  const minutes = intervalMs / MINUTE_MS;
  if (minutes < 60) {
    return `${anchoredSteps(minutes, anchor.getUTCMinutes() % minutes, 60)} * * * *`;
  }

  const minute = anchor.getUTCMinutes();
  const hours = intervalMs / HOUR_MS;
  if (hours < 24) {
    return `${minute} ${anchoredSteps(hours, anchor.getUTCHours() % hours, 24)} * * *`;
  }

  return `${minute} ${anchor.getUTCHours()} * * *`;
}

/**
 * Returns whether a cron expression is a pure relative step cadence.
 *
 * Use before re-anchoring model-provided cron syntax to loop creation.
 */
export function isRelativeCronStepExpression(expression: string): boolean {
  const normalized = expression.trim().replace(/\s+/g, ' ');
  return (
    normalized === '* * * * *' ||
    /^\*\/\d+ \* \* \* \*$/.test(normalized) ||
    /^0 \*\/\d+ \* \* \*$/.test(normalized)
  );
}

export function splitLeadingInterval(input: string): {
  intervalMs: number | null;
  prompt: string;
} {
  const [first = '', ...rest] = input.trim().split(/\s+/);
  const duration = parseDuration(first);
  if (!duration) {
    return { intervalMs: null, prompt: input.trim() };
  }
  return { intervalMs: duration.intervalMs, prompt: rest.join(' ').trim() };
}

export function splitTrailingEveryInterval(input: string): {
  intervalMs: number | null;
  prompt: string;
} {
  const match = /\s+every\s+(.+)$/i.exec(input.trim());
  if (!match) {
    return { intervalMs: null, prompt: input.trim() };
  }
  const duration = parseDuration(match[1]);
  if (!duration) {
    return { intervalMs: null, prompt: input.trim() };
  }
  return {
    intervalMs: duration.intervalMs,
    prompt: input.trim().slice(0, match.index).trim(),
  };
}
