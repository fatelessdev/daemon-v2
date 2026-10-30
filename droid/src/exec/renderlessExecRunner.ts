import { DroidMode } from '@factory/common/shared';
import { isAuthenticationError } from '@factory/droid-core/llms/errors';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  ToolConfirmationOutcome,
} from '@factory/droid-sdk-core/protocol/droid';
import { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import {
  AutonomyMode,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFreshTokenWithSource } from '@factory/runtime/auth';
import { fetchFeatureFlags } from '@factory/runtime/feature-flags';
import { isCustomModelID } from '@factory/utils/llm';

import type { ToolExecutionContext } from '@/agent/types';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import { getSessionController } from '@/controllers/SessionController';
import { AgentLoop } from '@/core/AgentLoop';
import { takeLateToolCatalogWake } from '@/core/lateToolCatalogWake';
import { StructuredOutputObligation } from '@/core/StructuredOutputObligation';
import {
  getRuntimeAuthConfig,
  suppressAutomaticSettingsWrites,
} from '@/environment';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { convertBase64ImagesToStoredAttachments } from '@/exec/imageAttachments';
import {
  captureTurnEndFinality,
  createOwedWorkSettlement,
  createOwedWorkSources,
  createSingleTurnOwedExecuteContinuation,
  createTurnArrivalSignal,
} from '@/exec/owedWork';
import {
  composeEndOfTurnContinuations,
  createScriptRunsOutliveTurnContinuation,
  emitAgentTurnCompletedNotification,
  getMainTurnExitCode,
  resolveAgentLoopTurnReason,
  waitForOwedWorkAfterMainTurn,
} from '@/exec/sharedAgentRunner';
import type {
  ExecEventCallbacks,
  ExecOptions,
  ExecRunnerProps,
  ExecRunResult,
  OwedWorkTurnResult,
} from '@/exec/types';
import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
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
import {
  isSessionClosedAfterTurn,
  isTurnEndFinalSession,
} from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { DroidMessageEvent } from '@/services/types';
import type {
  ImageAttachment,
  QueuedUserMessageRunParams,
} from '@/types/types';
import { isSuccessfulTurnCompletionReason } from '@/utils/agentTurnCompletion';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { SettingsModelChangeOrigin } from '@/utils/enums';
import { formatStartupError } from '@/utils/format';
import { createStructuredOutputContinuationProvider } from '@/utils/structuredOutput';
import { generateUUID } from '@/utils/uuid';

import type { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

function extractAssistantFinalText(events: DroidMessageEvent[]): string {
  const texts: string[] = [];
  for (const e of events) {
    if (e.message.role !== 'assistant') continue;
    const c = e.message.content as unknown;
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
  return texts.length ? texts[texts.length - 1] : '';
}

function countAssistantTurns(events: DroidMessageEvent[]): number {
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
 * cancels at every autonomy level. ToolExecutor decides whether that
 * cancellation is recoverable. When the predicate returns false — a human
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
  prompt,
  images,
  files,
  messageId,
  requestId,
  onExit,
  execEventCallbacks,
  toolExecutionContext,
  systemPromptOverride,
  persistentTurnQueue,
}: ExecRunnerProps & {
  persistentTurnQueue?: RenderlessCompletionTurnQueue;
}): Promise<void> {
  const manager = getConversationStateManager();
  const addMessage = createAddMessage(manager);

  const turnId = messageId ?? generateUUID();
  const sessionId = getSessionService().getCurrentSessionId();
  const sessionTags = getSessionService().getCurrentSessionTags();
  const captureTurnFinality = () =>
    sessionId ? captureTurnEndFinality(sessionId) : undefined;
  let settleTurnEnd = captureTurnFinality();
  let wasCancelled = false;
  // Aborted on the first cancellation request and never reset, so a hold that
  // starts after a stop was requested still sees it.
  const cancellation = new AbortController();
  const captureTurnMetrics = () => ({
    tokenUsageAtTurnStart: getSessionService().getInclusiveTokenUsage(),
    childTokenUsageAtTurnStart: getSessionService().getChildTokenUsage(),
    turnStartedAtMs: Date.now(),
  });
  let turnMetrics = captureTurnMetrics();

  const completionTurnQueue =
    persistentTurnQueue ?? new RenderlessCompletionTurnQueue();
  const releaseTurnHost =
    sessionId && !persistentTurnQueue
      ? hostRenderlessCompletionTurns(sessionId, completionTurnQueue)
      : undefined;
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
        cancellation.abort();
      }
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
    setUiRenderCutoff: (cutoffMessageId) =>
      manager.setUiRenderCutoff(cutoffMessageId),
    drainAllQueuedUserMessages: () => completionTurnQueue.drainForLiveRun(),
    systemPromptOverride,
    ...(sessionId
      ? {
          getEndOfTurnContinuationMessage: composeEndOfTurnContinuations([
            // A turn-end-final session's promised background Execute
            // completions are folded into the turn ahead of its final answer
            // (see captureTurnEndFinality). Every other session keeps the
            // post-turn drain, so the gate is isTurnEndFinalSession rather
            // than isSingleTurnHostSession: the broader predicate would also
            // cover `droid exec -s` on a Task-child or mission-worker session,
            // which drains its completions as new turns.
            ...(isTurnEndFinalSession(sessionTags)
              ? [
                  createSingleTurnOwedExecuteContinuation({
                    sessionId,
                    cancelSignal: cancellation.signal,
                  }),
                ]
              : []),
            ...(structuredOutputObligation
              ? [
                  createStructuredOutputContinuationProvider(
                    structuredOutputObligation
                  ),
                ]
              : []),
            // A multi-message host keeps the session across its messages.
            ...(!persistentTurnQueue && isSessionClosedAfterTurn(sessionTags)
              ? [createScriptRunsOutliveTurnContinuation(sessionId)]
              : []),
          ]),
        }
      : {}),
  });

  // Every physical turn ends here, main or drained, however it ended: what
  // the session still owes is settled first, then the turn emits a durable
  // completion, even without background deliveries. Coalesced deliveries
  // share that outcome rather than emitting twice.
  const settleTurn = async (params: {
    runTurnId: string;
    error?: unknown;
  }): Promise<{ persisted: boolean; reason: AgentTurnCompletionReason }> => {
    // Served turns are taken first: a final turn end withdraws the queue's
    // still-pending completions, and must not reach the ones this turn ran.
    const served = completionTurnQueue.takeServed();
    settleTurnEnd?.();
    const reason = wasCancelled
      ? AgentTurnCompletionReason.Cancelled
      : resolveAgentLoopTurnReason(agentLoop, params.error);
    if (!sessionId) {
      const noSession = new MetaError(
        'Renderless exec has no session to persist completion turns into'
      );
      for (const turn of served) {
        turn.reject(noSession);
      }
      return { persisted: false, reason };
    }
    try {
      await emitAgentTurnCompletedNotification({
        sessionId,
        reason,
        turnId: params.runTurnId,
        coalescedMessageIds: served.map((turn) => turn.messageId),
        structuredOutputObligation,
        ...turnMetrics,
      });
      if (params.error !== undefined) {
        for (const turn of served) turn.reject(params.error);
        return { persisted: false, reason };
      }
      for (const turn of served) {
        completionTurnQueue.deliveredMessageIds.add(turn.messageId);
        turn.resolve();
      }
      return { persisted: true, reason };
    } catch (persistError) {
      logWarn('[Daemon] Failed to persist renderless turn outcome', {
        sessionId,
        cause: persistError,
      });
      for (const turn of served) {
        turn.reject(persistError);
      }
      return { persisted: false, reason };
    }
  };

  // Created before the main turn, so a signal at any point of the run
  // settles what is owed as interrupted.
  const owedWork =
    sessionId && !persistentTurnQueue
      ? createOwedWorkSettlement({
          sources: createOwedWorkSources({
            sessionId,
            deliveredMessageIds: completionTurnQueue.deliveredMessageIds,
          }),
          processHost: getAgentProcessHost(),
        })
      : undefined;
  let runError: unknown;
  let mainTurnReason: AgentTurnCompletionReason | undefined;
  // Completion turns reuse the loop, so the main turn's error is captured
  // before they can overwrite it: the result reports the caller's own turn.
  let mainTurnError: string | undefined;
  try {
    try {
      // Authority join (join-at-consumption): the turn must run under hydrated
      // org policy, not the bounded provisional startup resolution. The
      // precreated session pinned model/autonomy from provisional settings,
      // so they are re-validated against the hydrated policy before the turn.
      await getSessionService().joinOrgPolicyBeforeTurn();

      const runPromise = agentLoop.runAgentWithUserMessage({
        message: prompt,
        images: await convertBase64ImagesToStoredAttachments(images),
        files,
        messageId: turnId,
        requestId,
      });

      if (execEventCallbacks?.onNewInterruptFunctionReady) {
        execEventCallbacks.onNewInterruptFunctionReady(
          agentLoop.stopAgent.bind(agentLoop)
        );
      }

      await runPromise;
      ({ reason: mainTurnReason } = await settleTurn({ runTurnId: turnId }));
    } catch (err) {
      runError = err;
      ({ reason: mainTurnReason } = await settleTurn({
        runTurnId: turnId,
        error: err,
      }));
    }
    mainTurnError = agentLoop.state.error ?? undefined;

    const runNextPendingTurn = async (): Promise<OwedWorkTurnResult> => {
      const turn = completionTurnQueue.takeNextPending();
      if (!turn) return { persisted: true };
      let error: unknown;
      try {
        wasCancelled = false;
        turnMetrics = captureTurnMetrics();
        settleTurnEnd = captureTurnFinality();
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
      }
      const { persisted, reason } = await settleTurn({
        runTurnId: turn.messageId,
        ...(error !== undefined ? { error } : {}),
      });
      return isSuccessfulTurnCompletionReason(reason)
        ? { persisted }
        : { persisted, failureReason: reason };
    };

    if (persistentTurnQueue) {
      // The stream-json host owns waiting and settlement across its
      // messages; this message only runs the completions that already landed.
      while (completionTurnQueue.hasPending()) await runNextPendingTurn();
    } else if (sessionId && owedWork) {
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
    owedWork?.dispose();
    releaseTurnHost?.();
    agentLoop.dispose();
    // Renderless exec drives AgentLoop directly, so this settle point owns
    // the turn's single terminal Idle publication (see sharedAgentRunner's
    // finally for the ordering invariant).
    getSessionController().setWorkingState(DroidWorkingState.Idle);

    const sessionService = getSessionService();
    const exitSessionId =
      sessionService.getCurrentSessionId() ||
      (await sessionService.createNewSession({ firstUserMessage: prompt }));
    const events = await sessionService.getAllMessageEvents(exitSessionId);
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
        extractAssistantFinalText(events);
    onExit({ finalText, numTurns, isError, sessionId: exitSessionId });
  }
}

