import {
  FactoryDroidMessage,
  MessageRole,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { getNameAndMessage, logInfo, logWarn } from '@factory/logging';

import { getTUIToolRegistry } from '@/tools/registry';

import type { FactoryTool } from '@factory/droid-core/tools/types';

/**
 * The text the model reads for a tool result, by the tool's own formatter;
 * JSON text is parsed first so the formatter reads the payload, and a result
 * still held as an object is formatted as it is. Undefined for a tool without
 * a formatter. The one place `outputTransform` is called.
 */
export function projectToolResult(
  tool: Pick<FactoryTool, 'outputTransform'> | undefined,
  content: string | Record<string, unknown>
): string | undefined {
  const transform = tool?.outputTransform;
  if (!transform) return undefined;
  if (typeof content !== 'string') return transform(content);
  let payload: Parameters<typeof transform>[0] = content;
  const trimmed = content.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      payload = JSON.parse(trimmed);
    } catch {
      // Not JSON after all: the formatter reads the text.
    }
  }
  return transform(payload);
}

/**
 * Strip trailing assistant messages from a conversation history so the final
 * turn is always a user (or tool) message.
 *
 * Anthropic models (e.g. claude-opus-4-6) reject requests where the
 * conversation ends with an assistant message, returning:
 *   "This model does not support assistant message prefill.
 *    The conversation must end with a user message."
 *
 * Tool results map to the `user` role in Anthropic's wire format, so only
 * genuine Assistant-role turns at the tail are removed. A conversation can
 * legitimately end with an Assistant turn during partial response recovery,
 * after provider switches, or after upstream filtering steps (e.g. orphaned
 * tool_use removal) empty the following user/tool turn — cases where we
 * must sanitize the history before sending.
 *
 * This utility is pure and safe to call on any conversation history; it is
 * a no-op when the history already ends with a user or tool message.
 *
 * See: FAC-17179.
 */
export function stripTrailingAssistantMessages(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  let lastKeepIndex = messages.length - 1;
  while (
    lastKeepIndex >= 0 &&
    messages[lastKeepIndex].role === MessageRole.Assistant
  ) {
    logWarn(
      '[stripTrailingAssistantMessages] Removing trailing assistant message to avoid Anthropic prefill rejection',
      {
        messageId: messages[lastKeepIndex].id,
      }
    );
    lastKeepIndex--;
  }

  if (lastKeepIndex === messages.length - 1) {
    return messages;
  }

  return messages.slice(0, lastKeepIndex + 1);
}

/**
 * Apply outgoing-conversation transforms before handing history to the LLM:
 *
 *   1. Per-tool output formatters (e.g. reformat tool_result payloads).
 *   2. Strip trailing assistant messages so Anthropic doesn't reject the
 *      request with "assistant message prefill" (FAC-17179).
 *
 * @param history - Conversation history containing messages with potential tool results
 * @param options.preserveTrailingAssistantMessages - Keep trailing assistant
 * messages when preparing history for compaction analysis rather than a provider request.
 * @returns A new conversation history with transforms applied
 */
export function applyOutputTransforms(
  history: readonly FactoryDroidMessage[],
  options?: { preserveTrailingAssistantMessages?: boolean }
): FactoryDroidMessage[] {
  const idToName = new Map<string, string>();

  // Build map of tool_use id -> name
  history.forEach((msg) => {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      msg.content.forEach((block) => {
        if (block.type === 'tool_use') {
          idToName.set(block.id, block.name);
        }
      });
    }
  });

  const tools = getTUIToolRegistry().getAllTools();
  const findTool = (toolName?: string) =>
    toolName === undefined
      ? undefined
      : tools.find((t) => t.llmId === toolName || t.id === toolName);

  // Produce transformed copy
  const transformed = history.map((msg) => {
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) return msg;

    const transformedBlocks = msg.content.map((block) => {
      if (block.type !== 'tool_result') return block;

      // A result projected when it was stored is sent as stored.
      if (block.modelContent !== undefined) {
        return { ...block, content: block.modelContent } as ToolResultBlock;
      }

      const toolName = idToName.get(block.toolUseId);
      const tool = findTool(toolName);

      // An error is told by its flag, never by its text: a non-blocking hook
      // warning prefixed to a success can read like one.
      if (!tool?.outputTransform || block.isError) return block;

      try {
        const contentStr = (block.content as unknown as string) || '';

        if (!contentStr) return block;

        // A result stored before projection moved to the seam is projected
        // here on every request, the stored JSON staying whole for SDK clients.
        // It is sent unbounded: no kept artifact would hold text cut here.
        const projected = projectToolResult(tool, contentStr);
        if (projected === undefined) return block;

        return { ...block, content: projected } as ToolResultBlock;
      } catch (e) {
        logInfo('Failed to apply output transform', {
          toolName,
          errorMessage: getNameAndMessage(e),
        });
        return block;
      }
    });

    return {
      ...msg,
      content: transformedBlocks,
    };
  });

  return options?.preserveTrailingAssistantMessages
    ? transformed
    : stripTrailingAssistantMessages(transformed);
}
