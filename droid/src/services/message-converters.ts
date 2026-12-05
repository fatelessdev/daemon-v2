import Anthropic from '@anthropic-ai/sdk';
/**
 * CLI-local message conversion helpers. Follow-up PRs should relocate:
 *   - Anthropic provider converter + streaming-block converter → droid-core
 *   - LocallyPersisted forward converter → `@factory/common/session/jsonl`
 * The PDF helpers stay here (disk-backed, CLI-only).
 */

import {
  LOCALLY_PERSISTED_MESSAGE_FIELDS,
  type LocallyPersistedDocumentBlock,
  type LocallyPersistedDroidMessage,
  type LocallyPersistedImageBlock,
  type LocallyPersistedTextBlock,
  type LocallyPersistedToolResultBlock,
  type LocallyPersistedToolUseBlock,
} from '@factory/common/session';
import { ANTHROPIC_TOOL_NAME_MAX_LENGTH } from '@factory/droid-core/llms/client/constants';
import { StreamingContentBlockType } from '@factory/droid-core/llms/client/enums';
import { isAnthropicSignedThinking } from '@factory/droid-core/llms/client/message-preparation';
import {
  hasOpenAIReasoningReplayItem,
  readChatCompletionReasoningDetails,
} from '@factory/droid-core/llms/client/openai-reasoning';
import { sanitizeToolNameForProvider } from '@factory/droid-core/llms/client/tool-call-ids';
import { normalizeImageMediaType } from '@factory/droid-core/messages/utils';
import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  type ContentBlock,
  type DocumentBlock,
  DocumentSourceType,
  type FactoryDroidMessage,
  type FactoryDroidMessageWithCaching,
  isSystemNotice,
  type MessageAuthor,
  MessageContentBlockType,
  MessageRole,
  type RedactedThinkingBlock,
  systemNoticeMarker,
  type ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { sanitizeToolCallId } from '@/utils/toolCallIdSanitization';

