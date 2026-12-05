import {
  AgentTurnCompletionReason,
  McpStatus,
  type AttentionRequest,
  ToolExecutionLifecyclePhase,
  mergeToolExecutionLifecyclePhase,
  type AgentTurnCompletedNotification,
  type AgentTurnUsageLimit,
  type DecompSessionType,
  type AvailableModelConfig,
  type LlmRetryInfo,
  type LoadSessionResult,
  type McpServerStatusInfo,
  type QueuedMessageSnapshotItem,
  type SandboxStatus,
  type SessionBackgroundProcessesSnapshot,
  type SessionTitleUpdateType,
  type SessionTokenUsageChangedNotification,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  sortMessagesBySeq,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { TOOL_LLM_ID_TODO_WRITE } from '@factory/droid-sdk-core/protocol/tools';

import { freezeMessage } from '../../default-helpers';
import {
  areToolStreamingUpdatesEqual,
  getToolResultBlocks,
  getToolResultToolUseId,
  isPendingToolResultMarker,
  isPersistedHookMessage,
  logInfo,
  logWarn,
} from '../../deps';
import { MetaError } from '../../errors';
import { SessionNotInitializedError } from '../errors';
import { MessageThreadUpdateGranularity, SessionStateEvent } from './enums';

import type {
  HookExecutionData,
  IToolProgressStore,
  Session,
  TerminalMetadata,
  ToolProgressNotifier,
} from '../types';
import type {
  SessionBackgroundProcessesState,
  SessionQueueSnapshotState,
  SessionStateEventEmitter,
} from './types';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import type {
  SessionArtifact,
  SessionTag,
  TokenUsage,
} from '@factory/droid-sdk-core/protocol/session';
import type {
  FactoryDroidMessage,
  MessageReaction,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import type { MissionModelSettings } from '@factory/droid-sdk-core/protocol/settings';
import type {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';

const NO_MESSAGE_REACTIONS: readonly MessageReaction[] = [];
const NO_ATTENTION_REQUESTS: readonly AttentionRequest[] = [];

type AgentTurnCompletion = Pick<
  AgentTurnCompletedNotification,
  'reason' | 'usageLimit'
>;

interface SessionStoreParams {
  sessionId: string;
  /** Machine ID where this session runs, or empty string for optimistic sessions before machine exists. */
  machineId: string;
  /**
   * Optional callback to notify UI about tool progress updates.
   * Replaces direct import of notifyToolProgressUpdate from @factory/component-library.
   * If not provided, tool progress notifications are silently skipped.
   */
  onToolProgressUpdate?: ToolProgressNotifier;
  onStateEvent?: SessionStateEventEmitter;
  /**
   * When true (CLI progressive rendering), messages before the cutoff's
   * compaction anchor are pruned from memory, and the anchor stays, unshown,
   * as the position the kept rows are ordered against. They remain durable
   * on disk (the daemon is authoritative) and are re-hydrated on reload.
   * Defaults to false; `MultiSessionStateManager` turns it on unless its
   * consumer opts out, as desktop and web do to keep the full transcript.
   */
  enableProgressiveUiRendering?: boolean;
}

interface AddToolExecutionUpdateParams {
  toolUseId: string;
  update: ToolStreamingUpdate;
}

export function canonicalizeSessionMessages(
  messages: readonly FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const seenMessageIds = new Set<string>();
  const uniqueMessages = messages.filter((message) => {
    if (seenMessageIds.has(message.id)) {
      return false;
    }
    seenMessageIds.add(message.id);
    return true;
  });
  return sortMessagesBySeq(uniqueMessages);
}

/**
 * Whether a transcript row can be a message a client submitted. LLM-only
 * user rows (turn context, reminders, a compaction's SessionStart context)
 * are written by the harness, and rename notices by the daemon, so they never
 * are, even when their text matches a submitted message.
 */
export function isSubmittedUserMessage(message: FactoryDroidMessage): boolean {
  return (
    message.role === MessageRole.User &&
    message.visibility !== MessageVisibility.LLMOnly &&
    message.sessionRename === undefined
  );
}

export function isUserOnlySystemMessage(message: FactoryDroidMessage): boolean {
  return (
    message.role === MessageRole.System &&
    message.visibility === MessageVisibility.UserOnly
  );
}

/**
 * Transcript-only events participate in display order but not conversation
 * ancestry. Keeping this distinction in the store prevents UI receipts from
 * becoming parents or moving behind later conversation messages.
 */
export function isTranscriptSidebandMessage(
  message: FactoryDroidMessage
): boolean {
  return isPersistedHookMessage(message) || isUserOnlySystemMessage(message);
}

type LoopState = NonNullable<LoadSessionResult['loopState']>;

/**
 * Flushes queued by every store, run together in one animation frame
 * callback. React batches the subscriber updates raised in one task into one
 * render, so every streaming session renders in a single pass before the
 * frame paints, instead of one pass per session per frame.
 */
const frameFlushes = new Set<() => void>();

let frameRequestId: number | null = null;

function runFrameFlushes(): void {
  frameRequestId = null;
  // Cleared before running: a flush that throws leaves the rest unqueued,
  // and their stores queue again on their next change instead of stalling.
  const flushes = [...frameFlushes];
  frameFlushes.clear();
  for (const flush of flushes) flush();
}

function hasAnimationFrames(): boolean {
  return typeof globalThis.requestAnimationFrame === 'function';
}

function queueFrameFlush(flush: () => void): void {
  frameFlushes.add(flush);
  frameRequestId ??= globalThis.requestAnimationFrame(runFrameFlushes);
}

function dequeueFrameFlush(flush: () => void): void {
  if (!frameFlushes.delete(flush) || frameFlushes.size > 0) return;
  if (frameRequestId !== null) {
    globalThis.cancelAnimationFrame?.(frameRequestId);
    frameRequestId = null;
  }
}

function getToolResolutionState(messages: FactoryDroidMessage[]): {
  settledToolUseIds: Set<string>;
  unsettledToolUseIds: Set<string>;
} {
  const settledToolUseIds = new Set<string>();
  for (const message of messages) {
    for (const result of getToolResultBlocks(message)) {
      const toolUseId = getToolResultToolUseId(result);
      if (
        toolUseId &&
        result.content !== undefined &&
        result.content !== null &&
        !isPendingToolResultMarker(result)
      ) {
        settledToolUseIds.add(toolUseId);
      }
    }
  }

  const unsettledToolUseIds = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        !settledToolUseIds.has(block.id)
      ) {
        unsettledToolUseIds.add(block.id);
      }
    }
  }
  return { settledToolUseIds, unsettledToolUseIds };
}

function getSettledHydrationFloorMessageId(
  messages: FactoryDroidMessage[]
): string | undefined {
  const { settledToolUseIds, unsettledToolUseIds } =
    getToolResolutionState(messages);
  let unsettledStartIndex: number | undefined;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const content = Array.isArray(message.content) ? message.content : [];
    const hasSettledTurnText =
      (message.role === 'user' || message.role === 'assistant') &&
      content.some(
        (block) =>
          block.type === MessageContentBlockType.Text &&
          block.text.trim().length > 0
      );
    if (hasSettledTurnText) {
      unsettledStartIndex = undefined;
    }

    const hasUnsettledState =
      (isPersistedHookMessage(message) && message.hookStatus === 'executing') ||
      getToolResultBlocks(message).some((result) => {
        const toolUseId = getToolResultToolUseId(result);
        return (
          (isPendingToolResultMarker(result) &&
            (toolUseId === undefined || !settledToolUseIds.has(toolUseId))) ||
          (toolUseId !== undefined && unsettledToolUseIds.has(toolUseId))
        );
      }) ||
      content.some(
        (block) =>
          block.type === MessageContentBlockType.ToolUse &&
          unsettledToolUseIds.has(block.id)
      );
    if (hasUnsettledState && unsettledStartIndex === undefined) {
      unsettledStartIndex = index;
    }
  }

  return messages[(unsettledStartIndex ?? messages.length) - 1]?.id;
}

/**
 * SessionStore provides primitive CRUD operations for session state.
 * This is the storage layer that maintains the raw data.
 * Complex business logic should be handled by SessionStateManager.
 *
 * SessionStore is immutable in terms of sessionId. machineId may be set later
 * for sessions created optimistically before the machine exists.
 */
