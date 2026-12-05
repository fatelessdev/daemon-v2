import {
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
  TOOL_RESULT_PENDING_MARKER,
} from '@factory/common/sessionV2';
import {
  StreamingContentBlockType,
  ToolInputParseFailureKind,
} from '@factory/droid-core/llms/client/enums';
import {
  ToolExecutionLifecyclePhase,
  mergeToolExecutionLifecyclePhase,
  settleToolExecutionLifecyclePhase,
} from '@factory/droid-sdk-core/protocol/droid';
import { ChatCompletionReasoningField } from '@factory/droid-sdk-core/protocol/llm';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
  RedactedThinkingBlock,
  RuntimeContentBlock,
  StreamingThinkingBlock,
  ToolResultBlock,
  ToolUseBlock,
  findToolAnswers,
  findUnrunToolCalls,
  systemNoticeMarker,
  type MessageAuthor,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY,
  EXIT_SPEC_MODE_PLAN_DRAFT_TRUNCATED_INPUT_KEY,
  RESUMABLE_TOOL_LLM_IDS,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { canonicalizeJsonRenderTags } from '@factory/utils/jsonRender';
import {
  shouldBeVisibleToLLM,
  shouldBeVisibleToUI,
  toolResultErrorMessage,
  toolResultText,
} from '@factory/utils/messages';

import { ERROR_PREFIX, TOOL_CANCELLED_PREFIX } from '@/constants/constants';
import type {
  FinalizeAssistantMessageParams,
  PendingToolExecutionSource,
  ResumablePendingToolItem,
  SettledToolCall,
  ToolErrorOptions,
} from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import {
  HookEventName,
  MessageRole,
  MessageType,
  ToolCallStatus,
} from '@/hooks/enums';
import { StateAction, ToolExecution, ToolResultContent } from '@/hooks/types';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { ScriptRunIndex } from '@/repl/toolExecutionMode';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { SUBAGENT_RESUMABLE_TOOL_LLM_IDS } from '@/services/constants';
import { toPersistedHookStatus } from '@/services/hook-utils';
import {
  convertStreamingBlocksToContentBlocks,
  isReplayableReasoning,
} from '@/services/message-converters';
import {
  anchorSummaryInRequestHistory,
  projectRequestHistory,
} from '@/services/requestHistory';
import { getSessionService } from '@/services/SessionService';
import {
  SUPERSEDABLE_REMINDER_FAMILIES,
  isSupersedableReminder,
} from '@/utils/systemInfo';
import { isTrustedReminderMessage } from '@/utils/systemReminderUtils';
import { truncateToolResultStringPreview } from '@/utils/truncateToolResultPreview';
import type { RequestSource } from '@/utils/types';
import { generateUUID } from '@/utils/uuid';

