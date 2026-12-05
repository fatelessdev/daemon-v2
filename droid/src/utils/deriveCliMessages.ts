import { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';
import {
  isWorkstreamSetupMessage,
  MessageContentBlockType,
  MessageVisibility,
  findToolAnswers,
  findUnrunToolCalls,
  getSessionRename,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { TOOL_LLM_ID_GENERATE_IMAGE } from '@factory/droid-sdk-core/protocol/tools';
import { logInfo } from '@factory/logging';
import {
  projectProgressUpdatesAsText,
  classifyScriptPresentationBlocks,
  getToolResultBlocks,
  getToolResultToolUseId,
  isPendingToolResultMarker,
  isPersistedHookMessage,
  isToolResultError,
  shouldBeVisibleToUI,
  toolResultText,
} from '@factory/utils/messages';
import { mentionsToText } from '@factory/utils/text';

import { shownHookMessage } from '@/components/hookDisplayUtils';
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
import type { ImageAttachment } from '@/types/types';
import {
  deriveVisibleTextHistoryMessages,
  textRowIdentity,
} from '@/utils/deriveVisibleTextHistoryMessages';
import { isDecodableImageMediaType } from '@/utils/images/compressForLLM';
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
  ScriptPresentationClassifier,
} from '@factory/utils/messages';

const UI_RENDER_CUTOFF_INDICATOR_ID = 'ui-render-cutoff-indicator';

/**
 * Row shown in place of history hidden behind the render cutoff. The copy
 * names the boundary rather than a count: rows skipped on disk at load are
 * not in any store to be counted, so any number would be wrong on resume.
 * The hidden rows stay readable through durable transcript paging.
 */
export function createHiddenHistoryIndicator(
  hiddenThroughMessageId: string
): HistoryMessage {
  const i18n = getI18n();
  return {
    id: UI_RENDER_CUTOFF_INDICATOR_ID,
    hiddenThroughMessageId,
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

function getMessageBlocks(
  message: FactoryDroidMessage
): RuntimeContentBlock[] | undefined {
  return Array.isArray(message.content)
    ? (message.content as RuntimeContentBlock[])
    : undefined;
}

function isUserTurnMessage(message: FactoryDroidMessage): boolean {
  const blocks = getMessageBlocks(message);
  return (
    message.role === 'user' &&
    shouldBeVisibleToUI(message) &&
    !isWorkstreamSetupMessage(message) &&
    blocks !== undefined &&
    blocks.some((block) => block.type === MessageContentBlockType.Text) &&
    !blocks.some((block) => block.type === MessageContentBlockType.ToolResult)
  );
}

const cliScriptPresentationAdapter: ScriptPresentationAdapter<
  FactoryDroidMessage,
  RuntimeContentBlock,
  ToolUseBlock,
  ToolResultBlock
> = {
  getBlocks: getMessageBlocks,
  getScriptExecution: (toolUse) => toolUse.scriptExecution,
  getToolResult: (block) =>
    block.type === MessageContentBlockType.ToolResult ? block : undefined,
  getToolResultContent: (result) => result.content,
  getToolResultIsError: isToolResultError,
  getToolResultModelOnly: (result) => result.modelOnly,
  getToolResultUseId: getToolResultToolUseId,
  getToolUse: (block) =>
    block.type === MessageContentBlockType.ToolUse ? block : undefined,
  getToolUseId: (toolUse) => toolUse.id,
  getToolUseName: (toolUse) => toolUse.name,
  isUserTurn: isUserTurnMessage,
  isTranscriptEvent: (message) => getSessionRename(message) !== undefined,
};

/**
 * Decodable image blocks of one tool result as transcript attachments. Other
 * image types have no in-process decoder and stay text placeholders.
 */
function toolResultImages(
  messageId: string,
  toolUseId: string | undefined,
  content: ToolResultBlock['content']
): ImageAttachment[] {
  if (!Array.isArray(content)) return [];
  const images: ImageAttachment[] = [];
  for (const block of content) {
    if (
      block.type !== MessageContentBlockType.Image ||
      !isDecodableImageMediaType(block.source.mediaType)
    ) {
      continue;
    }
    images.push({
      // One message can carry several results, so the ID names the result too.
      id: `${messageId}-${toolUseId}-img-${images.length}`,
      filename: '',
      path: '',
      size: block.source.data.length,
      mimeType: block.source.mediaType,
      base64Data: block.source.data,
    });
  }
  return images;
}

/** The row of the images a Script showed with `image()`, and nothing else. */
export function isScriptOutputImagesMessage(
  message: HistoryMessage
): message is HistoryMessage & { images: ImageAttachment[] } {
  return (
    message.role === MessageRole.Tool &&
    message.messageType === MessageType.Text &&
    message.images !== undefined
  );
}

type CliScriptPresentation = ScriptPresentationClassifier<
  FactoryDroidMessage,
  RuntimeContentBlock,
  ToolUseBlock,
  ToolResultBlock
>;

/**
 * Given the classification of `messages` oldest first, whether the projection
 * keeps each block: every block but the Script lifecycle wrappers whose nested
 * calls stand in for them. Null when it keeps every block.
 */
function classifyKeptBlocks(
  classification: CliScriptPresentation
): ((block: RuntimeContentBlock) => boolean) | null {
  if (!classification.requiresFiltering) return null;
  // The status banner reads the source of a Script that is still streaming.
  const streamingScriptBlock = classification.streamingScript()?.block;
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
  const isKept = classifyKeptBlocks(
    classifyScriptPresentationBlocks(messages, cliScriptPresentationAdapter)
  );
  return (block) =>
    (isKept?.(block) ?? true) &&
    !(
      block.type === MessageContentBlockType.ToolUse &&
      drawsNoTranscriptRow(block.name)
    );
}

interface ScriptDisplayProjection {
  messages: FactoryDroidMessage[];
  /**
   * The images each Script showed with `image()`, keyed by the message that
   * carries its hidden lifecycle result.
   */
  scriptOutputImages: ReadonlyMap<string, ImageAttachment[]>;
}

/**
 * Removes model-facing Script lifecycle wrappers from the CLI projection while
 * preserving Script-owned inner tools. The source messages stay untouched so
 * provider tool-use/result pairing and persisted recovery data remain intact.
 */
function filterScriptWrappersForDisplay(
  messages: FactoryDroidMessage[],
  classification: CliScriptPresentation
): ScriptDisplayProjection {
  const scriptOutputImages = new Map<string, ImageAttachment[]>();
  const isKept = classifyKeptBlocks(classification);
  if (!isKept) return { messages, scriptOutputImages };

  const filteredMessages: FactoryDroidMessage[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      filteredMessages.push(message);
      continue;
    }

    const content = message.content.filter(isKept);
    if (content.length === message.content.length) {
      filteredMessages.push(message);
      continue;
    }
    const images = message.content.flatMap((block) =>
      block.type === MessageContentBlockType.ToolResult &&
      classification.getToolResultOwnership(block) === 'wrapper'
        ? toolResultImages(
            message.id,
            getToolResultToolUseId(block),
            block.content
          )
        : []
    );
    if (images.length > 0) scriptOutputImages.set(message.id, images);
    if (
      content.length > 0 ||
      images.length > 0 ||
      message.content.length === 0 ||
      message.openaiReasoningSummary ||
      message.chatCompletionReasoningContent
    ) {
      filteredMessages.push({ ...message, content });
    }
  }
  return { messages: filteredMessages, scriptOutputImages };
}

function isErroredToolResult(toolResult: ToolResultBlock): boolean {
  return (
    isToolResultError(toolResult) ||
    (typeof toolResult.content === 'string' &&
      toolResult.content.startsWith(ERROR_PREFIX))
  );
}

/**
 * Pure function that converts an array of `FactoryDroidMessage[]` into
 * `HistoryMessage[]` suitable for CLI rendering.
 */
export function deriveCliMessages(
  messages: FactoryDroidMessage[],
  options?: DeriveCliMessagesOptions
): HistoryMessage[] {
  const result: HistoryMessage[] = [];
  const classification = classifyScriptPresentationBlocks(
    messages,
    cliScriptPresentationAdapter
  );
  const { messages: scriptFilteredMessages, scriptOutputImages } =
    filterScriptWrappersForDisplay(messages, classification);
  const displayMessages = scriptFilteredMessages.map(
    projectProgressUpdatesAsText
  );

  // Pre-scan: a tool_use row takes its status from its call's answer, and an
  // ended-early reply's unanswered call reads as settled without running.
  // Without this, tool_use blocks always get Pending and once Ink's <Static>
  // freezes them, they shimmer forever.
  const answers = findToolAnswers(displayMessages);
  const unrunIds = findUnrunToolCalls(displayMessages, answers);

  // Convert conversation history to UI messages, filtering by visibility. A
  // workstream's setup row is shown only by clients that draw it as a card.
  displayMessages
    .filter((msg) => shouldBeVisibleToUI(msg) && !isWorkstreamSetupMessage(msg))
    .forEach((msg) => {
      const visibility = msg.visibility || MessageVisibility.Both;
      if (isPersistedHookMessage(msg)) {
        const hookMessage = shownHookMessage({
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
        if (hookMessage) result.push(hookMessage);
        return;
      }

      for (const toolResult of getToolResultBlocks(msg)) {
        const toolUseId = getToolResultToolUseId(toolResult);
        if (!toolUseId || isPendingToolResultMarker(toolResult)) {
          continue;
        }
        // A later result under an answered id never replaces the answer the
        // model was given.
        const answer = answers.get(toolUseId);
        if (answer && answer.block !== toolResult) {
          continue;
        }
        // Images a tool returns are the model's to inspect, so the transcript
        // draws only those a Script passes to image() (from its hidden result)
        // and the pictures a direct GenerateImage call makes.
        const images =
          classification.getToolResultOwnership(toolResult) === 'direct' &&
          classification.getToolResultToolName(toolResult) ===
            TOOL_LLM_ID_GENERATE_IMAGE
            ? toolResultImages(msg.id, toolUseId, toolResult.content)
            : [];
        result.push({
          id: msg.id,
          sourceMessageId: msg.id,
          role: MessageRole.Tool,
          content: toolResultText(toolResult.content, 'placeholder'),
          ...(images.length > 0 ? { images } : {}),
          messageType: MessageType.ToolResult,
          visibility,
          toolCallId: toolUseId,
          toolCallStatus: isErroredToolResult(toolResult)
            ? ToolCallStatus.Error
            : undefined,
        });
      }

      const scriptImages = scriptOutputImages.get(msg.id);
      if (scriptImages) {
        result.push({
          id: `${msg.id}-script-images`,
          sourceMessageId: msg.id,
          role: MessageRole.Tool,
          content: '',
          images: scriptImages,
          messageType: MessageType.Text,
          visibility,
        });
      }

      if (msg.role === 'user' || msg.role === 'system') {
        result.push(
          ...deriveVisibleTextHistoryMessages(msg, options?.renameNoun)
        );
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
                ...textRowIdentity(msg.id, textIndex),
                role: MessageRole.Assistant,
                // Drawing, measuring, selecting and clicking all read this
                // row, so its mention links are labels before any of them.
                content: mentionsToText(block.text),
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

              const answer = answers.get(block.id)?.block;
              const unrun = unrunIds.has(block.id);
              const toolStatus = !answer
                ? unrun
                  ? ToolCallStatus.Error
                  : ToolCallStatus.Pending
                : isErroredToolResult(answer)
                  ? ToolCallStatus.Error
                  : ToolCallStatus.Completed;

              result.push({
                id: block.id,
                sourceMessageId: msg.id,
                role: MessageRole.Tool,
                content: toolMessage,
                messageType: MessageType.ToolCall,
                visibility: msg.visibility || MessageVisibility.Both,
                toolCallStatus: toolStatus,
                toolCallId: block.id,
                toolExecutionPhase: unrun
                  ? ToolExecutionLifecyclePhase.SettledWithoutExecution
                  : undefined,
                // Tools in one assistant message form one batch; the transcript
                // hoist (CLI-1433) relies on batch identity to prove
                // siblinghood, mirroring ConversationStateManager's local path.
                toolBatchId: msg.id,
                awaitsEarlierRows: hasStreamingBlocks || undefined,
                toolName: block.name,
                toolInput: block.input,
                scriptExecution: block.scriptExecution,
                scriptOracle: block.scriptOracle,
              });
            }
          });
        }
      }
    });

  return result;
}
