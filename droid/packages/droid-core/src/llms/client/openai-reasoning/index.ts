import { z } from 'zod';

import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  type ContentBlock,
  MessageContentBlockType,
  type ThinkingBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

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
 * `targetBlockIndex` limits the strip to one block.
 */
export function stripOpenAIReasoningEncryptedContent(
  content: ContentBlock[],
  targetBlockIndex?: number
): { content: ContentBlock[]; count: number } {
  let count = 0;
  const stripped = content.map((block, index) => {
    if (targetBlockIndex !== undefined && index !== targetBlockIndex) {
      return block;
    }
    if (block.type !== MessageContentBlockType.Thinking) return block;
    const item = parseReplayableReasoningItem(block);
    if (!item) return block;
    const { encrypted_content: _encryptedContent, ...rest } = item;
    count++;
    return { ...block, signature: JSON.stringify(rest) };
  });
  return count > 0 ? { content: stripped, count } : { content, count };
}
