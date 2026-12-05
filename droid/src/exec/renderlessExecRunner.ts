import { DroidMode } from '@factory/common/shared';
import { isAuthenticationError } from '@factory/droid-core/llms/errors';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  ToolConfirmationOutcome,
} from '@factory/droid-sdk-core/protocol/droid';
import { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import {
  MessageContentBlockType,
  SystemNoticeKind,
  type MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFreshTokenWithSource } from '@factory/runtime/auth';
import { assertNever } from '@factory/utils/errors';
import { isCustomModelID } from '@factory/utils/llm';
import { getVisibleContent } from '@factory/utils/messages';

import type { ToolExecutionContext } from '@/agent/types';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import { getSessionController } from '@/controllers/SessionController';
import { AgentLoop } from '@/core/AgentLoop';
import type { SubmittedMessageRefusedError } from '@/core/errors';
import { takeLateToolCatalogWake } from '@/core/lateToolCatalogWake';
import { StructuredOutputObligation } from '@/core/StructuredOutputObligation';
import { runUserPromptSubmitHooks } from '@/core/userPromptSubmit';
import {
  getRuntimeAuthConfig,
  suppressAutomaticSettingsWrites,
} from '@/environment';
import {
  AgentEvent,
  agentEventBus,
  subscribeToAgentEvents,
} from '@/events/AgentEventBus';
import { ExecErrorCode } from '@/exec/enums';
import { convertBase64ImagesToStoredAttachments } from '@/exec/imageAttachments';
import {
  createOwedWorkSettlement,
  createOwedWorkSources,
  createTurnArrivalSignal,
} from '@/exec/owedWork';
import {
  composeEndOfTurnContinuations,
  createScriptRunsOutliveTurnContinuation,
  emitAgentTurnCompletedNotification,
  fetchFeatureFlagsBeforeTurn,
  getMainTurnExitCode,
  resolveAgentLoopTurnReason,
  waitForOwedWorkAfterMainTurn,
} from '@/exec/sharedAgentRunner';
import { classifyExecErrorCode } from '@/exec/streamJsonEventHelpers';
import type {
  ExecModelOptions,
  ExecRunnerProps,
  ExecRunResult,
  OwedWorkTurnResult,
} from '@/exec/types';
import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { isFusionContextSession } from '@/models/fusionSidekick';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import {
  getConversationStateManager,
  ConversationStateManager,
} from '@/services/ConversationStateManager';
import { registerLocalSessionTurnHost } from '@/services/daemon/sessionTurnDelivery';
import type { SessionTurnMessage } from '@/services/daemon/types';
import { shouldAutoRejectPermissionRequest } from '@/services/delegatedSession/detection';
import { maybeAutoRejectDelegatedPermission } from '@/services/delegatedSession/permissionGate';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { isSessionClosedAfterTurn } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import type { DroidMessageEvent } from '@/services/types';
import { recordPreTurnStep } from '@/telemetry/agent/AgentTelemetry';
import { PreTurnStep } from '@/telemetry/agent/enums';
import type {
  ImageAttachment,
  QueuedUserMessageRunParams,
} from '@/types/types';
import {
  classifyAgentTurnCompletionReason,
  isSuccessfulTurnCompletionReason,
} from '@/utils/agentTurnCompletion';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { SettingsModelChangeOrigin } from '@/utils/enums';
import { formatStartupError } from '@/utils/format';
import { createStructuredOutputContinuationProvider } from '@/utils/structuredOutput';
import { generateUUID } from '@/utils/uuid';

/**
 * The run's answer is its last assistant text after this run's prompt. The
 * transcript also holds every earlier turn of a resumed or multi-message
 * session, and none of their answers belong to this run: an empty answer stays
 * empty. Progress updates are interim notes, so they never replace that answer;
 * they stand in only when the final assistant message has no text of its own
 * (a turn that ended on an update).
 */
export function extractAssistantFinalText(
  events: DroidMessageEvent[],
  promptId: string
): string {
  const promptIndex = events.findIndex((e) => e.id === promptId);
  if (promptIndex === -1) return '';
  const texts: string[] = [];
  let finalMessageHasText = false;
  let finalMessageUpdates: string[] = [];
  for (const e of events.slice(promptIndex + 1)) {
    if (e.message.role !== 'assistant') continue;
    finalMessageHasText = false;
    finalMessageUpdates = [];
    const c = e.message.content as unknown;
    if (typeof c === 'string') {
      const t = c.trim();
      if (t) {
        texts.push(t);
        finalMessageHasText = true;
      }
      continue;
    }
    if (Array.isArray(c)) {
      const { parts, hasAnswerText } = getVisibleContent(
        c as Parameters<typeof getVisibleContent>[0]
      );
      finalMessageHasText = hasAnswerText;
      for (const part of parts) {
        const t = part.text.trim();
        if (!t) continue;
        if (part.kind === 'answer') texts.push(t);
        else finalMessageUpdates.push(t);
      }
    }
  }
  if (!finalMessageHasText && finalMessageUpdates.length > 0) {
    return finalMessageUpdates.join('\n\n');
  }
  return texts.length ? texts[texts.length - 1] : '';
}

/**
 * Exec shows no transcript, so the reasoning-level notice the session writes
 * is copied to stderr, where machine-readable output stays clean.
 */
function writeReasoningEffortPolicyNotices(sessionId: string): () => void {
  return subscribeToAgentEvents(AgentEvent.MessageCreated, (event) => {
    if (
      event.sessionId !== sessionId ||
      event.message.noticeKind !== SystemNoticeKind.ReasoningEffortDisabled
    ) {
      return;
    }
    for (const block of event.message.content) {
      if (block.type === MessageContentBlockType.Text) {
        process.stderr.write(`${block.text}\n`);
      }
    }
  });
}

export function countAssistantTurns(events: DroidMessageEvent[]): number {
  return events.filter((e) => e.message.role === 'assistant').length;
}

/**
 * Helper to create an addMessage function compatible with AgentLoopParams
 * using the ConversationStateManager directly.
 */
function createAddMessage(manager: ConversationStateManager): (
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

/**
 * For sessions that auto-reject permissions (read-only sessions and subagents
 * spawned by the Task tool under a renderless `droid exec` root), install a
 * `requestPermissionFn` that cancels permission-gated tool calls. ToolExecutor
 * then surfaces the per-tool denial via `buildDelegatedDenialMessage`. Without
 * this, these sessions would hit the non-interactive "immediate exit" branch in
 * ToolExecutor and crash the whole exec process (exit 1) as soon as any tool
 * needs approval.
 *
 * Uses the single {@link shouldAutoRejectPermissionRequest} predicate shared
 * with the daemon runners. It is autonomy-independent: a matching session
 * cancels at every autonomy level, and ToolExecutor surfaces each cancelled
 * call via `buildDelegatedDenialMessage` so the turn continues. When the
 * predicate returns false — a human
 * top-level `droid exec` — leave `toolExecutionContext` untouched so it falls
 * through to the existing "Re-run with --skip-permissions-unsafe" error, the
 * right UX for a human operator.
 */
function buildDelegatedAwareToolExecutionContext(
  toolExecutionContext: ExecRunnerProps['toolExecutionContext']
): ExecRunnerProps['toolExecutionContext'] {
  if (!shouldAutoRejectPermissionRequest()) {
    return toolExecutionContext;
  }
  const requestPermissionFn: NonNullable<
    ToolExecutionContext['requestPermissionFn']
  > = async (batch) =>
    maybeAutoRejectDelegatedPermission(batch, {
      shouldAutoReject: shouldAutoRejectPermissionRequest,
    }) ?? {
      outcome: ToolConfirmationOutcome.Cancel,
      approvedToolIds: [],
    };

  return {
    ...(toolExecutionContext ?? {}),
    requestPermissionFn,
  };
}

/** One background Task completion turn owed to the renderless session. */
interface PendingCompletionTurn extends SessionTurnMessage {
  resolve: () => void;
  reject: (error: unknown) => void;
}

/**
 * In-process queue of background completion turns for a renderless exec
 * session. `deliverSessionTurn` hands turns to `deliverTurn`; a live agent
 * run drains them mid-turn via `drainForLiveRun`, and the post-turn wait
 * serves the rest one turn at a time. Each delivery's promise settles
 * only once its turn outcome is durable (resolve) or provably not coming
 * from this process (reject), so the injector's retry and ledger logic
 * behave exactly as they do against a daemon-hosted parent.
 */
export class RenderlessCompletionTurnQueue {
  private readonly pending: PendingCompletionTurn[] = [];

  private readonly served: PendingCompletionTurn[] = [];

  readonly deliveredMessageIds = new Set<string>();

  private readonly arrivals = createTurnArrivalSignal();

  deliverTurn(params: SessionTurnMessage): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pending.push({ ...params, resolve, reject });
      this.arrivals.notify();
    });
  }

  hasPending(): boolean {
    return this.pending.length > 0;
  }

  /** Hand every pending turn to the live agent run (mid-turn injection). */
  drainForLiveRun(): QueuedUserMessageRunParams[] | null {
    if (this.pending.length === 0) {
      return null;
    }
    const drained = this.pending.splice(0);
    this.served.push(...drained);
    return drained.map((turn) => ({
      text: turn.text,
      ...(turn.content?.length ? { content: turn.content } : {}),
      ...(turn.images?.length ? { images: turn.images } : {}),
      messageId: turn.messageId,
      requestId: turn.messageId,
      role: turn.role,
      visibility: turn.visibility,
      ...(turn.lateToolCatalogWake
        ? { lateToolCatalogWake: turn.lateToolCatalogWake }
        : {}),
    }));
  }

  takeNextPending(): PendingCompletionTurn | undefined {
    const turn = this.pending.shift();
    if (turn) {
      this.served.push(turn);
    }
    return turn;
  }

  /** Withdraw a stable turn only before it is handed to AgentLoop. */
  cancelPending(messageId: string): boolean {
    const pendingIndex = this.pending.findIndex(
      (turn) => turn.messageId === messageId
    );
    const servedIndex = this.served.findIndex(
      (turn) => turn.messageId === messageId
    );
    const [turn] =
      pendingIndex >= 0
        ? this.pending.splice(pendingIndex, 1)
        : servedIndex >= 0
          ? this.served.splice(servedIndex, 1)
          : [];
    if (!turn) return false;
    turn.resolve();
    return true;
  }

  /** Turns handed to a run whose outcome has not been settled yet. */
  takeServed(): PendingCompletionTurn[] {
    return this.served.splice(0);
  }

  /** Resolves when a turn is enqueued or after timeoutMs, whichever first. */
  waitForPending(timeoutMs: number): Promise<void> {
    return this.pending.length > 0
      ? Promise.resolve()
      : this.arrivals.wait(timeoutMs);
  }

  rejectAll(error: unknown): void {
    const turns = [...this.pending.splice(0), ...this.served.splice(0)];
    for (const turn of turns) {
      turn.reject(error);
    }
  }
}

