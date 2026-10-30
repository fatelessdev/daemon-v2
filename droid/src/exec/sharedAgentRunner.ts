import {
  AgentTurnResultKind,
  type AgentTurnOutcomeEvent,
} from '@factory/common/session';
import { validateStructuredOutput } from '@factory/droid-core/llms/client/structured-output';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  FeatureFlagsRefreshState,
  fetchFeatureFlags,
  getFeatureFlagsRefreshState,
} from '@factory/runtime/feature-flags';
import { assertNever } from '@factory/utils/errors';

import type {
  ApprovedSpecNewSessionPayload,
  ToolExecutionContext,
} from '@/agent/types';
import { getSessionController } from '@/controllers/SessionController';
import { AgentLoop } from '@/core/AgentLoop';
import { StructuredOutputObligation } from '@/core/StructuredOutputObligation';
import type {
  AgentLoopParams,
  EndOfTurnContinuationResult,
} from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { OwedCompletionDrainAbandonReason } from '@/exec/enums';
import { convertBase64ImagesToStoredAttachments } from '@/exec/imageAttachments';
import {
  captureTurnEndFinality,
  createSingleTurnOwedExecuteContinuation,
  drainOwedWork,
  stopScriptRunsAtSessionClose,
} from '@/exec/owedWork';
import type {
  AgentRunCallbacks,
  ExecRunResult,
  OneShotOwedWorkWaitParams,
  SharedAgentRunParams,
} from '@/exec/types';
import { MessageRole, MessageType } from '@/hooks/enums';
import { createSpecHandoffSession } from '@/hooks/spec-mode/createSpecImplementationSession';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getScriptRunsOutliveTurnReminderText } from '@/repl/ScriptRunPolicy';
import { getScriptRunsIfStarted } from '@/repl/ScriptRuns';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { shouldAutoRejectPermissionRequest } from '@/services/delegatedSession/detection';
import { maybeAutoRejectDelegatedPermission } from '@/services/delegatedSession/permissionGate';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import {
  isSessionClosedAfterTurn,
  isSingleTurnHostSession,
} from '@/services/mission/sessionTags';
import { reportMissionAgentTurnOutcome } from '@/services/mission-v2/messages';
import { schedulePromptCachePromotion } from '@/services/promptCachePromotion';
import { getSessionService } from '@/services/SessionService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import { ensureTurnStarted } from '@/telemetry/agent/AgentTelemetry';
import {
  AgentTurnKind,
  PreTurnStep,
  PreTurnStepOutcome,
} from '@/telemetry/agent/enums';
import {
  emitAgentTurnCompletedMetrics,
  recordPreTurnStep,
} from '@/telemetry/agentTurnMetrics';
import type { ImageAttachment } from '@/types/types';
import {
  classifyAgentTurnCompletionReason,
  isPermissionDenialTurnReason,
  isSuccessfulTurnCompletionReason,
} from '@/utils/agentTurnCompletion';
import { persistSubagentTurnCompletion } from '@/utils/sessionStateProgress';
import { createStructuredOutputContinuationProvider } from '@/utils/structuredOutput';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

import type { TokenUsage } from '@factory/common/session/settings';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

type AgentTurnResult =
  | {
      resultKind: AgentTurnResultKind.Structured;
      result: Record<string, unknown>;
      schemaFingerprint: string;
    }
  | { resultKind: AgentTurnResultKind.Text }
  | { resultKind: AgentTurnResultKind.Null };

// Resolved when the step runs rather than in a module-level table: a read of
// the enum at import time fails under any test whose mock of the flags
// module omits it.
function featureFlagsStepOutcome(
  state: FeatureFlagsRefreshState
): PreTurnStepOutcome {
  switch (state) {
    case FeatureFlagsRefreshState.Settled:
      return PreTurnStepOutcome.Released;
    case FeatureFlagsRefreshState.Pending:
      return PreTurnStepOutcome.Cached;
    case FeatureFlagsRefreshState.Failed:
      return PreTurnStepOutcome.Degraded;
    default:
      return assertNever(state);
  }
}

/**
 * Refresh feature flags before a turn as a recorded pre-turn step. The turn
 * runs on whatever flags are in force either way: a failed refresh resolves
 * with its fallback committed, and a fetch that rejects before reaching that
 * fallback (no principal) leaves the previous flags or defaults in force.
 * A resumed pending-tools turn passes no `turnId`: the origin turn's first
 * run already owns its keyed sample, and the resume is not a new turn.
 * The sample names the session current when the fetch ends: a load_session
 * can land while an uncached fetch awaits, and createAgentLoop() then runs
 * the turn under the moved-to session.
 */
async function fetchFeatureFlagsBeforeTurn(
  turnId: string | undefined
): Promise<void> {
  await recordPreTurnStep(
    PreTurnStep.FeatureFlags,
    async () => {
      try {
        await fetchFeatureFlags();
      } catch {
        return PreTurnStepOutcome.Degraded;
      }
      return featureFlagsStepOutcome(getFeatureFlagsRefreshState());
    },
    (outcome) => ({
      sessionId: getSessionService().getCurrentSessionId() ?? undefined,
      turnId,
      outcome,
    })
  );
}

/**
 * Prefer the reason AgentLoop classified at the catch site over a generic
 * re-derivation. What the runner holds at the idle boundary is often a
 * rethrown wrapper or `state.error`'s flattened message string, neither of
 * which still carries the machine-readable class, so classifying it degrades
 * per-class terminal errors (402/403/network) into the generic `Error`
 * reason (AUT-2075). A specific `derived` reason still wins so a genuinely
 * different terminal error is never masked by an earlier persisted one.
 */
function resolveTerminalErrorReason(
  derived: AgentTurnCompletionReason,
  persisted: AgentTurnCompletionReason | undefined
): AgentTurnCompletionReason {
  return derived === AgentTurnCompletionReason.Error && persisted
    ? persisted
    : derived;
}

/**
 * The terminal reason of a turn `agentLoop` ran: a run that threw `error`
 * reports what threw, then a turn that ended on a denied or unapprovable
 * permission, then the loop's own error. The reason the loop classified at
 * its catch site outranks re-deriving one from `state.error`, a flattened
 * message string (see `resolveTerminalErrorReason`).
 */
