import { z } from 'zod';

import { ChatCompletionReasoningDetailType } from '@factory/common/api/llm-proxy';
import {
  ChatCompletionReasoningField,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  type ContentBlock,
  MessageContentBlockType,
  type ThinkingBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { parseChatCompletionReasoningDetails } from '../../provider/openai/chunk-schema';

import type { ChatCompletionReasoningDetail } from '../../provider/openai/types';
import type { StreamingState } from '../types';

/**
 * A Responses API reasoning item as replayed in request `input`.
 *
 * Requests run with `store: false`, so OpenAI cannot resolve a reasoning item
 * by id alone; the encrypted payload must travel with it. The id is kept
 * (as Codex does) so a full resend reproduces the response output verbatim.
 */
interface OpenAIReasoningReplayItem {
  type: 'reasoning';
  id: string;
  summary: Array<{ type: 'summary_text'; text: string }>;
  encrypted_content: string;
}

interface ThinkingSignatureFields {
  signature?: string;
  signatureProvider?: ThinkingBlock['signatureProvider'];
}

// Unknown fields pass through so stripping the payload keeps the rest of the
// persisted item intact. Summary entries are checked one by one: a malformed
// entry drops only that text, not the replay of the whole item.
const replayableReasoningItemSchema = z
  .object({
    type: z.literal('reasoning'),
    id: z.string().min(1),
    encrypted_content: z.string().min(1),
    summary: z.array(z.unknown()).optional(),
  })
  .passthrough();

const reasoningSummaryTextSchema = z.object({ text: z.string() });

function parseReplayableReasoningItem(
  block: ThinkingSignatureFields
): z.infer<typeof replayableReasoningItemSchema> | undefined {
  if (block.signatureProvider !== ModelProvider.OPENAI) return undefined;
  // Responses thinking blocks store the whole `output_item.done` reasoning
  // item as JSON; other providers store opaque, non-JSON signatures.
  if (!block.signature?.startsWith('{')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(block.signature);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const result = replayableReasoningItemSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

/**
 * The reasoning item an OpenAI-issued thinking block carries, when it still
 * holds everything needed to replay it: the item id and encrypted payload.
 */
export function getOpenAIReasoningReplayItem(
  block: ThinkingSignatureFields
): OpenAIReasoningReplayItem | undefined {
  const item = parseReplayableReasoningItem(block);
  if (!item) return undefined;
  const summary = (item.summary ?? []).flatMap((entry) => {
    const parsed = reasoningSummaryTextSchema.safeParse(entry);
    return parsed.success
      ? [{ type: 'summary_text' as const, text: parsed.data.text }]
      : [];
  });
  return {
    type: 'reasoning',
    id: item.id,
    summary,
    encrypted_content: item.encrypted_content,
  };
}

export function hasOpenAIReasoningReplayItem(
  block: ThinkingSignatureFields
): boolean {
  return parseReplayableReasoningItem(block) !== undefined;
}

/**
 * Removes the encrypted payload from OpenAI reasoning thinking blocks so they
 * are no longer replayed, while keeping the summary text for display.
 */
export function stripOpenAIReasoningEncryptedContent(content: ContentBlock[]): {
  content: ContentBlock[];
  count: number;
} {
  let count = 0;
  const stripped = content.map((block) => {
    if (block.type !== MessageContentBlockType.Thinking) return block;
    const item = parseReplayableReasoningItem(block);
    if (!item) return block;
    const { encrypted_content: _encryptedContent, ...rest } = item;
    count++;
    return { ...block, signature: JSON.stringify(rest) };
  });
  return count > 0 ? { content: stripped, count } : { content, count };
}

/**
 * The Chat Completions `reasoning_details` a thinking block saved, stored as
 * a JSON array in its signature. Responses items are JSON objects, Gemini
 * signatures are base64, and other Chat Completions blocks store the
 * reasoning field name, so no other signature starts with `[`.
 */
export function readChatCompletionReasoningDetails(
  block: ThinkingSignatureFields
): ChatCompletionReasoningDetail[] {
  if (!block.signature?.startsWith('[')) return [];
  try {
    return parseChatCompletionReasoningDetails(JSON.parse(block.signature));
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

/**
 * The saved `reasoning_details` of a message's thinking blocks as they
 * replay: without the stream-only `index` (Moonshot: "must not contain
 * streaming index").
 */
export function replayableReasoningDetails(content: ContentBlock[]): unknown[] {
  return content.flatMap((block) =>
    block.type === MessageContentBlockType.Thinking
      ? readChatCompletionReasoningDetails(block).map(
          ({ index: _index, ...detail }) => detail
        )
      : []
  );
}

/**
 * One stream's `reasoning_details` budget; real turns carry a few entries. A
 * stream past it keeps none, since a truncated encrypted entry cannot replay.
 */
const MAX_STREAM_REASONING_DETAILS = 256;
const MAX_STREAM_REASONING_DETAILS_CHARS = 1_000_000;

/**
 * Merges one streamed entry. Entries are deltas keyed by `type` and `index`
 * whose payloads concatenate; one without an index stands alone. Returns
 * false once the stream passes its budget, which discards every entry.
 */
export function mergeReasoningDetail(
  collected: NonNullable<StreamingState['chatCompletionReasoningDetails']>,
  detail: ChatCompletionReasoningDetail
): boolean {
  const { entries } = collected;
  // The map only grows until it is discarded, so its size is an unused key.
  const key =
    detail.index === undefined
      ? `#${entries.size}`
      : `${detail.type}:${detail.index}`;
  const existing = entries.get(key);
  const { Summary, Encrypted } = ChatCompletionReasoningDetailType;
  if (existing?.type === Summary && detail.type === Summary) {
    existing.summary += detail.summary;
  } else if (existing?.type === Encrypted && detail.type === Encrypted) {
    existing.encrypted += detail.encrypted;
  } else {
    entries.set(key, { ...detail });
  }
  collected.chars +=
    detail.type === Summary ? detail.summary.length : detail.encrypted.length;
  if (
    entries.size <= MAX_STREAM_REASONING_DETAILS &&
    collected.chars <= MAX_STREAM_REASONING_DETAILS_CHARS
  ) {
    return true;
  }
  entries.clear();
  collected.chars = Infinity;
  return false;
}

/**
 * Drops the saved Chat Completions `reasoning_details`, which are replay
 * metadata only, leaving each thinking block's text. The signature falls back
 * to the field name a details-free Chat Completions block stores. Content
 * without details comes back as is.
 */
export function stripChatCompletionReasoningDetails(
  content: ContentBlock[]
): ContentBlock[] {
  let stripped = false;
  const result = content.map((block) => {
    if (
      block.type !== MessageContentBlockType.Thinking ||
      readChatCompletionReasoningDetails(block).length === 0
    ) {
      return block;
    }
    stripped = true;
    return {
      ...block,
      signature: ChatCompletionReasoningField.ReasoningContent,
    };
  });
  return stripped ? result : content;
}
