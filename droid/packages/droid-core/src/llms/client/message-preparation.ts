import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  type ContentBlock,
  type DocumentBlock,
  type FactoryDroidMessage,
  type FactoryDroidMessageWithCaching,
  type ImageBlock,
  MessageContentBlockType,
  MessageRole,
  type TextBlock,
  type ThinkingBlock,
  type ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn, MetaError } from '@factory/logging';
import {
  hasUsableTextContent,
  shouldBeVisibleToUI,
} from '@factory/utils/messages';

import { parseSignatureErrorLocation } from '../errors';
import {
  CACHE_PIN_BLOCK_ID,
  FIVE_MINUTE_CACHE_CONTROL,
  TURN_BOUNDARY_ID_PREFIX,
  TURN_BOUNDARY_TEXT,
} from './constants';
import { ThinkingDowngradeReason } from './enums';
import { limitConversationImages, limitConversationPDFs } from './image-limits';
import { stripOpenAIReasoningEncryptedContent } from './openai-reasoning';
import { shouldUseResponsesAPI } from './providerRouting';

import type {
  PreparedMessagesWithCachingResult,
  PrepareMessagesWithCachingOptions,
  PrepareMessagesWithCachingReturn,
  ThinkingNormalizationContext,
} from './types';

// ---------------------------------------------------------------------------
// Thinking-block normalization
// ---------------------------------------------------------------------------

function isResponsesSignatureProvider(
  signatureProvider: ThinkingBlock['signatureProvider']
): boolean {
  return (
    signatureProvider !== undefined &&
    signatureProvider !== 'unknown' &&
    shouldUseResponsesAPI(signatureProvider)
  );
}

/**
 * Decide whether a thinking block should be downgraded to a text block
 * for the given provider context. Returns the downgrade reason, or `null`
 * when the block is compatible and can be kept as-is.
 *
 * The rules mirror the historical `prepareMessagesWithCaching` logic:
 *
 * 1. Blocks with empty signatures are incompatible unless the route accepts
 *    Anthropic-compat or unsigned thinking blocks.
 * 2. Blocks whose `signatureProvider` does not match the current provider
 *    are cross-provider and must be downgraded, except when:
 *    - the route explicitly accepts Anthropic-signed blocks, or
 *    - both providers share the OpenAI Responses wire format (OPENAI and
 *      XAI). Responses-format thinking must not be rewritten into literal
 *      `<thinking>` tags on XAI (Grok) turns; that pollution was the same
 *      class of bug as FAC-19104.
 * 3. Legacy blocks without a `signatureProvider` whose signature begins
 *    with `{` look like serialized OpenAI Responses items; downgrade
 *    unless the current provider uses the Responses API (OPENAI or XAI).
 */
function getThinkingBlockDowngradeReason(
  block: ThinkingBlock,
  context: ThinkingNormalizationContext
): ThinkingDowngradeReason | null {
  const {
    currentProvider,
    acceptsAnthropicSignatures,
    acceptsUnsignedThinkingSignatures,
  } = context;

  if (
    !block.signature?.trim() &&
    !acceptsAnthropicSignatures &&
    !acceptsUnsignedThinkingSignatures
  ) {
    return ThinkingDowngradeReason.EmptySignature;
  }

  const isCompatibleCrossProviderSignature =
    (acceptsAnthropicSignatures &&
      block.signatureProvider === ModelProvider.ANTHROPIC) ||
    (shouldUseResponsesAPI(currentProvider) &&
      isResponsesSignatureProvider(block.signatureProvider));

  if (
    block.signatureProvider &&
    block.signatureProvider !== currentProvider &&
    !isCompatibleCrossProviderSignature
  ) {
    return ThinkingDowngradeReason.CrossProvider;
  }

  if (
    !block.signatureProvider &&
    block.signature?.startsWith('{') &&
    !shouldUseResponsesAPI(currentProvider)
  ) {
    return ThinkingDowngradeReason.OpenAIHeuristic;
  }

  return null;
}

function isToolResultContentBlock(
  block: ContentBlock
): block is TextBlock | ImageBlock | DocumentBlock {
  return (
    block.type === MessageContentBlockType.Text ||
    block.type === MessageContentBlockType.Image ||
    block.type === MessageContentBlockType.Document
  );
}

interface NormalizeThinkingBlocksOptions {
  shouldDowngradeThinkingBlock?: (
    block: ThinkingBlock,
    index: number
  ) => boolean;
  forcedDowngradeReason?: ThinkingDowngradeReason;
}