import type {
  DocumentBlockParam,
  ImageBlockParam,
  TextBlockParam,
  ToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/messages/messages';
import type { LocallyPersistedScriptCall } from '@factory/common/session/jsonl';
import type {
  StreamingContentBlock,
  ToolUse,
} from '@factory/droid-core/llms/client/types';

const convertTextBlock = (
  block: Extract<ContentBlock, { type: 'text' }>
): LocallyPersistedTextBlock => {
  const result: LocallyPersistedTextBlock = {
    type: 'text',
    text: block.text,
  };

  return result;
};

const convertImageBlock = (
  block: Extract<ContentBlock, { type: 'image' }>
): LocallyPersistedImageBlock => {
  const result: LocallyPersistedImageBlock = {
    type: 'image',
    source: {
      type: 'base64',
      data: block.source.data,
      media_type: block.source.mediaType,
    },
  };

  return result;
};

const convertToolResultContentBlock = (
  block: Extract<ContentBlock, { type: 'text' | 'image' }>
): LocallyPersistedTextBlock | LocallyPersistedImageBlock =>
  block.type === 'text' ? convertTextBlock(block) : convertImageBlock(block);

export function convertDroidMessageWithCachingContentToAnthropicContent(
  content: FactoryDroidMessageWithCaching['content']
): Anthropic.MessageParam['content'] {
  if (typeof content === 'string') {
    return content;
  }

  return content.flatMap((block) => {
    switch (block.type) {
      case MessageContentBlockType.Text:
        return {
          ...convertTextBlock(block),
          ...(block.cache_control
            ? { cache_control: block.cache_control }
            : {}),
        };
      case MessageContentBlockType.Image:
        return {
          ...convertImageBlock(block),
          ...(block.cache_control
            ? { cache_control: block.cache_control }
            : {}),
        };
      case MessageContentBlockType.Thinking: {
        // Defense-in-depth: non-Anthropic thinking blocks should have been
        // filtered in prepareMessagesWithCaching, but if they slip through,
        // convert them to text to avoid API rejection
        const isNonAnthropicSignature =
          (block.signatureProvider &&
            block.signatureProvider !== ModelProvider.ANTHROPIC) ||
          (!block.signatureProvider && block.signature?.startsWith('{'));
        if (isNonAnthropicSignature) {
          const text = block.thinking?.trim() || '';
          if (!text) {
            return [];
          }
          return {
            type: 'text' as const,
            text,
            ...(block.cache_control
              ? { cache_control: block.cache_control }
              : {}),
          };
        }
        return {
          type: 'thinking',
          signature: block.signature,
          thinking: block.thinking,
          ...(block.cache_control
            ? { cache_control: block.cache_control }
            : {}),
        };
      }
      case MessageContentBlockType.RedactedThinking:
        return {
          type: 'redacted_thinking',
          data: block.data,
          ...(block.cache_control
            ? { cache_control: block.cache_control }
            : {}),
        };
      case MessageContentBlockType.ToolUse: {
        const sanitizedId = sanitizeToolCallId(block.id);
        const result: LocallyPersistedToolUseBlock = {
          type: 'tool_use',
          // Use sanitized ID; fall back to a deterministic placeholder when
          // the ID is empty/whitespace-only so we never emit an invalid ID.
          id: sanitizedId || 'unknown_tool_id',
          // Historical tool_use blocks emitted before provider-safe tool name
          // sanitization can exceed provider limits or contain invalid chars,
          // so sanitize replayed names before sending them back to Anthropic.
          name: sanitizeToolNameForProvider(
            block.name,
            ANTHROPIC_TOOL_NAME_MAX_LENGTH
          ),
          input: block.input,
          ...(block.cache_control
            ? { cache_control: block.cache_control }
            : {}),
        };

        return result;
      }
      case MessageContentBlockType.ToolResult: {
        const sanitizedId = sanitizeToolCallId(block.toolUseId);
        const result: ToolResultBlockParam = {
          type: 'tool_result',
          tool_use_id: sanitizedId || 'unknown_tool_id',
        };

        if (block.isError !== undefined) {
          result.is_error = block.isError;
        }

        if (block.content !== undefined) {
          if (typeof block.content === 'string') {
            result.content = block.content;
          } else {
            // Map tool result content, converting DocumentBlocks to native Anthropic format
            const mappedContent: Array<
              TextBlockParam | ImageBlockParam | DocumentBlockParam
            > = [];

            for (const innerBlock of block.content) {
              // Anthropic rejects the whole request when an is_error result
              // carries anything but text.
              if (
                block.isError &&
                innerBlock.type !== MessageContentBlockType.Text
              ) {
                mappedContent.push({
                  type: 'text' as const,
                  text: `[${innerBlock.type} omitted: error tool results accept text only]`,
                });
              } else if (
                innerBlock.type === MessageContentBlockType.Document &&
                innerBlock.source.type === DocumentSourceType.Base64 &&
                innerBlock.source.mediaType === 'application/pdf' &&
                innerBlock.source.data
              ) {
                mappedContent.push({
                  type: 'document' as const,
                  source: {
                    type: 'base64' as const,
                    media_type: 'application/pdf' as const,
                    data: innerBlock.source.data,
                  },
                  ...(innerBlock.source.name && {
                    title: innerBlock.source.name,
                  }),
                });
              } else if (innerBlock.type === MessageContentBlockType.Text) {
                mappedContent.push({
                  type: 'text' as const,
                  text: innerBlock.text,
                });
              } else if (
                innerBlock.type === MessageContentBlockType.Image &&
                innerBlock.source.type === 'base64'
              ) {
                mappedContent.push({
                  type: 'image' as const,
                  source: {
                    type: 'base64' as const,
                    data: innerBlock.source.data,
                    media_type: innerBlock.source.mediaType,
                  },
                });
              }
            }

            result.content = mappedContent;
          }
        }
        if (block.cache_control) {
          result.cache_control = block.cache_control;
        }

        return result;
      }
      case MessageContentBlockType.Document: {
        // Send native PDF document blocks to Anthropic
        if (
          block.source.type === DocumentSourceType.Base64 &&
          block.source.mediaType === 'application/pdf' &&
          block.source.data
        ) {
          return {
            type: 'document' as const,
            source: {
              type: 'base64' as const,
              media_type: 'application/pdf' as const,
              data: block.source.data,
            },
            ...(block.source.name && { title: block.source.name }),
            ...(block.cache_control
              ? { cache_control: block.cache_control }
              : {}),
          };
        }
        // Fallback to text for non-PDF documents or PDFs without base64 data
        const fileContent =
          block.source.mediaType === 'application/pdf'
            ? block.source.parsedData
            : block.source.data;
        const filename = block.source.name ?? 'unknown';
        const fileContext = fileContent
          ? `<attached-file name="${filename}" type="${block.source.mediaType}">\n${fileContent}\n</attached-file>`
          : `<attached-file name="${filename}" type="${block.source.mediaType}">[File content unavailable]</attached-file>`;
        return {
          type: 'text',
          text: fileContext,
        };
      }
      default: {
        const exhaustiveCheck: never = block;
        return exhaustiveCheck;
      }
    }
  });
}

/** Converts persisted Droid messages into Anthropic SDK message parameters. */
export function convertDroidMessagesToAnthropic(
  messages: FactoryDroidMessage[]
): Anthropic.MessageParam[] {
  return messages.map((message) => ({
    role:
      message.role === MessageRole.Assistant
        ? MessageRole.Assistant
        : MessageRole.User,
    content: convertDroidMessageWithCachingContentToAnthropicContent(
      message.content
    ),
  }));
}

export function convertDroidMessageContentToLocallyPersistedMessageContent(
  content: FactoryDroidMessage['content']
): LocallyPersistedDroidMessage['content'] {
  if (typeof content === 'string') {
    return content;
  }

  return content.map((block) => {
    switch (block.type) {
      case MessageContentBlockType.Text:
        return convertTextBlock(block);
      case MessageContentBlockType.Image:
        return convertImageBlock(block);
      case MessageContentBlockType.Thinking:
        return {
          type: 'thinking',
          signature: block.signature,
          ...(block.signatureProvider && {
            signatureProvider: block.signatureProvider,
          }),
          ...(block.durationMs !== undefined && {
            durationMs: block.durationMs,
          }),
          ...(block.progressUpdate && { progressUpdate: true }),
          thinking: block.thinking,
        };
      case MessageContentBlockType.RedactedThinking:
        return {
          type: 'redacted_thinking',
          data: block.data,
        };
      case MessageContentBlockType.ToolUse: {
        const result: LocallyPersistedToolUseBlock = {
          type: 'tool_use',
          id: block.id,
          name: block.name,
          input: block.input,
        };

        if (block.thoughtSignature) {
          result.thought_signature = block.thoughtSignature;
        }

        if (block.namespace) {
          result.namespace = block.namespace;
        }

        if (block.scriptExecution) {
          result.script_execution = {
            run_id: block.scriptExecution.runId,
            outer_tool_use_id: block.scriptExecution.outerToolUseId,
            ...(block.scriptExecution.seen === undefined
              ? {}
              : { seen: block.scriptExecution.seen }),
          };
        }

        return result;
      }
      case MessageContentBlockType.ToolResult: {
        const result: LocallyPersistedToolResultBlock = {
          type: 'tool_result',
          tool_use_id: block.toolUseId,
        };

        if (block.isError !== undefined) {
          result.is_error = block.isError;
        }

        if (block.modelContent !== undefined) {
          result.model_content = block.modelContent;
        }

        if (block.content !== undefined) {
          if (typeof block.content === 'string') {
            result.content = block.content;
          } else {
            // Filter to text/image blocks only -- DocumentBlocks are not persisted
            // (large binary data handled separately via PDF data persistence on disk)
            const persistable = block.content.filter(
              (c): c is Extract<ContentBlock, { type: 'text' | 'image' }> =>
                c.type === MessageContentBlockType.Text ||
                c.type === MessageContentBlockType.Image
            );
            result.content = persistable.map((innerBlock) =>
              convertToolResultContentBlock(innerBlock)
            );
          }
        }

        return result;
      }
      case MessageContentBlockType.Document: {
        // Preserve document block as-is for local persistence
        const docBlock = block;
        const result: LocallyPersistedDocumentBlock =
          docBlock.source.mediaType === 'application/pdf'
            ? {
                type: 'document',
                source: {
                  type: 'base64',
                  media_type: 'application/pdf',
                  data: '', // Ensure this is an empty str for now since the actual file data is persisted elsewhere
                  parsed_data: docBlock.source.parsedData,
                  name: docBlock.source.name,
                  path: docBlock.source.path,
                },
              }
            : {
                type: 'document',
                source: {
                  type: 'text',
                  media_type: 'text/plain',
                  data: docBlock.source.data,
                  name: docBlock.source.name,
                  mime: docBlock.source.mime,
                },
              };
        return result;
      }
      default: {
        const exhaustiveCheck: never = block;
        return exhaustiveCheck;
      }
    }
  });
}

const pickDefinedFields = <T, K extends readonly (keyof T)[]>(
  source: T,
  keys: K
): Pick<T, K[number]> => {
  const result = {} as Pick<T, K[number]>;
  for (const key of keys) {
    if (source[key] !== undefined) {
      result[key] = source[key];
    }
  }
  return result;
};

/**
 * Forward (write-path) counterpart of `convertMessageEventToFactoryDroidMessage`
 * in `@factory/common/session/jsonl`: projects an in-memory message onto the
 * locally persisted JSONL shape. Passthrough fields are driven by
 * LOCALLY_PERSISTED_MESSAGE_FIELDS so a new persisted field is a key-list
 * addition, not an edit to a hand-maintained copy that can silently drop it.
 * Nested calls' sites and steps, model-only results, and who
 * answered each call are written beside their blocks, not in them, because
 * released readers parse persisted tool_use and tool_result blocks strictly.
 */
export function convertFactoryDroidMessageToLocallyPersistedMessage(
  message: FactoryDroidMessage
): LocallyPersistedDroidMessage {
  const scriptCalls: [string, LocallyPersistedScriptCall][] = [];
  const toolUseIds = new Set<string>();
  const respondedBy: [string, MessageAuthor][] = [];
  const modelOnlyToolResults: string[] = [];
  if (typeof message.content !== 'string') {
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolUse) {
        const { site, step } = block.scriptExecution ?? {};
        // The load path gives an entry to the first tool use with its id.
        if (site !== undefined && !toolUseIds.has(block.id)) {
          scriptCalls.push([block.id, { site, ...(step && { step }) }]);
        }
        toolUseIds.add(block.id);
      }
      if (block.type !== MessageContentBlockType.ToolResult) continue;
      if (block.respondedBy) {
        respondedBy.push([block.toolUseId, block.respondedBy]);
      }
      if (block.modelOnly) modelOnlyToolResults.push(block.toolUseId);
    }
  }
  return {
    // Tool-result messages persist as User; the read path re-derives Tool
    // from the tool_result content blocks.
    role:
      message.role === MessageRole.Assistant
        ? MessageRole.Assistant
        : MessageRole.User,
    // Before content: session-index's locateMatches reads a line's fields only
    // up to its last match, so a marker after content would credit the notice
    // to the user.
    ...(isSystemNotice(message) && systemNoticeMarker()),
    content: convertDroidMessageContentToLocallyPersistedMessageContent(
      message.content
    ),
    ...pickDefinedFields(message, LOCALLY_PERSISTED_MESSAGE_FIELDS),
    // fromEntries defines own properties, so a `__proto__` tool use id stays
    // a key instead of replacing the map's prototype.
    ...(scriptCalls.length > 0 && {
      scriptCalls: Object.fromEntries(scriptCalls),
    }),
    ...(respondedBy.length > 0 && {
      responded_by: Object.fromEntries(respondedBy),
    }),
    ...(modelOnlyToolResults.length > 0 && { modelOnlyToolResults }),
  };
}

