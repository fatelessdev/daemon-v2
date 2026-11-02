import {
  DroidEvent,
  visibleMessageContent,
  type PendingAskUserRequest,
  type PendingPermission,
} from '@factory/daemon-sdk';
import { MissionV2SessionKind } from '@factory/common/session';
import { getMissionV2SessionTagPointer } from '@factory/utils/session';
import {
  isFactoryDisplayable402,
  isTimeoutError,
} from '@factory/droid-core/llms/errors';
import {
  AskUserResultSchema,
  DroidClientMethod,
  DroidWorkingState,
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
  type SessionNotificationParams,
  type SessionNotificationEvent,
  type SettingsUpdatedNotification,
  type CreateMessageNotification,
  type ToolResultNotification,
  type ErrorNotification,
  type RequestPermissionRequest,
  type AskUserRequest,
  type AskUserResult,
  type PickOptionsRequest,
  type PickOptionsRequestParams,
  type PickOptionsResult,
  PickOptionsResultSchema,
  type SandboxStatus,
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
import { countOwedBackgroundWork } from '@/exec/owedWork';
import type { JsonRpcWire } from '@/exec/wire/types';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import { BACKGROUND_PROCESSES_NOTIFICATION_DEBOUNCE_MS } from '@/services/constants';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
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

interface PendingPickOptionsRequest {
  sessionId: string;
  request: PickOptionsRequest;
  timestamp: number;
}

/**
 * JsonRpcProtocolAdapter translates AgentEventBus events to JSON-RPC protocol.
 *
 * This adapter subscribes to the shared event bus and emits JSON-RPC notifications
 * to its wire. It handles all protocol-specific formatting while delegating business
 * logic to SessionController and other shared components.
 *
 * Usage:
 * ```typescript
 * const adapter = new JsonRpcProtocolAdapter(sessionController, wire);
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
  private unsubscribe: (() => void) | null = null;

  private unregisterWorkingStatePublisher: () => void = () => {};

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

  private unsubscribeBackgroundProcesses: () => void = () => {};

  /** The client asked for its mission workers' own session notifications. */
  private forwardMissionWorkerNotifications = false;

  /** Live relays of mission workers' notifications, by worker session id. */
  private missionWorkerRelays = new Map<string, () => void>();

  /**
   * Questions and permission requests of this lead's workstream agents,
   * relayed to this client under these ids (see `relayWorkstreamAgentPrompts`).
   */
  private agentPrompts = new Map<
    string,
    { kind: 'ask' | 'permission'; requestId: string; sessionId: string }
  >();

  private stopAgentPromptRelay: (() => void) | null = null;

  private backgroundProcessesTimer: ReturnType<typeof setTimeout> | undefined;

  /** The last background-process set sent, so an unchanged set is not resent. */
  private lastBackgroundProcessesKey: string | undefined;

  constructor(
    private sessionController: SessionController,
    private readonly wire: JsonRpcWire
  ) {
    this.setupEventSubscriptions();
  }

  private write(data: JsonRpcMessage): void {
    this.wire.write(data);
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
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.THINKING_TEXT_DELTA,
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
        const sessionService = getSessionService();
        if (params.state === DroidWorkingState.Idle) {
          // An automation run's Task children can hold its Idle from the
          // daemon, which the run reports ExecutingTool to in its place.
          if (sessionService.holdIdleForChildren(params.sessionId)) {
            this.emitWorkingStateChanged(
              params.sessionId,
              DroidWorkingState.ExecutingTool
            );
            return;
          }
        } else {
          sessionService.turnReportedToDaemon(params.sessionId);
        }
        this.emitWorkingStateChanged(params.sessionId, params.state);
      },

      [AgentEvent.AgentTurnCompleted]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          sessionId: params.sessionId,
          notification: {
            type: SessionNotificationType.AGENT_TURN_COMPLETED,
            reason: params.reason,
            turnId: params.turnId,
            tokenUsage: params.tokenUsage,
            cumulativeTokenUsage: params.cumulativeTokenUsage,
            childTokenUsage: params.childTokenUsage,
            cumulativeChildTokenUsage: params.cumulativeChildTokenUsage,
            durationMs: params.durationMs,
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
            visibleBoundaryMessageId: params.visibleBoundaryMessageId,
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
          pending.input = params.replaceInput
            ? params.partialInput
            : { ...pending.input, ...params.partialInput };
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
        const toolResultNotification: ToolResultNotification = {
          type: SessionNotificationType.TOOL_RESULT,
          toolUseId: params.toolUseId,
          messageId: params.messageId,
          content: params.content,
          isError: params.isError,
          ...(params.respondedBy && { respondedBy: params.respondedBy }),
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

        // Suppress the raw error notification only when the backend
        // explicitly opted into rendering this 402 to the user via the
        // `displayToUser: true` flag — in that case AgentLoop has
        // already persisted a formatted user-only system message and we
        // don't want clients to render a duplicate copy. Non-displayable
        // 402s (legacy backends, unexpected shapes, etc.) still surface
        // as a normal error notification so the client sees something.
        if (isFactoryDisplayable402(params.error)) {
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
          errorType: isTimeoutError(params.error)
            ? DroidErrorType.TIMEOUT_ERROR
            : DroidErrorType.ERROR,
          timestamp: new Date().toISOString(),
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
      },

      [AgentEvent.PickOptionsRequest]: (params) => {
        this.handlePickOptionsRequestEvent(params);
      },

      [AgentEvent.PickOptionsResponse]: (params) => {
        // Same cleanup role as the AskUserResponse subscription above.
        this.pendingPickOptionsRequests.delete(params.requestId);
      },

      [AgentEvent.SettingsUpdated]: (params) => {
        this.emitSettingsUpdatedNotification(params.settings, params.requestId);
      },

      [AgentEvent.ProjectNotification]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification: params.notification,
        });
        const { notification } = params;
        if (notification.type === SessionNotificationType.MISSION_WORKER_STARTED) {
          this.relayMissionWorker(notification.workerSessionId);
        } else if (
          notification.type === SessionNotificationType.MISSION_WORKER_COMPLETED
        ) {
          this.missionWorkerRelays.get(notification.workerSessionId)?.();
          this.missionWorkerRelays.delete(notification.workerSessionId);
        }
      },

      [AgentEvent.QueuedMessagesDiscarded]: (params) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification: {
            type: SessionNotificationType.QUEUED_MESSAGES_DISCARDED,
            text: params.text,
            ...(params.requestId && { requestId: params.requestId }),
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
  }): void {
    // Emit state change to waiting for confirmation
    this.sessionController.setWorkingState(
      DroidWorkingState.WaitingForToolConfirmation
    );

    const request = OtelTracing.trace(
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
          },
          ...(_meta.traceparent ? { _meta } : {}),
        };

        this.write(req);

        return req;
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: DroidClientMethod.ASK_USER,
        },
      }
    );

    this.pendingAskUserRequests.set(params.requestId, {
      sessionId: params.sessionId,
      request,
      timestamp: Date.now(),
    });
    this.syncSessionAttention();

    logInfo('[JsonRpcAdapter] Ask-user request forwarded', {
      requestId: params.requestId,
      toolCallId: params.toolCallId,
      count: params.questions.length,
    });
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
    this.syncSessionAttention();

    // Return to streaming state
    this.sessionController.setWorkingState(
      DroidWorkingState.StreamingAssistantMessage
    );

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

    this.pendingAskUserRequests.delete(requestId);
    this.syncSessionAttention();

    this.sessionController.setWorkingState(
      DroidWorkingState.StreamingAssistantMessage
    );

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
    this.sessionController.setWorkingState(
      DroidWorkingState.WaitingForToolConfirmation
    );

    const request = OtelTracing.trace(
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

        this.write(req);

        return req;
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: DroidClientMethod.PICK_OPTIONS,
        },
      }
    );

    this.pendingPickOptionsRequests.set(params.requestId, {
      sessionId: params.sessionId,
      request,
      timestamp: Date.now(),
    });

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

    this.sessionController.setWorkingState(
      DroidWorkingState.StreamingAssistantMessage
    );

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

    this.sessionController.setWorkingState(
      DroidWorkingState.StreamingAssistantMessage
    );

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

    this.sessionController.setWorkingState(
      DroidWorkingState.StreamingAssistantMessage
    );

    agentEventBus.emit(AgentEvent.PermissionResponse, {
      requestId,
      approvedToolIds: [],
      outcome: ToolConfirmationOutcome.Cancel,
      sessionId: pending.sessionId,
      failure,
    });

    if (!isConflictFailure) {
      this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
        notification: {
          type: SessionNotificationType.PERMISSION_RESOLVED,
          requestId,
          toolUseIds: [],
          selectedOption: ToolConfirmationOutcome.Cancel,
        },
      });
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
    const agentPrompt = this.agentPrompts.get(requestId);
    if (agentPrompt) {
      this.agentPrompts.delete(requestId);
      this.answerAgentPrompt(agentPrompt, response);
      return true;
    }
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
      message: { ...message, content: visibleContent },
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
    // Emit state change to waiting for confirmation
    this.sessionController.setWorkingState(
      DroidWorkingState.WaitingForToolConfirmation
    );

    // Trace the permission request send operation
    const request = OtelTracing.trace(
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

        // Emit request to stdout
        this.write(req);

        return req;
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: DroidClientMethod.REQUEST_PERMISSION,
        },
      }
    );

    // Track the request so we can emit PermissionResponse when client responds
    this.pendingPermissionRequests.set(params.requestId, {
      sessionId: params.sessionId,
      request,
      timestamp: Date.now(),
    });
    this.syncSessionAttention();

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
      signal?: AbortSignal;
    }
  ): Promise<PermissionResponse> {
    const requestId = options?.requestId ?? generateUUID();
    const sessionId =
      options?.sessionId ?? this.sessionController.getSessionId() ?? 'unknown';

    // Emit state change to waiting for confirmation
    this.sessionController.setWorkingState(
      DroidWorkingState.WaitingForToolConfirmation
    );

    // Trace the permission request send operation
    const request = OtelTracing.trace(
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
          },
          ...(_meta.traceparent ? { _meta } : {}),
        };

        // Emit request to stdout
        this.write(req);

        return req;
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: DroidClientMethod.REQUEST_PERMISSION,
        },
      }
    );

    // Track the request
    this.pendingPermissionRequests.set(requestId, {
      sessionId,
      request,
      timestamp: Date.now(),
    });
    this.syncSessionAttention();

    // Listen for the response via event bus
    return new Promise<PermissionResponse>((resolve, reject) => {
      let settled = false;
      let handleAbort: () => void;
      const handleResponse = (
        payload: AgentEventPayloads[AgentEvent.PermissionResponse]
      ) => {
        if (payload.requestId !== requestId || settled) {
          return;
        }
        settled = true;
        agentEventBus.off(AgentEvent.PermissionResponse, handleResponse);
        options?.signal?.removeEventListener('abort', handleAbort);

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
      handleAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        agentEventBus.off(AgentEvent.PermissionResponse, handleResponse);
        options?.signal?.removeEventListener('abort', handleAbort);
        if (this.pendingPermissionRequests.delete(requestId)) {
          this.syncSessionAttention();
          this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
            notification: {
              type: SessionNotificationType.PERMISSION_RESOLVED,
              requestId,
              toolUseIds: [],
              selectedOption: ToolConfirmationOutcome.Cancel,
            },
          });
        }
        reject(new ToolAbortError());
      };
      agentEventBus.on(AgentEvent.PermissionResponse, handleResponse);
      options?.signal?.addEventListener('abort', handleAbort, { once: true });
      if (options?.signal?.aborted) {
        handleAbort();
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
    const pendingToolIds = pending.request.params.toolUses.map(
      (toolUse) => toolUse.toolUse.id
    );
    const resolvedApprovedToolIds = isCancelled
      ? []
      : (approvedToolIds ?? pendingToolIds);

    // Approval resumes tool execution; cancel hands control back to the agent loop.
    this.sessionController.setWorkingState(
      isCancelled
        ? DroidWorkingState.StreamingAssistantMessage
        : DroidWorkingState.ExecutingTool
    );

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

    // Emit PERMISSION_RESOLVED notification to frontend client
    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      notification: {
        type: SessionNotificationType.PERMISSION_RESOLVED,
        requestId,
        toolUseIds: resolvedApprovedToolIds,
        selectedOption: outcome,
        ...(respondedBy && { respondedBy }),
      },
    });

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
      this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
        notification: {
          type: SessionNotificationType.PERMISSION_RESOLVED,
          requestId,
          toolUseIds: [],
          selectedOption: ToolConfirmationOutcome.Cancel,
        },
      });
    }
    this.pendingPermissionRequests.clear();
  }

  rejectAllPendingAskUserRequests(): void {
    for (const [requestId, pending] of this.pendingAskUserRequests.entries()) {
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
          askUserRequests: this.pendingAskUserRequests.size,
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
   * as thinking, with the activity alongside. Going idle carries the
   * background work the session still waits on.
   */
  private emitWorkingStateChanged(
    sessionId: string,
    state: DroidWorkingState
  ): void {
    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      sessionId,
      notification: {
        type: SessionNotificationType.DROID_WORKING_STATE_CHANGED,
        newState:
          state === DroidWorkingState.Authenticating
            ? DroidWorkingState.Thinking
            : state,
        activity:
          state === DroidWorkingState.Authenticating ? state : undefined,
        ...(state === DroidWorkingState.Idle && {
          backgroundWork: countOwedBackgroundWork(sessionId),
        }),
      },
    });
  }

  /** Coalesces a burst of tracker changes into one snapshot. */
  private scheduleBackgroundProcessesNotification(): void {
    if (this.backgroundProcessesTimer) return;
    this.backgroundProcessesTimer = setTimeout(() => {
      this.backgroundProcessesTimer = undefined;
      // Reading the snapshot rewrites the tracker store, which throws on
      // persistence failures; a missed footer refresh must not crash the run.
      try {
        this.emitBackgroundProcessesChanged();
      } catch (error) {
        logWarn('[JsonRpcAdapter] Failed to report background processes', {
          cause: error,
        });
      }
    }, BACKGROUND_PROCESSES_NOTIFICATION_DEBOUNCE_MS);
    this.backgroundProcessesTimer.unref?.();
  }

  private emitBackgroundProcessesChanged(): void {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) return;
    const snapshot = backgroundProcessTracker.getSessionSnapshot(sessionId);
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
  }

  /**
   * Emit a JSON-RPC notification
   */
  private emitNotification(
    method: DroidClientMethod.SESSION_NOTIFICATION,
    params: SessionNotificationParams
  ): void {
    // Trace the notification send operation
    OtelTracing.trace(
      SpanName.CLI_SEND_NOTIFICATION,
      (span) => {
        span.addEvent(SpanEvent.SENDING);

        // Inject trace context from active span context
        const _meta: TraceContextMeta = {};
        OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

        const notification: SessionNotificationEvent = {
          jsonrpc: JSONRPC_VERSION,
          type: 'notification',
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          method,
          params,
          ...(_meta.traceparent ? { _meta } : {}),
        };
        this.write(notification);

        span.addEvent(SpanEvent.SENT);
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: method,
          [SpanAttribute.NOTIFICATION_TYPE]: params.notification.type,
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
        hasPendingStandardRestore: currentSettings.hasPendingStandardRestore,
        ...(updates.sandbox !== undefined && { sandbox: updates.sandbox }),
      },
    };

    this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
      notification,
    });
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
  /**
   * Relay mission workers' own session notifications to this client (see
   * `forwardMissionWorkerNotifications` on initialize and load).
   */
  setForwardMissionWorkerNotifications(forward: boolean): void {
    this.forwardMissionWorkerNotifications = forward;
    if (!forward) {
      this.stopMissionWorkerRelays();
      this.stopAgentPromptRelay?.();
      this.stopAgentPromptRelay = null;
    } else {
      this.relayWorkstreamAgentPrompts();
    }
  }

  /**
   * A workstream's agents run in this process's daemon core, which leaves an
   * agent's AskUser or permission request pending for that agent's own
   * surface (its window in Factory's apps). A client driving the lead over
   * exec is that surface, so the requests of this lead's agents go to it,
   * marked with the agent (`agentSessionId`, `agentTitle`), and its answers go
   * back to the agent. Without it such an agent waits forever. The agents'
   * own session notifications go along too, wrapped as a mission worker's
   * (`workerSessionId` is the agent), so the client streams each agent's
   * transcript live as it does a mission worker's.
   */
  private relayWorkstreamAgentPrompts(): void {
    if (this.stopAgentPromptRelay) {
      return;
    }
    const adapter = getTuiDaemonAdapter();
    // Notifications stream per delta: a session's role is read once.
    const roles = new Map<string, string | undefined>();
    const agentOf = (sessionId: string): string | undefined => {
      if (roles.has(sessionId)) return roles.get(sessionId);
      const title = readAgentTitle(sessionId);
      // An agent is tagged when it is created, before it says anything.
      roles.set(sessionId, title);
      return title;
    };
    const readAgentTitle = (sessionId: string): string | undefined => {
      const lead = this.sessionController.getSessionId();
      const pointer = getMissionV2SessionTagPointer(
        getSessionService().readSavedSessionTagsById(sessionId)
      );
      if (
        !lead ||
        pointer?.kind !== MissionV2SessionKind.Agent ||
        pointer.missionId !== lead
      ) {
        return undefined;
      }
      return getSessionService().getSessionTitle(sessionId) ?? 'Agent';
    };
    const send = (
      kind: 'ask' | 'permission',
      requestId: string,
      sessionId: string,
      method: DroidClientMethod,
      params: Record<string, unknown>
    ): void => {
      const id = `agent-${kind}-${requestId}`;
      this.agentPrompts.set(id, { kind, requestId, sessionId });
      this.write({
        type: 'request',
        jsonrpc: JSONRPC_VERSION,
        factoryApiVersion: LEGACY_FACTORY_API_VERSION,
        factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
        method,
        id,
        params,
      } as unknown as RequestPermissionRequest);
    };
    const offAsk = adapter.onControllerEvent(
      DroidEvent.AskUserRequested,
      (request: PendingAskUserRequest) => {
        const agentTitle = agentOf(request.sessionId);
        if (agentTitle === undefined) return;
        send('ask', request.requestId, request.sessionId, DroidClientMethod.ASK_USER, {
          toolCallId: request.toolCallId,
          questions: request.questions,
          agentSessionId: request.sessionId,
          agentTitle,
        });
      }
    );
    const offPermission = adapter.onControllerEvent(
      DroidEvent.PermissionRequested,
      (permission: PendingPermission) => {
        const agentTitle = agentOf(permission.sessionId);
        if (agentTitle === undefined) return;
        send(
          'permission',
          permission.requestId,
          permission.sessionId,
          DroidClientMethod.REQUEST_PERMISSION,
          {
            toolUses: permission.toolUses,
            options: permission.options,
            agentSessionId: permission.sessionId,
            agentTitle,
          }
        );
      }
    );
    const offNotifications = adapter.onControllerEvent(
      DroidEvent.SessionNotification,
      ({
        sessionId,
        notification,
      }: {
        sessionId: string;
        notification: Record<string, unknown>;
      }) => {
        if (agentOf(sessionId) === undefined) return;
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification: {
            type: SessionNotificationType.MISSION_WORKER_NOTIFICATION,
            workerSessionId: sessionId,
            notification,
          },
        });
      }
    );
    this.stopAgentPromptRelay = () => {
      offAsk();
      offPermission();
      offNotifications();
      this.agentPrompts.clear();
    };
  }

  /** The client's answer to a relayed agent prompt, sent on to the agent. */
  private answerAgentPrompt(
    prompt: { kind: 'ask' | 'permission'; requestId: string; sessionId: string },
    response: JsonRpcBaseResponseSuccess | JsonRpcBaseResponseFailure
  ): void {
    const adapter = getTuiDaemonAdapter();
    const result = 'result' in response ? response.result : undefined;
    const answered =
      prompt.kind === 'ask'
        ? (() => {
            const parsed = AskUserResultSchema.safeParse(result);
            return adapter.respondToAskUser({
              requestId: prompt.requestId,
              sessionId: prompt.sessionId,
              result: parsed.success ? parsed.data : { cancelled: true, answers: [] },
            });
          })()
        : (() => {
            const parsed = RequestPermissionResultSchema.safeParse(result);
            return adapter.respondToPermission({
              permissionId: prompt.requestId,
              sessionId: prompt.sessionId,
              selectedOption: parsed.success
                ? parsed.data.selectedOption
                : ToolConfirmationOutcome.Cancel,
              ...(parsed.success && parsed.data.comment
                ? { comment: parsed.data.comment }
                : {}),
            });
          })();
    void answered.catch((cause: unknown) => {
      logWarn('[JsonRpcAdapter] Could not answer a workstream agent prompt', {
        requestId: prompt.requestId,
        sessionId: prompt.sessionId,
        cause,
      });
    });
  }

  private relayMissionWorker(workerSessionId: string): void {
    if (
      !this.forwardMissionWorkerNotifications ||
      this.missionWorkerRelays.has(workerSessionId)
    ) {
      return;
    }
    const unsubscribe = getTuiDaemonAdapter().subscribeToSessionNotifications(
      workerSessionId,
      (notification) => {
        this.emitNotification(DroidClientMethod.SESSION_NOTIFICATION, {
          notification: {
            type: SessionNotificationType.MISSION_WORKER_NOTIFICATION,
            workerSessionId,
            notification: notification as unknown as Record<string, unknown>,
          },
        });
      }
    );
    this.missionWorkerRelays.set(workerSessionId, unsubscribe);
  }

  private stopMissionWorkerRelays(): void {
    for (const unsubscribe of this.missionWorkerRelays.values()) {
      unsubscribe();
    }
    this.missionWorkerRelays.clear();
  }

  dispose(): void {
    this.stopMissionWorkerRelays();
    this.unsubscribeBackgroundProcesses();
    this.unsubscribeBackgroundProcesses = () => {};
    clearTimeout(this.backgroundProcessesTimer);
    this.backgroundProcessesTimer = undefined;
    this.unregisterWorkingStatePublisher();
    this.unregisterWorkingStatePublisher = () => {};
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.pendingPermissionRequests.clear();
    this.pendingAskUserRequests.clear();
    this.pendingPickOptionsRequests.clear();
  }
}
