import { Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import {
  AskUserCallKind,
  QueuedAskUserMetricOutcome,
  type QueuedAskUserPendingPhase,
  type QueuedAskUserRefusal,
} from '@/telemetry/enums';

/** The questions of one AskUser call put to the user, blocking or queued. */
export function recordAskUserQuestionCount({
  sessionId,
  queued,
  questionCount,
}: {
  sessionId: string | undefined;
  queued: boolean;
  questionCount: number;
}): void {
  Metrics.recordHistogram(Metric.CLI_ASK_USER_QUESTION_COUNT, questionCount, {
    kind: queued ? AskUserCallKind.Queued : AskUserCallKind.Blocking,
    ...(sessionId ? { sessionId } : {}),
  });
}

export function recordQueuedAskUserAsked(sessionId: string): void {
  Metrics.addToCounter(Metric.CLI_QUEUED_ASK_USER_COUNT, 1, {
    outcome: QueuedAskUserMetricOutcome.Asked,
    sessionId,
  });
}

/** Counts a queued call asking the questions of a set still pending. */
export function recordQueuedAskUserDuplicate(sessionId: string): void {
  Metrics.addToCounter(Metric.CLI_QUEUED_ASK_USER_COUNT, 1, {
    outcome: QueuedAskUserMetricOutcome.Duplicate,
    sessionId,
  });
}

/** Counts a pending set a newer call superseded by asking it with a new explanation. */
export function recordQueuedAskUserSuperseded(sessionId: string): void {
  Metrics.addToCounter(Metric.CLI_QUEUED_ASK_USER_COUNT, 1, {
    outcome: QueuedAskUserMetricOutcome.Superseded,
    sessionId,
  });
}

export function recordQueuedAskUserRefused(
  sessionId: string | undefined,
  refusal: QueuedAskUserRefusal
): void {
  Metrics.addToCounter(Metric.CLI_QUEUED_ASK_USER_COUNT, 1, {
    outcome: QueuedAskUserMetricOutcome.Refused,
    errorCode: refusal,
    ...(sessionId ? { sessionId } : {}),
  });
}

/**
 * Counts the user's answer to (or dismissal of) a queued set and, when the
 * set's asking time is known, how long it waited.
 */
export function recordQueuedAskUserResolved({
  sessionId,
  outcome,
  askedAt,
}: {
  sessionId: string;
  outcome:
    | QueuedAskUserMetricOutcome.Answered
    | QueuedAskUserMetricOutcome.Dismissed;
  askedAt: number | undefined;
}): void {
  Metrics.addToCounter(Metric.CLI_QUEUED_ASK_USER_COUNT, 1, {
    outcome,
    sessionId,
  });
  if (askedAt === undefined) return;
  Metrics.recordHistogram(
    Metric.CLI_QUEUED_ASK_USER_ANSWER_AGE_MS,
    Math.max(0, Math.round(Date.now() - askedAt)),
    { outcome, sessionId }
  );
}

export function recordQueuedAskUserPending({
  sessionId,
  phase,
  count,
}: {
  sessionId: string;
  phase: QueuedAskUserPendingPhase;
  count: number;
}): void {
  Metrics.recordHistogram(Metric.CLI_QUEUED_ASK_USER_PENDING_COUNT, count, {
    phase,
    sessionId,
  });
}