export function resolveAgentLoopTurnReason(
  agentLoop: Pick<
    AgentLoop,
    | 'state'
    | 'didEndDueToPermissionRejection'
    | 'didEndEarlyForInsufficientPermission'
  >,
  error?: unknown
): AgentTurnCompletionReason {
  const catchSiteReason = agentLoop.state.errorCompletionReason;
  if (error !== undefined) {
    return resolveTerminalErrorReason(
      classifyAgentTurnCompletionReason(error),
      catchSiteReason
    );
  }
  if (
    agentLoop.didEndDueToPermissionRejection() ||
    agentLoop.didEndEarlyForInsufficientPermission()
  ) {
    return AgentTurnCompletionReason.PermissionRejected;
  }
  if (agentLoop.state.error) {
    return (
      catchSiteReason ??
      classifyAgentTurnCompletionReason(agentLoop.state.error)
    );
  }
  return AgentTurnCompletionReason.Completed;
}

function resolveConfiguredTurnOutcome(params: {
  turnId: string;
  structuredOutputObligation?: StructuredOutputObligation;
  reason: AgentTurnCompletionReason;
}): AgentTurnOutcomeEvent {
  const obligation = params.structuredOutputObligation;
  const structuredResult = obligation?.readResult();
  const validStructuredResult =
    obligation &&
    structuredResult &&
    validateStructuredOutput(structuredResult, obligation.outputFormat).ok
      ? structuredResult
      : undefined;
  const result: AgentTurnResult =
    obligation && validStructuredResult
      ? {
          resultKind: AgentTurnResultKind.Structured,
          result: validStructuredResult,
          schemaFingerprint: obligation.schemaFingerprint,
        }
      : obligation
        ? { resultKind: AgentTurnResultKind.Null }
        : { resultKind: AgentTurnResultKind.Text };

  if (obligation) {
    if (
      (params.reason === AgentTurnCompletionReason.Completed ||
        params.reason === AgentTurnCompletionReason.SpecHandoff) &&
      !validStructuredResult
    ) {
      return {
        type: 'agent_turn_outcome',
        turnId: params.turnId,
        reason:
          structuredResult === undefined
            ? AgentTurnCompletionReason.StructuredOutputMissing
            : AgentTurnCompletionReason.StructuredOutputInvalid,
        ...result,
      };
    }
  }
  if (
    params.reason === AgentTurnCompletionReason.Completed ||
    params.reason === AgentTurnCompletionReason.SpecHandoff
  ) {
    return {
      type: 'agent_turn_outcome',
      turnId: params.turnId,
      reason: params.reason,
      ...result,
    };
  }
  return {
    type: 'agent_turn_outcome',
    turnId: params.turnId,
    reason: params.reason,
    ...result,
  };
}

function subtractTokenUsage(after: TokenUsage, before: TokenUsage): TokenUsage {
  return {
    inputTokens: Math.max(0, after.inputTokens - before.inputTokens),
    outputTokens: Math.max(0, after.outputTokens - before.outputTokens),
    cacheCreationTokens: Math.max(
      0,
      after.cacheCreationTokens - before.cacheCreationTokens
    ),
    cacheReadTokens: Math.max(
      0,
      after.cacheReadTokens - before.cacheReadTokens
    ),
    thinkingTokens: Math.max(0, after.thinkingTokens - before.thinkingTokens),
    factoryCredits: Math.max(
      0,
      (after.factoryCredits ?? 0) - (before.factoryCredits ?? 0)
    ),
  };
}

interface EmitAgentTurnCompletedNotificationParams {
  sessionId: string;
  reason: AgentTurnCompletionReason;
  tokenUsageAtTurnStart?: TokenUsage;
  childTokenUsageAtTurnStart?: TokenUsage;
  /** Wall clock starts when the turn opens, so blocked time is included. */
  turnStartedAtMs?: number;
  callbacks?: AgentRunCallbacks;
  turnId: string;
  /**
   * Message IDs accepted while this physical agent run was in flight. Those
   * messages are persisted into the active turn, so exact-delivery callers
   * need a completion marker for each accepted ID even though the agent emits
   * one shared outcome.
   */
  coalescedMessageIds?: Iterable<string>;
  /** Queued message IDs refused before reaching the turn; each completes as rejected. */
  rejectedMessageIds?: Iterable<string>;
  structuredOutputObligation?: StructuredOutputObligation;
  metricLabels?: {
    modelId?: string;
    reasoningEffort?: ReasoningEffort;
  };
}

