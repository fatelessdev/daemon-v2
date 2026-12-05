import {
  type ContentBlock,
  type DocumentBlock,
  DocumentSourceType,
  type FactoryDroidMessage,
  FactoryDroidMessageSchema,
  type MessageAuthor,
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import {
  LocallyPersistedRespondedBySchema,
  ModelOnlyToolResultsSchema,
  ScriptCallsSchema,
} from './schemas';

import type {
  DroidMessageEvent,
  LocallyPersistedDocumentBlock,
  LocallyPersistedDroidMessage,
  LocallyPersistedImageBlock,
  LocallyPersistedRedactedThinkingBlock,
  LocallyPersistedScriptCall,
  LocallyPersistedTextBlock,
  LocallyPersistedThinkingBlock,
  LocallyPersistedToolResultBlock,
  LocallyPersistedToolUseBlock,
} from './types';

// ---------------------------------------------------------------------------
// Internal helpers – snake_case (persisted) → camelCase (ContentBlock)
// ---------------------------------------------------------------------------

const convertLocallyPersistedTextBlock = (
  block: LocallyPersistedTextBlock
): Extract<ContentBlock, { type: 'text' }> => {
  const result: Extract<ContentBlock, { type: 'text' }> = {
    type: MessageContentBlockType.Text,
    text: block.text,
  };

  if (block.id !== undefined) {
    result.id = block.id;
  }

  return result;
};

const convertLocallyPersistedImageBlock = (
  block: LocallyPersistedImageBlock
): Extract<ContentBlock, { type: 'image' }> => {
  const result: Extract<ContentBlock, { type: 'image' }> = {
    type: MessageContentBlockType.Image,
    source: {
      type: 'base64',
      data: block.source.data,
      mediaType: block.source.media_type,
    },
  };

  if (block.id !== undefined) {
    result.id = block.id;
  }

  return result;
};

const convertLocallyPersistedThinkingBlock = (
  block: LocallyPersistedThinkingBlock
): Extract<ContentBlock, { type: 'thinking' }> => {
  const result: Extract<ContentBlock, { type: 'thinking' }> = {
    type: MessageContentBlockType.Thinking,
    thinking: block.thinking,
    signature: block.signature,
    ...(block.signatureProvider && {
      signatureProvider: block.signatureProvider,
    }),
    ...(block.durationMs !== undefined && {
      durationMs: block.durationMs,
    }),
    ...(block.progressUpdate && { progressUpdate: true }),
  };

  if (block.id !== undefined) {
    result.id = block.id;
  }

  return result;
};

const convertLocallyPersistedRedactedThinkingBlock = (
  block: LocallyPersistedRedactedThinkingBlock
): Extract<ContentBlock, { type: 'redacted_thinking' }> => {
  const result: Extract<ContentBlock, { type: 'redacted_thinking' }> = {
    type: MessageContentBlockType.RedactedThinking,
    data: block.data,
  };

  if (block.id !== undefined) {
    result.id = block.id;
  }

  return result;
};

type ToolResultConvertibleBlock =
  | LocallyPersistedTextBlock
  | LocallyPersistedImageBlock;

const convertLocallyPersistedToolResultContentBlock = (
  block: ToolResultConvertibleBlock
):
  | Extract<ContentBlock, { type: 'text' }>
  | Extract<ContentBlock, { type: 'image' }> => {
  switch (block.type) {
    case 'text':
      return convertLocallyPersistedTextBlock(block);
    case 'image':
      return convertLocallyPersistedImageBlock(block);
    default: {
      const exhaustiveCheck: never = block;
      return exhaustiveCheck;
    }
  }
};

const convertLocallyPersistedToolUseBlock = (
  block: LocallyPersistedToolUseBlock,
  scriptCall: LocallyPersistedScriptCall | undefined
): Extract<ContentBlock, { type: 'tool_use' }> => ({
  type: MessageContentBlockType.ToolUse,
  id: block.id,
  input: block.input,
  name: block.name === 'MultiEdit' ? 'Edit' : block.name,
  ...(block.thought_signature
    ? { thoughtSignature: block.thought_signature }
    : {}),
  ...(block.namespace ? { namespace: block.namespace } : {}),
  ...(block.script_execution
    ? {
        scriptExecution: {
          runId: block.script_execution.run_id,
          outerToolUseId: block.script_execution.outer_tool_use_id,
          ...scriptCall,
          ...(block.script_execution.seen === undefined
            ? {}
            : { seen: block.script_execution.seen }),
        },
      }
    : {}),
});

const convertLocallyPersistedToolResultBlock = (
  block: LocallyPersistedToolResultBlock,
  respondedBy: MessageAuthor | undefined,
  modelOnly: boolean
): Extract<ContentBlock, { type: 'tool_result' }> => {
  const result: Extract<ContentBlock, { type: 'tool_result' }> = {
    type: MessageContentBlockType.ToolResult,
    toolUseId: block.tool_use_id,
  };

  if (block.id !== undefined) {
    result.id = block.id;
  }

  if (block.is_error !== undefined) {
    result.isError = block.is_error;
  }

  if (block.content !== undefined) {
    result.content =
      typeof block.content === 'string'
        ? block.content
        : block.content.map((innerBlock) =>
            convertLocallyPersistedToolResultContentBlock(innerBlock)
          );
  }

  if (block.model_content !== undefined) {
    result.modelContent = block.model_content;
  }

  if (respondedBy !== undefined) {
    result.respondedBy = respondedBy;
  }

  if (modelOnly) {
    result.modelOnly = true;
  }

  return result;
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Converts locally-persisted (snake_case) message content to the in-memory
 * camelCase `ContentBlock[]` representation used throughout the application.
 *
 * Handles all block types: text, image, thinking, redacted_thinking, tool_use,
 * tool_result, and document.  Also renames the legacy "MultiEdit" tool to "Edit".
 * Each nested call's site and step, persisted on its message,
 * rejoin its tool_use block.
 */
// eslint-disable-next-line no-restricted-syntax -- co-located with the JSONL types it converts
export function convertLocallyPersistedMessageContentToDroidMessageContent(
  content: LocallyPersistedDroidMessage['content'],
  {
    scriptCalls,
    responded_by: respondedBy,
    modelOnlyToolResults,
  }: Pick<
    LocallyPersistedDroidMessage,
    'scriptCalls' | 'responded_by' | 'modelOnlyToolResults'
  > = {}
): ContentBlock[] {
  if (typeof content === 'string') {
    return [
      {
        type: MessageContentBlockType.Text,
        text: content,
      },
    ];
  }

  // Transcript lines are cast rather than validated, so this metadata may be
  // malformed.
  const respondedByToolUseId =
    LocallyPersistedRespondedBySchema.parse(respondedBy);
  const modelOnly = ModelOnlyToolResultsSchema.parse(modelOnlyToolResults);
  const scriptCallByToolUseId = ScriptCallsSchema.parse(scriptCalls);
  return content.map((block) => {
    switch (block.type) {
      case 'text':
        return convertLocallyPersistedTextBlock(block);
      case 'image':
        return convertLocallyPersistedImageBlock(block);
      case 'thinking':
        return convertLocallyPersistedThinkingBlock(block);
      case 'redacted_thinking':
        return convertLocallyPersistedRedactedThinkingBlock(block);
      case 'tool_use': {
        // An entry is the first tool use's with its id; a later one with that
        // id reads as no site. So the blocks gain no more than the map held,
        // however many of them repeat an id.
        const scriptCall = scriptCallByToolUseId.get(block.id);
        scriptCallByToolUseId.delete(block.id);
        return convertLocallyPersistedToolUseBlock(block, scriptCall);
      }
      case 'tool_result':
        return convertLocallyPersistedToolResultBlock(
          block,
          respondedByToolUseId.get(block.tool_use_id),
          modelOnly.has(block.tool_use_id)
        );
      case 'document': {
        // Convert locally persisted document block back to DocumentBlock
        const docBlock: LocallyPersistedDocumentBlock = block;
        const result: DocumentBlock =
          docBlock.source.media_type === 'application/pdf'
            ? {
                type: MessageContentBlockType.Document,
                source: {
                  type: DocumentSourceType.Base64,
                  mediaType: 'application/pdf',
                  data: docBlock.source.data ?? '',
                  parsedData:
                    'parsed_data' in docBlock.source
                      ? docBlock.source.parsed_data
                      : undefined,
                  name: docBlock.source.name,
                  path: docBlock.source.path,
                },
              }
            : {
                type: MessageContentBlockType.Document,
                source: {
                  type: DocumentSourceType.Text,
                  mediaType: 'text/plain',
                  data: docBlock.source.data ?? '',
                  name: docBlock.source.name,
                  mime:
                    'mime' in docBlock.source
                      ? docBlock.source.mime
                      : undefined,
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

// ---------------------------------------------------------------------------
// Helpers for convertMessageEventToFactoryDroidMessage
// ---------------------------------------------------------------------------

function hasToolResultsInLocallyPersistedContent(
  content: LocallyPersistedDroidMessage['content']
): boolean {
  if (typeof content === 'string') return false;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) => typeof block !== 'string' && block.type === 'tool_result'
  );
}

/**
 * Converts a `DroidMessageEvent` (a single JSONL message line) into a
 * `FactoryDroidMessage`, performing:
 *
 * - snake_case → camelCase content block conversion
 * - Role normalisation: `User` messages whose content consists of
 *   `tool_result` blocks are re-mapped to `MessageRole.Tool`
 * - Legacy "MultiEdit" → "Edit" tool rename
 */
// eslint-disable-next-line no-restricted-syntax -- co-located with the JSONL types it converts
export function convertMessageEventToFactoryDroidMessage(
  event: DroidMessageEvent
): FactoryDroidMessage {
  const timestamp = new Date(event.timestamp).getTime();

  // A site's, a step's, a responder's and a model-only mark's only
  // in-memory home is the block; none rides the message.
  const {
    scriptCalls,
    responded_by: respondedBy,
    modelOnlyToolResults,
    sender: rawSender,
    ...message
  } = event.message;
  const sender = FactoryDroidMessageSchema.shape.sender.parse(rawSender);
  const isToolMessage =
    message.role === MessageRole.User &&
    hasToolResultsInLocallyPersistedContent(message.content);

  return {
    id: event.id,
    parentId: event.parentId,
    ...(event.seq !== undefined ? { seq: event.seq } : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
    ...message,
    ...(sender && { sender }),
    ...(isToolMessage ? { role: MessageRole.Tool } : {}),
    content: convertLocallyPersistedMessageContentToDroidMessageContent(
      message.content,
      { scriptCalls, responded_by: respondedBy, modelOnlyToolResults }
    ),
  };
}
