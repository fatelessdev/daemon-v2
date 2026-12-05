// eslint-disable-next-line max-classes-per-file -- PLT-76: migrated from file-level disable
import { EventEmitter } from 'events';

import {
  AgentTurnCompletionReason,
  type AgentTurnStopReason,
  type AgentTurnUsageLimit,
  DecompSessionType,
  DroidWorkingState,
  ToolConfirmationOutcome,
  ToolExecutionLifecyclePhase,
  type AskUserQuestion,
  type AskUserResult,
  type DiscardedQueuedMessage,
  type LlmRetryInfo,
  type McpAuthCompletedNotification,
  type McpAuthRequiredNotification,
  type McpStatusChangedNotification,
  type PickOptionsRequestParams,
  type PickOptionsResult,
  type SessionNotificationParams,
  type SessionTitleUpdateType,
  type TaskInvocationStatus,
  type ToolConfirmationInfo,
  type ToolConfirmationListItem,
  type ToolStreamingUpdate as ToolStreamingUpdatePayload,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  FactoryDroidMessage,
  type MessageAuthor,
  type ToolResultBlock,
  ScriptOracleState,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';

import type { SessionSettings } from '@/controllers/SessionController';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import type { ToolRoundtripFailure } from '@/utils/toolRoundtripFailure/types';

import type { TokenUsage } from '@factory/common/session/settings';

/**
 * Enum of all agent event names.
 */
// eslint-disable-next-line factory/enum-file-organization -- PLT-76: migrated from file-level disable
export enum AgentEvent {
  // Text streaming
  AssistantTextDelta = 'assistant-text-delta',
  ThinkingTextDelta = 'thinking-text-delta',
  TextBlockComplete = 'text-block-complete',
  ThinkingBlockComplete = 'thinking-block-complete',

  // Tool execution
  ToolCallStart = 'tool-call-start',
  ToolCallProgress = 'tool-call-progress',
  ToolInputComplete = 'tool-input-complete',
  ToolCallComplete = 'tool-call-complete',
  ToolResult = 'tool-result',
  ToolStreamingUpdate = 'tool-streaming-update',
  ToolExecutionHeartbeat = 'tool-execution-heartbeat',
  ToolExecutionPhaseChanged = 'tool-execution-phase-changed',
  ScriptOracleChanged = 'script-oracle-changed',

  // Messages
  MessageCreated = 'message-created',
  UserMessage = 'user-message',
  AssistantMessage = 'assistant-message',
  ToolMessage = 'tool-message',
  HookNoticeAppended = 'hook-notice-appended',

  // State changes
  WorkingStateChanged = 'working-state-changed',
  AgentTurnCompleted = 'agent-turn-completed',
  CancellationRequested = 'cancellation-requested',
  SettingsUpdated = 'settings-updated',
  SessionCompacted = 'session-compacted',

  // Session lifecycle
  SessionTitleUpdated = 'session-title-updated',
  SessionCreated = 'session-created',
  SessionLoaded = 'session-loaded',
  ChildSessionAvailable = 'child-session-available',
  ChildSessionSettled = 'child-session-settled',

  // Streaming lifecycle
  StreamingStart = 'streaming-start',
  StreamingComplete = 'streaming-complete',
  AssistantMessageRetracted = 'assistant-message-retracted',

  // MCP
  McpStatusChanged = 'mcp-status-changed',
  McpAuthRequired = 'mcp-auth-required',
  McpAuthCompleted = 'mcp-auth-completed',

  // Project (decomposition mode)
  ProjectNotification = 'project-notification',

  // Errors
  AgentError = 'agent-error',
  LlmRetryScheduled = 'llm-retry-scheduled',

  // Permission requests
  PermissionRequest = 'permission-request',
  PermissionResponse = 'permission-response',

  // Ask-user requests
  AskUserRequest = 'ask-user-request',
  AskUserResponse = 'ask-user-response',
  PickOptionsRequest = 'pick-options-request',
  PickOptionsResponse = 'pick-options-response',

  // Queue management
  QueuedMessagesDiscarded = 'queued-messages-discarded',
}

/**
 * Agent event types with their payload signatures.
 *
 * All modes (TUI, StreamingJSONRPC, ACP) emit these events through the shared
 * event bus. Protocol adapters subscribe and translate to their specific formats.
 */
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export interface AgentEventPayloads {
  // Text streaming
  [AgentEvent.AssistantTextDelta]: {
    messageId: string;
    blockIndex: number;
    textDelta: string;
    sessionId: string;
  };
  [AgentEvent.ThinkingTextDelta]: {
    messageId: string;
    blockIndex: number;
    textDelta: string;
    sessionId: string;
    progressUpdate?: boolean;
  };
  [AgentEvent.TextBlockComplete]: {
    messageId: string;
    blockIndex: number;
    sessionId: string;
  };
  [AgentEvent.ThinkingBlockComplete]: {
    messageId: string;
    blockIndex: number;
    sessionId: string;
    durationMs?: number;
    progressUpdate?: boolean;
  };
  // Tool execution
  [AgentEvent.ToolCallStart]: {
    id: string;
    name: string;
    input: Record<string, unknown>;
    sessionId: string;
  };
  [AgentEvent.ToolCallProgress]: {
    id: string;
    partialInput: Record<string, unknown>;
    replaceInput?: boolean;
    sessionId: string;
  };
  [AgentEvent.ToolInputComplete]: {
    sessionId: string;
  };
  [AgentEvent.ToolCallComplete]: {
    id: string;
    result: string;
    isError: boolean;
    sessionId: string;
  };
  [AgentEvent.ToolResult]: {
    toolUseId: string;
    messageId: string;
    content: NonNullable<ToolResultBlock['content']>;
    isError: boolean;
    sessionId: string;
    respondedBy?: MessageAuthor;
    /** See `ToolResultSchema.modelOnly`. */
    modelOnly?: boolean;
  };
  [AgentEvent.ToolStreamingUpdate]: {
    id: string;
    name: string;
    update: ToolStreamingUpdatePayload;
    sessionId: string;
  };
  /**
   * Keep-alive signal emitted while a long-running tool (e.g. Execute) is
   * actively executing but not producing new streaming output, and while a
   * background Execute command whose exit will wake the session is still
   * running. The JsonRpcProtocolAdapter translates this to a
   * TOOL_EXECUTION_HEARTBEAT session notification, which the daemon consumes
   * to refresh session inactivity timers and machine activity, and which a
   * parent watching this session as a subagent reads as progress unless it is
   * detached. Not rendered by UI consumers.
   */
  [AgentEvent.ToolExecutionHeartbeat]: {
    toolUseId: string;
    toolName: string;
    sessionId: string;
    /** See ToolExecutionHeartbeatNotificationSchema.detached. */
    detached?: boolean;
  };
  [AgentEvent.ToolExecutionPhaseChanged]: {
    toolUseId: string;
    toolName: string;
    phase: ToolExecutionLifecyclePhase;
    sessionId: string;
  };
  [AgentEvent.ScriptOracleChanged]: {
    sessionId: string;
    scriptToolUseId: string;
    oracle: ScriptOracleState;
  };

  // Messages
  [AgentEvent.MessageCreated]: {
    message: FactoryDroidMessage;
    sessionId: string;
    /** Request ID for queued message tracking - passed through to CREATE_MESSAGE notification */
    requestId?: string;
  };
  [AgentEvent.UserMessage]: {
    message: FactoryDroidMessage;
    sessionId: string;
    /** Request ID for queued message tracking */
    requestId?: string;
  };
  [AgentEvent.AssistantMessage]: {
    message: FactoryDroidMessage;
    sessionId: string;
  };
  [AgentEvent.ToolMessage]: {
    message: FactoryDroidMessage;
    sessionId: string;
  };
  /**
   * What a hook batch told the user, once the hook notice owner has written
   * it to its session's transcript as `message`. A renderer without a
   * transcript view shows these as they land; a notice the transcript did
   * not take is not announced.
   */
  [AgentEvent.HookNoticeAppended]: {
    message: FactoryDroidMessage;
  };

  // State changes
  [AgentEvent.WorkingStateChanged]: {
    state: DroidWorkingState;
    sessionId: string;
    synthetic?: boolean;
  };
  [AgentEvent.CancellationRequested]: {
    sessionId: string;
  };
  [AgentEvent.AgentTurnCompleted]: {
    sessionId: string;
    reason: AgentTurnCompletionReason;
    stopReason?: AgentTurnStopReason;
    usageLimit?: AgentTurnUsageLimit;
    stoppedScriptCalls?: string[];
    /** See `AgentTurnExit.naturalStop`; set only beside a Completed reason. */
    naturalStop?: true;
    turnId?: string;
    /** True when settling a submission that never opened a foreground turn. */
    unstarted?: boolean;
    /** The session a `SpecHandoff` turn's approved spec ran in place. */
    newSessionId?: string;
    /** Inclusive of subagent sessions; see `childTokenUsage` for the split. */
    tokenUsage: TokenUsage;
    cumulativeTokenUsage: TokenUsage;
    childTokenUsage: TokenUsage;
    cumulativeChildTokenUsage: TokenUsage;
    /** Wall clock for this turn alone, blocked time included. */
    durationMs: number;
    /**
     * Assistant messages this turn's loop saved to the transcript. Undefined
     * on a completion the host forces as its process exits.
     */
    turnAssistantMessageCount: number | undefined;
  };
  [AgentEvent.SettingsUpdated]: {
    settings: Partial<SessionSettings>;
    sessionId: string;
    requestId?: string;
  };
  [AgentEvent.SessionCompacted]: {
    sessionId: string;
    summaryId: string;
    removedCount: number;
    hiddenThroughMessageId: string | null;
  };

  // Session lifecycle
  [AgentEvent.SessionTitleUpdated]: {
    sessionId: string;
    title: string;
    updateType: SessionTitleUpdateType;
    requestId?: string;
  };
  [AgentEvent.SessionCreated]: {
    sessionId: string;
  };
  [AgentEvent.SessionLoaded]: {
    sessionId: string;
    cwd?: string;
    settings: SessionSettings;
    messages: FactoryDroidMessage[];
    decompSessionType?: DecompSessionType;
  };
  [AgentEvent.ChildSessionAvailable]: {
    parentSessionId: string;
    childSessionId: string;
    toolUseId: string;
    subagentType?: string;
    description?: string;
  };
  /** A Task child of the parent reached a terminal outcome. */
  [AgentEvent.ChildSessionSettled]: {
    parentSessionId: string;
    childSessionId: string;
    toolUseId?: string;
    status: TaskInvocationStatus;
  };

  // Streaming lifecycle
  [AgentEvent.StreamingStart]: {
    sessionId: string;
  };
  [AgentEvent.StreamingComplete]: {
    sessionId: string;
  };
  [AgentEvent.AssistantMessageRetracted]: {
    messageId: string;
    sessionId: string;
  };

  // MCP
  [AgentEvent.McpStatusChanged]: {
    notification: McpStatusChangedNotification;
  };

  [AgentEvent.McpAuthRequired]: {
    notification: McpAuthRequiredNotification;
  };

  [AgentEvent.McpAuthCompleted]: {
    notification: McpAuthCompletedNotification;
  };

  // Project (decomposition mode)
  [AgentEvent.ProjectNotification]: {
    notification: SessionNotificationParams['notification'];
  };

  // Errors
  [AgentEvent.AgentError]: {
    error: unknown;
    sessionId: string;
    /** User-facing replacement for the raw error text, when one applies. */
    userMessage?: string;
    /** Submission message id when this error belongs to a specific submission. */
    turnId?: string;
    /** True when the error belongs to a submission that never opened a foreground turn. */
    unstarted?: boolean;
  };
  [AgentEvent.LlmRetryScheduled]: LlmRetryInfo & {
    sessionId: string;
  };

  // Permission requests
  [AgentEvent.PermissionRequest]: {
    requestId: string;
    toolUses: ToolConfirmationInfo[];
    options: ToolConfirmationListItem[];
    sessionId: string;
  };
  [AgentEvent.PermissionResponse]: {
    requestId: string;
    approvedToolIds: string[];
    outcome?: ToolConfirmationOutcome;
    comment?: string;
    editedSpecContent?: string;
    sessionId: string;
    failure?: ToolRoundtripFailure;
    respondedBy?: MessageAuthor;
  };

  [AgentEvent.AskUserRequest]: {
    requestId: string;
    toolCallId: string;
    questions: AskUserQuestion[];
    sessionId: string;
    /** False for a queued question set. */
    blocking?: false;
  };

  [AgentEvent.AskUserResponse]: {
    requestId: string;
    result: AskUserResult;
    sessionId: string;
    failure?: ToolRoundtripFailure;
  };

  [AgentEvent.PickOptionsRequest]: {
    requestId: string;
    sessionId: string;
    params: PickOptionsRequestParams;
  };

  [AgentEvent.PickOptionsResponse]: {
    requestId: string;
    result: PickOptionsResult;
    sessionId: string;
    failure?: ToolRoundtripFailure;
  };

  // Stop's drain: every drained request, and the steering prompts among
  // them handed back in queue order.
  [AgentEvent.QueuedMessagesDiscarded]: {
    drainedRequestIds: string[];
    messages: DiscardedQueuedMessage[];
  };
}

// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type AgentEventName = keyof AgentEventPayloads;

/**
 * Events that hand a request to the client that must answer it; the emitter
 * waits on that answer. Every other event reports work already done.
 */
const AGENT_REQUEST_EVENTS: ReadonlySet<AgentEventName> = new Set([
  AgentEvent.PermissionRequest,
  AgentEvent.AskUserRequest,
  AgentEvent.PickOptionsRequest,
]);

/**
 * TypedEventEmitter provides type-safe event emission and subscription.
 */
class TypedEventEmitter<Events> extends EventEmitter {
  emit<K extends keyof Events & string>(event: K, payload: Events[K]): boolean {
    return super.emit(event, payload);
  }

  on<K extends keyof Events & string>(
    event: K,
    listener: (payload: Events[K]) => void
  ): this {
    return super.on(event, listener);
  }

  once<K extends keyof Events & string>(
    event: K,
    listener: (payload: Events[K]) => void
  ): this {
    return super.once(event, listener);
  }

  off<K extends keyof Events & string>(
    event: K,
    listener: (payload: Events[K]) => void
  ): this {
    return super.off(event, listener);
  }

  addListener<K extends keyof Events & string>(
    event: K,
    listener: (payload: Events[K]) => void
  ): this {
    return super.addListener(event, listener);
  }

  removeListener<K extends keyof Events & string>(
    event: K,
    listener: (payload: Events[K]) => void
  ): this {
    return super.removeListener(event, listener);
  }
}

/**
 * AgentEventBus is a typed event emitter for agent events.
 *
 * Usage:
 * ```typescript
 * // Emit an event (from useAgent or similar)
 * agentEventBus.emit('assistant-text-delta', {
 *   messageId: 'msg-123',
 *   blockIndex: 0,
 *   textDelta: 'Hello',
 * });
 *
 * // Subscribe to events (from protocol adapters)
 * agentEventBus.on('assistant-text-delta', (payload) => {
 *   // Translate to JSON-RPC or ACP format
 * });
 * ```
 */
class AgentEventBus extends TypedEventEmitter<AgentEventPayloads> {
  constructor() {
    super();
    // Increase max listeners since multiple adapters may subscribe
    this.setMaxListeners(50);
  }

  /**
   * A request is delivered like a plain emitter's event, so a failed delivery
   * fails the request. A notification runs every listener even when one
   * throws: its listeners observe work the emitter already did, so a failure
   * is logged instead of failing the emitter or skipping later listeners.
   */
  emit<K extends AgentEventName>(
    event: K,
    payload: AgentEventPayloads[K]
  ): boolean {
    if (AGENT_REQUEST_EVENTS.has(event)) {
      return super.emit(event, payload);
    }
    const listeners = this.rawListeners(event);
    for (const listener of listeners) {
      try {
        Reflect.apply(listener, this, [payload]);
      } catch (error) {
        logWarn('[Agent] An event listener failed', {
          signal: event,
          cause: error,
        });
      }
    }
    return listeners.length > 0;
  }

  /**
   * Remove all listeners - useful for cleanup between tests
   */
  reset(): void {
    this.removeAllListeners();
  }
}

const processAgentEventBus = new AgentEventBus();
const allAgentEventBus = new AgentEventBus();
const agentEventBusDescriptor = createAgentServiceDescriptor({
  name: 'AgentEventBus',
  lifecycle: 'agent',
  create: () => new AgentEventBus(),
  dispose: (service: AgentEventBus) => {
    service.reset();
  },
});

function getAgentEventBus(): AgentEventBus {
  return getAgentScopedService(agentEventBusDescriptor) ?? processAgentEventBus;
}

// Preserve the established object API while resolving the backing bus from
// the current agent scope at each call.
export const agentEventBus = new Proxy(processAgentEventBus, {
  get: (_target, property) => {
    const target = getAgentEventBus();
    if (property === 'emit') {
      const ownEmit = Object.getOwnPropertyDescriptor(target, 'emit')?.value;
      if (typeof ownEmit === 'function') {
        return ownEmit.bind(target);
      }
      return (
        event: AgentEventName,
        payload: AgentEventPayloads[AgentEventName]
      ) => {
        const invocationTarget = getAgentEventBus();
        const emitted = AgentEventBus.prototype.emit.call(
          invocationTarget,
          event,
          payload
        );
        allAgentEventBus.emit(event, payload);
        return emitted;
      };
    }
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

/**
 * Helper to create a scoped subscriber that auto-cleans up.
 * Returns an unsubscribe function.
 */
export function subscribeToAgentEvents<K extends AgentEventName>(
  event: K,
  handler: (payload: AgentEventPayloads[K]) => void
): () => void {
  const bus = getAgentEventBus();
  bus.on(event, handler);
  return () => bus.off(event, handler);
}

// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type AgentEventHandlers = {
  [K in AgentEventName]?: (payload: AgentEventPayloads[K]) => void;
};

/**
 * Helper to subscribe to multiple events at once.
 * Returns an unsubscribe function that removes all handlers.
 *
 * Note: The cast below is required because TypeScript cannot narrow the handler
 * type when iterating over Object.keys(). The AgentEventHandlers type guarantees
 * that handlers[event] has the correct payload type for that event.
 */
export function subscribeToMultipleAgentEvents(
  handlers: AgentEventHandlers
): () => void {
  const unsubscribers: Array<() => void> = [];

  for (const event of Object.keys(handlers) as AgentEventName[]) {
    const handler = handlers[event] as
      | ((payload: AgentEventPayloads[typeof event]) => void)
      | undefined;
    if (handler) {
      unsubscribers.push(subscribeToAgentEvents(event, handler));
    }
  }

  return () => unsubscribers.forEach((fn) => fn());
}

/**
 * Subscribe to events from every agent scope in this process. This is reserved
 * for process-owned observers such as telemetry exporters. Agent behavior and
 * protocol adapters must use {@link subscribeToMultipleAgentEvents}.
 */
export function subscribeToAgentEventsAcrossScopes(
  handlers: AgentEventHandlers
): () => void {
  const unsubscribers: Array<() => void> = [];
  for (const event of Object.keys(handlers) as AgentEventName[]) {
    const handler = handlers[event] as
      | ((payload: AgentEventPayloads[typeof event]) => void)
      | undefined;
    if (handler) {
      allAgentEventBus.on(event, handler);
      unsubscribers.push(() => allAgentEventBus.off(event, handler));
    }
  }
  return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
}