function readTurnMetricLabels(): {
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
} {
  try {
    const sessionService = getSessionService();
    return {
      modelId: sessionService.getModel(),
      reasoningEffort: sessionService.getReasoningEffort(),
    };
  } catch (error) {
    logWarn('[Daemon] Failed to read product metric labels', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    // Product metric labels must never block the completion notification.
    return {};
  }
}

async function emitAgentTurnCompletedNotificationOnce({
  sessionId,
  reason,
  tokenUsageAtTurnStart,
  childTokenUsageAtTurnStart,
  turnStartedAtMs,
  callbacks,
  turnId,
  coalescedMessageIds,
  rejectedMessageIds,
  structuredOutputObligation,
  metricLabels,
}: EmitAgentTurnCompletedNotificationParams): Promise<void> {
  // Durable outcomes span runner instances. A merely pending permission never
  // writes one; PermissionRejected is itself terminal for the exact turn.
  // A failed lookup is treated as "unknown": the persist below retries and
  // degrades the reason on failure, while throwing here would lose the
  // completion notification entirely. The check blocks rather than yields:
  // the append below scans the same transcript synchronously anyway, and an
  // exit's event-loop lag can stall an async scan past the transcript freeze.
  let outcomeAlreadyPersisted = false;
  try {
    outcomeAlreadyPersisted = getSessionService().hasAgentTurnOutcomeSync({
      sessionId,
      turnId,
    });
  } catch (error) {
    logException(
      error,
      '[Daemon] Turn outcome lookup failed; proceeding with emission'
    );
  }
  if (outcomeAlreadyPersisted) {
    // The bus notification is skipped too, so without this log a suppressed
    // completion (e.g. a second host stamped the outcome first) is invisible.
    logWarn(
      '[Daemon] Turn outcome already persisted; skipping AgentTurnCompleted emission',
      { sessionId, messageId: turnId }
    );
    return;
  }

  const callbackReason = callbacks?.getTurnCompletionReason?.(reason) ?? reason;
  let outcome: AgentTurnOutcomeEvent;
  try {
    outcome = resolveConfiguredTurnOutcome({
      turnId,
      structuredOutputObligation,
      reason: callbackReason,
    });
  } catch (error) {
    outcome = {
      type: 'agent_turn_outcome',
      turnId,
      reason: classifyAgentTurnCompletionReason(error),
      resultKind: structuredOutputObligation
        ? AgentTurnResultKind.Null
        : AgentTurnResultKind.Text,
    };
  }
  const completionMetadataPersisted = await persistSubagentTurnCompletion({
    sessionId,
    turnId,
    completionReason: outcome.reason,
  });
  if (!completionMetadataPersisted) {
    outcome = {
      ...outcome,
      reason: AgentTurnCompletionReason.CompletionPersistenceFailed,
    };
  }
  if (completionMetadataPersisted) {
    const outcomes: AgentTurnOutcomeEvent[] = [outcome];
    for (const coalescedMessageId of new Set(coalescedMessageIds ?? [])) {
      if (coalescedMessageId !== turnId) {
        outcomes.push({
          type: 'agent_turn_outcome',
          turnId: coalescedMessageId,
          reason: outcome.reason,
          resultKind: AgentTurnResultKind.Null,
        });
      }
    }
    for (const rejectedMessageId of new Set(rejectedMessageIds ?? [])) {
      outcomes.push({
        type: 'agent_turn_outcome',
        turnId: rejectedMessageId,
        reason: AgentTurnCompletionReason.PromptRejected,
        resultKind: AgentTurnResultKind.Null,
      });
    }
    const persistTurnOutcomes = async (): Promise<void> => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await getSessionService().appendAgentTurnOutcomes({
            sessionId,
            outcomes,
          });
          return;
        } catch (error) {
          lastError = error;
          if (attempt < 3) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, attempt * 25);
            });
          }
        }
      }
      throw lastError;
    };
    try {
      await persistTurnOutcomes();
    } catch (error) {
      // The live error still lets an attached parent reconcile, while exact
      // durable delivery remains fail-closed if transcript persistence fails.
      logException(error, '[Daemon] Failed to persist agent turn completions');
      outcome = {
        ...outcome,
        reason: AgentTurnCompletionReason.CompletionPersistenceFailed,
      };
    }
  }
  // Totals are inclusive of child sessions: a turn that delegates to
  // subagents spends real tokens in those children, and reporting only the
  // session's own usage under-counts the turn and every cost rollup built on
  // it. The child figures are reported alongside rather than folded away,
  // because a background subagent frequently settles during a *later* turn
  // than the one that spawned it - so the split is the only way to tell
  // delegated spend from the turn's own.
  const sessionService = getSessionService();
  // The last model call's usage notification waits on a timer. Clients that
  // finish a turn on this completion, such as an ACP prompt response, must
  // receive that usage first.
  sessionService.flushSessionTokenUsage();
  const cumulativeTokenUsage = sessionService.getInclusiveTokenUsage();
  const cumulativeChildTokenUsage = sessionService.getChildTokenUsage();
  const durationMs = Math.max(0, Date.now() - (turnStartedAtMs ?? Date.now()));
  agentEventBus.emit(AgentEvent.AgentTurnCompleted, {
    sessionId,
    reason: outcome.reason,
    turnId,
    tokenUsage: subtractTokenUsage(
      cumulativeTokenUsage,
      tokenUsageAtTurnStart ?? cumulativeTokenUsage
    ),
    cumulativeTokenUsage,
    childTokenUsage: subtractTokenUsage(
      cumulativeChildTokenUsage,
      childTokenUsageAtTurnStart ?? cumulativeChildTokenUsage
    ),
    cumulativeChildTokenUsage,
    durationMs,
  });
  sessionService.reportRemoteDelegationTurnOutcome(sessionId, outcome.reason);
  void reportMissionAgentTurnOutcome({ sessionId, reason: outcome.reason });
  const resolvedMetricLabels = metricLabels ?? readTurnMetricLabels();
  emitAgentTurnCompletedMetrics({
    sessionId,
    turnId,
    reason: outcome.reason,
    turnStartedAtMs,
    modelId: resolvedMetricLabels.modelId,
    reasoningEffort: resolvedMetricLabels.reasoningEffort,
  });
}

const inFlightTurnCompletionEmissions = new Map<string, Promise<void>>();

/**
 * The durable turn-outcome dedupe above is check-then-persist, so two
 * in-process callers racing for the same turn (e.g. a shutdown-hook fallback
 * against the loop-side emitter) could both pass the check and put two
 * completions on the wire. Joining concurrent duplicates onto the in-flight
 * emission closes that window; once an emission settles, the durable check
 * governs later calls as before.
 */
export function emitAgentTurnCompletedNotification(
  params: EmitAgentTurnCompletedNotificationParams
): Promise<void> {
  const key = `${params.sessionId}:${params.turnId}`;
  const inFlight = inFlightTurnCompletionEmissions.get(key);
  if (inFlight) {
    return inFlight;
  }
  const emission = emitAgentTurnCompletedNotificationOnce(params).finally(
    () => {
      inFlightTurnCompletionEmissions.delete(key);
    }
  );
  inFlightTurnCompletionEmissions.set(key, emission);
  return emission;
}