/**
 * Normalize an assistant-message content array so thinking blocks that are
 * invalid for the current provider are downgraded to plain text blocks
 * (and dropped entirely when they have no reasoning text).
 *
 * Shared by request preparation and signature-error recovery.
 */
function normalizeThinkingBlocks(
  content: ContentBlock[],
  context: ThinkingNormalizationContext,
  options: NormalizeThinkingBlocksOptions = {}
): ContentBlock[] {
  return content.flatMap((block, index): ContentBlock[] => {
    if (
      block.type === MessageContentBlockType.ToolResult &&
      Array.isArray(block.content)
    ) {
      const normalizedContent = normalizeThinkingBlocks(
        block.content as ContentBlock[],
        context
      ).filter(isToolResultContentBlock);
      return [{ ...block, content: normalizedContent } as ContentBlock];
    }

    if (block.type !== MessageContentBlockType.Thinking) {
      return [block];
    }

    const thinkingBlock = block as ThinkingBlock;
    const downgradeReason = options.shouldDowngradeThinkingBlock?.(
      thinkingBlock,
      index
    )
      ? (options.forcedDowngradeReason ??
        ThinkingDowngradeReason.InvalidSignature)
      : getThinkingBlockDowngradeReason(thinkingBlock, context);

    if (!downgradeReason) {
      return [block];
    }

    const thinking = thinkingBlock.thinking?.trim();
    if (!thinking) {
      return [];
    }

    if (context.currentProvider === ModelProvider.GOOGLE) {
      logInfo('[LLM] Dropping invalid thinking block for Google route', {
        messageId: context.messageId,
        reason: downgradeReason,
      });
      return [];
    }

    logInfo('[LLM] Downgrading thinking block to text (invalid signature)', {
      messageId: context.messageId,
      reason: downgradeReason,
    });

    const textBlock: TextBlock = {
      type: MessageContentBlockType.Text,
      text: `<thinking>\n${thinking}\n</thinking>`,
    };
    return [textBlock];
  });
}

function isThinkingBlock(block: ContentBlock): block is ThinkingBlock {
  return block.type === MessageContentBlockType.Thinking;
}

function dropEmptyTextBlocks(content: ContentBlock[]): ContentBlock[] {
  return content.flatMap((block): ContentBlock[] => {
    if (
      block.type === MessageContentBlockType.Text &&
      block.text.trim().length === 0
    ) {
      return [];
    }

    if (
      block.type === MessageContentBlockType.ToolResult &&
      Array.isArray(block.content)
    ) {
      return [
        {
          ...block,
          content: block.content.filter(
            (item) =>
              item.type !== MessageContentBlockType.Text ||
              item.text.trim().length > 0
          ),
        },
      ];
    }

    return [block];
  });
}

function promoteLegacyGeminiThoughtSignature(
  msg: FactoryDroidMessage,
  context: ThinkingNormalizationContext
): FactoryDroidMessage {
  if (!('geminiThoughtSignature' in msg)) {
    return msg;
  }

  const { geminiThoughtSignature, ...messageWithoutLegacy } = msg;
  if (
    context.currentProvider !== ModelProvider.GOOGLE ||
    typeof geminiThoughtSignature !== 'string' ||
    !geminiThoughtSignature.trim() ||
    msg.role !== MessageRole.Assistant ||
    !Array.isArray(msg.content)
  ) {
    return messageWithoutLegacy;
  }

  const thinkingBlocks = msg.content.filter(isThinkingBlock);
  const nonGoogleSignatureProviders = [
    ...new Set(
      thinkingBlocks
        .map((block) => block.signatureProvider)
        .filter((provider) => provider && provider !== ModelProvider.GOOGLE)
    ),
  ];
  if (nonGoogleSignatureProviders.length > 0) {
    logWarn(
      '[LLM] Ignoring legacy Gemini thought signature on mixed-provenance message',
      {
        messageId: msg.id,
        apiProviders: nonGoogleSignatureProviders.flatMap((p) =>
          p === undefined ? [] : [p]
        ),
      }
    );
    return messageWithoutLegacy;
  }

  if (thinkingBlocks.some((block) => block.signature?.trim())) {
    return messageWithoutLegacy;
  }

  let promoted = false;
  const content = msg.content.map((block) => {
    if (promoted || !isThinkingBlock(block)) {
      return block;
    }

    promoted = true;
    return {
      ...block,
      signature: geminiThoughtSignature,
      signatureProvider: ModelProvider.GOOGLE,
    };
  });

  return promoted ? { ...messageWithoutLegacy, content } : messageWithoutLegacy;
}

