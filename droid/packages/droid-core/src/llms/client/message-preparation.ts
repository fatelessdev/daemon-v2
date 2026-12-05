import {
  ChatCompletionReasoningField,
  ModelProvider,
  type ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  type ContentBlock,
  type DocumentBlock,
  type FactoryDroidMessage,
  type FactoryDroidMessageWithCaching,
  type ImageBlock,
  isVisibleProgressUpdate,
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
  withoutNul,
} from '@factory/utils/messages';

import {
  CACHE_PIN_BLOCK_ID,
  FIVE_MINUTE_CACHE_CONTROL,
  ONE_HOUR_CACHE_CONTROL,
  TURN_BOUNDARY_ID_PREFIX,
  TURN_BOUNDARY_TEXT,
} from './constants';
import { ThinkingDowngradeReason } from './enums';
import {
  limitConversationImages,
  limitConversationPDFs,
  stripImagesFromConversation,
} from './image-limits';
import {
  hasOpenAIReasoningReplayItem,
  stripChatCompletionReasoningDetails,
  stripOpenAIReasoningEncryptedContent,
} from './openai-reasoning';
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

const CHAT_COMPLETIONS_REASONING_PROVIDERS: ReadonlySet<
  ThinkingBlock['signatureProvider']
> = new Set([ModelProvider.FACTORY, ModelProvider.GENERIC_CHAT_COMPLETION_API]);
const CHAT_COMPLETIONS_REASONING_FIELDS: ReadonlySet<string> = new Set(
  Object.values(ChatCompletionReasoningField)
);

/**
 * Plaintext Chat Completions reasoning (its signature is the wire field name)
 * moving between Factory-managed and BYOK Chat Completions routes, to a
 * destination that replays reasoning fields. Anthropic-wire Factory routes
 * would replay the field name as a signature.
 */
function isPortableChatCompletionsReasoning(
  block: ThinkingBlock,
  context: ThinkingNormalizationContext
): boolean {
  return (
    context.acceptsChatCompletionsReasoning === true &&
    !context.acceptsAnthropicSignatures &&
    CHAT_COMPLETIONS_REASONING_PROVIDERS.has(context.currentProvider) &&
    CHAT_COMPLETIONS_REASONING_PROVIDERS.has(block.signatureProvider) &&
    CHAT_COMPLETIONS_REASONING_FIELDS.has(block.signature)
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
 *      class of bug as FAC-19104, or
 *    - the block is portable Chat Completions reasoning (see
 *      {@link isPortableChatCompletionsReasoning}).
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
      isResponsesSignatureProvider(block.signatureProvider)) ||
    isPortableChatCompletionsReasoning(block, context);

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
  /** Downgrade every thinking block, whatever the route accepts. */
  signaturesRejected?: boolean;
  /** Called when a block's reasoning is rewritten as `<thinking>` text. */
  onDowngradedToText?: () => void;
}

/**
 * Normalize an assistant-message content array so thinking blocks that are
 * invalid for the current provider are dropped on Google, Anthropic and
 * Bedrock Converse routes and downgraded to plain text blocks elsewhere (and
 * dropped entirely when they have no reasoning text). Visible progress updates
 * always replay as plain text.
 *
 * Shared by request preparation and signature-error recovery.
 */
function normalizeThinkingBlocks(
  content: ContentBlock[],
  context: ThinkingNormalizationContext,
  options: NormalizeThinkingBlocksOptions = {}
): ContentBlock[] {
  return content.flatMap((block): ContentBlock[] => {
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
    const downgradeReason = options.signaturesRejected
      ? ThinkingDowngradeReason.InvalidSignature
      : getThinkingBlockDowngradeReason(thinkingBlock, context);

    if (!downgradeReason) {
      return [block];
    }

    // The user read a progress update as reply text, so a route that cannot
    // replay its signature (Google included) still gets it, as plain text.
    if (isVisibleProgressUpdate(thinkingBlock)) {
      return [
        {
          type: MessageContentBlockType.Text,
          text: thinkingBlock.thinking.trim(),
        },
      ];
    }

    const thinking = thinkingBlock.thinking?.trim();
    if (!thinking) {
      return [];
    }

    // Claude's reasoning_extraction classifier refuses turns that paste in
    // another model's reasoning, so Anthropic, Bedrock Converse and Google drop it.
    if (
      context.currentProvider === ModelProvider.GOOGLE ||
      context.currentProvider === ModelProvider.ANTHROPIC ||
      context.currentProvider === ModelProvider.BEDROCK_CONVERSE
    ) {
      logInfo('[LLM] Dropping invalid thinking block', {
        messageId: context.messageId,
        reason: downgradeReason,
        apiProvider: context.currentProvider,
      });
      return [];
    }

    logInfo('[LLM] Downgrading thinking block to text (invalid signature)', {
      messageId: context.messageId,
      reason: downgradeReason,
    });

    options.onDowngradedToText?.();
    const textBlock: TextBlock = {
      type: MessageContentBlockType.Text,
      text: `<thinking>\n${thinking}\n</thinking>`,
    };
    return [textBlock];
  });
}

