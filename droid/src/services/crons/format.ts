import {
  DaemonMethodUnsupportedError,
  JsonRpcRequestError,
} from '@factory/daemon-sdk';
import { DaemonCronAdmissionFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import {
  compareCronRecords,
  formatCronCadence,
  formatCronCountdown,
  formatCronTime,
} from '@factory/utils/crons';
import { isRecord } from '@factory/utils/json';

import { COLORS } from '@/components/chat/themedColors';
import { getI18n } from '@/i18n';
import type { CronStatusBadge } from '@/services/crons/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type {
  CronRecord,
  SessionGoal,
} from '@factory/droid-sdk-core/protocol/daemon';

const PROMPT_EXCERPT_LENGTH = 48;
const ID_DISPLAY_LENGTH = 8;
const PROMPT_PREVIEW_LENGTH = 40;

export function formatLoopActionError(error: unknown): string {
  // The daemon client sends no goal request to a host whose answers show it
  // predates goals, and no other loop request is refused so.
  if (error instanceof DaemonMethodUnsupportedError) {
    return "Goals are unavailable here: this session's host predates them. Loops on a schedule still work.";
  }
  if (
    error instanceof JsonRpcRequestError &&
    error.error.code === JsonRpcErrorCode.INVALID_REQUEST &&
    isRecord(error.error.data) &&
    error.error.data.reason ===
      DaemonCronAdmissionFailureReason.WorkspaceSandbox
  ) {
    return getI18n().t('commands:loop.workspaceSandboxUnavailable');
  }
  return error instanceof Error ? error.message : String(error);
}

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

export function shortId(id: string): string {
  return id.slice(0, ID_DISPLAY_LENGTH);
}

export function previewPrompt(cron: CronRecord): string {
  return formatPromptExcerpt(cron.payload.prompt, PROMPT_PREVIEW_LENGTH);
}

export function sanitizeDetailValue(value: string): string {
  return sanitizeTerminalDisplayText(value, { stripSgr: true });
}

export function formatCronRecord(cron: CronRecord): string {
  const nextRun =
    cron.status === 'paused' ? null : formatCronTime(cron.schedule.nextRunAt);
  const schedule = nextRun
    ? `next ${nextRun}`
    : formatCronCadence(cron.schedule.expression);
  const expiry = formatCronCountdown(cron.expiresAt);
  return [
    cron.id,
    cron.status,
    schedule,
    ...(expiry ? [`expires ${expiry}`] : []),
    `#${cron.stats.fireCount}`,
    formatPromptExcerpt(cron.payload.prompt),
  ].join(' · ');
}

export function formatCronRecordList(
  crons: CronRecord[],
  goal?: SessionGoal
): string {
  const lines = [...crons].sort(compareCronRecords).map(formatCronRecord);
  if (goal) {
    const prompt = formatPromptExcerpt(goal.prompt);
    lines.push(getI18n().t('commands:loop.goal', { ...goal, prompt }));
  }
  return lines.join('\n') || 'No scheduled loops.';
}