/**
 * Removes OpenAI reasoning metadata only when a request attempt targets a
 * different managed API route than the one that issued it. Same-route and
 * unstamped legacy messages are preserved for continuity and reactive
 * signature recovery; malformed metadata on non-assistant rows is rejected.
 */
export function stripOpenAIReasoningForForeignRoutes(
  msg: FactoryDroidMessage,
  context: Pick<
    ThinkingNormalizationContext,
    'currentProvider' | 'currentApiProvider'
  >
): FactoryDroidMessage {
  const hasLegacyReasoning = Boolean(
    msg.openaiEncryptedContent || msg.openaiReasoningId
  );

  if (hasLegacyReasoning && msg.role !== MessageRole.Assistant) {
    throw new MetaError(
      'OpenAI reasoning metadata is only valid on assistant messages',
      {
        messageId: msg.id,
        role: msg.role,
        apiProvider: context.currentProvider,
      }
    );
  }

  if (context.currentProvider === ModelProvider.OPENAI) {
    const issuingApiProvider = msg.apiProvider;
    // Messages persisted before `apiProvider` existed, and turns whose route we
    // can't resolve, carry no issuer to compare against. Keep the blob and let
    // the reactive signature recovery handle a mismatch: stripping on unknown
    // would discard reasoning continuity for every pre-existing session to
    // save a single retry.
    if (!issuingApiProvider || !context.currentApiProvider) {
      return msg;
    }
    if (issuingApiProvider === context.currentApiProvider) {
      return msg;
    }

    // Only assistant messages replay reasoning thinking blocks.
    const strippedContent =
      msg.role === MessageRole.Assistant && Array.isArray(msg.content)
        ? stripOpenAIReasoningEncryptedContent(msg.content)
        : undefined;
    if (!hasLegacyReasoning && !strippedContent?.count) {
      return msg;
    }

    logInfo(
      '[LLM] Dropping OpenAI encrypted reasoning metadata issued by a different API route',
      {
        messageId: msg.id,
        apiProvider: context.currentApiProvider,
        previousApiProvider: issuingApiProvider,
      }
    );

    return {
      ...msg,
      content: strippedContent?.content ?? msg.content,
      openaiEncryptedContent: undefined,
      openaiReasoningId: undefined,
    };
  }

  // Non-OpenAI routes never replay reasoning thinking blocks; their
  // thinking-block normalization already handles them.
  if (!hasLegacyReasoning) {
    return msg;
  }

  logInfo(
    '[LLM] Dropping OpenAI encrypted reasoning metadata for non-OpenAI route',
    {
      messageId: msg.id,
      apiProvider: context.currentProvider,
    }
  );

  return {
    ...msg,
    openaiEncryptedContent: undefined,
    openaiReasoningId: undefined,
  };
}

type StripResult = { content: ContentBlock[]; count: number };
type BlockStripper = (
  content: ContentBlock[],
  blockIndex?: number
) => StripResult;
type StripTarget = { messageIndex: number; blockIndex?: number };
interface StripProblematicThinkingBlocksResult {
  messages: FactoryDroidMessage[];
  strippedCount: number;
  lastStrippedMessageIndex?: number;
}

const EMPTY_TEXT_BLOCK: ContentBlock = {
  type: MessageContentBlockType.Text,
  text: '',
};

function isToolUseBlock(block: ContentBlock): block is ToolUseBlock {
  return block.type === MessageContentBlockType.ToolUse;
}

function ensureNonEmpty(blocks: ContentBlock[]): ContentBlock[] {
  return blocks.length > 0 ? blocks : [EMPTY_TEXT_BLOCK];
}

function clearGeminiSignatures(
  content: ContentBlock[],
  targetBlockIndex?: number
): StripResult {
  let count = 0;
  const cleaned = content.map((block, i) => {
    if (targetBlockIndex !== undefined && i !== targetBlockIndex) return block;

    if (isToolUseBlock(block) && block.thoughtSignature) {
      count++;
      const { thoughtSignature: _, ...rest } = block;
      return rest;
    }
    if (isThinkingBlock(block)) {
      count++;
      return { ...block, signature: '' };
    }
    return block;
  });
  return { content: cleaned, count };
}

function downgradeAnthropicThinkingBlocks(
  content: ContentBlock[],
  targetBlockIndex?: number
): StripResult {
  let count = 0;
  const cleaned = normalizeThinkingBlocks(
    content,
    {
      currentProvider: ModelProvider.ANTHROPIC,
      acceptsAnthropicSignatures: false,
    },
    {
      forcedDowngradeReason: ThinkingDowngradeReason.InvalidSignature,
      shouldDowngradeThinkingBlock: (_block, i) => {
        if (targetBlockIndex !== undefined && i !== targetBlockIndex) {
          return false;
        }
        count++;
        return true;
      },
    }
  );
  if (count === 0) return { content, count: 0 };
  return { content: ensureNonEmpty(cleaned), count };
}

