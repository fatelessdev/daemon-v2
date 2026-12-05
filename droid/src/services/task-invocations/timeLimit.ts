import { MS_PER_MINUTE } from '@factory/common/organization-computers';
import { SESSION_TAG_SUBAGENT } from '@factory/common/session';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  applySessionTagPatch,
  type SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import { logWarn } from '@factory/logging';
import {
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
  TASK_RESULT_ELAPSED_PREFIX,
} from '@factory/utils/session';

import { TASK_TIME_LIMIT_GRACE_MS } from '@/services/task-invocations/constants';

const TASK_TIME_LIMIT_MAX_MINUTES = 24 * 60;

const DEADLINE_AT_KEY = 'taskDeadlineAt';
const LIMIT_MINUTES_KEY = 'taskTimeLimitMinutes';
const LIMIT_IS_DEFAULT_KEY = 'taskTimeLimitIsDefault';

/** Quarters of the limit; only the time left in the last one is announced. */
const TIME_LEFT_BUCKETS = 4;

function minutes(count: number): string {
  return count === 1 ? '1 minute' : `${count} minutes`;
}

/** Minutes rounded to one decimal, without a trailing `.0`. */
function formatTaskMinutes(ms: number): string {
  return String(Math.round(ms / (MS_PER_MINUTE / 10)) / 10);
}

/**
 * Model-facing error for an invalid `time_limit_minutes`, or undefined when
 * the value is usable. A background Task has no foreground wait to bound.
 */
export function describeInvalidTaskTimeLimit(
  value: unknown,
  runInBackground: boolean
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return `time_limit_minutes must be a finite number of minutes, greater than 0 and at most ${TASK_TIME_LIMIT_MAX_MINUTES}; got ${typeof value === 'number' ? value : JSON.stringify(value)}.`;
  }
  if (value <= 0) {
    return `time_limit_minutes must be greater than 0 (and at most ${TASK_TIME_LIMIT_MAX_MINUTES}); got ${value}.`;
  }
  if (value > TASK_TIME_LIMIT_MAX_MINUTES) {
    return `time_limit_minutes must be at most ${TASK_TIME_LIMIT_MAX_MINUTES} (24 hours); got ${value}.`;
  }
  if (runInBackground) {
    return 'time_limit_minutes applies only to a foreground Task, but this call runs in the background. Omit time_limit_minutes, or await the call inside a Script.';
  }
  return undefined;
}

/**
 * The `tagPatch` change to the subagent tag's metadata that records `limit`,
 * or clears a stale one when `limit` is undefined; undefined when `tags` has
 * no subagent tag or there is nothing to change.
 */
export function getTaskTimeLimitMetadataPatch(
  tags: readonly SessionTag[],
  limit:
    | { minutes: number; deadlineAt: number; isDefault?: boolean }
    | undefined
): Record<string, string | null> | undefined {
  const tag = tags.find((candidate) => candidate.name === SESSION_TAG_SUBAGENT);
  if (!tag) return undefined;
  if (limit) {
    return {
      [DEADLINE_AT_KEY]: String(limit.deadlineAt),
      [LIMIT_MINUTES_KEY]: String(limit.minutes),
      [LIMIT_IS_DEFAULT_KEY]: limit.isDefault ? 'true' : null,
    };
  }
  const stale = [
    DEADLINE_AT_KEY,
    LIMIT_MINUTES_KEY,
    LIMIT_IS_DEFAULT_KEY,
  ].filter((key) => tag.metadata?.[key] !== undefined);
  return stale.length > 0
    ? Object.fromEntries(stale.map((key) => [key, null]))
    : undefined;
}

/**
 * Records the limit on the child's subagent tag, where the child's own agent
 * loop reads it, or clears it when the call sets none so a resumed child
 * never inherits an earlier call's deadline. `isDefault` marks a limit the
 * harness applied because the call set none. Tags without a subagent tag
 * (remote children) are returned unchanged.
 */
export function withTaskTimeLimitMetadata(
  tags: SessionTag[],
  limit:
    | { minutes: number; deadlineAt: number; isDefault?: boolean }
    | undefined
): SessionTag[] {
  const patch = getTaskTimeLimitMetadataPatch(tags, limit);
  return patch
    ? applySessionTagPatch(tags, { [SESSION_TAG_SUBAGENT]: patch })
    : tags;
}

/** The elapsed-time line every foreground Task result starts with. */
export function formatTaskElapsedLine({
  elapsedMs,
  limitMinutes,
  stoppedAtLimit,
}: {
  elapsedMs: number;
  limitMinutes: number | undefined;
  stoppedAtLimit: boolean;
}): string {
  const elapsed = `${TASK_RESULT_ELAPSED_PREFIX}${formatTaskMinutes(elapsedMs)} min`;
  if (limitMinutes === undefined) return elapsed;
  const withLimit = `${elapsed} / ${limitMinutes} min limit`;
  if (stoppedAtLimit) {
    return `${withLimit} (limit reached: the subagent was stopped, so this report may be partial)`;
  }
  if (elapsedMs >= limitMinutes * MS_PER_MINUTE) {
    return `${withLimit} (limit reached: the subagent was told to stop and report)`;
  }
  return withLimit;
}