export class SessionStore implements IToolProgressStore {
  private readonly sessionId: string;

  private machineId: string;

  private messages: Map<string, FactoryDroidMessage> = new Map();

  private terminals: Map<string, TerminalMetadata> = new Map();

  private activeTerminalId: string | null = null;

  private restoringTerminals = false;

  private messageOrder: string[] = [];

  private lastConversationMessageId: string | undefined;

  private sessionMetadata: Map<string, unknown> = new Map();

  private modelId: string | null = null;

  private reasoningEffort: string | null = null;

  // Concrete pick behind a router-configured session. `null` means the
  // active slot is not routed, so the label shows the literal model.
  private routedModelId: string | null = null;

  private routedReasoningEffort: ReasoningEffort | null = null;

  private interactionMode: DroidInteractionMode | null = null;

  private autonomyLevel: AutonomyLevel | null = null;

  private specModeModelId: string | null = null;

  private specModeReasoningEffort: string | null = null;

  private missionSettings: MissionModelSettings | null = null;

  private compactionThresholdCheckEnabled: boolean | null = null;

  /** Undefined when the session cannot use Fusion (or the daemon predates it). */
  private fusion: boolean | undefined = undefined;

  private migrationActive = false;

  private migrationDirectory: string | null = null;

  private sharedFolderPath: string | null = null;

  private contentsCloudSync = false;

  private hasPendingStandardRestore = false;

  private sandbox: SandboxStatus | null = null;

  private cwd: string | null = null;

  private title: string | null = null;

  private titleUpdateType: SessionTitleUpdateType | null = null;

  private availableModels: AvailableModelConfig[] | null = null;

  private availableModelsRevision = 0;

  private mcpServers: McpServerStatusInfo[] = [];

  private mcpStatus: McpStatus = McpStatus.NotInitialized;

  private lastCallTokenUsage: NonNullable<
    SessionTokenUsageChangedNotification['lastCallTokenUsage']
  > | null = null;

  private contextUsageRatio: number | null = null;

  private tokenUsage: TokenUsage | null = null;

  private inclusiveTokenUsage: TokenUsage | null = null;

  private decompSessionType: DecompSessionType | null = null;

  private callingSessionId: string | null = null;

  private tags: SessionTag[] | null = null;

  private artifacts: SessionArtifact[] | null = null;

  private callingToolUseId: string | null = null;

  private agentTurnCompletion: AgentTurnCompletion | null = null;

  private agentTurnCompletionRevision = 0;

  // Transient status describing an in-progress LLM retry (provider overload /
  // throttling backoff). Present only while the agent is retrying; cleared
  // once the agent makes progress or the turn terminally fails. Lets the UI
  // show "retrying" instead of an apparent hang during silent backoff.
  private llmRetryStatus: LlmRetryInfo | null = null;

  // Background processes the session's runner reports, stamped with this
  // client's receive time so ages survive clock skew with a remote machine.
  // Null until the runner reports any; older runners never do.
  private backgroundProcesses: SessionBackgroundProcessesState | null = null;

  private backgroundProcessesRevision = 0;

  // The whole queue as the session's runner last reported it, every member's
  // prompts in the order the session takes them, stamped with this client's
  // receive time. Null until the runner reports it; older runners never do.
  private queueSnapshot: SessionQueueSnapshotState | null = null;

  private queueSnapshotRevision = 0;

  // The doc requests the session's runner last reported as waiting on the
  // human. The runner holds at most one per session today.
  private attentionRequests: readonly AttentionRequest[] =
    NO_ATTENTION_REQUESTS;

  private attentionRequestsRevision = 0;

  // Each message's reactions, as the session's runner last reported them.
  private messageReactions = new Map<string, readonly MessageReaction[]>();

  private messageReactionsRevision = 0;

  // The revision of each message's last live reaction update.
  private readonly messageReactionsChangedAt = new Map<string, number>();

  private loopState: LoopState | null = null;

  // ============ UI Render State ============

  private uiRenderCutoffMessageId: string | null = null;

  private settledHydrationFloorMessageId: string | undefined;

  private readonly isProgressiveUiRenderingEnabled: boolean;

  // ============ Tool Progress Fields ============

  private toolProgressUpdates: Map<string, ToolStreamingUpdate[]> = new Map();

  private toolExecutionPhases: Map<string, ToolExecutionLifecyclePhase> =
    new Map();

  private toolProgressCleanupTimers: Map<
    string,
    ReturnType<typeof setTimeout>
  > = new Map();

  private static readonly TOOL_PROGRESS_CLEANUP_DELAY_MS = 60_000;

  private static readonly EMPTY_TOOL_UPDATES: ToolStreamingUpdate[] = [];

  private readonly onToolProgressUpdate?: ToolProgressNotifier;

  private readonly onStateEvent?: SessionStateEventEmitter;

  private hookExecutions: Map<string, HookExecutionData> = new Map();

  private version = 0;

  private messagesVersion = 0;

  private hasPendingSilentMessageChanges = false;

  private suppressedStateEventDepth = 0;

  private streamingVersion = 0;

  private streamingNotifyTimer: ReturnType<typeof setTimeout> | null = null;

  private pendingStreamingNotify = false;

  private static readonly STREAMING_NOTIFY_FALLBACK_MS = 16;

  private coalescedNotifyTimer: ReturnType<typeof setTimeout> | null = null;

  private pendingCoalescedEvents = new Set<SessionStateEvent>();

  private pendingToolProgressNotifyIds = new Set<string>();

  private static readonly COALESCED_NOTIFY_FALLBACK_MS = 50;

  private toolProgressVersion = 0;

  constructor({
    sessionId,
    machineId,
    onToolProgressUpdate,
    onStateEvent,
    enableProgressiveUiRendering,
  }: SessionStoreParams) {
    this.sessionId = sessionId;
    this.machineId = machineId;
    this.onToolProgressUpdate = onToolProgressUpdate;
    this.onStateEvent = onStateEvent;
    this.isProgressiveUiRenderingEnabled =
      enableProgressiveUiRendering ?? false;
  }

  notify(event: SessionStateEvent): void {
    if (this.hasPendingSilentMessageChanges) {
      this.hasPendingSilentMessageChanges = false;
      this.messagesVersion++;
    }
    this.version++;
    if (this.suppressedStateEventDepth > 0) {
      return;
    }
    // An immediate emission supersedes any pending coalesced one for the
    // same event: listeners are being woken with fresh state anyway.
    this.pendingCoalescedEvents.delete(event);
    this.emitStateEvent(event);
  }

  flushNotify(event: SessionStateEvent): void {
    if (this.hasPendingSilentMessageChanges) {
      this.hasPendingSilentMessageChanges = false;
      this.messagesVersion++;
    }
    this.version++;
    if (this.suppressedStateEventDepth > 0) {
      return;
    }
    this.pendingCoalescedEvents.delete(event);
    this.emitStateEvent(event);
  }

  /**
   * Notify subscribers of a high-frequency state change (streaming tool
   * input, tool progress updates). Versions are bumped immediately so
   * getSnapshot() reads fresh data, but the listener event is coalesced to
   * at most one per animation frame (50ms timer fallback outside browsers)
   * so per-delta notification bursts cannot flood subscribers with
   * synchronous re-render cascades. An immediate notify()/flushNotify() of
   * the same event supersedes a pending coalesced emission.
   */
  notifyCoalesced(event: SessionStateEvent): void {
    if (this.hasPendingSilentMessageChanges) {
      this.hasPendingSilentMessageChanges = false;
      this.messagesVersion++;
    }
    this.version++;
    if (this.suppressedStateEventDepth > 0) {
      return;
    }
    this.pendingCoalescedEvents.add(event);
    this.scheduleCoalescedNotify();
  }

  private readonly flushCoalescedNotify = (): void => {
    this.coalescedNotifyTimer = null;
    const events = [...this.pendingCoalescedEvents];
    this.pendingCoalescedEvents.clear();
    for (const event of events) {
      this.emitStateEvent(event);
    }
    const toolUseIds = [...this.pendingToolProgressNotifyIds];
    this.pendingToolProgressNotifyIds.clear();
    for (const toolUseId of toolUseIds) {
      this.onToolProgressUpdate?.(this.sessionId, toolUseId);
    }
  };

