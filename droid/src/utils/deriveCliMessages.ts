import {
  MessageContentBlockType,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';
import {
  classifyScriptPresentationBlocks,
  findStreamingScriptBlock,
  getToolResultBlocks,
  getToolResultToolUseId,
  isPendingToolResultMarker,
  isPersistedHookMessage,
  isToolResultError,
  shouldBeVisibleToUI,
  toolResultText,
} from '@factory/utils/messages';

import { ERROR_PREFIX } from '@/constants/constants';
import {
  HookEventName,
  HookExecutionStatus,
  MessageRole,
  MessageType,
  ToolCallStatus,
} from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { deriveVisibleTextHistoryMessages } from '@/utils/deriveVisibleTextHistoryMessages';
import { getHistoryMessageSourceId } from '@/utils/messageUtils';
import { drawsNoTranscriptRow } from '@/utils/transcriptLiveness';
import type { DeriveCliMessagesOptions } from '@/utils/types';

import type {
  FactoryDroidMessage,
  RuntimeContentBlock,
  ToolResultBlock,
  ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import type {
  PersistedHookMessage,
  ScriptPresentationAdapter,
} from '@factory/utils/messages';

const UI_RENDER_CUTOFF_INDICATOR_ID = 'ui-render-cutoff-indicator';

/**
 * Row shown in place of history hidden behind the render cutoff. The copy
 * names the boundary rather than a count: rows skipped on disk at load are
 * not in any store to be counted, so any number would be wrong on resume.
 * The hidden rows stay readable through durable transcript paging.
 */
function createHiddenHistoryIndicator(): HistoryMessage {
  const i18n = getI18n();
  return {
    id: UI_RENDER_CUTOFF_INDICATOR_ID,
    role: MessageRole.System,
    content: `${i18n.t('common:conversation.historyBeforeCheckpointHidden')} ${i18n.t('common:conversation.olderHistoryHint')}`,
    messageType: MessageType.Text,
    visibility: MessageVisibility.UserOnly,
  };
}

function getHookExecutionStatus(
  status: PersistedHookMessage['hookStatus']
): HookExecutionStatus {
  switch (status) {
    case 'executing':
      return HookExecutionStatus.Executing;
    case 'error':
      return HookExecutionStatus.Error;
    case 'completed':
    default:
      return HookExecutionStatus.Completed;
  }
}

const cliScriptPresentationAdapter: ScriptPresentationAdapter<
  FactoryDroidMessage,
  RuntimeContentBlock,
  ToolUseBlock,
  ToolResultBlock
> = {
  getBlocks: (message) =>
    Array.isArray(message.content)
      ? (message.content as RuntimeContentBlock[])
      : undefined,
  getScriptExecution: (toolUse) => toolUse.scriptExecution,
  getToolResult: (block) =>
    block.type === MessageContentBlockType.ToolResult ? block : undefined,
  getToolResultContent: (result) => result.content,
  getToolResultIsError: isToolResultError,
  getToolResultUseId: getToolResultToolUseId,
  getToolUse: (block) =>
    block.type === MessageContentBlockType.ToolUse ? block : undefined,
  getToolUseId: (toolUse) => toolUse.id,
  getToolUseName: (toolUse) => toolUse.name,
};

function isUserTurnMessage(message: FactoryDroidMessage): boolean {
  const blocks = cliScriptPresentationAdapter.getBlocks(message);
  return (
    message.role === 'user' &&
    shouldBeVisibleToUI(message) &&
    blocks !== undefined &&
    blocks.some((block) => block.type === MessageContentBlockType.Text) &&
    !blocks.some((block) => block.type === MessageContentBlockType.ToolResult)
  );
}

/**
 * Given `messages` oldest first, whether the projection keeps each block:
 * every block but the Script lifecycle wrappers whose nested calls stand in
 * for them. Null when it keeps every block.
 */
function classifyKeptBlocks(
  messages: readonly FactoryDroidMessage[]
): ((block: RuntimeContentBlock) => boolean) | null {
  const classification = classifyScriptPresentationBlocks(
    messages,
    cliScriptPresentationAdapter
  );
  if (!classification.requiresFiltering) return null;
  // The status banner reads the source of a Script that is still streaming.
  const streamingScriptBlock = findStreamingScriptBlock(
    messages,
    cliScriptPresentationAdapter,
    classification,
    isUserTurnMessage
  );
  return (block) =>
    block === streamingScriptBlock || classification.shouldKeepBlock(block);
}

/**
 * Given `messages` oldest first, whether the transcript draws each block:
 * not the Script lifecycle wrappers whose nested calls it shows instead,
 * nor calls to tools that draw no row.
 */
export function createTranscriptBlockFilter(
  messages: readonly FactoryDroidMessage[]
): (block: RuntimeContentBlock) => boolean {
  const isKept = classifyKeptBlocks(messages);
  return (block) =>
    (isKept?.(block) ?? true) &&
    !(
      block.type === MessageContentBlockType.ToolUse &&
      drawsNoTranscriptRow(block.name)
    );
}

/**
 * Removes model-facing Script lifecycle wrappers from the CLI projection while
 * preserving Script-owned inner tools. The source messages stay untouched so
 * provider tool-use/result pairing and persisted recovery data remain intact.
 */
function filterScriptWrappersForDisplay(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const isKept = classifyKeptBlocks(messages);
  if (!isKept) return messages;

  const filteredMessages: FactoryDroidMessage[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      filteredMessages.push(message);
      continue;
    }

    const content = message.content.filter(isKept);
    if (content.length === message.content.length) {
      filteredMessages.push(message);
    } else if (
      content.length > 0 ||
      message.content.length === 0 ||
      message.openaiReasoningSummary ||
      message.chatCompletionReasoningContent
    ) {
      filteredMessages.push({ ...message, content });
    }
  }
  return filteredMessages;
}

/**
 * Pure function that converts an array of `FactoryDroidMessage[]` into
 * `HistoryMessage[]` suitable for CLI rendering.
 */
export function deriveCliMessages(
  messages: FactoryDroidMessage[],
  options?: DeriveCliMessagesOptions
): HistoryMessage[] {
  let result: HistoryMessage[] = [];
  const displayMessages = filterScriptWrappersForDisplay(messages);

  // Pre-scan: collect tool results so we can set the correct status on
  // tool_use blocks. Without this, tool_use blocks always get Pending and
  // once Ink's <Static> freezes them, they shimmer forever.
  const completedToolResults = new Set<string>();
  const errorToolResults = new Set<string>();
  for (const msg of displayMessages) {
    for (const tr of getToolResultBlocks(msg)) {
      const toolUseId = getToolResultToolUseId(tr);
      if (!toolUseId) {
        continue;
      }
      // Skip pending placeholders — they mean the tool hasn't executed yet
      if (
        tr.content === undefined ||
        tr.content === null ||
        isPendingToolResultMarker(tr)
      ) {
        continue;
      }
      const isError =
        isToolResultError(tr) ||
        (typeof tr.content === 'string' && tr.content.startsWith(ERROR_PREFIX));
      if (isError) {
        errorToolResults.add(toolUseId);
      } else {
        completedToolResults.add(toolUseId);
      }
    }
  }

  // Convert conversation history to UI messages, filtering by visibility
  displayMessages
    .filter((msg) => shouldBeVisibleToUI(msg))
    .forEach((msg) => {
      const visibility = msg.visibility || MessageVisibility.Both;
      if (isPersistedHookMessage(msg)) {
        result.push({
          id: msg.id,
          role: MessageRole.System,
          content: '',
          messageType: MessageType.HookExecution,
          visibility,
          hookEventName: msg.hookEventName as HookEventName,
          hookMatcher: msg.hookMatcher,
          hookCommands: msg.hookCommands,
          hookStatus: getHookExecutionStatus(msg.hookStatus),
          hookResults: msg.hookResults,
          hookToolCallId: msg.hookToolCallId,
          hookParentId: msg.hookParentId,
          hookOrder: msg.hookOrder,
          hookPreventedAction: msg.hookPreventedAction,
          hiddenFromUserViews: msg.hiddenFromUserViews,
          startTime: msg.hookStartTime ?? msg.createdAt,
          endTime: msg.hookEndTime ?? msg.updatedAt,
          isParallelExecution: msg.isParallelExecution,
          parallelGroupId: msg.parallelGroupId,
        });
        return;
      }

      for (const toolResult of getToolResultBlocks(msg)) {
        const toolUseId = getToolResultToolUseId(toolResult);
        if (!toolUseId) {
          continue;
        }
        if (isPendingToolResultMarker(toolResult)) {
          continue;
        }
        result.push({
          id: msg.id,
          sourceMessageId: msg.id,
          role: MessageRole.Tool,
          content: toolResultText(toolResult.content, 'placeholder'),
          messageType: MessageType.ToolResult,
          visibility,
          toolCallId: toolUseId,
          toolCallStatus: errorToolResults.has(toolUseId)
            ? ToolCallStatus.Error
            : undefined,
        });
      }

      if (msg.role === 'user' || msg.role === 'system') {
        result.push(...deriveVisibleTextHistoryMessages(msg));
      } else if (msg.role === 'assistant') {
        if (typeof msg.content === 'string') {
          result.push({
            id: msg.id,
            role: MessageRole.Assistant,
            content: msg.content,
            messageType: MessageType.Markdown,
            visibility: msg.visibility || MessageVisibility.Both,
          });
        } else if (Array.isArray(msg.content)) {
          // Handle legacy thinking content (older sessions before interleaved thinking)
          const hasThinkingInContent = msg.content.some(
            (b) =>
              b.type === MessageContentBlockType.Thinking ||
              b.type === MessageContentBlockType.RedactedThinking
          );
          if (!hasThinkingInContent) {
            if (msg.openaiReasoningSummary) {
              result.push({
                id: `${msg.id}-reasoning-legacy`,
                sourceMessageId: msg.id,
                role: MessageRole.Assistant,
                content: msg.openaiReasoningSummary,
                messageType: MessageType.Thinking,
                visibility: msg.visibility || MessageVisibility.Both,
                thinkingBlock: {
                  type: 'thinking',
                  thinking: msg.openaiReasoningSummary,
                  signature: msg.openaiEncryptedContent
                    ? JSON.stringify({
                        reasoning_id: msg.openaiReasoningId,
                      })
                    : undefined,
                  index: 0,
                },
              });
            } else if (msg.chatCompletionReasoningContent) {
              result.push({
                id: `${msg.id}-reasoning-legacy`,
                sourceMessageId: msg.id,
                role: MessageRole.Assistant,
                content: msg.chatCompletionReasoningContent,
                messageType: MessageType.Thinking,
                visibility: msg.visibility || MessageVisibility.Both,
                thinkingBlock: {
                  type: 'thinking',
                  thinking: msg.chatCompletionReasoningContent,
                  signature: undefined,
                  index: 0,
                },
              });
            }
          }

          // Use separate counters for each block type to ensure stable IDs
          let thinkingCounter = 0;
          let textCounter = 0;

          // Streaming text/thinking blocks are hidden (or shown live when
          // `renderStreamingBlocks` is set) below and materialize in full
          // BEFORE this message's tool rows in display order; surface that on
          // the tool rows so the transcript ledger can wait for them.
          const hasStreamingBlocks = (
            msg.content as RuntimeContentBlock[]
          ).some(
            (block) =>
              (block.type === MessageContentBlockType.Thinking ||
                block.type === MessageContentBlockType.Text) &&
              block.isStreaming === true
          );
          const renderStreamingBlocks = options?.renderStreamingBlocks === true;
          (msg.content as RuntimeContentBlock[]).forEach((block) => {
            if (block.type === MessageContentBlockType.Thinking) {
              // Streaming thinking is hidden until THINKING_TEXT_COMPLETE
              // marks isStreaming=false unless live rendering is enabled.
              if (block.isStreaming && !renderStreamingBlocks) {
                logInfo(
                  '[deriveCliMessages] Skipping streaming thinking block',
                  {
                    messageId: msg.id,
                    length: block.thinking?.length ?? 0,
                  }
                );
                return;
              }
              // Nothing to show; OpenAI reasoning items without a summary are
              // kept in content only so they can be replayed to the model.
              if (!block.thinking?.trim()) {
                return;
              }

              const thinkingIndex = thinkingCounter++;

              result.push({
                id: `${msg.id}-thinking-${thinkingIndex}`,
                sourceMessageId: msg.id,
                role: MessageRole.Assistant,
                content: block.thinking || '',
                messageType: MessageType.Thinking,
                visibility: msg.visibility || MessageVisibility.Both,
                ...(block.isStreaming && { isStreaming: true }),
                thinkingBlock: {
                  type: 'thinking',
                  thinking: block.thinking,
                  signature: block.signature,
                  durationMs: block.durationMs,
                  index: thinkingIndex,
                },
              });
            } else if (
              block.type === MessageContentBlockType.RedactedThinking
            ) {
              const thinkingIndex = thinkingCounter++;

              result.push({
                id: `${msg.id}-thinking-${thinkingIndex}`,
                sourceMessageId: msg.id,
                role: MessageRole.Assistant,
                content: '[Redacted]',
                messageType: MessageType.Thinking,
                visibility: msg.visibility || MessageVisibility.Both,
                thinkingBlock: {
                  type: 'redacted_thinking',
                  data: block.data,
                  index: thinkingIndex,
                },
              });
            } else if (block.type === MessageContentBlockType.Text) {
              // Streaming text is hidden until ASSISTANT_TEXT_COMPLETE
              // marks isStreaming=false unless live rendering is enabled.
              if (block.isStreaming && !renderStreamingBlocks) {
                logInfo('[deriveCliMessages] Skipping streaming text block', {
                  messageId: msg.id,
                  length: block.text?.length ?? 0,
                });
                return;
              }

              // Skip empty text blocks
              if (!block.text || block.text.trim() === '') {
                return;
              }

              const textIndex = textCounter++;
              result.push({
                id: `${msg.id}-text-${textIndex}`,
                sourceMessageId: msg.id,
                role: MessageRole.Assistant,
                content: block.text,
                messageType: MessageType.Markdown,
                visibility: msg.visibility || MessageVisibility.Both,
                ...(block.isStreaming && { isStreaming: true }),
              });
            } else if (block.type === MessageContentBlockType.ToolUse) {
              let toolMessage = `Executing ${block.name}...`;

              if (block.name === 'Create') {
                const input = block.input as { file_path?: string };
                toolMessage = `Creating ${input.file_path || 'file'}...`;
              } else if (block.name === 'Read') {
                const input = block.input as { file_path?: string };
                toolMessage = `Reading ${input.file_path || 'file'}...`;
              } else if (block.name === 'Execute') {
                const input = block.input as { command?: string };
                toolMessage = `Executing: ${input.command || 'command'}...`;
              } else if (block.name === 'LS') {
                const input = block.input as { directory_path?: string };
                toolMessage = `Listing ${input.directory_path || 'directory'}...`;
              }

              const toolStatus = errorToolResults.has(block.id)
                ? ToolCallStatus.Error
                : completedToolResults.has(block.id)
                  ? ToolCallStatus.Completed
                  : ToolCallStatus.Pending;

              result.push({
                id: block.id,
                sourceMessageId: msg.id,
                role: MessageRole.Tool,
                content: toolMessage,
                messageType: MessageType.ToolCall,
                visibility: msg.visibility || MessageVisibility.Both,
                toolCallStatus: toolStatus,
                toolCallId: block.id,
                // Tools in one assistant message form one batch; the transcript
                // hoist (CLI-1433) relies on batch identity to prove
                // siblinghood, mirroring ConversationStateManager's local path.
                toolBatchId: msg.id,
                sourceMessageStreaming: hasStreamingBlocks || undefined,
                toolName: block.name,
                toolInput: block.input,
                isScriptOwned: block.scriptExecution !== undefined || undefined,
              });
            }
          });
        }
      }
    });

  // Apply UI render cutoff if set (from compaction).
  //
  // When CLI progressive rendering prunes pre-cutoff messages from the store,
  // they are no longer in `result` to be seen positionally, so the pruned
  // count is passed in via `uiRenderHiddenMessageCount`; either signal means
  // history is hidden behind the boundary.
  const cutoffId = options?.uiRenderCutoffMessageId;
  if (cutoffId) {
    let cutoffIndex = result.findIndex((msg) => msg.id === cutoffId);
    if (cutoffIndex < 0) {
      // Non-user anchors (assistant/tool messages) derive rows with suffixed
      // ids (`{id}-thinking-0`, `{id}-text-0`), so resolve by prefix before
      // treating the anchor as missing.
      cutoffIndex = result.findIndex((msg) =>
        String(msg.id).startsWith(`${cutoffId}-`)
      );
    }
    if (cutoffIndex < 0) {
      const rawCutoffIndex = messages.findIndex((msg) => msg.id === cutoffId);
      if (rawCutoffIndex >= 0) {
        // The boundary itself may be a filtered Script wrapper. Resolve it to
        // the first derived row at or after that raw occurrence, or to the end
        // of the projection when the retained tail is wrapper-only.
        const rawMessageIndexById = new Map(
          messages.map((message, index) => [message.id, index])
        );
        cutoffIndex = result.findIndex(
          (msg) =>
            (rawMessageIndexById.get(getHistoryMessageSourceId(msg)) ?? -1) >=
            rawCutoffIndex
        );
        if (cutoffIndex < 0) cutoffIndex = result.length;
      }
    }
    if (cutoffIndex < 0) {
      // Only a resolvable boundary may hide history, so an unresolved one
      // renders the whole window.
      options?.onUnresolvedUiRenderCutoff?.(cutoffId, result.length);
    } else {
      const hidesHistory =
        cutoffIndex > 0 || (options?.uiRenderHiddenMessageCount ?? 0) > 0;
      const tail = result.slice(cutoffIndex);
      result = hidesHistory ? [createHiddenHistoryIndicator(), ...tail] : tail;
    }
  }

  return result;
}