function createAgentTurnCompletedEmitter({
  sessionId,
  tokenUsageAtTurnStart,
  childTokenUsageAtTurnStart,
  callbacks,
  turnId,
  getStructuredOutputObligation,
}: {
  sessionId: string;
  tokenUsageAtTurnStart: TokenUsage;
  childTokenUsageAtTurnStart: TokenUsage;
  callbacks?: AgentRunCallbacks;
  turnId: string;
  getStructuredOutputObligation?: () => StructuredOutputObligation | undefined;
}): {
  captureMetricLabels: () => void;
  emit: (defaultReason: AgentTurnCompletionReason) => Promise<void>;
  hasEmitted: () => boolean;
  recordCoalescedMessageId: (messageId: string) => void;
  recordRejectedMessageId: (messageId: string) => void;
} {
  let hasEmitted = false;
  const coalescedMessageIds = new Set<string>();
  const rejectedMessageIds = new Set<string>();
  // The emitter is constructed as the turn opens, which is also the instant
  // the token baselines above are sampled, so one clock covers both.
  const turnStartedAtMs = Date.now();
  let metricLabels: ReturnType<typeof readTurnMetricLabels> | undefined;
  const captureMetricLabels = (): void => {
    metricLabels ??= readTurnMetricLabels();
  };

  return {
    emit: async (defaultReason) => {
      if (hasEmitted) {
        return;
      }
      hasEmitted = true;
      captureMetricLabels();
      await emitAgentTurnCompletedNotification({
        sessionId,
        reason: defaultReason,
        tokenUsageAtTurnStart,
        childTokenUsageAtTurnStart,
        turnStartedAtMs,
        callbacks,
        turnId,
        coalescedMessageIds,
        rejectedMessageIds,
        structuredOutputObligation: getStructuredOutputObligation?.(),
        metricLabels,
      });
      // A turn that ends with Task children still working leaves the parent
      // waiting on their completions, which can outlast its cache entry.
      schedulePromptCachePromotion(sessionId, {
        subagentRunning:
          getBackgroundTaskCompletionInjector().hasRunningChildren(sessionId),
      });
    },
    captureMetricLabels,
    hasEmitted: () => hasEmitted,
    recordCoalescedMessageId: (messageId) => {
      coalescedMessageIds.add(messageId);
    },
    recordRejectedMessageId: (messageId) => {
      rejectedMessageIds.add(messageId);
    },
  };
}

/**
 * Helper to create an addMessage function compatible with AgentLoopParams
 * using the ConversationStateManager directly.
 */
function createAddMessage(
  manager: ReturnType<typeof getConversationStateManager>
): (
  role: MessageRole,
  content: string,
  options?: {
    messageType?: MessageType;
    visibility?: MessageVisibility;
    toolCallStatus?: import('@/hooks/enums').ToolCallStatus;
    toolCallId?: string;
    toolName?: string;
    toolInput?: Record<string, unknown>;
    startTime?: number;
    images?: ImageAttachment[];
  }
) => HistoryMessage {
  return (role, content, options) => {
    const id = generateUUID();
    const newMessage: HistoryMessage = {
      id,
      role,
      content,
      ...options,
    };
    manager.updateAction({
      type: 'ADD_MESSAGE',
      id,
      role,
      content,
      options,
    });
    return newMessage;
  };
}

type EndOfTurnContinuation = () => Promise<EndOfTurnContinuationResult>;

/**
 * Turn-end policy of a session whose host closes it after the turn, which
 * stops its Script runs: each run still evaluating gets one reminder to wait
 * for or stop it. Ending the turn again with only reminded runs live is the
 * model's choice, so the turn ends and the runs are stopped here, with the
 * transcript notice, in every host that closes such a session.
 */
export function createScriptRunsOutliveTurnContinuation(
  sessionId: string
): EndOfTurnContinuation {
  return async () => {
    const toolUseIds =
      getScriptRunsIfStarted()?.takeScriptsToRemindAtTurnEnd(sessionId) ?? [];
    if (toolUseIds.length > 0) {
      return wrapInSystemReminder(
        getScriptRunsOutliveTurnReminderText(toolUseIds)
      );
    }
    await stopScriptRunsAtSessionClose(sessionId);
    return null;
  };
}

/** Chain the turn-end policies; the first one with something to say wins. */
export function composeEndOfTurnContinuations(
  continuations: EndOfTurnContinuation[]
): EndOfTurnContinuation | undefined {
  if (continuations.length === 0) return undefined;
  return async () => {
    for (const continuation of continuations) {
      const result = await continuation();
      if (result) return result;
    }
    return null;
  };
}

/**
 * Create an AgentLoop wired to the ConversationStateManager.
 *
 * Centralises the ~40-field constructor for all agent execution paths.
 */