/**
 * Strip PDF base64 data from a message before sending to external APIs.
 * This prevents large PDF data from being uploaded to backend services.
 * The PDF data is stored separately on disk and can be loaded when needed.
 */
export function stripPdfDataFromMessage(
  message: FactoryDroidMessage
): FactoryDroidMessage {
  if (typeof message.content === 'string') {
    return message;
  }

  const stripPdfDocument = (doc: DocumentBlock): DocumentBlock => {
    if (doc.source.mediaType !== 'application/pdf') {
      return doc;
    }
    const name = doc.source.name ?? 'document.pdf';
    const filePath = doc.source.path;
    const placeholder = filePath
      ? `[PDF: ${name} — stored at ${filePath}]`
      : `[PDF: ${name}]`;
    return {
      ...doc,
      source: {
        ...doc.source,
        data: '',
        parsedData: placeholder,
      },
    };
  };

  const strippedContent = message.content.map((block: ContentBlock) => {
    if (block.type === MessageContentBlockType.Document) {
      return stripPdfDocument(block);
    }
    if (
      block.type === MessageContentBlockType.ToolResult &&
      Array.isArray(block.content)
    ) {
      return {
        ...block,
        content: block.content.map((inner) => {
          if (inner.type === MessageContentBlockType.Document) {
            return stripPdfDocument(inner);
          }
          return inner;
        }),
      };
    }
    return block;
  });

  return {
    ...message,
    content: strippedContent,
  };
}

