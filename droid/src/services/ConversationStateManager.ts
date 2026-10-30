import {
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
  TOOL_RESULT_PENDING_MARKER,
} from '@factory/common/sessionV2';
import { StreamingContentBlockType } from '@factory/droid-core/llms/client/enums';
import { hasOpenAIReasoningReplayItem } from '@factory/droid-core/llms/client/openai-reasoning';
import {
  ToolExecutionLifecyclePhase,
  mergeToolExecutionLifecyclePhase,
  settleToolExecutionLifecyclePhase,
} from '@factory/droid-sdk-core/protocol/droid';
import { ChatCompletionReasoningField } from '@factory/droid-sdk-core/protocol/llm';
import {
  ContentBlock,
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
  RedactedThinkingBlock,
  StreamingTextBlock,
  StreamingThinkingBlock,
  ToolResultBlock,
  ToolUseBlock,
  type MessageAuthor,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import { RESUMABLE_TOOL_LLM_IDS } from '@factory/droid-sdk-core/protocol/tools';
import { logException, logInfo, logWarn } from '@factory/logging';
import { canonicalizeJsonRenderTags } from '@factory/utils/jsonRender';
import {
  hasUsableTextContent,
  shouldBeVisibleToLLM,
  shouldBeVisibleToUI,
  toolResultText,
} from '@factory/utils/messages';

import { rewriteRemindersForToolExecutionMode } from '@/agent/deferredTools';
import { ERROR_PREFIX, TOOL_CANCELLED_PREFIX } from '@/constants/constants';
import type {
  FinalizeAssistantMessageParams,
  PendingToolExecutionSource,
  ResumablePendingToolItem,
} from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import {
  HookEventName,
  MessageRole,
  MessageType,
  ToolCallStatus,
} from '@/hooks/enums';
import { StateAction, ToolExecution, ToolResultContent } from '@/hooks/types';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { projectScriptRunsAsDirectToolCalls } from '@/repl/toolExecutionMode';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { SUBAGENT_RESUMABLE_TOOL_LLM_IDS } from '@/services/constants';
import { toPersistedHookStatus } from '@/services/hook-utils';
import { convertStreamingBlocksToContentBlocks } from '@/services/message-converters';
import { getSessionService } from '@/services/SessionService';
import {
  SUPERSEDABLE_REMINDER_FAMILIES,
  isSupersedableReminder,
} from '@/utils/systemInfo';
import { isReminderScopedMessage } from '@/utils/systemReminderUtils';
import { sanitizeToolCallId } from '@/utils/toolCallIdSanitization';
import { truncateToolResultStringPreview } from '@/utils/truncateToolResultPreview';
import { generateUUID } from '@/utils/uuid';

import type { StreamingContentBlock } from '@factory/droid-core/llms/client/types';
import type { TodoWriteToolParams } from '@factory/droid-core/tools/definitions/todo';

const MAX_TOOL_PROGRESS_UPDATES = 20;

// Memory management constants for toolExecutions Map
// Keep enough for UI display but prevent unbounded growth
const MAX_TOOL_EXECUTIONS = 50;
// Truncate tool results stored in toolExecutions (full result is in conversationHistory for LLM)
// UI already truncates to 2-4 lines via truncateForUIDisplay(), so this is just a safety cap
const MAX_TOOL_RESULT_PREVIEW_LENGTH = 4000;

/**
 * The copy a tool row renders, live or restored: the raw result, so tool
 * components parse and show what the tool wrote; guidance for the model
 * alone travels beside it as `modelContent`. conversationHistory keeps the
 * untruncated result.
 */
function previewToolResult(
  content: ToolResultBlock['content'] | null | undefined
): ToolResultContent {
  return typeof content === 'string'
    ? truncateToolResultStringPreview(content, MAX_TOOL_RESULT_PREVIEW_LENGTH)
    : (content ?? '');
}

const RESUMABLE_TOOL_LLM_ID_SET = new Set<string>(RESUMABLE_TOOL_LLM_IDS);
const SUBAGENT_RESUMABLE_TOOL_LLM_ID_SET = new Set<string>(
  SUBAGENT_RESUMABLE_TOOL_LLM_IDS
);

/**
 * Build the pending tool uses that are safe to auto-resume after a daemon
 * respawn. Load reporting, local hydration, and replay share this classifier
 * so no client can observe a resumable row as idle before replay begins.
 */
export function getResumablePendingToolItems(
  source: PendingToolExecutionSource,
  isSubagentSession: boolean
): {
  items: ResumablePendingToolItem[];
  nonResumable: Array<{ id: string; name: string }>;
} {
  const pendingToolIds = source.getPendingToolIds();
  if (pendingToolIds.length === 0) {
    return { items: [], nonResumable: [] };
  }

  const toolExecutions = source.getToolExecutions();
  const items: ResumablePendingToolItem[] = [];
  const nonResumable: Array<{ id: string; name: string }> = [];

  for (const toolId of pendingToolIds) {
    const execution = toolExecutions.get(toolId);
    const name = execution?.name;
    const canResumeSubagentPermissionTool =
      isSubagentSession &&
      name !== undefined &&
      SUBAGENT_RESUMABLE_TOOL_LLM_ID_SET.has(name) &&
      execution?.status === ToolCallStatus.Pending;
    if (
      name &&
      (RESUMABLE_TOOL_LLM_ID_SET.has(name) ||
        canResumeSubagentPermissionTool) &&
      execution.input
    ) {
      items.push({
        id: toolId,
        name,
        input: execution.input,
        // Unparseable streamed arguments are persisted as `{}`. Every
        // resumable tool requires arguments, so an empty input can only come
        // from a failed parse and must be rejected rather than re-run.
        ...(Object.keys(execution.input).length === 0
          ? { inputParseFailed: true }
          : {}),
        turnId: execution.turnId,
        batchId: execution.batchId,
      });
    } else {
      nonResumable.push({ id: toolId, name: name ?? '<unknown>' });
    }
  }

  return { items, nonResumable };
}

/** Address of one content block within a message list. */
interface BlockPosition {
  messageIndex: number;
  blockIndex: number;
}

export class ConversationStateManager {
  // Private in-memory variables (not React state)
  private conversationHistory: FactoryDroidMessage[] = [];

  private toolExecutions: Map<string, ToolExecution> = new Map();

  // TodoWrite tool_use ID that created/updated the current plan
  private currentTodoWriteId: string | null = null;

  // Streaming state tracking
  private currentAssistantMessage: {
    id: string;
    content: string;
    toolUses: Array<{
      id: string;
      name: string;
      input: Record<string, unknown>;
      thoughtSignature?: string;
      namespace?: string;
    }>;
    isComplete: boolean;
  } | null = null;

  private pendingToolResults: Map<
    string,
    { id: string; content: ToolResultContent; isComplete: boolean }
  > = new Map();

  // Script owns execution and recovery for its inner tool calls. Keep their
  // standard transcript rows renderable without admitting them to the model's
  // pending-tool lifecycle.
  private scriptOwnedToolIds = new Set<string>();

  private scriptTranscriptMessageIds = new Set<string>();

  // Track the most recently created tool message id to align with persistence
  private lastToolMessageId: string | null = null;

  // Indexed content blocks during streaming - single source of truth for block order
  private streamingContentBlocks: Map<number, StreamingContentBlock> =
    new Map();

  // UI render cutoff - messages before this ID are hidden from Static rendering
  // Set during compaction to limit rendered messages to ~500
  private uiRenderCutoffMessageId: string | null = null;

  private static isVisibleUserTurnMessage(msg: FactoryDroidMessage): boolean {
    return (
      msg.role === MessageRole.User &&
      shouldBeVisibleToUI(msg) &&
      (msg.visibility || MessageVisibility.Both) !== MessageVisibility.UserOnly
    );
  }

  /**
   * Collapse environment and workspace-state blocks so the transcript keeps
   * only the newest of each family. Collapsing at the transcript layer keeps
   * every subsequent request byte-stable; a request-time prune would
   * re-shape already-cached prefix bytes on every send.
   *
   * Only stand-alone blocks participate ({@link SUPERSEDABLE_REMINDER_FAMILIES});
   * composite shapes such as compaction summaries are never touched. Emptied
   * messages are dropped, except protected messages (summary anchors), which
   * keep their stale block as a positional landmark: dropping one would
   * orphan the anchor id and force the fail-open keep-everything boundary,
   * and the retained block is never part of a model-visible request.
   */
  private static collapseSupersededReminderBlocks(
    messages: FactoryDroidMessage[],
    protectedMessageIds: ReadonlySet<string>
  ): FactoryDroidMessage[] {
    const stalePositions: BlockPosition[] = [];
    for (const matchesFamily of SUPERSEDABLE_REMINDER_FAMILIES) {
      const positions = ConversationStateManager.findReminderBlockPositions(
        messages,
        matchesFamily
      );
      stalePositions.push(...positions.slice(0, -1));
    }
    if (stalePositions.length === 0) return messages;

    return ConversationStateManager.removeContentBlocksAt(
      messages,
      stalePositions,
      protectedMessageIds
    );
  }

  /**
   * Every stand-alone reminder block matching `matchesReminder` in
   * `messages`, in transcript order, from the messages `includeMessage`
   * accepts. The guards here stand between the transcript and an
   * irreversible delete: only user/system context messages qualify
   * (assistant/tool text byte-shaped like a block is model output) and only
   * stand-alone shapes (a compaction summary embeds a block without being
   * one, so a looser test would delete the summary).
   */
  private static findReminderBlockPositions(
    messages: readonly FactoryDroidMessage[],
    matchesReminder: (text: string) => boolean,
    includeMessage: (message: FactoryDroidMessage) => boolean = () => true
  ): BlockPosition[] {
    const positions: BlockPosition[] = [];
    messages.forEach((message, messageIndex) => {
      if (!isReminderScopedMessage(message)) return;
      if (!Array.isArray(message.content)) return;
      if (!includeMessage(message)) return;
      message.content.forEach((block, blockIndex) => {
        if (
          block.type === MessageContentBlockType.Text &&
          typeof block.text === 'string' &&
          matchesReminder(block.text)
        ) {
          positions.push({ messageIndex, blockIndex });
        }
      });
    });
    return positions;
  }

  /**
   * Rebuild `messages` without the content blocks at `stalePositions`.
   * Emptied messages are dropped, except protected messages (compaction
   * summary anchors), which stay as positional landmarks.
   */
  private static removeContentBlocksAt(
    messages: FactoryDroidMessage[],
    stalePositions: readonly BlockPosition[],
    protectedMessageIds: ReadonlySet<string>
  ): FactoryDroidMessage[] {
    const staleBlocksByMessage = new Map<number, Set<number>>();
    for (const { messageIndex, blockIndex } of stalePositions) {
      const stale = staleBlocksByMessage.get(messageIndex) ?? new Set<number>();
      stale.add(blockIndex);
      staleBlocksByMessage.set(messageIndex, stale);
    }

    const collapsed: FactoryDroidMessage[] = [];
    messages.forEach((message, messageIndex) => {
      const stale = staleBlocksByMessage.get(messageIndex);
      if (!stale) {
        collapsed.push(message);
        return;
      }
      const remaining = message.content.filter(
        (_, blockIndex) => !stale.has(blockIndex)
      );
      if (remaining.length > 0) {
        collapsed.push({ ...message, content: remaining });
        return;
      }
      if (protectedMessageIds.has(message.id)) {
        collapsed.push(message);
      }
    });
    return collapsed;
  }

  /**
   * Drop standalone environment and workspace-state blocks persisted before
   * a compaction summary that embeds its own snapshot (the summary keeps the
   * volatile ls/git state inline): the summary is attached ahead of retained
   * history, so an older in-history block would follow it while asserting
   * staler state (a /compact handoff's retained anchor turn hits exactly
   * this). Blocks appended after the summary was created supersede the
   * embedded copy and stay.
   */
  collapseSystemInfoBlocksSupersededBySummary(
    summaryCreatedAtEpochMs: number
  ): void {
    if (!Number.isFinite(summaryCreatedAtEpochMs)) return;
    const stalePositions = ConversationStateManager.findReminderBlockPositions(
      this.conversationHistory,
      isSupersedableReminder,
      (message) => message.createdAt <= summaryCreatedAtEpochMs
    );
    if (stalePositions.length === 0) return;
    this.conversationHistory = ConversationStateManager.removeContentBlocksAt(
      this.conversationHistory,
      stalePositions,
      this.protectedMessageIds
    );
  }

  // Message ids the env-block collapse must never drop: the compaction
  // summary anchors. Fed by the agent loop whenever summary metadata
  // changes, and by session load before the load-time collapse runs.
  private protectedMessageIds: ReadonlySet<string> = new Set();

  /**
   * Replace the set of messages protected from collapse deletion. Protection
   * only prevents future drops; a message already collapsed away cannot be
   * restored, so callers must set this before loading history.
   */
  setProtectedMessageIds(ids: Iterable<string>): void {
    this.protectedMessageIds = new Set(ids);
  }

  // Update actions for batch updates
  updateAction(actions: StateAction | StateAction[]): void {
    const actionsArray = Array.isArray(actions) ? actions : [actions];

    actionsArray.forEach((action) => this.updateInMemoryState(action));
  }

  private updateInMemoryState(action: StateAction): void {
    switch (action.type) {
      case 'ADD_USER_MESSAGE': {
        const messageId = action.id || generateUUID();
        this.conversationHistory.push({
          id: messageId,
          role: action.role ?? MessageRole.User,
          content: action.content,
          visibility: action.visibility ?? MessageVisibility.Both,
          ...(action.sender ? { sender: action.sender } : {}),
          ...(action.author ? { author: action.author } : {}),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        break;
      }

      case 'ADD_SYSTEM_NOTIFICATION': {
        const now = Date.now();
        const id = action.id || generateUUID();
        const msg: FactoryDroidMessage = {
          id,
          role: MessageRole.User,
          content: [
            {
              type: MessageContentBlockType.Text,
              text: action.content,
            },
          ],
          visibility: MessageVisibility.LLMOnly,
          createdAt: now,
          updatedAt: now,
        };
        this.conversationHistory.push(msg);
        break;
      }

      case 'ADD_CONTEXT_MESSAGE': {
        const now = Date.now();
        const id = action.id || generateUUID();
        this.conversationHistory.push({
          id,
          role: MessageRole.User,
          content: action.content,
          visibility: MessageVisibility.LLMOnly,
          createdAt: now,
          updatedAt: now,
        });
        // A freshly collected environment or workspace-state block
        // supersedes every earlier one of its family.
        if (
          action.content.some(
            (block) =>
              block.type === MessageContentBlockType.Text &&
              isSupersedableReminder(block.text)
          )
        ) {
          this.conversationHistory =
            ConversationStateManager.collapseSupersededReminderBlocks(
              this.conversationHistory,
              this.protectedMessageIds
            );
        }
        break;
      }

      case 'UPDATE_TOOL_PROGRESS': {
        const existing = this.toolExecutions.get(action.id);
        if (!existing) {
          break;
        }

        const previousUpdates = existing.progressUpdates || [];
        const lastUpdate = previousUpdates[previousUpdates.length - 1];
        const incoming = action.update;
        const isDuplicate =
          lastUpdate &&
          lastUpdate.type === incoming.type &&
          lastUpdate.toolName === incoming.toolName &&
          lastUpdate.text === incoming.text &&
          lastUpdate.status === incoming.status &&
          lastUpdate.details === incoming.details &&
          lastUpdate.valueSnippet === incoming.valueSnippet;

        if (isDuplicate) {
          break;
        }

        const nextUpdates = [...previousUpdates, incoming].slice(
          -MAX_TOOL_PROGRESS_UPDATES
        );
        const lastUpdateAt = incoming.timestamp || Date.now();
        const nextStatus =
          existing.status === ToolCallStatus.Pending
            ? ToolCallStatus.Executing
            : existing.status;

        this.toolExecutions.set(action.id, {
          ...existing,
          status: nextStatus,
          executionPhase: ToolExecutionLifecyclePhase.Executing,
          progressUpdates: nextUpdates,
          lastUpdateAt,
        });

        break;
      }

      case 'START_HOOK_EXECUTION': {
        // Add a hook execution message to the conversation history
        const now = Date.now();
        const startTime = action.startTime || now;
        const hookMessage = {
          id: action.id,
          role: MessageRole.System,
          content: [
            {
              type: MessageContentBlockType.Text,
              text: `Hook execution started: ${action.hookEventName}`,
            },
          ],
          visibility: MessageVisibility.UserOnly,
          createdAt: startTime,
          updatedAt: now,
          hookEventName: action.hookEventName,
          hookMatcher: action.hookMatcher,
          hookCommands: action.hookCommands,
          hookStatus: 'executing',
          hookToolCallId: action.hookToolCallId,
          hookParentId: action.hookParentId,
          hookOrder: action.hookOrder,
          hiddenFromUserViews: action.hiddenFromUserViews,
          isParallelExecution: action.isParallelExecution,
          parallelGroupId: action.parallelGroupId,
        } as FactoryDroidMessage & {
          hookEventName: HookEventName;
          hookMatcher?: string;
          hookCommands: Array<{ command: string; timeout?: number }>;
          hookStatus: NonNullable<FactoryDroidMessage['hookStatus']>;
          hookToolCallId?: string;
          hookOrder?: number;
          hiddenFromUserViews?: boolean;
          isParallelExecution?: boolean;
          parallelGroupId?: string;
        };
        this.conversationHistory.push(hookMessage);
        break;
      }

      case 'UPDATE_HOOK_EXECUTION': {
        // Find and update the hook execution message
        const hookMessage = this.conversationHistory.find(
          (msg) => msg.id === action.id
        ) as
          | (FactoryDroidMessage & {
              hookStatus?: FactoryDroidMessage['hookStatus'];
              hookResults?: Array<{
                exitCode: number;
                stdout: string;
                stderr: string;
                suppressOutput?: boolean;
              }>;
              hookEndTime?: number;
              hookPreventedAction?: boolean;
            })
          | undefined;

        if (hookMessage) {
          const now = Date.now();
          hookMessage.updatedAt = now;
          hookMessage.hookEndTime = now;
          hookMessage.hookStatus = toPersistedHookStatus(action.hookStatus);
          hookMessage.hookResults = action.hookResults;
          hookMessage.hookPreventedAction = action.hookPreventedAction;
        }
        break;
      }

      case 'CLEAR_HISTORY': {
        this.conversationHistory = [];
        this.toolExecutions.clear();
        this.currentAssistantMessage = null;
        this.pendingToolResults.clear();
        this.scriptOwnedToolIds.clear();
        this.scriptTranscriptMessageIds.clear();
        this.uiRenderCutoffMessageId = null;
        break;
      }

      case 'ADD_MESSAGE': {
        // Simplified legacy support - handle user and system messages
        // Assistant messages are handled via streaming API
        if (action.role === MessageRole.User) {
          this.updateAction({
            type: 'ADD_USER_MESSAGE',
            content: [
              { type: MessageContentBlockType.Text, text: action.content },
            ],
          });
        } else if (action.role === MessageRole.System) {
          // System messages are treated as user messages in the conversation history
          // but are displayed differently in the UI
          const visibility =
            action.options?.visibility || MessageVisibility.Both;
          const transient = action.options?.transient || false;
          const now = Date.now();
          const id = action.id || generateUUID();
          const sysMsg: FactoryDroidMessage & {
            transient?: boolean;
            messageType?: MessageType;
          } = {
            id,
            role: MessageRole.User,
            content: [
              {
                type: MessageContentBlockType.Text,
                text: action.content,
              },
            ],
            visibility,
            createdAt: now,
            updatedAt: now,
            transient,
            messageType: action.options?.messageType,
          };
          this.conversationHistory.push(sysMsg);
        }
        // Assistant and tool messages are now handled by streaming methods
        break;
      }

      case 'APPEND_TO_TOOL_RESULTS': {
        // Find the most recent tool message that contains tool results and append content to it
        const lastToolMessage = this.conversationHistory
          .slice()
          .reverse()
          .find(
            (msg) =>
              msg.role === 'tool' &&
              Array.isArray(msg.content) &&
              msg.content.some((block) => block.type === 'tool_result')
          );

        if (lastToolMessage && Array.isArray(lastToolMessage.content)) {
          // Add the content as a text block to the tool results message
          lastToolMessage.content.push({
            type: MessageContentBlockType.Text,
            text: action.content,
          });
          lastToolMessage.updatedAt = Date.now();
        } else {
          // No-op: if no tool results message exists, callers should emit a persisted system notification themselves
        }
        break;
      }

      default: {
        // Unknown action type - do nothing
        break;
      }
    }
  }

  private getLatestVisibleUserTurnId(): string | undefined {
    for (let i = this.conversationHistory.length - 1; i >= 0; i--) {
      const message = this.conversationHistory[i];
      if (
        message &&
        ConversationStateManager.isVisibleUserTurnMessage(message)
      ) {
        return message.id;
      }
    }

    return undefined;
  }

  /**
   * Sync streaming content blocks to the message content array.
   * Maintains order by sorting blocks by their streaming index.
   */
  private syncContentBlocksToMessage(): void {
    const lastMessage =
      this.conversationHistory[this.conversationHistory.length - 1];
    if (
      !lastMessage ||
      lastMessage.role !== 'assistant' ||
      !Array.isArray(lastMessage.content)
    ) {
      return;
    }

    // Sort blocks by index and convert to ContentBlock format
    const sortedBlocks = [...this.streamingContentBlocks.values()].sort(
      (a, b) => a.index - b.index
    );

    // Preserve existing tool_use blocks that were added via addToolCall
    const existingToolUseBlocks = lastMessage.content.filter(
      (b) => b.type === MessageContentBlockType.ToolUse
    );

    const newContent: ContentBlock[] = [];

    for (const block of sortedBlocks) {
      if (block.type === StreamingContentBlockType.Thinking) {
        // Always add thinking blocks - they'll update in place as content streams
        // This ensures the thinking message ID exists from the start for Ink's Static
        const thinkingBlock: StreamingThinkingBlock = {
          type: MessageContentBlockType.Thinking,
          thinking: block.content,
          signature: block.signature || '',
          signatureProvider: block.signatureProvider,
          isStreaming: block.isStreaming,
          ...(block.durationMs !== undefined && {
            durationMs: block.durationMs,
          }),
        };
        newContent.push(thinkingBlock);
      } else if (block.type === StreamingContentBlockType.Text) {
        const textBlock: StreamingTextBlock = {
          type: MessageContentBlockType.Text,
          text: block.content,
          isStreaming: block.isStreaming,
        };
        newContent.push(textBlock);
      } else if (
        block.type === StreamingContentBlockType.RedactedThinking &&
        block.data
      ) {
        newContent.push({
          type: MessageContentBlockType.RedactedThinking,
          data: block.data,
        } as RedactedThinkingBlock);
      }
      // tool_use blocks are handled separately via addToolCall
    }

    // Append existing tool_use blocks (they maintain their own order)
    newContent.push(...existingToolUseBlocks);

    lastMessage.content = newContent;
  }

  /**
   * Clear any unfinished tool call invocations from the current assistant message.
   * Invoked when we rotate Anthropic providers to avoid mixing tool_use IDs across attempts.
   */
  clearUnfinishedToolCallInvocations(): void {
    if (!this.currentAssistantMessage) {
      return;
    }

    const unfinishedToolIds = this.currentAssistantMessage.toolUses.map(
      (t) => t.id
    );

    // Remove tool_use blocks from the last assistant message
    const lastMessage =
      this.conversationHistory[this.conversationHistory.length - 1];
    if (
      lastMessage &&
      lastMessage.role === 'assistant' &&
      Array.isArray(lastMessage.content)
    ) {
      lastMessage.content = lastMessage.content.filter((block) => {
        if (block.type !== MessageContentBlockType.ToolUse) return true;
        const toolBlock = block as ToolUseBlock;
        return !unfinishedToolIds.includes(toolBlock.id);
      });
    }

    // Remove executions and any pending results for these tools
    unfinishedToolIds.forEach((id) => {
      this.toolExecutions.delete(id);
      this.pendingToolResults.delete(id);
    });

    // Reset current assistant tool list
    this.currentAssistantMessage.toolUses = [];
  }

  /**
   * Discard the in-flight (unfinalized) assistant message entirely, so a
   * content-moderation-refused partial turn is not resent on later turns.
   */
  discardInFlightAssistantMessage(): string | undefined {
    if (!this.currentAssistantMessage) {
      return undefined;
    }

    const { id, toolUses } = this.currentAssistantMessage;

    const messageIndex = this.conversationHistory.findIndex(
      (msg) => msg.id === id && msg.role === MessageRole.Assistant
    );
    if (messageIndex !== -1) {
      this.conversationHistory.splice(messageIndex, 1);
    }

    toolUses.forEach((toolUse) => {
      this.toolExecutions.delete(toolUse.id);
      this.pendingToolResults.delete(toolUse.id);
    });

    this.streamingContentBlocks.clear();
    this.currentAssistantMessage = null;

    return id;
  }

  // Getters for external use
  getConversationHistory(): FactoryDroidMessage[] {
    const toolExecutionMode = getEffectiveToolExecutionMode();
    const history = rewriteRemindersForToolExecutionMode(
      toolExecutionMode === ToolExecutionMode.DirectOnly
        ? projectScriptRunsAsDirectToolCalls(this.conversationHistory)
        : this.conversationHistory,
      toolExecutionMode
    );
    // Include all messages for LLM (including system reminder) - only filter from UI
    const filteredMessages = history.filter((msg) => {
      // Filter out messages that should not be visible to the LLM
      if (!shouldBeVisibleToLLM(msg)) {
        return false;
      }

      // Filter out empty assistant messages to prevent API validation errors
      if (msg.role === 'assistant') {
        // Check if array has any meaningful content
        const hasTextContent = hasUsableTextContent(msg.content);
        const hasToolUse = msg.content.some(
          (block) => block.type === 'tool_use'
        );

        // Filter out if no meaningful content
        if (msg.content.length === 0 || (!hasTextContent && !hasToolUse)) {
          return false;
        }
      }

      // Filter out user messages that only contain pending tool_results (never executed)
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        const hasOnlyPendingToolResults =
          msg.content.length > 0 &&
          msg.content.every(
            (block) =>
              block.type === 'tool_result' &&
              (block as ToolResultBlock).content === TOOL_RESULT_PENDING_MARKER
          );

        if (hasOnlyPendingToolResults) {
          return false;
        }
      }

      return true;
    });

    // Validate tool_use / tool_result pairing
    return ConversationStateManager.validateToolUsePairing(filteredMessages);
  }

  isConversationEmpty(): boolean {
    return (
      this.conversationHistory.filter((msg) => shouldBeVisibleToLLM(msg))
        .length === 0
    );
  }

  /**
   * Validates tool_use / tool_result pairing and inserts synthetic results
   * for any tool_use blocks that lack completed tool_results.
   *
   * IMPORTANT: This method never mutates the input messages. When a tool
   * message has incomplete results, a new message object is created instead
   * of overwriting the original (which would corrupt in-flight tool execution).
   */
  private static validateToolUsePairing(
    messages: FactoryDroidMessage[]
  ): FactoryDroidMessage[] {
    const result: FactoryDroidMessage[] = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];

      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        result.push(msg);

        const toolUseIds = msg.content
          .filter((block) => block.type === 'tool_use')
          .map((block) => (block as ToolUseBlock).id);

        if (toolUseIds.length > 0) {
          const nextMessage = i + 1 < messages.length ? messages[i + 1] : null;

          // Build a map of tool_use id → existing real tool_result so we can
          // preserve siblings that have already resolved (e.g. an AskUser
          // that replayed successfully) when other siblings in the same
          // assistant message are still pending.
          const realResultByToolUseId = new Map<string, ToolResultBlock>();
          if (
            nextMessage &&
            nextMessage.role === 'tool' &&
            Array.isArray(nextMessage.content)
          ) {
            for (const block of nextMessage.content) {
              if (block.type !== 'tool_result') continue;
              const tr = block as ToolResultBlock;
              const isReal =
                typeof tr.content !== 'undefined' &&
                tr.content !== null &&
                tr.content !== TOOL_RESULT_PENDING_MARKER;
              if (isReal) {
                realResultByToolUseId.set(tr.toolUseId, tr);
              }
            }
          }

          const hasCorrespondingToolResults = toolUseIds.every((id) =>
            realResultByToolUseId.has(id)
          );

          if (!hasCorrespondingToolResults) {
            // Only synthesize cancellation placeholders for the tool_uses
            // that don't already have a real result. Real results from
            // siblings (e.g. resolved AskUser) are preserved verbatim so the
            // LLM still sees them.
            const mergedToolResults: ToolResultBlock[] = toolUseIds.map(
              (id) =>
                realResultByToolUseId.get(id) ?? {
                  type: MessageContentBlockType.ToolResult,
                  toolUseId: id,
                  content: 'Error: Tool execution was cancelled',
                }
            );

            if (nextMessage && nextMessage.role === 'tool') {
              // Create a replacement message instead of mutating the original.
              // The original message in conversationHistory retains its pending
              // markers so updateToolResult() can still fill them in.
              result.push({
                ...nextMessage,
                content: mergedToolResults,
              });
              // Skip the original nextMessage so it isn't pushed again
              i++;
            } else {
              const syntheticToolMsg: FactoryDroidMessage = {
                id: `synthetic-tool-result:${msg.id}`,
                role: MessageRole.Tool,
                content: mergedToolResults,
                visibility: MessageVisibility.LLMOnly,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              };
              result.push(syntheticToolMsg);
            }
          }
        }
      } else {
        result.push(msg);
      }
    }

    return result;
  }

  // Get all messages including internal ones
  getAllMessages(): FactoryDroidMessage[] {
    return [...this.conversationHistory];
  }

  private projectHistoricalToolUse(params: {
    toolUse: ToolUseBlock;
    turnId: string;
    batchId: string;
    isScriptOwned: boolean;
  }): void {
    if (params.isScriptOwned) {
      this.scriptOwnedToolIds.add(params.toolUse.id);
    }
    this.toolExecutions.set(params.toolUse.id, {
      id: params.toolUse.id,
      name: params.toolUse.name,
      status: params.isScriptOwned
        ? ToolCallStatus.Pending
        : ToolCallStatus.Completed,
      turnId: params.turnId,
      batchId: params.batchId,
      input: params.toolUse.input,
      result: undefined,
      executionPhase: params.isScriptOwned
        ? undefined
        : ToolExecutionLifecyclePhase.SettledUnknown,
      startTime: undefined,
      endTime: undefined,
      progressUpdates: [],
    });
  }

  private projectHistoricalToolResult(
    toolResult: ToolResultBlock
  ): 'missing' | 'pending' | 'settled' {
    const execution = this.toolExecutions.get(toolResult.toolUseId);
    if (!execution) return 'missing';
    if (toolResult.content === TOOL_RESULT_PENDING_MARKER) {
      this.toolExecutions.set(toolResult.toolUseId, {
        ...execution,
        status: ToolCallStatus.Pending,
        executionPhase: undefined,
      });
      return 'pending';
    }
    const text = toolResultText(toolResult.content);
    const isError =
      toolResult.isError === true ||
      text.startsWith(ERROR_PREFIX) ||
      text.startsWith(TOOL_CANCELLED_PREFIX);
    this.toolExecutions.set(toolResult.toolUseId, {
      ...execution,
      status: isError ? ToolCallStatus.Error : ToolCallStatus.Completed,
      executionPhase: ToolExecutionLifecyclePhase.SettledUnknown,
      result: previewToolResult(toolResult.content),
    });
    return 'settled';
  }

  private projectScriptTranscriptMessage(
    message: FactoryDroidMessage,
    fallbackTurnId: string
  ): void {
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        block.scriptExecution !== undefined
      ) {
        const outerTurnId = this.toolExecutions.get(
          block.scriptExecution.outerToolUseId
        )?.turnId;
        this.projectHistoricalToolUse({
          toolUse: block,
          turnId: outerTurnId ?? fallbackTurnId,
          batchId: message.id,
          isScriptOwned: true,
        });
      } else if (block.type === MessageContentBlockType.ToolResult) {
        this.projectHistoricalToolResult(block);
      }
    }
  }

  /**
   * Insert a durably committed Script row after its durable JSONL parent.
   * In-memory streaming assistant and pending-result placeholders can already
   * follow that parent even though they have not been appended to JSONL yet.
   */
  private insertScriptTranscriptMessage(message: FactoryDroidMessage): void {
    const parentIndex = message.parentId
      ? this.conversationHistory.findLastIndex(
          (candidate) => candidate.id === message.parentId
        )
      : -1;
    if (parentIndex !== -1) {
      this.conversationHistory.splice(parentIndex + 1, 0, message);
      return;
    }

    const streamingAssistantIndex = this.currentAssistantMessage
      ? this.conversationHistory.findLastIndex(
          (candidate) => candidate.id === this.currentAssistantMessage?.id
        )
      : -1;
    if (streamingAssistantIndex !== -1) {
      this.conversationHistory.splice(streamingAssistantIndex, 0, message);
      return;
    }

    const pendingToolResultIndex =
      this.pendingToolResults.size > 0 && this.lastToolMessageId
        ? this.conversationHistory.findLastIndex(
            (candidate) => candidate.id === this.lastToolMessageId
          )
        : -1;
    if (pendingToolResultIndex !== -1) {
      this.conversationHistory.splice(pendingToolResultIndex, 0, message);
      return;
    }

    this.conversationHistory.push(message);
  }

  /** Append one newly committed Script row from the live persistence path. */
  appendScriptTranscriptMessage(message: FactoryDroidMessage): void {
    if (this.scriptTranscriptMessageIds.has(message.id)) return;
    this.scriptTranscriptMessageIds.add(message.id);
    this.insertScriptTranscriptMessage(message);
    this.projectScriptTranscriptMessage(
      message,
      this.getLatestVisibleUserTurnId() ?? message.id
    );
  }

  /**
   * Merge durable, user-only Script rows without resetting any live streaming
   * or model-owned pending-tool state. Used by both live persistence and
   * active-session recovery.
   */
  mergeScriptTranscriptMessages(
    messages: readonly FactoryDroidMessage[]
  ): void {
    let currentTurnId: string | undefined;
    for (const message of this.conversationHistory) {
      if (ConversationStateManager.isVisibleUserTurnMessage(message)) {
        currentTurnId = message.id;
      }
    }
    for (const message of messages) {
      if (this.scriptTranscriptMessageIds.has(message.id)) continue;
      this.scriptTranscriptMessageIds.add(message.id);
      this.insertScriptTranscriptMessage(message);
      if (ConversationStateManager.isVisibleUserTurnMessage(message)) {
        currentTurnId = message.id;
      }

      this.projectScriptTranscriptMessage(message, currentTurnId ?? message.id);
    }
  }

  getLastMessage(): FactoryDroidMessage | undefined {
    return this.conversationHistory.at(-1);
  }

  getToolExecutions(): Map<string, ToolExecution> {
    return new Map(this.toolExecutions);
  }

  clearHistory(): void {
    this.updateAction({ type: 'CLEAR_HISTORY' });
  }

  // Load full conversation history (used when loading sessions)
  loadConversationHistory(
    messages: FactoryDroidMessage[],
    options?: { protectedMessageIds?: Iterable<string> }
  ): void {
    // Install anchor protection atomically with the collapse below; a
    // separate setProtectedMessageIds call leaves a window where this load
    // drops an anchor before protection lands.
    if (options?.protectedMessageIds !== undefined) {
      this.setProtectedMessageIds(options.protectedMessageIds);
    }
    // Clear current state
    this.clearHistory();

    // The on-disk transcript is append-only, so sessions persisted before a
    // /cwd change or provider switch still hold the superseded environment
    // and workspace-state blocks; collapse each family to its newest on load.
    const collapsed = ConversationStateManager.collapseSupersededReminderBlocks(
      [...messages],
      this.protectedMessageIds
    );
    this.conversationHistory = collapsed;

    // Rebuild toolExecutions map from historical messages
    this.rebuildToolExecutionsFromHistory();
  }

  // Rebuild toolExecutions map from loaded conversation history
  private rebuildToolExecutionsFromHistory(): void {
    this.scriptTranscriptMessageIds.clear();
    const pendingToolUses = new Map<
      string,
      { id: string; name: string; input: unknown }
    >();
    let currentTurnId: string | undefined;

    for (const msg of this.conversationHistory) {
      if (ConversationStateManager.isVisibleUserTurnMessage(msg)) {
        currentTurnId = msg.id;
      }

      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_use') {
            const toolUse = block as ToolUseBlock;
            const isScriptOwned = toolUse.scriptExecution !== undefined;
            if (isScriptOwned) this.scriptTranscriptMessageIds.add(msg.id);
            if (!isScriptOwned) {
              pendingToolUses.set(toolUse.id, {
                id: toolUse.id,
                name: toolUse.name,
                input: toolUse.input,
              });
            }
            this.projectHistoricalToolUse({
              toolUse,
              turnId: currentTurnId ?? msg.id,
              batchId: msg.id,
              isScriptOwned,
            });
          }
        }
      } else if (
        (msg.role === 'user' || msg.role === 'tool') &&
        Array.isArray(msg.content)
      ) {
        for (const block of msg.content) {
          if (block.type === 'tool_result') {
            const toolResult = block as ToolResultBlock;
            const projection = this.projectHistoricalToolResult(toolResult);
            if (projection === 'missing') continue;
            if (this.scriptOwnedToolIds.has(toolResult.toolUseId)) {
              this.scriptTranscriptMessageIds.add(msg.id);
            }
            if (projection === 'pending') {
              // Keep interrupted model-owned tools pending so resume can retry
              // them. Script-owned calls are rendered as pending too, but
              // their run manager remains solely responsible for recovery.
              if (
                msg.role === 'tool' &&
                !this.scriptOwnedToolIds.has(toolResult.toolUseId)
              ) {
                this.lastToolMessageId = msg.id;
              }
            } else {
              pendingToolUses.delete(toolResult.toolUseId);
            }
          }
        }
      }
    }

    // Seed pending results so re-executed tools can fill them in.
    for (const [toolId] of pendingToolUses) {
      this.pendingToolResults.set(toolId, {
        id: toolId,
        content: TOOL_RESULT_PENDING_MARKER,
        isComplete: false,
      });
    }

    // Add missing pending tool_result blocks for orphan tool_use messages.
    if (pendingToolUses.size > 0) {
      const lastMsg =
        this.conversationHistory[this.conversationHistory.length - 1];
      const lastMsgHasTailingToolMsg =
        lastMsg && lastMsg.role === MessageRole.Tool;
      if (!lastMsgHasTailingToolMsg) {
        const syntheticToolBlocks: ToolResultBlock[] = Array.from(
          pendingToolUses.keys()
        ).map((id) => ({
          type: MessageContentBlockType.ToolResult,
          toolUseId: id,
          content: TOOL_RESULT_PENDING_MARKER,
        }));
        const toolMsgId = generateUUID();
        this.conversationHistory.push({
          id: toolMsgId,
          role: MessageRole.Tool,
          content: syntheticToolBlocks,
          visibility: MessageVisibility.Both,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        this.lastToolMessageId = toolMsgId;
      }

      // Keep orphan executions pending after adding the marker results.
      for (const id of pendingToolUses.keys()) {
        const execution = this.toolExecutions.get(id);
        if (execution) {
          execution.status = ToolCallStatus.Pending;
          execution.executionPhase = undefined;
        }
      }
    }

    // Prune to keep only the most recent tool executions
    this.pruneOldToolExecutions();
  }

  // Streaming methods for immediate in-memory updates
  startAssistantMessage(id?: string): void {
    // Force-complete any stuck pending/executing tools from previous turn
    // This prevents tools from getting permanently stuck in Pending state
    // when streaming errors or BYOK model issues cause executeTools() to be skipped
    for (const [toolId, execution] of this.toolExecutions) {
      if (
        !this.scriptOwnedToolIds.has(toolId) &&
        (execution.status === ToolCallStatus.Pending ||
          execution.status === ToolCallStatus.Executing)
      ) {
        this.toolExecutions.set(toolId, {
          ...execution,
          status: ToolCallStatus.Completed,
          result: TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
          executionPhase: settleToolExecutionLifecyclePhase(
            execution.executionPhase
          ),
          endTime: Date.now(),
        });

        // Also update the tool result in conversation history
        // so LLM context stays consistent
        for (const msg of this.conversationHistory) {
          if (msg.role === 'tool' && Array.isArray(msg.content)) {
            const toolBlock = msg.content.find(
              (block) =>
                block.type === 'tool_result' &&
                (block as ToolResultBlock).toolUseId === toolId
            ) as ToolResultBlock | undefined;
            if (
              toolBlock &&
              (!toolBlock.content ||
                toolBlock.content === TOOL_RESULT_PENDING_MARKER)
            ) {
              toolBlock.content = TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT;
            }
          }
        }

        logWarn('[ConversationStateManager] Force-completed stuck tool', {
          toolId,
          toolName: execution.name,
          state: execution.status,
        });
      }
    }

    const messageId = id || generateUUID();
    this.currentAssistantMessage = {
      id: messageId,
      content: '',
      toolUses: [],
      isComplete: false,
    };

    // Clear streaming content blocks for new message
    this.streamingContentBlocks.clear();

    // Update conversation history immediately
    const assistantMessage: FactoryDroidMessage = {
      id: messageId,
      role: MessageRole.Assistant,
      content: [],
      visibility: MessageVisibility.Both,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Don't add placeholder thinking blocks - let them be created on-demand
    // when thinking content actually arrives from the API

    this.conversationHistory.push(assistantMessage);
  }

  appendAssistantText(blockIndex: number, textChunk: string): void {
    if (!this.currentAssistantMessage) {
      this.startAssistantMessage();
    }

    this.currentAssistantMessage!.content += textChunk;

    // Track in indexed content blocks (single source of truth)
    let block = this.streamingContentBlocks.get(blockIndex);
    if (!block) {
      block = {
        type: StreamingContentBlockType.Text,
        index: blockIndex,
        content: '',
        isComplete: false,
        isStreaming: true,
      };
      this.streamingContentBlocks.set(blockIndex, block);
    }
    block.content += textChunk;

    // Sync to message content array
    this.syncContentBlocksToMessage();
  }

  addToolCall(
    id: string,
    name: string,
    input: Record<string, unknown>,
    thoughtSignature?: string,
    namespace?: string
  ): void {
    if (!this.currentAssistantMessage) {
      this.startAssistantMessage();
    }

    const toolUse = {
      id,
      name,
      input,
      ...(thoughtSignature && { thoughtSignature }),
      ...(namespace && { namespace }),
    };
    this.currentAssistantMessage!.toolUses.push(toolUse);

    // Add tool use to the content array
    const lastMessage =
      this.conversationHistory[this.conversationHistory.length - 1];
    if (
      lastMessage &&
      lastMessage.role === 'assistant' &&
      Array.isArray(lastMessage.content)
    ) {
      lastMessage.content.push({
        type: MessageContentBlockType.ToolUse,
        id,
        name,
        input,
        ...(thoughtSignature && { thoughtSignature }),
        ...(namespace && { namespace }),
      });
    }

    // Add to tool executions map
    this.toolExecutions.set(id, {
      id,
      name,
      status: ToolCallStatus.Pending,
      turnId:
        this.getLatestVisibleUserTurnId() ||
        this.currentAssistantMessage?.id ||
        undefined,
      batchId: this.currentAssistantMessage?.id,
      input,
      executionPhase: ToolExecutionLifecyclePhase.StreamingInput,
      startTime: Date.now(),
      progressUpdates: [],
    });
  }

  /**
   * The streamed mirror holds a tool call's input in three places that must
   * agree: the in-flight tool use, its history block, and the execution entry.
   */
  private setToolCallInput(
    toolUse: { id: string; input: Record<string, unknown> },
    input: Record<string, unknown>
  ): void {
    toolUse.input = input;
    const lastMessage =
      this.conversationHistory[this.conversationHistory.length - 1];
    if (
      lastMessage &&
      lastMessage.role === 'assistant' &&
      Array.isArray(lastMessage.content)
    ) {
      const toolBlock = lastMessage.content.find(
        (block) =>
          block.type === 'tool_use' && (block as ToolUseBlock).id === toolUse.id
      ) as ToolUseBlock | undefined;
      if (toolBlock) {
        toolBlock.input = input;
      }
    }
    const execution = this.toolExecutions.get(toolUse.id);
    if (execution) {
      this.toolExecutions.set(toolUse.id, { ...execution, input });
    }
  }

  updateToolCallInput(id: string, partialInput: Record<string, unknown>): void {
    const toolUse = this.currentAssistantMessage?.toolUses.find(
      (t) => t.id === id
    );
    if (!toolUse) return;
    this.setToolCallInput(toolUse, { ...toolUse.input, ...partialInput });
  }

  /**
   * Append a thinking content delta during streaming.
   * Uses indexed content blocks to preserve order and enable immediate UI updates.
   */
  appendThinkingDelta(blockIndex: number, delta: string): void {
    if (!this.currentAssistantMessage) {
      this.startAssistantMessage();
    }

    // Track in indexed content blocks (single source of truth)
    let block = this.streamingContentBlocks.get(blockIndex);
    if (!block) {
      block = {
        type: StreamingContentBlockType.Thinking,
        index: blockIndex,
        content: '',
        signature: '',
        isComplete: false,
        isStreaming: true, // Don't render until streaming completes
        startedAtMs: Date.now(),
      };
      this.streamingContentBlocks.set(blockIndex, block);
    } else if (block.startedAtMs === undefined) {
      block.startedAtMs = Date.now();
    }
    block.content += delta;

    // Sync to message content array
    this.syncContentBlocksToMessage();
  }

  /**
   * Mark a thinking block as complete (no longer streaming).
   * Called when content_block_stop is received for a thinking block.
   * This allows the thinking to render immediately without waiting for finalizeContentBlocks.
   */
  markThinkingComplete(
    blockIndex: number,
    durationMs?: number
  ): number | undefined {
    const block = this.streamingContentBlocks.get(blockIndex);
    if (block && block.type === StreamingContentBlockType.Thinking) {
      const completedAtMs = Date.now();
      block.isStreaming = false;
      block.isComplete = true;
      block.durationMs =
        durationMs ??
        block.durationMs ??
        Math.max(0, completedAtMs - (block.startedAtMs ?? completedAtMs));

      // Sync to message content array so isStreaming: false propagates
      this.syncContentBlocksToMessage();

      return block.durationMs;
    }
    return undefined;
  }

  /**
   * Rewrite <json-render> regions of completed assistant text to their
   * canonical serialized form so the in-memory conversation copy matches the
   * canonical StreamingResult produced by droid-core's sendMessage (which is
   * what gets persisted and published). Idempotent safety net for blocks
   * finalized before that result exists (mid-stream completion, aborted
   * stragglers, providers without contentBlocks). Unrecoverable-spec counts
   * are logged once at the sendMessage layer, not here.
   */
  private canonicalizeCompletedAssistantText(text: string): string {
    return canonicalizeJsonRenderTags(text).content;
  }

  /**
   * Mark a text block as complete (no longer streaming).
   * Called when content_block_stop is received for a text block.
   */
  markTextComplete(blockIndex: number): void {
    const block = this.streamingContentBlocks.get(blockIndex);
    if (block && block.type === StreamingContentBlockType.Text) {
      block.isStreaming = false;
      block.isComplete = true;
      block.content = this.canonicalizeCompletedAssistantText(block.content);

      // Sync to message content array so isStreaming: false propagates
      this.syncContentBlocksToMessage();
    }
  }

  updateThinkingBlock(
    thinkingContent: string,
    thinkingSignature?: string
  ): void {
    // Update the streaming content blocks (single source of truth)
    // Find existing thinking block or use index 0 for legacy single-block support
    let thinkingBlockIndex = -1;
    for (const [index, block] of this.streamingContentBlocks.entries()) {
      if (block.type === StreamingContentBlockType.Thinking) {
        thinkingBlockIndex = index;
        break;
      }
    }

    // If no thinking block exists in streaming blocks, create one at index 0
    // This maintains compatibility with legacy code that calls updateThinkingBlock directly
    if (thinkingBlockIndex === -1) {
      thinkingBlockIndex = 0;
      this.streamingContentBlocks.set(thinkingBlockIndex, {
        type: StreamingContentBlockType.Thinking,
        index: thinkingBlockIndex,
        content: thinkingContent,
        signature: thinkingSignature || '',
        isComplete: false,
        startedAtMs: Date.now(),
      });
    } else {
      // Update existing thinking block
      const block = this.streamingContentBlocks.get(thinkingBlockIndex)!;
      if (block.startedAtMs === undefined) {
        block.startedAtMs = Date.now();
      }
      block.content = thinkingContent;
      if (thinkingSignature) {
        block.signature = thinkingSignature;
      }
    }

    // Sync to message content array
    this.syncContentBlocksToMessage();
  }

  /**
   * Finalize all content blocks from streaming into the assistant message.
   * Called when streaming completes to update signatures and handle edge cases.
   * Uses the passed-in contentBlocks (from StreamingResult) which has correct
   * interleaved ordering including tool_use blocks.
   */
  finalizeContentBlocks(contentBlocks: StreamingContentBlock[]): void {
    const finalizedContentBlocks = contentBlocks.filter(
      (block): block is StreamingContentBlock => block != null
    );
    this.forgetContentBeforeFallbackBoundary(finalizedContentBlocks);

    // Update signatures in our streaming blocks from the finalized blocks
    // and mark all thinking blocks as no longer streaming
    for (const block of finalizedContentBlocks) {
      if (block.type === StreamingContentBlockType.Thinking) {
        const existingBlock = this.streamingContentBlocks.get(block.index);
        if (
          existingBlock &&
          existingBlock.type === StreamingContentBlockType.Thinking
        ) {
          if (block.signature) {
            existingBlock.signature = block.signature;
          }
          if (block.signatureProvider) {
            existingBlock.signatureProvider = block.signatureProvider;
          }
          if (block.durationMs !== undefined) {
            existingBlock.durationMs = block.durationMs;
          } else if (existingBlock.durationMs === undefined) {
            const completedAtMs = Date.now();
            existingBlock.durationMs = Math.max(
              0,
              completedAtMs - (existingBlock.startedAtMs ?? completedAtMs)
            );
          }
          // Mark as no longer streaming - this will allow it to render
          existingBlock.isStreaming = false;
        } else if (!existingBlock && hasOpenAIReasoningReplayItem(block)) {
          // A reasoning item without summary text streams no thinking delta,
          // so it first appears here. Track it so syncContentBlocksToMessage
          // keeps it for replay when the message is finalized.
          this.streamingContentBlocks.set(block.index, {
            ...block,
            isStreaming: false,
            isComplete: true,
          });
        }
      }
    }

    const lastMessage =
      this.conversationHistory[this.conversationHistory.length - 1];
    if (
      !lastMessage ||
      lastMessage.role !== 'assistant' ||
      !Array.isArray(lastMessage.content)
    ) {
      return;
    }

    // Extract tool uses from the existing in-memory message content
    // (addToolCall() puts them there with full input + provider fields)
    const existingToolUses = lastMessage.content
      .filter((b) => b.type === MessageContentBlockType.ToolUse)
      .map((b) => {
        const tu = b as ToolUseBlock;
        return {
          id: tu.id,
          name: tu.name,
          input: tu.input as Record<string, unknown>,
          ...(tu.thoughtSignature && {
            thoughtSignature: tu.thoughtSignature,
          }),
          ...(tu.namespace && { namespace: tu.namespace }),
        };
      });

    const newContent = convertStreamingBlocksToContentBlocks(
      finalizedContentBlocks,
      existingToolUses
    );
    for (const block of newContent) {
      if (block.type === MessageContentBlockType.Text) {
        block.text = this.canonicalizeCompletedAssistantText(block.text);
      }
    }

    if (
      newContent.length > 0 ||
      finalizedContentBlocks.some(
        (block) => block.type === StreamingContentBlockType.Fallback
      )
    ) {
      lastMessage.content = newContent;
    }
  }

  /**
   * A fallback-served turn's finalized blocks omit what the declining model
   * streamed before the handoff. Forget the same blocks and tool calls here,
   * otherwise the `syncContentBlocksToMessage` re-sync puts them back into
   * model history and the declined tool calls stay pending forever.
   */
  private forgetContentBeforeFallbackBoundary(
    finalizedContentBlocks: StreamingContentBlock[]
  ): void {
    if (
      !finalizedContentBlocks.some(
        (block) => block.type === StreamingContentBlockType.Fallback
      )
    )
      return;

    const keptIndices = new Set(finalizedContentBlocks.map((b) => b.index));
    for (const index of this.streamingContentBlocks.keys()) {
      if (!keptIndices.has(index)) this.streamingContentBlocks.delete(index);
    }

    if (!this.currentAssistantMessage) return;
    const keptToolUseIds = new Set(
      finalizedContentBlocks.flatMap((block) =>
        block.toolUseId ? [block.toolUseId] : []
      )
    );
    const { toolUses } = this.currentAssistantMessage;
    this.currentAssistantMessage.toolUses = toolUses.filter((toolUse) =>
      keptToolUseIds.has(toolUse.id)
    );
    const sessionId = getSessionService().getCurrentSessionId();
    for (const { id } of toolUses) {
      if (keptToolUseIds.has(id)) continue;
      this.toolExecutions.delete(id);
      this.pendingToolResults.delete(id);
      // Clients saw this call start; complete it so it doesn't hang pending.
      if (sessionId) {
        agentEventBus.emit(AgentEvent.ToolCallComplete, {
          id,
          result: `${ERROR_PREFIX} Not run: the model that requested it declined the turn.`,
          isError: true,
          sessionId,
        });
      }
    }
  }

  finalizeAssistantMessage({
    openaiMessageId,
    openaiPhase,
    wasAborted,
    usedApiProvider,
    geminiReplayMetadata,
    toolUses = [],
  }: FinalizeAssistantMessageParams = {}): void {
    if (!this.currentAssistantMessage) return;

    // Streamed partials are display state. The strict parse in sendMessage is
    // the only source of a tool call's executed input, so it replaces them,
    // dropped keys included. Finalized ids are already provider-sanitized
    // while the streamed ids are raw, so match on the sanitized form.
    for (const finalized of toolUses) {
      const toolUse = this.currentAssistantMessage.toolUses.find(
        (t) => sanitizeToolCallId(t.id) === finalized.id
      );
      if (toolUse) {
        this.setToolCallInput(toolUse, { ...finalized.input });
      }
    }

    this.currentAssistantMessage.isComplete = true;

    // Mark all streaming content blocks as complete
    // This ensures any blocks that didn't get an explicit content_block_stop
    // (e.g., in tests or edge cases) are still rendered
    for (const block of this.streamingContentBlocks.values()) {
      if (block.isStreaming) {
        block.isStreaming = false;
        block.isComplete = true;
        if (block.type === StreamingContentBlockType.Text) {
          block.content = this.canonicalizeCompletedAssistantText(
            block.content
          );
        }
        if (
          block.type === StreamingContentBlockType.Thinking &&
          block.durationMs === undefined
        ) {
          const completedAtMs = Date.now();
          block.durationMs = Math.max(
            0,
            completedAtMs - (block.startedAtMs ?? completedAtMs)
          );
        }
      }
    }
    this.syncContentBlocksToMessage();

    const assistantMessage =
      this.conversationHistory[this.conversationHistory.length - 1];
    if (
      assistantMessage?.role === MessageRole.Assistant &&
      geminiReplayMetadata
    ) {
      Object.assign(assistantMessage, geminiReplayMetadata);
    }
    // Store OpenAI message metadata and the route that issued its reasoning.
    if (
      openaiMessageId ||
      openaiPhase !== undefined ||
      usedApiProvider !== undefined
    ) {
      const lastMessage =
        this.conversationHistory[this.conversationHistory.length - 1];
      if (lastMessage && lastMessage.role === 'assistant') {
        if (openaiMessageId) {
          lastMessage.openaiMessageId = openaiMessageId;
        }
        if (openaiPhase !== undefined) {
          lastMessage.openaiPhase = openaiPhase;
        }
        if (usedApiProvider !== undefined) {
          lastMessage.apiProvider = usedApiProvider;
        }
        logInfo(
          '[ConversationStateManager] Stored OpenAI message metadata in assistant message'
        );
      }
    }

    // Create a single message with all tool results at once
    if (this.currentAssistantMessage.toolUses.length > 0) {
      const toolResults: ToolResultBlock[] =
        this.currentAssistantMessage.toolUses.map((toolUse) => ({
          type: MessageContentBlockType.ToolResult,
          toolUseId: toolUse.id,
          content: TOOL_RESULT_PENDING_MARKER,
        }));

      // Add single message with all tool results
      const toolMsgId = generateUUID();
      this.lastToolMessageId = toolMsgId;
      this.conversationHistory.push({
        id: toolMsgId,
        role: MessageRole.Tool,
        content: toolResults,
        visibility: MessageVisibility.Both,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      // Aborted streams never execute their tools; seeding them would let
      // the next cancellation sweep re-cancel phantoms.
      if (!wasAborted) {
        this.currentAssistantMessage.toolUses.forEach((toolUse) => {
          this.pendingToolResults.set(toolUse.id, {
            id: toolUse.id,
            content: TOOL_RESULT_PENDING_MARKER,
            isComplete: false,
          });
        });
      }
    }

    this.currentAssistantMessage = null;
  }

  getLastToolMessageId(): string | null {
    return this.lastToolMessageId;
  }

  addReasoningBlock(
    encryptedContent?: string,
    openaiReasoningId?: string,
    openaiReasoningSummary?: string
  ): void {
    if (!this.currentAssistantMessage) {
      this.startAssistantMessage();
      logInfo(
        '[ConversationStateManager] Creating new assistant message from reasoning block'
      );
    }

    // Find the last assistant message in conversation history
    const lastMessage =
      this.conversationHistory[this.conversationHistory.length - 1];

    if (lastMessage && lastMessage.role === 'assistant') {
      // Store the encrypted content in the assistant message
      // Only update fields that are provided (non-empty)
      if (encryptedContent) {
        lastMessage.openaiEncryptedContent = encryptedContent;
      }
      if (openaiReasoningId) {
        lastMessage.openaiReasoningId = openaiReasoningId;
      }

      // Store the reasoning summary if provided
      if (openaiReasoningSummary) {
        lastMessage.openaiReasoningSummary = openaiReasoningSummary;
      }
    }
  }

  addChatCompletionReasoning(
    reasoningField: ChatCompletionReasoningField,
    reasoningContent: string
  ): void {
    // Find the last assistant message in conversation history
    const lastMessage =
      this.conversationHistory[this.conversationHistory.length - 1];

    if (lastMessage && lastMessage.role === 'assistant') {
      // Store the reasoning field name and content in the assistant message
      lastMessage.chatCompletionReasoningField = reasoningField;
      lastMessage.chatCompletionReasoningContent = reasoningContent;
    }
  }

  updateToolResult(
    toolId: string,
    content: ToolResultContent,
    modelContent: string | undefined,
    respondedBy?: MessageAuthor
  ): void {
    const pending = this.pendingToolResults.get(toolId);
    if (!pending) {
      return;
    }

    // Determine if this result represents an error
    const executionBeforeUpdate = this.toolExecutions.get(toolId);
    const isErrorResult =
      executionBeforeUpdate?.status === ToolCallStatus.Error;

    pending.content = content;
    pending.isComplete = true;

    // Update tool execution status
    const execution = this.toolExecutions.get(toolId);
    if (execution) {
      const newStatus = isErrorResult
        ? ToolCallStatus.Error
        : ToolCallStatus.Completed;

      this.toolExecutions.set(toolId, {
        ...execution,
        status: newStatus,
        executionPhase: settleToolExecutionLifecyclePhase(
          execution.executionPhase
        ),
        result: previewToolResult(content),
        endTime: Date.now(),
      });
    }

    // Find the message containing this specific tool result
    // Note: Full untruncated result is stored in conversationHistory
    for (const msg of this.conversationHistory) {
      if (msg.role === 'tool' && Array.isArray(msg.content)) {
        const toolBlock = msg.content.find(
          (block) =>
            block.type === 'tool_result' &&
            (block as ToolResultBlock).toolUseId === toolId
        ) as ToolResultBlock | undefined;

        if (toolBlock) {
          toolBlock.content = content;
          if (respondedBy) toolBlock.respondedBy = respondedBy;
          // The next request is assembled from this history, so the model's
          // text settles here as well as on the persisted message.
          if (modelContent !== undefined) {
            toolBlock.modelContent = modelContent;
          }
          // Set isError flag so web app can display errors correctly
          if (isErrorResult) {
            toolBlock.isError = true;
          }
          break; // Found and updated, stop searching
        }
      }
    }

    this.pendingToolResults.delete(toolId);

    // Persist TODO state if this was a successful TodoWrite execution
    const updatedExecution = this.toolExecutions.get(toolId);
    if (
      !isErrorResult &&
      updatedExecution?.name === 'TodoWrite' &&
      this.currentTodoWriteId !== toolId
    ) {
      try {
        const input = updatedExecution.input as TodoWriteToolParams;
        // Pass the tool_use ID so we can track which TodoWrite created the plan
        this.updateTodoState(input, toolId);
      } catch {
        // Ignore invalid TODO payloads – do not block normal flow
      }
    }

    // Prune old completed tool executions to prevent memory bloat
    this.pruneOldToolExecutions();
  }

  setToolError(
    toolId: string,
    error: string,
    llmError?: string,
    respondedBy?: MessageAuthor
  ): void {
    const execution = this.toolExecutions.get(toolId);
    if (execution) {
      this.toolExecutions.set(toolId, {
        ...execution,
        status: ToolCallStatus.Error,
        executionPhase: settleToolExecutionLifecyclePhase(
          execution.executionPhase
        ),
        error,
        endTime: Date.now(),
      });
    }

    // Update tool result with error
    this.updateToolResult(
      toolId,
      `${ERROR_PREFIX} ${llmError ?? error}`,
      undefined,
      respondedBy
    );
  }

  updateToolStatus(toolId: string, status: ToolCallStatus): void {
    const execution = this.toolExecutions.get(toolId);
    if (execution) {
      // Update startTime when marking as Executing
      const updatedExecution = {
        ...execution,
        status,
        ...(status === ToolCallStatus.Executing && {
          startTime: Date.now(),
          executionPhase: ToolExecutionLifecyclePhase.Executing,
        }),
      };
      this.toolExecutions.set(toolId, updatedExecution);
    }
  }

  updateToolExecutionPhase(
    toolId: string,
    phase: ToolExecutionLifecyclePhase
  ): void {
    const execution = this.toolExecutions.get(toolId);
    if (!execution) {
      return;
    }
    const next = mergeToolExecutionLifecyclePhase(
      execution.executionPhase,
      phase
    );
    if (execution.executionPhase === next || next === undefined) {
      return;
    }
    this.toolExecutions.set(toolId, {
      ...execution,
      executionPhase: next,
    });
  }

  /**
   * Prune old completed tool executions to prevent memory bloat.
   * Keeps the most recent MAX_TOOL_EXECUTIONS entries, prioritizing
   * pending/executing tools over completed ones.
   */
  private pruneOldToolExecutions(): void {
    if (this.toolExecutions.size <= MAX_TOOL_EXECUTIONS) {
      return;
    }

    // Separate active (pending/executing) from completed tools
    const activeTools: Array<[string, ToolExecution]> = [];
    const completedTools: Array<[string, ToolExecution]> = [];

    for (const [id, exec] of this.toolExecutions) {
      if (
        exec.status === ToolCallStatus.Pending ||
        exec.status === ToolCallStatus.Executing
      ) {
        activeTools.push([id, exec]);
      } else {
        completedTools.push([id, exec]);
      }
    }

    // Sort completed tools by endTime (oldest first)
    completedTools.sort((a, b) => (a[1].endTime || 0) - (b[1].endTime || 0));

    // Calculate how many completed tools to remove
    const totalToKeep = MAX_TOOL_EXECUTIONS;
    const completedToKeep = Math.max(0, totalToKeep - activeTools.length);
    const toRemove = completedTools.slice(
      0,
      completedTools.length - completedToKeep
    );

    if (toRemove.length > 0) {
      logInfo('[ConversationStateManager] Pruning old tool executions', {
        count: this.toolExecutions.size,
        deletedCount: toRemove.length,
        // eslint-disable-next-line factory/no-nested-log-metadata -- active/completed tool counts consumed as a unit
        value: {
          active: activeTools.length,
          completed: completedTools.length,
        },
      });

      for (const [id] of toRemove) {
        this.toolExecutions.delete(id);
        this.scriptOwnedToolIds.delete(id);
      }
    }
  }

  // Get all pending tool IDs that need results populated
  getPendingToolIds(): string[] {
    const pendingIds: string[] = [];

    // Check pendingToolResults for incomplete results
    for (const [toolId, result] of this.pendingToolResults) {
      if (!this.scriptOwnedToolIds.has(toolId) && !result.isComplete) {
        pendingIds.push(toolId);
      }
    }

    // Also check toolExecutions for model-owned tools that are pending or
    // executing. Script-owned calls are resumed through the Script run manager.
    for (const [toolId, execution] of this.toolExecutions) {
      if (
        !this.scriptOwnedToolIds.has(toolId) &&
        (execution.status === ToolCallStatus.Pending ||
          execution.status === ToolCallStatus.Executing)
      ) {
        // Only add if not already in the list
        if (!pendingIds.includes(toolId)) {
          pendingIds.push(toolId);
        }
      }
    }

    return pendingIds;
  }

  /**
   * Central handler for persisting TODO list updates.
   * @param todos The todo list parameters
   * @param toolUseId The tool_use ID of the TodoWrite call (used to identify the plan)
   */
  public updateTodoState(todos: TodoWriteToolParams, toolUseId?: string): void {
    if (toolUseId) {
      this.currentTodoWriteId = toolUseId;
    }
    const messageIndex = this.conversationHistory.filter(
      (msg) => msg.role === 'user' && shouldBeVisibleToUI(msg)
    ).length;

    try {
      const sessionService = getSessionService();
      sessionService.appendTodoState(todos, messageIndex);
    } catch (error) {
      logException(
        error,
        '[ConversationStateManager] Failed to persist TODO state'
      );
    }
  }

  /**
   * Sets the UI render cutoff message ID.
   * Messages before this ID will be hidden from Static rendering.
   * @param messageId The source message ID of the first retained row
   */
  setUiRenderCutoff(messageId: string | null): void {
    this.uiRenderCutoffMessageId = messageId;
    if (messageId) {
      logInfo('[ConversationStateManager] UI render cutoff set', {
        cutoffMessageId: messageId,
      });
    }
  }

  /**
   * Gets the current UI render cutoff message ID.
   */
  getUiRenderCutoff(): string | null {
    return this.uiRenderCutoffMessageId;
  }
}

// Singleton instance
let instance: ConversationStateManager | null = null;
const conversationStateDescriptor = createAgentServiceDescriptor({
  name: 'ConversationStateManager',
  lifecycle: 'agent',
  create: () => new ConversationStateManager(),
});

/**
 * Get the singleton ConversationStateManager instance.
 * Creates it on first access.
 */
export function getConversationStateManager(): ConversationStateManager {
  const scoped = getAgentScopedService(conversationStateDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!instance) {
    instance = new ConversationStateManager();
  }
  return instance;
}
