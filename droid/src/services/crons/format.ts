import {
  compareCronRecords,
  formatCronCadence,
  formatCronTime,
} from '@factory/utils/crons';

import { COLORS } from '@/components/chat/themedColors';
import type { CronStatusBadge } from '@/services/crons/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

const PROMPT_EXCERPT_LENGTH = 48;

export function formatCronStatusBadge(
  status: CronRecord['status']
): CronStatusBadge {
  switch (status) {
    case 'active':
      return { label: 'active', color: COLORS.success };
    case 'running':
      return { label: 'running', color: COLORS.primary };
    case 'paused':
      return { label: 'paused', color: COLORS.text.muted };
    case 'error':
      return { label: 'error', color: COLORS.error };
    case 'expired':
      return { label: 'expired', color: COLORS.text.muted };
    case 'cancelled':
      return { label: 'cancelled', color: COLORS.text.muted };
    default:
      return { label: status, color: COLORS.text.muted };
  }
}

export function formatPromptExcerpt(
  prompt: string,
  maxLength: number = PROMPT_EXCERPT_LENGTH
): string {
  const normalized = sanitizeTerminalDisplayText(prompt, { stripSgr: true })
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

export function formatCronRecord(cron: CronRecord): string {
  const nextRun =
    cron.status === 'paused' ? null : formatCronTime(cron.schedule.nextRunAt);
  const schedule = nextRun
    ? `next ${nextRun}`
    : formatCronCadence(cron.schedule.expression);
  return `${cron.id} · ${cron.status} · ${schedule} · #${cron.stats.fireCount} · ${formatPromptExcerpt(cron.payload.prompt)}`;
}

export function formatCronRecordList(crons: CronRecord[]): string {
  if (crons.length === 0) {
    return 'No scheduled loops.';
  }
  return [...crons].sort(compareCronRecords).map(formatCronRecord).join('\n');
}