/**
 * The Chat Completions converter replays a message's top-level reasoning
 * beside its content, so once a thinking block is rewritten as `<thinking>`
 * text that copy would send the same reasoning twice.
 */
function withoutChatCompletionsReasoning(
  msg: FactoryDroidMessage
): FactoryDroidMessage {
  const {
    chatCompletionReasoningField: _field,
    chatCompletionReasoningContent: _content,
    ...rest
  } = msg;
  return rest;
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

function withoutNulText(content: ContentBlock[]): ContentBlock[] {
  return content.map((block) =>
    block.type === MessageContentBlockType.Text && block.text.includes('\0')
      ? { ...block, text: withoutNul(block.text) }
      : block
  );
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

interface StripSignedPayloadsResult {
  messages: FactoryDroidMessage[];
  strippedCount: number;
  lastStrippedMessageIndex?: number;
}

const EMPTY_TEXT_BLOCK: ContentBlock = {
  type: MessageContentBlockType.Text,
  text: '',
};

const REASONING_FIELD_SIGNATURES: ReadonlySet<string> = new Set(
  Object.values(ChatCompletionReasoningField)
);

function isToolUseBlock(block: ContentBlock): block is ToolUseBlock {
  return block.type === MessageContentBlockType.ToolUse;
}

/**
 * Remove every provider-signed payload from assistant content: redacted
 * thinking, Gemini tool-call signatures, the encrypted content of
 * OpenAI-issued reasoning items (which keep their summary), saved Chat
 * Completions `reasoning_details` (whose blocks keep their text), and every
 * other thinking signature, whatever its shape, by downgrading its block. A
 * Chat Completions signature that only names its reasoning field signs
 * nothing, so its block stays.
 */
function stripSignedBlocks(
  content: ContentBlock[],
  context: ThinkingNormalizationContext
): { content: ContentBlock[]; count: number; downgradedToText: boolean } {
  const openai = stripOpenAIReasoningEncryptedContent(content);
  let { count } = openai;
  let downgradedToText = false;
  const cleaned = openai.content.flatMap((block): ContentBlock[] => {
    if (block.type === MessageContentBlockType.RedactedThinking) {
      count++;
      return [];
    }
    if (isThinkingBlock(block)) {
      const withoutDetails = stripChatCompletionReasoningDetails([block]);
      if (withoutDetails[0] !== block) {
        count++;
        return withoutDetails;
      }
      if (REASONING_FIELD_SIGNATURES.has(block.signature ?? '')) {
        return [block];
      }
    }
    if (isToolUseBlock(block) && block.thoughtSignature) {
      count++;
      const { thoughtSignature: _, ...rest } = block;
      return [rest];
    }
    if (
      isThinkingBlock(block) &&
      block.signatureProvider !== ModelProvider.OPENAI &&
      block.signature?.trim()
    ) {
      count++;
      return normalizeThinkingBlocks([block], context, {
        signaturesRejected: true,
        onDowngradedToText: () => {
          downgradedToText = true;
        },
      });
    }
    return [block];
  });
  if (count === 0) return { content, count, downgradedToText };
  return {
    content: cleaned.length > 0 ? cleaned : [EMPTY_TEXT_BLOCK],
    count,
    downgradedToText,
  };
}

/**
 * Signature recovery: a provider rejected a signature in the request, so the
 * retry carries none. A signature is valid only for the exact content it was
 * issued over, and the rejection does not say which other signed payloads the
 * same rewrite broke, so every one goes, in whichever representation it is
 * stored, including the native Gemini turn the converter would replay
 * verbatim.
 */
function stripSignedPayloads(
  messages: FactoryDroidMessage[],
  context: ThinkingNormalizationContext
): StripSignedPayloadsResult {
  let strippedCount = 0;
  let lastStrippedMessageIndex: number | undefined;
  const cleaned = messages.map((msg, i) => {
    if (msg.role !== MessageRole.Assistant || !Array.isArray(msg.content)) {
      return msg;
    }
    const { content, count, downgradedToText } = stripSignedBlocks(
      msg.content,
      { ...context, messageId: msg.id }
    );
    const total =
      count +
      [
        msg.geminiThoughtSignature,
        msg.geminiNativeContent,
        msg.openaiEncryptedContent,
      ].filter(Boolean).length;
    if (total === 0) return msg;

    strippedCount += total;
    lastStrippedMessageIndex = i;
    return {
      ...(downgradedToText ? withoutChatCompletionsReasoning(msg) : msg),
      content,
      geminiThoughtSignature: undefined,
      geminiNativeContent: undefined,
      openaiEncryptedContent: undefined,
      openaiReasoningId: undefined,
      openaiReasoningSummary: undefined,
    };
  });

  logWarn('[LLM] Stripped signature data', {
    count: strippedCount,
    apiProvider: context.currentProvider,
  });
  return { messages: cleaned, strippedCount, lastStrippedMessageIndex };
}

/**
 * Anthropic-signed thinking, which must be sent back on later requests even
 * when its text is empty (`thinking.display: "updates"`). Streamed blocks
 * always carry `signatureProvider`.
 */
export function isAnthropicSignedThinking(
  block: Pick<ThinkingBlock, 'signatureProvider'> & { signature?: string }
): boolean {
  return (
    block.signatureProvider === ModelProvider.ANTHROPIC &&
    Boolean(block.signature?.trim())
  );
}

function hasAnthropicThinkingSignature(block: ThinkingBlock): boolean {
  if (isAnthropicSignedThinking(block)) return true;
  // Messages persisted before `signatureProvider` was recorded.
  return (
    block.signatureProvider === undefined &&
    Boolean(block.signature.trim()) &&
    !block.signature.startsWith('{')
  );
}

export function findLastPreservedThinkingMessageIndex(
  messages: FactoryDroidMessage[]
): number {
  return messages.findLastIndex(
    (message) =>
      message.role === MessageRole.Assistant &&
      ((Boolean(message.openaiEncryptedContent) &&
        Boolean(message.openaiReasoningId)) ||
        message.content.some(
          (block) =>
            block.type === MessageContentBlockType.RedactedThinking ||
            (block.type === MessageContentBlockType.Thinking &&
              (hasAnthropicThinkingSignature(block) ||
                hasOpenAIReasoningReplayItem(block)))
        ))
  );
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
 * Pure function of the history: the same input always yields the same bytes
 * at the same positions, so cached prefixes stay stable across requests.
 */
export function insertTurnBoundaries(
  history: readonly FactoryDroidMessageWithCaching[]
): FactoryDroidMessageWithCaching[] {
  const result: FactoryDroidMessageWithCaching[] = [];
  let lastToolResultIndex = -1;
  for (const message of history) {
    if (message.role === MessageRole.Assistant) {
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
      });
      lastToolResultIndex = -1;
    }
    result.push(message);
  }
  return result;
}

/**
 * Plan the in-band effort changes for one request: the top-level effort and
 * the effort that takes effect before the source message at each index.
 *
 * On OpenAI's Responses API a request's top-level effort is part of the
 * cached prefix, so changing it re-reads the whole conversation uncached.
 * Models with `supportsMidConversationEffortChanges` instead keep one effort
 * at the top level and mark each later change in-band, before the message
 * where it took effect. Markers derive from the efforts persisted on
 * assistant messages, so each request replays the previous request's markers
 * at the same positions and extends its prefix.
 *
 * The plan covers this model's turns since the last one at an effort the
 * provider cannot express in-band. Its top-level effort is the earliest of
 * those turns whose effort can be a base (a top-level `none` ignores in-band
 * raises); the turns before that one were sent without a plan, so they get no
 * markers. Returns no plan when no such turn exists yet or when the effort
 * has not changed since it.
 *
 * Assistant rows this model did not answer are skipped: another model's
 * turns, whose requests carry that model's own plan, and rows no model wrote,
 * such as an earlier Script run shown as the direct calls it made. So when
 * the session returns to this model, its top-level effort and earlier markers
 * are where its last request left them.
 */
export function planMidConversationEffort<Effort extends ReasoningEffort>({
  sourceMessages,
  modelId,
  currentReasoningEffort,
  isSupportedEffort,
  isSupportedBaseEffort,
}: {
  sourceMessages: readonly FactoryDroidMessage[];
  modelId: string;
  currentReasoningEffort: ReasoningEffort;
  isSupportedEffort: (effort: ReasoningEffort | undefined) => effort is Effort;
  isSupportedBaseEffort: (effort: Effort) => boolean;
}):
  | { baseReasoningEffort: Effort; changes: ReadonlyMap<number, Effort> }
  | undefined {
  if (!isSupportedEffort(currentReasoningEffort)) return undefined;

  // Each non-assistant message takes the effort of the assistant turn that
  // answered it.
  let base: { index: number; effort: Effort } | undefined;
  let nextEffort: Effort = currentReasoningEffort;
  const effortByMessageIndex: Array<Effort | undefined> = [];
  for (let index = sourceMessages.length - 1; index >= 0; index -= 1) {
    const sourceMessage = sourceMessages[index]!;
    if (sourceMessage.role !== MessageRole.Assistant) {
      effortByMessageIndex[index] = nextEffort;
      continue;
    }
    if (sourceMessage.modelId !== modelId) continue;
    if (!isSupportedEffort(sourceMessage.reasoningEffort)) break;
    nextEffort = sourceMessage.reasoningEffort;
    if (isSupportedBaseEffort(nextEffort)) base = { index, effort: nextEffort };
  }
  if (!base) return undefined;

  const changes = new Map<number, Effort>();
  let activeEffort = base.effort;
  for (let index = base.index + 1; index < sourceMessages.length; index += 1) {
    const effort = effortByMessageIndex[index];
    if (effort !== undefined && effort !== activeEffort) {
      changes.set(index, effort);
      activeEffort = effort;
    }
  }
  return changes.size > 0
    ? { baseReasoningEffort: base.effort, changes }
    : undefined;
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

/**
 * The tool-use id a block pairs on, and which end of the pair it is:
 * assistant `tool_use` blocks, and `tool_result` blocks on role:tool or
 * legacy user messages. Every other block passes through the pairing.
 */
function toolPairEnd(
  msg: FactoryDroidMessage,
  block: ContentBlock
): { id: string; isResult: boolean } | undefined {
  if (msg.role === MessageRole.Assistant) {
    return block.type === MessageContentBlockType.ToolUse && block.id
      ? { id: block.id, isResult: false }
      : undefined;
  }
  return block.type === MessageContentBlockType.ToolResult &&
    'toolUseId' in block
    ? { id: block.toolUseId, isResult: true }
    : undefined;
}

/**
 * Keeps, per tool-use id, the newest assistant `tool_use` that a later
 * `tool_result` settles, together with that result, and drops every other
 * block carrying the id. Ids may recur in a history (legacy Kimi MCP ids,
 * mocks that reuse call ids across turns); each occurrence is settled by
 * its own result, so the newest complete pair is the one the conversation
 * is acting on. Positions, not block objects, identify an occurrence: a
 * projected history can reference one block object from several positions.
 * Messages keep their positions; only their blocks are filtered.
 */
function keepNewestToolPairs(
  history: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const pendingToolUses = new Map<string, string>();
  const pairPositions = new Map<string, [string, string]>();
  history.forEach((msg, messageIndex) => {
    if (!Array.isArray(msg.content)) {
      return;
    }
    msg.content.forEach((block, blockIndex) => {
      const end = toolPairEnd(msg, block);
      if (!end) {
        return;
      }
      const position = `${messageIndex}:${blockIndex}`;
      if (!end.isResult) {
        pendingToolUses.set(end.id, position);
        return;
      }
      const toolUse = pendingToolUses.get(end.id);
      if (toolUse) {
        pairPositions.set(end.id, [toolUse, position]);
        pendingToolUses.delete(end.id);
      }
    });
  });
  const keptPositions = new Set([...pairPositions.values()].flat());

  return history.map((msg, messageIndex) => {
    if (!Array.isArray(msg.content)) {
      return msg;
    }
    const content = msg.content.filter((block, blockIndex) => {
      const end = toolPairEnd(msg, block);
      if (!end || keptPositions.has(`${messageIndex}:${blockIndex}`)) {
        return true;
      }
      const metadata = { toolId: end.id, role: msg.role };
      if (pairPositions.has(end.id)) {
        logWarn(
          end.isResult
            ? '[LLM] Duplicate tool_result detected'
            : '[LLM] Duplicate tool_use detected',
          metadata
        );
      } else if (end.isResult) {
        logWarn(
          '[LLM] Orphaned tool_result detected (no corresponding tool_use)',
          metadata
        );
      } else {
        logWarn(
          '[LLM] Orphaned tool_use detected (no corresponding tool_result)',
          metadata
        );
      }
      return false;
    });
    return content.length === msg.content.length ? msg : { ...msg, content };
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

type ConversationCacheControl =
  | typeof FIVE_MINUTE_CACHE_CONTROL
  | typeof ONE_HOUR_CACHE_CONTROL;

function applyCacheControlToBlockAt(
  message: FactoryDroidMessageWithCaching,
  blockIndex: number,
  cacheControl: ConversationCacheControl
): FactoryDroidMessageWithCaching {
  return {
    ...message,
    content: (Array.isArray(message.content) ? message.content : []).map(
      (block, index) =>
        index === blockIndex ? { ...block, cache_control: cacheControl } : block
    ),
  };
}

/**
 * Copy of `message` with a cache breakpoint on its last cacheable block
 * (string content is normalized to a single text block first), or null when
 * no block can carry one.
 */
function applyCacheControlToLastCacheableBlock(
  message: FactoryDroidMessageWithCaching,
  cacheControl: ConversationCacheControl
): FactoryDroidMessageWithCaching | null {
  if (typeof message.content === 'string') {
    return {
      ...message,
      content: [
        {
          type: MessageContentBlockType.Text,
          text: message.content,
          cache_control: cacheControl,
        },
      ],
    };
  }

  if (Array.isArray(message.content)) {
    const lastCacheableIndex = message.content.findLastIndex(isCacheableBlock);
    if (lastCacheableIndex >= 0) {
      return applyCacheControlToBlockAt(
        message,
        lastCacheableIndex,
        cacheControl
      );
    }
  }

  return null;
}

/**
 * A reply that ended on progress updates alone was shown to the user as its
 * answer, so it replays as text: thinking-only turns are dropped below, and
 * providers may strip earlier thinking anyway.
 */
function replayProgressOnlyReplyAsText(
  content: ContentBlock[]
): ContentBlock[] {
  if (
    hasUsableTextContent(content) ||
    content.some((block) => block.type === MessageContentBlockType.ToolUse)
  ) {
    return content;
  }
  return content.map((block) =>
    block.type === MessageContentBlockType.Thinking &&
    isVisibleProgressUpdate(block)
      ? { type: MessageContentBlockType.Text, text: block.thinking }
      : block
  );
}

/**
 * Prepare a conversation history for an outgoing LLM request by:
 *
 * 1. Dropping thinking blocks whose signatures are invalid for the current
 *    provider on Google, Anthropic and Bedrock Converse routes, and
 *    downgrading them to plain text elsewhere.
 * 2. Removing NUL characters from assistant text, including text written
 *    from thinking, and dropping text left empty. Tool output and tool-call
 *    arguments keep their NULs; the Gemini converter cleans native turns.
 * 3. Dropping orphaned `tool_use` / `tool_result` blocks and, for a reused
 *    tool-use id, every occurrence but the newest complete pair.
 * 4. Skipping messages whose content is empty after filtering.
 * 5. Trimming images/PDFs to within provider payload limits (oldest first),
 *    counted over the messages that survived the steps above. For a model
 *    that cannot read images, every image is replaced with a placeholder.
 * 6. Stripping any pre-existing `cache_control` blocks and re-applying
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
    ? stripSignedPayloads(conversationHistory, context)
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
      // Stored text is cleaned before progress replay decides whether the
      // turn has an answer, so NUL-only text cannot hide a progress update.
      const content = dropEmptyTextBlocks(
        msg.role === MessageRole.Assistant
          ? withoutNulText(msg.content)
          : msg.content
      );
      return content.length > 0 ? [{ ...msg, content }] : [];
    }
  );

  const pairedHistory = keepNewestToolPairs(sanitizedSourceMessages);
  const filteredHistory: FactoryDroidMessage[] = [];

  for (const [messageIndex, msg] of pairedHistory.entries()) {
    if (msg.role === MessageRole.Assistant) {
      let downgradedToText = false;
      // Progress replay and thinking downgrades write new text from thinking,
      // so that text loses NUL once it is final.
      const normalizedAssistantContent = dropEmptyTextBlocks(
        withoutNulText(
          normalizeThinkingBlocks(
            replayProgressOnlyReplyAsText(msg.content),
            { ...context, messageId: msg.id },
            {
              onDowngradedToText: () => {
                downgradedToText = true;
              },
            }
          )
        )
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
        ...(downgradedToText ? withoutChatCompletionsReasoning(msg) : msg),
        content: normalizedAssistantContent,
      });
      continue;
    }

    // Branch on the content before pairing: a legacy user message whose
    // results were all dropped keeps the tool-result empty-message rule.
    const sourceContent = sanitizedSourceMessages[messageIndex]?.content;
    if (
      Array.isArray(msg.content) &&
      (msg.role === MessageRole.Tool ||
        (Array.isArray(sourceContent) && hasToolResult(sourceContent)))
    ) {
      const filteredContent = normalizeThinkingBlocks(msg.content, {
        ...context,
        messageId: msg.id,
      });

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

  // Media caps apply to what the request carries: a tool_result dropped
  // above as a duplicate or an orphan must not evict earlier attachments.
  // Evicted media becomes placeholder text, so no message empties here.
  // A model that cannot read images gets the send path's placeholder for
  // every image instead: evicting first would only swap one placeholder text
  // for another a batch at a time, rewriting the cached prefix for nothing.
  const imageLimitedHistory =
    context.supportsImages === false
      ? stripImagesFromConversation(filteredHistory)
      : limitConversationImages(filteredHistory);
  const mediaLimitedHistory = limitConversationPDFs(imageLimitedHistory);

  // Strip any pre-existing cache_control blocks so we have full control.
  const messagesToUse: FactoryDroidMessageWithCaching[] =
    mediaLimitedHistory.map((msg) => ({
      ...msg,
      content: Array.isArray(msg.content)
        ? msg.content.map((block) => {
            const { cache_control: _, ...blockWithoutCache } = block as {
              cache_control?: unknown;
            } & typeof block;
            return blockWithoutCache;
          })
        : msg.content,
    }));

  // Every conversation breakpoint shares one TTL. A one-hour TTL keeps
  // Anthropic's longer-before-shorter ordering only because the system
  // block, which precedes all of them, is always one hour.
  const conversationCacheControl = resolvedOptions.oneHourConversationCache
    ? ONE_HOUR_CACHE_CONTROL
    : FIVE_MINUTE_CACHE_CONTROL;

  // Apply up to 3 conversation breakpoints, reserving the fourth Anthropic
  // prompt-caching block for the system prompt:
  //
  // - Pinned prefix breakpoint on the session-start context (tool catalog,
  //   skills, AGENTS.md), re-marked on EVERY request. Anthropic refreshes an
  //   entry's TTL only when a request carries a breakpoint at that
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
          ? applyCacheControlToBlockAt(
              pinTarget,
              pinBlockIndex,
              conversationCacheControl
            )
          : applyCacheControlToLastCacheableBlock(
              pinTarget,
              conversationCacheControl
            );
    if (pinnedMessage) {
      messagesToUse[pinTargetIndex] =
        applyCacheControlToLastCacheableBlock(
          pinnedMessage,
          conversationCacheControl
        ) ?? pinnedMessage;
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
      const slidingLastMessage = applyCacheControlToLastCacheableBlock(
        lastMessage,
        conversationCacheControl
      );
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

/**
 * Moves the sliding tail breakpoint off the final message onto the last
 * cacheable block of the message before it, keeping its TTL. A prompt-cache
 * promotion ends with a stand-in for the message that will follow the turn's
 * reply, and its entry must end on the reply: the last bytes the next turn
 * repeats. Returns undefined when the final message carries no breakpoint or
 * the message before it cannot carry one.
 */
export function moveTailBreakpointBeforeFinalMessage(
  messages: readonly FactoryDroidMessageWithCaching[]
): FactoryDroidMessageWithCaching[] | undefined {
  const last = messages.at(-1);
  const previous = messages.at(-2);
  if (!last || !previous || !Array.isArray(last.content)) return undefined;
  const tail = last.content.find((block) => block.cache_control)?.cache_control;
  if (!tail) return undefined;
  const moved = applyCacheControlToLastCacheableBlock(
    previous,
    tail.ttl === ONE_HOUR_CACHE_CONTROL.ttl
      ? ONE_HOUR_CACHE_CONTROL
      : FIVE_MINUTE_CACHE_CONTROL
  );
  if (!moved) return undefined;
  return [
    ...messages.slice(0, -2),
    moved,
    {
      ...last,
      content: last.content.map(({ cache_control: _, ...block }) => block),
    },
  ];
}