function hasAnthropicThinkingSignature(block: ThinkingBlock): boolean {
  if (!block.signature?.trim()) return false;
  if (block.signatureProvider === ModelProvider.ANTHROPIC) return true;
  return (
    block.signatureProvider === undefined && !block.signature.startsWith('{')
  );
}

export function findLastAnthropicSignedMessageIndex(
  messages: FactoryDroidMessage[]
): number {
  return messages.findLastIndex(
    (message) =>
      message.role === MessageRole.Assistant &&
      message.content.some(
        (block) =>
          block.type === MessageContentBlockType.RedactedThinking ||
          (block.type === MessageContentBlockType.Thinking &&
            hasAnthropicThinkingSignature(block))
      )
  );
}

export function isTurnBoundary(message: FactoryDroidMessage): boolean {
  return message.id.startsWith(TURN_BOUNDARY_ID_PREFIX);
}

function hasToolResult(content: ContentBlock[]): boolean {
  return content.some(
    (block) => block.type === MessageContentBlockType.ToolResult
  );
}

/**
 * Keep the human-turn boundary on wires that fold consecutive user messages
 * into one turn (Anthropic Messages, Bedrock Converse). Within each run of
 * non-assistant messages, a human-visible user message that follows a tool
 * result gets an assistant-role boundary inserted right after the last tool
 * result before it, so LLM-only context between them joins the new turn.
 * The boundary is attributed to the assistant turn it closes (same model and
 * effort), which keeps mid-conversation effort planning transparent to it.
 * Pure function of the history: the same input always yields the same bytes
 * at the same positions, so cached prefixes stay stable across requests.
 */
export function insertTurnBoundaries(
  history: readonly FactoryDroidMessageWithCaching[]
): FactoryDroidMessageWithCaching[] {
  const result: FactoryDroidMessageWithCaching[] = [];
  let precedingAssistant: FactoryDroidMessageWithCaching | undefined;
  let lastToolResultIndex = -1;
  for (const message of history) {
    if (message.role === MessageRole.Assistant) {
      precedingAssistant = message;
      lastToolResultIndex = -1;
    } else if (
      Array.isArray(message.content) &&
      hasToolResult(message.content)
    ) {
      lastToolResultIndex = result.length;
    } else if (
      lastToolResultIndex >= 0 &&
      message.role === MessageRole.User &&
      shouldBeVisibleToUI(message)
    ) {
      result.splice(lastToolResultIndex + 1, 0, {
        id: `${TURN_BOUNDARY_ID_PREFIX}${message.id}`,
        role: MessageRole.Assistant,
        content: [
          { type: MessageContentBlockType.Text, text: TURN_BOUNDARY_TEXT },
        ],
        createdAt: message.createdAt,
        updatedAt: message.createdAt,
        ...(precedingAssistant?.modelId && {
          modelId: precedingAssistant.modelId,
        }),
        ...(precedingAssistant?.reasoningEffort && {
          reasoningEffort: precedingAssistant.reasoningEffort,
        }),
      });
      lastToolResultIndex = -1;
    }
    result.push(message);
  }
  return result;
}

/**
 * Map a provider error's message index back to the conversation history the
 * request was built from. Both arrays share their tail (the request may
 * carry a longer prefix, such as an injected summary), so the index is
 * resolved from the end. Turn boundaries exist only in the request array:
 * an index that lands on one has nothing to strip, and boundaries after the
 * index are not counted when measuring the distance from the end.
 */
function resolveSignatureErrorTarget(
  messages: FactoryDroidMessage[],
  location: ReturnType<typeof parseSignatureErrorLocation>,
  requestMessages?: readonly FactoryDroidMessage[]
): StripTarget | undefined {
  if (!location || location.messageIndex < 0) return undefined;
  if (requestMessages === undefined) return undefined;
  const indexed = requestMessages[location.messageIndex];
  if (!indexed || isTurnBoundary(indexed)) return undefined;

  const boundariesAfter = requestMessages
    .slice(location.messageIndex + 1)
    .filter(isTurnBoundary).length;
  const fromEnd =
    requestMessages.length - 1 - location.messageIndex - boundariesAfter;
  if (fromEnd < 0) return undefined;

  const messageIndex = messages.length - 1 - fromEnd;
  if (messageIndex < 0 || messageIndex >= messages.length) return undefined;

  return {
    messageIndex,
    ...(location.blockIndex >= 0 ? { blockIndex: location.blockIndex } : {}),
  };
}

