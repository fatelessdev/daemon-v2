import {
  canonicalizeToolCallIds,
  MessageContentBlockType,
  MessageRole,
  sortMessagesBySeq,
  withEffectiveSeq,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { getCompactionNoticeKey } from './visibility';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * One record per id of transcript rows a reader has already named and given
 * their effective `seq`: the whole transcript, or a window the reader named
 * as part of it. A re-persisted message keeps its first durable position
 * (`seq`) and parent so cursors and chains stay stable, while the latest
 * record supplies the payload. Parent pointers are causality metadata only
 * and are never rewritten; presentation order is `seq`.
 *
 * The namer keeps each result's first terminal answer in every later row, so
 * the latest payload answers each call as a reader of every row does. Rows
 * that were not named give no such guarantee. The notices of one compaction
 * count as one record.
 */
export function collapseMessageRevisions(
  messages: readonly FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const messagesById = new Map<string, FactoryDroidMessage>();
  for (const message of messages) {
    const key = getCompactionNoticeKey(message.id) ?? message.id;
    const first = messagesById.get(key);
    messagesById.set(
      key,
      first === undefined
        ? message
        : { ...message, parentId: first.parentId, seq: first.seq }
    );
  }
  return sortMessagesBySeq(Array.from(messagesById.values()));
}

/**
 * Collapses a whole append-only transcript (JSONL replay, every message row
 * in file order) into one record per id, each carrying its effective `seq`.
 * Tool calls are named over every row first, as the CLI reads them, then
 * revisions collapse as {@link collapseMessageRevisions} does.
 */
export function normalizeClientHistoryMessages(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  return collapseMessageRevisions(
    withEffectiveSeq(canonicalizeToolCallIds(messages))
  );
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
export function isUnsafeWindowStart(message: ClientMessageLike): boolean {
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