/**
 * Make `queue` the session's in-process turn host. A renderless root is the
 * live host for its session, so background completions must run on its loop;
 * routing them through the daemon client would load a second host for the
 * same session. The returned release unregisters the host, withdraws the
 * session's armed tool-catalog wake, and fails every turn it still holds.
 */
export function hostRenderlessCompletionTurns(
  sessionId: string,
  queue: RenderlessCompletionTurnQueue
): () => void {
  const unregister = registerLocalSessionTurnHost(sessionId, {
    deliverTurn: (params) => queue.deliverTurn(params),
    cancelTurn: (queuedMessageId) => queue.cancelPending(queuedMessageId),
  });
  return () => {
    unregister();
    // The arm outlives the loop that set it; without a host a settlement
    // could only queue the wake over the wire as an ordinary turn.
    takeLateToolCatalogWake(sessionId);
    queue.rejectAll(
      new MetaError(
        'Renderless exec exited before its background completion turn ran'
      )
    );
  };
}

export function requiresFactoryAuthForExecModel(
  modelId: string | null | undefined
): boolean {
  return modelId == null || !isCustomModelID(modelId);
}

/**
 * Run the exec agent imperatively using AgentLoop directly (no React/Ink).
 */
async function runExecAgent({
  sessionId,
  prompt,
  submittedPrompt,
  images,
  files,
  messageId,
  requestId,
  onExit,
  onMainTurnAssistantMessageCount,
  callbacks,
  toolExecutionContext,
  systemPromptOverride,
  persistentTurnQueue,
}: ExecRunnerProps & {
  submittedPrompt?: string;
  persistentTurnQueue?: RenderlessCompletionTurnQueue;
  onMainTurnAssistantMessageCount?: (count: number) => void;
}): Promise<void> {
  const manager = getConversationStateManager();
  const addMessage = createAddMessage(manager);

  const turnId = messageId ?? generateUUID();
  const sessionTags = getSessionService().getCurrentSessionTags();
  let wasCancelled = false;
  let appendedAssistantMessages = 0;
  const captureTurnMetrics = () => ({
    tokenUsageAtTurnStart: getSessionService().getInclusiveTokenUsage(),
    childTokenUsageAtTurnStart: getSessionService().getChildTokenUsage(),
    turnStartedAtMs: Date.now(),
  });
  let turnMetrics = captureTurnMetrics();
  const refusedMessages = new Map<string, SubmittedMessageRefusedError>();

  const completionTurnQueue =
    persistentTurnQueue ?? new RenderlessCompletionTurnQueue();
  const releaseTurnHost = persistentTurnQueue
    ? undefined
    : hostRenderlessCompletionTurns(sessionId, completionTurnQueue);
  const configuredOutputFormat =
    getExecRuntimeConfig().getStructuredOutputFormat();
  const structuredOutputObligation = configuredOutputFormat
    ? new StructuredOutputObligation({
        turnId,
        outputFormat: configuredOutputFormat,
      })
    : undefined;

  const effectiveToolExecutionContext = buildDelegatedAwareToolExecutionContext(
    {
      ...toolExecutionContext,
      structuredOutputObligation,
    }
  );

  const agentLoop = new AgentLoop({
    addMessage,
    updateAction: (actions) => manager.updateAction(actions),
    getConversationHistory: () => manager.getConversationHistory(),
    getRawConversationHistory: () => manager.getAllMessages(),
    isConversationEmpty: () => manager.isConversationEmpty(),
    messages: [],
    toolExecutionContext: effectiveToolExecutionContext,
    onCancellingChange: (isCancelling) => {
      if (isCancelling) {
        wasCancelled = true;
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
    setUiRenderCutoff: (cutoffMessageId) =>
      manager.setUiRenderCutoff(cutoffMessageId),
    drainAllQueuedUserMessages: () => completionTurnQueue.drainForLiveRun(),
    onAssistantMessageAppended: () => {
      appendedAssistantMessages += 1;
    },
    onSubmittedMessageRefused: (refusal) => {
      refusedMessages.set(refusal.messageId, refusal);
    },
    systemPromptOverride,
    getEndOfTurnContinuationMessage: composeEndOfTurnContinuations([
      ...(structuredOutputObligation
        ? [
            createStructuredOutputContinuationProvider(
              structuredOutputObligation
            ),
          ]
        : []),
      // A multi-message host keeps the session across its messages. A
      // one-shot run drains owed Task completions as further turns
      // whatever the session's tags, so a Task a Script detached still
      // has a reader and the close leaves it running.
      ...(!persistentTurnQueue && isSessionClosedAfterTurn(sessionTags)
        ? [createScriptRunsOutliveTurnContinuation(sessionId, 'interrupt')]
        : []),
    ]),
  });

  // Every physical turn ends here, main or drained, however it ended: what
  // the session still owes is settled first, then the turn emits a durable
  // completion, even without background deliveries. Coalesced deliveries
  // share that outcome rather than emitting twice.
  const settleTurn = async (params: {
    runTurnId: string;
    error?: unknown;
    reason?: AgentTurnCompletionReason;
  }): Promise<{
    persisted: boolean;
    reason: AgentTurnCompletionReason;
    turnAssistantMessageCount: number;
  }> => {
    const served = completionTurnQueue.takeServed();
    // A refused message took nothing. A resendable one leaves its id free once
    // its turn settles: a redelivery under it in a later turn is a fresh
    // submission.
    const refusals = new Map(refusedMessages);
    refusedMessages.clear();
    const turnAssistantMessageCount = appendedAssistantMessages;
    appendedAssistantMessages = 0;
    const loopTurnReason = resolveAgentLoopTurnReason(agentLoop, params.error);
    const reason = wasCancelled
      ? AgentTurnCompletionReason.Cancelled
      : (params.reason ?? loopTurnReason.reason);
    try {
      await emitAgentTurnCompletedNotification({
        sessionId,
        reason,
        usageLimit: loopTurnReason.usageLimit,
        callbacks,
        turnId: params.runTurnId,
        turnExit: agentLoop.consumeTurnExit(),
        coalescedMessageIds: served.map((turn) => turn.messageId),
        refusals: [...refusals.values()],
        structuredOutputObligation,
        loopReason: loopTurnReason.reason,
        reasonFromCatchSite: !wasCancelled && loopTurnReason.fromCatchSite,
        readTurnAssistantMessageCount: () => turnAssistantMessageCount,
        ...turnMetrics,
      });
      if (params.error !== undefined) {
        for (const turn of served) turn.reject(params.error);
        return { persisted: false, reason, turnAssistantMessageCount };
      }
      for (const turn of served) {
        const refused = refusals.get(turn.messageId);
        if (refused) {
          turn.reject(refused);
          continue;
        }
        completionTurnQueue.deliveredMessageIds.add(turn.messageId);
        turn.resolve();
      }
      return { persisted: true, reason, turnAssistantMessageCount };
    } catch (persistError) {
      logWarn('[Daemon] Failed to persist renderless turn outcome', {
        sessionId,
        cause: persistError,
      });
      for (const turn of served) {
        turn.reject(persistError);
      }
      return { persisted: false, reason, turnAssistantMessageCount };
    }
  };

  // Created before the main turn, so a signal at any point of the run
  // settles what is owed as interrupted.
  const owedWork = persistentTurnQueue
    ? undefined
    : createOwedWorkSettlement({
        sources: createOwedWorkSources({
          sessionId,
          deliveredMessageIds: completionTurnQueue.deliveredMessageIds,
          isFusionContext: () => isFusionContextSession(getSessionService()),
        }),
        processHost: getAgentProcessHost(),
      });
  const stopPolicyNotices = writeReasoningEffortPolicyNotices(sessionId);
  let runError: unknown;
  let mainTurnReason: AgentTurnCompletionReason | undefined;
  let mainTurnAssistantMessageCount = 0;
  // Completion turns reuse the loop, so the main turn's error is captured
  // before they can overwrite it: the result reports the caller's own turn.
  let mainTurnError: string | undefined;
  let mainTurnErrorCode: ExecErrorCode | undefined;
  let mainTurnHookReason: ExecRunResult['hookReason'];
  try {
    // Each turn holds the space sync poll; waiting for owed work does not.
    const endMainSpaceTurn = getSpaceSyncService().beginTurn(sessionId);
    const stopErrorTracking = subscribeToAgentEvents(
      AgentEvent.AgentError,
      (event) => {
        if (event.sessionId !== sessionId) return;
        const activeModel = getSessionService().getActiveModel();
        const code = classifyExecErrorCode(event.error, undefined, {
          isCustomModel: activeModel != null && isCustomModelID(activeModel),
        });
        if (code) mainTurnErrorCode = code;
      }
    );
    try {
      // Authority join (join-at-consumption): the turn must run under hydrated
      // org policy, not the bounded provisional startup resolution. The
      // precreated session pinned model/autonomy from provisional settings,
      // so they are re-validated against the hydrated policy before the turn.
      await recordPreTurnStep({
        step: PreTurnStep.OrgPolicyJoin,
        run: () => getSessionService().joinOrgPolicyBeforeTurn(turnId),
        labelsOf: (outcome) => ({ sessionId, turnId, outcome }),
      });

      // The run's stop reaches the turn from here: first through the
      // prompt's hooks, which it cancels, then through the loop.
      const promptStop = new AbortController();
      callbacks?.onInterruptReady?.(async () => promptStop.abort());
      const admission = await runUserPromptSubmitHooks({
        sessionId,
        messageId: turnId,
        prompt: submittedPrompt ?? prompt,
        hasImages: (images?.length ?? 0) > 0,
        abortSignal: promptStop.signal,
      });
      let hookContext: string | undefined;
      switch (admission.kind) {
        case 'admitted':
          ({ hookContext } = admission);
          break;
        case 'blocked':
          mainTurnReason = AgentTurnCompletionReason.PromptRejected;
          mainTurnHookReason = { noticeAppended: admission.noticeAppended };
          throw new MetaError(admission.reason);
        case 'stopped':
          // The stop is held for the turn: the turn opens, and the stop ends
          // it before a model request, as it ends one stopped in any window.
          break;
        default:
          assertNever(admission);
      }
      const runPromise = agentLoop.runAgentWithUserMessage({
        message: prompt,
        hookContext,
        images: await convertBase64ImagesToStoredAttachments(images),
        files,
        messageId: turnId,
        requestId,
      });

      callbacks?.onInterruptReady?.(agentLoop.stopAgent.bind(agentLoop));

      await runPromise;
      ({
        reason: mainTurnReason,
        turnAssistantMessageCount: mainTurnAssistantMessageCount,
      } = await settleTurn({ runTurnId: turnId }));
      onMainTurnAssistantMessageCount?.(mainTurnAssistantMessageCount);
    } catch (err) {
      runError = err;
      ({
        reason: mainTurnReason,
        turnAssistantMessageCount: mainTurnAssistantMessageCount,
      } = await settleTurn({
        runTurnId: turnId,
        error: err,
        reason: mainTurnReason,
      }));
      onMainTurnAssistantMessageCount?.(mainTurnAssistantMessageCount);
    } finally {
      stopErrorTracking();
      void endMainSpaceTurn();
    }
    mainTurnError = agentLoop.state.error ?? undefined;
    const { hookStop } = agentLoop;
    mainTurnHookReason ??= hookStop && {
      noticeAppended: hookStop.noticeAppended,
    };

    const runNextPendingTurn = async (): Promise<OwedWorkTurnResult> => {
      const turn = completionTurnQueue.takeNextPending();
      if (!turn) return { persisted: true };
      let error: unknown;
      const endSpaceTurn = getSpaceSyncService().beginTurn(sessionId);
      try {
        wasCancelled = false;
        turnMetrics = captureTurnMetrics();
        // Completion turns are agent output, which UserPromptSubmit never sees.
        await agentLoop.runAgentWithUserMessage({
          message: turn.text,
          ...(turn.content?.length ? { content: turn.content } : {}),
          ...(turn.images?.length ? { images: turn.images } : {}),
          messageId: turn.messageId,
          requestId: turn.messageId,
          role: turn.role,
          visibility: turn.visibility,
          ...(turn.lateToolCatalogWake
            ? { lateToolCatalogWake: turn.lateToolCatalogWake }
            : {}),
        });
      } catch (turnError) {
        error = turnError;
      } finally {
        void endSpaceTurn();
      }
      const { persisted, reason } = await settleTurn({
        runTurnId: turn.messageId,
        ...(error !== undefined ? { error } : {}),
      });
      return isSuccessfulTurnCompletionReason(reason)
        ? { persisted }
        : { persisted, failureReason: reason };
    };

    if (!owedWork) {
      // The stream-json host owns waiting and settlement across its
      // messages; this message only runs the completions that already landed.
      while (completionTurnQueue.hasPending()) await runNextPendingTurn();
    } else {
      // A signal exits through the shutdown coordinator with the code this
      // returns; the result still reports the main turn.
      await waitForOwedWorkAfterMainTurn({
        host: {
          sessionId,
          turns: {
            hasPendingTurn: () => completionTurnQueue.hasPending(),
            waitForPendingTurn: (timeoutMs) =>
              completionTurnQueue.waitForPending(timeoutMs),
            runNextPendingTurn,
          },
        },
        mainTurnReason,
        settlement: owedWork,
      });
    }
  } finally {
    stopPolicyNotices();
    owedWork?.dispose();
    releaseTurnHost?.();
    agentLoop.dispose();
    // Renderless exec drives AgentLoop directly, so this settle point owns
    // the turn's single terminal Idle publication (see sharedAgentRunner's
    // finally for the ordering invariant).
    getSessionController().setWorkingState(DroidWorkingState.Idle);

    const sessionService = getSessionService();
    const events = await sessionService.getAllMessageEvents(sessionId);
    const numTurns = countAssistantTurns(events);
    const isError = getMainTurnExitCode(mainTurnReason) !== 0;
    const isManagedModelAuthFailure =
      mainTurnReason === AgentTurnCompletionReason.ModelAuthenticationFailed &&
      !getRuntimeAuthConfig().airgapEnabled &&
      requiresFactoryAuthForExecModel(sessionService.getActiveModel());
    // AgentLoop resolves credential guidance from the live error; forbidden
    // model access keeps the backend's denial. Both win over stale answers.
    const finalText = isManagedModelAuthFailure
      ? isAuthenticationError(runError)
        ? getI18n().t('errors:agent.authError', {
            message: getAuthErrorMessage(),
          })
        : (mainTurnError ?? formatStartupError(runError))
      : mainTurnError ||
        (runError ? formatStartupError(runError) : '') ||
        extractAssistantFinalText(events, turnId);
    const completionReason = mainTurnReason ?? AgentTurnCompletionReason.Error;
    const activeModel = sessionService.getActiveModel();
    const errorCode = isError
      ? (mainTurnErrorCode ??
        classifyExecErrorCode(runError, completionReason, {
          isCustomModel: activeModel != null && isCustomModelID(activeModel),
        }))
      : undefined;
    onExit({
      finalText,
      numTurns,
      turnAssistantMessageCount: mainTurnAssistantMessageCount,
      isError,
      // Unset only when settling the turn itself threw.
      completionReason,
      ...(errorCode ? { errorCode } : {}),
      sessionId,
      hookReason: mainTurnHookReason,
    });
  }
}

/**
 * Admits a run on its loaded session, then applies the run's model flags over
 * the session's restored settings. Admission judges the model the flags would
 * set, so a run that may not start leaves the saved session untouched; the
 * refusal is returned for the caller to report.
 */
export async function prepareExecRun(
  sessionId: string,
  {
    modelId,
    reasoningEffort,
    specModelId,
    specReasoningEffort,
  }: ExecModelOptions
): Promise<ExecRunResult | undefined> {
  const sessionService = getSessionService();
  // Custom/BYOK models route directly to caller-owned providers and must not
  // require Factory auth.
  const runModelId = modelId ?? sessionService.getModel();
  const runtimeAuthConfig = getRuntimeAuthConfig();

  // Airgap mode forbids Factory's LLM proxy. If the resolved model is not
  // BYOK, refuse to start the run with a clear "switch to BYOK" message
  // instead of letting the SDK hit the proxy URL via global fetch.
  if (
    runtimeAuthConfig.airgapEnabled &&
    requiresFactoryAuthForExecModel(runModelId)
  ) {
    return {
      finalText: `Airgap Mode is enabled. Model "${runModelId ?? 'default'}" routes through Factory's LLM proxy and cannot be used. Configure a BYOK custom model in settings.json to continue. See https://docs.factory.ai/cli/byok/overview`,
      numTurns: 0,
      turnAssistantMessageCount: 0,
      isError: true,
      completionReason: AgentTurnCompletionReason.Error,
      sessionId,
    };
  }

  const authResult = await getFreshTokenWithSource(runtimeAuthConfig);
  if (!authResult && requiresFactoryAuthForExecModel(runModelId)) {
    return {
      finalText: getI18n().t('errors:agent.authError', {
        message: getAuthErrorMessage(),
      }),
      numTurns: 0,
      turnAssistantMessageCount: 0,
      isError: true,
      completionReason: AgentTurnCompletionReason.ModelAuthenticationFailed,
      errorCode: ExecErrorCode.AuthError,
      sessionId,
    };
  }

  if (modelId) {
    sessionService.setModel(modelId, reasoningEffort);
  } else if (reasoningEffort) {
    sessionService.setReasoningEffort(reasoningEffort);
  }
  // After the main model, so the spec model validates against it.
  if (specModelId) {
    sessionService.setSpecModeModel(
      specModelId as ModelID,
      specReasoningEffort
    );
  }
  return undefined;
}

/** Runs a turn on a session {@link prepareExecRun} admitted. */
export async function runRenderlessExec(params: {
  sessionId: string;
  prompt: string;
  /** `prompt` before slash-command or skill expansion; hooks see this. */
  submittedPrompt?: string;
  images?: ExecRunnerProps['images'];
  toolExecutionContext?: Partial<ToolExecutionContext>;
  callbacks?: ExecRunnerProps['callbacks'];
  systemPromptOverride?: string;
  /**
   * Set by multi-message hosts that keep the session's turn host across runs
   * (see `hostRenderlessCompletionTurns`). The run then serves only the
   * completion turns that already arrived instead of waiting for owed work;
   * later ones run with the next message, and the caller settles whatever is
   * still owed when its input closes.
   */
  persistentTurnQueue?: RenderlessCompletionTurnQueue;
}): Promise<ExecRunResult> {
  const {
    sessionId,
    prompt,
    submittedPrompt,
    images,
    callbacks,
    persistentTurnQueue,
    toolExecutionContext,
    systemPromptOverride,
  } = params;

  // Set Droid mode to Exec
  getDroidRuntimeService().setDroidMode(DroidMode.NonInteractiveCLI);

  CliTelemetryClient.getInstance().setDroidMode(DroidMode.NonInteractiveCLI);

  const settingsService = getSettingsService();
  const prevModel = settingsService.getModel();
  const prevReasoning = settingsService.getReasoningEffort();
  // Per-run suppression of automatic settings writes; mid-turn user-intent
  // writes (Allow-always grants) consult only the external prohibition via
  // areSettingsWritesProhibited(), so they persist through this window.
  const restoreAutomaticSettingsWrites = suppressAutomaticSettingsWrites();

  await fetchFeatureFlagsBeforeTurn(undefined);

  const restoreSettings = () => {
    try {
      // prevModel can come from the legacy-model upgrade layer; writing it
      // back unconditionally would persist the replacement to settings.json.
      if (
        settingsService.getModel() !== prevModel ||
        settingsService.getReasoningEffort() !== prevReasoning
      ) {
        settingsService.setModel(prevModel, {
          reasoningEffort: prevReasoning,
          origin: SettingsModelChangeOrigin.ExecRestore,
        });
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[exec] Failed to restore model settings: ${formatStartupError(err)}`
      );
    }
    restoreAutomaticSettingsWrites();
  };

  let mainTurnAssistantMessageCount = 0;
  return new Promise<ExecRunResult>((resolve) => {
    runExecAgent({
      sessionId,
      prompt,
      submittedPrompt,
      images: images ?? [],
      toolExecutionContext,
      callbacks,
      systemPromptOverride,
      persistentTurnQueue,
      onMainTurnAssistantMessageCount: (count) => {
        mainTurnAssistantMessageCount = count;
      },
      onExit: (result) => {
        restoreSettings();
        resolve(result);
      },
    }).catch((err) => {
      restoreSettings();
      const completionReason = classifyAgentTurnCompletionReason(err);
      const errorCode = classifyExecErrorCode(err, completionReason);
      resolve({
        finalText: `Error: ${err instanceof Error ? err.message : String(err)}`,
        numTurns: 0,
        turnAssistantMessageCount: mainTurnAssistantMessageCount,
        isError: true,
        completionReason,
        ...(errorCode ? { errorCode } : {}),
        sessionId,
      });
    });
  });
}