function stripFromMessages(
  messages: FactoryDroidMessage[],
  stripper: BlockStripper,
  target?: StripTarget,
  options: {
    clearGeminiThoughtSignature?: boolean;
    clearOpenAIReasoning?: boolean;
  } = {}
): StripProblematicThinkingBlocksResult {
  const clearGeminiThoughtSignature =
    options.clearGeminiThoughtSignature ?? false;
  const clearOpenAIReasoning = options.clearOpenAIReasoning ?? false;
  let strippedCount = 0;
  let lastStrippedMessageIndex: number | undefined;
  const cleaned = messages.map((msg, i) => {
    if (msg.role !== MessageRole.Assistant || !Array.isArray(msg.content)) {
      return msg;
    }
    if (target && i !== target.messageIndex) return msg;

    const { content, count } = stripper(msg.content, target?.blockIndex);
    const geminiCount =
      clearGeminiThoughtSignature && msg.geminiThoughtSignature ? 1 : 0;
    const openaiCount =
      clearOpenAIReasoning && msg.openaiEncryptedContent ? 1 : 0;
    const total = count + geminiCount + openaiCount;
    if (total === 0) return msg;

    strippedCount += total;
    lastStrippedMessageIndex = i;
    return {
      ...msg,
      content,
      // The original Gemini turn still carries the stripped signatures, so
      // drop it and let the converter rebuild this turn from cleaned blocks.
      geminiNativeContent: undefined,
      ...(clearGeminiThoughtSignature
        ? { geminiThoughtSignature: undefined }
        : {}),
      ...(clearOpenAIReasoning
        ? {
            openaiEncryptedContent: undefined,
            openaiReasoningId: undefined,
            openaiReasoningSummary: undefined,
          }
        : {}),
    };
  });

  return { messages: cleaned, strippedCount, lastStrippedMessageIndex };
}

function stripProblematicThinkingBlocks(
  messages: FactoryDroidMessage[],
  error: unknown,
  requestMessages?: readonly FactoryDroidMessage[]
): StripProblematicThinkingBlocksResult {
  const location = parseSignatureErrorLocation(error);
  let stripper: BlockStripper;
  let clearGeminiThoughtSignature = false;
  let clearOpenAIReasoning = false;
  switch (location?.provider) {
    case 'gemini':
      stripper = clearGeminiSignatures;
      clearGeminiThoughtSignature = true;
      break;
    case 'openai':
      stripper = stripOpenAIReasoningEncryptedContent;
      clearOpenAIReasoning = true;
      break;
    default:
      stripper = downgradeAnthropicThinkingBlocks;
  }
  let target = resolveSignatureErrorTarget(messages, location, requestMessages);
  let result = stripFromMessages(messages, stripper, target, {
    clearGeminiThoughtSignature,
    clearOpenAIReasoning,
  });

  if (target && result.strippedCount === 0) {
    logWarn(
      '[LLM] Targeted strip missed (index mismatch between API request and conversation history), falling back to untargeted strip',
      { index: target.messageIndex }
    );
    target = undefined;
    result = stripFromMessages(messages, stripper, undefined, {
      clearGeminiThoughtSignature,
      clearOpenAIReasoning,
    });
  }

  logWarn('[LLM] Stripped signature data', {
    count: result.strippedCount,
    found: target !== undefined,
    apiProvider: location?.provider,
  });
  return result;
}

export function resolveSignatureRecoveryRawAnchorIndex(params: {
  rawHistory: FactoryDroidMessage[];
  cleanedHistoryWithSummary: FactoryDroidMessage[];
  lastStrippedMessageIndex: number | undefined;
  lastSummary: { anchorId?: string; anchorIndex: number } | undefined;
}): number | undefined {
  const {
    rawHistory,
    cleanedHistoryWithSummary,
    lastStrippedMessageIndex,
    lastSummary,
  } = params;
  if (lastStrippedMessageIndex === undefined) return undefined;

  const lastStrippedMessage =
    cleanedHistoryWithSummary[lastStrippedMessageIndex];
  if (lastStrippedMessage?.id) {
    const idResolvedIndex = rawHistory.findIndex(
      (msg) => msg.id === lastStrippedMessage.id
    );
    if (idResolvedIndex >= 0) return idResolvedIndex;
  }

  let rawAnchorIndex: number | undefined;
  if (lastSummary) {
    if (lastStrippedMessageIndex > 0) {
      let summaryAnchorIndex = -1;
      if (lastSummary.anchorId) {
        summaryAnchorIndex = rawHistory.findIndex(
          (msg) => msg.id === lastSummary.anchorId
        );
      }
      if (summaryAnchorIndex < 0) {
        summaryAnchorIndex = lastSummary.anchorIndex;
      }
      rawAnchorIndex =
        Math.max(0, summaryAnchorIndex + 1) + lastStrippedMessageIndex - 1;
    }
  } else {
    rawAnchorIndex = lastStrippedMessageIndex;
  }

  if (
    rawAnchorIndex !== undefined &&
    (rawAnchorIndex < 0 || rawAnchorIndex >= rawHistory.length)
  ) {
    return undefined;
  }
  return rawAnchorIndex;
}