function readTaskTimeLimit(
  tags: readonly SessionTag[] | undefined
):
  | { deadlineAt: number; limitMinutes: number; isDefault: boolean }
  | undefined {
  const metadata = tags?.find(
    (tag) => tag.name === SESSION_TAG_SUBAGENT
  )?.metadata;
  const rawDeadline = metadata?.[DEADLINE_AT_KEY];
  const rawMinutes = metadata?.[LIMIT_MINUTES_KEY];
  if (rawDeadline === undefined && rawMinutes === undefined) return undefined;
  const deadlineAt = Number(rawDeadline);
  const limitMinutes = Number(rawMinutes);
  if (
    !Number.isFinite(deadlineAt) ||
    !Number.isFinite(limitMinutes) ||
    limitMinutes <= 0
  ) {
    logWarn(
      '[Tool] Ignoring malformed subagent time limit: expected a finite epoch-ms deadline and positive minutes',
      { value: rawDeadline, limit: rawMinutes }
    );
    return undefined;
  }
  return {
    deadlineAt,
    limitMinutes,
    isDefault: metadata?.[LIMIT_IS_DEFAULT_KEY] === 'true',
  };
}

/**
 * The epoch-ms deadline of this subagent session's current Task call, or
 * undefined when the call set no limit or its grace period has passed (the
 * call has ended).
 */
export function getActiveTaskDeadlineAt(
  tags: readonly SessionTag[] | undefined,
  now: number
): number | undefined {
  const limit = readTaskTimeLimit(tags);
  if (!limit || limit.deadlineAt - now < -TASK_TIME_LIMIT_GRACE_MS) {
    return undefined;
  }
  return limit.deadlineAt;
}

/**
 * The time-limit reminder this subagent session owes at `now`, if any: one
 * in the last quarter of the limit and one at the limit. Nothing is said
 * earlier, because workers read any mention of time early in a piece as
 * being out of time and wrapped up. The message id
 * is keyed by deadline, bucket and compaction segment, so each is persisted
 * once per Task call and segment, and a resumed child with a new limit is
 * reminded afresh. A deadline past its grace period belongs to a Task call
 * that has ended, so it owes nothing. Only a Fusion sidekick's rules define
 * "the lead" and "piece" (and name the "piece time limit" reminder), so any
 * other subagent is told about its parent agent and its task.
 */
export function getTaskTimeLimitReminder(
  tags: readonly SessionTag[] | undefined,
  now: number,
  compactionSummaryId: string | undefined,
  { isFusionSidekick }: { isFusionSidekick: () => boolean }
): { messageId: string; text: string } | undefined {
  const limit = readTaskTimeLimit(tags);
  if (!limit) return undefined;
  const { deadlineAt, limitMinutes, isDefault } = limit;
  const remainingMs = deadlineAt - now;
  if (remainingMs < -TASK_TIME_LIMIT_GRACE_MS) return undefined;
  const limitMs = limitMinutes * MS_PER_MINUTE;
  const bucket =
    remainingMs <= 0
      ? 0
      : Math.min(
          TIME_LEFT_BUCKETS,
          Math.ceil((remainingMs / limitMs) * TIME_LEFT_BUCKETS)
        );
  if (bucket > 1) return undefined;
  const minutesLeft = Math.max(1, Math.ceil(remainingMs / MS_PER_MINUTE));
  const messageId = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}task-time-limit-${deadlineAt}-${bucket}-${compactionSummaryId ?? 'start'}`;
  const fusionSidekick = isFusionSidekick();
  const label = fusionSidekick ? 'Piece time limit' : 'Task time limit';
  const work = fusionSidekick ? 'piece' : 'task';
  const parent = fusionSidekick ? 'the lead' : 'your parent agent';
  const limitUsedUp = isDefault
    ? `this ${work}'s default limit of ${minutes(limitMinutes)} is used up`
    : `the ${minutes(limitMinutes)} ${parent} gave this ${work} ${limitMinutes === 1 ? 'is' : 'are'} used up`;
  const timeLeft = isDefault
    ? `about ${minutes(minutesLeft)} of this ${work}'s default ${limitMinutes}`
    : `about ${minutes(minutesLeft)} of the ${limitMinutes} ${parent} gave this ${work}`;
  const body =
    bucket === 0
      ? `${label} reached: ${limitUsedUp}. Start no new commands or jobs. Reply now with your report: what is finished, which checks you ran and what they showed, and what is unfinished or unchecked. Call anything you did not check unchecked rather than done, because ${parent} decides the next step from this report. If your ${work} fixed an output format, keep to it and give this status in one line after it. A job still running will not be waited for, so say it is still running, that it may stop when this ${work} ends, and where its output goes. About ${minutes(TASK_TIME_LIMIT_GRACE_MS / MS_PER_MINUTE)} from now the ${work} is stopped, and ${parent} gets only what you have written by then.`
      : `${fusionSidekick ? 'Piece' : 'Task'} time left: ${timeLeft}. Keep working as your rules describe. Start only steps that will finish before the limit, apart from a run your rules say to start even when it will not finish and the waits on it, so you can write your report in time. Your time is up only when a reminder says the ${work} time limit is reached.`;
  return {
    messageId,
    text: `${SYSTEM_REMINDER_START}\n${body}\n${SYSTEM_REMINDER_END}`,
  };
}