/**
 * Pure function: converts StreamingContentBlock[] + ToolUse[] into ContentBlock[]
 * preserving exact interleaved ordering from the streaming API.
 *
 * This is used for both:
 * 1. Building the persistence message in useAgent (JSONL)
 * 2. Updating in-memory conversation history in ConversationStateManager
 *
 * The function is intentionally stateless -- it does NOT read from or write to
 * conversationHistory, avoiding the mutation hazard in getConversationHistory().
 */
/**
 * Model that took over the turn at the last server-side refusal fallback
 * handoff, if any. Used to attribute a persisted assistant message to the model
 * that actually served it. A chain emits one fallback block per model that
 * declined, so the highest-indexed one names the model that finished the turn.
 */
export function getServedFallbackModelId(
  contentBlocks: StreamingContentBlock[] | undefined
): string | undefined {
  if (!contentBlocks?.length) return undefined;
  let served: string | undefined;
  let boundaryIndex = -1;
  for (const block of contentBlocks) {
    if (
      block?.type === StreamingContentBlockType.Fallback &&
      block.index > boundaryIndex
    ) {
      boundaryIndex = block.index;
      served = block.fallbackToModel;
    }
  }
  return served;
}

/**
 * Whether a thinking block must be stored for replay even without text.
 * OpenAI reasoning items often have no summary text but are replayed at their
 * output position. Under `thinking.display: "updates"` ordinary Anthropic
 * thinking arrives with no text, and Chat Completions `reasoning_details`
 * can be encrypted-only; their signatures must still be sent back.
 */