function filterToolResultBlocks(
  content: ContentBlock[],
  msg: FactoryDroidMessage,
  validToolUseIds: Set<string>,
  seenToolIds: Set<string>
): ContentBlock[] {
  return content.filter((block) => {
    if (
      block.type === MessageContentBlockType.ToolResult &&
      'toolUseId' in block
    ) {
      if (seenToolIds.has(block.toolUseId)) {
        logWarn('[LLM] Duplicate tool_result detected', {
          toolId: block.toolUseId,
          role: msg.role,
        });
        return false;
      }

      if (!validToolUseIds.has(block.toolUseId)) {
        logWarn(
          '[LLM] Orphaned tool_result detected (no corresponding tool_use)',
          {
            toolId: block.toolUseId,
            role: msg.role,
          }
        );
        return false;
      }

      seenToolIds.add(block.toolUseId);
    }
    return true;
  });
}

/** Block types Anthropic accepts a `cache_control` marker on. */
function isCacheableBlock(block: ContentBlock): boolean {
  return (
    block.type === MessageContentBlockType.Text ||
    block.type === MessageContentBlockType.ToolResult ||
    block.type === MessageContentBlockType.ToolUse
  );
}

function applyCacheControlToBlockAt(
  message: FactoryDroidMessageWithCaching,
  blockIndex: number
): FactoryDroidMessageWithCaching {
  return {
    ...message,
    content: (Array.isArray(message.content) ? message.content : []).map(
      (block, index) =>
        index === blockIndex
          ? { ...block, cache_control: FIVE_MINUTE_CACHE_CONTROL }
          : block
    ),
  };
}

/**
 * Copy of `message` with a cache breakpoint on its last cacheable block
 * (string content is normalized to a single text block first), or null when
 * no block can carry one.
 */
function applyCacheControlToLastCacheableBlock(
  message: FactoryDroidMessageWithCaching
): FactoryDroidMessageWithCaching | null {
  if (typeof message.content === 'string') {
    return {
      ...message,
      content: [
        {
          type: MessageContentBlockType.Text,
          text: message.content,
          cache_control: FIVE_MINUTE_CACHE_CONTROL,
        },
      ],
    };
  }

  if (Array.isArray(message.content)) {
    const lastCacheableIndex = message.content.findLastIndex(isCacheableBlock);
    if (lastCacheableIndex >= 0) {
      return applyCacheControlToBlockAt(message, lastCacheableIndex);
    }
  }

  return null;
}

/**
 * Prepare a conversation history for an outgoing LLM request by:
 *
 * 1. Trimming images/PDFs to within provider payload limits (oldest first).
 * 2. Downgrading thinking blocks whose signatures are invalid for the
 *    current provider to plain text.
 * 3. Dropping orphaned `tool_use` / `tool_result` pairs and duplicate
 *    `tool_result` blocks.
 * 4. Skipping messages whose content is empty after filtering.
 * 5. Stripping any pre-existing `cache_control` blocks and re-applying
 *    Anthropic prompt caching to the first context and conversation tail.
 *
 * Extracted from `apps/cli/src/hooks/createLLMStreamingCore.ts` to share
 * with the forthcoming droid-core send-message engine. Behavior is intended
 * to match the CLI helper exactly.
 */
export function prepareMessagesWithCaching<
  TOptions extends PrepareMessagesWithCachingOptions | undefined = undefined,
