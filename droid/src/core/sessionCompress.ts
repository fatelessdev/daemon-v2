import {
  ChatFailureReason,
  NetworkFailureCause,
} from '@factory/droid-core/core/enums';
import {
  classifyLlmFailureReason,
  classifyNetworkFailureCause,
  extractHttpStatus,
  isProviderCapacityError,
  LLMHostDurationLimitError,
} from '@factory/droid-core/llms/errors';
import {
  SESSION_COMPRESS_GUARDS,
  SessionCompressRejectionReason,
  SessionCompressStatus,
  type sessionCommandResults,
} from '@factory/droid-core/tools/definitions/cli';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';
import {
  findCustomModel,
  getCustomModelPolicyBaseUrl,
} from '@factory/utils/models';

import { CompactionReason } from '@/core/enums';
import type {
  CompressionBoundaryPlan,
  ThresholdCompactionSuppression,
} from '@/core/types';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getSettingsService } from '@/services/SettingsService';
import {
  classifyAgentTurnCompletionReason,
  isHostResourceFailure,
  isRetryableTurnFailure,
} from '@/utils/agentTurnCompletion';
import {
  isReminderWithSentinel,
  isStandaloneSystemReminder,
  isTrustedReminderMessage,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';

import type { z } from 'zod';

type SessionCompressResult = z.output<typeof sessionCommandResults.compress>;

/** A response's context tokens beside the limit the threshold compares them to. */
type ContextUsage = NonNullable<SessionCompressResult['usage']>;

interface SessionCompressState {
  usage: ContextUsage;
  /**
   * What accrual counts from; undefined from `restartSessionCompressAccrual`
   * until the next measurement.
   */
  baseline: number | undefined;
  /** The model asked to compress, and nothing has served the request yet. */
  requested: boolean;
  /** A compaction of this session is running. */
  compressing: boolean;
}

/**
 * Admission state of model compress requests, keyed by the caller's session,
 * never the ambient one.
 *
 * It hangs off the agent runtime scope rather than the module because a daemon
 * hosts agents in-process, and a retired host must not keep its sessions'
 * state for the life of the process. Outside a scope (a one-shot CLI run, a
 * unit test) the state is module-level.
 */
type SessionCompressAdmissionState = Map<string, SessionCompressState>;

const admissionStateDescriptor = createAgentServiceDescriptor({
  name: 'SessionCompressAdmissionState',
  lifecycle: 'agent',
  create: (): SessionCompressAdmissionState => new Map(),
});

const moduleAdmissionState: SessionCompressAdmissionState = new Map();

function admissionState(): SessionCompressAdmissionState {
  return (
    getAgentScopedService(admissionStateDescriptor) ?? moduleAdmissionState
  );
}

/**
 * Records the usage the compaction threshold just read. A measurement never
 * clears a pending request. A session's first measurement counts accrual from
 * itself when `transcriptMayHoldLlmSummary`: its records hold one, as on
 * resume, or could not be read. It counts from zero only for a transcript
 * known to hold none; a provider-switch or signature-recovery serialization
 * is not a compression.
 */
export function recordContextUsage(
  sessionId: string,
  usage: ContextUsage,
  transcriptMayHoldLlmSummary: boolean
): void {
  const stateStore = admissionState();
  const state = stateStore.get(sessionId);
  if (state) {
    state.baseline ??= usage.tokens;
    state.usage = usage;
    return;
  }
  stateStore.set(sessionId, {
    usage,
    baseline: transcriptMayHoldLlmSummary ? usage.tokens : 0,
    requested: false,
    compressing: false,
  });
}

function rejectionReason({
  compressing,
  usage: { tokens, limit },
  baseline,
}: SessionCompressState): SessionCompressRejectionReason | undefined {
  if (compressing) return SessionCompressRejectionReason.Compressing;
  if (tokens * 100 < limit * SESSION_COMPRESS_GUARDS.floorPercent) {
    return SessionCompressRejectionReason.BelowFloor;
  }
  if (
    baseline === undefined ||
    (tokens - baseline) * 100 <
      limit * SESSION_COMPRESS_GUARDS.minAccrualPercent
  ) {
    return SessionCompressRejectionReason.RecentlyCompressed;
  }
  return undefined;
}

function admitSessionCompress(sessionId: string): SessionCompressResult {
  const state = admissionState().get(sessionId);
  const reason = state && rejectionReason(state);
  if (!state || reason) {
    return {
      status: SessionCompressStatus.Rejected,
      reason: reason ?? SessionCompressRejectionReason.UsageUnknown,
      // No usage is reported until the first measurement after accrual
      // restarts: a saved summary replaced the last one, and the state does
      // not tell that restart from a compaction that saved nothing.
      usage: state?.baseline === undefined ? null : state.usage,
    };
  }
  state.requested = true;
  return { status: SessionCompressStatus.Scheduled, usage: state.usage };
}

/**
 * Asks for `sessionId` to compress. Repeated requests coalesce into one; a
 * rejection changes nothing.
 */
export function requestSessionCompress(
  sessionId: string
): SessionCompressResult {
  const result = admitSessionCompress(sessionId);
  logInfo('[Compaction] Compress requested', {
    sessionId,
    outcome: result.status,
    ...(result.status === SessionCompressStatus.Rejected && {
      reason: result.reason,
    }),
    tokens: result.usage?.tokens,
    limit: result.usage?.limit,
  });
  return result;
}

/**
 * Consumes the session's pending request for the boundary that serves it, and
 * says whether there was one.
 */
export function takeSessionCompressRequest(sessionId: string): boolean {
  const state = admissionState().get(sessionId);
  if (!state?.requested) return false;
  state.requested = false;
  return true;
}

/**
 * Drops every pending request unanswered, and says how many. A new admission
 * drops every unserved request left from before it.
 */
export function dropPendingSessionCompressRequests(): number {
  let count = 0;
  for (const state of admissionState().values()) {
    if (!state.requested) continue;
    state.requested = false;
    count += 1;
  }
  if (count > 0) logInfo('[Compaction] Compress request dropped', { count });
  return count;
}

/** Marks a compaction of `sessionId` as running, so requests are refused. */
export function beginSessionCompression(sessionId: string): void {
  const state = admissionState().get(sessionId);
  if (state) state.compressing = true;
}

export function endSessionCompression(sessionId: string): void {
  const state = admissionState().get(sessionId);
  if (state) state.compressing = false;
}

/**
 * Restarts accrual for `sessionId`: requests are refused until the next
 * measurement sets the new baseline. Two events restart it. A saved LLM
 * summary, which also satisfies any pending request, so that request is
 * cleared. And a served request whose compaction ended without a summary, so
 * a summarizer that keeps failing is tried once per minimum accrual instead of
 * once per request.
 */
export function restartSessionCompressAccrual(sessionId: string): void {
  const state = admissionState().get(sessionId);
  if (!state) return;
  state.requested = false;
  state.baseline = undefined;
}

/**
 * The last threshold compaction's suppression: it failed or left usage over
 * the limit. A first transient failure earns `retry`, which any user turn but
 * `notInTurn`, the one it failed in, may run once.
 */
interface ThresholdOutcome extends ThresholdCompactionSuppression {
  failed: boolean;
  retry: { notInTurn: string | undefined } | undefined;
}

interface ThresholdCompactionState {
  suppression: ThresholdOutcome | null;
  /** The user request the agent is answering. */
  userTurnId: string | undefined;
}

const newThresholdCompactionState = (): ThresholdCompactionState => ({
  suppression: null,
  userTurnId: undefined,
});

// Agent-scoped like the admission state, so it holds across the AgentLoop
// hosts build for every turn, and one agent never reads another's.
const thresholdCompactionStateDescriptor = createAgentServiceDescriptor({
  name: 'ThresholdCompactionState',
  lifecycle: 'agent',
  create: newThresholdCompactionState,
});

let moduleThresholdCompactionState = newThresholdCompactionState();

function thresholdCompactionState(): ThresholdCompactionState {
  return (
    getAgentScopedService(thresholdCompactionStateDescriptor) ??
    moduleThresholdCompactionState
  );
}

/** Forgets the threshold state recorded outside an agent runtime scope. */
export function resetThresholdCompactionStateForTests(): void {
  moduleThresholdCompactionState = newThresholdCompactionState();
}

function summarizerKey(sessionModelId: string): string {
  const settings = getSettingsService();
  const modelId = settings.resolveSummaryModelId(sessionModelId);
  const customModel = findCustomModel(modelId, settings.getCustomModels());
  // The endpoint a request contacts, which Azure and Bedrock models name
  // outside `baseUrl`.
  return customModel
    ? `${modelId} ${getCustomModelPolicyBaseUrl(customModel) ?? ''}`
    : modelId;
}

function suppressesThreshold(
  suppression: ThresholdOutcome | null,
  key: ThresholdCompactionSuppression
): suppression is ThresholdOutcome {
  return (
    suppression?.sessionId === key.sessionId &&
    suppression.modelId === key.modelId &&
    suppression.limit === key.limit &&
    suppression.summarizer === key.summarizer
  );
}
const CONTEXT_METER_LEVELS = [50, 70, 85] as const;
const CONTEXT_METER_SENTINEL = 'Context usage passed';
const CONTEXT_METER_LEVEL_PATTERN = new RegExp(
  `${CONTEXT_METER_SENTINEL} (\\d+)% of the limit`
);

/**
 * The highest meter level `usage` has passed: the crossing this response owes
 * a reminder for. Deciding it before any transcript read keeps a response that
 * crosses nothing from touching history at all. A non-positive limit crosses
 * every level the frame cannot express, so it owes no reminder.
 */
function contextMeterLevel(usage: ContextUsage): number | undefined {
  if (usage.limit <= 0) return undefined;
  return CONTEXT_METER_LEVELS.findLast(
    (candidate) => usage.tokens * 100 >= usage.limit * candidate
  );
}

/**
 * The boundary decision: serve the model's request, run the threshold
 * compaction, or do neither, and which reminder the boundary owes.
 *
 * It consumes any pending request, so a second call does not see it again.
 *
 * One compaction serves a request and the threshold together, so a boundary
 * where both are due compresses once. The user's auto-compression toggle gates
 * only the threshold: a model asking to compress may be degrading well before
 * the limit.
 *
 * A threshold compaction suppresses the next one for its session, model,
 * limit and summarizer until usage dips under the limit: it failed or did not
 * get usage under the limit (see `thresholdCompaction.record`). A first
 * transient failure lets one later user turn try once more.
 */
export function planCompressionBoundary({
  sessionId,
  modelId,
  usage,
  autoCompression,
  meterEnabled,
}: {
  sessionId: string;
  modelId: string;
  usage: ContextUsage;
  /** The user's auto-compression toggle. */
  autoCompression: boolean;
  meterEnabled: boolean;
}): CompressionBoundaryPlan {
  const state = thresholdCompactionState();
  let threshold: ThresholdCompactionSuppression | undefined;
  if (usage.tokens <= usage.limit) {
    state.suppression = null;
  } else if (autoCompression) {
    const key = {
      sessionId,
      modelId,
      limit: usage.limit,
      summarizer: summarizerKey(modelId),
    };
    const suppression = suppressesThreshold(state.suppression, key)
      ? state.suppression
      : null;
    const retryDue =
      suppression?.retry !== undefined &&
      state.userTurnId !== undefined &&
      state.userTurnId !== suppression.retry.notInTurn;
    if (!suppression || retryDue) threshold = key;
    if (suppression) {
      logInfo(
        retryDue
          ? '[Compaction] Retrying threshold compaction after a transient failure'
          : suppression.failed
            ? '[Compaction] Skipping threshold compaction after previous threshold compaction failed'
            : '[Compaction] Skipping threshold compaction after previous threshold compaction did not lower usage below limit',
        { tokens: usage.tokens, limit: usage.limit }
      );
    }
  }

  const servesRequest = takeSessionCompressRequest(sessionId);
  const trigger = servesRequest
    ? CompactionReason.Model
    : threshold
      ? CompactionReason.Threshold
      : undefined;
  const meterLevel =
    trigger === undefined && meterEnabled
      ? contextMeterLevel(usage)
      : undefined;
  return { trigger, threshold, meterLevel };
}

const TRANSIENT_COMPLETION_REASONS = new Set<AgentTurnCompletionReason>([
  AgentTurnCompletionReason.ModelProviderUnavailable,
  AgentTurnCompletionReason.ModelProviderUnreachable,
  AgentTurnCompletionReason.ModelRateLimited,
]);

/**
 * Whether a summarizer failure may pass when the same compaction runs again
 * later: an outage or request timeout, a lookup or connection failure, or a
 * rate limit. Every other failure, unclassified ones included, repeats.
 */
function isTransientSummarizerFailure(error: unknown): boolean {
  // Turn completion reads a firewall's block page as an unreachable
  // provider, but the same proxy blocks every later attempt too, as does a
  // certificate a proxy substitutes.
  const networkCause = classifyNetworkFailureCause(error);
  if (networkCause !== undefined) {
    return (
      networkCause !== NetworkFailureCause.Firewall &&
      networkCause !== NetworkFailureCause.Tls
    );
  }
  // Provider retry and failover read a 408 as capacity; turn completion
  // reads a raw one without timeout wording as unclassified.
  if (
    isProviderCapacityError(error) ||
    TRANSIENT_COMPLETION_REASONS.has(classifyAgentTurnCompletionReason(error))
  ) {
    return true;
  }
  // An SDK's dropped connection ("Connection error.", "socket hang up")
  // carries no status or errno, which turn completion needs to see an outage.
  // A response with a status is the server's answer, whatever its body says.
  return (
    extractHttpStatus(error) === undefined &&
    !(error instanceof LLMHostDurationLimitError) &&
    classifyLlmFailureReason(error) === ChatFailureReason.NetworkError
  );
}

/** The threshold compaction outcomes an agent keeps across its loops. */
export const thresholdCompaction = {
  /** Names the user request the agent now answers: a later turn than any before. */
  startUserTurn(turnId: string | undefined): void {
    thresholdCompactionState().userTurnId = turnId;
  },

  /**
   * Records how the threshold compaction `threshold` ended: it returned, or
   * failed with `error`. Either suppresses the next one. A first transient or
   * host-resource failure, which storage a user repairs also passes, earns one
   * retry in a later user turn.
   */
  record(
    threshold: ThresholdCompactionSuppression | undefined,
    error?: unknown
  ): void {
    if (!threshold) return;
    const state = thresholdCompactionState();
    const failed = error !== undefined;
    const firstAttempt = !suppressesThreshold(state.suppression, threshold);
    state.suppression = {
      ...threshold,
      failed,
      retry:
        failed &&
        firstAttempt &&
        (isTransientSummarizerFailure(error) || isHostResourceFailure(error))
          ? { notInTurn: state.userTurnId }
          : undefined,
    };
  },
};

/**
 * The completion reason of a turn a failed context-limit compaction ended.
 * The request it was to shrink is still over the window, so a reason an
 * orchestrator would retry ends as a rejected request instead.
 */
export function contextLimitCompactionFailureReason(
  error: unknown
): AgentTurnCompletionReason {
  const reason = classifyAgentTurnCompletionReason(error);
  return isRetryableTurnFailure(reason) === true
    ? AgentTurnCompletionReason.ModelRequestRejected
    : reason;
}

/**
 * Usage as the model reads it. The percentage needs a positive limit: a limit
 * of zero is storable in settings, and dividing by it would put `Infinity%` in
 * front of the model, so that case states the limit alone.
 */
function describeUsage({ tokens, limit }: ContextUsage): string {
  if (limit <= 0) return `${tokens} tokens against a ${limit}-token limit`;
  return `${tokens} tokens (${Math.round((tokens / limit) * 100)}% of the ${limit}-token limit)`;
}

/** What the model learns after the compression it asked for ran. */
export function sessionCompressAcknowledgement(
  usage: ContextUsage,
  compacted: boolean
): string {
  const outcome = compacted
    ? `Your compress request ran: context was compressed at ${describeUsage(usage)}.`
    : `Your compress request ran, but nothing was compressed: context is unchanged at ${describeUsage(usage)}.`;
  return wrapInSystemReminder(`\n${outcome}\n`);
}

/**
 * Whether a block has the text of a meter reminder: the standalone reminder
 * shape, and the sentinel as its first line. Text that only quotes a
 * reminder, or an excerpt missing its closing tag, is not one.
 */
export function isContextMeterReminder(text: string): boolean {
  return (
    isStandaloneSystemReminder(text) &&
    isReminderWithSentinel(text, CONTEXT_METER_SENTINEL)
  );
}

/**
 * The level a retained meter reminder announced, or undefined when the block
 * is not one. The caller reads only trusted carriers, so a reminder the
 * harness did not write announces nothing.
 */
function announcedLevelOf(text: string): number | undefined {
  if (!isContextMeterReminder(text)) return undefined;
  return Number(CONTEXT_METER_LEVEL_PATTERN.exec(text)?.[1] ?? 0);
}

/**
 * Whether `activeHistory` already announces `level` or a higher one. Walks
 * backwards so a retained announcement at or above the owed level stops the
 * scan, and no filtered or mapped copy of the transcript is built.
 */
function hasAnnouncementAtOrAbove(
  activeHistory: readonly FactoryDroidMessage[],
  level: number
): boolean {
  for (let index = activeHistory.length - 1; index >= 0; index -= 1) {
    const message = activeHistory[index];
    if (message === undefined || !isTrustedReminderMessage(message)) continue;
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.Text) continue;
      const announced = announcedLevelOf(block.text);
      if (announced !== undefined && announced >= level) return true;
    }
  }
  return false;
}

/**
 * The meter line owed for `level`, unless the history after the latest summary
 * already announces that level or a higher one. A level a compaction removed is
 * announced again while usage still passes it.
 */
export function contextMeterReminder(
  level: number,
  usage: ContextUsage,
  activeHistory: readonly FactoryDroidMessage[]
): string | undefined {
  if (hasAnnouncementAtOrAbove(activeHistory, level)) {
    return undefined;
  }
  return wrapInSystemReminder(
    `\n${CONTEXT_METER_SENTINEL} ${level}% of the limit: ${usage.tokens} of ${usage.limit} tokens.\n`
  );
}
