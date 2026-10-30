import {
  MessageContentBlockType,
  MessageRole,
  sortMessagesBySeq,
  withEffectiveSeq,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Collapses a whole append-only transcript (JSONL replay, every message row
 * in file order) into one record per id, each carrying its effective `seq`.
 * A re-persisted message keeps its first durable position (`seq`) and parent
 * so cursors and chains stay stable, while the latest record supplies the
 * payload. Parent pointers are causality metadata only and are never
 * rewritten; presentation order is `seq`.
 */
export function normalizeClientHistoryMessages(
  messages: readonly FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const messagesById = new Map<string, FactoryDroidMessage>();
  for (const message of withEffectiveSeq(messages)) {
    const first = messagesById.get(message.id);
    messagesById.set(
      message.id,
      first === undefined
        ? message
        : { ...message, parentId: first.parentId, seq: first.seq }
    );
  }
  return sortMessagesBySeq(Array.from(messagesById.values()));
}

type ClientMessageLike = {
  role: string;
  content: unknown;
};

/**
 * A tool-result message must not start a client window: its originating
 * tool_use would have been truncated away, leaving the renderer with a
 * dangling result. Tool results appear either as a `tool` role message or as
 * a message carrying a `tool_result` content block.
 */
function isUnsafeWindowStart(message: ClientMessageLike): boolean {
  if (message.role === MessageRole.Tool) {
    return true;
  }
  return (
    Array.isArray(message.content) &&
    message.content.some(
      (block) =>
        typeof block === 'object' &&
        block !== null &&
        Reflect.get(block, 'type') === MessageContentBlockType.ToolResult
    )
  );
}

/**
 * Trailing window of at most `maxCount` messages, snapped forward past any
 * leading tool-result message so the window begins on a clean boundary. Falls
 * back to the plain last-N slice if snapping would drop the entire window.
 */
export function getClientMessageWindow<T extends ClientMessageLike>(
  messages: readonly T[],
  maxCount: number
): { messages: T[]; hasOlderMessages: boolean } {
  if (messages.length <= maxCount) {
    return { messages: [...messages], hasOlderMessages: false };
  }
  const plainStart = messages.length - maxCount;
  let start = plainStart;
  while (start < messages.length && isUnsafeWindowStart(messages[start]!)) {
    start++;
  }
  if (start >= messages.length) {
    start = plainStart;
  }
  return { messages: messages.slice(start), hasOlderMessages: start > 0 };
}
