import {
  DaemonSpecificNotificationType,
  DaemonTerminalEvent,
  SessionLoadState,
  type DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import { TerminalStatus } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidErrorType,
  McpStatus,
  SessionNotificationType,
  DroidWorkingState,
  ToolExecutionLifecyclePhase,
  settleToolExecutionLifecyclePhase,
  type AvailableModelConfig,
  type McpServerStatusInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';

import { QueuedUserMessageKind, SessionStateEvent } from './enums';
import {
  isDaemonQueuedMessageKind,
  isPendingConnectionMessageKind,
} from './queuedUserMessageHelpers';
import {
  canonicalizeSessionMessages,
  isTranscriptSidebandMessage,
  SessionStore,
} from './SessionStore';
import {
  getLatestTodoWriteToolUse,
  getTodoListFromToolUse,
  isTodoWriteToolUse,
} from './todoState';
import { filterMessagesForUI, logError, logInfo, logWarn } from '../../deps';
import { deriveMcpStatusFromSummary } from '../mcpStatus';
import { resolveInteractionSettings } from '../utils/resolveInteractionSettings';

import type { TerminalMetadata } from '../types';
import type { QueuedUserMessageState, SessionTodoList } from './types';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import type {
  ToolResultBlock,
  ToolUseBlock,
  ContentBlock,
  FactoryDroidMessage,
  StreamingTextBlock,
  StreamingThinkingBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

const PROCESSED_REQUEST_ID_CACHE_LIMIT = 500;

// Decode the compatibility detail once; the session owns only its working state.
export function decodeWorkingState(
  state: DroidWorkingState,
  activity?: DroidWorkingState.Authenticating
): DroidWorkingState {
  return activity &&
    (state === DroidWorkingState.Thinking ||
      state === DroidWorkingState.StreamingAssistantMessage)
    ? activity
    : state;
}

// Shared across managers so a session removed and re-created cannot present a
// revision an earlier holder already saw.
let lastLoadStateRevision = 0;

/**
 * An optimistic message and where it renders. `leadingOrder` marks the
 * message as transcript preamble rather than a pending turn; see
 * `addOptimisticMessage`.
 */
interface OptimisticMessageEntry {
  leadingOrder?: number;
  messages: FactoryDroidMessage[];
}

// Notification types that indicate the agent has made progress or terminally
// failed, and therefore clear any in-flight LLM retry status. Passive events
// that can arrive mid-backoff (title/mcp/heartbeat/token-usage) are excluded so
// the "retrying" status survives until the next attempt resolves.
// Declared against the full notification-type union so `.has()` accepts any
// incoming notification, while the initializer stays `SessionNotificationType`
// so a mistyped member is a compile error.
const LLM_RETRY_CLEARING_NOTIFICATION_TYPES: ReadonlySet<
  DaemonSessionNotificationParams['notification']['type']
> = new Set<SessionNotificationType>([
  SessionNotificationType.ASSISTANT_TEXT_DELTA,
  SessionNotificationType.THINKING_TEXT_DELTA,
  SessionNotificationType.CREATE_MESSAGE,
  SessionNotificationType.TOOL_CALL,
  SessionNotificationType.TOOL_RESULT,
  SessionNotificationType.TOOL_PROGRESS_UPDATE,
  SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED,
  SessionNotificationType.DROID_WORKING_STATE_CHANGED,
  SessionNotificationType.AGENT_TURN_COMPLETED,
  SessionNotificationType.ERROR,
]);

const isToolResultBlock = (block: ContentBlock): block is ToolResultBlock =>
  block.type === MessageContentBlockType.ToolResult;

// Helper to detect abort errors from user interruption
const isAbortError = (message: string): boolean => {
  const lower = message.toLowerCase();
  return (
    lower.includes('aborted') ||
    lower.includes('request was aborted') ||
    lower.includes('aborterror') ||
    lower.includes('apiuseraborterror')
  );
};

/**
 * SessionStateManager handles complex business logic and mutations
 * for session state, working on top of the primitive SessionStore.
 *
 * This layer is responsible for:
 * - Processing notifications and updating messages accordingly
 * - Managing relationships between tool calls and tool results
 * - Handling streaming updates
 * - Coordinating complex message mutations
 */
export class SessionStateManager {
  private store: SessionStore;

  private streamingMessageIds: Set<string> = new Set();

  // SSM is the source of truth for all queued prompts in this session.
  // Queue entries explicitly distinguish local post-Esc deferrals from
  // daemon-accepted discardable queue entries while preserving FIFO order.
  private queuedMessages: Map<string, QueuedUserMessageState> = new Map();

  // Daemon-backed entries that were still queued when the transport closed.
  // They stay visible, but the next load trusts the daemon's queue for them
  // instead of resubmitting, since the daemon may have drained or deleted them
  // while this client could not hear about it.
  private transportInterruptedQueuedRequestIds: Set<string> = new Set();

  private processedMessageRequestIds: Set<string> = new Set();

  /**
   * Ids of the real messages that replaced a leading optimistic card. The
   * launch records its steps one at a time, so this is what keeps the cards
   * still waiting for their record below the ones already recorded instead of
   * jumping back above them. Bounded by the number of leading cards a launch
   * stages (one per launch step).
   */
  private confirmedLeadingMessageIds: Set<string> = new Set();

  // Track tool messages that arrived before their parent assistant message
  // Key: toolUseId, Value: tool result message
  private orphanedToolMessages: Map<string, FactoryDroidMessage> = new Map();

  // Track the pending assistant message created from TOOL_CALL notifications.
  // TOOL_CALL notifications arrive individually before the authoritative
  // CREATE_MESSAGE (assistant). We buffer them into a single pending message
  // and replace it when CREATE_MESSAGE arrives.
  private pendingAssistantMessageId: string | null = null;

  private droidWorkingState: DroidWorkingState = DroidWorkingState.Idle;

  private droidWorkingStateChangedAtMs = Date.now();

  // Bumped whenever a live DROID_WORKING_STATE_CHANGED notification is
  // processed. Session load captures this after the load RPC resolves and
  // skips applying the load-response working-state sample if it advanced,
  // since the live notification is strictly fresher.
  private workingStateRevision = 0;

  // Track whether the last notification was a streaming text/thinking delta
  // so we can flush pending throttled notifications when transitioning to
  // a discrete event type.
  private lastNotificationWasStreamingDelta = false;

  private thinkingBlockStartTimes: Map<string, number> = new Map();

  private thinkingBlockContentIndices: Map<string, number> = new Map();

  private getThinkingBlockKey(messageId: string, blockIndex: number): string {
    return `${messageId}:${blockIndex}`;
  }

  private rememberThinkingBlockContentIndex(
    messageId: string,
    blockIndex: number,
    contentIndex: number
  ): void {
    this.thinkingBlockContentIndices.set(
      this.getThinkingBlockKey(messageId, blockIndex),
      contentIndex
    );
  }

  private getMappedThinkingBlockContentIndex(
    messageId: string,
    blockIndex: number,
    content: ContentBlock[]
  ): number | undefined {
    const key = this.getThinkingBlockKey(messageId, blockIndex);
    const contentIndex = this.thinkingBlockContentIndices.get(key);
    if (
      contentIndex !== undefined &&
      content[contentIndex]?.type === MessageContentBlockType.Thinking
    ) {
      return contentIndex;
    }

    if (contentIndex !== undefined) {
      this.thinkingBlockContentIndices.delete(key);
    }

    return undefined;
  }

  private findThinkingBlockContentIndexByOrdinal(
    content: ContentBlock[],
    blockIndex: number
  ): number {
    let thinkingBlockCount = 0;
    for (let i = 0; i < content.length; i++) {
      if (content[i]?.type === MessageContentBlockType.Thinking) {
        if (thinkingBlockCount === blockIndex) {
          return i;
        }
        thinkingBlockCount++;
      }
    }

    return -1;
  }

  private clearThinkingBlockTracking(): void {
    this.thinkingBlockStartTimes.clear();
    this.thinkingBlockContentIndices.clear();
  }

  private getTrackedThinkingBlockIndexForContentIndex(
    messageId: string,
    contentIndex: number
  ): number | undefined {
    const keyPrefix = `${messageId}:`;
    for (const [key, trackedContentIndex] of this.thinkingBlockContentIndices) {
      if (!key.startsWith(keyPrefix) || trackedContentIndex !== contentIndex) {
        continue;
      }

      const blockIndex = Number(key.slice(keyPrefix.length));
      return Number.isNaN(blockIndex) ? undefined : blockIndex;
    }

    return undefined;
  }

  private completeStreamingContentBlocks(options?: { silent?: boolean }): void {
    for (const message of this.store.getMessages()) {
      let didUpdateMessage = false;
      let thinkingBlockOrdinal = 0;
      const content = message.content.map((block, contentIndex) => {
        if (
          block.type === MessageContentBlockType.Text &&
          'isStreaming' in block &&
          block.isStreaming === true
        ) {
          didUpdateMessage = true;
          return {
            ...block,
            isStreaming: false,
          } satisfies StreamingTextBlock;
        }

        if (block.type === MessageContentBlockType.Thinking) {
          const blockIndex =
            this.getTrackedThinkingBlockIndexForContentIndex(
              message.id,
              contentIndex
            ) ?? thinkingBlockOrdinal;
          thinkingBlockOrdinal++;

          if ('isStreaming' in block && block.isStreaming === true) {
            didUpdateMessage = true;
            const trackedDurationMs = this.resolveThinkingDurationMs(
              message.id,
              blockIndex
            );
            return {
              ...block,
              isStreaming: false,
              ...(trackedDurationMs === undefined
                ? {}
                : { durationMs: trackedDurationMs }),
            } satisfies StreamingThinkingBlock;
          }
        }

        return block;
      });

      if (didUpdateMessage) {
        this.store.updateMessage(
          message.id,
          {
            content,
            updatedAt: Date.now(),
          },
          options
        );
      }
    }

    this.streamingMessageIds.clear();
    this.clearThinkingBlockTracking();
  }

  private markThinkingBlockStarted(
    messageId: string,
    blockIndex: number
  ): void {
    const key = this.getThinkingBlockKey(messageId, blockIndex);
    if (!this.thinkingBlockStartTimes.has(key)) {
      this.thinkingBlockStartTimes.set(key, Date.now());
    }
  }

  private getThinkingBlockStartedAtMs(
    messageId: string,
    blockIndex: number
  ): number | undefined {
    const key = this.getThinkingBlockKey(messageId, blockIndex);
    return this.thinkingBlockStartTimes.get(key);
  }

  private resolveThinkingDurationMs(
    messageId: string,
    blockIndex: number
  ): number | undefined {
    const key = this.getThinkingBlockKey(messageId, blockIndex);
    const startedAtMs = this.thinkingBlockStartTimes.get(key);
    this.thinkingBlockStartTimes.delete(key);
    return startedAtMs === undefined
      ? undefined
      : Math.max(0, Date.now() - startedAtMs);
  }

  private loadState: SessionLoadState = SessionLoadState.NotLoaded;

  // Loading that no load owns: set by an optimistic disk read, or handed over
  // by an abandoned load attempt that never started its load. Every
  // load-state transition clears it, so it cannot outlive that state.
  private loadingWithoutOwner = false;

  // Advanced on every load-state transition so a caller can tell whether
  // anyone else changed the state since it last did.
  private loadStateRevision = 0;

  private hasOlderMessages = false;

  /**
   * Id of the oldest message the daemon has served for this session, used as
   * the cursor for the next older history page. Tracked separately from the
   * message list because merged history may be re-sorted for display.
   */
  private olderMessagesCursor: string | undefined;

  // Terminal registry: maps terminalId → write handler
  // When a terminal is mounted, it registers a handler
  // When unmounted, it unregisters and data gets buffered instead
  private terminalWriteHandlers: Map<string, (data: string) => void> =
    new Map();

  // Optimistic messages that are shown immediately before server confirmation
  // Key: requestId, Value: the optimistic message and where it belongs
  private optimisticMessages: Map<string, OptimisticMessageEntry> = new Map();

  // Streaming-assistant placeholder bubble id rendered while the user's
  // submitted turn is in flight. Set synchronously by
  // MultiSessionStateManager.registerOptimisticSubmit alongside the user
  // bubble (which lives in optimisticMessages). Cleared on
  // confirm/cancel via the same path. The user bubble itself is
  // rendered via getDisplayMessages → optimisticMessages, so this field
  // is just for the (empty) assistant streaming placeholder slot.
  private optimisticAssistantBubbleId: string | null = null;

  // Progressive UI rendering (on by default, used by the Ink CLI): when
  // enabled, initializeSession bounds the initially rendered tail of large
  // transcripts and the consumer expands via expandUiMessages(). Web/desktop
  // opt out and render the full transcript, relying on settled-row
  // memoization instead.
  private readonly isProgressiveUiRenderingEnabled: boolean;

  // When non-null, limits how many messages are rendered (from the tail).
  // null means "show all" (fully expanded).
  private renderLimit: number | null = null;

  private static readonly INITIAL_UI_RENDER_LIMIT = 30;

  private currentTodos: SessionTodoList | null = null;

  // Index of TodoWrite tool-use blocks by tool-use id so todo state updates
  // on tool results are O(1) instead of rescanning the whole transcript.
  private todoToolUsesById: Map<string, ToolUseBlock> = new Map();

  // Recency guard: tool-use ids are assigned monotonically increasing
  // sequence numbers on first track, and currentTodos remembers the sequence
  // that produced it, so a re-delivered success result for an older TodoWrite
  // (notification replay, reconnect result overwrites) cannot regress the
  // list to an earlier state.
  private todoToolUseSequenceById: Map<string, number> = new Map();

  private nextTodoToolUseSequence = 0;

  private currentTodosSequence = -1;

  constructor(
    store: SessionStore,
    options?: { enableProgressiveUiRendering?: boolean }
  ) {
    this.store = store;
    this.isProgressiveUiRenderingEnabled =
      options?.enableProgressiveUiRendering ?? true;
  }

  setOptimisticAssistantBubbleId(id: string): void {
    this.optimisticAssistantBubbleId = id;
    this.store.notify(SessionStateEvent.StreamingPlaceholderUpdated);
  }

  clearOptimisticAssistantBubbleId(): void {
    if (this.optimisticAssistantBubbleId === null) return;
    this.optimisticAssistantBubbleId = null;
    this.store.notify(SessionStateEvent.StreamingPlaceholderUpdated);
  }

  getOptimisticAssistantBubbleId(): string | null {
    return this.optimisticAssistantBubbleId;
  }

  getCurrentTodos(): SessionTodoList | null {
    return this.currentTodos;
  }

  /**
   * A Script-owned call's result says nothing about the turn: the outer Script
   * call holds the working state while it is observed, and a detached run's
   * calls finish outside any turn.
   */
  private isScriptOwnedToolUse(toolUseId: string): boolean {
    const messages = this.store.getMessages();
    for (let i = messages.length - 1; i >= 0; i--) {
      const toolUse = messages[i]?.content.find(
        (block): block is ToolUseBlock =>
          block.type === MessageContentBlockType.ToolUse &&
          block.id === toolUseId
      );
      if (toolUse) return toolUse.scriptExecution !== undefined;
    }
    return false;
  }

  /**
   * Handle incoming tool result notification.
   * Creates or updates a tool message with the result.
   *
   * The messageId parameter indicates which tool message this result belongs to.
   * Tool messages are separate from assistant messages and contain the execution results.
   */
  handleToolResultNotification(
    messageId: string,
    toolResult: ToolResultBlock
  ): void {
    this.updateTodoStateForToolResult(toolResult);
    if (
      this.droidWorkingState !== DroidWorkingState.Authenticating &&
      !this.isScriptOwnedToolUse(toolResult.toolUseId)
    ) {
      this.updateDroidWorkingState(DroidWorkingState.ExecutingTool);
      this.store.notify(SessionStateEvent.WorkingStateChanged);
    }

    const existing = this.store.getMessage(messageId);

    if (existing) {
      // Update existing tool message
      if (existing.role !== MessageRole.Tool) {
        logError('[Daemon] Tool result notification for non-tool message', {
          messageId,
          role: existing.role,
        });
        return;
      }

      // Check if this tool result already exists
      const existingResultIndex = existing.content.findIndex(
        (block) =>
          block.type === MessageContentBlockType.ToolResult &&
          block.toolUseId === toolResult.toolUseId
      );

      let updatedContent: ContentBlock[];
      if (existingResultIndex >= 0) {
        // Update existing result
        updatedContent = [...existing.content];
        updatedContent[existingResultIndex] = toolResult;
      } else {
        // Add new result
        updatedContent = [...existing.content, toolResult];
      }

      this.store.updateMessage(messageId, {
        content: updatedContent,
        updatedAt: Date.now(),
      });
    } else {
      // Create new tool message
      // Find the parent - should be the last assistant message that contains the matching tool use
      let parentId: string | undefined;
      const messages = this.store.getMessages();

      // Search backwards for an assistant message with the matching tool call
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg?.role === MessageRole.Assistant) {
          const hasMatchingToolCall = msg.content.some(
            (block) =>
              block.type === MessageContentBlockType.ToolUse &&
              block.id === toolResult.toolUseId
          );
          if (hasMatchingToolCall) {
            parentId = msg.id;
            break;
          }
        }
      }

      // If no matching assistant found, store as orphaned tool message
      // This can happen if tool result arrives before assistant message due to WebSocket timing
      if (!parentId) {
        logWarn(
          '[Daemon] Tool result arrived before matching assistant message - storing as orphaned',
          {
            toolMessageId: messageId,
            toolCallId: toolResult.toolUseId,
          }
        );

        // Store in orphaned map with toolUseId as key
        const orphanedMessage: FactoryDroidMessage = {
          id: messageId,
          role: MessageRole.Tool,
          content: [toolResult],
          parentId: undefined, // Will be set when assistant message arrives
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        this.orphanedToolMessages.set(toolResult.toolUseId, orphanedMessage);

        // Don't add to store yet - will be added when parent is found
        return;
      }
      logInfo('[Daemon] Tool result matched to assistant message', {
        toolMessageId: messageId,
        toolCallId: toolResult.toolUseId,
        assistantMessageId: parentId,
      });

      const newToolMessage: FactoryDroidMessage = {
        id: messageId,
        role: MessageRole.Tool,
        content: [toolResult],
        parentId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      this.addMessage(newToolMessage);
    }
  }

  private trackTodoToolUse(toolUse: ToolUseBlock): void {
    if (!isTodoWriteToolUse(toolUse)) {
      return;
    }
    this.todoToolUsesById.set(toolUse.id, toolUse);
    if (!this.todoToolUseSequenceById.has(toolUse.id)) {
      this.todoToolUseSequenceById.set(
        toolUse.id,
        this.nextTodoToolUseSequence++
      );
    }
  }

  private trackTodoToolUses(message: FactoryDroidMessage): void {
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolUse) {
        this.trackTodoToolUse(block);
      }
    }
  }

  private updateTodoStateForToolResult(toolResult: ToolResultBlock): void {
    if (toolResult.isError) {
      return;
    }

    const toolUse = this.todoToolUsesById.get(toolResult.toolUseId);
    if (!toolUse) {
      return;
    }

    const sequence = this.todoToolUseSequenceById.get(toolUse.id) ?? -1;
    if (sequence < this.currentTodosSequence) {
      return;
    }

    const todoList = getTodoListFromToolUse(toolUse);
    if (!todoList) {
      return;
    }

    this.currentTodos = todoList;
    this.currentTodosSequence = sequence;
    this.store.notify(SessionStateEvent.TodoListUpdated);
  }

  private applyTodoStateFromMessage(message: FactoryDroidMessage): void {
    this.trackTodoToolUses(message);
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolResult) {
        this.updateTodoStateForToolResult(block);
      }
    }
  }

  rebuildTodoStateFromMessages(messages: FactoryDroidMessage[]): void {
    this.todoToolUsesById.clear();
    this.todoToolUseSequenceById.clear();
    this.nextTodoToolUseSequence = 0;
    for (const message of messages) {
      this.trackTodoToolUses(message);
    }
    const latestTodoToolUse = getLatestTodoWriteToolUse(messages);
    this.currentTodos = latestTodoToolUse
      ? getTodoListFromToolUse(latestTodoToolUse)
      : null;
    this.currentTodosSequence = latestTodoToolUse
      ? (this.todoToolUseSequenceById.get(latestTodoToolUse.id) ?? -1)
      : -1;
    this.store.notify(SessionStateEvent.TodoListUpdated);
  }

  getDroidWorkingState(): DroidWorkingState {
    return this.droidWorkingState;
  }

  getDroidWorkingStateChangedAtMs(): number {
    return this.droidWorkingStateChangedAtMs;
  }

  getWorkingStateRevision(): number {
    return this.workingStateRevision;
  }

  /**
   * Get the current load state of this session.
   */
  getLoadState(): SessionLoadState {
    return this.loadState;
  }

  /**
   * Mark the session Loading for an optimistic disk read that staged its
   * transcript before any load owns the session.
   */
  setLoadingFromOptimisticStage(): void {
    this.setLoadState(SessionLoadState.Loading);
    this.loadingWithoutOwner = true;
  }

  /**
   * Record that the current Loading state has no owner, provided nothing
   * changed the load state since `expectedRevision` was read.
   */
  markLoadingWithoutOwner(expectedRevision: number): void {
    if (
      this.loadState === SessionLoadState.Loading &&
      this.loadStateRevision === expectedRevision
    ) {
      this.loadingWithoutOwner = true;
    }
  }

  /**
   * Whether the current Loading state has no owner. Every load-state write
   * clears this, but a controller load can be in flight before it writes the
   * state, so treat the session as ownerless only when the controller also
   * reports no load in flight (`DaemonSessionController.isSessionLoadInFlight`).
   */
  isLoadingWithoutOwner(): boolean {
    return this.loadingWithoutOwner;
  }

  /**
   * Revision of the load state. Every load-state write advances it, including
   * a write of the same state (a new claim), and revisions are unique across
   * managers, so a removed and re-created session never repeats one. Read it
   * right after your own `setLoadState` (or `markSessionLoading`) to tell
   * later whether anyone else has written the state since.
   */
  getLoadStateRevision(): number {
    return this.loadStateRevision;
  }

  getHasOlderMessages(): boolean {
    return this.hasOlderMessages;
  }

  setHasOlderMessages(hasOlderMessages: boolean): void {
    this.hasOlderMessages = hasOlderMessages;
  }

  getOlderMessagesCursor(): string | undefined {
    return this.olderMessagesCursor;
  }

  setOlderMessagesCursor(cursor: string | undefined): void {
    this.olderMessagesCursor = cursor;
  }

  /**
   * Set the load state of this session.
   */
  setLoadState(
    state: SessionLoadState,
    options?: { preserveWorkingState?: boolean }
  ): void {
    this.loadState = state;
    this.loadingWithoutOwner = false;
    lastLoadStateRevision += 1;
    this.loadStateRevision = lastLoadStateRevision;
    if (
      state === SessionLoadState.NotLoaded &&
      options?.preserveWorkingState !== true &&
      this.droidWorkingState !== DroidWorkingState.Idle
    ) {
      this.stopStreaming();
    }
  }

  /**
   * Handle streaming text updates for assistant messages.
   * Creates the message if it doesn't exist, or appends to existing text.
   */
  handleStreamingTextDelta(messageId: string, textDelta: string): void {
    const message = this.store.getMessage(messageId);

    if (!message) {
      // Create new assistant message with initial text
      // Set parentId to the last message in the conversation
      const lastMessage = this.store.getLastConversationMessage();

      const textBlock: StreamingTextBlock = {
        type: MessageContentBlockType.Text,
        text: textDelta,
        isStreaming: true,
      };

      const newMessage: FactoryDroidMessage = {
        id: messageId,
        role: MessageRole.Assistant,
        content: [textBlock],
        parentId: lastMessage?.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.addMessage(newMessage, { silent: true });
    } else {
      // Append to existing message
      const updatedContent = [...message.content];

      // Find the last text block to append to
      let lastTextBlockIndex = -1;
      for (let index = updatedContent.length - 1; index >= 0; index--) {
        if (updatedContent[index]?.type === MessageContentBlockType.Text) {
          lastTextBlockIndex = index;
          break;
        }
      }

      if (lastTextBlockIndex >= 0) {
        // Append to existing text block
        const existing = updatedContent[lastTextBlockIndex];
        if (existing?.type === MessageContentBlockType.Text) {
          updatedContent[lastTextBlockIndex] = {
            ...existing,
            text: existing.text + textDelta,
          };
        }
      } else {
        // No text block found, create a new one
        const newBlock: StreamingTextBlock = {
          type: MessageContentBlockType.Text,
          text: textDelta,
          isStreaming: true,
        };
        updatedContent.push(newBlock);
      }

      this.store.updateMessage(
        messageId,
        { content: updatedContent, updatedAt: Date.now() },
        { silent: true }
      );
    }
  }

  /**
   * Handle streaming thinking updates for assistant messages.
   * Creates the message if it doesn't exist, or appends to existing thinking block.
   */
  handleStreamingThinkingDelta(
    messageId: string,
    blockIndexOrDelta: number | string,
    thinkingDelta?: string
  ): void {
    const blockIndex =
      typeof blockIndexOrDelta === 'number' ? blockIndexOrDelta : 0;
    const resolvedThinkingDelta =
      typeof blockIndexOrDelta === 'string'
        ? blockIndexOrDelta
        : (thinkingDelta ?? '');
    this.markThinkingBlockStarted(messageId, blockIndex);
    const startedAtMs = this.getThinkingBlockStartedAtMs(messageId, blockIndex);

    const message = this.store.getMessage(messageId);

    if (!message) {
      // Create new assistant message with initial thinking block
      const lastMessage = this.store.getLastConversationMessage();

      const thinkingBlock: StreamingThinkingBlock = {
        type: MessageContentBlockType.Thinking,
        thinking: resolvedThinkingDelta,
        signature: '',
        isStreaming: true,
        supportsThinkingDuration: true,
        ...(startedAtMs !== undefined && { startedAtMs }),
      };

      const newMessage: FactoryDroidMessage = {
        id: messageId,
        role: MessageRole.Assistant,
        content: [thinkingBlock],
        parentId: lastMessage?.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.rememberThinkingBlockContentIndex(messageId, blockIndex, 0);
      this.addMessage(newMessage, { silent: true });
    } else {
      // Append to existing message
      const updatedContent = [...message.content];

      let lastThinkingBlockIndex = -1;
      if (typeof blockIndexOrDelta === 'number') {
        lastThinkingBlockIndex =
          this.getMappedThinkingBlockContentIndex(
            messageId,
            blockIndex,
            updatedContent
          ) ?? -1;
      } else {
        for (let index = updatedContent.length - 1; index >= 0; index--) {
          if (
            updatedContent[index]?.type === MessageContentBlockType.Thinking
          ) {
            lastThinkingBlockIndex = index;
            break;
          }
        }
      }

      if (lastThinkingBlockIndex >= 0) {
        // Append to existing thinking block
        const existing = updatedContent[lastThinkingBlockIndex];
        if (existing?.type === MessageContentBlockType.Thinking) {
          const supportsThinkingDuration =
            'supportsThinkingDuration' in existing &&
            typeof existing.supportsThinkingDuration === 'boolean'
              ? existing.supportsThinkingDuration
              : true;
          const updatedBlock: StreamingThinkingBlock = {
            ...existing,
            thinking: existing.thinking + resolvedThinkingDelta,
            supportsThinkingDuration,
            ...(startedAtMs !== undefined && { startedAtMs }),
          };
          updatedContent[lastThinkingBlockIndex] = updatedBlock;
        }
      } else {
        // No thinking block found, create a new one
        const newBlock: StreamingThinkingBlock = {
          type: MessageContentBlockType.Thinking,
          thinking: resolvedThinkingDelta,
          signature: '',
          isStreaming: true,
          supportsThinkingDuration: true,
          ...(startedAtMs !== undefined && { startedAtMs }),
        };
        if (typeof blockIndexOrDelta === 'number') {
          this.rememberThinkingBlockContentIndex(
            messageId,
            blockIndex,
            updatedContent.length
          );
        }
        updatedContent.push(newBlock);
      }

      this.store.updateMessage(
        messageId,
        { content: updatedContent, updatedAt: Date.now() },
        { silent: true }
      );
    }
  }

  /**
   * Mark a streaming text block as complete (no longer streaming).
   * Called when ASSISTANT_TEXT_COMPLETE notification is received.
   */
  handleTextBlockComplete(
    messageId: string,
    blockIndex: number,
    options?: { silent?: boolean }
  ): void {
    const message = this.store.getMessage(messageId);
    if (!message) return;

    const updatedContent = [...message.content];
    const indexedBlock = updatedContent[blockIndex];
    if (indexedBlock?.type === MessageContentBlockType.Text) {
      const streamingBlock: StreamingTextBlock = {
        ...indexedBlock,
        isStreaming: false,
      };
      updatedContent[blockIndex] = streamingBlock;
      this.store.updateMessage(
        messageId,
        {
          content: updatedContent,
          updatedAt: Date.now(),
        },
        options
      );
      return;
    }

    let textBlockCount = 0;
    for (let i = 0; i < updatedContent.length; i++) {
      const block = updatedContent[i];
      if (block?.type === MessageContentBlockType.Text) {
        if (textBlockCount === blockIndex) {
          const streamingBlock: StreamingTextBlock = {
            ...block,
            isStreaming: false,
          };
          updatedContent[i] = streamingBlock;
          break;
        }
        textBlockCount++;
      }
    }

    this.store.updateMessage(
      messageId,
      {
        content: updatedContent,
        updatedAt: Date.now(),
      },
      options
    );
  }

  /**
   * Mark a streaming thinking block as complete (no longer streaming).
   * Called when THINKING_TEXT_COMPLETE notification is received.
   */
  handleThinkingBlockComplete(
    messageId: string,
    blockIndex: number,
    durationMs?: number,
    options?: { silent?: boolean }
  ): void {
    const message = this.store.getMessage(messageId);
    if (!message) return;

    const updatedContent = [...message.content];
    let targetContentIndex =
      this.getMappedThinkingBlockContentIndex(
        messageId,
        blockIndex,
        updatedContent
      ) ?? -1;

    if (targetContentIndex === -1) {
      targetContentIndex = this.findThinkingBlockContentIndexByOrdinal(
        updatedContent,
        blockIndex
      );
      if (targetContentIndex !== -1) {
        this.rememberThinkingBlockContentIndex(
          messageId,
          blockIndex,
          targetContentIndex
        );
      }
    }

    if (targetContentIndex !== -1) {
      const block = updatedContent[targetContentIndex];
      if (block?.type === MessageContentBlockType.Thinking) {
        const trackedDurationMs = this.resolveThinkingDurationMs(
          messageId,
          blockIndex
        );
        const resolvedDurationMs = durationMs ?? trackedDurationMs;
        const streamingBlock: StreamingThinkingBlock = {
          ...block,
          isStreaming: false,
          ...(resolvedDurationMs === undefined
            ? {}
            : { durationMs: resolvedDurationMs }),
        };
        updatedContent[targetContentIndex] = streamingBlock;
      }
    }

    this.store.updateMessage(
      messageId,
      {
        content: updatedContent,
        updatedAt: Date.now(),
      },
      options
    );
  }

  /**
   * Handle tool use notification - add tool call to message.
   * Tool uses typically appear in assistant messages.
   */
  handleToolUseNotification(messageId: string, toolUse: ToolUseBlock): void {
    this.trackTodoToolUse(toolUse);
    const message = this.store.getMessage(messageId);

    if (!message) {
      // Create new assistant message with tool use
      const newMessage: FactoryDroidMessage = {
        id: messageId,
        role: MessageRole.Assistant,
        content: [toolUse],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.addMessage(newMessage);
    } else {
      // Check if this tool use already exists (by ID)
      const existingIndex = message.content.findIndex(
        (block) =>
          block.type === MessageContentBlockType.ToolUse &&
          block.id === toolUse.id
      );

      let updatedContent: ContentBlock[];
      const isStreamingInputUpdate = existingIndex >= 0;
      if (isStreamingInputUpdate) {
        // Update existing tool use
        updatedContent = [...message.content];
        updatedContent[existingIndex] = toolUse;
      } else {
        // Append new tool use
        updatedContent = [...message.content, toolUse];
      }

      // Re-notifications of an existing tool use carry partial streamed
      // input (one per LLM delta), so coalesce them; a newly appearing tool
      // call is a discrete event and notifies immediately.
      this.store.updateMessage(
        messageId,
        {
          content: updatedContent,
          updatedAt: Date.now(),
        },
        isStreamingInputUpdate ? { coalesce: true } : undefined
      );
    }
  }

  /**
   * Handle a complete tool message with potentially multiple results.
   * Tool messages are typically created after assistant messages complete.
   */
  handleToolMessage(toolMessage: FactoryDroidMessage): void {
    if (toolMessage.role !== MessageRole.Tool) {
      logError('[Daemon] handleToolMessage called with non-tool message');
      return;
    }

    if (this.droidWorkingState !== DroidWorkingState.Authenticating) {
      this.updateDroidWorkingState(DroidWorkingState.ExecutingTool);
      this.store.notify(SessionStateEvent.WorkingStateChanged);
    }
    const existing = this.store.getMessage(toolMessage.id);

    if (existing) {
      // Merge tool results, avoiding duplicates
      const existingResults = existing.content.filter(isToolResultBlock);
      const newResults = toolMessage.content.filter(isToolResultBlock);

      // Create a map to deduplicate by toolUseId
      const resultMap = new Map<string, ToolResultBlock>();

      // Add existing results first (they may be partial)
      existingResults.forEach((result) => {
        resultMap.set(result.toolUseId, result);
      });

      // Overwrite with new results (they may be more complete)
      newResults.forEach((result) => {
        resultMap.set(result.toolUseId, result);
        this.updateTodoStateForToolResult(result);
      });

      this.store.updateMessage(toolMessage.id, {
        content: Array.from(resultMap.values()),
        updatedAt: Date.now(),
      });
    } else {
      // Add new tool message
      this.addMessage(toolMessage);
    }
  }

  /**
   * Capture session-level settings (model, reasoning effort, autonomy, cwd, …)
   * so they can be reapplied after a session-state reset.
   */
  private snapshotPreservedSettings(): {
    modelId: string | null;
    reasoningEffort: string | null;
    routedModelId: string | null;
    routedReasoningEffort: ReasoningEffort | null;
    interactionMode: DroidInteractionMode | null;
    autonomyLevel: AutonomyLevel | null;
    specModeModelId: string | null;
    specModeReasoningEffort: string | null;
    cwd: string | null;
    tags: ReturnType<SessionStore['getTags']>;
    artifacts: ReturnType<SessionStore['getArtifacts']>;
    migrationActive: boolean;
    migrationDirectory: string | null;
    hasPendingStandardRestore: boolean;
    sandbox: ReturnType<SessionStore['getSandbox']>;
  } {
    return {
      modelId: this.store.getModelId(),
      reasoningEffort: this.store.getReasoningEffort(),
      routedModelId: this.store.getRoutedModelId(),
      routedReasoningEffort: this.store.getRoutedReasoningEffort(),
      interactionMode: this.store.getInteractionMode(),
      autonomyLevel: this.store.getAutonomyLevel(),
      specModeModelId: this.store.getSpecModeModelId(),
      specModeReasoningEffort: this.store.getSpecModeReasoningEffort(),
      cwd: this.store.getCwd(),
      tags: this.store.getTags(),
      artifacts: this.store.getArtifacts(),
      migrationActive: this.store.getMigrationActive(),
      migrationDirectory: this.store.getMigrationDirectory(),
      hasPendingStandardRestore: this.store.getHasPendingStandardRestore(),
      sandbox: this.store.getSandbox(),
    };
  }

  private restorePreservedSettings(
    snapshot: ReturnType<SessionStateManager['snapshotPreservedSettings']>
  ): void {
    if (snapshot.modelId !== null) {
      this.store.setModelId(snapshot.modelId);
    }
    if (snapshot.reasoningEffort !== null) {
      this.store.setReasoningEffort(snapshot.reasoningEffort);
    }
    if (snapshot.routedModelId !== null) {
      this.store.setRoutedModelId(snapshot.routedModelId);
    }
    if (snapshot.routedReasoningEffort !== null) {
      this.store.setRoutedReasoningEffort(snapshot.routedReasoningEffort);
    }
    if (snapshot.interactionMode !== null) {
      this.store.setInteractionMode(snapshot.interactionMode);
    }
    if (snapshot.autonomyLevel !== null) {
      this.store.setAutonomyLevel(snapshot.autonomyLevel);
    }
    if (snapshot.specModeModelId !== null) {
      this.store.setSpecModeModelId(snapshot.specModeModelId);
    }
    if (snapshot.specModeReasoningEffort !== null) {
      this.store.setSpecModeReasoningEffort(snapshot.specModeReasoningEffort);
    }
    if (snapshot.cwd !== null) {
      this.store.setCwd(snapshot.cwd);
    }
    if (snapshot.tags !== null) {
      this.store.setTags(snapshot.tags);
    }
    if (snapshot.artifacts !== null) {
      this.store.setArtifacts(snapshot.artifacts);
    }
    this.store.setMigrationActive(
      snapshot.migrationActive,
      snapshot.migrationDirectory ?? undefined
    );
    this.store.setHasPendingStandardRestore(snapshot.hasPendingStandardRestore);
    if (snapshot.sandbox !== null) {
      this.store.setSandbox(snapshot.sandbox);
    }
  }

  /**
   * Initialize session from server response.
   * Clears existing state and sets up fresh session.
   * Stores all messages including system reminders - filtering happens at render time.
   * Preserves session settings (modelId, reasoningEffort, autonomy settings) if they exist.
   */
  initializeSession(sessionId: string, messages: FactoryDroidMessage[]): void {
    const preserved = this.snapshotPreservedSettings();
    const canonicalMessages = canonicalizeSessionMessages(messages);

    this.store.clearMessages();
    this.hasOlderMessages = false;
    this.olderMessagesCursor = undefined;
    this.pendingAssistantMessageId = null;
    this.clearThinkingBlockTracking();
    // Rebuild todo state before setSession so its notify already reflects it.
    this.rebuildTodoStateFromMessages(canonicalMessages);
    this.store.setSession(sessionId, { messages: canonicalMessages });

    // Enable progressive loading for large sessions
    this.renderLimit =
      this.isProgressiveUiRenderingEnabled &&
      canonicalMessages.length > SessionStateManager.INITIAL_UI_RENDER_LIMIT
        ? SessionStateManager.INITIAL_UI_RENDER_LIMIT
        : null;

    this.restorePreservedSettings(preserved);
    this.setLoadState(SessionLoadState.Loaded);
  }

  /**
   * Load an existing session, potentially merging with cached state.
   * Stores all messages including system reminders - filtering happens at render time.
   */
  loadSession(sessionId: string, rawMessages: FactoryDroidMessage[]): void {
    const currentSessionId = this.store.getSessionId();

    if (currentSessionId === sessionId) {
      // Same session - merge messages (server state takes precedence)

      // Snapshot pre-merge state for the optimistic-bubble cleanup below.
      const cachedMessagesBeforeMerge = this.store.getMessages();
      const hadNoConfirmedMessagesBeforeMerge =
        cachedMessagesBeforeMerge.length === 0;

      // Server messages in their canonical (file) order, with cached-only
      // extras around them: sortMessagesBySeq keeps seq-less rows where the
      // input put them. Cached rows that preceded the first row the server
      // also returned are history older than a trailing page, so they stay
      // ahead of it; the rest (e.g. unconfirmed rows) land after the
      // persisted chain. Seq-less cached rows are common because a live
      // session's load snapshot is served from memory without seq.
      const serverMessageIds = new Set(rawMessages.map((msg) => msg.id));
      const leadingCachedCount = Math.max(
        cachedMessagesBeforeMerge.findIndex((msg) =>
          serverMessageIds.has(msg.id)
        ),
        0
      );
      const cachedOnlyBefore = cachedMessagesBeforeMerge.slice(
        0,
        leadingCachedCount
      );
      const cachedOnlyAfter = cachedMessagesBeforeMerge
        .slice(leadingCachedCount)
        .filter((msg) => !serverMessageIds.has(msg.id));

      const preserved = this.snapshotPreservedSettings();

      // Clear messages and re-add in order (preserves sessionId and machineId)
      this.store.clearMessages();
      this.clearThinkingBlockTracking();
      const mergedMessages = canonicalizeSessionMessages([
        ...cachedOnlyBefore,
        ...rawMessages,
        ...cachedOnlyAfter,
      ]);
      // Rebuild todo state before setSession so its notify already reflects it.
      this.rebuildTodoStateFromMessages(mergedMessages);
      this.store.setSession(sessionId, {
        messages: mergedMessages,
      });

      this.restorePreservedSettings(preserved);
      this.setLoadState(SessionLoadState.Loaded);

      // Drop the stale optimistic assistant placeholder if a fresh
      // session (no cached messages pre-load) now has a real assistant
      // message from the server — we missed CREATE_MESSAGE while
      // disconnected. Scoped to the empty-pre-load case so reconnects
      // mid-conversation don't clear placeholders incorrectly.
      if (
        hadNoConfirmedMessagesBeforeMerge &&
        this.optimisticAssistantBubbleId !== null &&
        rawMessages.some((msg) => msg.role === MessageRole.Assistant)
      ) {
        this.clearOptimisticAssistantBubbleId();
      }
    } else {
      // Different session - replace entirely
      this.initializeSession(sessionId, rawMessages);
    }

    // Messages above reconcile server-wins; executing hook rows have no
    // server counterpart, so expired leases are terminalized here instead of
    // surviving the reload and pinning the transcript boundary (CLI-1124).
    this.store.reconcileStaleHookExecutions();
  }

  /**
   * Handle message created notification.
   * Intelligently handles both new messages and updates to existing ones.
   */
  upsertMessage(message: FactoryDroidMessage): void {
    const existing = this.store.getMessage(message.id);

    // A self-parent pointer is corruption; never let it into the store.
    const incomingParentId =
      message.parentId !== message.id ? message.parentId : undefined;

    if (existing) {
      // This is an update to an existing message
      // Common with streaming - the final message replaces the partial one
      let newMessage: FactoryDroidMessage = {
        ...message,
        // Preserve parentId from existing message if not in new message
        parentId: incomingParentId ?? existing.parentId,
      };

      if (
        existing.role === MessageRole.Assistant &&
        message.role === MessageRole.Assistant
      ) {
        // Preserve any tool results that might have been added during streaming
        const existingToolResults = existing.content.filter(isToolResultBlock);

        // Check if the new message already has these results
        const newHasAllResults = existingToolResults.every((existingResult) =>
          message.content.some(
            (b) =>
              b.type === MessageContentBlockType.ToolResult &&
              b.toolUseId === existingResult.toolUseId
          )
        );

        if (!newHasAllResults && existingToolResults.length > 0) {
          logInfo('[Daemon] Merging tool results into assistant message', {
            messageId: message.id,
            count: existingToolResults.length,
            toolCallIds: existingToolResults.map((r) => r.toolUseId),
          });
          // Merge tool results into the new message
          newMessage = {
            ...newMessage,
            content: [...message.content, ...existingToolResults],
          };
        }
      }

      // Track TodoWrite tool uses before adopting orphaned tool messages so
      // their results can resolve todo state against this message.
      this.applyTodoStateFromMessage(newMessage);
      if (newMessage.role === MessageRole.Assistant) {
        this.adoptOrphanedToolMessages(newMessage);
      }
      this.store.updateMessage(message.id, newMessage);
    } else {
      // New message - ensure parentId is set
      const fallbackParentId = isTranscriptSidebandMessage(message)
        ? undefined
        : this.store.getLastConversationMessage()?.id;
      const messageWithParent: FactoryDroidMessage = {
        ...message,
        parentId: incomingParentId ?? fallbackParentId,
      };

      if (messageWithParent.role === MessageRole.Assistant) {
        // Track TodoWrite tool uses before adopting orphaned tool messages so
        // their results can resolve todo state against this message.
        this.trackTodoToolUses(messageWithParent);
        this.adoptOrphanedToolMessages(messageWithParent);
      }

      this.addMessage(messageWithParent);
    }
  }

  /**
   * Adopt tool messages whose results arrived before this assistant message
   * (or before its authoritative update) carried the matching tool use.
   */
  private adoptOrphanedToolMessages(
    assistantMessage: FactoryDroidMessage
  ): void {
    const adoptedOrphans: FactoryDroidMessage[] = [];
    for (const block of assistantMessage.content) {
      if (block.type !== MessageContentBlockType.ToolUse) {
        continue;
      }
      const orphanedMsg = this.orphanedToolMessages.get(block.id);
      if (orphanedMsg) {
        adoptedOrphans.push(orphanedMsg);
        this.orphanedToolMessages.delete(block.id);
      }
    }

    if (adoptedOrphans.length === 0) {
      return;
    }

    logInfo('[Daemon] Adopting orphaned tool messages into assistant message', {
      assistantMessageId: assistantMessage.id,
      toolMessageIds: adoptedOrphans.map((m) => m.id),
    });

    adoptedOrphans.forEach((toolMsg) => {
      this.addMessage({
        ...toolMsg,
        parentId: assistantMessage.id,
      });
    });
  }

  /**
   * Handle streaming start for a new message.
   * Sets up placeholder that will be filled by deltas.
   */
  handleStreamingStart({
    messageId,
    role,
    parentId,
  }: {
    messageId: string;
    role: MessageRole.Assistant | MessageRole.Tool;
    parentId?: string;
  }): void {
    const existing = this.store.getMessage(messageId);

    if (!existing) {
      // If no explicit parentId provided, use the last message as parent
      let finalParentId = parentId;
      if (!finalParentId) {
        finalParentId = this.store.getLastConversationMessage()?.id;
      }

      const newMessage: FactoryDroidMessage = {
        id: messageId,
        role,
        content: [],
        parentId: finalParentId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.addMessage(newMessage);
      this.streamingMessageIds.add(messageId);
    }
  }

  /**
   * Handle streaming completion.
   * Marks message as complete and performs any final cleanup.
   */
  handleStreamingEnd(messageId: string): void {
    if (this.streamingMessageIds.has(messageId)) {
      this.streamingMessageIds.delete(messageId);
      this.store.updateMessage(messageId, {
        updatedAt: Date.now(),
      });
    }
  }

  /**
   * Get all messages in the current session.
   * Returns messages ordered by parent-child relationships.
   */
  getMessages(): FactoryDroidMessage[] {
    return this.store.getOrderedMessages();
  }

  /**
   * Get a specific message by ID.
   */
  getMessage(id: string): FactoryDroidMessage | undefined {
    return this.store.getMessage(id);
  }

  /**
   * Get the current session ID.
   */
  getSessionId(): string | null {
    return this.store.getSessionId();
  }

  /**
   * Get messages filtered by role.
   */
  getMessagesByRole(
    role: MessageRole.User | MessageRole.Assistant | MessageRole.Tool
  ): FactoryDroidMessage[] {
    return this.store.getMessagesByRole(role);
  }

  /**
   * Get the last message in the session.
   */
  getLastMessage(): FactoryDroidMessage | undefined {
    return this.store.getLastMessage();
  }

  /**
   * Check if a message is currently streaming.
   */
  isMessageStreaming(messageId: string): boolean {
    return this.streamingMessageIds.has(messageId);
  }

  /**
   * Get all messages currently streaming.
   */
  getStreamingMessageIds(): string[] {
    return Array.from(this.streamingMessageIds);
  }

  getStore(): SessionStore {
    return this.store;
  }

  /**
   * Get MCP servers from the store
   */
  getMcpServers(): McpServerStatusInfo[] {
    return this.store.getMcpServers();
  }

  /**
   * Get MCP status from the store
   */
  getMcpStatus(): McpStatus {
    return this.store.getMcpStatus();
  }

  /**
   * Flush hook display state to subscribers immediately.
   *
   * Hook lifecycle events (`HOOK_EXECUTION_STARTED` / `HOOK_EXECUTION_COMPLETED`)
   * change tool-row visuals in the interactive TUI (spinners, "executing n
   * of m", badges). Never throttle these updates — the row the user is
   * looking at needs to reflect the real status at all times, even when
   * other hooks in the same batch are still executing.
   */
  private notifyHookDisplayUpdate(): void {
    this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
  }

  /**
   * Handle incoming notifications from the daemon.
   * This is the main entry point for processing all notification types.
   * Manages state updates for the session based on notifications.
   *
   * @param params - The notification parameters including sessionId and notification data
   */
  handleNotification(
    params: DaemonSessionNotificationParams,
    options?: { preserveWorkingStateOnInactive?: boolean }
  ): void {
    const { notification } = params;

    const isStreamingDelta =
      notification.type === SessionNotificationType.ASSISTANT_TEXT_DELTA ||
      notification.type === SessionNotificationType.THINKING_TEXT_DELTA;

    // Clear the optimistic submit bubble when the daemon's CREATE_MESSAGE
    // echoes the same `clientTurnId` we issued for this turn (passed as
    // `externalRequestId` on `addUserMessage`). Exact id match keeps the
    // multi-submit case safe: a stale notification for an older turn can't
    // dismiss a newer optimistic, and a brand-new turn's CREATE_MESSAGE
    // can't clobber a still-pending one for a different turn.
    const isBlockComplete =
      notification.type === SessionNotificationType.ASSISTANT_TEXT_COMPLETE ||
      notification.type === SessionNotificationType.THINKING_TEXT_COMPLETE;
    const isMessageRetraction =
      notification.type === SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED;

    // When transitioning from streaming text/thinking deltas to a different
    // event type, flush any pending throttled notification immediately so
    // that the full accumulated content is visible to subscribers before
    // the discrete event is processed (ensures correct Static content).
    // Skip this heuristic flush when the next event is a *_COMPLETE
    // notification — the complete handler will flush with isStreaming: false
    // set, giving subscribers a single atomic update instead of two renders.
    if (
      this.lastNotificationWasStreamingDelta &&
      !isStreamingDelta &&
      !isBlockComplete &&
      !isMessageRetraction
    ) {
      logInfo('[Daemon] Heuristic flush: streaming delta → discrete event', {
        sessionId: params.sessionId,
        type: notification.type,
      });
      this.store.flushStreamingChanges();
      this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
    }

    // Clear any in-progress LLM retry status once the agent shows progress or
    // terminally fails. A fresh LLM_RETRY overwrites it (handled in its case);
    // passive notifications that can fire mid-backoff (title/mcp/heartbeat) are
    // intentionally excluded so the status survives until the next attempt.
    if (LLM_RETRY_CLEARING_NOTIFICATION_TYPES.has(notification.type)) {
      this.store.clearLlmRetryStatus();
    }

    switch (notification.type) {
      case SessionNotificationType.CREATE_MESSAGE: {
        // If there's a pending assistant message and this CREATE_MESSAGE is
        // the authoritative assistant message, replace the pending one.
        // CREATE_MESSAGE content ordering is always authoritative.
        if (
          this.pendingAssistantMessageId &&
          notification.message.role === MessageRole.Assistant
        ) {
          const pendingId = this.pendingAssistantMessageId;
          this.pendingAssistantMessageId = null;

          // Capture the pending message's parentId before removing it.
          // If the authoritative message omits parentId, we use this as
          // the fallback to avoid a cycle: after re-parenting tool results
          // to the real assistant ID, the conversation fallback could return
          // one of those tool results, making the assistant a child of its
          // own tool result.
          const pendingParentId = this.store.getMessage(pendingId)?.parentId;

          // Re-parent any messages (e.g. tool results) that reference the
          // pending message so they point to the real assistant message ID
          const allMessages = this.store.getMessages();
          for (const msg of allMessages) {
            if (msg.parentId === pendingId) {
              this.store.updateMessage(msg.id, {
                parentId: notification.message.id,
              });
            }
          }

          // Remove the pending message from the store
          this.store.removeMessage(pendingId);

          // Inject the pending's parentId if the authoritative message
          // doesn't specify one, preventing the conversation fallback in
          // upsertMessage() from picking a re-parented tool message.
          if (!notification.message.parentId && pendingParentId) {
            notification.message = {
              ...notification.message,
              parentId: pendingParentId,
            };
          }
        }

        if (notification.requestId) {
          // Static render consumers must not observe both placeholder and authoritative rows.
          this.rememberProcessedMessageRequestId(notification.requestId);
          this.clearQueuedMessage(notification.requestId);
          this.rememberConfirmedLeadingMessage(
            notification.requestId,
            notification.message.id
          );
          this.confirmOptimisticMessages(
            notification.requestId,
            notification.message.id
          );
        }

        this.upsertMessage(notification.message);
        break;
      }

      case SessionNotificationType.TOOL_RESULT: {
        this.store.setToolExecutionPhase(
          notification.toolUseId,
          settleToolExecutionLifecyclePhase(
            this.store.getToolExecutionPhase(notification.toolUseId)
          ),
          { notify: false }
        );
        // Transform the notification to match the expected ToolResultBlock type
        const toolResult: ToolResultBlock = {
          type: MessageContentBlockType.ToolResult,
          toolUseId: notification.toolUseId,
          content: notification.content,
          isError: notification.isError,
          ...(notification.respondedBy && {
            respondedBy: notification.respondedBy,
          }),
        };
        this.handleToolResultNotification(notification.messageId, toolResult);
        this.store.markToolCompleted(notification.toolUseId);
        break;
      }

      case SessionNotificationType.ERROR: {
        // Check if this is an abort error from user interruption
        if (isAbortError(notification.message)) {
          // Log abort errors as info instead of exception
          logInfo('[Daemon] Execution aborted by user', {
            sessionId: params.sessionId,
            message: notification.message,
          });
        } else if (
          // The client that observed a process exit already logged it with
          // its exit code and signal.
          notification.errorType !== DroidErrorType.PROCESS_EXIT_ERROR
        ) {
          logError('[Daemon] Session error notification', {
            sessionId: params.sessionId,
            type: notification.errorType,
            errorName: notification.error?.name,
            message: notification.message,
          });
        }
        this.stopStreaming();
        break;
      }

      case DaemonSpecificNotificationType.SESSION_INACTIVITY: {
        logInfo('[Daemon] Session became inactive', {
          sessionId: params.sessionId,
          message: notification.message,
          timestamp: notification.timestamp,
          timeout: notification.timeoutSeconds,
        });
        // Inactivity cleanup closes the worker after this notice, and the
        // worker kills its background processes as it exits.
        this.store.setBackgroundProcesses(null);
        this.setLoadState(SessionLoadState.NotLoaded, {
          preserveWorkingState:
            options?.preserveWorkingStateOnInactive === true,
        });
        break;
      }

      case DaemonSpecificNotificationType.SESSION_PROCESS_EXITED: {
        logInfo('[Daemon] Session process exited', {
          sessionId: params.sessionId,
          message: notification.message,
          timestamp: notification.timestamp,
        });
        // A worker process kills its background processes as it exits. An
        // in-process host leaves them running; the next load reports them.
        this.store.setBackgroundProcesses(null);
        this.setLoadState(SessionLoadState.NotLoaded, {
          preserveWorkingState:
            options?.preserveWorkingStateOnInactive === true,
        });
        break;
      }

      case DaemonSpecificNotificationType.SESSION_CLOSED: {
        logInfo('[Daemon] Session closed', {
          sessionId: params.sessionId,
          timestamp: notification.timestamp,
        });
        this.setLoadState(SessionLoadState.NotLoaded);
        break;
      }

      case DaemonSpecificNotificationType.SESSION_UNSUBSCRIBED: {
        logInfo('[Daemon] Session was unsubscribed', {
          sessionId: params.sessionId,
          message: notification.message,
        });
        this.setLoadState(SessionLoadState.NotLoaded);
        break;
      }

      case SessionNotificationType.CHILD_SESSION_AVAILABLE:
        break;

      case DaemonTerminalEvent.DATA: {
        // Route DATA to registered handler (mounted terminal) or buffer (unmounted)
        const handler = this.terminalWriteHandlers.get(notification.terminalId);

        if (handler) {
          // Terminal is mounted - write directly to xterm via registered handler
          handler(notification.data);
        } else {
          // Terminal is unmounted - buffer the data
          this.store.appendTerminalBufferedData(
            notification.terminalId,
            notification.data
          );
        }
        break;
      }

      case DaemonTerminalEvent.EXIT: {
        logInfo('[Daemon] Terminal exited:', {
          terminalId: notification.terminalId,
          exitCode: notification.exitCode,
          signal: notification.signal,
        });
        break;
      }

      case SessionNotificationType.DROID_WORKING_STATE_CHANGED: {
        const newState = decodeWorkingState(
          notification.newState,
          notification.activity
        );
        const previousState = this.droidWorkingState;

        this.workingStateRevision += 1;
        this.applyDroidWorkingState(newState);

        logInfo('[Daemon] Droid working state changed', {
          sessionId: params.sessionId,
          previousState,
          value: newState,
          state: this.droidWorkingState,
        });
        break;
      }

      case SessionNotificationType.SESSION_COMPACTED: {
        // Null is authoritative: the agent reports it when the previous
        // compaction's anchor no longer resolves, and a stale boundary must
        // not outlive the anchor that produced it.
        this.store.setUiRenderCutoff(notification.visibleBoundaryMessageId);
        break;
      }

      case SessionNotificationType.PERMISSION_RESOLVED: {
        logInfo('[Daemon] Permission resolved in session state', {
          sessionId: params.sessionId,
          value: notification.selectedOption,
        });
        // Resume streaming after permission is resolved
        if (
          this.droidWorkingState ===
          DroidWorkingState.WaitingForToolConfirmation
        ) {
          this.startStreaming();
        }
        break;
      }

      case SessionNotificationType.SETTINGS_UPDATED: {
        const { settings } = notification;
        // Update all settings that were provided
        if (settings.modelId !== undefined) {
          this.store.setModelId(settings.modelId);
        }
        if (settings.reasoningEffort !== undefined) {
          this.store.setReasoningEffort(settings.reasoningEffort);
        }
        // Like spec fields below: present = active slot is routed,
        // absent = not routed, so clear.
        this.store.setRoutedModelId(settings.routedModelId ?? null);
        this.store.setRoutedReasoningEffort(
          settings.routedReasoningEffort ?? null
        );
        this.applyInteractionSettings(settings);
        // Spec mode fields are always present in the notification:
        // present = spec mode active, absent = spec mode not enabled.
        this.store.setSpecModeModelId(settings.specModeModelId ?? null);
        this.store.setSpecModeReasoningEffort(
          settings.specModeReasoningEffort ?? null
        );
        this.store.setMissionSettings(settings.missionSettings ?? null);
        if (settings.tags !== undefined) {
          this.store.setTags(settings.tags);
        }
        if (settings.artifacts !== undefined) {
          this.store.setArtifacts(settings.artifacts);
        }
        if (settings.migrationActive !== undefined) {
          this.store.setMigrationActive(
            settings.migrationActive,
            settings.migrationDirectory
          );
        }
        if (settings.hasPendingStandardRestore !== undefined) {
          this.store.setHasPendingStandardRestore(
            settings.hasPendingStandardRestore
          );
        }
        if (settings.compactionThresholdCheckEnabled !== undefined) {
          this.store.setCompactionThresholdCheckEnabled(
            settings.compactionThresholdCheckEnabled
          );
        }

        // Each setter above calls notify(), but the throttle coalesces them.
        // An extra notify() is harmless (just sets pendingNotify) and ensures
        // the trailing-edge flush includes the full batch of settings.
        this.store.notify(SessionStateEvent.SettingsUpdated);

        logInfo('[Daemon] Settings updated', {
          sessionId: params.sessionId,
          value: settings,
        });
        break;
      }

      case SessionNotificationType.SESSION_TITLE_UPDATED: {
        const { title, updateType } = notification;

        this.store.setTitle(title, updateType ?? null);
        logInfo('[Daemon] Session title updated', {
          sessionId: params.sessionId,
        });
        break;
      }

      case SessionNotificationType.MCP_STATUS_CHANGED: {
        // Store MCP servers in session state for quick UI access on session switch
        this.store.setMcpServers(notification.servers);
        const status = deriveMcpStatusFromSummary(notification.summary);
        this.store.setMcpStatus(status);

        logInfo('[Daemon] MCP status changed', {
          count: notification.summary.connected,
          totalCount: notification.summary.total,
          state: status,
        });
        break;
      }

      case SessionNotificationType.ASSISTANT_TEXT_DELTA: {
        // Transition from Thinking → Streaming when text starts arriving
        if (this.droidWorkingState === DroidWorkingState.Thinking) {
          logInfo(
            '[Daemon] Working state transition: Thinking → Streaming (text delta arrived)',
            {
              sessionId: params.sessionId,
              messageId: notification.messageId,
              count: this.store.getMessage(notification.messageId)?.content
                .length,
            }
          );
          this.updateDroidWorkingState(
            DroidWorkingState.StreamingAssistantMessage
          );
          this.store.flushNotify(SessionStateEvent.WorkingStateChanged);
        }
        this.handleStreamingTextDelta(
          notification.messageId,
          notification.textDelta
        );
        this.store.notifyStreamingChange();
        break;
      }

      case SessionNotificationType.THINKING_TEXT_DELTA: {
        // Transition to Thinking when thinking deltas arrive
        if (
          this.droidWorkingState === DroidWorkingState.StreamingAssistantMessage
        ) {
          logInfo(
            '[Daemon] Working state transition: Streaming → Thinking (thinking delta arrived)',
            {
              sessionId: params.sessionId,
              messageId: notification.messageId,
              count: this.store.getMessage(notification.messageId)?.content
                .length,
            }
          );
          this.updateDroidWorkingState(DroidWorkingState.Thinking);
          this.store.flushNotify(SessionStateEvent.WorkingStateChanged);
        }
        this.handleStreamingThinkingDelta(
          notification.messageId,
          notification.blockIndex,
          notification.textDelta
        );
        this.store.notifyStreamingChange();
        break;
      }

      case SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED: {
        const pendingMessageId = this.pendingAssistantMessageId;
        const messageIds = new Set([notification.messageId]);
        if (pendingMessageId) {
          messageIds.add(pendingMessageId);
          this.pendingAssistantMessageId = null;
        }
        const hadRetractedMessage = [...messageIds].some(
          (messageId) => this.store.getMessage(messageId) !== undefined
        );
        for (const messageId of messageIds) {
          this.store.removeMessage(messageId);
        }
        if (!hadRetractedMessage) break;
        this.store.flushStreamingChanges();
        this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
        break;
      }

      case SessionNotificationType.ASSISTANT_TEXT_COMPLETE: {
        logInfo('[Daemon] Text block complete', {
          sessionId: params.sessionId,
          messageId: notification.messageId,
          index: notification.blockIndex,
        });
        this.handleTextBlockComplete(
          notification.messageId,
          notification.blockIndex,
          { silent: true }
        );
        this.store.flushStreamingChanges();
        this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
        break;
      }

      case SessionNotificationType.THINKING_TEXT_COMPLETE: {
        logInfo('[Daemon] Thinking block complete', {
          sessionId: params.sessionId,
          messageId: notification.messageId,
          index: notification.blockIndex,
        });
        this.handleThinkingBlockComplete(
          notification.messageId,
          notification.blockIndex,
          notification.durationMs,
          { silent: true }
        );
        this.store.flushStreamingChanges();
        this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
        break;
      }

      case SessionNotificationType.AGENT_TURN_COMPLETED: {
        // Turn completion precedes the terminal Idle frame, and subscribers
        // may append receipts between the two.
        this.completeStreamingContentBlocks();
        break;
      }

      // Mission notifications - handled by FactoryDaemonClient, not SessionStateManager
      case SessionNotificationType.MISSION_STATE_CHANGED:
      case SessionNotificationType.MISSION_FEATURES_CHANGED:
      case SessionNotificationType.MISSION_PROGRESS_ENTRY:
      case SessionNotificationType.MISSION_HEARTBEAT:
      case SessionNotificationType.MISSION_WORKER_STARTED:
      case SessionNotificationType.MISSION_WORKER_COMPLETED:
      case SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED:
        // Mission state is managed separately, not in session state
        break;

      case SessionNotificationType.TOOL_PROGRESS_UPDATE:
        this.store.setToolExecutionPhase(
          notification.toolUseId,
          ToolExecutionLifecyclePhase.Executing,
          { notify: false }
        );
        this.store.addUpdate({
          toolUseId: notification.toolUseId,
          update: notification.update,
        });
        break;

      case SessionNotificationType.TOOL_CALL: {
        this.store.setToolExecutionPhase(
          notification.toolUse.id,
          ToolExecutionLifecyclePhase.StreamingInput,
          { notify: false }
        );
        const toolUse: ToolUseBlock = {
          type: MessageContentBlockType.ToolUse,
          id: notification.toolUse.id,
          name: notification.toolUse.name,
          input: notification.toolUse.input,
        };

        // Clear stale pending reference (e.g. from a previous turn that errored)
        if (
          this.pendingAssistantMessageId &&
          !this.store.getMessage(this.pendingAssistantMessageId)
        ) {
          this.pendingAssistantMessageId = null;
        }

        if (this.pendingAssistantMessageId) {
          // Append to existing pending assistant message
          this.handleToolUseNotification(
            this.pendingAssistantMessageId,
            toolUse
          );
        } else {
          const lastMessage = this.store.getLastConversationMessage();

          if (lastMessage?.role === MessageRole.Assistant) {
            // Append to existing assistant message (e.g. from text streaming)
            this.handleToolUseNotification(lastMessage.id, toolUse);
          } else {
            // Check if this tool call already exists in a committed message
            // (CREATE_MESSAGE arrived before this TOOL_CALL - out of order)
            const messages = this.store.getMessages();
            const alreadyExists = messages.some(
              (msg) =>
                msg.role === MessageRole.Assistant &&
                msg.content.some(
                  (block) =>
                    block.type === MessageContentBlockType.ToolUse &&
                    block.id === toolUse.id
                )
            );

            if (!alreadyExists) {
              // Create a new pending assistant message
              const pendingId = `pending-assistant-${Date.now()}`;
              this.pendingAssistantMessageId = pendingId;
              const newMessage: FactoryDroidMessage = {
                id: pendingId,
                role: MessageRole.Assistant,
                content: [toolUse],
                parentId: lastMessage?.id,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              };
              this.addMessage(newMessage);
            }
          }
        }
        break;
      }

      case SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED:
        this.store.setToolExecutionPhase(
          notification.toolUseId,
          notification.phase
        );
        break;

      case SessionNotificationType.MCP_AUTH_REQUIRED:
      case SessionNotificationType.MCP_AUTH_COMPLETED:
        // MCP OAuth auth URL notification - handled by FactoryDaemonClient event emission
        // No state changes needed in SessionStateManager
        break;

      case SessionNotificationType.HOOK_EXECUTION_STARTED: {
        this.store.addHookExecution(
          notification.hookId,
          {
            hookId: notification.hookId,
            hookEventName: notification.hookEventName,
            hookMatcher: notification.hookMatcher,
            hookCommands: notification.hookCommands,
            hookToolCallId: notification.hookToolCallId,
            hookParentId: notification.hookParentId,
            hookOrder: notification.hookOrder,
            hiddenFromUserViews: notification.hiddenFromUserViews,
            isParallelExecution: notification.isParallelExecution,
            parallelGroupId: notification.parallelGroupId,
            hookStatus: 'executing',
          },
          { notify: false }
        );
        this.notifyHookDisplayUpdate();
        break;
      }

      case SessionNotificationType.HOOK_EXECUTION_COMPLETED: {
        const didUpdate = this.store.updateHookExecution(
          notification.hookId,
          {
            hookStatus: notification.hookStatus,
            hookResults: notification.hookResults,
            hookPreventedAction: notification.hookPreventedAction,
          },
          { notify: false }
        );
        if (didUpdate) {
          this.notifyHookDisplayUpdate();
        }
        break;
      }

      case SessionNotificationType.QUEUED_MESSAGES_DISCARDED:
        if (notification.requestId) {
          this.removeOptimisticMessage(notification.requestId);
        }
        this.pauseDaemonQueuedMessagesAfterEsc(notification.requestId);
        break;

      case SessionNotificationType.STRUCTURED_OUTPUT:
        break;

      case SessionNotificationType.TOOL_EXECUTION_HEARTBEAT:
        // Keep-alive for inactivity timers and subagent liveness.
        // No state changes required.
        break;
      case SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED:
        // Store cwd is updated by DaemonSessionController.
        break;
      case SessionNotificationType.LOOP_STATE_CHANGED:
        // Deprecated legacy notification; durable cron events are authoritative.
        break;
      case SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED:
        // Routed to the client as an event by DaemonSessionController.
        break;

      case SessionNotificationType.LLM_RETRY: {
        this.store.setLlmRetryStatus({
          attempt: notification.attempt,
          reason: notification.reason,
        });
        break;
      }

      case SessionNotificationType.BACKGROUND_PROCESSES_CHANGED: {
        const { type: _type, ...snapshot } = notification;
        this.store.setBackgroundProcesses(snapshot);
        break;
      }
      default: {
        // This ensures exhaustive checking of all notification types
        const exhaustiveCheck: never = notification;
        logError('[Daemon] Unknown notification type:', {
          type: exhaustiveCheck,
        });
      }
    }

    this.lastNotificationWasStreamingDelta = isStreamingDelta;
  }

  // ============ Terminal Management Methods ============

  /**
   * Set the active terminal ID
   */
  setActiveTerminalId(terminalId: string | null): void {
    this.store.setActiveTerminalId(terminalId);
  }

  /**
   * Get the active terminal ID
   */
  getActiveTerminalId(): string | null {
    return this.store.getActiveTerminalId();
  }

  /**
   * Add a new terminal to the session
   */
  addTerminal(terminal: TerminalMetadata): void {
    this.store.addTerminal(terminal);
  }

  /**
   * Update terminal status
   */
  updateTerminalStatus(terminalId: string, status: TerminalStatus): void {
    this.store.updateTerminal(terminalId, { status });
  }

  /**
   * Mark terminal as exited
   */
  updateTerminalExit({
    terminalId,
    exitCode,
    signal,
  }: {
    terminalId: string;
    exitCode: number;
    signal: string;
  }): void {
    this.store.updateTerminal(terminalId, {
      status: TerminalStatus.DISCONNECTED,
      exitCode,
      signal,
    });
  }

  /**
   * Remove a terminal from the session
   */
  removeTerminal(terminalId: string): void {
    this.store.removeTerminal(terminalId);
  }

  /**
   * Get terminal by ID
   */
  getTerminal(terminalId: string): TerminalMetadata | undefined {
    return this.store.getTerminal(terminalId);
  }

  /**
   * Get all terminals
   */
  getTerminals(): Map<string, TerminalMetadata> {
    return this.store.getTerminals();
  }

  /** See {@link SessionStore.isRestoringTerminals}. */
  isRestoringTerminals(): boolean {
    return this.store.isRestoringTerminals();
  }

  setRestoringTerminals(restoring: boolean): void {
    this.store.setRestoringTerminals(restoring);
  }

  private updateDroidWorkingState(newState: DroidWorkingState): void {
    if (this.droidWorkingState === newState) {
      return;
    }
    const previousState = this.droidWorkingState;
    this.droidWorkingState = newState;
    if (
      (previousState === DroidWorkingState.Authenticating
        ? DroidWorkingState.Thinking
        : previousState) !==
      (newState === DroidWorkingState.Authenticating
        ? DroidWorkingState.Thinking
        : newState)
    ) {
      this.droidWorkingStateChangedAtMs = Date.now();
    }
  }

  private transitionDroidWorkingState(
    newState: DroidWorkingState,
    options?: { silent?: boolean }
  ): void {
    const previousState = this.droidWorkingState;
    const transition = () => {
      if (newState !== DroidWorkingState.Idle) {
        // Any non-idle state means a turn is in flight, so a terminal reason
        // from an earlier turn no longer describes the session.
        this.store.clearAgentTurnCompletionReason();
      }

      switch (newState) {
        case DroidWorkingState.Idle:
        case DroidWorkingState.ExecutingTool:
        case DroidWorkingState.WaitingForToolConfirmation:
          // Tools and confirmation prompts only happen after assistant
          // streaming ends. Complete stale flags before publishing the state.
          this.completeStreamingContentBlocks({
            silent: options?.silent === true,
          });
          break;
        case DroidWorkingState.Thinking:
        case DroidWorkingState.Authenticating:
        case DroidWorkingState.StreamingAssistantMessage:
        case DroidWorkingState.CompactingConversation:
          break;
        default: {
          const exhaustiveCheck: never = newState;
          logError('[Daemon] Unknown droid working state:', {
            value: exhaustiveCheck,
          });
          return;
        }
      }
      this.updateDroidWorkingState(newState);
    };

    if (options?.silent === true) {
      this.store.runWithStateEventsSuppressed(transition);
    } else {
      transition();
    }

    if (previousState !== this.droidWorkingState && options?.silent !== true) {
      this.store.flushNotify(SessionStateEvent.WorkingStateChanged);
    }
  }

  startStreaming(): void {
    this.transitionDroidWorkingState(
      DroidWorkingState.StreamingAssistantMessage
    );
  }

  stopStreaming(): void {
    this.transitionDroidWorkingState(DroidWorkingState.Idle);
  }

  setWaitingForConfirmation(): void {
    this.transitionDroidWorkingState(
      DroidWorkingState.WaitingForToolConfirmation
    );
  }

  setExecutingTool(): void {
    this.transitionDroidWorkingState(DroidWorkingState.ExecutingTool);
  }

  setCompacting(): void {
    this.transitionDroidWorkingState(DroidWorkingState.CompactingConversation);
  }

  setThinking(): void {
    this.transitionDroidWorkingState(DroidWorkingState.Thinking);
  }

  /**
   * Apply a live DroidWorkingState value and notify subscribers when it changes.
   */
  applyDroidWorkingState(newState: DroidWorkingState): void {
    this.transitionDroidWorkingState(newState);
  }

  /**
   * Hydrate a load-response working state before message publication without
   * exposing an intermediate transcript/state pair to subscribers.
   */
  hydrateDroidWorkingState(newState: DroidWorkingState): void {
    this.transitionDroidWorkingState(newState, {
      silent: true,
    });
  }

  /**
   * Queue a user prompt in SSM for shared UI rendering and lifecycle handling.
   * LocalDeferredAfterEsc entries are client-side deferred follow-ups whose
   * FIFO head is restored once Esc cancellation fully settles.
   * LocalPausedAfterEsc entries are post-Esc queue remainders that stay visible
   * until explicit user action.
   * LocalPendingConnection and LocalPendingConnectionEndOfLoop entries were
   * submitted while the session's machine was reconnecting or the session was
   * launching; the client sends them in order once the session loads, as
   * steering and end-of-loop messages respectively.
   * DaemonQueuedDiscardable entries are steering messages that may drain
   * mid-loop; DaemonQueuedEndOfLoop entries are held until the active agent loop
   * completes. Daemon-backed queue entries may be discarded on interrupt.
   */
  queueUserMessage(
    requestId: string,
    content: ContentBlock[],
    kind: QueuedUserMessageKind = QueuedUserMessageKind.DaemonQueuedDiscardable,
    createdAt: number = Date.now()
  ): void {
    this.queueUserMessages([
      {
        requestId,
        content,
        kind,
        createdAt,
      },
    ]);
  }

  queueUserMessages(messages: QueuedUserMessageState[]): void {
    if (messages.length === 0) {
      return;
    }

    let queuedAny = false;
    let removedOptimistic = false;
    for (const message of messages) {
      if (this.processedMessageRequestIds.has(message.requestId)) {
        continue;
      }
      removedOptimistic =
        this.optimisticMessages.delete(message.requestId) || removedOptimistic;
      this.queuedMessages.set(message.requestId, message);
      this.transportInterruptedQueuedRequestIds.delete(message.requestId);
      queuedAny = true;
    }

    if (!queuedAny) {
      return;
    }
    if (removedOptimistic) {
      this.store.notifyMessagesChanged();
    }
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  replaceDaemonQueuedMessages(messages: QueuedUserMessageState[]): void {
    const nextQueuedMessages = new Map<string, QueuedUserMessageState>();
    let changed = false;
    let removedOptimistic = false;
    this.transportInterruptedQueuedRequestIds.clear();

    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (isDaemonQueuedMessageKind(queuedMessage.kind)) {
        changed = true;
        continue;
      }
      nextQueuedMessages.set(requestId, queuedMessage);
    }

    for (const message of messages) {
      if (this.processedMessageRequestIds.has(message.requestId)) {
        changed = true;
        continue;
      }
      removedOptimistic =
        this.optimisticMessages.delete(message.requestId) || removedOptimistic;
      nextQueuedMessages.set(message.requestId, message);
      if (this.queuedMessages.get(message.requestId) !== message) {
        changed = true;
      }
    }

    if (!changed && nextQueuedMessages.size === this.queuedMessages.size) {
      return;
    }

    this.queuedMessages = nextQueuedMessages;
    if (removedOptimistic) {
      this.store.notifyMessagesChanged();
      return;
    }
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  private rememberProcessedMessageRequestId(requestId: string): void {
    this.processedMessageRequestIds.delete(requestId);
    this.processedMessageRequestIds.add(requestId);

    while (
      this.processedMessageRequestIds.size > PROCESSED_REQUEST_ID_CACHE_LIMIT
    ) {
      const oldestRequestId = this.processedMessageRequestIds
        .values()
        .next().value;
      if (!oldestRequestId) {
        break;
      }
      this.processedMessageRequestIds.delete(oldestRequestId);
    }
  }

  /**
   * Record that a user message requestId has been confirmed/processed so a
   * late queueUserMessage for the same requestId is suppressed by
   * queueUserMessages' guard. Mirrors the bookkeeping the CREATE_MESSAGE path
   * already performs, for confirm paths that don't flow through a
   * notification (e.g. text-based optimistic-submit reconcile on load).
   */
  markRequestIdProcessed(requestId: string): void {
    this.rememberProcessedMessageRequestId(requestId);
  }

  /**
   * Clear a specific queued message by requestId
   */
  clearQueuedMessage(requestId: string): void {
    this.queuedMessages.delete(requestId);
    this.transportInterruptedQueuedRequestIds.delete(requestId);
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  /**
   * Keep daemon-backed entries visible after the transport closes, but mark
   * them so the next load reconciles them against the daemon's queue rather
   * than resubmitting them.
   */
  markDaemonQueuedMessagesTransportInterrupted(): void {
    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (isDaemonQueuedMessageKind(queuedMessage.kind)) {
        this.transportInterruptedQueuedRequestIds.add(requestId);
      }
    }
  }

  isQueuedMessageTransportInterrupted(requestId: string): boolean {
    return this.transportInterruptedQueuedRequestIds.has(requestId);
  }

  getTransportInterruptedQueuedRequestIds(): ReadonlySet<string> {
    return new Set(this.transportInterruptedQueuedRequestIds);
  }

  getQueuedMessages(): QueuedUserMessageState[] {
    return Array.from(this.queuedMessages.values());
  }

  getQueuedMessage(requestId: string): QueuedUserMessageState | null {
    return this.queuedMessages.get(requestId) ?? null;
  }

  dequeueQueuedMessage(
    kind?: QueuedUserMessageKind
  ): QueuedUserMessageState | null {
    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (kind && queuedMessage.kind !== kind) {
        continue;
      }

      this.queuedMessages.delete(requestId);
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
      return queuedMessage;
    }

    return null;
  }

  dequeueQueuedMessages(
    kind?: QueuedUserMessageKind
  ): QueuedUserMessageState[] {
    const queuedMessages: QueuedUserMessageState[] = [];

    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (kind && queuedMessage.kind !== kind) {
        continue;
      }

      this.queuedMessages.delete(requestId);
      queuedMessages.push(queuedMessage);
    }

    if (queuedMessages.length > 0) {
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
    }

    return queuedMessages;
  }

  restoreQueuedMessageToFront(message: QueuedUserMessageState): void {
    this.restoreQueuedMessagesToFront([message]);
  }

  restoreQueuedMessagesToFront(messages: QueuedUserMessageState[]): void {
    if (messages.length === 0) {
      return;
    }

    const restoredMessages = new Map<string, QueuedUserMessageState>();
    for (const message of messages) {
      restoredMessages.set(message.requestId, message);
      this.queuedMessages.delete(message.requestId);
    }

    this.queuedMessages = new Map([
      ...restoredMessages.entries(),
      ...this.queuedMessages.entries(),
    ]);
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  clearQueuedMessages(
    kind?: QueuedUserMessageKind | QueuedUserMessageKind[]
  ): void {
    if (!kind) {
      if (this.queuedMessages.size === 0) {
        return;
      }
      this.queuedMessages.clear();
      this.transportInterruptedQueuedRequestIds.clear();
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
      return;
    }

    const kinds = new Set(Array.isArray(kind) ? kind : [kind]);
    let removedAny = false;
    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (!kinds.has(queuedMessage.kind)) {
        continue;
      }
      this.queuedMessages.delete(requestId);
      this.transportInterruptedQueuedRequestIds.delete(requestId);
      removedAny = true;
    }

    if (removedAny) {
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
    }
  }

  pauseDaemonQueuedMessagesAfterEsc(restoredRequestId?: string): void {
    let changed = false;
    const pausedQueue = new Map<string, QueuedUserMessageState>();

    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      const hasRestorableAttachment = queuedMessage.content.some(
        (block) =>
          block.type === MessageContentBlockType.Document ||
          block.type === MessageContentBlockType.Image
      );

      if (requestId === restoredRequestId) {
        changed = true;
        if (hasRestorableAttachment) {
          pausedQueue.set(requestId, {
            ...queuedMessage,
            kind: QueuedUserMessageKind.LocalPausedAfterEsc,
          });
        }
        continue;
      }

      // Stop halts reconnect delivery too, so the rest of a pending-connection
      // flush waits for the user like the daemon's queued remainder does.
      if (isPendingConnectionMessageKind(queuedMessage.kind)) {
        changed = true;
        pausedQueue.set(requestId, {
          ...queuedMessage,
          kind: QueuedUserMessageKind.LocalPausedAfterEsc,
        });
        continue;
      }

      if (!isDaemonQueuedMessageKind(queuedMessage.kind)) {
        pausedQueue.set(requestId, queuedMessage);
        continue;
      }

      changed = true;
      if (
        queuedMessage.kind === QueuedUserMessageKind.DaemonQueuedDiscardable
      ) {
        if (hasRestorableAttachment) {
          pausedQueue.set(requestId, {
            ...queuedMessage,
            kind: QueuedUserMessageKind.LocalPausedAfterEsc,
          });
        }
        continue;
      }

      pausedQueue.set(requestId, {
        ...queuedMessage,
        kind: QueuedUserMessageKind.LocalPausedAfterEsc,
      });
    }

    if (!changed) {
      return;
    }

    this.queuedMessages = pausedQueue;
    this.transportInterruptedQueuedRequestIds.clear();
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  clearQueue(): void {
    this.queuedMessages.clear();
    this.transportInterruptedQueuedRequestIds.clear();
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  private mergeOptimisticMessages(
    realMessages: FactoryDroidMessage[]
  ): FactoryDroidMessage[] {
    // Map insertion order is arrival order; wall-clock time never orders rows.
    const entries = Array.from(this.optimisticMessages.values());
    const historicalSystemMessages = entries
      .filter(
        (entry) =>
          entry.messages[0]?.role === MessageRole.System &&
          entry.leadingOrder === undefined
      )
      .flatMap((entry) => entry.messages);
    // Leading entries are session-launch preamble (the steps a daemon runs
    // before it can answer), so they belong above the transcript rather than
    // among the pending turns. Their order is the explicit `leadingOrder`,
    // not a timestamp: a card can be staged before the session exists or
    // created later from a daemon progress report, and both must land in the
    // same place the daemon records them in.
    const leadingMessages = entries
      .filter((entry) => entry.leadingOrder !== undefined)
      .sort((a, b) => (a.leadingOrder ?? 0) - (b.leadingOrder ?? 0))
      .flatMap((entry) => entry.messages);
    const pendingMessages = entries
      .filter(
        (entry) =>
          entry.messages[0]?.role !== MessageRole.System &&
          entry.leadingOrder === undefined
      )
      .flatMap((entry) => entry.messages);
    // A launch records its steps one at a time, so mid-launch some cards are
    // already real messages while the rest are still leading entries. Placing
    // the leading ones after the records they follow keeps every card in the
    // position it settled in; putting them ahead of the whole transcript would
    // make each card jump above its recorded siblings until the last record
    // lands.
    const leadingInsertIndex =
      leadingMessages.length === 0
        ? 0
        : this.findLeadingInsertIndex(realMessages);
    return [
      ...historicalSystemMessages,
      ...realMessages.slice(0, leadingInsertIndex),
      ...leadingMessages,
      ...realMessages.slice(leadingInsertIndex),
      ...pendingMessages,
    ];
  }

  /**
   * Where the leading optimistic cards render: after the last real message
   * that is one of their recorded siblings, or ahead of the transcript when
   * none has been recorded yet.
   */
  private findLeadingInsertIndex(realMessages: FactoryDroidMessage[]): number {
    if (this.confirmedLeadingMessageIds.size === 0) {
      return 0;
    }
    let insertIndex = 0;
    realMessages.forEach((message, index) => {
      if (this.confirmedLeadingMessageIds.has(message.id)) {
        insertIndex = index + 1;
      }
    });
    return insertIndex;
  }

  /**
   * Note that `messageId` is the recorded form of a leading optimistic card,
   * so `findLeadingInsertIndex` can keep the cards that have not been recorded
   * yet below it. Ignores request ids that never staged a leading card.
   */
  private rememberConfirmedLeadingMessage(
    requestId: string,
    messageId: string
  ): void {
    if (this.optimisticMessages.get(requestId)?.leadingOrder === undefined) {
      return;
    }
    this.confirmedLeadingMessageIds.add(messageId);
  }

  /**
   * Get messages filtered for UI display.
   * Uses the canonical filterMessagesForUI utility to ensure consistent filtering.
   * Includes optimistic messages that are pending server confirmation.
   */
  getDisplayMessages(): FactoryDroidMessage[] {
    const sorted = this.mergeOptimisticMessages(
      filterMessagesForUI(this.store.getMessages())
    );

    // Progressive loading: show only the last N messages during initial render
    if (this.renderLimit !== null && sorted.length > this.renderLimit) {
      return sorted.slice(-this.renderLimit);
    }

    return sorted;
  }

  /**
   * Add an optimistic message that will be shown until confirmed by server.
   *
   * `leadingOrder` renders the message above the transcript instead of among
   * the pending turns, at the position that number gives it among the other
   * leading messages. Session-launch steps use it so their cards sit where
   * the daemon records the real ones: ahead of the first user message.
   */
  addOptimisticMessage(
    requestId: string,
    message: FactoryDroidMessage,
    options?: { leadingOrder?: number }
  ): void {
    this.addOptimisticMessages(requestId, [message], options);
  }

  /**
   * Replaces an optimistic exchange atomically so a tool result can settle
   * its staged tool use without briefly removing or separating the pair.
   */
  addOptimisticMessages(
    requestId: string,
    messages: FactoryDroidMessage[],
    options?: { leadingOrder?: number }
  ): void {
    if (messages.length === 0) {
      return;
    }
    this.optimisticMessages.set(requestId, {
      messages,
      ...(options?.leadingOrder !== undefined
        ? { leadingOrder: options.leadingOrder }
        : {}),
    });
    this.store.notifyMessagesChanged();
  }

  /**
   * Inspect a single optimistic message by requestId. Used by the
   * post-load reconciliation pass in `MultiSessionStateManager` to
   * match optimistic submits against the daemon-persisted user
   * messages and confirm them when the originating CREATE_MESSAGE
   * notification was lost.
   */
  getOptimisticMessage(requestId: string): FactoryDroidMessage | undefined {
    return this.optimisticMessages.get(requestId)?.messages[0];
  }

  /** Keeps the unconfirmed half of a staged exchange until it arrives. */
  private confirmOptimisticMessages(
    requestId: string,
    messageId: string
  ): void {
    const entry = this.optimisticMessages.get(requestId);
    if (!entry) {
      return;
    }
    const containsConfirmedMessage = entry.messages.some(
      (message) => message.id === messageId
    );
    const remainingMessages = entry.messages.filter(
      (message) => message.id !== messageId
    );
    if (containsConfirmedMessage && remainingMessages.length > 0) {
      this.optimisticMessages.set(requestId, {
        ...entry,
        messages: remainingMessages,
      });
      return;
    }
    this.optimisticMessages.delete(requestId);
  }

  /**
   * Remove optimistic message when confirmed or on error
   */
  removeOptimisticMessage(requestId: string): void {
    if (this.optimisticMessages.delete(requestId)) {
      this.store.notifyMessagesChanged();
    }
  }

  /**
   * Update session settings (model ID, reasoning effort, and autonomy level)
   */
  updateSessionSettings(params: {
    modelId?: string;
    reasoningEffort?: string;
    interactionMode?: DroidInteractionMode;
    autonomyLevel?: AutonomyLevel;
    tags?: ReturnType<SessionStore['getTags']>;
  }): void {
    if (params.modelId !== undefined) {
      this.store.setModelId(params.modelId);
    }
    if (params.reasoningEffort !== undefined) {
      this.store.setReasoningEffort(params.reasoningEffort);
    }
    this.applyInteractionSettings(params);
    if (params.tags !== undefined) {
      this.store.setTags(params.tags);
    }
  }

  /**
   * Resolve and apply interaction settings (interactionMode, autonomyLevel)
   * to the session store.
   */
  applyInteractionSettings(settings: {
    interactionMode?: DroidInteractionMode;
    autonomyLevel?: AutonomyLevel;
  }): void {
    if (
      settings.interactionMode === undefined &&
      settings.autonomyLevel === undefined
    ) {
      return;
    }

    const nextInteractionSettings = resolveInteractionSettings({
      interactionMode: settings.interactionMode,
      autonomyLevel: settings.autonomyLevel,
      fallback: {
        interactionMode:
          this.store.getInteractionMode() ?? DroidInteractionMode.Auto,
        autonomyLevel: this.store.getAutonomyLevel() ?? AutonomyLevel.Off,
      },
    });

    this.store.setInteractionMode(nextInteractionSettings.interactionMode);
    this.store.setAutonomyLevel(nextInteractionSettings.autonomyLevel);
  }

  /**
   * Get current interaction mode
   */
  getInteractionMode(): DroidInteractionMode | null {
    return this.store.getInteractionMode();
  }

  /**
   * Get current autonomy level
   */
  getAutonomyLevel(): AutonomyLevel | null {
    return this.store.getAutonomyLevel();
  }

  /**
   * Get current model ID
   */
  getModelId(): string | null {
    return this.store.getModelId();
  }

  /**
   * Get current reasoning effort
   */
  getReasoningEffort(): string | null {
    return this.store.getReasoningEffort();
  }

  getRoutedModelId(): string | null {
    return this.store.getRoutedModelId();
  }

  getRoutedReasoningEffort(): ReasoningEffort | null {
    return this.store.getRoutedReasoningEffort();
  }

  /**
   * Get spec mode model ID
   */
  getSpecModeModelId(): string | null {
    return this.store.getSpecModeModelId();
  }

  /**
   * Get spec mode reasoning effort
   */
  getSpecModeReasoningEffort(): string | null {
    return this.store.getSpecModeReasoningEffort();
  }

  /**
   * Get available models
   */
  getAvailableModels(): AvailableModelConfig[] | null {
    return this.store.getAvailableModels();
  }

  // ============ Terminal Registry Methods ============

  /**
   * Register a mounted terminal's write handler.
   * Also flushes any buffered data that arrived while unmounted.
   */
  registerTerminal(
    terminalId: string,
    writeHandler: (data: string) => void
  ): void {
    this.terminalWriteHandlers.set(terminalId, writeHandler);

    // If there's buffered data from previous unmount, flush it now
    const buffered = this.store.getTerminalBufferedData(terminalId);
    if (buffered) {
      logInfo('[Daemon] Flushing buffered terminal data', {
        terminalId,
      });
      writeHandler(buffered);

      // Clear the buffered data after flushing to prevent duplicate flushes
      // if multiple terminal instances register
      this.store.clearTerminalBufferedData(terminalId);
    }
  }

  /**
   * Unregister when terminal unmounts.
   * Future DATA notifications will be buffered.
   */
  unregisterTerminal(terminalId: string): void {
    this.terminalWriteHandlers.delete(terminalId);
    logInfo('[Daemon] Terminal unregistered', { terminalId });
  }

  /**
   * Store serialized terminal state (called on unmount)
   */
  storeTerminalState(
    terminalId: string,
    state: {
      serialized: string;
      cols: number;
      rows: number;
      timestamp: number;
      cursorHidden?: boolean;
    }
  ): void {
    this.store.storeTerminalSerializedState(terminalId, state);
    logInfo('[Daemon] Terminal state serialized', {
      terminalId,
    });
  }

  /**
   * Get serialized state for restoration
   */
  getTerminalSerializedState(terminalId: string):
    | {
        serialized: string;
        cols: number;
        rows: number;
        timestamp: number;
        cursorHidden?: boolean;
      }
    | undefined {
    return this.store.getTerminalSerializedState(terminalId);
  }

  /**
   * Get buffered data for restoration
   */
  getTerminalBufferedData(terminalId: string): string | undefined {
    return this.store.getTerminalBufferedData(terminalId);
  }

  /**
   * Clear only buffered data (called when daemon state is restored)
   */
  clearTerminalBufferedData(terminalId: string): void {
    this.store.clearTerminalBufferedData(terminalId);
  }

  /**
   * Clear restoration state after terminal is restored
   */
  clearTerminalRestorationState(terminalId: string): void {
    this.store.clearTerminalRestorationState(terminalId);
    logInfo('[Daemon] Terminal restoration state cleared', {
      terminalId,
    });
  }

  /**
   * Get the machine ID for this session
   */
  getMachineId(): string {
    return this.store.getMachineId();
  }

  /**
   * Set the machine ID for this session
   */
  setMachineId(machineId: string): void {
    this.store.setMachineId(machineId);
  }

  // ============ UI Render Cutoff ============

  setUiRenderCutoff(messageId: string | null): void {
    this.store.setUiRenderCutoff(messageId);
    if (messageId) {
      logInfo('[Daemon] UI render cutoff set', {
        cutoffMessageId: messageId,
      });
    }
  }

  getUiRenderCutoff(): string | null {
    return this.store.getUiRenderCutoff();
  }

  getUiRenderHiddenMessageCount(): number {
    return this.store.getUiRenderHiddenMessageCount();
  }

  /**
   * Double the render limit (or expand fully if doubling exceeds total count).
   * Returns true if there are still more messages to expand, false if fully
   * expanded. No-op unless progressive UI rendering is enabled.
   */
  expandUiMessages(): boolean {
    if (this.renderLimit === null) {
      return false;
    }
    const displayCount = filterMessagesForUI(this.store.getMessages()).length;
    const nextLimit = this.renderLimit * 2;
    if (nextLimit >= displayCount) {
      this.renderLimit = null;
    } else {
      this.renderLimit = nextLimit;
    }
    // The set of rendered messages changed, so message snapshots keyed on
    // messagesVersion must invalidate, not just general store subscribers.
    this.store.notifyMessagesChanged();
    return this.renderLimit !== null;
  }

  private addMessage(
    message: FactoryDroidMessage,
    options?: { silent?: boolean }
  ): void {
    this.applyTodoStateFromMessage(message);
    this.store.addMessage(message, options);
  }

  // ============ Conversation State Queries ============

  isConversationEmpty(): boolean {
    return (
      this.store.getMessageCount() === 0 && this.optimisticMessages.size === 0
    );
  }
}