  private scheduleCoalescedNotify(): void {
    if (hasAnimationFrames()) {
      queueFrameFlush(this.flushCoalescedNotify);
      return;
    }
    this.coalescedNotifyTimer ??= setTimeout(
      this.flushCoalescedNotify,
      SessionStore.COALESCED_NOTIFY_FALLBACK_MS
    );
  }

  private clearCoalescedNotifySchedule(): void {
    dequeueFrameFlush(this.flushCoalescedNotify);
    if (this.coalescedNotifyTimer !== null) {
      clearTimeout(this.coalescedNotifyTimer);
      this.coalescedNotifyTimer = null;
    }
  }

  runWithStateEventsSuppressed<T>(callback: () => T): T {
    this.suppressedStateEventDepth++;
    try {
      return callback();
    } finally {
      this.suppressedStateEventDepth--;
    }
  }

  /**
   * Get the version number. Incremented on every state mutation.
   * Used by useSyncExternalStore hooks for snapshot memoization — if the
   * version hasn't changed, the cached snapshot can be returned directly,
   * avoiding expensive element-wise comparisons.
   */
  getVersion(): number {
    return this.version;
  }

  /**
   * Get the message-content version. Incremented only when the message list
   * (or the optimistic overlay merged into it) actually changes, so message
   * snapshot hooks can keep returning a stable array across unrelated store
   * mutations (terminal buffers, token usage, MCP status, working state).
   */
  getMessagesVersion(): number {
    return this.messagesVersion;
  }

  /**
   * Notify subscribers of a change that affects derived message snapshots
   * but lives outside this store's message map (e.g. the state manager's
   * optimistic message overlay).
   */
  notifyMessagesChanged(): void {
    this.messagesVersion++;
    this.notify(SessionStateEvent.MessageThreadUpdated);
  }

  /**
   * Get the chunk-level streaming version. Incremented only for assistant
   * text/thinking deltas so opt-in snapshot hooks can invalidate their cache
   * without waking normal store subscribers.
   */
  getStreamingVersion(): number {
    return this.streamingVersion;
  }

  /**
   * Get the tool-progress version. Incremented only when tool progress
   * updates change, so snapshot consumers (e.g. subagent Task rows) can key
   * caches on content-affecting versions and skip rebuilds on unrelated
   * store mutations (metadata, settings, terminals).
   */
  getToolProgressVersion(): number {
    return this.toolProgressVersion;
  }

  /**
   * Notify subscribers that opted in to chunk-level assistant text/thinking
   * updates: the rows showing a streaming block. This does not notify regular
   * store listeners, and it never announces a new message or block; those are
   * coarse updates.
   *
   * Listener callbacks are coalesced to at most one per animation frame,
   * shared by every store (16ms timer fallback outside browsers), while every
   * delta still lands in store state and bumps streamingVersion immediately.
   */
  notifyStreamingChange(): void {
    this.streamingVersion++;
    this.pendingStreamingNotify = true;
    if (hasAnimationFrames()) {
      queueFrameFlush(this.flushStreamingNotify);
      return;
    }
    this.streamingNotifyTimer ??= setTimeout(
      this.flushStreamingNotify,
      SessionStore.STREAMING_NOTIFY_FALLBACK_MS
    );
  }

  /**
   * Flush pending chunk-level streaming subscribers immediately. Used when a
   * completion or state transition should show the latest accumulated stream
   * without waiting for the next frame.
   */
  flushStreamingChanges(): void {
    if (!this.pendingStreamingNotify) return;
    this.clearStreamingNotifySchedule();
    this.flushStreamingNotify();
  }

  private readonly flushStreamingNotify = (): void => {
    this.streamingNotifyTimer = null;
    if (!this.pendingStreamingNotify) return;
    this.pendingStreamingNotify = false;
    this.emitMessageThreadUpdated(MessageThreadUpdateGranularity.Streaming);
  };

  private clearStreamingNotifySchedule(): void {
    dequeueFrameFlush(this.flushStreamingNotify);
    if (this.streamingNotifyTimer !== null) {
      clearTimeout(this.streamingNotifyTimer);
      this.streamingNotifyTimer = null;
    }
  }

  private emitStateEvent(event: SessionStateEvent): void {
    if (event === SessionStateEvent.MessageThreadUpdated) {
      this.emitMessageThreadUpdated(MessageThreadUpdateGranularity.Coarse);
      return;
    }
    this.onStateEvent?.(event, { sessionId: this.sessionId });
  }

  private emitMessageThreadUpdated(
    granularity: MessageThreadUpdateGranularity
  ): void {
    this.onStateEvent?.(SessionStateEvent.MessageThreadUpdated, {
      granularity,
      sessionId: this.sessionId,
    });
  }

  /**
   * Set the session messages (clears existing messages first), together with
   * the display boundary they were read under when their source states one:
   * subscribers are then told once, of rows pruned by their own boundary.
   * Note: sessionId is immutable and cannot be changed.
   */
  setSession(
    sessionId: string,
    session: Session,
    {
      keepLiveTurn = false,
      hiddenThroughMessageId,
    }: { keepLiveTurn?: boolean; hiddenThroughMessageId?: string | null } = {}
  ): void {
    // Validate that we're not trying to change the session ID
    if (sessionId !== this.sessionId) {
      throw new MetaError(
        'Cannot change session ID. Create a new SessionStore instead.',
        { oldSessionId: this.sessionId, sessionId }
      );
    }

    if (!keepLiveTurn) {
      this.settledHydrationFloorMessageId = getSettledHydrationFloorMessageId(
        session.messages
      );
    }
    this.messages.clear();
    this.messageOrder = [];

    // Full-load callers canonicalize once before deriving any related state.
    session.messages.forEach((msg) => {
      this.storeMessage({ ...msg });
      this.messageOrder.push(msg.id);
    });
    this.recomputeLastConversationMessageId();
    if (hiddenThroughMessageId !== undefined) {
      this.uiRenderCutoffMessageId = hiddenThroughMessageId;
    }
    this.pruneMessagesBeforeCutoff();

    this.messagesVersion++;
    this.notify(SessionStateEvent.MessageThreadUpdated);
  }

  /**
   * Add a message to the session in canonical `seq` order.
   * Seq-less rows (legacy history, unconfirmed optimistic rows) keep their
   * arrival position; persisted rows slot by the seq the daemon stamped.
   */
  addMessage(
    message: FactoryDroidMessage,
    options?: { silent?: boolean }
  ): void {
    if (!this.sessionId) {
      throw new SessionNotInitializedError();
    }
    const storedMessage = this.normalizeConversationParent(message);
    // messages and messageOrder hold the same id set, so Map.has replaces the
    // old O(n) messageOrder.includes scan on every add.
    const alreadyStored = this.messages.has(storedMessage.id);
    this.storeMessage(storedMessage);

    if (alreadyStored) {
      logInfo(
        '[Daemon] Received addMessage request for message that already exists in store',
        {
          messageId: storedMessage.id,
          role: storedMessage.role,
        }
      );
    } else {
      this.insertMessageBySeq(storedMessage);

      if (!isTranscriptSidebandMessage(storedMessage)) {
        if (this.messageOrder.at(-1) === storedMessage.id) {
          this.lastConversationMessageId = storedMessage.id;
        } else {
          // A late-delivered row slotted mid-transcript must not become the
          // ancestry tip for future parent stamping.
          this.recomputeLastConversationMessageId();
        }
      }
      this.pruneMessagesBeforeCutoff();
    }

    if (options?.silent) {
      this.hasPendingSilentMessageChanges = true;
    } else {
      this.messagesVersion++;
      this.notify(SessionStateEvent.MessageThreadUpdated);
    }
  }

  /** The only write to `messages`: each write replaces the stored object. */
  private storeMessage(message: FactoryDroidMessage): void {
    this.messages.set(message.id, freezeMessage(message));
  }

  private normalizeConversationParent(
    message: FactoryDroidMessage
  ): FactoryDroidMessage {
    const storedMessage = { ...message };
    if (isTranscriptSidebandMessage(storedMessage) || !storedMessage.parentId) {
      return storedMessage;
    }

    const visited = new Set<string>();
    let parentId: string | undefined = storedMessage.parentId;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = this.messages.get(parentId);
      if (!parent) {
        break;
      }
      if (!isTranscriptSidebandMessage(parent)) {
        storedMessage.parentId = parent.id;
        return storedMessage;
      }
      parentId = parent.parentId;
    }