function createAgentLoop(opts: {
  toolExecutionContext: ToolExecutionContext;
  systemPromptOverride?: string;
  getIdeClient?: SharedAgentRunParams['getIdeClient'];
  getIdeState?: SharedAgentRunParams['getIdeState'];
  drainAllQueuedUserMessages?: AgentRunCallbacks['drainAllQueuedUserMessages'];
  onCoalescedUserMessagePersisted?: AgentLoopParams['onCoalescedUserMessagePersisted'];
  onQueuedUserMessageRejected?: AgentLoopParams['onQueuedUserMessageRejected'];
  drainEndOfLoopQueuedUserMessage?: AgentRunCallbacks['drainEndOfLoopQueuedUserMessage'];
  structuredOutputObligation?: StructuredOutputObligation;
}): AgentLoop {
  const manager = getConversationStateManager();
  const addMessage = createAddMessage(manager);
  const sessionService = getSessionService();
  const sessionId = sessionService.getCurrentSessionId();
  const sessionTags = sessionService.getCurrentSessionTags();
  // Aborted on the first cancellation request and never reset, so a hold that
  // starts after a stop was requested still sees it.
  const cancellation = new AbortController();

  // Promised background Execute completions go first in a session whose host
  // reads only one turn, so the turn's final answer, structured output
  // included, comes after them. Structured output's correction reminder then
  // owns the turn end until the result is recorded, after which each live
  // Script run gets its one reminder.
  const getEndOfTurnContinuationMessage = composeEndOfTurnContinuations([
    ...(sessionId && isSingleTurnHostSession(sessionTags)
      ? [
          createSingleTurnOwedExecuteContinuation({
            sessionId,
            cancelSignal: cancellation.signal,
          }),
        ]
      : []),
    ...(opts.structuredOutputObligation
      ? [
          createStructuredOutputContinuationProvider(
            opts.structuredOutputObligation
          ),
        ]
      : []),
    ...(sessionId && isSessionClosedAfterTurn(sessionTags)
      ? [createScriptRunsOutliveTurnContinuation(sessionId)]
      : []),
  ]);

  return new AgentLoop({
    addMessage,
    updateAction: (actions) => manager.updateAction(actions),
    getConversationHistory: () => manager.getConversationHistory(),
    getRawConversationHistory: () => manager.getAllMessages(),
    isConversationEmpty: () => manager.isConversationEmpty(),
    messages: [],
    toolExecutionContext: opts.toolExecutionContext,
    onCancellingChange: (isCancelling) => {
      if (isCancelling) cancellation.abort();
      if (isCancelling && sessionId) {
        agentEventBus.emit(AgentEvent.CancellationRequested, { sessionId });
      }
    },
    startAssistantMessage: (id?) => manager.startAssistantMessage(id),
    appendAssistantText: (blockIndex, textChunk) =>
      manager.appendAssistantText(blockIndex, textChunk),
    addToolCall: (id, name, input, thoughtSignature?, namespace?) =>
      manager.addToolCall(id, name, input, thoughtSignature, namespace),
    updateToolCallInput: (id, partialInput) =>
      manager.updateToolCallInput(id, partialInput),
    updateThinkingBlock: (thinkingContent, thinkingSignature?) =>
      manager.updateThinkingBlock(thinkingContent, thinkingSignature),
    appendThinkingDelta: (blockIndex, delta) =>
      manager.appendThinkingDelta(blockIndex, delta),
    markThinkingComplete: (blockIndex, durationMs) =>
      manager.markThinkingComplete(blockIndex, durationMs),
    markTextComplete: (blockIndex) => manager.markTextComplete(blockIndex),
    finalizeAssistantMessage: (params) =>
      manager.finalizeAssistantMessage(params),
    discardInFlightAssistantMessage: () =>
      manager.discardInFlightAssistantMessage(),
    finalizeContentBlocks: (contentBlocks) =>
      manager.finalizeContentBlocks(contentBlocks),
    addReasoningBlock: (encryptedContent?, openaiReasoningId?, summary?) =>
      manager.addReasoningBlock(encryptedContent, openaiReasoningId, summary),
    addChatCompletionReasoning: (field, content) =>
      manager.addChatCompletionReasoning(field, content),
    clearUnfinishedToolCallInvocations: () =>
      manager.clearUnfinishedToolCallInvocations(),
    updateToolResult: (...args) => manager.updateToolResult(...args),
    setToolError: (...args) => manager.setToolError(...args),
    updateToolStatus: (toolId, status) =>
      manager.updateToolStatus(toolId, status),
    updateToolExecutionPhase: (toolId, phase) =>
      manager.updateToolExecutionPhase(toolId, phase),
    loadConversationHistory: (msgs) => manager.loadConversationHistory(msgs),
    getPendingToolIds: () => manager.getPendingToolIds(),
    getLastToolMessageId: () => manager.getLastToolMessageId(),
    getToolExecutions: () => manager.getToolExecutions(),
    setUiRenderCutoff: (messageId) => manager.setUiRenderCutoff(messageId),
    drainAllQueuedUserMessages: opts.drainAllQueuedUserMessages,
    onCoalescedUserMessagePersisted: opts.onCoalescedUserMessagePersisted,
    onQueuedUserMessageRejected: opts.onQueuedUserMessageRejected,
    drainEndOfLoopQueuedUserMessage: opts.drainEndOfLoopQueuedUserMessage,
    getEndOfTurnContinuationMessage,
    systemPromptOverride: opts.systemPromptOverride,
    getIdeClient: opts.getIdeClient,
    getIdeState: opts.getIdeState,
  });
}

/**
 * Starts the implementation session for a spec approved with a new-session
 * outcome. A client that opted in starts it itself; otherwise this creates it
 * and `runInPlace` runs its opening prompt. Rejects when either way fails, so
 * the turn ends as failed rather than as a handoff.
 */
async function startApprovedSpecHandoff({
  payload,
  callbacks,
  runInPlace,
}: {
  payload: ApprovedSpecNewSessionPayload;
  callbacks?: AgentRunCallbacks;
  runInPlace: (prompt: string) => Promise<ExecRunResult>;
}): Promise<{ handedOffToClient: boolean; inPlaceResult?: ExecRunResult }> {
  if ((await callbacks?.handOffSpecToClient?.(payload)) ?? false) {
    return { handedOffToClient: true };
  }
  const { newSessionId, handoff } = await createSpecHandoffSession(payload);

  logInfo('[Daemon] Spec handoff: new session created', {
    newSessionId,
    state: payload.autonomyLevel,
  });

  return {
    handedOffToClient: false,
    inPlaceResult: await runInPlace(handoff.userMessage),
  };
}

/**
 * Run the agent with shared infrastructure.
 *
 * This function provides a unified entry point for running the agent
 * that all modes (TUI, StreamingJSONRPC, ACP) can use. It:
 *
 * 1. Sets up event forwarding to AgentEventBus
 * 2. Manages working state transitions
 * 3. Uses AgentLoop directly for execution (no React/Ink)
 *
 * The caller is responsible for:
 * - Creating and configuring SessionController
 * - Setting up protocol adapters that subscribe to AgentEventBus
 * - Providing a PermissionRequestHandler with mode-specific request logic
 *
 * @example
 * ```typescript
 * const controller = getSessionController();
 * const wire = new StdioWire();
 * const adapter = new JsonRpcProtocolAdapter(controller, wire);
 * const permissionHandler = new PermissionRequestHandler(async (batch) => {
 *   // Mode-specific permission UI
 *   return { outcome: 'proceed_once' };
 * });
 *
 * const result = await runAgentWithSession({
 *   prompt: "Hello",
 *   permissionHandler,
 * });
 * ```
 */
