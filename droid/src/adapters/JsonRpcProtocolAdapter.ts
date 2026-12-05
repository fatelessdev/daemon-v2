import { visibleMessageContent } from '@factory/daemon-sdk';
import {
  isFactoryDisplayable402,
  isTimeoutError,
} from '@factory/droid-core/llms/errors';
import {
  AskUserResultSchema,
  DROID_RUNNING_STATES,
  DroidClientMethod,
  DroidWorkingState,
  projectDroidMessageForPeer,
  SessionNotificationType,
  ToolConfirmationOutcome,
  ToolConfirmationDetailsSchema,
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
  DroidErrorType,
  RequestPermissionResultSchema,
  type ToolConfirmationInfo,
  type ToolConfirmationListItem,
  type WorkingStateActivity,
  type SessionNotificationParams,
  type SessionPage,
  type SessionPageNotification,
  type DisconnectEvent,
  type SettingsUpdatedNotification,
  type CreateMessageNotification,
  type ToolResultNotification,
  type ErrorNotification,
  type HookExecutionStartedNotification,
  type RequestPermissionRequest,
  type AskUserRequest,
  type AskUserResult,
  type PickOptionsRequest,
  type PickOptionsRequestParams,
  type PickOptionsResult,
  PickOptionsResultSchema,
  type SandboxStatus,
  type AvailableModelConfig,
  type SessionBackgroundProcessesSnapshot,
  SessionTitleUpdateType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageVisibility,
  FactoryDroidMessage,
  type MessageAuthor,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  JsonRpcBaseResponseFailure,
  JsonRpcBaseResponseSuccess,
  JsonRpcErrorCode,
  type TraceContextMeta,
  type JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY,
  EXIT_SPEC_MODE_PLAN_DRAFT_TRUNCATED_INPUT_KEY,
  parseAskUserAnswerMessageId,
  parseAskUserReceiptMessageId,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import {
  OtelTracing,
  SpanName,
  SpanEvent,
  SpanAttribute,
} from '@factory/logging/tracing';
import { isNewSessionOutcome } from '@factory/utils';
import { getAllowedAutonomyLevels } from '@factory/utils/autonomy';
import { projectProgressUpdatesAsText } from '@factory/utils/messages';

import type { PermissionResponse, ToolConfirmationBatch } from '@/agent/types';
import {
  SessionController,
  type SessionSettings,
} from '@/controllers/SessionController';
import {
  AgentEvent,
  type AgentEventPayloads,
  agentEventBus,
  subscribeToMultipleAgentEvents,
} from '@/events/AgentEventBus';
import { MAX_FIRST_USER_MESSAGE_TITLE_LENGTH } from '@/events/constants';
import { TurnPhase } from '@/exec/enums';
import {
  countOwedBackgroundWork,
  hasQueuedBackgroundCompletion,
  isAwaitingOwnBackgroundWork,
  reportedActivity,
} from '@/exec/owedWork';
import type { JsonRpcWire } from '@/exec/wire/types';
import { HookStopError } from '@/hooks/errors';
import { getScriptRunsIfStarted } from '@/repl/ScriptRuns';
import { captureAgentLiveness } from '@/runtime/agent/AgentRuntimeScope';
import type { QueuedAskUserResponse } from '@/services/askUser/types';
import {
  closeQueuedAskUserSet,
  releaseQueuedAskUserRequest,
} from '@/services/AskUserAnswerStore';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import { BACKGROUND_PROCESSES_NOTIFICATION_DEBOUNCE_MS } from '@/services/constants';
import { missionAgentAttentionKind } from '@/services/mission-v2/session';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { formatToolRoundtripFailure } from '@/utils/toolRoundtripFailure';
import { ToolRoundtripFailureSource } from '@/utils/toolRoundtripFailure/enums';
import type { ToolRoundtripFailure } from '@/utils/toolRoundtripFailure/types';
import { generateUUID } from '@/utils/uuid';

/**
 * Pending permission request tracking
 */
interface PendingPermissionRequest {
  sessionId: string;
  request: RequestPermissionRequest;
  timestamp: number;
}

interface PendingAskUserRequest {
  sessionId: string;
  request: AskUserRequest;
  timestamp: number;
}

/**
 * Every tool id a permission request covers. The resolver confirms these ids
 * back to the daemon, which drops its buffered answer for each of them.
 */
function requestedToolUseIds(request: RequestPermissionRequest): string[] {
  return request.params.toolUses.map(({ toolUse }) => toolUse.id);
}

/**
 * The session's background processes as its clients list them: the commands
 * the tracker holds, then the Script runs that outlived their call.
 */
export function sessionBackgroundProcesses(
  sessionId: string
): SessionBackgroundProcessesSnapshot {
  const snapshot = backgroundProcessTracker.getSessionSnapshot(sessionId);
  const scripts =
    getScriptRunsIfStarted()?.backgroundProcesses(sessionId) ?? [];
  return { ...snapshot, processes: [...snapshot.processes, ...scripts] };
}

/**
 * A queued question set: the agent does not wait on it, so it neither
 * changes the working state nor asks for attention, and it stays pending
 * across turns and interrupts until the user submits it.
 */
function isQueuedAskUserRequest(pending: PendingAskUserRequest): boolean {
  return pending.request.params.blocking === false;
}

/**
 * Progress merges into the input it streamed so far, so a finished spec plan
 * would otherwise keep resending the draft it replaces on every later update.
 */
function withoutSupersededSpecPlanDraft(
  toolName: string,
  input: Record<string, unknown>
): Record<string, unknown> {
  if (
    toolName !== TOOL_LLM_ID_EXIT_SPEC_MODE ||
    typeof input.plan !== 'string' ||
    (!(EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY in input) &&
      !(EXIT_SPEC_MODE_PLAN_DRAFT_TRUNCATED_INPUT_KEY in input))
  ) {
    return input;
  }
  const finished = { ...input };
  delete finished[EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY];
  delete finished[EXIT_SPEC_MODE_PLAN_DRAFT_TRUNCATED_INPUT_KEY];
  return finished;
}

interface PendingPickOptionsRequest {
  sessionId: string;
  request: PickOptionsRequest;
  timestamp: number;
}

/** The mission notifications that carry mission state; a heartbeat carries none. */
const MISSION_STATE_NOTIFICATION_TYPES: ReadonlySet<SessionNotificationType> =
  new Set([
    SessionNotificationType.MISSION_STATE_CHANGED,
    SessionNotificationType.MISSION_FEATURES_CHANGED,
    SessionNotificationType.MISSION_PROGRESS_ENTRY,
    SessionNotificationType.MISSION_WORKER_STARTED,
    SessionNotificationType.MISSION_WORKER_COMPLETED,
  ]);

const IDLE_RECHECK_MS = 500;

/** What the daemon is told of a session's working state. */
interface WorkingStateReport {
  state: DroidWorkingState;
  activity: WorkingStateActivity | undefined;
  /** Only an Idle carries it: the background work it still owes. */
  backgroundWork: number | undefined;
  /** True for synthetic rest pulses emitted when no turn started. */
  synthetic?: boolean;
}

/**
 * How a session the daemon was told nothing about reads: plain Idle, owing
 * nothing.
 */
const UNTOLD_REPORT: WorkingStateReport = {
  state: DroidWorkingState.Idle,
  activity: undefined,
  backgroundWork: 0,
};

/**
 * JsonRpcProtocolAdapter translates AgentEventBus events to JSON-RPC protocol.
 *
 * This adapter subscribes to the shared event bus and emits JSON-RPC notifications
 * to its wire. It handles all protocol-specific formatting while delegating business
 * logic to SessionController and other shared components.
 *
 * Usage:
 * ```typescript
 * const adapter = new JsonRpcProtocolAdapter(
 *   sessionController,
 *   wire,
 *   () => turnPhase
 * );
 * // Events from agentEventBus are automatically translated to JSON-RPC
 *
 * // Handle permission requests
 * adapter.handlePermissionResponse(requestId, outcome);
 *
 * // Clean up when done
 * adapter.dispose();
 * ```
 */
export class JsonRpcProtocolAdapter {
  /**
   * Mission notifications published so far. Every one passes this adapter, so
   * a count that did not move across a read of the mission's files means the
   * read missed none.
   */
  missionNotificationsPublished = 0;

  /**
   * The hook starts published so far with no end published after them, by
   * hook id, in the order they were published.
   */
  readonly runningHooks = new Map<string, HookExecutionStartedNotification>();

  private unsubscribe: (() => void) | null = null;

  private unregisterWorkingStatePublisher: () => void = () => {};

  private unregisterOwnBackgroundWorkSource: () => void = () => {};

  private unregisterIdleReconciler: () => void = () => {};

  /** The report the daemon was last told, and for which session. */
  private told: (WorkingStateReport & { sessionId: string }) | undefined;

  /** The one timer that runs {@link reconcile} again. */
  private recheck: ReturnType<typeof setTimeout> | undefined;

  /**
   * Whether this adapter still reports the session's Idle. Reporting ends at
   * {@link dispose} or at the agent's scope disposal, whichever comes first.
   * In-process, the agent's exit returns into the runner's tail, which
   * commits the rest after stop() disposed this adapter; a re-check armed
   * there would fire once the scope is disposed, where reading the session
   * throws.
   */
  private isLive = captureAgentLiveness();

  private peerFactoryProtocolVersion: string | undefined;

  private unsubscribePeerVersion: () => void;

  private pendingToolCalls = new Map<
    string,
    { name: string; input: Record<string, unknown> }
  >();

  private clientSpecHandoff: { specHandoffId?: string } | undefined;

  private pendingPermissionRequests = new Map<
    string,
    PendingPermissionRequest
  >();

  private pendingAskUserRequests = new Map<string, PendingAskUserRequest>();

  private pendingPickOptionsRequests = new Map<
    string,
    PendingPickOptionsRequest
  >();

  /**
   * The latest running state the working-state owner published during the
   * current turn, restored once the turn's last prompt settles without a
   * state of its own. Derived only from the owner's change events, so an
   * equal-valued loop write that emits nothing can never leave it stale.
   */
  private turnWorkingState: DroidWorkingState | undefined;

  private queuedAskUserResponseHandler:
    | ((response: QueuedAskUserResponse) => void)
    | undefined;

  private unsubscribeBackgroundProcesses: () => void = () => {};

  private backgroundProcessesTimer: ReturnType<typeof setTimeout> | undefined;

  /** A tracker change that no snapshot has reported yet. */
  private backgroundProcessesUnsent = false;

  /** The last background-process set sent, so an unchanged set is not resent. */
  private lastBackgroundProcessesKey: string | undefined;

  constructor(
    private sessionController: SessionController,
    private readonly wire: JsonRpcWire,
    private readonly getTurnPhase: () => TurnPhase
  ) {
    this.unsubscribePeerVersion = wire.onMessage((message) => {
      this.peerFactoryProtocolVersion = message.factoryProtocolVersion;
    });
    this.setupEventSubscriptions();
  }

  // Projects for the daemon's version on purpose: an older daemon cannot filter,
  // so this protects the 1.8.x desktops behind it, at the cost of the held row
  // for a current viewer behind a pre-1.320.0 daemon.
  private write(data: JsonRpcMessage): void {
    const projected = projectDroidMessageForPeer(
      data,
      this.peerFactoryProtocolVersion
    );
    if (projected) this.wire.write(projected);
  }

  /**
   * Writes a request of this adapter's own. It is pending before the write,
   * because the peer can answer inside it, and a write that fails leaves
   * pending what was there before it.
   */
  private writePending<
    R extends AskUserRequest | PickOptionsRequest | RequestPermissionRequest,
  >(
    pending: Map<string, { sessionId: string; request: R; timestamp: number }>,
    sessionId: string,
    request: R
  ): void {
    const earlier = pending.get(request.id);
    pending.set(request.id, { sessionId, request, timestamp: Date.now() });
    try {
      this.write(request);
    } catch (error) {
      if (earlier) {
        pending.set(request.id, earlier);
      } else {
        pending.delete(request.id);
      }
      throw error;
    }
  }

  /**
   * Set up subscriptions to AgentEventBus events
   */
  private setupEventSubscriptions(): void {
    // The session's Task children can change the working state the daemon is
    // told while the session's own turn is idle; SessionService decides what
    // they report (see its holdIdleForChildren) and reports it through this.
    this.unregisterWorkingStatePublisher =
      getSessionService().registerDaemonWorkingStatePublisher(
        (sessionId, state) => this.emitWorkingStateChanged(sessionId, state)
      );
    this.unregisterOwnBackgroundWorkSource =
      getSessionService().registerOwnBackgroundWorkSource(
        isAwaitingOwnBackgroundWork
      );
    this.unregisterIdleReconciler = getSessionService().registerIdleReconciler(
      () => this.reconcile()
    );
    this.unsubscribeBackgroundProcesses =
      backgroundProcessTracker.subscribeToChanges(() =>
        this.scheduleBackgroundProcessesNotification()
      );
    this.unsubscribe = subscribeToMultipleAgentEvents({
      [AgentEvent.AssistantTextDelta]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.ASSISTANT_TEXT_DELTA,
            messageId: params.messageId,
            blockIndex: params.blockIndex,
            textDelta: params.textDelta,
          },
        });
      },

      [AgentEvent.ThinkingTextDelta]: (params) => {
        // Clients show a progress update as assistant text.
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: params.progressUpdate
              ? SessionNotificationType.ASSISTANT_TEXT_DELTA
              : SessionNotificationType.THINKING_TEXT_DELTA,
            messageId: params.messageId,
            blockIndex: params.blockIndex,
            textDelta: params.textDelta,
          },
        });
      },

      [AgentEvent.AssistantMessageRetracted]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED,
            messageId: params.messageId,
          },
        });
      },

      [AgentEvent.TextBlockComplete]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.ASSISTANT_TEXT_COMPLETE,
            messageId: params.messageId,
            blockIndex: params.blockIndex,
          },
        });
      },

      [AgentEvent.ThinkingBlockComplete]: (params) => {
        if (params.progressUpdate) {
          this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
            sessionId: params.sessionId,
            notification: {
              type: SessionNotificationType.ASSISTANT_TEXT_COMPLETE,
              messageId: params.messageId,
              blockIndex: params.blockIndex,
            },
          });
          return;
        }
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.THINKING_TEXT_COMPLETE,
            messageId: params.messageId,
            blockIndex: params.blockIndex,
            durationMs: params.durationMs,
          },
        });
      },

      [AgentEvent.WorkingStateChanged]: (params) => {
        if (
          !params.synthetic &&
          DROID_RUNNING_STATES.has(params.state) &&
          this.getTurnPhase() === TurnPhase.Running &&
          params.sessionId === (this.sessionController.getSessionId() ?? '')
        ) {
          this.turnWorkingState = params.state;
        }
        const sessionService = getSessionService();
        if (params.state !== DroidWorkingState.Idle) {
          sessionService.turnReportedToDaemon(params.sessionId);
          this.emitWorkingStateChanged(
            params.sessionId,
            params.state,
            params.synthetic
          );
          return;
        }
        // An automation run's Task children can hold its Idle from the
        // daemon, which the run reports ExecutingTool to in its place.
        if (sessionService.holdIdleForChildren(params.sessionId)) {
          this.emitWorkingStateChanged(
            params.sessionId,
            DroidWorkingState.ExecutingTool
          );
          return;
        }
        this.emitWorkingStateChanged(params.sessionId, params.state);
      },

      [AgentEvent.AgentTurnCompleted]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.AGENT_TURN_COMPLETED,
            reason: params.reason,
            stopReason: params.stopReason,
            usageLimit: params.usageLimit,
            stoppedScriptCalls: params.stoppedScriptCalls,
            naturalStop: params.naturalStop,
            turnId: params.turnId,
            ...(params.unstarted && { unstarted: true }),
            newSessionId: params.newSessionId,
            tokenUsage: params.tokenUsage,
            cumulativeTokenUsage: params.cumulativeTokenUsage,
            childTokenUsage: params.childTokenUsage,
            cumulativeChildTokenUsage: params.cumulativeChildTokenUsage,
            durationMs: params.durationMs,
            turnAssistantMessageCount: params.turnAssistantMessageCount,
          },
        });
      },

      [AgentEvent.SessionCompacted]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.SESSION_COMPACTED,
            summaryId: params.summaryId,
            removedCount: params.removedCount,
            visibleBoundaryMessageId: null,
            hiddenThroughMessageId: params.hiddenThroughMessageId,
          },
        });
      },

      [AgentEvent.ChildSessionAvailable]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.parentSessionId,
          notification: {
            type: SessionNotificationType.CHILD_SESSION_AVAILABLE,
            childSessionId: params.childSessionId,
            toolUseId: params.toolUseId,
            subagentType: params.subagentType,
            description: params.description,
            timestamp: Date.now(),
          },
        });
      },

      [AgentEvent.ChildSessionSettled]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.parentSessionId,
          notification: {
            type: SessionNotificationType.CHILD_SESSION_SETTLED,
            childSessionId: params.childSessionId,
            toolUseId: params.toolUseId,
            status: params.status,
            timestamp: Date.now(),
          },
        });
      },

      [AgentEvent.ToolCallStart]: (params) => {
        this.pendingToolCalls.set(params.id, {
          name: params.name,
          input: params.input,
        });

        this.emitToolCallNotification(params.id, params.name, params.input);
      },

      [AgentEvent.ToolCallProgress]: (params) => {
        const pending = this.pendingToolCalls.get(params.id);
        if (pending) {
          pending.input = withoutSupersededSpecPlanDraft(
            pending.name,
            params.replaceInput
              ? params.partialInput
              : { ...pending.input, ...params.partialInput }
          );
          this.emitToolCallNotification(params.id, pending.name, pending.input);
        }
      },

      [AgentEvent.ToolCallComplete]: (params) => {
        this.pendingToolCalls.delete(params.id);

        logInfo('[JsonRpcAdapter] Tool call complete', {
          toolId: params.id,
          isError: params.isError,
        });
      },

      [AgentEvent.ToolResult]: (params) => {
        // A client lists a background command under its running tool call
        // until a snapshot lists it, so a result written ahead of an unsent
        // tracker change leaves the command listed by neither.
        if (this.backgroundProcessesUnsent) {
          this.backgroundProcessesUnsent = false;
          this.emitBackgroundProcessesChanged();
        }
        const toolResultNotification: ToolResultNotification = {
          type: SessionNotificationType.TOOL_RESULT,
          toolUseId: params.toolUseId,
          messageId: params.messageId,
          content: params.content,
          isError: params.isError,
          ...(params.respondedBy && { respondedBy: params.respondedBy }),
          ...(params.modelOnly && { modelOnly: true }),
        };
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: toolResultNotification,
        });
      },

      [AgentEvent.ToolExecutionPhaseChanged]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED,
            toolUseId: params.toolUseId,
            toolName: params.toolName,
            phase: params.phase,
          },
        });
      },

      [AgentEvent.ScriptOracleChanged]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.SCRIPT_ORACLE_CHANGED,
            scriptToolUseId: params.scriptToolUseId,
            oracle: params.oracle,
          },
        });
      },

      [AgentEvent.ToolStreamingUpdate]: (params) => {
        const {
          type,
          toolName,
          status,
          details,
          text,
          error,
          timestamp,
          parameters,
          valueSnippet,
          terminalId,
          fullOutput,
          exitCode,
          signal,
          subagentSessionId,
        } = params.update;

        // Emit tool progress updates for streaming tools (Task, Execute)
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.TOOL_PROGRESS_UPDATE,
            toolUseId: params.id,
            toolName: params.name,
            update: {
              type,
              toolName,
              status,
              details,
              text,
              error,
              timestamp,
              parameters,
              valueSnippet,
              terminalId,
              fullOutput,
              exitCode,
              signal,
              subagentSessionId,
            },
          },
        });
      },

      [AgentEvent.ToolExecutionHeartbeat]: (params) => {
        // Keep-alive notification while a long-running tool (e.g. Execute) is
        // producing no new output. The daemon refreshes the session timeout
        // on any incoming session notification, and a parent watching this
        // session as a subagent reads it as proof the child is alive.
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.TOOL_EXECUTION_HEARTBEAT,
            toolUseId: params.toolUseId,
            toolName: params.toolName,
            ...(params.detached && { detached: params.detached }),
          },
        });
      },

      [AgentEvent.LlmRetryScheduled]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.LLM_RETRY,
            attempt: params.attempt,
            reason: params.reason,
          },
        });
      },

      [AgentEvent.AgentError]: (params) => {
        const err = params.error as {
          message?: string;
          status?: number;
          error?: unknown;
          cause?: unknown;
        };
        const errorMessage = err?.message ?? String(params.error);
        const errorName =
          params.error instanceof Error ? params.error.name : 'Error';
        // A hook's stop reason is prose its author wrote, never a provider
        // failure to read a status or a timeout from.
        const isHookStop = params.error instanceof HookStopError;

        // Suppress the raw error notification only when the backend
        // explicitly opted into rendering this 402 to the user via the
        // `displayToUser: true` flag — in that case AgentLoop has
        // already persisted a formatted user-only system message and we
        // don't want clients to render a duplicate copy. Non-displayable
        // 402s (legacy backends, unexpected shapes, etc.) still surface
        // as a normal error notification so the client sees something.
        if (!isHookStop && isFactoryDisplayable402(params.error)) {
          return;
        }

        // Timeout identity is otherwise destroyed downstream (AgentLoop
        // stores only the message string), so stamp the machine-readable
        // errorType here while the live Error object is still available.
        // The daemon's automation run-outcome tracker relies on it to
        // persist `model_timed_out` instead of a generic `agent_error`.
        // Clients such as ACP drop system notices, so the localized guidance rides
        // on the message; `error.message` keeps the raw text for diagnostics.
        const notification: ErrorNotification = {
          type: SessionNotificationType.ERROR,
          message: params.userMessage ?? errorMessage,
          errorType:
            !isHookStop && isTimeoutError(params.error)
              ? DroidErrorType.TIMEOUT_ERROR
              : DroidErrorType.ERROR,
          timestamp: new Date().toISOString(),
          ...(params.turnId !== undefined && { turnId: params.turnId }),
          ...(params.unstarted && { unstarted: true }),
          error: { name: errorName, message: errorMessage },
        };

        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification,
        });
      },

      [AgentEvent.SessionTitleUpdated]: (params) => {
        const titleLength = params.title.trim().length;
        const shouldForward =
          params.updateType === SessionTitleUpdateType.LlmGenerated ||
          params.updateType === SessionTitleUpdateType.ManualRename ||
          (params.updateType === SessionTitleUpdateType.FirstUserMessage &&
            titleLength > 0 &&
            titleLength <= MAX_FIRST_USER_MESSAGE_TITLE_LENGTH);

        if (!shouldForward) {
          return;
        }

        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.SESSION_TITLE_UPDATED,
            ...(params.requestId !== undefined && {
              requestId: params.requestId,
            }),
            title: params.title,
            updateType: params.updateType,
          },
        });
      },

      [AgentEvent.MessageCreated]: (params) => {
        this.handleMessageCreated(
          params.message,
          params.sessionId,
          params.requestId
        );
        this.resolveQueuedAskUserSet(params.message.id);
      },

      [AgentEvent.McpStatusChanged]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification: params.notification,
        });
      },

      [AgentEvent.McpAuthRequired]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification: params.notification,
        });
      },

      [AgentEvent.McpAuthCompleted]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification: params.notification,
        });
      },

      [AgentEvent.PermissionRequest]: (params) => {
        this.handlePermissionRequestEvent(params);
      },

      [AgentEvent.AskUserRequest]: (params) => {
        this.handleAskUserRequestEvent(params);
      },

      [AgentEvent.AskUserResponse]: (params) => {
        // On abort/cancel, AskUserAnswerStore emits this event before the
        // adapter's handleAskUserResponse runs, so this is the only path
        // that cleans up the Map entry and prevents zombie entries in
        // loadSession results.
        this.pendingAskUserRequests.delete(params.requestId);
        this.syncSessionAttention();
        this.commitPromptWorkingState();
      },

      [AgentEvent.PickOptionsRequest]: (params) => {
        this.handlePickOptionsRequestEvent(params);
      },

      [AgentEvent.PickOptionsResponse]: (params) => {
        // Same cleanup role as the AskUserResponse subscription above. Every
        // way a picker ends emits this response once, so this is where every
        // client is told, and a client that did not answer it drops it by id
        // instead of waiting for the owning tool call's result.
        this.pendingPickOptionsRequests.delete(params.requestId);
        this.notifyAskUserResolved([params.requestId]);
        this.commitPromptWorkingState();
      },

      [AgentEvent.SettingsUpdated]: (params) => {
        this.emitSettingsUpdatedNotification(params.settings, params.requestId);
      },

      [AgentEvent.ProjectNotification]: ({ notification }) => {
        // An emitter writes its file before it emits: a load that finds this
        // count unmoved takes the mission files it read as current.
        if (MISSION_STATE_NOTIFICATION_TYPES.has(notification.type)) {
          this.missionNotificationsPublished += 1;
        }
        if (
          notification.type === SessionNotificationType.HOOK_EXECUTION_STARTED
        ) {
          this.runningHooks.set(notification.hookId, notification);
        } else if (
          notification.type === SessionNotificationType.HOOK_EXECUTION_COMPLETED
        ) {
          this.runningHooks.delete(notification.hookId);
        }
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification,
        });
      },

      [AgentEvent.QueuedMessagesDiscarded]: ({
        drainedRequestIds,
        messages,
      }) => {
        // Older clients read one combined `text` and, when the notice covers
        // a single prompt, its `requestId`.
        const requestId =
          messages.length === 1 ? messages[0]?.requestId : undefined;
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification: {
            type: SessionNotificationType.QUEUED_MESSAGES_DISCARDED,
            drainedRequestIds,
            messages,
            text: messages
              .map((message) => message.text)
              .filter(Boolean)
              .join('\n'),
            ...(requestId !== undefined && { requestId }),
          },
        });
      },
    });
  }

  private handleAskUserRequestEvent(params: {
    requestId: string;
    toolCallId: string;
    questions: Array<{
      index: number;
      topic: string;
      question: string;
      options: string[];
    }>;
    sessionId: string;
    blocking?: false;
  }): void {
    const queued = params.blocking === false;
    OtelTracing.trace(
      SpanName.CLI_REQUEST_ASK_USER,
      (span) => {
        span.addEvent(SpanEvent.SENDING);

        const _meta: TraceContextMeta = {};
        OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

        const req: AskUserRequest = {
          type: 'request',
          jsonrpc: JSONRPC_VERSION,
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          method: DroidClientMethod.ASK_USER,
          id: params.requestId,
          params: {
            toolCallId: params.toolCallId,
            questions: params.questions,
            ...(queued && { blocking: false }),
          },
          ...(_meta.traceparent ? { _meta } : {}),
        };

        this.writePending(this.pendingAskUserRequests, params.sessionId, req);
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: DroidClientMethod.ASK_USER,
        },
      }
    );

    // An answer written inside the write has already moved the state on.
    if (!queued && this.pendingAskUserRequests.has(params.requestId)) {
      this.syncSessionAttention();
      this.commitPromptWorkingState();
    }

    logInfo('[JsonRpcAdapter] Ask-user request forwarded', {
      requestId: params.requestId,
      toolCallId: params.toolCallId,
      count: params.questions.length,
    });
  }

  /**
   * Receives the user's answers to (or dismissal of) a queued AskUser
   * request, sent as its ASK_USER response or cancel.
   */
  setQueuedAskUserResponseHandler(
    handler: ((response: QueuedAskUserResponse) => void) | undefined
  ): void {
    this.queuedAskUserResponseHandler = handler;
  }

  /** Tells every attached client to drop these AskUser and picker requests. */
  notifyAskUserResolved(requestIds: readonly string[]): void {
    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      notification: {
        type: SessionNotificationType.ASK_USER_RESOLVED,
        requestIds: [...requestIds],
      },
    });
  }

  /**
   * The record of a queued set in the transcript, or the receipt that saves
   * the user's response (or the set's superseding) ahead of it, resolves the
   * set, and nothing else does: clients drop its request only once the
   * resolution is durable. A superseded set's request is still live, and
   * goes with it: no answer to it is taken.
   */
  resolveQueuedAskUserSet(messageId: string): void {
    const toolCallId =
      parseAskUserAnswerMessageId(messageId) ??
      parseAskUserReceiptMessageId(messageId);
    const set = toolCallId && closeQueuedAskUserSet(toolCallId);
    if (set && set.requestId !== undefined) {
      this.pendingAskUserRequests.delete(set.requestId);
      this.notifyAskUserResolved([set.requestId]);
    }
  }

  /**
   * Forgets queued AskUser requests another session asked: they are not this
   * session's to show, and loading that session again re-asks them.
   */
  dropQueuedAskUserRequestsOutsideSession(sessionId: string): void {
    for (const [requestId, pending] of this.pendingAskUserRequests) {
      if (isQueuedAskUserRequest(pending) && pending.sessionId !== sessionId) {
        this.pendingAskUserRequests.delete(requestId);
      }
    }
  }

  handleAskUserResponse(requestId: string, result: AskUserResult): boolean {
    const pending = this.pendingAskUserRequests.get(requestId);
    if (!pending) {
      logWarn(
        '[JsonRpcAdapter] No pending ask-user request for ID (response)',
        {
          requestId,
        }
      );
      return false;
    }

    this.pendingAskUserRequests.delete(requestId);

    if (isQueuedAskUserRequest(pending)) {
      // A cancel is a dismissal, also from a client that rendered the set as
      // a blocking question; it must not stop the agent. The request is done:
      // a second response to it finds nothing.
      this.queuedAskUserResponseHandler?.({
        toolCallId: pending.request.params.toolCallId,
        ...(result.cancelled !== true && { answers: result.answers }),
        ...(result.respondedBy && { respondedBy: result.respondedBy }),
      });
      return true;
    }

    this.syncSessionAttention();

    this.commitPromptWorkingState(DroidWorkingState.StreamingAssistantMessage);

    agentEventBus.emit(AgentEvent.AskUserResponse, {
      requestId,
      result,
      sessionId: pending.sessionId,
    });

    return true;
  }

  handleAskUserFailure(
    requestId: string,
    failure: ToolRoundtripFailure
  ): boolean {
    const pending = this.pendingAskUserRequests.get(requestId);
    if (!pending) {
      logWarn('[JsonRpcAdapter] No pending ask-user request for ID (failure)', {
        requestId,
      });
      return false;
    }

    if (isQueuedAskUserRequest(pending)) {
      // Nobody answered or dismissed the set, so it stays pending, but no
      // client can answer this request any more; the session's next load
      // asks the set again.
      this.pendingAskUserRequests.delete(requestId);
      releaseQueuedAskUserRequest(pending.request.params.toolCallId, requestId);
      logWarn('[JsonRpcAdapter] Queued ask-user request failed', {
        requestId,
        failureReason: formatToolRoundtripFailure(failure),
      });
      return true;
    }

    this.pendingAskUserRequests.delete(requestId);
    this.syncSessionAttention();

    this.commitPromptWorkingState(DroidWorkingState.StreamingAssistantMessage);

    agentEventBus.emit(AgentEvent.AskUserResponse, {
      requestId,
      result: { cancelled: true, answers: [] },
      sessionId: pending.sessionId,
      failure,
    });

    logWarn('[JsonRpcAdapter] Ask-user request failed', {
      requestId,
      failureReason: formatToolRoundtripFailure(failure),
    });

    return true;
  }

  private handlePickOptionsRequestEvent(params: {
    requestId: string;
    sessionId: string;
    params: PickOptionsRequestParams;
  }): void {
    OtelTracing.trace(
      SpanName.CLI_REQUEST_PICK_OPTIONS,
      (span) => {
        span.addEvent(SpanEvent.SENDING);

        const _meta: TraceContextMeta = {};
        OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

        const req: PickOptionsRequest = {
          type: 'request',
          jsonrpc: JSONRPC_VERSION,
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          method: DroidClientMethod.PICK_OPTIONS,
          id: params.requestId,
          params: params.params,
          ...(_meta.traceparent ? { _meta } : {}),
        };

        this.writePending(
          this.pendingPickOptionsRequests,
          params.sessionId,
          req
        );
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: DroidClientMethod.PICK_OPTIONS,
        },
      }
    );

    // An answer written inside the write has already moved the state on.
    if (this.pendingPickOptionsRequests.has(params.requestId)) {
      this.commitPromptWorkingState();
    }

    logInfo('[JsonRpcAdapter] Pick-options request forwarded', {
      requestId: params.requestId,
      toolCallId: params.params.toolCallId,
      count: params.params.rows.length,
    });
  }

  handlePickOptionsResponse(
    requestId: string,
    result: PickOptionsResult
  ): boolean {
    const pending = this.pendingPickOptionsRequests.get(requestId);
    if (!pending) {
      logWarn(
        '[JsonRpcAdapter] No pending pick-options request for ID (response)',
        { requestId }
      );
      return false;
    }

    this.pendingPickOptionsRequests.delete(requestId);

    this.commitPromptWorkingState(DroidWorkingState.StreamingAssistantMessage);

    agentEventBus.emit(AgentEvent.PickOptionsResponse, {
      requestId,
      result,
      sessionId: pending.sessionId,
    });

    return true;
  }

  handlePickOptionsFailure(
    requestId: string,
    failure: ToolRoundtripFailure
  ): boolean {
    const pending = this.pendingPickOptionsRequests.get(requestId);
    if (!pending) {
      logWarn(
        '[JsonRpcAdapter] No pending pick-options request for ID (failure)',
        { requestId }
      );
      return false;
    }

    this.pendingPickOptionsRequests.delete(requestId);

    this.commitPromptWorkingState(DroidWorkingState.StreamingAssistantMessage);

    agentEventBus.emit(AgentEvent.PickOptionsResponse, {
      requestId,
      result: { cancelled: true, selectedIds: [] },
      sessionId: pending.sessionId,
      failure,
    });

    logWarn('[JsonRpcAdapter] Pick-options request failed', {
      requestId,
      failureReason: formatToolRoundtripFailure(failure),
    });

    return true;
  }

  handlePermissionFailure(
    requestId: string,
    failure: ToolRoundtripFailure
  ): boolean {
    const pending = this.pendingPermissionRequests.get(requestId);
    if (!pending) {
      logWarn(
        '[JsonRpcAdapter] No pending permission request for ID (failure)',
        {
          requestId,
        }
      );
      return false;
    }

    this.pendingPermissionRequests.delete(requestId);
    this.syncSessionAttention();
    // A CONFLICT means the daemon still has this permission registered and
    // pending (the request was a duplicate, e.g. fanned out across the child
    // and parent sessions). Emitting PERMISSION_RESOLVED here would tear the
    // still-live permission out of the queue, so suppress it for conflicts.
    const isConflictFailure = failure.code === JsonRpcErrorCode.CONFLICT;

    this.commitPromptWorkingState(DroidWorkingState.StreamingAssistantMessage);

    agentEventBus.emit(AgentEvent.PermissionResponse, {
      requestId,
      approvedToolIds: [],
      outcome: ToolConfirmationOutcome.Cancel,
      sessionId: pending.sessionId,
      failure,
    });

    if (!isConflictFailure) {
      this.emitPermissionResolved(
        pending.request,
        ToolConfirmationOutcome.Cancel
      );
    }

    logWarn('[JsonRpcAdapter] Permission request failed', {
      requestId,
      failureReason: formatToolRoundtripFailure(failure),
    });

    return true;
  }

  tryHandleToolingResponse(
    response: JsonRpcBaseResponseSuccess | JsonRpcBaseResponseFailure
  ): boolean {
    if (response.id === null) {
      return false;
    }

    const requestId = String(response.id);
    const hasPendingPermission = this.pendingPermissionRequests.has(requestId);
    const hasPendingAskUser = this.pendingAskUserRequests.has(requestId);
    const hasPendingPickOptions =
      this.pendingPickOptionsRequests.has(requestId);

    if (!hasPendingPermission && !hasPendingAskUser && !hasPendingPickOptions) {
      return false;
    }

    if ('error' in response && response.error) {
      const failure: ToolRoundtripFailure = {
        source: ToolRoundtripFailureSource.Daemon,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      };

      if (hasPendingPermission) {
        return this.handlePermissionFailure(requestId, failure);
      }

      if (hasPendingAskUser) {
        return this.handleAskUserFailure(requestId, failure);
      }

      if (hasPendingPickOptions) {
        return this.handlePickOptionsFailure(requestId, failure);
      }

      return true;
    }

    if ('result' in response && response.result) {
      if (hasPendingPermission) {
        const parseResult = RequestPermissionResultSchema.safeParse(
          response.result
        );

        if (parseResult.success) {
          logInfo('[JsonRpcAdapter] Permission response parsed', {
            requestId,
            selectedOptionLabel: parseResult.data.selectedOption,
            hasInput: !!parseResult.data.comment,
          });
          const handled = this.handlePermissionResponse(
            requestId,
            undefined,
            parseResult.data.selectedOption,
            parseResult.data.comment,
            parseResult.data.editedSpecContent,
            parseResult.data.respondedBy
          );
          if (handled && isNewSessionOutcome(parseResult.data.selectedOption)) {
            this.clientSpecHandoff =
              parseResult.data.clientStartsHandoffSession === true
                ? { specHandoffId: parseResult.data.specHandoffId }
                : undefined;
          }
          return handled;
        }

        return this.handlePermissionFailure(requestId, {
          source: ToolRoundtripFailureSource.Protocol,
          message: 'Invalid permission response format',
          data: parseResult.error.message,
        });
      }

      if (hasPendingPickOptions) {
        const pickParse = PickOptionsResultSchema.safeParse(response.result);
        if (pickParse.success) {
          return this.handlePickOptionsResponse(requestId, pickParse.data);
        }
        return this.handlePickOptionsFailure(requestId, {
          source: ToolRoundtripFailureSource.Protocol,
          message: 'Invalid pick-options response format',
          data: pickParse.error.message,
        });
      }

      const parseResult = AskUserResultSchema.safeParse(response.result);
      if (parseResult.success) {
        return this.handleAskUserResponse(requestId, parseResult.data);
      }

      if (hasPendingAskUser) {
        return this.handleAskUserFailure(requestId, {
          source: ToolRoundtripFailureSource.Protocol,
          message: 'Invalid ask-user response format',
          data: parseResult.error.message,
        });
      }
      return true;
    }

    const fallbackFailure: ToolRoundtripFailure = {
      source: ToolRoundtripFailureSource.Protocol,
      message: 'Missing response payload for pending tool request',
    };

    if (hasPendingPermission) {
      return this.handlePermissionFailure(requestId, fallbackFailure);
    }

    if (hasPendingAskUser) {
      return this.handleAskUserFailure(requestId, fallbackFailure);
    }

    if (hasPendingPickOptions) {
      return this.handlePickOptionsFailure(requestId, fallbackFailure);
    }
    return true;
  }

  /**
   * Handle message created event - emit appropriate notification
   */
  private handleMessageCreated(
    message: FactoryDroidMessage,
    sessionId: string,
    requestId?: string
  ): void {
    // Agent-loop tool messages are already handled via AgentEvent.ToolResult.
    // Pre-built exchanges appended outside the loop carry a requestId but do
    // not emit that event, so forward those messages to keep live clients in
    // sync with the persisted transcript.
    if (message.role === 'tool' && !requestId) {
      return;
    }

    // Same visibility rule as reload, so live viewers see what a reload shows.
    const visibleContent = visibleMessageContent(message);

    // llm_only messages (e.g. the resumed-turn context node) are hidden from
    // the UI but are still parents in the message chain. Dropping them here
    // orphans the child message's parentId in the daemon-client store, which
    // breaks parent-chain ordering (the loaded prior turn falls out of the
    // chain and the read-back returns stale text). Always emit them as
    // structural nodes so the store's chain stays intact.
    const isLlmOnlyChainNode = message.visibility === MessageVisibility.LLMOnly;

    if (visibleContent.length === 0 && !requestId && !isLlmOnlyChainNode) {
      return;
    }

    // Forward the message wholesale rather than rebuilding it field by field:
    // the notification schema is the full FactoryDroidMessageSchema, and the
    // initialize/load paths already deliver complete messages, so a field
    // allowlist here only creates live-vs-rehydrate drift. Only the content
    // is overridden (hidden sections stripped above).
    const notification: CreateMessageNotification = {
      type: SessionNotificationType.CREATE_MESSAGE,
      message: projectProgressUpdatesAsText({
        ...message,
        content: visibleContent,
      }),
      // Include requestId for user messages so frontend can clear the queued message
      ...(requestId && { requestId }),
    };

    logInfo('[JsonRpcAdapter] Emitting CREATE_MESSAGE notification', {
      messageId: message.id,
      role: message.role,
      sessionId,
      requestId,
    });

    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      sessionId,
      notification,
    });
  }

  /**
   * Handle PermissionRequest event from AgentEventBus.
   * Forwards the request to the client via JSON-RPC and tracks for response.
   */
  private handlePermissionRequestEvent(params: {
    requestId: string;
    toolUses: ToolConfirmationInfo[];
    options: ToolConfirmationListItem[];
    sessionId: string;
  }): void {
    // Trace the permission request send operation
    OtelTracing.trace(
      SpanName.CLI_REQUEST_PERMISSION,
      (span) => {
        span.addEvent(SpanEvent.SENDING);

        // Inject trace context from the span's context (now active)
        const _meta: TraceContextMeta = {};
        OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

        const req: RequestPermissionRequest = {
          type: 'request',
          jsonrpc: JSONRPC_VERSION,
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          method: DroidClientMethod.REQUEST_PERMISSION,
          id: params.requestId,
          params: {
            toolUses: params.toolUses.map((info) => ({
              toolUse: {
                type: MessageContentBlockType.ToolUse,
                id: info.toolUseId,
                name: info.toolName,
                input: info.toolInput,
              },
              confirmationType: info.confirmationType,
              details: ToolConfirmationDetailsSchema.parse(info.details),
            })),
            options: params.options,
          },
          ...(_meta.traceparent ? { _meta } : {}),
        };

        // Tracked so PermissionResponse is emitted when the client responds
        this.writePending(
          this.pendingPermissionRequests,
          params.sessionId,
          req
        );
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: DroidClientMethod.REQUEST_PERMISSION,
        },
      }
    );

    // An answer written inside the write has already moved the state on.
    if (this.pendingPermissionRequests.has(params.requestId)) {
      this.syncSessionAttention();
      this.commitPromptWorkingState();
    }

    logInfo('[JsonRpcAdapter] Permission request forwarded', {
      requestId: params.requestId,
      count: params.toolUses.length,
    });
  }

  /**
   * Request permission for a batch of tools.
   * Returns a promise that resolves when the user responds.
   *
   * Note: This method is for direct calls. It listens to PermissionResponse
   * events to get the result, which are emitted by handlePermissionResponse.
   */
  async requestPermission(
    batch: ToolConfirmationBatch,
    options?: {
      requestId?: string;
      sessionId?: string;
      associatedSessionIds?: string[];
      workerSessionId?: string;
      signal?: AbortSignal;
    }
  ): Promise<PermissionResponse> {
    const requestId = options?.requestId ?? generateUUID();
    const sessionId =
      options?.sessionId ?? this.sessionController.getSessionId() ?? 'unknown';

    return new Promise<PermissionResponse>((resolve, reject) => {
      let settled = false;
      let handleAbort: (() => void) | undefined;
      const handleResponse = (
        payload: AgentEventPayloads[AgentEvent.PermissionResponse]
      ) => {
        if (payload.requestId !== requestId || settled) {
          return;
        }
        settled = true;
        agentEventBus.off(AgentEvent.PermissionResponse, handleResponse);
        if (handleAbort) {
          options?.signal?.removeEventListener('abort', handleAbort);
        }

        if (payload.failure) {
          reject(new Error(formatToolRoundtripFailure(payload.failure)));
          return;
        }

        const permissionResponse: PermissionResponse = {
          outcome:
            payload.outcome ??
            (payload.approvedToolIds.length > 0
              ? ToolConfirmationOutcome.ProceedOnce
              : ToolConfirmationOutcome.Cancel),
          approvedToolIds: payload.approvedToolIds,
          comment: payload.comment,
          ...(payload.respondedBy && { respondedBy: payload.respondedBy }),
        };
        if (payload.editedSpecContent !== undefined) {
          permissionResponse.editedSpecContent = payload.editedSpecContent;
        }

        resolve(permissionResponse);
      };
      // Listening before the write: the peer can answer inside it.
      agentEventBus.on(AgentEvent.PermissionResponse, handleResponse);
      let request: RequestPermissionRequest;
      try {
        request = OtelTracing.trace(
          SpanName.CLI_REQUEST_PERMISSION,
          (span) => {
            span.addEvent(SpanEvent.SENDING);

            // Inject trace context from the span's context (now active)
            const _meta: TraceContextMeta = {};
            OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

            const req: RequestPermissionRequest = {
              type: 'request',
              jsonrpc: JSONRPC_VERSION,
              factoryApiVersion: LEGACY_FACTORY_API_VERSION,
              factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
              method: DroidClientMethod.REQUEST_PERMISSION,
              id: requestId,
              params: {
                toolUses: batch.toolUses.map((info) => ({
                  toolUse: {
                    type: MessageContentBlockType.ToolUse,
                    id: info.toolUseId,
                    name: info.toolName,
                    input: info.toolInput,
                  },
                  confirmationType: info.confirmationType,
                  details: ToolConfirmationDetailsSchema.parse(info.details),
                })),
                options: batch.options,
                ...(options?.associatedSessionIds
                  ? { associatedSessionIds: options.associatedSessionIds }
                  : {}),
                ...(options?.workerSessionId
                  ? { workerSessionId: options.workerSessionId }
                  : {}),
              },
              ...(_meta.traceparent ? { _meta } : {}),
            };

            this.writePending(this.pendingPermissionRequests, sessionId, req);

            return req;
          },
          {
            attributes: {
              [SpanAttribute.RPC_METHOD]: DroidClientMethod.REQUEST_PERMISSION,
            },
          }
        );
      } catch (error) {
        agentEventBus.off(AgentEvent.PermissionResponse, handleResponse);
        reject(error);
        return;
      }
      if (settled) {
        return;
      }
      const affectsOwnWorkingState = this.isOwnPermissionTarget(
        sessionId,
        options?.workerSessionId
      );
      this.syncSessionAttention();
      if (affectsOwnWorkingState) {
        this.commitPromptWorkingState();
      }

      const abort = () => {
        if (settled) {
          return;
        }
        settled = true;
        agentEventBus.off(AgentEvent.PermissionResponse, handleResponse);
        options?.signal?.removeEventListener('abort', abort);
        const removed = this.pendingPermissionRequests.get(requestId);
        if (removed && this.pendingPermissionRequests.delete(requestId)) {
          this.syncSessionAttention();
          if (this.isOwnPendingPermission(removed)) {
            this.commitPromptWorkingState();
          }
          this.emitPermissionResolved(request, ToolConfirmationOutcome.Cancel);
        }
        reject(new ToolAbortError());
      };
      handleAbort = abort;
      options?.signal?.addEventListener('abort', abort, { once: true });
      if (options?.signal?.aborted) {
        abort();
      }
    });
  }

  /**
   * Set when the client that approved the pending spec handoff asked to start
   * the new session itself. Reading it clears it, so it applies to one handoff.
   */
  consumeClientSpecHandoff(): { specHandoffId?: string } | undefined {
    const clientSpecHandoff = this.clientSpecHandoff;
    this.clientSpecHandoff = undefined;
    return clientSpecHandoff;
  }

  /**
   * Tells the client this droid reads no further requests, so it routes the
   * session's next request elsewhere while the transport winds down.
   */
  emitDisconnect(): void {
    this.emitNotification(DroidClientMethod.DISCONNECT, {});
  }

  emitSpecHandoffSessionCreated(params: {
    sessionId: string;
    newSessionId: string;
    initialPrompt: string;
    specHandoffId?: string;
  }): void {
    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      sessionId: params.sessionId,
      notification: {
        type: SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED,
        newSessionId: params.newSessionId,
        initialPrompt: params.initialPrompt,
        ...(params.specHandoffId !== undefined && {
          specHandoffId: params.specHandoffId,
        }),
        timestamp: Date.now(),
      },
    });
  }

  /**
   * Tells every client of the session that nothing more is owed to one
   * add_user_message request and no completion will name its turn. The caller
   * names the session, because a load can replace the current one while a
   * request is being settled.
   */
  emitUserMessageSettled(params: {
    sessionId: string;
    requestId: string;
    turnId: string;
  }): void {
    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      sessionId: params.sessionId,
      notification: {
        type: SessionNotificationType.USER_MESSAGE_SETTLED,
        requestId: params.requestId,
        turnId: params.turnId,
      },
    });
  }

  /**
   * Handle a permission response from the client.
   * Call this when a response is received via stdin.
   */
  handlePermissionResponse(
    requestId: string,
    approvedToolIds: string[] | undefined,
    outcome: ToolConfirmationOutcome,
    comment?: string,
    editedSpecContent?: string,
    respondedBy?: MessageAuthor
  ): boolean {
    const pending = this.pendingPermissionRequests.get(requestId);
    if (!pending) {
      logWarn(
        '[JsonRpcAdapter] No pending permission request for ID (response)',
        {
          requestId,
        }
      );
      return false;
    }

    this.pendingPermissionRequests.delete(requestId);
    this.syncSessionAttention();

    const isCancelled = outcome === ToolConfirmationOutcome.Cancel;
    const pendingToolIds = requestedToolUseIds(pending.request);
    const resolvedApprovedToolIds = isCancelled
      ? []
      : (approvedToolIds ?? pendingToolIds);

    // Approval resumes tool execution; cancel hands control back to the agent loop.
    // Relayed child permissions do not alter the parent session's working state.
    if (this.isOwnPendingPermission(pending)) {
      this.commitPromptWorkingState(
        isCancelled
          ? DroidWorkingState.StreamingAssistantMessage
          : DroidWorkingState.ExecutingTool
      );
    }

    const permissionResponse: PermissionResponse = {
      outcome,
      approvedToolIds: resolvedApprovedToolIds,
      comment,
    };
    if (editedSpecContent !== undefined) {
      permissionResponse.editedSpecContent = editedSpecContent;
    }

    const permissionResponsePayload = {
      requestId,
      ...permissionResponse,
      approvedToolIds: resolvedApprovedToolIds,
      sessionId: pending.sessionId,
      ...(respondedBy && { respondedBy }),
    };

    // Emit PermissionResponse to AgentEventBus
    agentEventBus.emit(
      AgentEvent.PermissionResponse,
      permissionResponsePayload
    );

    this.emitPermissionResolved(pending.request, outcome, respondedBy);

    return true;
  }

  /**
   * Reject all pending permission requests
   */
  rejectAllPendingPermissions(): void {
    for (const [
      requestId,
      pending,
    ] of this.pendingPermissionRequests.entries()) {
      logInfo('[JsonRpcAdapter] Rejecting pending permission request', {
        requestId,
      });

      // Emit empty response on rejection
      agentEventBus.emit(AgentEvent.PermissionResponse, {
        requestId,
        approvedToolIds: [],
        outcome: ToolConfirmationOutcome.Cancel,
        sessionId: pending.sessionId,
      });

      // Emit PERMISSION_RESOLVED notification to frontend client
      this.emitPermissionResolved(
        pending.request,
        ToolConfirmationOutcome.Cancel
      );
    }
    this.pendingPermissionRequests.clear();
  }

  /** Queued question sets survive: the agent never waits on them. */
  rejectAllPendingAskUserRequests(): void {
    for (const [requestId, pending] of this.pendingAskUserRequests.entries()) {
      if (isQueuedAskUserRequest(pending)) continue;
      logInfo('[JsonRpcAdapter] Rejecting pending ask-user request', {
        requestId,
      });

      agentEventBus.emit(AgentEvent.AskUserResponse, {
        requestId,
        result: { cancelled: true, answers: [] },
        sessionId: pending.sessionId,
      });

      this.pendingAskUserRequests.delete(requestId);
    }
  }

  /**
   * The only writer of the state a prompt's opening or settlement leaves.
   * A prompt can outlive the turn that opened it (a background Script's
   * nested call, a relayed child prompt), and no agent loop resumes after
   * such a prompt, so nothing else would end its state. With no turn the
   * session rests. A compression owns the state until it releases, so a
   * prompt opened or settled under it leaves Compacting. Otherwise a waiting
   * prompt shows Waiting; once the last one settles, a running turn takes the
   * settlement's state, or its own latest one when it has none (a
   * withdrawal), and admitted work publishes its own when it starts or drains.
   */
  private commitPromptWorkingState(inTurnState?: DroidWorkingState): void {
    const phase = this.getTurnPhase();
    if (phase === TurnPhase.None) {
      this.commitRestingWorkingState();
      return;
    }
    if (
      this.sessionController.getWorkingState() ===
      DroidWorkingState.CompactingConversation
    ) {
      return;
    }
    if (this.hasPendingPrompts()) {
      this.sessionController.setWorkingState(
        DroidWorkingState.WaitingForToolConfirmation
      );
    } else if (phase === TurnPhase.Running) {
      const next = inTurnState ?? this.turnWorkingState;
      if (next) this.sessionController.setWorkingState(next);
    }
  }

  /**
   * Whether a request this adapter sent still waits for its response: a
   * permission, a question set, blocking or queued, or an option pick. A
   * response does something only when it answers one of these.
   */
  hasOutstandingRequests(): boolean {
    return (
      this.pendingPermissionRequests.size > 0 ||
      this.pendingAskUserRequests.size > 0 ||
      this.pendingPickOptionsRequests.size > 0
    );
  }

  /**
   * The prompts this session's own agent waits on; queued question sets and
   * relayed child permissions do not block this session's own loop.
   */
  hasPendingPrompts(): boolean {
    return (
      this.ownPendingPermissionCount() > 0 ||
      this.blockingAskUserRequestCount() > 0 ||
      this.pendingPickOptionsRequests.size > 0
    );
  }

  private isOwnPermissionTarget(
    sessionId: string,
    workerSessionId?: string
  ): boolean {
    const ownSessionId = this.sessionController.getSessionId();
    if (ownSessionId === null) return true;
    return (
      sessionId === ownSessionId &&
      (workerSessionId === undefined || workerSessionId === ownSessionId)
    );
  }

  private isOwnPendingPermission(pending: PendingPermissionRequest): boolean {
    return this.isOwnPermissionTarget(
      pending.sessionId,
      pending.request.params.workerSessionId
    );
  }

  private ownPendingPermissionCount(): number {
    let count = 0;
    for (const pending of this.pendingPermissionRequests.values()) {
      if (this.isOwnPendingPermission(pending)) count += 1;
    }
    return count;
  }

  private blockingAskUserRequestCount(): number {
    let count = 0;
    for (const pending of this.pendingAskUserRequests.values()) {
      if (!isQueuedAskUserRequest(pending)) count += 1;
    }
    return count;
  }

  /**
   * Commits the state a session holds while no turn runs, and ends the turn
   * whose states were being recorded. Every turn boundary runs this: the run
   * and resume finally, the runner's queue-removal settles, and a prompt that
   * settles with no turn. The controller announces only a state that
   * changed, so an Idle committed over an Idle is reconciled here: this is
   * where an admitted request that started no turn releases the session.
   */
  commitRestingWorkingState(): void {
    this.sessionController.setWorkingState(
      this.hasPendingPrompts()
        ? DroidWorkingState.WaitingForToolConfirmation
        : DroidWorkingState.Idle
    );
    this.turnWorkingState = undefined;
    this.reconcile();
  }

  /**
   * A permission outranks a question, matching the roster the orchestrator
   * reads; the session service decides whether the session publishes it.
   * Best effort: reporting must never interrupt the prompt it describes. Stop
   * and dispose paths skip it because the Idle status that follows clears it.
   */
  private syncSessionAttention(): void {
    try {
      getSessionService().syncSessionAttention(
        missionAgentAttentionKind({
          permissionRequests: this.pendingPermissionRequests.size,
          askUserRequests: this.blockingAskUserRequestCount(),
        })
      );
    } catch (error) {
      logWarn('[JsonRpcAdapter] Failed to report session attention', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  rejectAllPendingPickOptionsRequests(): void {
    for (const [
      requestId,
      pending,
    ] of this.pendingPickOptionsRequests.entries()) {
      logInfo('[JsonRpcAdapter] Rejecting pending pick-options request', {
        requestId,
      });

      agentEventBus.emit(AgentEvent.PickOptionsResponse, {
        requestId,
        result: { cancelled: true, selectedIds: [] },
        sessionId: pending.sessionId,
      });

      this.pendingPickOptionsRequests.delete(requestId);
    }
  }

  /**
   * Get count of pending permission requests
   */
  getPendingPermissionCount(): number {
    return this.pendingPermissionRequests.size;
  }

  /**
   * Get pending permission requests for session restore (load_session)
   * Returns the full request params extended with requestId, matching LoadSessionResult type
   */
  getPendingPermissions(): Array<
    RequestPermissionRequest['params'] & { requestId: string }
  > {
    return Array.from(this.pendingPermissionRequests.entries()).map(
      ([requestId, entry]) => ({
        requestId,
        ...entry.request.params, // Include full params (toolUses, options)
      })
    );
  }

  /**
   * Get pending ask-user requests for session restore (load_session)
   * Returns the full request params extended with requestId, matching LoadSessionResult type
   */
  getPendingAskUserRequests(): Array<
    AskUserRequest['params'] & { requestId: string }
  > {
    return Array.from(this.pendingAskUserRequests.entries()).map(
      ([requestId, entry]) => ({
        requestId,
        ...entry.request.params,
      })
    );
  }

  /**
   * Get pending pick-options requests for session restore (load_session).
   */
  getPendingPickOptionsRequests(): Array<
    PickOptionsRequestParams & { requestId: string }
  > {
    return Array.from(this.pendingPickOptionsRequests.entries()).map(
      ([requestId, entry]) => ({
        requestId,
        ...entry.request.params,
      })
    );
  }

  /**
   * Tell the client a permission request is settled. Every exit — a response,
   * a cancel, an abort, a round-trip failure, a reject-all — goes through here
   * so the envelope, the all-ids projection and its reason stay in one place.
   */
  private emitPermissionResolved(
    request: RequestPermissionRequest,
    outcome: ToolConfirmationOutcome,
    respondedBy?: MessageAuthor
  ): void {
    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      notification: {
        type: SessionNotificationType.PERMISSION_RESOLVED,
        requestId: request.id,
        // The field lists every id the request resolved, denied and cancelled
        // ones included: DaemonSessionController drops its buffered answer for
        // each of them once the daemon confirms the resolution.
        toolUseIds: requestedToolUseIds(request),
        selectedOption: outcome,
        ...(respondedBy && { respondedBy }),
      },
    });
  }

  private emitToolCallNotification(
    id: string,
    name: string,
    input: Record<string, unknown>
  ): void {
    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      notification: {
        type: SessionNotificationType.TOOL_CALL,
        toolUse: {
          type: MessageContentBlockType.ToolUse,
          id,
          name,
          input,
        },
      },
    });
  }

  /**
   * Publishes a load's result in the notification stream. Called in the
   * synchronous step that read the session, so the page is in order with the
   * notifications written before and after it.
   */
  emitSessionPage(requestId: string, page: SessionPage): void {
    this.emitNotification(DroidClientMethod.SESSION_PAGE, { requestId, page });
  }

  /**
   * Emit a JSON-RPC success response
   */
  emitResponse(
    requestId: string,
    result: JsonRpcBaseResponseSuccess['result']
  ): void {
    // Inject trace context from active span context
    const _meta: TraceContextMeta = {};
    OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

    const response: JsonRpcBaseResponseSuccess = {
      jsonrpc: JSONRPC_VERSION,
      type: 'response',
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: requestId,
      result,
      ...(_meta.traceparent ? { _meta } : {}),
    };
    this.write(response);
  }

  /**
   * Tells the daemon the session's working state. Authentication is reported
   * as thinking, and an Idle still owed background work as Idle, each with
   * the activity alongside. Going idle also carries the count of background
   * work the session still waits on.
   */
  private emitWorkingStateChanged(
    sessionId: string,
    state: DroidWorkingState,
    synthetic?: boolean
  ): void {
    this.tell(sessionId, {
      state,
      activity: reportedActivity(sessionId, state),
      backgroundWork:
        state === DroidWorkingState.Idle
          ? countOwedBackgroundWork(sessionId)
          : undefined,
      ...(synthetic && { synthetic: true }),
    });
  }

  private tell(sessionId: string, report: WorkingStateReport): void {
    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      sessionId,
      notification: {
        type: SessionNotificationType.DROID_WORKING_STATE_CHANGED,
        newState:
          report.state === DroidWorkingState.Authenticating
            ? DroidWorkingState.Thinking
            : report.state,
        activity: report.activity,
        ...(report.backgroundWork !== undefined && {
          backgroundWork: report.backgroundWork,
        }),
        ...(report.synthetic && { synthetic: true }),
      },
    });
    this.told = { sessionId, ...report };
  }

  /**
   * The one teller of an Idle that already stands. A turn tells the Idle it
   * ends with; what that Idle owes can then change with no turn, either way:
   * work that cleared (abandoned work, a reaped child, a background command
   * past its keep-alive budget) or work that came back (a child let past a
   * permission prompt). So everything such a change can come through runs
   * this: the resting commit, a child signal, a change of the tracked
   * commands, a load, and the runner wherever a request, a turn or a
   * compaction takes the session out of rest. It runs again on a timer
   * while the resting session owes work that can end unannounced.
   *
   * It tells the Idle the session's work adds up to now, when that differs
   * from what the daemon was last told, and only for a session at rest. A
   * turn tells its own states from its admission on, and so does a
   * completion queued as the session's next turn, which its producer holds
   * past the runner's phase: a client takes any Idle as a finished turn, so
   * one told under either would end that turn for it. Whatever releases
   * the session runs the resting commit, so nothing is re-checked under a
   * turn. A pending prompt or an automation run's held Idle stands in place
   * of the Idle.
   */
  reconcile(): void {
    const unsettled = this.isLive() && this.tellRestingIdle();
    clearTimeout(this.recheck);
    this.recheck = unsettled
      ? setTimeout(() => this.reconcile(), IDLE_RECHECK_MS).unref()
      : undefined;
  }

  /**
   * {@link reconcile}'s reading of the session; returns whether the answer
   * can still change with nothing to announce it. Telling the Idle rewrites
   * the background process store, which throws on persistence failures: a
   * failed report leaves what was told in place, to be told again.
   */
  private tellRestingIdle(): boolean {
    const sessionId = this.sessionController.getSessionId();
    if (
      !sessionId ||
      this.getTurnPhase() !== TurnPhase.None ||
      this.sessionController.getWorkingState() !== DroidWorkingState.Idle ||
      getSessionService().isDaemonIdleHeld(sessionId)
    ) {
      return false;
    }
    try {
      if (hasQueuedBackgroundCompletion(sessionId)) return true;
      const activity = reportedActivity(sessionId, DroidWorkingState.Idle);
      const report: WorkingStateReport = {
        state: DroidWorkingState.Idle,
        activity,
        backgroundWork: countOwedBackgroundWork(sessionId),
      };
      const told =
        this.told?.sessionId === sessionId ? this.told : UNTOLD_REPORT;
      if (
        told.state !== report.state ||
        told.activity !== report.activity ||
        told.backgroundWork !== report.backgroundWork
      ) {
        // A mission agent's hosted status follows the same work, and nothing
        // else tells it that the session's own work ended without a turn. It
        // goes first: a failed read then leaves the Idle untold, and the
        // re-check repeats both.
        getSessionService().syncHostedChildStatus(sessionId);
        this.tell(sessionId, report);
      }
      return activity !== undefined;
    } catch (error) {
      logWarn("[JsonRpcAdapter] Failed to reconcile the session's Idle", {
        sessionId,
        cause: error,
      });
      return true;
    }
  }

  /**
   * Coalesces a burst of tracker changes into one snapshot, then reconciles
   * the Idle with the commands that are left. The first tool result after a
   * change inside the window sends the snapshot early; the window still ends
   * with its own read.
   */
  private scheduleBackgroundProcessesNotification(): void {
    this.backgroundProcessesUnsent = true;
    if (this.backgroundProcessesTimer) return;
    this.backgroundProcessesTimer = setTimeout(() => {
      this.backgroundProcessesTimer = undefined;
      this.backgroundProcessesUnsent = false;
      this.emitBackgroundProcessesChanged();
      this.reconcile();
    }, BACKGROUND_PROCESSES_NOTIFICATION_DEBOUNCE_MS);
    this.backgroundProcessesTimer.unref?.();
  }

  private emitBackgroundProcessesChanged(): void {
    // Reading the snapshot rewrites the tracker store, which throws on
    // persistence failures; a missed footer refresh must not crash the run.
    try {
      const sessionId = this.sessionController.getSessionId();
      if (!sessionId) return;
      const snapshot = sessionBackgroundProcesses(sessionId);
      const key = JSON.stringify({ sessionId, processes: snapshot.processes });
      if (key === this.lastBackgroundProcessesKey) return;
      this.lastBackgroundProcessesKey = key;
      this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
        sessionId,
        notification: {
          type: SessionNotificationType.BACKGROUND_PROCESSES_CHANGED,
          ...snapshot,
        },
      });
    } catch (error) {
      logWarn('[JsonRpcAdapter] Failed to report background processes', {
        cause: error,
      });
    }
  }

  /**
   * Emit a JSON-RPC notification
   */
  private emitNotification(
    ...[method, params]:
      | [DroidClientMethod.SESSION_NOTIFICATION, SessionNotificationParams]
      | [DroidClientMethod.SESSION_PAGE, SessionPageNotification['params']]
      | [DroidClientMethod.DISCONNECT, DisconnectEvent['params']]
  ): void {
    // Trace the notification send operation
    OtelTracing.trace(
      SpanName.CLI_SEND_NOTIFICATION,
      (span) => {
        span.addEvent(SpanEvent.SENDING);

        // Inject trace context from active span context
        const _meta: TraceContextMeta = {};
        OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

        this.write({
          jsonrpc: JSONRPC_VERSION,
          type: 'notification',
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          method,
          params,
          ...(_meta.traceparent ? { _meta } : {}),
        });

        span.addEvent(SpanEvent.SENT);
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: method,
          ...(method === DroidClientMethod.SESSION_NOTIFICATION && {
            [SpanAttribute.NOTIFICATION_TYPE]: params.notification.type,
          }),
        },
      }
    );
  }

  /**
   * Emit settings updated notification
   */
  private emitSettingsUpdatedNotification(
    updates: Partial<SessionSettings> & {
      sandbox?: SandboxStatus;
      availableModels?: AvailableModelConfig[];
    },
    requestId?: string
  ): void {
    // Always include spec mode fields from the current settings state.
    // Presence of specModeModelId means spec mode is active; absence means it's not.
    const currentSettings = this.sessionController.getSettings();
    const missionSettings = currentSettings.missionSettings;

    const notification: SettingsUpdatedNotification = {
      type: SessionNotificationType.SETTINGS_UPDATED,
      ...(requestId !== undefined && { requestId }),
      settings: {
        ...(updates.modelId !== undefined && { modelId: updates.modelId }),
        ...(updates.reasoningEffort !== undefined && {
          reasoningEffort: updates.reasoningEffort,
        }),
        ...(updates.autonomyMode !== undefined && {
          autonomyMode: updates.autonomyMode,
        }),
        ...(updates.interactionMode !== undefined && {
          interactionMode: updates.interactionMode,
        }),
        ...(updates.autonomyLevel !== undefined && {
          autonomyLevel: updates.autonomyLevel,
        }),
        // Policy context, not a user setting: always included so clients can
        // rebuild autonomy pickers from any settings update without extra RPCs.
        availableAutonomyLevels: getAllowedAutonomyLevels(
          getSettingsService().getMaxAutonomyLevel()
        ),
        // Like spec fields: always sourced from current state. Presence
        // means the active slot is routed; absence tells clients to clear.
        ...(currentSettings.routedModelId !== undefined && {
          routedModelId: currentSettings.routedModelId,
        }),
        ...(currentSettings.routedReasoningEffort !== undefined && {
          routedReasoningEffort: currentSettings.routedReasoningEffort,
        }),
        ...(currentSettings.specModeModelId !== undefined &&
          currentSettings.specModeModelId !== null && {
            specModeModelId: currentSettings.specModeModelId,
          }),
        ...(currentSettings.specModeReasoningEffort !== undefined &&
          currentSettings.specModeReasoningEffort !== null && {
            specModeReasoningEffort: currentSettings.specModeReasoningEffort,
          }),
        ...(updates.enabledToolIds !== undefined && {
          additionalToolIds: currentSettings.enabledToolIds,
          enabledToolIds: currentSettings.enabledToolIds,
        }),
        ...(updates.disabledToolIds !== undefined && {
          disabledToolIds: currentSettings.disabledToolIds,
        }),
        ...(updates.restrictToolIds !== undefined && {
          restrictToolIds: currentSettings.restrictToolIds,
        }),
        ...(missionSettings !== undefined && {
          missionSettings,
        }),
        ...(updates.compactionThresholdCheckEnabled !== undefined && {
          compactionThresholdCheckEnabled:
            currentSettings.compactionThresholdCheckEnabled,
        }),
        ...(updates.tags !== undefined && { tags: updates.tags }),
        ...(updates.artifacts !== undefined && {
          artifacts: updates.artifacts,
        }),
        migrationActive: currentSettings.migrationActive,
        migrationDirectory: currentSettings.migrationDirectory,
        ...(updates.sharedFolderPath !== undefined && {
          sharedFolderPath: updates.sharedFolderPath,
        }),
        hasPendingStandardRestore: currentSettings.hasPendingStandardRestore,
        // Always from current state: Spec mode and eligibility change it
        // without a Fusion update, and absence tells clients to hide Fusion.
        ...(currentSettings.fusion !== undefined && {
          fusion: currentSettings.fusion,
        }),
        ...(updates.sandbox !== undefined && { sandbox: updates.sandbox }),
        ...(updates.availableModels !== undefined && {
          availableModels: updates.availableModels,
        }),
      },
    };

    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      notification,
    });
  }

  emitAvailableModelsUpdated(availableModels: AvailableModelConfig[]): void {
    this.emitSettingsUpdatedNotification({ availableModels });
  }

  emitSettingsUpdatedAck(requestId: string): void {
    this.emitSettingsUpdatedNotification(
      { ...this.sessionController.getSettings() },
      requestId
    );
  }

  /**
   * Clean up subscriptions
   */
  dispose(): void {
    this.unsubscribePeerVersion();
    this.unsubscribeBackgroundProcesses();
    this.unsubscribeBackgroundProcesses = () => {};
    clearTimeout(this.backgroundProcessesTimer);
    this.backgroundProcessesTimer = undefined;
    this.unregisterWorkingStatePublisher();
    this.unregisterWorkingStatePublisher = () => {};
    this.unregisterOwnBackgroundWorkSource();
    this.unregisterOwnBackgroundWorkSource = () => {};
    this.unregisterIdleReconciler();
    this.unregisterIdleReconciler = () => {};
    clearTimeout(this.recheck);
    this.recheck = undefined;
    this.told = undefined;
    this.isLive = () => false;
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.pendingPermissionRequests.clear();
    this.pendingAskUserRequests.clear();
    this.pendingPickOptionsRequests.clear();
  }
}