export function isReplayableReasoning(block: StreamingContentBlock): boolean {
  return (
    block.type === StreamingContentBlockType.Thinking &&
    (hasOpenAIReasoningReplayItem(block) ||
      isAnthropicSignedThinking(block) ||
      readChatCompletionReasoningDetails(block).length > 0)
  );
}

export function convertStreamingBlocksToContentBlocks(
  contentBlocks: StreamingContentBlock[],
  toolUses: ToolUse[]
): ContentBlock[] {
  // A fallback-served turn arrives without the declined model's thinking and
  // tool calls (dropped by `processAnthropicChunk` at the handoff).
  const sorted = contentBlocks
    .filter(
      (block) =>
        block &&
        (block.content ||
          block.data ||
          block.toolUseId ||
          block.imageData ||
          isReplayableReasoning(block))
    )
    .sort((a, b) => a.index - b.index);

  const toolUseMap = new Map(toolUses.map((t) => [t.id, t]));
  const result: ContentBlock[] = [];

  for (const block of sorted) {
    switch (block.type) {
      case StreamingContentBlockType.Thinking:
        if (block.content || isReplayableReasoning(block)) {
          result.push({
            type: MessageContentBlockType.Thinking,
            thinking: block.content,
            signature: block.signature ?? '',
            signatureProvider: block.signatureProvider,
            ...(block.durationMs !== undefined && {
              durationMs: block.durationMs,
            }),
            ...(block.progressUpdate && { progressUpdate: true }),
          });
        }
        break;
      case StreamingContentBlockType.RedactedThinking:
        if (block.data) {
          result.push({
            type: MessageContentBlockType.RedactedThinking,
            data: block.data,
          } as RedactedThinkingBlock);
        }
        break;
      case StreamingContentBlockType.Text:
        if (block.content) {
          result.push({
            type: MessageContentBlockType.Text,
            text: block.content,
          });
        }
        break;
      case StreamingContentBlockType.Image: {
        // SVG output has no ImageBlock media type; it is never persisted as one.
        const mediaType = normalizeImageMediaType(block.imageMediaType);
        if (block.imageData && mediaType) {
          result.push({
            type: MessageContentBlockType.Image,
            source: {
              type: 'base64',
              mediaType,
              data: block.imageData,
            },
            generated: true,
          });
        }
        break;
      }
      case StreamingContentBlockType.ToolUse:
        if (block.toolUseId) {
          const toolUse = toolUseMap.get(block.toolUseId);
          if (toolUse) {
            const toolUseBlock: ToolUseBlock = {
              type: MessageContentBlockType.ToolUse,
              id: toolUse.id,
              name: toolUse.name,
              input: toolUse.input,
              ...(toolUse.thoughtSignature && {
                thoughtSignature: toolUse.thoughtSignature,
              }),
              ...(toolUse.namespace && { namespace: toolUse.namespace }),
            };
            result.push(toolUseBlock);
          }
        }
        break;
      default:
        break;
    }
  }

  return result;
}