export async function runAgentWithSession(
  params: SharedAgentRunParams,
  callbacks?: AgentRunCallbacks
): Promise<ExecRunResult> {
  const {
    prompt,
    content,
    images = [],
    files,
    permissionHandler,
    systemPromptOverride,
    messageId,
    requestId,
    role,
    visibility,
    userMessageSource,
    sender,
    author,
    lateToolCatalogWake,
    getIdeClient,
    getIdeState,
    outputFormat,
    hookContext,
    factoryTraceParentContext,
  } = params;

  const sessionService = getSessionService();
  const sessionId = sessionService.getCurrentSessionId();

  if (!sessionId) {
    throw new Error(getI18n().t('common:execRunner.noActiveSessionController'));
  }
  const settleTurnEnd = captureTurnEndFinality(sessionId);
  const turnId = messageId;
  let structuredOutputObligation: StructuredOutputObligation | undefined;
  const turnCompletion = createAgentTurnCompletedEmitter({
    sessionId,
    tokenUsageAtTurnStart: sessionService.getInclusiveTokenUsage(),
    childTokenUsageAtTurnStart: sessionService.getChildTokenUsage(),
    callbacks,
    turnId,
    getStructuredOutputObligation: () => structuredOutputObligation,
  });
  const emitAgentTurnCompleted = turnCompletion.emit;
  let fallbackCompletionReason = AgentTurnCompletionReason.Error;
  // Kept for the outer catch below, which is otherwise scoped away from the
  // loop and could not read the reason classified at the catch site.
  let activeAgentLoop: AgentLoop | undefined;

  try {
    const configuredToolFormat =
      getExecRuntimeConfig().getStructuredOutputFormat();
    structuredOutputObligation = configuredToolFormat
      ? new StructuredOutputObligation({
          turnId,
          outputFormat: configuredToolFormat,
        })
      : undefined;

    logInfo('[Daemon] Starting agent run', {
      sessionId,
      hasInput: images.length > 0 || !!files,
    });

    // Create the requestPermissionFn that wraps our handler.
    // Mission workers are delegated sessions with no interactive user,
    // so any tool that requires confirmation would otherwise hang
    // waiting for a permission response that will never come.
    // Short-circuit with a synthetic Cancel and push a
    // <system-reminder> into the conversation so the worker's next turn
    // sees *why* it was denied and is nudged toward an alternative
    // approach that doesn't need approval.
    //
    // Read/write subagents normally forward their prompts to a parent reachable
    // over JSON-RPC for approval. Read-only subagents always auto-reject, while
    // subagents under a no-approver root (e.g. ACP, whose client has no
    // permission surface for delegated subagent sessions) also auto-reject
    // instead of forwarding into a dead end.
    const requestPermissionFn = async (
      batch: Parameters<typeof permissionHandler.requestPermission>[0],
      signal?: AbortSignal
    ) => {
      const shortCircuit = maybeAutoRejectDelegatedPermission(batch, {
        shouldAutoReject: shouldAutoRejectPermissionRequest,
      });
      if (shortCircuit) {
        return shortCircuit;
      }
      return permissionHandler.requestPermission(batch, {
        signal,
        sessionId,
      });
    };

    const toolExecutionContext = {
      sessionId,
      requestPermissionFn,
      structuredOutputObligation,
    };

    // Emit initial working state
    getSessionController().setWorkingState(
      DroidWorkingState.StreamingAssistantMessage
    );

    await fetchFeatureFlagsBeforeTurn(turnId);

    if (factoryTraceParentContext) {
      ensureTurnStarted(sessionId, {
        turnId,
        kind: AgentTurnKind.User,
        getCallingSessionId: () =>
          sessionService.getCallingSessionId(sessionId),
        factoryParentContext: factoryTraceParentContext,
      });
    }

    const agentLoop = createAgentLoop({
      toolExecutionContext,
      systemPromptOverride,
      getIdeClient,
      getIdeState,
      drainAllQueuedUserMessages: callbacks?.drainAllQueuedUserMessages,
      onCoalescedUserMessagePersisted: turnCompletion.recordCoalescedMessageId,
      onQueuedUserMessageRejected: turnCompletion.recordRejectedMessageId,
      drainEndOfLoopQueuedUserMessage:
        callbacks?.drainEndOfLoopQueuedUserMessage,
      structuredOutputObligation,
    });
    activeAgentLoop = agentLoop;

    // Collect result from agent run
    let runError: unknown;
    let specHandoffResult: ExecRunResult | undefined;
    let specHandedOffToClient = false;
    let disposed = false;
    try {
      const runPromise = agentLoop.runAgentWithUserMessage({
        message: prompt,
        ...(content?.length
          ? { content }
          : {
              images: await convertBase64ImagesToStoredAttachments(images),
            }),
        files,
        messageId: turnId,
        requestId,
        role,
        visibility,
        userMessageSource,
        sender,
        author,
        lateToolCatalogWake,
        outputFormat,
        hookContext,
      });

      if (callbacks?.onInterruptReady) {
        callbacks.onInterruptReady(agentLoop.stopAgent.bind(agentLoop));
      }

      // The physical turn ends when its loop returns, however it returns: the
      // spec handoff below can await an entire further session.
      await runPromise.finally(settleTurnEnd);
      // Capture the effective model before a spec handoff can switch the
      // SessionService to the newly created implementation session.
      turnCompletion.captureMetricLabels();

      // Check for pending spec-to-new-session handoff.
      // When ExitSpecMode is approved with proceed_new_session, the agent loop stops
      // and stores the handoff payload. We create a new session and continue there.
      const specPayload = agentLoop.consumePendingSpecHandoff();
      if (specPayload) {
        const handoffOutcome = await startApprovedSpecHandoff({
          payload: specPayload,
          callbacks,
          runInPlace: async (handoffPrompt) => {
            // Dispose the old agent loop before running the new one. Set
            // disposed so the finally block doesn't double-dispose.
            agentLoop.dispose();
            disposed = true;
            return await runAgentWithSession(
              {
                prompt: handoffPrompt,
                messageId: generateUUID(),
                permissionHandler,
                systemPromptOverride,
                getIdeClient,
                getIdeState,
                factoryTraceParentContext,
              },
              callbacks
            );
          },
        });
        specHandedOffToClient = handoffOutcome.handedOffToClient;
        specHandoffResult = handoffOutcome.inPlaceResult;
      }
    } catch (err) {
      runError = err;
      // Surface the error so protocol adapters (JSON-RPC, daemon) can
      // forward it to the client and the TUI can display the message.
      agentEventBus.emit(AgentEvent.AgentError, {
        error: err,
        sessionId,
      });
    } finally {
      if (!disposed) {
        agentLoop.dispose();
      }
    }

    if (specHandoffResult) {
      fallbackCompletionReason = AgentTurnCompletionReason.SpecHandoff;
      await emitAgentTurnCompleted(AgentTurnCompletionReason.SpecHandoff);
      return specHandoffResult;
    }

    // Build the result from the loop's in-memory conversation. Re-reading the
    // transcript from disk here is O(session) per turn, and the terminal Idle
    // in the finally below would stall behind that parse on large sessions.
    const messages = getConversationStateManager().getAllMessages();

    // Extract final text (same logic as renderlessExecRunner)
    let finalText = '';
    const texts: string[] = [];
    for (const message of messages) {
      if (message.role !== MessageRole.Assistant) continue;
      const c = message.content as unknown;
      if (typeof c === 'string') {
        const t = c.trim();
        if (t) texts.push(t);
        continue;
      }
      if (Array.isArray(c)) {
        for (const block of c as Array<{ type?: string; text?: string }>) {
          if (block?.type === 'text' && block.text) {
            const t = block.text.trim();
            if (t) texts.push(t);
          }
        }
      }
    }
    finalText = texts.length ? texts[texts.length - 1] : '';

    const numTurns = messages.filter(
      (message) => message.role === MessageRole.Assistant
    ).length;
    // The loop resets this per run; scanning the transcript for the notice
    // would also match earlier turns and fail every later turn too.
    const isError =
      !!runError ||
      agentLoop.didEndEarlyForInsufficientPermission() ||
      !!agentLoop.state.error;
    const defaultCompletionReason =
      specHandedOffToClient && !runError
        ? AgentTurnCompletionReason.SpecHandoff
        : resolveAgentLoopTurnReason(agentLoop, runError || undefined);
    fallbackCompletionReason = defaultCompletionReason;
    await emitAgentTurnCompleted(defaultCompletionReason);

    logInfo('[Daemon] Agent run complete', {
      sessionId,
      isError,
      numTurns,
    });

    return { finalText, numTurns, isError, sessionId };
  } catch (error) {
    fallbackCompletionReason = resolveTerminalErrorReason(
      classifyAgentTurnCompletionReason(error),
      activeAgentLoop?.state.errorCompletionReason
    );
    throw error;
  } finally {
    // A no-op after the loop returned; this settles setup and error exits.
    settleTurnEnd();
    if (!turnCompletion.hasEmitted()) {
      await emitAgentTurnCompleted(fallbackCompletionReason);
    }
    // Single terminal working-state commit for the turn: Idle is published
    // only after the turn's durable completion above, and the caller's
    // lifecycle finally (e.g. finishAgentLoop) runs in the same microtask
    // cascade, so no I/O-scheduled reader can pair a published Idle with an
    // in-flight turn lifecycle.
    getSessionController().setWorkingState(DroidWorkingState.Idle);
  }
}

