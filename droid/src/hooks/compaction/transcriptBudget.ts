import { boundText } from '@factory/droid-core/tools/utils/large-output';
import {
  ContentBlock,
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { tokenWeightedLength } from '@factory/utils/llm';

import {
  estimateSummaryMessageTokens,
  isInjectedSummaryMessage,
  isToolResultMessage,
} from '@/hooks/compaction/CompactionManager';
import type { FittedTranscript } from '@/hooks/compaction/types';

/**
 * Smallest head+tail excerpt of a message that still tells the summarizer
 * what happened in it. Once every retained message would have to shrink
 * below this, omitting the oldest messages beats turning all of them into
 * stubs.
 */
const MIN_RETAINED_MESSAGE_TOKENS = 2_000;

/** Water-filling rarely needs more than one correction pass. */
const MAX_WATER_FILL_PASSES = 3;

const OMISSION_MARKER_ID = 'compaction-omitted-marker';

interface FitMessagesToTokenBudgetParams {
  messages: FactoryDroidMessage[];
  budgetTokens: number;
  minMessageTokens?: number;
}

interface MeasuredMessages {
  messages: FactoryDroidMessage[];
  tokens: number[];
  total: number;
}

/** Estimates lazily: messages omitted from the tail-first walk are never measured. */
function memoizedSummaryTokens(
  messages: FactoryDroidMessage[]
): (index: number) => number {
  const cache: Array<number | undefined> = [];
  return (index) => {
    const cached = cache[index];
    if (cached !== undefined) return cached;
    const tokens = estimateSummaryMessageTokens(messages[index]);
    cache[index] = tokens;
    return tokens;
  };
}

function tokensIfWholeSliceFits(
  count: number,
  tokensAt: (index: number) => number,
  budgetTokens: number
): number | undefined {
  let total = 0;
  for (let index = 0; index < count; index++) {
    total += tokensAt(index);
    if (total > budgetTokens) return undefined;
  }
  return total;
}

function omissionMarker(omitted: number): FactoryDroidMessage {
  return {
    id: OMISSION_MARKER_ID,
    role: MessageRole.System,
    content: [
      {
        type: MessageContentBlockType.Text,
        text: `[${omitted} earlier messages omitted because they did not fit the summarizer's context window]`,
      },
    ],
    createdAt: 0,
    updatedAt: 0,
  };
}

/**
 * Index of the oldest message to retain after the `pinned` leading ones: walk
 * back from the newest while each message's minimum excerpt still fits, so
 * history is omitted rather than every message shrinking into a stub. Never
 * starts on a tool_result, which reads as noise without its tool_use.
 */
function oldestRetainedIndex({
  messages,
  tokensAt,
  available,
  minMessageTokens,
  pinned,
}: {
  messages: FactoryDroidMessage[];
  tokensAt: (index: number) => number;
  available: number;
  minMessageTokens: number;
  pinned: 0 | 1;
}): number {
  const footprint = (index: number) =>
    Math.min(tokensAt(index), minMessageTokens);
  let start = messages.length;
  let floorTotal = pinned > 0 ? footprint(0) : 0;
  while (start > pinned) {
    const next = footprint(start - 1);
    if (floorTotal + next > available) break;
    floorTotal += next;
    start--;
  }
  while (start < messages.length && isToolResultMessage(messages[start])) {
    start++;
  }
  return start;
}

/**
 * Split `budget` across sizes so the small ones stay whole and the large ones
 * share what is left equally (water-filling). Returns one cap per input size
 * in the same unit as the inputs.
 */
function allocateTextShares(sizes: number[], budget: number): number[] {
  const shares = [...sizes];
  const order = sizes
    .map((_, index) => index)
    .sort((a, b) => sizes[a] - sizes[b]);
  let remaining = budget;
  let open = order.length;
  for (const index of order) {
    const cap = Math.max(1, Math.floor(remaining / open));
    shares[index] = Math.min(sizes[index], cap);
    remaining -= shares[index];
    open--;
  }
  return shares;
}

/**
 * Rebuild a message with `transform` applied to every piece of text the
 * summary transcript renders: text, thinking, tool results, and serialized
 * tool inputs. A tool input is only replaced (by `{ truncated }`) when its
 * serialization changed.
 */
function mapTextPieces(
  message: FactoryDroidMessage,
  transform: (text: string) => string
): FactoryDroidMessage {
  const content = message.content.map((block): ContentBlock => {
    switch (block.type) {
      case 'text':
        return { ...block, text: transform(block.text ?? '') };
      case 'thinking':
        return { ...block, thinking: transform(block.thinking ?? '') };
      case 'tool_result': {
        if (typeof block.content === 'string') {
          return { ...block, content: transform(block.content) };
        }
        if (Array.isArray(block.content)) {
          return {
            ...block,
            content: block.content.map((item) =>
              item.type === 'text'
                ? { ...item, text: transform(item.text) }
                : item
            ),
          };
        }
        return block;
      }
      case 'tool_use': {
        const serialized = JSON.stringify(block.input) ?? '';
        const transformed = transform(serialized);
        return transformed === serialized
          ? block
          : { ...block, input: { truncated: transformed } };
      }
      default:
        return block;
    }
  });
  return { ...message, content };
}

function clampTextToShare(text: string, share: number): string {
  const length = tokenWeightedLength(text);
  if (length <= share) return text;
  // boundText measures bytes; scale the weighted share so multi-byte text
  // lands on the same token budget as ASCII.
  const budget = Math.max(
    1,
    Math.floor((share * Buffer.byteLength(text)) / length)
  );
  return boundText(text, budget, 'the session transcript').text;
}

/**
 * Head+tail truncate the text-bearing blocks of a message so the whole
 * message fits `maxTokens`. Small blocks are kept intact; the oversized ones
 * split the remaining budget equally. Only used to build summarizer input,
 * never for the persisted transcript.
 */
function clampMessageToTokens({
  message,
  maxTokens,
  estimatedTokens,
}: {
  message: FactoryDroidMessage;
  maxTokens: number;
  estimatedTokens: number;
}): FactoryDroidMessage {
  const maxChars = maxTokens * 4;
  if (estimatedTokens * 4 <= maxChars) return message;

  const pieces: string[] = [];
  mapTextPieces(message, (text) => {
    pieces.push(text);
    return text;
  });
  const shares = allocateTextShares(pieces.map(tokenWeightedLength), maxChars);
  // Pieces are visited in the same order on both passes.
  let pieceIndex = 0;
  return mapTextPieces(message, (text) => {
    const share = shares[pieceIndex++];
    return clampTextToShare(text, share);
  });
}

/**
 * Water-fill `available` across the retained slice: small messages stay
 * whole and the largest ones are clamped to an equal share of what is left.
 * A clamped message can re-estimate slightly above its share (JSON wrappers,
 * a notice wider than a tiny share), so re-fill with the overshoot removed
 * until the estimate lands inside the budget.
 */
function waterFillRetained(
  retained: FactoryDroidMessage[],
  sizes: number[],
  available: number
): MeasuredMessages {
  let filled: MeasuredMessages = {
    messages: retained,
    tokens: sizes,
    total: sizes.reduce((sum, tokens) => sum + tokens, 0),
  };
  let fillBudget = available;
  for (
    let pass = 0;
    pass < MAX_WATER_FILL_PASSES && filled.total > available;
    pass++
  ) {
    const shares = allocateTextShares(sizes, fillBudget);
    const messages = retained.map((message, offset) =>
      sizes[offset] <= shares[offset]
        ? message
        : clampMessageToTokens({
            message,
            maxTokens: shares[offset],
            estimatedTokens: sizes[offset],
          })
    );
    const tokens = messages.map((message, offset) =>
      message === retained[offset]
        ? sizes[offset]
        : estimateSummaryMessageTokens(message)
    );
    const total = tokens.reduce((sum, count) => sum + count, 0);
    filled = { messages, tokens, total };
    fillBudget -= Math.max(0, total - available);
  }
  return filled;
}

/**
 * Last resort when water-filling did not converge: omit the oldest messages
 * after the pinned one (and any tool_result left leading them) so the
 * request can never exceed the window. The pinned message goes only when it
 * alone still overshoots.
 */
function dropOldestUntilFits(
  filled: MeasuredMessages,
  available: number,
  pinned: 0 | 1
): MeasuredMessages & { dropped: number; pinned: 0 | 1 } {
  if (filled.total <= available) return { ...filled, dropped: 0, pinned };

  let { total } = filled;
  let end: number = pinned;
  while (end < filled.messages.length && total > available) {
    total -= filled.tokens[end];
    end++;
  }
  while (
    end < filled.messages.length &&
    isToolResultMessage(filled.messages[end])
  ) {
    total -= filled.tokens[end];
    end++;
  }
  if (total > available && pinned > 0) {
    return dropOldestUntilFits(filled, available, 0);
  }
  return {
    messages: [
      ...filled.messages.slice(0, pinned),
      ...filled.messages.slice(end),
    ],
    tokens: [...filled.tokens.slice(0, pinned), ...filled.tokens.slice(end)],
    total,
    dropped: end - pinned,
    pinned,
  };
}

/**
 * Fit a transcript slice into the summarizer's input budget, discarding as
 * little as possible. The newest messages whose minimum excerpts fit are
 * retained (older ones are replaced by one omission marker), then the budget
 * is water-filled across them: small messages stay whole and only the largest
 * ones are head+tail clamped, down to exactly what the overage requires.
 * A leading injected summary stands in for all earlier history, so it is
 * always retained, clamped like any other message, ahead of the marker.
 * Returns the input untouched when it already fits, which is the common case.
 */
export function fitMessagesToTokenBudget({
  messages,
  budgetTokens,
  minMessageTokens = MIN_RETAINED_MESSAGE_TOKENS,
}: FitMessagesToTokenBudgetParams): FittedTranscript {
  const tokensAt = memoizedSummaryTokens(messages);
  const wholeSliceTokens = tokensIfWholeSliceFits(
    messages.length,
    tokensAt,
    budgetTokens
  );
  if (wholeSliceTokens !== undefined) {
    return {
      messages,
      clampedCount: 0,
      omittedCount: 0,
      estimatedTokens: wholeSliceTokens,
    };
  }

  // Always reserve the marker so omitting more messages below never needs
  // room a retained message already claimed.
  const markerTokens = estimateSummaryMessageTokens(
    omissionMarker(messages.length)
  );
  const available = budgetTokens - markerTokens;
  const pinned =
    messages.length > 0 && isInjectedSummaryMessage(messages[0]) ? 1 : 0;

  const start = oldestRetainedIndex({
    messages,
    tokensAt,
    available,
    minMessageTokens,
    pinned,
  });
  const retainedIndices = [
    ...(pinned > 0 ? [0] : []),
    ...Array.from(
      { length: messages.length - start },
      (_, offset) => start + offset
    ),
  ];
  const filled = waterFillRetained(
    retainedIndices.map((index) => messages[index]),
    retainedIndices.map((index) => tokensAt(index)),
    available
  );
  const kept = dropOldestUntilFits(filled, available, pinned);
  const omittedCount = start - pinned + kept.dropped;
  const originals = new Set(messages);
  const clampedCount = kept.messages.filter(
    (message) => !originals.has(message)
  ).length;

  if (omittedCount === 0) {
    return {
      messages: kept.messages,
      clampedCount,
      omittedCount,
      estimatedTokens: kept.total,
    };
  }
  return {
    messages: [
      ...kept.messages.slice(0, kept.pinned),
      omissionMarker(omittedCount),
      ...kept.messages.slice(kept.pinned),
    ],
    clampedCount,
    omittedCount,
    estimatedTokens: kept.total + markerTokens,
  };
}
