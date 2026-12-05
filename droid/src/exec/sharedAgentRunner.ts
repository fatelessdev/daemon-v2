import {
  AgentTurnResultKind,
  type AgentTurnOutcomeEvent,
} from '@factory/common/session';
import { validateStructuredOutput } from '@factory/droid-core/llms/client/structured-output';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  type AgentTurnStopReason,
  type AgentTurnUsageLimit,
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
import { hasMissionV2SessionTag } from '@factory/utils/session';

import type {
  ApprovedSpecNewSessionPayload,
  ToolExecutionContext,
} from '@/agent/types';
import { getSessionController } from '@/controllers/SessionController';
import { AgentLoop } from '@/core/AgentLoop';
import type { SubmittedMessageRefusedError } from '@/core/errors';
import { StructuredOutputObligation } from '@/core/StructuredOutputObligation';
import type {
  AgentLoopParams,
  EndOfTurnContinuationResult,
} from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { OwedCompletionDrainAbandonReason } from '@/exec/enums';
import { convertBase64ImagesToStoredAttachments } from '@/exec/imageAttachments';
import {
  createSingleTurnOwedExecuteContinuation,
  drainOwedWork,
  stopScriptRunsAtSessionClose,
} from '@/exec/owedWork';
import type {
  AgentRunCallbacks,
  ExecRunResult,
  OneShotOwedWorkWaitParams,
  OpenedTurn,
  SharedAgentRunParams,
  TurnCompletion,
} from '@/exec/types';
import { MessageRole, MessageType } from '@/hooks/enums';
import { createSpecHandoffSession } from '@/hooks/spec-mode/createSpecImplementationSession';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { isFusionContextSession } from '@/models/fusionSidekick';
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
import { holdIdlePromptCachePrefix } from '@/services/promptCacheLifetime';
import { getSessionService } from '@/services/SessionService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import { getActiveTaskDeadlineAt } from '@/services/task-invocations/timeLimit';
import {
  ensureTurnStarted,
  recordPreTurnStep,
} from '@/telemetry/agent/AgentTelemetry';
import {
  AgentPhaseOutcome,
  AgentTurnKind,
  PreTurnStep,
  PreTurnStepOutcome,
} from '@/telemetry/agent/enums';
import type { AgentTurnExit } from '@/telemetry/agent/types';
import { emitAgentTurnCompletedMetrics } from '@/telemetry/agentTurnMetrics';
import type { ImageAttachment } from '@/types/types';
import {
  classifyAgentTurnCompletionReason,
  classifyAgentTurnUsageLimit,
  isPermissionDenialTurnReason,
  isSuccessfulTurnCompletionReason,
} from '@/utils/agentTurnCompletion';
import {
  persistSubagentTurnCompletion,
  sessionToolUsageReader,
} from '@/utils/sessionStateProgress';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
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
 * Refresh feature flags before a turn as a recorded pre-turn step: every turn
 * owner's flags wait goes through here. The turn runs on whatever flags are
 * in force either way: a failed refresh resolves with its fallback committed,
 * and a fetch that rejects before reaching that fallback (no principal)
 * leaves the previous flags or defaults in force. A resumed pending-tools
 * turn passes no `turnId`: the origin turn's first run already owns its
 * keyed sample, and the resume is not a new turn. Renderless exec passes none
 * either: it refreshes before its turn id exists.
 * The sample names the session current when the fetch ends: a load_session
 * can land while an uncached fetch awaits, and createAgentLoop() then runs
 * the turn under the moved-to session.
 */
export async function fetchFeatureFlagsBeforeTurn(
  turnId: string | undefined
): Promise<void> {
  await recordPreTurnStep({
    step: PreTurnStep.FeatureFlags,
    run: async () => {
      try {
        await fetchFeatureFlags();
      } catch {
        return PreTurnStepOutcome.Degraded;
      }
      return featureFlagsStepOutcome(getFeatureFlagsRefreshState());
    },
    labelsOf: (outcome) => ({
      sessionId: getSessionService().getCurrentSessionId() ?? undefined,
      turnId,
      outcome,
    }),
  });
}

interface TurnReason {
  reason: AgentTurnCompletionReason;
  /** Whether it is the one the loop classified at its catch site. */
  fromCatchSite: boolean;
  /** Kind classified from a thrown error, if that error decided the reason. */
  usageLimit?: AgentTurnUsageLimit;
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
  error: unknown,
  persisted?: AgentTurnCompletionReason
): TurnReason {
  const reason = classifyAgentTurnCompletionReason(error);
  if (reason === AgentTurnCompletionReason.Error && persisted) {
    return { reason: persisted, fromCatchSite: true };
  }
  return {
    reason,
    fromCatchSite: false,
    usageLimit:
      reason === AgentTurnCompletionReason.ModelUsageExhausted
        ? classifyAgentTurnUsageLimit(error)
        : undefined,
  };
}