/** The pending executions an auto-resume continues, and where they came from. */
function describePendingResume(): {
  pendingToolIds: string[];
  /** The one turn every pending execution belongs to, when they agree. */
  originTurnId: string | undefined;
  /** Every pending execution names one originating turn and batch. */
  hasExactStructuredOrigin: boolean;
} {
  const manager = getConversationStateManager();
  const pendingToolIds = manager.getPendingToolIds();
  const pendingExecutions = pendingToolIds.map((toolId) =>
    manager.getToolExecutions().get(toolId)
  );
  const originTurnIds = new Set(
    pendingExecutions
      .map((execution) => execution?.turnId)
      .filter((origin): origin is string => Boolean(origin))
  );
  const [originTurnId] = originTurnIds;
  return {
    pendingToolIds,
    originTurnId: originTurnIds.size === 1 ? originTurnId : undefined,
    hasExactStructuredOrigin:
      pendingExecutions.every(
        (execution) => Boolean(execution?.turnId) && Boolean(execution?.batchId)
      ) && originTurnIds.size === 1,
  };
}

/**
 * The turn an auto-resume runs as: the one originating turn of its pending
 * executions, else the last visible user message, else a fresh id. The host
 * resolves it once before its pre-turn gate and passes it to
 * {@link resumeAgentWithSession}, so the gate's connector resolution and the
 * resumed loop's catalog build share one key.
 */
export function resolveResumedTurnId(): string {
  const { originTurnId } = describePendingResume();
  return (
    originTurnId ??
    getConversationStateManager()
      .getAllMessages()
      .findLast(
        (message) =>
          message.role === MessageRole.User &&
          message.visibility !== MessageVisibility.LLMOnly
      )?.id ??
    generateUUID()
  );
}