    if (this.messages.get(storedMessage.parentId)?.id) {
      storedMessage.parentId = this.lastConversationMessageId;
    }
    return storedMessage;
  }

  private recomputeLastConversationMessageId(): void {
    this.lastConversationMessageId = undefined;
    for (let index = this.messageOrder.length - 1; index >= 0; index--) {
      const id = this.messageOrder[index];
      if (!id) continue;
      const message = this.messages.get(id);
      if (message && !isTranscriptSidebandMessage(message)) {
        this.lastConversationMessageId = id;
        return;
      }
    }
  }

  private insertMessageBySeq(message: FactoryDroidMessage): void {
    let index = this.messageOrder.length;
    if (message.seq !== undefined) {
      const messageSeq = message.seq;
      // Walk back over rows carrying a larger seq. Seq-less rows are floors:
      // legacy hydrated rows precede every seq'd row, and unconfirmed rows
      // keep their arrival position at the tail.
      while (index > 0) {
        const candidate = this.messages.get(this.messageOrder[index - 1]!);
        if (!candidate) {
          break;
        }
        if (candidate.seq === undefined) {
          const largerSeqPrecedesFloor = this.messageOrder
            .slice(0, index - 1)
            .some((messageId) => {
              const precedingMessage = this.messages.get(messageId);
              return (
                precedingMessage?.seq !== undefined &&
                precedingMessage.seq > messageSeq
              );
            });
          if (largerSeqPrecedesFloor) {
            this.messageOrder.push(message.id);
            this.messageOrder = sortMessagesBySeq(
              this.messageOrder
                .map((messageId) => this.messages.get(messageId))
                .filter(
                  (storedMessage): storedMessage is FactoryDroidMessage =>
                    storedMessage !== undefined
                )
            ).map((storedMessage) => storedMessage.id);
            return;
          }
          break;
        }
        if (candidate.seq <= messageSeq) {
          break;
        }
        index--;
      }
    }
    this.messageOrder.splice(index, 0, message.id);
  }

  /**
   * Update an existing message
   */
  updateMessage(
    messageId: string,
    updates: Partial<FactoryDroidMessage>,
    options?: { silent?: boolean; coalesce?: boolean }
  ): void {
    const existing = this.messages.get(messageId);
    if (existing) {
      const updatedMessage = {
        ...existing,
        ...updates,
      };
      this.storeMessage(updatedMessage);
      let movedBySequence = false;
      if (existing.seq === undefined && updatedMessage.seq !== undefined) {
        // An unconfirmed row just got its persisted seq: re-slot it so a
        // confirmation that lands after later rows cannot leave it stranded.
        const currentIndex = this.messageOrder.indexOf(messageId);
        if (currentIndex !== -1) {
          this.messageOrder.splice(currentIndex, 1);
          this.insertMessageBySeq(updatedMessage);
          movedBySequence = true;
        }
      }
      if (
        movedBySequence ||
        isTranscriptSidebandMessage(existing) !==
          isTranscriptSidebandMessage(updatedMessage)
      ) {
        this.recomputeLastConversationMessageId();
      }
      if (movedBySequence) {
        this.pruneMessagesBeforeCutoff();
      }
      if (options?.silent) {
        this.hasPendingSilentMessageChanges = true;
      } else {
        this.messagesVersion++;
        if (options?.coalesce) {
          this.notifyCoalesced(SessionStateEvent.MessageThreadUpdated);
        } else {
          this.notify(SessionStateEvent.MessageThreadUpdated);
        }
      }
    }
  }

  /**
   * All messages in transcript order. Stored messages are never mutated:
   * every write replaces the stored object, so readers get the stored objects
   * themselves and an unchanged message keeps its identity across reads.
   * A raw read: under a cutoff it holds the hidden anchor and the TodoWrite
   * exchange kept before it, which display reads leave out.
   */
  getMessages(): FactoryDroidMessage[] {
    const messages: FactoryDroidMessage[] = [];
    for (const id of this.messageOrder) {
      const message = this.messages.get(id);
      if (message) messages.push(message);
    }
    return messages;
  }

  truncateMessages(maxMessages: number): void {
    if (maxMessages < 0) {
      throw new MetaError('Cannot truncate messages to a negative count', {
        count: maxMessages,
        sessionId: this.sessionId,
      });
    }

    if (this.messageOrder.length <= maxMessages) {
      return;
    }

    // Retain the last maxMessages message IDs and remove the rest
    const retainedIds =
      maxMessages === 0
        ? new Set<string>()
        : new Set(this.messageOrder.slice(-maxMessages));
    this.messageOrder = this.messageOrder.filter((id) => retainedIds.has(id));

    for (const messageId of this.messages.keys()) {
      if (!retainedIds.has(messageId)) {
        this.messages.delete(messageId);
      }
    }
    this.recomputeLastConversationMessageId();

    this.messagesVersion++;
    this.notify(SessionStateEvent.MessageThreadUpdated);
  }

  /**
   * Get all messages in the store's canonical transcript chronology.
   * Parent-chain reconstruction cannot represent parentless sideband rows.
   */
  getOrderedMessages(): FactoryDroidMessage[] {
    return this.getMessages();
  }

  /**
   * The stored message with this ID, as `getMessages` returns it: the stored
   * object itself, so change it through `updateMessage`, never in place.
   */
  getMessage(messageId: string): FactoryDroidMessage | undefined {
    return this.messages.get(messageId);
  }

  /**
   * Get the current session ID (immutable after construction)
   */
  getSessionId(): string {
    return this.sessionId;
  }

  /**
   * Get the current session as a Session object
   */
  getSession(): Session | null {
    if (!this.sessionId) {
      return null;
    }

    return {
      messages: this.getMessages(),
    };
  }

  /**
   * Set metadata for the session
   */
  setMetadata(key: string, value: unknown): void {
    this.sessionMetadata.set(key, value);
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  /**
   * Get metadata for the session
   */
  getMetadata(key: string): unknown {
    return this.sessionMetadata.get(key);
  }

  /**
   * Get all metadata
   */
  getAllMetadata(): Record<string, unknown> {
    const metadata: Record<string, unknown> = {};
    this.sessionMetadata.forEach((value, key) => {
      metadata[key] = value;
    });
    return metadata;
  }

  /**
   * Get message count
   */
  getMessageCount(): number {
    return this.messages.size;
  }

  /**
   * Get last message
   */
  getLastMessage(): FactoryDroidMessage | undefined {
    if (this.messageOrder.length === 0) {
      return undefined;
    }
    const lastMessageId = this.messageOrder[this.messageOrder.length - 1];
    if (lastMessageId === undefined) return undefined;
    return this.messages.get(lastMessageId);
  }

  /**
   * Get the latest message that participates in conversation ancestry.
   * Transcript-only receipts and hooks never become parents of future turns.
   */
  getLastConversationMessage(): FactoryDroidMessage | undefined {
    const lastMessageId = this.lastConversationMessageId;
    if (!lastMessageId) {
      return undefined;
    }
    return this.messages.get(lastMessageId);
  }

  getRecentMessages(maxMessages: number): FactoryDroidMessage[] {
    if (maxMessages <= 0) return [];
    return this.messageOrder
      .slice(-maxMessages)
      .map((messageId) => this.messages.get(messageId))
      .filter(
        (message): message is FactoryDroidMessage => message !== undefined
      );
  }

  /**
   * Messages from newest to oldest, so a caller that stops early doesn't pay
   * for the whole history on every store change.
   */
  *iterateMessagesNewestFirst(): Generator<Readonly<FactoryDroidMessage>> {
    for (let index = this.messageOrder.length - 1; index >= 0; index -= 1) {
      const messageId = this.messageOrder[index];
      const message =
        messageId === undefined ? undefined : this.messages.get(messageId);
      if (message) yield message;
    }
  }

  /**
   * Get messages by role
   */
  getMessagesByRole(
    role: MessageRole.User | MessageRole.Assistant | MessageRole.Tool
  ): FactoryDroidMessage[] {
    return this.messageOrder
      .map((id) => this.messages.get(id))
      .filter(
        (msg): msg is FactoryDroidMessage =>
          msg !== undefined && msg.role === role
      );
  }

  /**
   * Remove a message by ID
   */
  removeMessage(messageId: string): void {
    const existed = this.messages.delete(messageId);
    if (existed) {
      this.messageOrder = this.messageOrder.filter((id) => id !== messageId);
      if (messageId === this.lastConversationMessageId) {
        this.recomputeLastConversationMessageId();
      }
      this.messagesVersion++;
      this.notify(SessionStateEvent.MessageThreadUpdated);
    }
  }

  /**
   * Set the title. Omitting `updateType` records it as unknown, as for a
   * title read from a loaded session.
   */
  setTitle(
    title: string,
    updateType: SessionTitleUpdateType | null = null
  ): void {
    this.title = title;
    this.titleUpdateType = updateType;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  /**
   * Get the title
   */
  getTitle(): string | null {
    return this.title;
  }

  /**
   * How the latest live title update was made, so a consumer can tell the
   * first-message placeholder from the generated title. Null for titles read
   * from a loaded session or sent by a CLI that predates the field.
   */
  getTitleUpdateType(): SessionTitleUpdateType | null {
    return this.titleUpdateType;
  }

  /**
   * Set the model ID
   */
  setModelId(modelId: string | null): void {
    this.modelId = modelId;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /**
   * Get the model ID
   */
  getModelId(): string | null {
    return this.modelId;
  }

  /**
   * Set the reasoning effort
   */
  setReasoningEffort(reasoningEffort: string | null): void {
    this.reasoningEffort = reasoningEffort;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /**
   * Get the reasoning effort
   */
  getReasoningEffort(): string | null {
    return this.reasoningEffort;
  }

  setRoutedModelId(routedModelId: string | null): void {
    this.routedModelId = routedModelId;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getRoutedModelId(): string | null {
    return this.routedModelId;
  }

  setRoutedReasoningEffort(
    routedReasoningEffort: ReasoningEffort | null
  ): void {
    this.routedReasoningEffort = routedReasoningEffort;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getRoutedReasoningEffort(): ReasoningEffort | null {
    return this.routedReasoningEffort;
  }

  /**
   * Set the interaction mode
   */
  setInteractionMode(interactionMode: DroidInteractionMode | null): void {
    this.interactionMode = interactionMode;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /**
   * Get the interaction mode
   */
  getInteractionMode(): DroidInteractionMode | null {
    return this.interactionMode;
  }

  /**
   * Set the autonomy level
   */
  setAutonomyLevel(autonomyLevel: AutonomyLevel | null): void {
    this.autonomyLevel = autonomyLevel;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /**
   * Get the autonomy level
   */
  getAutonomyLevel(): AutonomyLevel | null {
    return this.autonomyLevel;
  }

  /**
   * Set the sandbox status (present only when sandboxing is enabled)
   */
  setSandbox(sandbox: SandboxStatus | null): void {
    this.sandbox = sandbox;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /**
   * Get the sandbox status
   */
  getSandbox(): SandboxStatus | null {
    return this.sandbox;
  }

  /**
   * Set the spec mode model ID
   */
  setSpecModeModelId(specModeModelId: string | null): void {
    this.specModeModelId = specModeModelId;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /**
   * Get the spec mode model ID
   */
  getSpecModeModelId(): string | null {
    return this.specModeModelId;
  }

  /**
   * Set the spec mode reasoning effort
   */
  setSpecModeReasoningEffort(specModeReasoningEffort: string | null): void {
    this.specModeReasoningEffort = specModeReasoningEffort;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /**
   * Get the spec mode reasoning effort
   */
  getSpecModeReasoningEffort(): string | null {
    return this.specModeReasoningEffort;
  }

  setMissionSettings(missionSettings: MissionModelSettings | null): void {
    this.missionSettings = missionSettings;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getMissionSettings(): MissionModelSettings | null {
    return this.missionSettings;
  }

  setCompactionThresholdCheckEnabled(enabled: boolean | null): void {
    this.compactionThresholdCheckEnabled = enabled;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getCompactionThresholdCheckEnabled(): boolean | null {
    return this.compactionThresholdCheckEnabled;
  }

  setFusion(fusion: boolean | undefined): void {
    // Every settings notification re-sends fusion, so an unchanged value must
    // not wake settings listeners.
    if (this.fusion === fusion) {
      return;
    }
    this.fusion = fusion;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getFusion(): boolean | undefined {
    return this.fusion;
  }

  /** Older CLIs report activation without a directory. */
  setMigrationActive(active: boolean, directory?: string): void {
    this.migrationActive = active;
    this.migrationDirectory = active ? (directory ?? null) : null;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getMigrationActive(): boolean {
    return this.migrationActive;
  }

  getMigrationDirectory(): string | null {
    return this.migrationDirectory;
  }

  /** The local shared folder of the workstream this session orchestrates. */
  setSharedFolderPath(folderPath: string | null): void {
    this.sharedFolderPath = folderPath;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getSharedFolderPath(): string | null {
    return this.sharedFolderPath;
  }

  /** Whether the daemon reported that the session's contents sync to the cloud. */
  setContentsCloudSync(value: boolean): void {
    this.contentsCloudSync = value;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getContentsCloudSync(): boolean {
    return this.contentsCloudSync;
  }

  setHasPendingStandardRestore(value: boolean): void {
    this.hasPendingStandardRestore = value;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getHasPendingStandardRestore(): boolean {
    return this.hasPendingStandardRestore;
  }

  setCwd(cwd: string | null): void {
    this.cwd = cwd;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  getCwd(): string | null {
    return this.cwd;
  }

  setDecompSessionType(type: DecompSessionType): void {
    this.decompSessionType = type;
  }

  getDecompSessionType(): DecompSessionType | null {
    return this.decompSessionType;
  }

  setCallingSessionId(id: string): void {
    this.callingSessionId = id;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  getCallingSessionId(): string | null {
    return this.callingSessionId;
  }

  setTags(tags: SessionTag[] | null): void {
    this.tags = tags;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  getTags(): SessionTag[] | null {
    return this.tags;
  }

  setArtifacts(artifacts: SessionArtifact[] | null): void {
    this.artifacts = artifacts;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /** Artifacts the session created through integrations (PRs, issues, pages). */
  getArtifacts(): SessionArtifact[] | null {
    return this.artifacts;
  }

  setCallingToolUseId(id: string): void {
    this.callingToolUseId = id;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  getCallingToolUseId(): string | null {
    return this.callingToolUseId;
  }

  setAgentTurnCompletionReason(
    reason: AgentTurnCompletionReason,
    usageLimit?: AgentTurnUsageLimit
  ): void {
    this.agentTurnCompletionRevision += 1;
    this.applyAgentTurnCompletion({ reason, usageLimit });
  }

  /**
   * A new turn clears the previous ending and invalidates an in-flight
   * snapshot even if the client held no ending yet.
   */
  clearAgentTurnCompletionReason(): void {
    this.agentTurnCompletionRevision += 1;
    this.applyAgentTurnCompletion(null);
  }

  getAgentTurnCompletionRevision(): number {
    return this.agentTurnCompletionRevision;
  }

  hydrateAgentTurnOutcome(
    outcome: AgentTurnCompletion | null,
    liveRevision: number
  ): void {
    if (this.agentTurnCompletionRevision === liveRevision) {
      this.applyAgentTurnCompletion(outcome);
    }
  }

  private applyAgentTurnCompletion(
    completion: AgentTurnCompletion | null
  ): void {
    if (completion === null && this.agentTurnCompletion === null) {
      return;
    }
    this.agentTurnCompletion = completion && {
      reason: completion.reason,
      usageLimit:
        completion.reason === AgentTurnCompletionReason.ModelUsageExhausted
          ? completion.usageLimit
          : undefined,
    };
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  getAgentTurnCompletionReason(): AgentTurnCompletionReason | null {
    return this.agentTurnCompletion?.reason ?? null;
  }

  getAgentTurnUsageLimit(): AgentTurnUsageLimit | null {
    return this.agentTurnCompletion?.usageLimit ?? null;
  }

  setLlmRetryStatus(status: LlmRetryInfo): void {
    this.llmRetryStatus = status;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  clearLlmRetryStatus(): void {
    if (this.llmRetryStatus === null) {
      return;
    }
    this.llmRetryStatus = null;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  getLlmRetryStatus(): LlmRetryInfo | null {
    return this.llmRetryStatus;
  }

  setBackgroundProcesses(
    snapshot: SessionBackgroundProcessesSnapshot | null
  ): void {
    // A clear still counts as an update, so a load in flight drops the
    // snapshot it captured before the clear.
    this.backgroundProcessesRevision += 1;
    if (snapshot === null && this.backgroundProcesses === null) {
      return;
    }
    this.backgroundProcesses = snapshot
      ? { ...snapshot, receivedAtMs: Date.now() }
      : null;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  getBackgroundProcesses(): SessionBackgroundProcessesState | null {
    return this.backgroundProcesses;
  }

  /** Bumped on every update, so a load can tell a newer one arrived. */
  getBackgroundProcessesRevision(): number {
    return this.backgroundProcessesRevision;
  }

  setQueueSnapshot(snapshot: QueuedMessageSnapshotItem[] | null): void {
    // A clear still counts as an update, so a load in flight drops the
    // snapshot it captured before the clear.
    this.queueSnapshotRevision += 1;
    if (snapshot === null && this.queueSnapshot === null) {
      return;
    }
    this.queueSnapshot = snapshot
      ? { messages: snapshot, receivedAtMs: Date.now() }
      : null;
    this.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  getQueueSnapshot(): SessionQueueSnapshotState | null {
    return this.queueSnapshot;
  }

  /** Bumped on every update, so a load can tell a newer one arrived. */
  getQueueSnapshotRevision(): number {
    return this.queueSnapshotRevision;
  }

  setAttentionRequests(requests: readonly AttentionRequest[]): void {
    this.attentionRequestsRevision += 1;
    if (requests.length === 0 && this.attentionRequests.length === 0) {
      return;
    }
    this.attentionRequests =
      requests.length === 0 ? NO_ATTENTION_REQUESTS : requests;
    this.notify(SessionStateEvent.AttentionRequestsUpdated);
  }

  getAttentionRequests(): readonly AttentionRequest[] {
    return this.attentionRequests;
  }

  /** Bumped on every update, so a load can tell a newer one arrived. */
  getAttentionRequestsRevision(): number {
    return this.attentionRequestsRevision;
  }

  /** The reactions on `messageId`, in the order they were added. */
  getMessageReactions(messageId: string): readonly MessageReaction[] {
    return this.messageReactions.get(messageId) ?? NO_MESSAGE_REACTIONS;
  }

  /** Bumped on every update, so a load can tell which messages changed since. */
  getMessageReactionsRevision(): number {
    return this.messageReactionsRevision;
  }

  /** Replace one message's reactions with the list its runner reported. */
  setMessageReactionsForMessage(
    messageId: string,
    reactions: readonly MessageReaction[]
  ): void {
    this.messageReactionsRevision += 1;
    this.messageReactionsChangedAt.set(
      messageId,
      this.messageReactionsRevision
    );
    if (reactions.length > 0) {
      this.messageReactions.set(messageId, reactions);
    } else {
      this.messageReactions.delete(messageId);
    }
    this.notify(SessionStateEvent.MessageReactionsUpdated);
  }

  /**
   * Take every message's reactions from a load's snapshot, except messages
   * whose reactions changed after `revisionBeforeLoad`: those updates are
   * newer than what the snapshot captured.
   */
  applyLoadedMessageReactions(
    reactions: readonly MessageReaction[],
    revisionBeforeLoad: number
  ): void {
    const loaded = new Map<string, MessageReaction[]>();
    for (const reaction of reactions) {
      const list = loaded.get(reaction.messageId);
      if (list) list.push(reaction);
      else loaded.set(reaction.messageId, [reaction]);
    }
    const isNewer = (messageId: string) =>
      (this.messageReactionsChangedAt.get(messageId) ?? 0) > revisionBeforeLoad;
    const next = new Map<string, readonly MessageReaction[]>();
    for (const [messageId, list] of loaded) {
      if (!isNewer(messageId)) next.set(messageId, list);
    }
    for (const [messageId, list] of this.messageReactions) {
      if (isNewer(messageId)) next.set(messageId, list);
    }
    this.messageReactions = next;
    this.notify(SessionStateEvent.MessageReactionsUpdated);
  }

  setLoopState(loopState: LoopState | null): void {
    this.loopState = loopState;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  getLoopState(): LoopState | null {
    return this.loopState;
  }

  /**
   * Get the available models
   */
  getAvailableModels(): AvailableModelConfig[] | null {
    return this.availableModels;
  }

  /**
   * Set the available models
   */
  setAvailableModels(models: AvailableModelConfig[]): void {
    this.availableModelsRevision += 1;
    this.availableModels = models;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /** Bumped on every update, so a load can tell a newer list arrived. */
  getAvailableModelsRevision(): number {
    return this.availableModelsRevision;
  }

  /**
   * Reapplies the list a state reset cleared. Not an update: the revision
   * stays, so a load still applies its own list unless a push superseded it.
   */
  restoreAvailableModels(models: AvailableModelConfig[]): void {
    this.availableModels = models;
    this.notify(SessionStateEvent.SettingsUpdated);
  }

  /**
   * Get the machine ID for this session.
   * May be empty string for optimistic sessions before the machine is created.
   */
  getMachineId(): string {
    return this.machineId;
  }

  /**
   * Set the machine ID for this session
   */
  setMachineId(machineId: string): void {
    this.machineId = machineId;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  /**
   * Clear all mutable session data (messages, terminals, metadata).
   * Preserves immutable sessionId and machineId.
   * Also clears settings like modelId, reasoningEffort, autonomy settings,
   * specMode settings, mission settings, and cwd. `keepLiveTurn` keeps the
   * running turn's retry status, tool progress and tool phases, which no
   * message page carries.
   */
  clearMessages({
    keepLiveTurn = false,
  }: { keepLiveTurn?: boolean } = {}): void {
    this.clearStreamingNotifySchedule();
    this.pendingStreamingNotify = false;
    this.clearCoalescedNotifySchedule();
    this.pendingCoalescedEvents.clear();
    if (!keepLiveTurn) {
      this.pendingToolProgressNotifyIds.clear();
      this.settledHydrationFloorMessageId = undefined;
    } else if (this.pendingToolProgressNotifyIds.size > 0) {
      this.scheduleCoalescedNotify();
    }
    this.messages.clear();
    this.messageOrder = [];
    this.lastConversationMessageId = undefined;
    this.messagesVersion++;
    this.sessionMetadata.clear();
    this.terminals.clear();
    this.activeTerminalId = null;
    this.modelId = null;
    this.reasoningEffort = null;
    this.routedModelId = null;
    this.routedReasoningEffort = null;
    this.interactionMode = null;
    this.autonomyLevel = null;
    this.specModeModelId = null;
    this.specModeReasoningEffort = null;
    this.missionSettings = null;
    this.compactionThresholdCheckEnabled = null;
    this.fusion = undefined;
    this.migrationActive = false;
    this.migrationDirectory = null;
    this.sharedFolderPath = null;
    this.contentsCloudSync = false;
    this.hasPendingStandardRestore = false;
    this.cwd = null;
    this.availableModels = null;
    if (!keepLiveTurn) {
      this.clearLlmRetryStatus();
      this.clearAllToolProgress();
      this.toolExecutionPhases.clear();
    }
    this.notify(SessionStateEvent.MessageThreadUpdated);
  }

  // ============ Terminal Management Methods ============

  /**
   * Set the active terminal ID
   */
  setActiveTerminalId(terminalId: string | null): void {
    this.activeTerminalId = terminalId;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  /**
   * Get the active terminal ID
   */
  getActiveTerminalId(): string | null {
    return this.activeTerminalId;
  }

  /**
   * Add or update a terminal in the session
   */
  addTerminal(terminal: TerminalMetadata): void {
    if (!this.sessionId) {
      throw new SessionNotInitializedError();
    }
    this.terminals.set(terminal.id, { ...terminal });
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  /**
   * Update terminal metadata (dimensions, content, status, etc.)
   */
  updateTerminal(terminalId: string, updates: Partial<TerminalMetadata>): void {
    const existing = this.terminals.get(terminalId);
    if (existing) {
      this.terminals.set(terminalId, {
        ...existing,
        ...updates,
      });
      this.notify(SessionStateEvent.SessionMetadataUpdated);
    }
  }

  /**
   * Get a specific terminal by ID
   */
  getTerminal(terminalId: string): TerminalMetadata | undefined {
    const terminal = this.terminals.get(terminalId);
    return terminal ? { ...terminal } : undefined;
  }

  /**
   * Get all terminals (returns a copy)
   */
  getTerminals(): Map<string, TerminalMetadata> {
    return new Map(this.terminals);
  }

  /**
   * Remove a terminal by ID
   */
  removeTerminal(terminalId: string): void {
    const existed = this.terminals.delete(terminalId);
    if (existed) {
      this.notify(SessionStateEvent.SessionMetadataUpdated);
    }
  }

  /**
   * Whether a load has yet to list the terminals the daemon kept running, so
   * `getTerminals` may be missing some of them although the session shows as
   * loaded.
   */
  isRestoringTerminals(): boolean {
    return this.restoringTerminals;
  }

  setRestoringTerminals(restoring: boolean): void {
    if (this.restoringTerminals === restoring) return;
    this.restoringTerminals = restoring;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  // ============ Terminal Serialization Methods ============

  /**
   * Store serialized terminal state (called on unmount)
   */
  storeTerminalSerializedState(
    terminalId: string,
    state: {
      serialized: string;
      cols: number;
      rows: number;
      timestamp: number;
      cursorHidden?: boolean;
    }
  ): void {
    const terminal = this.terminals.get(terminalId);
    if (terminal) {
      this.terminals.set(terminalId, {
        ...terminal,
        serializedState: state,
        // Clear buffered data when storing new serialized state
        // The buffered data is now included in the serialized state
        bufferedData: undefined,
      });
      this.notify(SessionStateEvent.SessionMetadataUpdated);
    }
  }

  /**
   * Get serialized terminal state
   */
  getTerminalSerializedState(
    terminalId: string
  ):
    | { serialized: string; cols: number; rows: number; timestamp: number }
    | undefined {
    return this.terminals.get(terminalId)?.serializedState;
  }

  /**
   * Append data to terminal buffer (called for DATA notifications while unmounted)
   */
  appendTerminalBufferedData(terminalId: string, data: string): void {
    const terminal = this.terminals.get(terminalId);
    if (terminal) {
      this.terminals.set(terminalId, {
        ...terminal,
        bufferedData: (terminal.bufferedData || '') + data,
      });
      this.notify(SessionStateEvent.SessionMetadataUpdated);
    }
  }

  /**
   * Get buffered data for terminal
   */
  getTerminalBufferedData(terminalId: string): string | undefined {
    return this.terminals.get(terminalId)?.bufferedData;
  }

  /**
   * Clear only buffered data for terminal (called after flushing)
   */
  clearTerminalBufferedData(terminalId: string): void {
    const terminal = this.terminals.get(terminalId);
    if (terminal) {
      this.terminals.set(terminalId, {
        ...terminal,
        bufferedData: undefined,
      });
      this.notify(SessionStateEvent.SessionMetadataUpdated);
    }
  }

  /**
   * Clear serialized state and buffered data (called after restoration)
   */
  clearTerminalRestorationState(terminalId: string): void {
    const terminal = this.terminals.get(terminalId);
    if (terminal) {
      this.terminals.set(terminalId, {
        ...terminal,
        serializedState: undefined,
        bufferedData: undefined,
      });
      this.notify(SessionStateEvent.SessionMetadataUpdated);
    }
  }

  /**
   * Get MCP server status info
   */
  getMcpServers(): McpServerStatusInfo[] {
    return this.mcpServers;
  }

  /**
   * Set MCP server status info
   */
  setMcpServers(servers: McpServerStatusInfo[]): void {
    this.mcpServers = servers;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  /**
   * Get MCP status
   */
  getMcpStatus(): McpStatus {
    return this.mcpStatus;
  }

  /**
   * Set MCP status
   */
  setMcpStatus(status: McpStatus): void {
    this.mcpStatus = status;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  /**
   * Get token usage
   */
  getTokenUsage(): TokenUsage | null {
    return this.tokenUsage;
  }

  /**
   * Session usage rolled up with every subagent session it spawned. Subagent
   * spend is billed to the parent, so cost readouts must use this. Falls back
   * to the session's own usage when the daemon did not report a rollup.
   */
  getInclusiveTokenUsage(): TokenUsage | null {
    return this.inclusiveTokenUsage ?? this.tokenUsage;
  }

  getLastCallTokenUsage(): NonNullable<
    SessionTokenUsageChangedNotification['lastCallTokenUsage']
  > | null {
    return this.lastCallTokenUsage;
  }

  /**
   * Share of the context window the last call filled (0-1). Meters read it
   * when the last call's token counts arrived hidden as zeros.
   */
  getContextUsageRatio(): number | null {
    return this.contextUsageRatio;
  }

  /**
   * Set token usage. `inclusiveTokenUsage` carries the same figure rolled up
   * with the session's subagents; omit it when the daemon did not report one.
   */
  setTokenUsage(
    tokenUsage: TokenUsage,
    inclusiveTokenUsage?: TokenUsage
  ): void {
    this.tokenUsage = tokenUsage;
    this.inclusiveTokenUsage = inclusiveTokenUsage ?? null;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  setLastCallTokenUsage(
    tokenUsage: NonNullable<
      SessionTokenUsageChangedNotification['lastCallTokenUsage']
    > | null,
    contextUsageRatio: number | null = null
  ): void {
    this.lastCallTokenUsage = tokenUsage;
    this.contextUsageRatio = contextUsageRatio;
    this.notify(SessionStateEvent.SessionMetadataUpdated);
  }

  setToolExecutionPhase(
    toolUseId: string,
    phase: ToolExecutionLifecyclePhase,
    options: { notify?: boolean } = {}
  ): void {
    const current = this.toolExecutionPhases.get(toolUseId);
    const next = mergeToolExecutionLifecyclePhase(current, phase);
    if (current === next || next === undefined) {
      return;
    }
    this.toolExecutionPhases.set(toolUseId, next);
    if (options.notify !== false) {
      this.notify(SessionStateEvent.MessageThreadUpdated);
      this.onToolProgressUpdate?.(this.sessionId, toolUseId);
    }
  }

  getToolExecutionPhase(
    toolUseId: string
  ): ToolExecutionLifecyclePhase | undefined {
    return this.toolExecutionPhases.get(toolUseId);
  }

  // ============ Tool Progress Methods (IToolProgressStore) ============

  addUpdate({ toolUseId, update }: AddToolExecutionUpdateParams): void {
    const existing =
      this.toolProgressUpdates.get(toolUseId) ||
      SessionStore.EMPTY_TOOL_UPDATES;

    const lastUpdate = existing[existing.length - 1];
    if (lastUpdate && areToolStreamingUpdatesEqual(lastUpdate, update)) {
      return;
    }

    this.toolProgressUpdates.set(toolUseId, [...existing, update]);
    this.toolProgressVersion++;

    // Coalesced: subagents and streaming tools (Task, Execute) can emit
    // progress at high frequency, and message-level subscribers of the
    // scoped notifier re-render entire messages per callback, so both the
    // state event and the scoped per-tool notification flush on the shared
    // coalesced schedule.
    this.notifyCoalesced(SessionStateEvent.MessageThreadUpdated);
    if (this.onToolProgressUpdate) {
      this.pendingToolProgressNotifyIds.add(toolUseId);
      this.scheduleCoalescedNotify();
    }

    const existingTimer = this.toolProgressCleanupTimers.get(toolUseId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.toolProgressCleanupTimers.delete(toolUseId);
    }
  }

  getUpdates(toolUseId: string): ToolStreamingUpdate[] {
    return (
      this.toolProgressUpdates.get(toolUseId) || SessionStore.EMPTY_TOOL_UPDATES
    );
  }

  getAllUpdates(): ToolStreamingUpdate[] {
    return [...this.toolProgressUpdates.values()]
      .flat()
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  }

  hasUpdates(toolUseId: string): boolean {
    const updates = this.toolProgressUpdates.get(toolUseId);
    return updates !== undefined && updates.length > 0;
  }

  hasToolProgressUpdates(): boolean {
    return this.toolProgressUpdates.size > 0;
  }

  markToolCompleted(toolUseId: string): void {
    const existingTimer = this.toolProgressCleanupTimers.get(toolUseId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      this.clearToolProgress(toolUseId);
      this.toolProgressCleanupTimers.delete(toolUseId);
      logInfo('[Daemon] Cleaned up completed tool progress', {
        sessionId: this.sessionId,
        toolUseId,
      });
    }, SessionStore.TOOL_PROGRESS_CLEANUP_DELAY_MS);

    this.toolProgressCleanupTimers.set(toolUseId, timer);
  }

  // ============ Hook Execution Methods ============

  addHookExecution(
    hookId: string,
    data: Omit<HookExecutionData, 'createdAt'>,
    options?: { notify?: boolean }
  ): void {
    this.hookExecutions.set(hookId, { ...data, createdAt: Date.now() });
    if (options?.notify !== false) {
      this.notify(SessionStateEvent.MessageThreadUpdated);
    }
  }

  updateHookExecution(
    hookId: string,
    update: Pick<HookExecutionData, 'hookPreventedAction' | 'hookResults'> & {
      hookStatus: 'completed' | 'error';
    },
    options?: { notify?: boolean }
  ): boolean {
    const existing = this.hookExecutions.get(hookId);
    if (existing) {
      existing.hookStatus = update.hookStatus;
      existing.hookPreventedAction = update.hookPreventedAction;
      existing.hookResults = update.hookResults;
      if (options?.notify !== false) {
        this.notify(SessionStateEvent.MessageThreadUpdated);
      }
      return true;
    }
    logWarn('[Daemon] Hook completion for unknown hook execution', {
      sessionId: this.sessionId,
      value: hookId,
      state: update.hookStatus,
    });
    return false;
  }

  getHookExecutions(): HookExecutionData[] {
    return [...this.hookExecutions.values()];
  }

  /**
   * Terminalizes executing hook rows whose lease has expired. Hooks enforce
   * per-command timeouts, so an entry still `executing` past its lease means
   * the COMPLETED notification was lost; left alone it pins the transcript's
   * static/dynamic boundary forever (CLI-1124).
   */
  reconcileStaleHookExecutions(now: number = Date.now()): string[] {
    const healedIds: string[] = [];
    for (const [hookId, execution] of this.hookExecutions) {
      if (execution.hookStatus !== 'executing') {
        continue;
      }
      const timeoutSeconds = Math.max(
        60,
        ...(execution.hookCommands ?? []).map((cmd) => cmd.timeout ?? 60)
      );
      if (now - execution.createdAt < timeoutSeconds * 1000 + 30_000) {
        continue;
      }
      execution.hookStatus = 'completed';
      healedIds.push(hookId);
    }
    if (healedIds.length > 0) {
      logWarn('[Daemon] Reconciled stale executing hook rows', {
        sessionId: this.sessionId,
        count: healedIds.length,
        value: healedIds.join(','),
      });
      this.notify(SessionStateEvent.MessageThreadUpdated);
    }
    return healedIds;
  }

  // ============ UI Render Cutoff Methods ============

  setUiRenderCutoff(messageId: string | null): void {
    this.uiRenderCutoffMessageId = messageId;
    this.pruneMessagesBeforeCutoff();
    // The display read omits the active anchor, so the cutoff alone changes
    // what it returns.
    this.messagesVersion++;
    this.notify(SessionStateEvent.MessageThreadUpdated);
  }

  /**
   * The cutoff's anchor while this pruning store holds its row: history
   * through it is hidden, so no display read returns that row or a row stored
   * before it. Null when the store holds no such row, whatever the cutoff
   * names.
   */
  getHiddenThroughMessageId(): string | null {
    const anchorMessageId = this.uiRenderCutoffMessageId;
    return this.isProgressiveUiRenderingEnabled &&
      anchorMessageId !== null &&
      this.messages.has(anchorMessageId)
      ? anchorMessageId
      : null;
  }

  /**
   * Returns the last settled message in the most recent hydrated snapshot.
   * Use it to distinguish historical transcript rows from an in-flight tail.
   */
  getSettledHydrationFloorMessageId(): string | undefined {
    return this.settledHydrationFloorMessageId;
  }

  /**
   * Drop messages strictly before the cutoff's compaction anchor to bound
   * memory on long-lived CLI sessions. Pruned content stays durable on disk
   * (the daemon is authoritative) and is re-hydrated on reload. The most recent
   * TodoWrite-bearing message up to the anchor is retained so the todo
   * panel, which scans the store for the last TodoWrite, keeps working.
   */
  private pruneMessagesBeforeCutoff(): void {
    const cutoffMessageId = this.getHiddenThroughMessageId();
    const cutoffIndex =
      cutoffMessageId === null
        ? -1
        : this.messageOrder.indexOf(cutoffMessageId);
    if (cutoffIndex <= 0) {
      return;
    }

    const idsBeforeCutoff = this.messageOrder.slice(0, cutoffIndex);

    let lastTodoId: string | null = null;
    for (let i = cutoffIndex; i >= 0; i--) {
      const messageId = this.messageOrder[i];
      if (messageId === undefined) continue;
      const msg = this.messages.get(messageId);
      if (msg && SessionStore.messageHasTodoWrite(msg)) {
        lastTodoId = messageId;
        break;
      }
    }

    const retainedTodoResultMessageIds = new Set<string>();
    if (lastTodoId) {
      const todoMessage = this.messages.get(lastTodoId);
      const todoToolUseIds = new Set(
        Array.isArray(todoMessage?.content)
          ? todoMessage.content
              .filter(
                (block) =>
                  block.type === MessageContentBlockType.ToolUse &&
                  block.name === TOOL_LLM_ID_TODO_WRITE
              )
              .map((block) => block.id)
          : []
      );
      for (const id of idsBeforeCutoff) {
        const message = this.messages.get(id);
        if (
          message &&
          getToolResultBlocks(message).some((result) => {
            const toolUseId = getToolResultToolUseId(result);
            return toolUseId !== undefined && todoToolUseIds.has(toolUseId);
          })
        ) {
          retainedTodoResultMessageIds.add(id);
        }
      }
    }

    const retainedBeforeCutoff: string[] = [];
    let removed = 0;
    for (const id of idsBeforeCutoff) {
      if (id === lastTodoId || retainedTodoResultMessageIds.has(id)) {
        retainedBeforeCutoff.push(id);
        continue;
      }
      if (this.messages.delete(id)) {
        removed++;
      }
    }

    if (removed === 0) {
      return;
    }

    this.messageOrder = [
      ...retainedBeforeCutoff,
      ...this.messageOrder.slice(cutoffIndex),
    ];
    if (
      this.lastConversationMessageId &&
      !this.messages.has(this.lastConversationMessageId)
    ) {
      this.recomputeLastConversationMessageId();
    }
    this.messagesVersion++;
  }

  private static messageHasTodoWrite(msg: FactoryDroidMessage): boolean {
    if (!Array.isArray(msg.content)) {
      return false;
    }
    return msg.content.some(
      (block) =>
        block.type === MessageContentBlockType.ToolUse &&
        block.name === TOOL_LLM_ID_TODO_WRITE
    );
  }

  clearAll(): void {
    this.dispose();
    this.clearAllToolProgress();
    this.toolExecutionPhases.clear();
    this.hookExecutions.clear();
    this.notify(SessionStateEvent.MessageThreadUpdated);
  }

  dispose(): void {
    this.clearStreamingNotifySchedule();
    this.pendingStreamingNotify = false;
    this.clearCoalescedNotifySchedule();
    this.pendingCoalescedEvents.clear();
    this.pendingToolProgressNotifyIds.clear();
    for (const timer of this.toolProgressCleanupTimers.values()) {
      clearTimeout(timer);
    }
    this.toolProgressCleanupTimers.clear();
  }

  private clearToolProgress(toolUseId: string): void {
    this.toolProgressUpdates.delete(toolUseId);
    this.toolProgressVersion++;
    this.pendingToolProgressNotifyIds.delete(toolUseId);
    this.onToolProgressUpdate?.(this.sessionId, toolUseId);

    const timer = this.toolProgressCleanupTimers.get(toolUseId);
    if (timer) {
      clearTimeout(timer);
      this.toolProgressCleanupTimers.delete(toolUseId);
    }
  }

  private clearAllToolProgress(): void {
    const toolUseIds = [...this.toolProgressUpdates.keys()];
    this.toolProgressUpdates.clear();
    this.toolProgressVersion++;

    for (const timer of this.toolProgressCleanupTimers.values()) {
      clearTimeout(timer);
    }
    this.toolProgressCleanupTimers.clear();

    for (const toolUseId of toolUseIds) {
      this.onToolProgressUpdate?.(this.sessionId, toolUseId);
    }
  }
}