/**
 * Decide whether to apply the caller-supplied autonomy mode to the session
 * started by `runRenderlessExec`.
 *
 * Preserve spec mode only when the caller explicitly asked for it via
 * `--use-spec` / `--spec-model` on this invocation. Otherwise, always apply
 * the caller-supplied autonomy mode, even if the freshly-created session
 * inherited `interactionMode=Spec` from the user's global session defaults.
 *
 * Before this predicate was tightened, any subagent spawned via the Task
 * tool (which passes `--auto high` via task-cli.ts) would silently stay in
 * spec mode when the user's default `sessionDefaultSettings.interactionMode`
 * was Spec. That left the subagent with `autonomyLevel=Off` and
 * `interactionMode=Spec`, so every Edit/Create/Execute tool call required
 * confirmation and was then auto-rejected by the delegated-session
 * permission gate, blocking the subagent from making progress.
 */
export function shouldApplyExecAutonomyMode(opts: {
  useSpec?: boolean;
  specModelId?: string;
}): boolean {
  return !(opts.useSpec || opts.specModelId);
}

export async function runRenderlessExec(params: {
  sessionId: string;
  prompt: string;
  images?: ExecRunnerProps['images'];
  opts: ExecOptions;
  toolExecutionContext?: Partial<ToolExecutionContext>;
  execEventCallbacks?: ExecEventCallbacks;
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
    images,
    execEventCallbacks,
    persistentTurnQueue,
    opts: {
      modelId,
      reasoningEffort,
      specModelId,
      specReasoningEffort,
      useSpec,
      autoLevel,
      autonomyMode,
    },
    toolExecutionContext,
    systemPromptOverride,
  } = params;

  // Validate that at least one of autonomyMode or autoLevel is provided
  if (!autonomyMode && !autoLevel) {
    return {
      finalText:
        'Error: Either autonomyMode or autoLevel must be specified in ExecOptions. ' +
        'Example: { autonomyMode: AutonomyMode.AutoMedium } or { autoLevel: "medium" }',
      numTurns: 0,
      isError: true,
      sessionId,
    };
  }
  // Prefer autonomyMode over autoLevel (autoLevel is deprecated but still supported)
  // Map AutonomyLevel values ('low', 'medium', 'high') to AutonomyMode values ('auto-low', 'auto-medium', 'auto-high')
  let effectiveAutonomyMode: AutonomyMode;
  if (autonomyMode) {
    effectiveAutonomyMode = autonomyMode;
  } else if (autoLevel === 'low') {
    effectiveAutonomyMode = AutonomyMode.AutoLow;
  } else if (autoLevel === 'medium') {
    effectiveAutonomyMode = AutonomyMode.AutoMedium;
  } else if (autoLevel === 'high') {
    effectiveAutonomyMode = AutonomyMode.AutoHigh;
  } else {
    // Fallback to AutoLow if autoLevel has an invalid value
    effectiveAutonomyMode = AutonomyMode.AutoLow;
  }

  // Set Droid mode to Exec
  getDroidRuntimeService().setDroidMode(DroidMode.NonInteractiveCLI);

  CliTelemetryClient.getInstance().setDroidMode(DroidMode.NonInteractiveCLI);

  // Not a process.env write: the bootstrap credential warmup has already
  // captured the environment, and the agent loop can only join it while the
  // environment still matches.
  getExecRuntimeConfig().setTargetAutonomyMode(effectiveAutonomyMode);

  // Enable spec mode if requested or if spec model is provided
  // This must come after main model is set but before spec model is set
  // Use setInteractionMode to preserve the autonomy level
  if (useSpec || specModelId) {
    getSessionService().setInteractionMode(DroidInteractionMode.Spec);
  }

  // Check both the CLI --model flag and the effective session model (for
  // resumed sessions where --model is not re-specified). Custom/BYOK models
  // route directly to caller-owned providers and must not require Factory auth.
  const effectiveModelId = modelId ?? getSessionService().getModel();
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const requiresFactoryAuth =
    !runtimeAuthConfig.airgapEnabled &&
    requiresFactoryAuthForExecModel(effectiveModelId);

  // Airgap mode forbids Factory's LLM proxy. If the resolved model is not
  // BYOK, refuse to start the run with a clear "switch to BYOK" message
  // instead of letting the SDK hit the proxy URL via global fetch.
  if (
    runtimeAuthConfig.airgapEnabled &&
    requiresFactoryAuthForExecModel(effectiveModelId)
  ) {
    return {
      finalText: `Airgap Mode is enabled. Model "${effectiveModelId ?? 'default'}" routes through Factory's LLM proxy and cannot be used. Configure a BYOK custom model in settings.json to continue. See https://docs.factory.ai/cli/byok/overview`,
      numTurns: 0,
      isError: true,
      sessionId,
    };
  }

  const authResult = await getFreshTokenWithSource(runtimeAuthConfig);

  // Check if we have any authentication method
  if (!authResult && requiresFactoryAuth) {
    return {
      finalText: getI18n().t('errors:agent.authError', {
        message: getAuthErrorMessage(),
      }),
      numTurns: 0,
      isError: true,
      sessionId, // Use provided session ID if any, otherwise empty
    };
  }

  // Session should already be created/loaded by the caller (via SessionController)
  // - CLI exec command: uses SessionController.createSession() or ensureSessionLoaded()
  const sessionService = getSessionService();

  const settingsService = getSettingsService();
  const prevModel = settingsService.getModel();
  const prevReasoning = settingsService.getReasoningEffort();
  const prevAutonomyMode = getSessionService().getCurrentAutonomyMode();
  // Snapshot before runExecAgent, which clears the flag via useAgent.
  const sessionWasResumed = sessionService.isSessionResumed();
  // Per-run suppression of automatic settings writes; mid-turn user-intent
  // writes (Allow-always grants) consult only the external prohibition via
  // areSettingsWritesProhibited(), so they persist through this window.
  const restoreAutomaticSettingsWrites = suppressAutomaticSettingsWrites();

  // See `shouldApplyExecAutonomyMode`: inherited spec mode must not block
  // the caller-supplied autonomy.
  if (shouldApplyExecAutonomyMode({ useSpec, specModelId })) {
    sessionService.setAutonomyMode(effectiveAutonomyMode);
  }

  // Set main model and reasoning effort AFTER loading session to ensure CLI flags
  // take precedence over restored session settings
  if (modelId) {
    sessionService.setModel(modelId, reasoningEffort);
  } else if (reasoningEffort) {
    sessionService.setReasoningEffort(reasoningEffort);
  }

  // Configure spec model AFTER setting spec mode and main model
  // This ensures proper validation with main model's reasoning effort
  if (specModelId) {
    sessionService.setSpecModeModel(
      specModelId as ModelID,
      specReasoningEffort
    );
  }

  try {
    await fetchFeatureFlags();
  } catch {
    // Feature flags will use cached/default values
  }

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
      // Restore autonomy only for resumed sessions so `--auto` is one-shot;
      // fresh sessions (including task-cli subagents) persist what they ran under.
      if (sessionWasResumed) {
        getSessionService().setAutonomyMode(prevAutonomyMode);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[exec] Failed to restore model settings: ${formatStartupError(err)}`
      );
    }
    restoreAutomaticSettingsWrites();
  };

  return new Promise<ExecRunResult>((resolve) => {
    runExecAgent({
      prompt,
      images: images ?? [],
      toolExecutionContext,
      execEventCallbacks,
      systemPromptOverride,
      persistentTurnQueue,
      onExit: (result) => {
        restoreSettings();
        resolve({ ...result, sessionId: sessionId! });
      },
    }).catch((err) => {
      restoreSettings();
      resolve({
        finalText: `Error: ${err instanceof Error ? err.message : String(err)}`,
        numTurns: 0,
        isError: true,
        sessionId: sessionId!,
      });
    });
  });
}