>(
  conversationHistory: FactoryDroidMessage[],
  context: ThinkingNormalizationContext,
  options?: TOptions
): PrepareMessagesWithCachingReturn<TOptions> {
  const resolvedOptions: PrepareMessagesWithCachingOptions = options ?? {};
  const recovery = resolvedOptions.signatureRecovery
    ? stripProblematicThinkingBlocks(
        conversationHistory,
        resolvedOptions.signatureRecovery.error,
        resolvedOptions.signatureRecovery.requestHistory
      )
    : undefined;
  const sourceMessages = recovery?.messages ?? conversationHistory;
  const legacyNormalizedSourceMessages = sourceMessages.map((msg) =>
    stripOpenAIReasoningForForeignRoutes(
      promoteLegacyGeminiThoughtSignature(msg, context),
      context
    )
  );
  const sanitizedSourceMessages = legacyNormalizedSourceMessages.flatMap(
    (msg): FactoryDroidMessage[] => {
      const content = dropEmptyTextBlocks(msg.content);
      return content.length > 0 ? [{ ...msg, content }] : [];
    }
  );

  // Limit images and PDFs to avoid 413 errors - removes oldest first
  const imageLimitedHistory = limitConversationImages(sanitizedSourceMessages);
  const mediaLimitedHistory = limitConversationPDFs(imageLimitedHistory);

  // First pass: collect all tool_use IDs from assistant messages and
  // tool_result IDs from user/tool messages. Older histories may store
  // Anthropic-shaped tool results on user messages, while newer histories use
  // role:tool.
  const validToolUseIds = new Set<string>();
  const validToolResultIds = new Set<string>();
  for (const msg of mediaLimitedHistory) {
    if (!Array.isArray(msg.content)) {
      continue;
    }

    if (msg.role === MessageRole.Assistant) {
      for (const block of msg.content) {
        if (block.type === MessageContentBlockType.ToolUse && block.id) {
          validToolUseIds.add(block.id);
        }
      }
    }
    for (const block of msg.content) {
      if (
        block.type === MessageContentBlockType.ToolResult &&
        'toolUseId' in block
      ) {
        validToolResultIds.add(block.toolUseId);
      }
    }
  }

  const seenToolIds = new Set<string>();
  const seenToolUseIds = new Set<string>();
  const filteredHistory: FactoryDroidMessage[] = [];

  for (const msg of mediaLimitedHistory) {
    if (msg.role === MessageRole.Assistant) {
      const filteredAssistantContent = msg.content.filter((block) => {
        if (block.type === MessageContentBlockType.ToolUse && block.id) {
          if (seenToolUseIds.has(block.id)) {
            logWarn('[LLM] Duplicate tool_use detected', {
              toolId: block.id,
              role: msg.role,
            });
            return false;
          }

          if (!validToolResultIds.has(block.id)) {
            logWarn(
              '[LLM] Orphaned tool_use detected (no corresponding tool_result)',
              {
                toolId: block.id,
                role: msg.role,
              }
            );
            return false;
          }

          seenToolUseIds.add(block.id);
        }
        return true;
      });

      const normalizedAssistantContent = normalizeThinkingBlocks(
        filteredAssistantContent,
        {
          ...context,
          messageId: msg.id,
        }
      );

      const hasTextContent = hasUsableTextContent(normalizedAssistantContent);
      const hasToolUse = normalizedAssistantContent.some(
        (block) => block.type === MessageContentBlockType.ToolUse
      );
      // Image-generation turns can be image-only (no text, no tool use).
      // Only the Gemini converter replays assistant image blocks as provider
      // context (multi-turn image editing), so keep such turns for
      // Google-bound requests only. Other providers cannot represent
      // assistant images: their converters would reduce the turn to an
      // empty / `content: null` assistant message that strict APIs reject,
      // so image-only turns are still dropped there.
      const hasImageContent =
        context.currentProvider === ModelProvider.GOOGLE &&
        normalizedAssistantContent.some(
          (block) => block.type === MessageContentBlockType.Image
        );

      if (
        normalizedAssistantContent.length === 0 ||
        (!hasTextContent && !hasToolUse && !hasImageContent)
      ) {
        continue;
      }

      filteredHistory.push({
        ...msg,
        content: normalizedAssistantContent,
      });
      continue;
    }

    if (
      Array.isArray(msg.content) &&
      (msg.role === MessageRole.Tool || hasToolResult(msg.content))
    ) {
      const filteredContent = normalizeThinkingBlocks(
        filterToolResultBlocks(msg.content, msg, validToolUseIds, seenToolIds),
        {
          ...context,
          messageId: msg.id,
        }
      );

      const hasTextContent = hasUsableTextContent(filteredContent);
      const containsToolResult = hasToolResult(filteredContent);

      if (
        filteredContent.length === 0 ||
        (!hasTextContent && !containsToolResult)
      ) {
        continue;
      }

      filteredHistory.push({
        ...msg,
        content: filteredContent,
      });
      continue;
    }

    filteredHistory.push(msg);
  }

  // Strip any pre-existing cache_control blocks so we have full control.
  const messagesToUse: FactoryDroidMessageWithCaching[] = filteredHistory.map(
    (msg) => ({
      ...msg,
      content: Array.isArray(msg.content)
        ? msg.content.map((block) => {
            const { cache_control: _, ...blockWithoutCache } = block as {
              cache_control?: unknown;
            } & typeof block;
            return blockWithoutCache;
          })
        : msg.content,
    })
  );

  // Apply up to 3 conversation breakpoints, reserving the fourth Anthropic
  // prompt-caching block for the system prompt:
  //
  // - Pinned prefix breakpoint on the session-start context (tool catalog,
  //   skills, AGENTS.md), re-marked on EVERY request. Anthropic refreshes an
  //   entry's 5-minute TTL only when a request carries a breakpoint at that
  //   position — reads that resolve at deeper positions do not revive
  //   ancestor entries — so a breakpoint written on turn 1 alone expires
  //   mid-session while the identical prefix is still being sent, and every
  //   later session re-writes the whole layer. When the assembler tagged a
  //   block with CACHE_PIN_BLOCK_ID the pin lands there (blocks after it are
  //   volatile, per-session bytes that must stay outside the shared prefix);
  //   otherwise it defaults to the first message's last cacheable block.
  //
  // - First-context endpoint: the last cacheable block in the same message as
  //   the pinned breakpoint. This lets the provider cache the volatile
  //   system-reminder suffix independently from the stable cross-session pin.
  //
  // - Sliding tail breakpoint: the last cacheable block of the FINAL message,
  //   chasing the conversation tail turn over turn.
  //
  // Only the final message carries a slider: a second one on the
  // second-to-last message would sit adjacent to the tail breakpoint with
  // its lookback window fully contained in the tail's, adding nothing while
  // consuming the slot needed for the pinned prefix breakpoint.
  if (messagesToUse.length >= 1) {
    // The tagged context message is not always messages[0]: hook context
    // messages are enqueued ahead of it and reminder re-attachment can
    // insert at index 0. Scan the leading pre-assistant run — everything
    // before the tag is stable session-start context that belongs inside
    // the pinned prefix. A tag past the first assistant turn is not the
    // session-start boundary and is ignored.
    let pinMessageIndex = -1;
    let pinBlockIndex = -1;
    for (const [messageIndex, message] of messagesToUse.entries()) {
      if (message.role === MessageRole.Assistant) break;
      const { content } = message;
      if (!Array.isArray(content)) {
        continue;
      }
      const taggedIndex = content.findLastIndex(
        (block) => block.id === CACHE_PIN_BLOCK_ID && isCacheableBlock(block)
      );
      if (taggedIndex >= 0) {
        pinMessageIndex = messageIndex;
        pinBlockIndex = taggedIndex;
      }
    }
    const pinTargetIndex = pinMessageIndex >= 0 ? pinMessageIndex : 0;
    const pinTarget = messagesToUse[pinTargetIndex];
    const pinnedMessage =
      pinTarget === undefined
        ? undefined
        : pinBlockIndex >= 0
          ? applyCacheControlToBlockAt(pinTarget, pinBlockIndex)
          : applyCacheControlToLastCacheableBlock(pinTarget);
    if (pinnedMessage) {
      messagesToUse[pinTargetIndex] =
        applyCacheControlToLastCacheableBlock(pinnedMessage) ?? pinnedMessage;
    }
  }

  if (messagesToUse.length >= 2) {
    const lastIndex = messagesToUse.length - 1;
    const lastMessage = messagesToUse[lastIndex];

    // Internal System messages (including background task completions) become
    // Anthropic user messages and need the same sliding cache breakpoint.
    if (
      lastMessage !== undefined &&
      [
        MessageRole.Assistant,
        MessageRole.User,
        MessageRole.Tool,
        MessageRole.System,
      ].includes(lastMessage.role)
    ) {
      const slidingLastMessage =
        applyCacheControlToLastCacheableBlock(lastMessage);
      if (slidingLastMessage) {
        messagesToUse[lastIndex] = slidingLastMessage;
      }
    }
  }

  if (resolvedOptions.returnMetadata) {
    const result: PreparedMessagesWithCachingResult = {
      messages: messagesToUse,
      sourceMessages: legacyNormalizedSourceMessages,
      strippedCount: recovery?.strippedCount ?? 0,
    };
    if (recovery?.lastStrippedMessageIndex !== undefined) {
      result.lastStrippedMessageIndex = recovery.lastStrippedMessageIndex;
    }
    return result as PrepareMessagesWithCachingReturn<TOptions>;
  }

  return messagesToUse as PrepareMessagesWithCachingReturn<TOptions>;
}