/** Resume allow-listed pending tools for the current session, if any. */
export async function resumeAgentWithSession(
  params: Pick<
    SharedAgentRunParams,
    | 'permissionHandler'
    | 'systemPromptOverride'
    | 'getIdeClient'
    | 'getIdeState'
  > & { turnId: string },
  callbacks?: AgentRunCallbacks
): Promise<void> {
  const sessionService = getSessionService();
  const sessionId = sessionService.getCurrentSessionId();

  if (!sessionId) {
    return;
  }

  // Avoid toggling working state when there is nothing to resume.
  const { pendingToolIds, hasExactStructuredOrigin } = describePendingResume();
  if (pendingToolIds.length === 0) {
    return;
  }
  const { turnId } = params;
  const settleTurnEnd = captureTurnEndFinality(sessionId);
  let structuredOutputObligation: StructuredOutputObligation | undefined;
  // A resumed turn's clock can only start here: the original run's elapsed
  // time died with the process that was interrupted.
  const turnCompletion = createAgentTurnCompletedEmitter({
    sessionId,
    tokenUsageAtTurnStart: sessionService.getInclusiveTokenUsage(),
    childTokenUsageAtTurnStart: sessionService.getChildTokenUsage(),
    callbacks,
    turnId,
    getStructuredOutputObligation: () => structuredOutputObligation,
  });
  let fallbackCompletionReason = AgentTurnCompletionReason.Completed;

  try {
    const configuredToolFormat =
      getExecRuntimeConfig().getStructuredOutputFormat();
    if (configuredToolFormat) {
      if (!hasExactStructuredOrigin) {
        throw new MetaError(
          'Cannot resume structured output because pending executions do not share one originating turn and assistant message'
        );
      }
      structuredOutputObligation = new StructuredOutputObligation({
        turnId,
        outputFormat: configuredToolFormat,
      });
    }

    const requestPermissionFn = async (
      batch: Parameters<typeof params.permissionHandler.requestPermission>[0],
      signal?: AbortSignal
    ) =>
      params.permissionHandler.requestPermission(batch, {
        signal,
        sessionId,
      });

    const toolExecutionContext = {
      sessionId,
      requestPermissionFn,
      structuredOutputObligation,
    };

    await fetchFeatureFlagsBeforeTurn(undefined);

    // createAgentLoop() must stay inside this guarded block: if it (or the
    // setup above) throws, the outer finally still emits AgentTurnCompleted so
    // callers awaiting the turn (e.g. the foreground Task loop) cannot hang.
    const agentLoop = createAgentLoop({
      toolExecutionContext,
      systemPromptOverride: params.systemPromptOverride,
      getIdeClient: params.getIdeClient,
      getIdeState: params.getIdeState,
      drainAllQueuedUserMessages: callbacks?.drainAllQueuedUserMessages,
      onCoalescedUserMessagePersisted: turnCompletion.recordCoalescedMessageId,
      onQueuedUserMessageRejected: turnCompletion.recordRejectedMessageId,
      drainEndOfLoopQueuedUserMessage:
        callbacks?.drainEndOfLoopQueuedUserMessage,
      structuredOutputObligation,
    });

    // A spec approval pending when the process restarted resumes here, so
    // its new-session handoff has to start here too.
    let specPayload: ApprovedSpecNewSessionPayload | null = null;
    try {
      const runPromise = agentLoop.resumeLoop(turnId);

      if (callbacks?.onInterruptReady) {
        callbacks.onInterruptReady(agentLoop.stopAgent.bind(agentLoop));
      }

      // As in runAgentWithSession: the turn is over before the handoff below.
      await runPromise.finally(settleTurnEnd);
      turnCompletion.captureMetricLabels();
      specPayload = agentLoop.consumePendingSpecHandoff();
      if (agentLoop.didEndDueToPermissionRejection()) {
        fallbackCompletionReason = AgentTurnCompletionReason.PermissionRejected;
      } else if (agentLoop.state.error) {
        // Catch-site classification first; the flattened message string is
        // only a legacy fallback (see resolveTerminalErrorReason).
        fallbackCompletionReason =
          agentLoop.state.errorCompletionReason ??
          classifyAgentTurnCompletionReason(agentLoop.state.error);
      }
    } catch (err) {
      fallbackCompletionReason = resolveTerminalErrorReason(
        classifyAgentTurnCompletionReason(err),
        agentLoop.state.errorCompletionReason
      );
      logException(err, '[Daemon] resumeLoop failed');
    } finally {
      agentLoop.dispose();
    }

    if (specPayload) {
      try {
        await startApprovedSpecHandoff({
          payload: specPayload,
          callbacks,
          runInPlace: async (handoffPrompt) =>
            await runAgentWithSession(
              { ...params, prompt: handoffPrompt, messageId: generateUUID() },
              callbacks
            ),
        });
        fallbackCompletionReason = AgentTurnCompletionReason.SpecHandoff;
      } catch (err) {
        fallbackCompletionReason = classifyAgentTurnCompletionReason(err);
        agentEventBus.emit(AgentEvent.AgentError, { error: err, sessionId });
      }
    }
  } catch (err) {
    fallbackCompletionReason = classifyAgentTurnCompletionReason(err);
    logException(err, '[Daemon] Resume setup failed');
  } finally {
    settleTurnEnd();
    if (!turnCompletion.hasEmitted()) {
      await turnCompletion.emit(fallbackCompletionReason);
    }
    // Single terminal working-state commit for the resumed turn; see the
    // matching finally in runAgentWithSession for the ordering invariant.
    getSessionController().setWorkingState(DroidWorkingState.Idle);
  }
}

/**
 * The exit code a one-shot run reports from its main turn: 0 when it
 * completed, 1 otherwise. A signal overrides it (see
 * `waitForOwedWorkAfterMainTurn`).
 */
export function getMainTurnExitCode(
  mainTurnReason: AgentTurnCompletionReason | undefined
): number {
  return isSuccessfulTurnCompletionReason(mainTurnReason) ? 0 : 1;
}

/** Waits until all owed work is delivered or abandoned. */
async function drainUntilSettled(
  host: OneShotOwedWorkWaitParams['host'],
  settlement: OneShotOwedWorkWaitParams['settlement']
): Promise<OwedCompletionDrainAbandonReason | undefined> {
  try {
    await drainOwedWork({
      sources: settlement.sources,
      turns: host.turns,
      onAbandoned: (abandonment) => {
        settlement.noteAbandoned(abandonment);
        logWarn('[Daemon] Abandoning owed background work', {
          sessionId: host.sessionId,
          type: abandonment.kind,
          reason: abandonment.reason,
          count: abandonment.itemIds.length,
          durationMs: abandonment.waitedMs,
        });
      },
      abortSignal: settlement.interruptSignal,
    });
    return undefined;
  } catch (error) {
    logException(error, '[Daemon] Waiting for owed background work failed', {
      sessionId: host.sessionId,
    });
    return OwedCompletionDrainAbandonReason.WaitFailed;
  }
}

/**
 * The one exec wait every one-shot host calls once its own (argv/stdin) turn
 * has ended. Hosts supply only how a completion turn runs and the settlement
 * they created before that turn; this decides whether to wait, settles
 * everything the run is still owed, and returns the exit code, identically
 * in every output format:
 * - a successful main turn waits until all owed work is delivered or
 *   abandoned, then exits 0; a completion turn's outcome never changes the
 *   exit code (it already answered the caller's prompt);
 * - a main turn that ended on a denied permission or any other failure does
 *   not wait, settles all owed work as abandoned, and exits 1;
 * - a signal at any point since the settlement was created settles what is
 *   still owed as interrupted and exits with 128 + the signal number.
 */
export async function waitForOwedWorkAfterMainTurn({
  host,
  mainTurnReason,
  settlement,
}: OneShotOwedWorkWaitParams): Promise<number> {
  try {
    let exitCode = getMainTurnExitCode(mainTurnReason);
    let exitReason: OwedCompletionDrainAbandonReason | undefined;
    if (exitCode !== 0) {
      exitReason = isPermissionDenialTurnReason(mainTurnReason)
        ? OwedCompletionDrainAbandonReason.PermissionDenied
        : OwedCompletionDrainAbandonReason.MainTurnFailed;
    } else if (settlement.interruptedExitCode === undefined) {
      exitReason = await drainUntilSettled(host, settlement);
    }
    // A signal outranks every other outcome, including a failed main turn
    // that the signal itself cancelled.
    const { interruptedExitCode } = settlement;
    if (interruptedExitCode !== undefined) {
      exitCode = interruptedExitCode;
      exitReason = OwedCompletionDrainAbandonReason.Interrupted;
    }
    await settlement.settle(exitReason);
    return exitCode;
  } finally {
    settlement.dispose();
  }
}
