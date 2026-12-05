import { cronExpressionToIntervalMs } from './schedule';

import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

const RUNNABLE_STATUSES = new Set<CronRecord['status']>(['active', 'running']);
const DAY_MS = 24 * 60 * 60_000;

export function isUserVisibleCron(cron: Pick<CronRecord, 'status'>): boolean {
  return cron.status !== 'cancelled' && cron.status !== 'expired';
}

export function isRunnableCron(cron: Pick<CronRecord, 'status'>): boolean {
  return RUNNABLE_STATUSES.has(cron.status);
}

function formatEvery(minutes: number): string {
  if (minutes % 60 === 0) {
    return `every ${minutes / 60}h`;
  }
  return `every ${minutes}m`;
}

function formatTimeOfDay(date: Date): string {
  // eslint-disable-next-line factory/require-explicit-locale -- CLI-only output that follows the terminal's system locale.
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
    .format(date)
    .replace(/\s/g, '')
    .toLowerCase();
}

/**
 * Daily cadences are anchored expressions like "55 17 * * *"; render the
 * anchored time instead of "every 24h". Expression fields are UTC (Bun.cron
 * evaluates in UTC), displayed in the user's local time.
 */
function formatDailyTime(expression: string): string | null {
  const [minuteField = '', hourField = ''] = expression.trim().split(/\s+/);
  if (!/^\d+$/.test(minuteField) || !/^\d+$/.test(hourField)) {
    return null;
  }
  const date = new Date();
  date.setUTCHours(Number(hourField), Number(minuteField), 0, 0);
  return formatTimeOfDay(date);
}

export function formatCronCadence(expression: string): string {
  const intervalMs = cronExpressionToIntervalMs(expression);
  if (intervalMs === null) {
    return 'custom schedule';
  }

  if (intervalMs === DAY_MS) {
    const time = formatDailyTime(expression);
    return time ? `daily at ${time}` : 'daily';
  }

  return formatEvery(intervalMs / 60_000);
}

export function formatCronTime(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return formatTimeOfDay(date);
}

export function formatCronCountdown(
  value: string | undefined,
  now: number = Date.now()
): string | null {
  if (!value) {
    return null;
  }
  const target = new Date(value).getTime();
  if (Number.isNaN(target)) {
    return null;
  }
  const deltaMs = target - now;
  if (deltaMs <= 0) {
    return 'now';
  }
  const seconds = Math.round(deltaMs / 1000);
  if (seconds < 60) {
    return `in ${seconds}s`;
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `in ${minutes}m`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `in ${hours}h`;
  }
  const days = Math.round(hours / 24);
  return `in ${days}d`;
}

export function compareCronRecords(
  left: CronRecord,
  right: CronRecord
): number {
  const leftPriority = isRunnableCron(left) ? 0 : 1;
  const rightPriority = isRunnableCron(right) ? 0 : 1;
  if (leftPriority !== rightPriority) {
    return leftPriority - rightPriority;
  }
  const nextRunDelta = (left.schedule.nextRunAt ?? '').localeCompare(
    right.schedule.nextRunAt ?? ''
  );
  if (nextRunDelta !== 0) {
    return nextRunDelta;
  }
  return left.id.localeCompare(right.id);
}

export function formatNextLoopSummary(crons: CronRecord[]): string | null {
  const sorted = [...crons].sort(compareCronRecords);
  const [first] = sorted;
  if (!first) {
    return null;
  }

  const runnable = sorted.filter(isRunnableCron);
  const [firstRunnable] = runnable;
  const nextRunnable = runnable.find((cron) => cron.schedule.nextRunAt);
  const countLabel = crons.length === 1 ? '1 loop' : `${crons.length} loops`;
  const nextRun = formatCronTime(nextRunnable?.schedule.nextRunAt);

  if (nextRun) {
    return `${countLabel} active · next ${nextRun}`;
  }

  if (firstRunnable) {
    return `${countLabel} active · ${formatCronCadence(firstRunnable.schedule.expression)}`;
  }

  if (sorted.every((cron) => cron.status === 'paused')) {
    return `${countLabel} paused`;
  }

  return `${countLabel} ${first.status}`;
}