import type { StreamingContentBlock } from '@factory/droid-core/llms/client/types';
import type { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';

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
          ? {
              inputParseFailure: { kind: ToolInputParseFailureKind.Restored },
            }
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

/** The whole answer of one tool call, as it lands in its block. */
interface ToolSettlement {
  content: ToolResultContent;
  modelContent: string | undefined;
  respondedBy: MessageAuthor | undefined;
  isError: boolean;
  /** See `ToolResultSchema.modelOnly`. */
  modelOnly: boolean;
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

  // A complete entry is a settlement held for a call whose result block does
  // not exist yet; the execution entry may be pruned before it does.
  private pendingToolResults: Map<
    string,
    { id: string; content: ToolResultContent } & (
      | { isComplete: false }
      | ({ isComplete: true } & ToolSettlement)
    )
  > = new Map();

  // Script owns execution and recovery for its inner tool calls. Keep their
  // standard transcript rows renderable without admitting them to the model's
  // pending-tool lifecycle.
  private scriptOwnedToolIds = new Set<string>();

  private scriptTranscriptMessageIds = new Set<string>();

  private scriptRunIndex = new ScriptRunIndex();

  // Track the most recently created tool message id to align with persistence
  private lastToolMessageId: string | null = null;

  // Indexed content blocks during streaming - single source of truth for block order
  private streamingContentBlocks: Map<number, StreamingContentBlock> =
    new Map();

  private uiRenderCutoffMessageId: string | null = null;

  /**
   * Whether `msg` names a user turn: a user-role row the user and the model
   * both read.
   */
  static isVisibleUserTurnMessage(msg: FactoryDroidMessage): boolean {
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
   * irreversible delete: only CLI-authored reminder rows qualify
   * ({@link isTrustedReminderMessage}; model output or a visible user
   * message can be byte-shaped like a block) and only stand-alone shapes (a
   * compaction summary embeds a block without being one, so a looser test
   * would delete the summary).
   */
  private static findReminderBlockPositions(
    messages: readonly FactoryDroidMessage[],
    matchesReminder: (text: string) => boolean,
    includeMessage: (message: FactoryDroidMessage) => boolean = () => true
  ): BlockPosition[] {
    const positions: BlockPosition[] = [];
    messages.forEach((message, messageIndex) => {
      if (!isTrustedReminderMessage(message)) return;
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

  /**
   * Install the compaction summaries requests attach: their anchors survive
   * every collapse, and the environment snapshot `latest` embeds supersedes
   * the blocks persisted before it.
   */
  installSummaries(
    latest?: LastSummaryMeta,
    latestLlm?: LastSummaryMeta
  ): void {
    this.setProtectedMessageIds(
      [...new Set([latest?.anchorId, latestLlm?.anchorId])].filter(
        (id): id is string => id !== undefined
      )
    );
    if (latest?.systemInfo && latest.createdAt) {
      this.collapseSystemInfoBlocksSupersededBySummary(
        Date.parse(latest.createdAt)
      );
    }
  }

  /**
   * The request source a session resumed from `messages` holds under
   * `toolExecutionMode` once `summary` is installed as its latest compaction.
   */
  static resumedRequestSource(
    messages: readonly FactoryDroidMessage[],
    summary: LastSummaryMeta | undefined,
    toolExecutionMode: ToolExecutionMode
  ): RequestSource {
    const manager = new ConversationStateManager();
    // In resume order: the anchors before the load-time collapse, then the
    // summary's own collapse, which the agent loop repeats each turn start.
    manager.installSummaries(summary);
    manager.loadConversationHistory([...messages]);
    manager.installSummaries(summary);
    return manager.requestSource(summary, toolExecutionMode);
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
          ...(action.mentions ? { mentions: action.mentions } : {}),
          ...(action.docCommentThread
            ? { docCommentThread: action.docCommentThread }
            : {}),
          ...(action.userMessageSource
            ? { userMessageSource: action.userMessageSource }
            : {}),
          ...(action.literalText ? { literalText: action.literalText } : {}),
          ...(action.replyTo ? { replyTo: action.replyTo } : {}),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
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

      case 'SET_MESSAGE_MENTIONS': {
        const index = this.conversationHistory.findLastIndex(
          ({ id }) => id === action.id
        );
        const message = this.conversationHistory[index];
        if (message) {
          this.conversationHistory[index] = {
            ...message,
            mentions: action.mentions,
          };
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
        );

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
        this.scriptRunIndex = new ScriptRunIndex();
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
            ...systemNoticeMarker(visibility),
            content: [
              {
                type: MessageContentBlockType.Text,
                text: action.content,
              },
            ],
            visibility,
            ...(action.options?.hookRowId !== undefined && {
              hookRowId: action.options.hookRowId,
            }),
            createdAt: now,
            updatedAt: now,
            transient,
            messageType: action.options?.messageType,
          };
          this.insertBeforeStreamingAssistant(sysMsg);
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

    const newContent: RuntimeContentBlock[] = [];

    for (const block of sortedBlocks) {
      if (block.type === StreamingContentBlockType.Thinking) {
        // Always add thinking blocks - they'll update in place as content streams
        // This ensures the thinking message ID exists from the start for Ink's Static
        const thinkingBlock: StreamingThinkingBlock = {
          type: MessageContentBlockType.Thinking,
          thinking: block.content,
          signature: block.signature || '',
          signatureProvider: block.signatureProvider,
          isStreaming: !block.isComplete,
          ...(block.durationMs !== undefined && {
            durationMs: block.durationMs,
          }),
          ...(block.progressUpdate && { progressUpdate: true }),
        };
        newContent.push(thinkingBlock);
      } else if (block.type === StreamingContentBlockType.Text) {
        newContent.push({
          type: MessageContentBlockType.Text,
          text: block.content,
          isStreaming: !block.isComplete,
        });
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

  /**
   * Pair a draft discard with the retraction its client needs, over this
   * manager's draft. The two are one operation: a caller that dropped the
   * draft without announcing it would leave the client rendering text no
   * persisted turn will replace.
   */
  createDiscardInFlightAssistantMessage(
    sessionId: string | null | undefined
  ): () => string | undefined {
    return ConversationStateManager.createDiscardInFlightAssistantMessage(
      () => this.discardInFlightAssistantMessage(),
      sessionId
    );
  }

  /** The pairing itself, for hosts that keep their own draft. */
  static createDiscardInFlightAssistantMessage(
    discard: () => string | undefined,
    sessionId: string | null | undefined
  ): () => string | undefined {
    return () => {
      const messageId = discard();
      if (messageId && sessionId) {
        agentEventBus.emit(AgentEvent.AssistantMessageRetracted, {
          messageId,
          sessionId,
        });
      }
      return messageId;
    };
  }

  // Getters for external use
  getConversationHistory(
    toolExecutionMode = getEffectiveToolExecutionMode()
  ): FactoryDroidMessage[] {
    return projectRequestHistory(
      this.conversationHistory,
      toolExecutionMode,
      this.scriptRunIndex
    );
  }

  /**
   * What the next request is assembled from under `toolExecutionMode`: the
   * projected history and `summary` anchored on a row of it, as the agent
   * loop reads its summary refs.
   */
  requestSource(
    summary: LastSummaryMeta | undefined,
    toolExecutionMode = getEffectiveToolExecutionMode()
  ): RequestSource {
    const history = this.getConversationHistory(toolExecutionMode);
    return {
      history,
      summary:
        summary &&
        anchorSummaryInRequestHistory(
          summary,
          this.conversationHistory,
          toolExecutionMode,
          history
        ),
    };
  }

  isConversationEmpty(): boolean {
    return (
      this.conversationHistory.filter((msg) => shouldBeVisibleToLLM(msg))
        .length === 0
    );
  }

  /** The user messages the UI shows so far; a todo list written now is valid after that many. */
  getVisibleUserMessageCount(): number {
    return this.conversationHistory.filter(
      (msg) => msg.role === 'user' && shouldBeVisibleToUI(msg)
    ).length;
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

  private findStreamingAssistantIndex(): number {
    return this.currentAssistantMessage
      ? this.conversationHistory.findLastIndex(
          (candidate) => candidate.id === this.currentAssistantMessage?.id
        )
      : -1;
  }

  /**
   * Streaming updates write to the last history entry, so a message added
   * mid-stream goes before the streaming assistant message instead of taking
   * its place: appended after it, the rest of the reply, tool calls included,
   * would be dropped from model history. The transcript persists the
   * assistant message when it completes, after the added one, so this is
   * also the order a reload rebuilds.
   */
  private insertBeforeStreamingAssistant(message: FactoryDroidMessage): void {
    const streamingAssistantIndex = this.findStreamingAssistantIndex();
    if (streamingAssistantIndex === -1) {
      this.conversationHistory.push(message);
      return;
    }
    this.conversationHistory.splice(streamingAssistantIndex, 0, message);
  }

  /**
   * Insert a durably committed transcript row after its durable JSONL parent
   * and feed it to `scriptRunIndex`. In-memory streaming assistant and
   * pending-result placeholders can already follow that parent even though
   * they have not been appended to JSONL yet. `add` must read user-only rows
   * in history order, so a row that lands before one the index has already
   * read, as a recovered row placed after an earlier parent can, rebuilds
   * the index instead.
   */
  private insertTranscriptRow(message: FactoryDroidMessage): void {
    const insertAt = this.transcriptRowInsertIndex(message);
    this.conversationHistory.splice(insertAt, 0, message);
    const readRowFollows = this.conversationHistory
      .slice(insertAt + 1)
      .some((row) => row.visibility === MessageVisibility.UserOnly);
    if (readRowFollows) {
      this.scriptRunIndex = ScriptRunIndex.from(this.conversationHistory);
    } else {
      this.scriptRunIndex.add(message);
    }
  }

  private transcriptRowInsertIndex(message: FactoryDroidMessage): number {
    const parentIndex = message.parentId
      ? this.conversationHistory.findLastIndex(
          (candidate) => candidate.id === message.parentId
        )
      : -1;
    if (parentIndex !== -1) {
      // A hook row does not become the parent of the row written after it,
      // so rows can share a parent; their seq is their transcript order.
      let insertAt = parentIndex + 1;
      while (
        message.seq !== undefined &&
        (this.conversationHistory[insertAt]?.seq ?? Infinity) < message.seq
      ) {
        insertAt += 1;
      }
      return insertAt;
    }

    const streamingAssistantIndex = this.findStreamingAssistantIndex();
    if (streamingAssistantIndex !== -1) return streamingAssistantIndex;

    const pendingToolResultIndex =
      this.pendingToolResults.size > 0 && this.lastToolMessageId
        ? this.conversationHistory.findLastIndex(
            (candidate) => candidate.id === this.lastToolMessageId
          )
        : -1;
    if (pendingToolResultIndex !== -1) return pendingToolResultIndex;

    return this.conversationHistory.length;
  }

  /** Append one newly committed Script row from the live persistence path. */
  appendScriptTranscriptMessage(message: FactoryDroidMessage): void {
    if (this.scriptTranscriptMessageIds.has(message.id)) return;
    this.scriptTranscriptMessageIds.add(message.id);
    this.insertTranscriptRow(message);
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
      this.insertTranscriptRow(message);
      if (ConversationStateManager.isVisibleUserTurnMessage(message)) {
        currentTurnId = message.id;
      }

      this.projectScriptTranscriptMessage(message, currentTurnId ?? message.id);
    }
  }

  /**
   * Adds the transcript rows the conversation lacks, each once. For rows
   * outside a Script run: a Script row goes through
   * `mergeScriptTranscriptMessages`, which projects its execution and
   * records its id.
   */
  mergeTranscriptRows(rows: readonly FactoryDroidMessage[]): void {
    for (const row of rows) {
      if (this.conversationHistory.some((message) => message.id === row.id)) {
        continue;
      }
      this.insertTranscriptRow(row);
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
    this.scriptRunIndex = ScriptRunIndex.from(this.conversationHistory);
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
            const isScriptOwned = this.scriptOwnedToolIds.has(
              toolResult.toolUseId
            );
            if (isScriptOwned) this.scriptTranscriptMessageIds.add(msg.id);
            // Script-owned calls are rendered as pending too, but their run
            // manager remains solely responsible for recovery.
            if (
              projection === 'pending' &&
              msg.role === 'tool' &&
              !isScriptOwned
            ) {
              this.lastToolMessageId = msg.id;
            }
          }
        }
      }
    }

    // Every model-owned call without an answer stays pending so resume can
    // retry it, and holds a result block for the settlement to fill, except
    // an ended-early reply's call, which reads as interrupted and never runs.
    const answers = findToolAnswers(this.conversationHistory);
    const unrunIds = findUnrunToolCalls(this.conversationHistory, answers);
    const pendingIds = new Set<string>();
    const reservedIds = new Set<string>();
    for (const msg of this.conversationHistory) {
      for (const block of msg.content) {
        if (
          block.type === MessageContentBlockType.ToolUse &&
          block.scriptExecution === undefined &&
          !answers.has(block.id) &&
          !unrunIds.has(block.id)
        ) {
          pendingIds.add(block.id);
        } else if (
          block.type === MessageContentBlockType.ToolResult &&
          block.content === TOOL_RESULT_PENDING_MARKER
        ) {
          reservedIds.add(block.toolUseId);
        }
      }
    }
    for (const id of unrunIds) {
      this.projectHistoricalToolResult({
        type: MessageContentBlockType.ToolResult,
        toolUseId: id,
        content: toolResultErrorMessage(TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT),
        isError: true,
      });
    }
    for (const id of pendingIds) {
      this.pendingToolResults.set(id, {
        id,
        content: TOOL_RESULT_PENDING_MARKER,
        isComplete: false,
      });
      const execution = this.toolExecutions.get(id);
      if (execution) {
        execution.status = ToolCallStatus.Pending;
        execution.executionPhase = undefined;
      }
    }
    const unreserved = [...pendingIds].filter((id) => !reservedIds.has(id));
    if (unreserved.length > 0) {
      const toolMsgId = generateUUID();
      this.conversationHistory.push({
        id: toolMsgId,
        role: MessageRole.Tool,
        content: unreserved.map((id) => ({
          type: MessageContentBlockType.ToolResult,
          toolUseId: id,
          content: TOOL_RESULT_PENDING_MARKER,
        })),
        visibility: MessageVisibility.Both,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      this.lastToolMessageId = toolMsgId;
    }

    // Prune to keep only the most recent tool executions
    this.pruneOldToolExecutions();
  }

  // Streaming methods for immediate in-memory updates
  startAssistantMessage(id?: string): void {
    // Every model-owned tool_use should be settled before the next assistant
    // message starts; a Pending or Executing one here means a producer skipped
    // settlement, so it is settled now and reported.
    for (const [toolId, execution] of this.toolExecutions) {
      if (
        this.scriptOwnedToolIds.has(toolId) ||
        (execution.status !== ToolCallStatus.Pending &&
          execution.status !== ToolCallStatus.Executing)
      ) {
        continue;
      }
      this.setToolError(
        toolId,
        TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
        toolResultErrorMessage(TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT)
      );
      logWarn('[ConversationStateManager] Force-completed stuck tool', {
        toolId,
        toolName: execution.name,
        state: execution.status,
      });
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
    // Clients receive the plan draft through tool-call progress, not history.
    // Keeping it out of history means no abort, failure, or retry path can
    // persist it or send it back to the model.
    const historyInput =
      toolUse.name === TOOL_LLM_ID_EXIT_SPEC_MODE
        ? Object.fromEntries(
            Object.entries(partialInput).filter(
              ([key]) =>
                key !== EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY &&
                key !== EXIT_SPEC_MODE_PLAN_DRAFT_TRUNCATED_INPUT_KEY
            )
          )
        : partialInput;
    if (Object.keys(historyInput).length === 0) return;
    this.setToolCallInput(toolUse, { ...toolUse.input, ...historyInput });
  }

  /**
   * Append a thinking content delta during streaming.
   * Uses indexed content blocks to preserve order and enable immediate UI updates.
   */
  appendThinkingDelta(
    blockIndex: number,
    delta: string,
    progressUpdate?: boolean
  ): void {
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
        startedAtMs: Date.now(),
      };
      this.streamingContentBlocks.set(blockIndex, block);
    } else if (block.startedAtMs === undefined) {
      block.startedAtMs = Date.now();
    }
    block.content += delta;
    if (progressUpdate) block.progressUpdate = true;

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
      block.isComplete = true;
      block.content = this.canonicalizeCompletedAssistantText(block.content);

      // Sync to message content array so isStreaming: false propagates
      this.syncContentBlocksToMessage();
    }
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
          existingBlock.isComplete = true;
        } else if (!existingBlock && isReplayableReasoning(block)) {
          // Replayable reasoning without text streams no thinking delta, so
          // it first appears here. Track it so syncContentBlocksToMessage keeps
          // it for replay when the message is finalized.
          this.streamingContentBlocks.set(block.index, {
            ...block,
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
          result: toolResultErrorMessage(
            'Not run: the model that requested it declined the turn.'
          ),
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
    geminiNativeContent,
    modelId,
    reasoningEffort,
    toolUses = [],
  }: FinalizeAssistantMessageParams = {}): void {
    if (!this.currentAssistantMessage) return;

    // Streamed partials are display state. The strict parse in sendMessage is
    // the only source of a tool call's executed input, so it replaces them,
    // dropped keys included.
    for (const finalized of toolUses) {
      const toolUse = this.currentAssistantMessage.toolUses.find(
        (t) => t.id === finalized.id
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
      if (!block.isComplete) {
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

    // The next request in this process is planned from this row, so it
    // carries the attribution and replay metadata its transcript copy does.
    // Found by id, so a row added behind it mid-stream does not take them.
    const assistantMessage =
      this.conversationHistory[this.findStreamingAssistantIndex()];
    if (assistantMessage) {
      if (modelId) assistantMessage.modelId = modelId;
      if (reasoningEffort) assistantMessage.reasoningEffort = reasoningEffort;
      if (usedApiProvider !== undefined) {
        assistantMessage.apiProvider = usedApiProvider;
      }
      if (geminiNativeContent) {
        assistantMessage.geminiNativeContent = geminiNativeContent;
      }
      if (openaiMessageId || openaiPhase !== undefined) {
        if (openaiMessageId) assistantMessage.openaiMessageId = openaiMessageId;
        if (openaiPhase !== undefined) {
          assistantMessage.openaiPhase = openaiPhase;
        }
        logInfo(
          '[ConversationStateManager] Stored OpenAI message metadata in assistant message'
        );
      }
    }

    // Create a single message with all tool results at once
    const settledWhileStreaming: Array<[string, ToolSettlement]> = [];
    if (this.currentAssistantMessage.toolUses.length > 0) {
      const toolResults: ToolResultBlock[] =
        this.currentAssistantMessage.toolUses.map((toolUse) => {
          const held = this.pendingToolResults.get(toolUse.id);
          if (held?.isComplete) {
            settledWhileStreaming.push([toolUse.id, held]);
          } else if (wasAborted) {
            // An aborted response's tools never run, so its calls are not
            // pending; seeding them would let the next cancellation sweep
            // re-cancel phantoms.
            this.pendingToolResults.delete(toolUse.id);
          } else {
            this.pendingToolResults.set(toolUse.id, {
              id: toolUse.id,
              content: TOOL_RESULT_PENDING_MARKER,
              isComplete: false,
            });
          }
          return {
            type: MessageContentBlockType.ToolResult,
            toolUseId: toolUse.id,
            content: TOOL_RESULT_PENDING_MARKER,
          };
        });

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
    }

    this.currentAssistantMessage = null;

    // A call Stop settled while the stream was still open had no result block
    // yet; now that it has one, the held result lands as a live result would.
    for (const [toolId, settlement] of settledWhileStreaming) {
      this.settleToolResult(toolId, settlement);
    }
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

  /** Returns the message now holding the result, if a block holds it. */
  updateToolResult(
    toolId: string,
    content: ToolResultContent,
    modelContent: string | undefined,
    respondedBy?: MessageAuthor
  ): string | undefined {
    return this.settleToolResult(toolId, {
      content,
      modelContent,
      respondedBy,
      isError: this.toolExecutions.get(toolId)?.status === ToolCallStatus.Error,
      modelOnly: false,
    })?.carrierId;
  }

  /**
   * Undefined when nothing was left to settle; otherwise the message whose
   * block now holds the settlement, if one does yet.
   */
  private settleToolResult(
    toolId: string,
    settlement: ToolSettlement
  ): SettledToolCall | undefined {
    const { content, modelContent, respondedBy, isError, modelOnly } =
      settlement;
    const pending = this.pendingToolResults.get(toolId);
    // A call of the stream still open has no result block yet; until
    // finalization creates it, a Stop's settlement waits in pendingToolResults.
    const awaitsBlock =
      this.currentAssistantMessage?.toolUses.some((t) => t.id === toolId) ===
      true;
    // Full untruncated result is stored in conversationHistory, in the call's
    // placeholder, whichever message holds it.
    const slot = awaitsBlock ? undefined : this.findPlaceholder(toolId);
    const toolBlock = slot?.block;
    // An aborted stream writes the placeholder block without seeding a pending
    // entry; settling it still has to reach the history the next request reads.
    // Only the reserved marker is unsettled; '' and anything else is terminal.
    if (
      !pending &&
      !awaitsBlock &&
      toolBlock?.content !== TOOL_RESULT_PENDING_MARKER
    ) {
      return undefined;
    }

    // Update tool execution status
    const execution = this.toolExecutions.get(toolId);
    if (execution) {
      const newStatus = isError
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

    if (toolBlock) {
      // The next request is assembled from here.
      toolBlock.content = content;
      if (respondedBy) toolBlock.respondedBy = respondedBy;
      else delete toolBlock.respondedBy;
      if (modelContent !== undefined) toolBlock.modelContent = modelContent;
      else delete toolBlock.modelContent;
      if (isError) toolBlock.isError = true;
      else delete toolBlock.isError;
      if (modelOnly) toolBlock.modelOnly = true;
      else delete toolBlock.modelOnly;
    }

    if (awaitsBlock) {
      this.pendingToolResults.set(toolId, {
        id: toolId,
        isComplete: true,
        ...settlement,
      });
    } else {
      this.pendingToolResults.delete(toolId);
    }

    // Prune old completed tool executions to prevent memory bloat
    this.pruneOldToolExecutions();
    return { carrierId: slot?.messageId };
  }

  /** Returns the settled call, or undefined when the call was already answered. */
  setToolError(
    toolId: string,
    error: string,
    modelContent: ToolResultContent,
    { respondedBy, modelOnly = false }: ToolErrorOptions = {}
  ): SettledToolCall | undefined {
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

    // The caller shaped what the model reads, so it settles as given: a message
    // under the `Error:` envelope, or the content a failed call produced.
    return this.settleToolResult(toolId, {
      content: modelContent,
      modelContent: undefined,
      respondedBy,
      isError: true,
      modelOnly,
    });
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
   * The pending marker block of a call still without an answer, and the
   * message holding it, wherever that message sits.
   */
  private findPlaceholder(
    toolId: string
  ): { block: ToolResultBlock; messageId: string } | undefined {
    let placeholder: { block: ToolResultBlock; messageId: string } | undefined;
    for (const msg of this.conversationHistory) {
      for (const block of msg.content) {
        if (
          block.type !== MessageContentBlockType.ToolResult ||
          block.toolUseId !== toolId ||
          block.content === undefined ||
          block.content === null
        ) {
          continue;
        }
        if (block.content !== TOOL_RESULT_PENDING_MARKER) return undefined;
        placeholder ??= { block, messageId: msg.id };
      }
    }
    return placeholder;
  }

  /**
   * Sets the UI render cutoff message ID.
   * This message and every message before it stay hidden.
   * @param messageId The previous LLM compaction's anchor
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