/**
 * The terminal reason of a turn `agentLoop` ran: a run that threw `error`
 * reports what threw, then a turn that ended on a denied or unapprovable
 * permission, then a cancelled turn, then the loop's own error. The reason
 * the loop classified at its catch site outranks re-deriving one from
 * `state.error`, a flattened message string (see `resolveTerminalErrorReason`).
 */
export function resolveAgentLoopTurnReason(
  agentLoop: Pick<
    AgentLoop,
    | 'state'
    | 'didEndDueToPermissionRejection'
    | 'didEndEarlyForInsufficientPermission'
    | 'didEndCancelled'
  >,
  error?: unknown
): TurnReason {
  const catchSiteReason = agentLoop.state.errorCompletionReason;
  if (error !== undefined) {
    return resolveTerminalErrorReason(error, catchSiteReason);
  }
  if (
    agentLoop.didEndDueToPermissionRejection() ||
    agentLoop.didEndEarlyForInsufficientPermission()
  ) {
    return {
      reason: AgentTurnCompletionReason.PermissionRejected,
      fromCatchSite: false,
    };
  }
  if (agentLoop.didEndCancelled()) {
    return {
      reason: AgentTurnCompletionReason.Cancelled,
      fromCatchSite: false,
    };
  }
  if (agentLoop.state.error) {
    return {
      reason:
        catchSiteReason ??
        classifyAgentTurnCompletionReason(agentLoop.state.error),
      fromCatchSite: catchSiteReason !== undefined,
    };
  }
  return { reason: AgentTurnCompletionReason.Completed, fromCatchSite: false };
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
  /**
   * Why the turn's own process stopped it, from the exit path that completes
   * it. It annotates only a `ProcessExit` the host's override still decides,
   * so a Stop the host already took ends the turn `Cancelled`.
   */
  stopReason?: AgentTurnStopReason;
  usageLimit?: AgentTurnUsageLimit;
  tokenUsageAtTurnStart?: TokenUsage;
  childTokenUsageAtTurnStart?: TokenUsage;
  /** Wall clock starts when the turn opens, so blocked time is included. */
  turnStartedAtMs?: number;
  /**
   * Reads, as the completion is published, how many assistant messages the
   * turn's loop saved. It returns nothing on a completion the host forces as
   * its process exits: that turn was cut short, so its completion claims no
   * count. Absent when no loop ran, which counts as zero.
   */
  readTurnAssistantMessageCount?: () => number | undefined;
  /** What a completion reads; one emitted outside a run has no resting state to commit. */
  callbacks?: Pick<
    AgentRunCallbacks,
    'getTurnCompletion' | 'getMissingApproverSource' | 'getProcessStop'
  > & {
    /**
     * Settles what this completion answers: its run's
     * {@link OpenedTurn.settle}, or its emitter's own outside a run.
     */
    onTurnOutcome?: OpenedTurn['settle'];
  };
  turnId: string;
  /**
   * Message IDs accepted while this physical agent run was in flight. Those
   * messages are persisted into the active turn, so exact-delivery callers
   * need a completion marker for each accepted ID even though the agent emits
   * one shared outcome.
   */
  coalescedMessageIds?: Iterable<string>;
  /** Queued tool-catalog wakes the turn superseded; each completes as rejected. */
  rejectedMessageIds?: Iterable<string>;
  /** Outer Script calls the turn's close stopped before they completed. */
  stoppedScriptCalls?: Iterable<string>;
  /**
   * Messages the turn refused. A refusal completes as rejected, unless a
   * later submission under the same id may get past it: that id gets no
   * durable outcome, which would answer the submission as already done.
   */
  refusals?: Iterable<SubmittedMessageRefusedError>;
  structuredOutputObligation?: StructuredOutputObligation;
  turnExit?: AgentTurnExit;
  /**
   * Whether `reason` is the one the agent loop classified at its catch site,
   * so the loop's failure facts describe it.
   */
  reasonFromCatchSite?: boolean;
  metricLabels?: {
    modelId?: string;
    reasoningEffort?: ReasoningEffort;
  };
  /** The reason the agent loop reached, when the runner reports another `reason` in its place. */
  loopReason?: AgentTurnCompletionReason;
  /** True when settling a submission that never opened a foreground turn. */
  unstarted?: boolean;
  /** The session the turn's approved spec ran in place; reported only as a `SpecHandoff`. */
  newSessionId?: string;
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
  stopReason,
  usageLimit,
  tokenUsageAtTurnStart,
  childTokenUsageAtTurnStart,
  turnStartedAtMs,
  readTurnAssistantMessageCount,
  callbacks,
  turnId,
  coalescedMessageIds,
  rejectedMessageIds,
  stoppedScriptCalls,
  refusals,
  structuredOutputObligation,
  turnExit,
  reasonFromCatchSite,
  metricLabels,
  loopReason = reason,
  unstarted,
  newSessionId,
}: EmitAgentTurnCompletedNotificationParams): Promise<void> {
  // Durable outcomes span runner instances. A merely pending permission never
  // writes one; PermissionRejected is itself terminal for the exact turn.
  // A transcript that cannot be read records none, so the completion is
  // still emitted: the persist below retries and degrades the reason on
  // failure. The check blocks rather than yields: an exit's event-loop lag
  // can stall an async scan past the transcript freeze.
  const outcomeAlreadyPersisted = getSessionService()
    .readAgentTurnOutcomeTurnIdsSync({ sessionId, turnIds: new Set([turnId]) })
    .has(turnId);
  if (outcomeAlreadyPersisted) {
    callbacks?.onTurnOutcome?.({ sessionId, storedTurnIds: new Set([turnId]) });
    // The bus notification is skipped too, so without this log a suppressed
    // completion (e.g. a second host stamped the outcome first) is invisible.
    logWarn(
      '[Daemon] Turn outcome already persisted; skipping AgentTurnCompleted emission',
      { sessionId, messageId: turnId }
    );
    return;
  }

  const decided = callbacks?.getTurnCompletion?.(reason, turnExit) ?? {
    reason,
  };
  const completion: TurnCompletion =
    stopReason && decided.reason === AgentTurnCompletionReason.ProcessExit
      ? { ...decided, stopReason }
      : decided;
  let outcome: AgentTurnOutcomeEvent;
  let resolvedUsageLimit = reasonFromCatchSite
    ? turnExit?.usageLimit
    : usageLimit;
  try {
    outcome = resolveConfiguredTurnOutcome({
      turnId,
      structuredOutputObligation,
      reason: completion.reason,
    });
  } catch (error) {
    const failure = resolveTerminalErrorReason(error);
    outcome = {
      type: 'agent_turn_outcome',
      turnId,
      reason: failure.reason,
      resultKind: structuredOutputObligation
        ? AgentTurnResultKind.Null
        : AgentTurnResultKind.Text,
    };
    resolvedUsageLimit = failure.usageLimit;
  }
  const resolvedReason = outcome.reason;
  const usageLimitMetadata =
    resolvedReason === AgentTurnCompletionReason.ModelUsageExhausted &&
    resolvedUsageLimit !== undefined
      ? { usageLimit: resolvedUsageLimit }
      : {};
  // A stop reason explains only the reason it was written with: a
  // structured-output verdict that replaced the reason leaves it off. The
  // Script calls the close cut are a fact of the turn, so they stay beside
  // any reason. The Task ledger row is the one durable home of both; the
  // transcript receipt is the outcome alone.
  const stoppedCalls = Array.from(stoppedScriptCalls ?? []);
  const written: TurnCompletion = {
    ...(outcome.reason === completion.reason
      ? completion
      : { reason: outcome.reason }),
    ...(stoppedCalls.length > 0 && { stoppedScriptCalls: stoppedCalls }),
  };
  // Every Task row this turn ends takes the same stats, summarized from the
  // child's whole transcript.
  const readToolUsage = sessionToolUsageReader(sessionId);
  const completionMetadataPersisted = await persistSubagentTurnCompletion({
    sessionId,
    turnId,
    completion: written,
    readToolUsage,
  });
  // The other prompts this turn settles, each with the one ending its Task
  // row and its receipt take. They are read once the turn's own row is
  // written, since the turn can take or refuse a prompt meanwhile. A refused
  // prompt was never taken, so its refusal replaces the turn's ending for it,
  // and a refusal a resend may get past is no ending at all.
  const refused = [...(refusals ?? [])];
  const settled = new Map<string, TurnCompletion>();
  for (const absorbedMessageId of coalescedMessageIds ?? []) {
    settled.set(absorbedMessageId, written);
  }
  for (const rejectedMessageId of [
    ...(rejectedMessageIds ?? []),
    ...refused.map((refusal) => refusal.messageId),
  ]) {
    settled.set(rejectedMessageId, {
      reason: AgentTurnCompletionReason.PromptRejected,
    });
  }
  const resendable = new Set(
    refused
      .filter((refusal) => refusal.resendable)
      .map((refusal) => refusal.messageId)
  );
  for (const resendableMessageId of resendable) {
    settled.delete(resendableMessageId);
  }
  // A refused submission of the turn's own is already its outcome's reason.
  settled.delete(turnId);
  if (!completionMetadataPersisted) {
    outcome = {
      ...outcome,
      reason: AgentTurnCompletionReason.CompletionPersistenceFailed,
    };
  }
  let storedTurnIds: ReadonlySet<string> = new Set();
  if (completionMetadataPersisted) {
    const storedOutcomes: AgentTurnOutcomeEvent[] = [
      ...(resendable.has(turnId)
        ? []
        : [{ ...outcome, ...usageLimitMetadata }]),
      ...[...settled].map(
        ([promptMessageId, promptCompletion]): AgentTurnOutcomeEvent => ({
          type: 'agent_turn_outcome',
          turnId: promptMessageId,
          reason: promptCompletion.reason,
          resultKind: AgentTurnResultKind.Null,
          ...(promptCompletion.reason ===
            AgentTurnCompletionReason.ModelUsageExhausted &&
            usageLimitMetadata),
        })
      ),
    ];
    const persistTurnOutcomes = async (): Promise<boolean> => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          return await getSessionService().appendAgentTurnOutcomes({
            sessionId,
            outcomes: storedOutcomes,
          });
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
      const receiptsStored =
        storedOutcomes.length > 0 && (await persistTurnOutcomes());
      // A Task row left Running would hold the child against another
      // parent's resume until its process lease lapsed, so each prompt's row
      // ends through the write the turn's own row ends through. It ends only
      // once the receipts are stored, which a frozen transcript never does:
      // they say which reply is the prompt's, and a parent that finds an
      // ended row delivers the reply it reads then. A row that cannot be
      // ended stays Running beside its receipt, and its parent's recovery
      // ends it from that.
      if (receiptsStored) {
        storedTurnIds = new Set(storedOutcomes.map((stored) => stored.turnId));
        for (const [promptMessageId, promptCompletion] of settled) {
          await persistSubagentTurnCompletion({
            sessionId,
            turnId: promptMessageId,
            completion: promptCompletion,
            readToolUsage,
          });
        }
      }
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
  // Ahead of the usage flush too, which already reaches clients.
  callbacks?.onTurnOutcome?.({ sessionId, storedTurnIds });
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
  // A completion can settle after load_session moved this process to another
  // session, so the totals are read for the session the turn belongs to.
  const { inclusive: cumulativeTokenUsage, child: cumulativeChildTokenUsage } =
    await sessionService.getSessionUsageTotals(sessionId);
  const durationMs = Math.max(0, Date.now() - (turnStartedAtMs ?? Date.now()));
  agentEventBus.emit(AgentEvent.AgentTurnCompleted, {
    sessionId,
    reason: outcome.reason,
    ...(outcome.reason === written.reason &&
      written.stopReason && { stopReason: written.stopReason }),
    ...(outcome.reason === resolvedReason && usageLimitMetadata),
    ...(written.stoppedScriptCalls && {
      stoppedScriptCalls: written.stoppedScriptCalls,
    }),
    // The host's stop latch, a structured-output verdict, and a failed
    // completion write each replace Completed after the loop's exit was read.
    ...(outcome.reason === AgentTurnCompletionReason.Completed &&
      turnExit?.naturalStop && { naturalStop: true as const }),
    turnId,
    ...(unstarted && { unstarted: true }),
    ...(outcome.reason === AgentTurnCompletionReason.SpecHandoff &&
      newSessionId && { newSessionId }),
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
    turnAssistantMessageCount: readTurnAssistantMessageCount
      ? readTurnAssistantMessageCount()
      : 0,
  });
  sessionService.reportRemoteDelegationTurnOutcome(sessionId, outcome.reason);
  void reportMissionAgentTurnOutcome({
    sessionId,
    reason: outcome.reason,
    // The loop's sentence belongs to the reason it classified, unreplaced.
    modelRefusal:
      reasonFromCatchSite && outcome.reason === reason
        ? turnExit?.modelRefusal
        : undefined,
  });
  const resolvedMetricLabels = metricLabels ?? readTurnMetricLabels();
  // Each step above can replace the reason the one before it reported, so
  // one earlier reason alone can hide the rest of the chain.
  // An in-flight cancellation can leave the runner's reason at Completed.
  // That is its fallback, not an observed completion.
  const loopEndedCancelled =
    turnExit?.phaseOutcome === AgentPhaseOutcome.Cancelled;
  const originalOutcome = [
    ...new Set([loopReason, reason, completion.reason, resolvedReason]),
  ]
    .filter(
      (earlier) =>
        earlier !== outcome.reason &&
        !(loopEndedCancelled && earlier === AgentTurnCompletionReason.Completed)
    )
    .join(',');
  emitAgentTurnCompletedMetrics({
    sessionId,
    turnId,
    reason: outcome.reason,
    turnStartedAtMs,
    turnExit,
    // The facts describe the request the loop classified its reason from,
    // so they go only with that reason, unreplaced.
    failureFacts:
      reasonFromCatchSite && outcome.reason === reason
        ? turnExit?.failureFacts
        : undefined,
    // The one-shot runner's latch never clears, so the source is recorded only
    // while the reported outcome is the one that latch produces.
    noApproverSource:
      outcome.reason === AgentTurnCompletionReason.NoApproverAvailable
        ? callbacks?.getMissingApproverSource?.()
        : undefined,
    // A run that names no stop of its own ends with its process's exit.
    processStop:
      outcome.reason === AgentTurnCompletionReason.ProcessExit
        ? (callbacks?.getProcessStop?.() ?? {
            cause: getShutdownCoordinator().exitCause,
            timedOut: false,
          })
        : undefined,
    modelId: resolvedMetricLabels.modelId,
    reasoningEffort: resolvedMetricLabels.reasoningEffort,
    ...(originalOutcome !== '' && { originalOutcome }),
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

/** How the turn ended: what its loop recorded, or why its process stopped it. */
type TurnEnding = Pick<
  EmitAgentTurnCompletedNotificationParams,
  | 'loopReason'
  | 'turnExit'
  | 'stopReason'
  | 'reasonFromCatchSite'
  | 'usageLimit'
  | 'newSessionId'
>;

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
  emit: (
    defaultReason: AgentTurnCompletionReason,
    readEnding?: () => TurnEnding
  ) => Promise<void>;
  recordAssistantMessageAppended: () => void;
  getAssistantMessageCount: () => number;
  recordCoalescedMessageId: (messageId: string) => void;
  recordRejectedMessageId: (messageId: string) => void;
  recordRefusedMessage: (refusal: SubmittedMessageRefusedError) => void;
  recordStoppedScriptCalls: (toolUseIds: readonly string[]) => void;
} {
  let emission: Promise<void> | undefined;
  let turnAssistantMessageCount = 0;
  const coalescedMessageIds = new Set<string>();
  const rejectedMessageIds = new Set<string>();
  const stoppedScriptCalls = new Set<string>();
  const refusals: SubmittedMessageRefusedError[] = [];
  // The emitter is constructed as the turn opens, which is also the instant
  // the token baselines above are sampled, so one clock covers both.
  const turnStartedAtMs = Date.now();
  let metricLabels: ReturnType<typeof readTurnMetricLabels> | undefined;
  const captureMetricLabels = (): void => {
    metricLabels ??= readTurnMetricLabels();
  };

  // Assigned once `emit` exists. A host can force the completion from inside
  // `onTurnOpened`, before it has returned the turn, so the readers below
  // look it up when they run.
  let openedOnHost: OpenedTurn | undefined;
  const complete = async (
    defaultReason: AgentTurnCompletionReason,
    ending?: TurnEnding
  ): Promise<void> => {
    captureMetricLabels();
    await emitAgentTurnCompletedNotification({
      sessionId,
      reason: defaultReason,
      tokenUsageAtTurnStart,
      childTokenUsageAtTurnStart,
      turnStartedAtMs,
      readTurnAssistantMessageCount: () =>
        ending?.stopReason === undefined
          ? turnAssistantMessageCount
          : undefined,
      callbacks: {
        ...callbacks,
        onTurnOutcome: (outcome) => openedOnHost?.settle(outcome),
      },
      turnId,
      coalescedMessageIds,
      rejectedMessageIds,
      stoppedScriptCalls,
      refusals,
      structuredOutputObligation: getStructuredOutputObligation?.(),
      metricLabels,
      ...ending,
    });
    holdIdlePromptCachePrefix(sessionId, {
      subagentsRunning: () =>
        getBackgroundTaskCompletionInjector().hasRunningChildren(sessionId),
    });
  };
  // A second caller, the host's exit or the turn's own end, joins the first
  // emission, so an exit waits for a completion already being written.
  // Only the call that starts the emission reads the loop's exit, which is
  // consumed on read.
  const emit = (
    defaultReason: AgentTurnCompletionReason,
    readEnding?: () => TurnEnding
  ): Promise<void> => {
    emission ??= complete(defaultReason, readEnding?.()).finally(() =>
      openedOnHost?.close()
    );
    return emission;
  };
  openedOnHost = callbacks?.onTurnOpened?.(
    (stopReason) =>
      emit(AgentTurnCompletionReason.ProcessExit, () => ({ stopReason })),
    sessionId
  );

  return {
    emit,
    captureMetricLabels,
    recordAssistantMessageAppended: () => {
      turnAssistantMessageCount += 1;
    },
    getAssistantMessageCount: () => turnAssistantMessageCount,
    recordCoalescedMessageId: (messageId) => {
      coalescedMessageIds.add(messageId);
    },
    recordRejectedMessageId: (messageId) => {
      rejectedMessageIds.add(messageId);
    },
    recordRefusedMessage: (refusal) => {
      refusals.push(refusal);
      callbacks?.onSubmittedMessageRefused?.(refusal);
    },
    recordStoppedScriptCalls: (toolUseIds) => {
      for (const toolUseId of toolUseIds) stoppedScriptCalls.add(toolUseId);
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
 *
 * `cancellation` is the stop's strength: a `kill` also stops the Tasks the
 * runs detached, for a session nothing reads after this turn, and an
 * `interrupt` leaves them running. `recordStoppedScriptCalls` receives the
 * outer Script calls the close stopped, for a host whose turn's completion
 * carries them.
 */
export function createScriptRunsOutliveTurnContinuation(
  sessionId: string,
  cancellation: 'interrupt' | 'kill',
  recordStoppedScriptCalls?: (toolUseIds: readonly string[]) => void
): EndOfTurnContinuation {
  return async () => {
    const toolUseIds =
      getScriptRunsIfStarted()?.takeScriptsToRemindAtTurnEnd(sessionId) ?? [];
    if (toolUseIds.length > 0) {
      return wrapInSystemReminder(
        getScriptRunsOutliveTurnReminderText(toolUseIds)
      );
    }
    const stoppedScriptCalls = await stopScriptRunsAtSessionClose(
      sessionId,
      cancellation
    );
    recordStoppedScriptCalls?.(stoppedScriptCalls);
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
  onAssistantMessageAppended: () => void;
  onCoalescedUserMessagePersisted?: AgentLoopParams['onCoalescedUserMessagePersisted'];
  onQueuedUserMessageRejected?: AgentLoopParams['onQueuedUserMessageRejected'];
  onSubmittedMessageRefused?: AgentLoopParams['onSubmittedMessageRefused'];
  onScriptCallsStopped: (toolUseIds: readonly string[]) => void;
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
  const singleTurnHost = isSingleTurnHostSession(sessionTags);

  // Promised background Execute completions go first in a session whose host
  // reads only one turn, so the turn's final answer, structured output
  // included, comes after them. Structured output's correction reminder then
  // owns the turn end until the result is recorded, after which each live
  // Script run gets its one reminder.
  const getEndOfTurnContinuationMessage = composeEndOfTurnContinuations([
    ...(sessionId && singleTurnHost
      ? [
          createSingleTurnOwedExecuteContinuation({
            sessionId,
            cancelSignal: cancellation.signal,
            getDeadlineAtMs: () =>
              getActiveTaskDeadlineAt(
                sessionService.getCurrentSessionTags(),
                Date.now()
              ),
            isFusionContext: () => isFusionContextSession(sessionService),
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
      ? [
          // The caller of a single-turn host reads that one turn, so its
          // completion is the one that names the calls the close stopped.
          singleTurnHost
            ? createScriptRunsOutliveTurnContinuation(
                sessionId,
                'kill',
                opts.onScriptCallsStopped
              )
            : createScriptRunsOutliveTurnContinuation(sessionId, 'interrupt'),
        ]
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
    appendThinkingDelta: (blockIndex, delta, progressUpdate) =>
      manager.appendThinkingDelta(blockIndex, delta, progressUpdate),
    markThinkingComplete: (blockIndex, durationMs) =>
      manager.markThinkingComplete(blockIndex, durationMs),
    markTextComplete: (blockIndex) => manager.markTextComplete(blockIndex),
    finalizeAssistantMessage: (params) =>
      manager.finalizeAssistantMessage(params),
    discardInFlightAssistantMessage:
      manager.createDiscardInFlightAssistantMessage(sessionId),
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
    onAssistantMessageAppended: opts.onAssistantMessageAppended,
    onCoalescedUserMessagePersisted: opts.onCoalescedUserMessagePersisted,
    onQueuedUserMessageRejected: opts.onQueuedUserMessageRejected,
    onSubmittedMessageRefused: opts.onSubmittedMessageRefused,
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
 * the turn ends as failed rather than as a handoff. Also rejects for a
 * Workstreams planning session, whose spec is implemented in place.
 */
async function startApprovedSpecHandoff({
  payload,
  planningSessionId,
  callbacks,
  runInPlace,
}: {
  payload: ApprovedSpecNewSessionPayload;
  planningSessionId: string;
  callbacks?: AgentRunCallbacks;
  runInPlace: (prompt: string) => Promise<ExecRunResult>;
}): Promise<{
  handedOffToClient: boolean;
  inPlace?: { newSessionId: string; result: ExecRunResult };
}> {
  if (
    hasMissionV2SessionTag(
      getSessionService().getSessionTags(planningSessionId)
    )
  ) {
    throw new MetaError(
      getI18n().t('common:appMessages.workstreamSpecInPlace')
    );
  }
  if (
    (await callbacks?.handOffSpecToClient?.(payload, planningSessionId)) ??
    false
  ) {
    return { handedOffToClient: true };
  }
  const { newSessionId, handoff } = await createSpecHandoffSession(
    payload,
    getSessionService().getToolRestrictions(planningSessionId)
  );
  callbacks?.onSpecHandoffSessionLoaded?.();

  logInfo('[Daemon] Spec handoff: new session created', {
    newSessionId,
    state: payload.autonomyLevel,
  });

  return {
    handedOffToClient: false,
    inPlace: { newSessionId, result: await runInPlace(handoff.userMessage) },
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
 * const adapter = new JsonRpcProtocolAdapter(controller, wire, getTurnPhase);
 * const permissionHandler = new PermissionRequestHandler(async (batch) => {
 *   // Mode-specific permission UI
 *   return { outcome: 'proceed_once' };
 * });
 *
 * const result = await runAgentWithSession(
 *   { prompt: "Hello", permissionHandler },
 *   { commitRestingWorkingState: () => adapter.commitRestingWorkingState() }
 * );
 * ```
 */
export async function runAgentWithSession(
  params: SharedAgentRunParams,
  callbacks: AgentRunCallbacks
): Promise<ExecRunResult> {
  const {
    prompt,
    content,
    images = [],
    files,
    permissionHandler,
    resolveSystemPrompt,
    messageId,
    requestId,
    role,
    visibility,
    userMessageSource,
    sender,
    author,
    mentions,
    docCommentThread,
    replyTo,
    lateToolCatalogWake,
    getIdeClient,
    getIdeState,
    outputFormat,
    hookContext,
    mcpStatusWarning,
    factoryTraceParentContext,
    activeFile,
    literalText,
    boundSessionId,
  } = params;

  const sessionService = getSessionService();
  const sessionId = sessionService.getCurrentSessionId();

  if (!sessionId) {
    throw new Error(getI18n().t('common:execRunner.noActiveSessionController'));
  }
  const systemPromptOverride = resolveSystemPrompt?.();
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
  let fallbackCompletionReason: TurnReason = {
    reason: AgentTurnCompletionReason.Error,
    fromCatchSite: false,
  };
  // Kept for the outer catch and finally below, which are otherwise scoped
  // away from the loop and could not read what it recorded.
  let activeAgentLoop: AgentLoop | undefined;
  const endSpaceTurn = getSpaceSyncService().beginTurn(sessionId);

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
      onAssistantMessageAppended: turnCompletion.recordAssistantMessageAppended,
      onCoalescedUserMessagePersisted: turnCompletion.recordCoalescedMessageId,
      onQueuedUserMessageRejected: turnCompletion.recordRejectedMessageId,
      onSubmittedMessageRefused: turnCompletion.recordRefusedMessage,
      onScriptCallsStopped: turnCompletion.recordStoppedScriptCalls,
      drainEndOfLoopQueuedUserMessage:
        callbacks?.drainEndOfLoopQueuedUserMessage,
      structuredOutputObligation,
    });
    activeAgentLoop = agentLoop;

    // Collect result from agent run
    let runError: unknown;
    let specHandoffInPlace:
      | { newSessionId: string; result: ExecRunResult }
      | undefined;
    let specHandedOffToClient = false;
    let disposed = false;
    // A handoff that rejects lands in `runError`, which classifies the
    // handoff failure and no longer says what the loop itself reached.
    let reasonBeforeSpecHandoff: AgentTurnCompletionReason | undefined;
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
        mentions,
        docCommentThread,
        replyTo,
        lateToolCatalogWake,
        outputFormat,
        hookContext,
        mcpStatusWarning,
        activeFile,
        literalText,
        boundSessionId,
      });

      if (callbacks?.onInterruptReady) {
        callbacks.onInterruptReady(agentLoop.stopAgent.bind(agentLoop));
      }

      await runPromise;
      // Capture the effective model before a spec handoff can switch the
      // SessionService to the newly created implementation session.
      turnCompletion.captureMetricLabels();

      // Check for pending spec-to-new-session handoff.
      // When ExitSpecMode is approved with proceed_new_session, the agent loop stops
      // and stores the handoff payload. We create a new session and continue there.
      const specPayload = agentLoop.consumePendingSpecHandoff();
      if (specPayload) {
        reasonBeforeSpecHandoff = resolveAgentLoopTurnReason(agentLoop).reason;
        const handoffOutcome = await startApprovedSpecHandoff({
          payload: specPayload,
          planningSessionId: sessionId,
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
                resolveSystemPrompt,
                getIdeClient,
                getIdeState,
                factoryTraceParentContext,
              },
              callbacks
            );
          },
        });
        specHandedOffToClient = handoffOutcome.handedOffToClient;
        specHandoffInPlace = handoffOutcome.inPlace;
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

    if (specHandoffInPlace) {
      const { newSessionId, result } = specHandoffInPlace;
      fallbackCompletionReason = {
        reason: AgentTurnCompletionReason.SpecHandoff,
        fromCatchSite: false,
      };
      await emitAgentTurnCompleted(
        AgentTurnCompletionReason.SpecHandoff,
        () => ({
          loopReason: reasonBeforeSpecHandoff,
          turnExit: agentLoop.consumeTurnExit(),
          newSessionId,
        })
      );
      return result;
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
    const defaultCompletionReason: TurnReason =
      specHandedOffToClient && !runError
        ? {
            reason: AgentTurnCompletionReason.SpecHandoff,
            fromCatchSite: false,
          }
        : resolveAgentLoopTurnReason(agentLoop, runError || undefined);
    fallbackCompletionReason = defaultCompletionReason;
    await emitAgentTurnCompleted(defaultCompletionReason.reason, () => ({
      loopReason: reasonBeforeSpecHandoff,
      reasonFromCatchSite: defaultCompletionReason.fromCatchSite,
      usageLimit: defaultCompletionReason.usageLimit,
      turnExit: agentLoop.consumeTurnExit(),
    }));

    logInfo('[Daemon] Agent run complete', {
      sessionId,
      isError,
      numTurns,
    });

    return {
      finalText,
      numTurns,
      turnAssistantMessageCount: turnCompletion.getAssistantMessageCount(),
      isError,
      completionReason: defaultCompletionReason.reason,
      sessionId,
    };
  } catch (error) {
    fallbackCompletionReason = resolveTerminalErrorReason(
      error,
      activeAgentLoop?.state.errorCompletionReason
    );
    throw error;
  } finally {
    try {
      await emitAgentTurnCompleted(fallbackCompletionReason.reason, () => ({
        reasonFromCatchSite: fallbackCompletionReason.fromCatchSite,
        usageLimit: fallbackCompletionReason.usageLimit,
        turnExit: activeAgentLoop?.consumeTurnExit(),
      })).finally(() => {
        callbacks.commitRestingWorkingState();
      });
    } finally {
      void endSpaceTurn();
    }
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
    | 'resolveSystemPrompt'
    | 'getIdeClient'
    | 'getIdeState'
    | 'mcpStatusWarning'
  > & { turnId: string },
  callbacks: AgentRunCallbacks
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
  const {
    turnId,
    mcpStatusWarning,
    permissionHandler,
    resolveSystemPrompt,
    getIdeClient,
    getIdeState,
  } = params;
  const systemPromptOverride = resolveSystemPrompt?.();
  let structuredOutputObligation: StructuredOutputObligation | undefined;
  let activeAgentLoop: AgentLoop | undefined;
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
  let fallbackCompletionReason: TurnReason = {
    reason: AgentTurnCompletionReason.Completed,
    fromCatchSite: false,
  };
  const endSpaceTurn = getSpaceSyncService().beginTurn(sessionId);
  let reasonBeforeSpecHandoff: AgentTurnCompletionReason | undefined;
  let specHandoffSessionId: string | undefined;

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
      systemPromptOverride,
      getIdeClient: params.getIdeClient,
      getIdeState: params.getIdeState,
      drainAllQueuedUserMessages: callbacks?.drainAllQueuedUserMessages,
      onAssistantMessageAppended: turnCompletion.recordAssistantMessageAppended,
      onCoalescedUserMessagePersisted: turnCompletion.recordCoalescedMessageId,
      onQueuedUserMessageRejected: turnCompletion.recordRejectedMessageId,
      onSubmittedMessageRefused: turnCompletion.recordRefusedMessage,
      onScriptCallsStopped: turnCompletion.recordStoppedScriptCalls,
      drainEndOfLoopQueuedUserMessage:
        callbacks?.drainEndOfLoopQueuedUserMessage,
      structuredOutputObligation,
    });
    activeAgentLoop = agentLoop;

    // A spec approval pending when the process restarted resumes here, so
    // its new-session handoff has to start here too.
    let specPayload: ApprovedSpecNewSessionPayload | null = null;
    try {
      const runPromise = agentLoop.resumeLoop(turnId, mcpStatusWarning);

      if (callbacks?.onInterruptReady) {
        callbacks.onInterruptReady(agentLoop.stopAgent.bind(agentLoop));
      }

      await runPromise;
      turnCompletion.captureMetricLabels();
      specPayload = agentLoop.consumePendingSpecHandoff();
      fallbackCompletionReason = resolveAgentLoopTurnReason(agentLoop);
    } catch (err) {
      fallbackCompletionReason = resolveAgentLoopTurnReason(agentLoop, err);
      logException(err, '[Daemon] resumeLoop failed');
    } finally {
      agentLoop.dispose();
    }

    if (specPayload) {
      // Both outcomes of the handoff step replace the reason the resumed
      // loop reached.
      reasonBeforeSpecHandoff = fallbackCompletionReason.reason;
      try {
        const handoffOutcome = await startApprovedSpecHandoff({
          payload: specPayload,
          planningSessionId: sessionId,
          callbacks,
          runInPlace: async (handoffPrompt) =>
            await runAgentWithSession(
              {
                prompt: handoffPrompt,
                messageId: generateUUID(),
                permissionHandler,
                resolveSystemPrompt,
                getIdeClient,
                getIdeState,
              },
              callbacks
            ),
        });
        specHandoffSessionId = handoffOutcome.inPlace?.newSessionId;
        fallbackCompletionReason = {
          reason: AgentTurnCompletionReason.SpecHandoff,
          fromCatchSite: false,
        };
      } catch (err) {
        fallbackCompletionReason = resolveTerminalErrorReason(err);
        agentEventBus.emit(AgentEvent.AgentError, { error: err, sessionId });
      }
    }
  } catch (err) {
    fallbackCompletionReason = resolveTerminalErrorReason(err);
    logException(err, '[Daemon] Resume setup failed');
  } finally {
    try {
      await turnCompletion
        .emit(fallbackCompletionReason.reason, () => ({
          loopReason: reasonBeforeSpecHandoff,
          reasonFromCatchSite: fallbackCompletionReason.fromCatchSite,
          usageLimit: fallbackCompletionReason.usageLimit,
          turnExit: activeAgentLoop?.consumeTurnExit(),
          newSessionId: specHandoffSessionId,
        }))
        .finally(() => {
          callbacks.commitRestingWorkingState();
        });
    } finally {
      void endSpaceTurn();
    }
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
      ...(isFusionContextSession(getSessionService()) && {
        isParentBusy: () =>
          host.isAgentLoopInProgress?.() === true ||
          getBackgroundTaskCompletionInjector().hasWorkingAwaitedChild(
            host.sessionId
          ),
      }),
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
