import Anthropic from '@anthropic-ai/sdk';
import { type GenerateContentResponse } from '@google/genai';
import OpenAI from 'openai';
import { z } from 'zod';

import {
  ChatCompletionReasoningField,
  ModelProvider,
  OpenAIPhase,
} from '@factory/droid-sdk-core/protocol/llm';
import { ToolUseSchema } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { logError, logInfo, logWarn } from '@factory/logging';
import { approxTokensFromChars } from '@factory/utils/llm';

import {
  AnthropicStopReason,
  OpenAIMessageStatus,
  RetryStrategy,
  StreamingContentBlockType,
} from './enums';
import {
  parseClaudeAskUserInvokeCalls,
  parseNativeToolCallsFromText,
  splitVisibleFromClaudeAskUserText,
  splitVisibleFromNativeToolCallText,
} from './native-tool-call-dsl';
import { parseOptimisticJson } from './optimistic-json-parser';
import {
  createTurnScopedToolCallId,
  isPositionalToolCallId,
  sanitizeToolCallId,
} from './tool-call-ids';
import { normalizeImageMediaType } from '../../messages/utils';
import { LanguageModelFinishReason } from '../../streaming/enums';
import { toolSearchCliTool } from '../../tools/definitions/cli';
import { LLMEmptyResponseError } from '../errors/errors';
import { extractUpstreamRequestId } from '../errors/utils';
import { mapAnthropicFinishReason } from '../provider/anthropic/stop-reason';
import {
  resolveGeminiFinishState,
  resolveGeminiPromptFeedbackState,
} from '../provider/google/finish-reason';
import { mistralStructuredChatCompletionContentSchema } from '../provider/mistral';
import { normalizeApplyPatchToolName } from '../provider/openai/apply-patch-interop';
import {
  throwMappedOpenAIResponseFailedChunkError,
  throwMappedOpenAIResponsesErrorEvent,
} from '../provider/openai/error-handling';
import { mapOpenaiFinishReason } from '../provider/openai/finish-reason';

import type {
  ChunkProcessingOptions,
  EmptyResponseRetryState,
  ExtendedChatCompletionDelta,
  OptimisticParseResult,
  ParsedNativeToolCall,
  ProviderStreamMetadata,
  StreamingCallbacks,
  StreamingContentBlock,
  StreamingState,
  TokenLogprob,
  ToolCallInfo,
} from './types';
import type { CustomModel } from '@factory/common/settings';

/**
 * The one Anthropic wire shape this module parses: the fallback handoff block
 * emitted when a server-side refusal chain switches models. Declared here
 * rather than shared from `@factory/server`, which is server-only and would
 * invert the dependency.
 */
const anthropicFallbackContentBlockSchema = z.object({
  type: z.literal('fallback'),
  from: z.object({ model: z.string().nullish() }).nullish(),
  to: z.object({ model: z.string().nullish() }).nullish(),
  trigger: z
    .object({
      type: z.string().nullish(),
      category: z.string().nullish(),
    })
    .nullish(),
});

/**
 * Non-beta `message_delta.delta.stop_details`, plus the fields the wire also
 * carries that the SDK only declares on `BetaRefusalStopDetails`.
 */
type AnthropicStopDetails = Anthropic.RefusalStopDetails &
  Partial<
    Pick<
      Anthropic.Beta.BetaRefusalStopDetails,
      | 'recommended_model'
      | 'fallback_credit_token'
      | 'fallback_has_prefill_claim'
    >
  >;

/**
 * Generate a unique tool call ID for Gemini
 * Gemini reuses tool call IDs (e.g., uses tool name as ID), so we generate our own unique IDs
 */
function generateToolCallId(): string {
  return `tc-${Math.random().toString(36).substring(2, 15)}`;
}

function generateStableToolCallId(
  rawId: string,
  options: ChunkProcessingOptions
): string {
  return options.nativeToolCallIdSeed
    ? createTurnScopedToolCallId(rawId, options.nativeToolCallIdSeed)
    : generateToolCallId();
}

/**
 * Responses providers can emit per-turn positional ids (`call_0`, `call_1`);
 * remap only that shape so replay history stays unique while added/done events remain stable.
 */
function resolveResponsesToolCallId(
  state: StreamingState,
  rawCallId: string
): string {
  if (!/^call_\d+$/.test(rawCallId)) {
    return rawCallId;
  }
  state.responsesToolCallIdMap ??= {};
  const existing = state.responsesToolCallIdMap[rawCallId];
  if (existing) {
    return existing;
  }
  const generated = generateToolCallId();
  state.responsesToolCallIdMap[rawCallId] = generated;
  return generated;
}

/**
 * Creates initial streaming state.
 */
export function createInitialStreamingState(
  modelProvider?: ModelProvider
): StreamingState {
  return {
    streamingContent: '',
    toolUses: [],
    toolInputBuffers: {},
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      thinkingTokens: 0,
    },
    openaiMessageId: undefined,
    openaiPhase: undefined,
    openaiReasoningId: undefined,
    openaiEncryptedContent: undefined,
    finalStreamingContent: undefined,
    thinkingContent: undefined,
    thinkingSignature: undefined,
    // Index-based content block tracking for interleaved thinking
    contentBlocks: [],
    modelProvider,
  };
}

export function startThinkingDuration(block: StreamingContentBlock): void {
  if (
    block.type === StreamingContentBlockType.Thinking &&
    block.startedAtMs === undefined
  ) {
    block.startedAtMs = Date.now();
  }
}

function completeThinkingDuration(block: StreamingContentBlock): void {
  if (
    block.type !== StreamingContentBlockType.Thinking ||
    block.durationMs !== undefined
  ) {
    return;
  }

  const nowMs = Date.now();
  block.durationMs = Math.max(0, nowMs - (block.startedAtMs ?? nowMs));
}

export function completeContentBlock(
  block: StreamingContentBlock,
  callbacks: StreamingCallbacks
): void {
  completeThinkingDuration(block);
  block.isComplete = true;
  callbacks.onContentBlockComplete?.(block.index, block);
}

function appendOpenAIReasoningDelta({
  state,
  callbacks,
  outputIndex,
  delta,
}: {
  state: StreamingState;
  callbacks: StreamingCallbacks;
  outputIndex: number;
  delta: string;
}): void {
  const thinkingBlock = state.contentBlocks[outputIndex];
  if (thinkingBlock?.type === StreamingContentBlockType.Thinking) {
    startThinkingDuration(thinkingBlock);
    thinkingBlock.content += delta;
    callbacks.onThinkingDelta?.(outputIndex, delta);
  }

  if (!state.openaiReasoningSummary) {
    state.openaiReasoningSummary = '';
  }
  state.openaiReasoningSummary += delta;

  const deltaTokens = approxTokensFromChars(delta.length);
  state.usage.thinkingTokens = (state.usage.thinkingTokens || 0) + deltaTokens;
  callbacks.onThinking?.();
}

function stampGeminiThoughtSignatureOnThinkingBlocks(
  state: StreamingState,
  thoughtSignature: string
): void {
  for (const block of state.contentBlocks) {
    if (
      block.type === StreamingContentBlockType.Thinking &&
      block.signatureProvider === ModelProvider.GOOGLE &&
      !block.signature?.trim()
    ) {
      block.signature = thoughtSignature;
    }
  }
}

function completeIncompleteContentBlocks(
  state: StreamingState,
  callbacks: StreamingCallbacks
): void {
  for (const block of state.contentBlocks) {
    if (!block.isComplete) {
      completeContentBlock(block, callbacks);
    }
  }
}

// Chat Completions has no block-level stop event: reasoning simply stops
// arriving and `content` / `tool_calls` deltas begin. Treat that transition as
// the end of the current thinking phase so the block completes (and reports
// its duration) when thinking ends rather than when the whole message does.
// A later reasoning delta opens a fresh block, so interleaved thinking still
// works.
function completeOpenChatCompletionThinkingBlocks(
  state: StreamingState,
  callbacks: StreamingCallbacks
): void {
  for (const block of state.contentBlocks) {
    if (
      block.type === StreamingContentBlockType.Thinking &&
      !block.isComplete
    ) {
      completeContentBlock(block, callbacks);
    }
  }
}

/**
 * The field a custom tool's raw text is stored under: a Script call is
 * `{ script }` on every wire, so its readers never see a second shape.
 */
function customToolInputField(toolName: string | undefined): string {
  return toolName === TOOL_LLM_ID_SCRIPT ? 'script' : 'input';
}

function getNonEmptyCustomToolInput(
  toolName: string | undefined,
  input: Record<string, unknown> | undefined
): string | undefined {
  const value = input?.[customToolInputField(toolName)];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getPreferredCustomToolInput({
  directInput,
  bufferedInput,
  existingInput,
}: {
  directInput?: string;
  bufferedInput?: string;
  existingInput?: string;
}): string | undefined {
  return [directInput, bufferedInput, existingInput].find(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
}

export function toCustomToolInput(
  toolName: string | undefined,
  input: string | undefined
): Record<string, unknown> {
  return input ? { [customToolInputField(toolName)]: input } : {};
}

function extractTextBlocks(
  blocks: unknown,
  type: string,
  { requireNonEmpty = false }: { requireNonEmpty?: boolean } = {}
): string | undefined {
  if (!Array.isArray(blocks)) {
    return undefined;
  }

  const texts: string[] = [];
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) {
      continue;
    }
    const { type: blockType, text } = block as { type?: string; text?: string };
    if (
      blockType === type &&
      typeof text === 'string' &&
      (!requireNonEmpty || text.length > 0)
    ) {
      texts.push(text);
    }
  }
  return texts.length > 0 ? texts.join('\n') : undefined;
}

interface PartialStringStreamingConfig {
  keys: readonly string[];
  maxValueLength?: number;
}

// Partial-string value keys per tool. Large values use a capped preview so
// parsing and protocol notifications do not grow quadratically with the full
// accumulated input. The complete input still emits when the JSON closes.
const SCRIPT_PARTIAL_INPUT_MAX_LENGTH = 32_768;

const TOOL_PARTIAL_STRING_STREAMING_CONFIG: Record<
  string,
  PartialStringStreamingConfig
> = {
  Create: { keys: ['content'], maxValueLength: 4_096 },
  // ExitSpecMode excludes `plan` because streaming the long body causes
  // flicker on large specs.
  ExitSpecMode: { keys: ['title'] },
  [TOOL_LLM_ID_SCRIPT]: {
    keys: ['script'],
    maxValueLength: SCRIPT_PARTIAL_INPUT_MAX_LENGTH,
  },
};

const MAX_CAPPED_PARTIAL_INPUT_PARSE_LENGTH = 32_768;

function hasCompletedTrailingStringValue(rawInput: string): boolean {
  const trimmed = rawInput.trimEnd();
  if (!trimmed.endsWith('}')) {
    return false;
  }

  let quoteIndex = trimmed.length - 2;
  while (quoteIndex >= 0 && /\s/.test(trimmed.charAt(quoteIndex))) {
    quoteIndex--;
  }
  if (trimmed[quoteIndex] !== '"') {
    return false;
  }

  let precedingBackslashes = 0;
  for (
    let index = quoteIndex - 1;
    index >= 0 && trimmed[index] === '\\';
    index--
  ) {
    precedingBackslashes++;
  }
  return precedingBackslashes % 2 === 0;
}

// Return the first non-empty line of a partial `"plan":"..."` JSON value so
// the ExitSpecMode header can show a title while `plan` streams in before
// `title`. Handles just enough JSON escape semantics (`\n`/`\r` break the
// line, `\"`/`\\`/`\/`/`\t` are single chars) to avoid pulling in a full
// parser.
function extractPartialPlanTitleHint(buffer: string): string | undefined {
  const match = buffer.match(/"plan"\s*:\s*"/);
  if (!match || match.index === undefined) {
    return undefined;
  }
  let pos = match.index + match[0].length;
  let hint = '';
  let hasStartedHint = false;
  while (pos < buffer.length) {
    const ch = buffer.charAt(pos);
    if (ch === '\\' && pos + 1 < buffer.length) {
      const next = buffer.charAt(pos + 1);
      if (next === 'n' || next === 'r') {
        if (!hasStartedHint) {
          pos += 2;
          continue;
        }
        break;
      }
      let value: string;
      if (next === '"' || next === '\\' || next === '/') {
        value = next;
      } else if (next === 't') {
        value = '\t';
      } else {
        value = next;
      }
      if (!hasStartedHint && /\s/.test(value)) {
        pos += 2;
        continue;
      }
      hasStartedHint = true;
      hint += value;
      pos += 2;
      continue;
    }
    if (ch === '"') {
      break;
    }
    if (!hasStartedHint && /\s/.test(ch)) {
      pos++;
      continue;
    }
    hasStartedHint = true;
    hint += ch;
    pos++;
  }
  // Strip markdown wrappers to match ExitSpecModeTool.getPlanTitle output.
  const cleaned = hint
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*]\s+/, '')
    .replace(/^(?:plan|specification|spec)\s*:\s*/i, '')
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .replace(/^__(.+)__$/, '$1')
    .replace(/^`(.+)`$/, '$1')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function parseOptimisticToolInput(
  rawInput: string,
  toolName: string | undefined
): OptimisticParseResult {
  const partialStringConfig = toolName
    ? TOOL_PARTIAL_STRING_STREAMING_CONFIG[toolName]
    : undefined;
  const shouldCapParse =
    partialStringConfig?.maxValueLength !== undefined &&
    rawInput.length > MAX_CAPPED_PARTIAL_INPUT_PARSE_LENGTH &&
    !hasCompletedTrailingStringValue(rawInput);
  const inputToParse = shouldCapParse
    ? rawInput.slice(0, MAX_CAPPED_PARTIAL_INPUT_PARSE_LENGTH)
    : rawInput;
  const result = parseOptimisticJson(inputToParse, {
    attemptCompleteJsonParse: !shouldCapParse,
    includeIncompleteStringValueKeys: partialStringConfig?.keys,
    maxIncompleteStringValueLength: partialStringConfig?.maxValueLength,
  });

  // Display-only fallback: only applied before either `title` or `plan`
  // surface from the real parse. Emitted under a dedicated `titleHint` key
  // (never `title`) so the merged tool input is not misread as a completed
  // proposal with the synthetic hint frozen as its real title.
  if (
    toolName === 'ExitSpecMode' &&
    !('title' in result.data) &&
    !('plan' in result.data)
  ) {
    const hint = extractPartialPlanTitleHint(rawInput);
    if (hint) {
      result.data = { ...result.data, titleHint: hint };
    }
  }

  return result;
}

/**
 * Strictly parse complete tool-call arguments. A whitespace-only payload is a
 * genuine no-argument call; malformed JSON and non-object values fail rather
 * than being coerced to `{}`.
 */
export function parseToolInputJson(
  rawInput: string
):
  | { success: true; input: Record<string, unknown> }
  | { success: false; error: unknown } {
  if (rawInput.trim() === '') {
    return { success: true, input: {} };
  }
  try {
    const parsed = ToolUseSchema.shape.input.safeParse(JSON.parse(rawInput));
    return parsed.success
      ? { success: true, input: parsed.data }
      : { success: false, error: parsed.error };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { success: false, error };
    }
    throw error;
  }
}

/**
 * Call onToolInputDelta only when the parsed data has actually changed since
 * the last emission. Growing partial strings use their length in the retained
 * signature so dedupe state stays bounded as large tool inputs stream.
 */
export function emitToolInputDeltaIfChanged(params: {
  state: StreamingState;
  index: number;
  toolId: string;
  toolName?: string;
  data: Record<string, unknown>;
  callbacks: StreamingCallbacks;
}): void {
  const { state, index, toolId, toolName, data, callbacks } = params;
  const partialStringValueKeys = toolName
    ? TOOL_PARTIAL_STRING_STREAMING_CONFIG[toolName]?.keys
    : undefined;
  const signature = JSON.stringify(
    partialStringValueKeys
      ? Object.fromEntries(
          Object.entries(data).map(([key, value]) => [
            key,
            partialStringValueKeys.includes(key) && typeof value === 'string'
              ? { streamedStringLength: value.length }
              : value,
          ])
        )
      : data
  );
  if (!state.lastEmittedToolInputSignatures) {
    state.lastEmittedToolInputSignatures = {};
  }
  if (state.lastEmittedToolInputSignatures[index] === signature) {
    return;
  }
  state.lastEmittedToolInputSignatures[index] = signature;
  callbacks.onToolInputDelta?.(toolId, data);
}

/**
 * Whether a block was streamed by a model that declined before a fallback
 * handoff and must not be replayed. Anthropic rejects any later request whose
 * assistant turn carries thinking signed by both sides of the handoff, and the
 * serving model never saw the declined tool calls. Text is kept: the fallback
 * model continued from it, and replaying it is accepted.
 */
function isDroppedBeforeFallbackBoundary(
  block: Pick<StreamingContentBlock, 'type' | 'index'>,
  boundaryIndex: number
): boolean {
  return (
    block.index < boundaryIndex &&
    (block.type === StreamingContentBlockType.Thinking ||
      block.type === StreamingContentBlockType.RedactedThinking ||
      block.type === StreamingContentBlockType.ToolUse)
  );
}

/**
 * Drops the declining model's thinking and tool calls at a handoff, so the
 * turn result, the empty-response checks, the executed tools and later
 * requests all see only retained output. Tool uses stay index-aligned with
 * `toolInputBuffers`, so a dropped entry becomes null.
 */
function dropDeclinedFallbackOutput(
  state: StreamingState,
  boundaryIndex: number
): void {
  state.contentBlocks.forEach((block, index) => {
    if (!isDroppedBeforeFallbackBoundary(block, boundaryIndex)) return;
    delete state.contentBlocks[index];
    if (block.type === StreamingContentBlockType.ToolUse) {
      state.toolUses[index] = null;
    }
  });
  state.thinkingContent = undefined;
  state.thinkingSignature = undefined;
}

/**
 * True when the stream produced non-thinking output: text, a tool call, or a
 * completed model-generated image block. Image-only responses
 * (image-generation models) carry no text, tool use, or thinking, so every
 * "did the model answer" check must count these as output.
 */
export function hasStreamingOutput(state: StreamingState): boolean {
  return (
    state.streamingContent.trim().length > 0 ||
    state.toolUses.some((t) => t !== null) ||
    state.contentBlocks.some(
      (block) =>
        block?.type === StreamingContentBlockType.Image && block.isComplete
    )
  );
}

/**
 * Whether the provider explicitly closed the assistant turn: a completed
 * OpenAI `message` item, or an Anthropic-protocol `end_turn` stop reason.
 * Such a turn is a deliberate (possibly silent) answer rather than a dropped
 * stream, so callers skip the empty-response retry and end the agent run
 * instead of re-prompting. Anthropic `max_tokens` / `tool_use` /
 * `pause_turn` stops are not deliberate closes and stay retryable.
 */
export function providerClosedAssistantTurn(
  metadata: ProviderStreamMetadata
): boolean {
  return (
    metadata.openaiMessageStatus === OpenAIMessageStatus.Completed ||
    metadata.anthropicStopReason === AnthropicStopReason.EndTurn
  );
}

export function getStreamingThinkingOrReasoningContent(
  state: StreamingState
): string | undefined {
  return (
    state.thinkingContent ??
    state.openaiReasoningSummary ??
    state.chatCompletionReasoningContent
  );
}

export function hasStreamingThinkingOrReasoningContent(
  state: StreamingState
): boolean {
  return (
    (getStreamingThinkingOrReasoningContent(state)?.trim().length ?? 0) > 0
  );
}

/**
 * Determines whether an empty streaming response should be treated as a retryable error.
 *
 * Returns true when the response contained no text, tool calls, thinking content,
 * or provider-specific reasoning AND was not intentionally ended by the model.
 * When the model sends a stop reason (e.g. end_turn) with no content, it intentionally
 * produced an empty turn — this is valid, not an error.
 *
 * A truly empty response (no stop reason, no content) typically indicates a transient
 * API issue such as rate limiting or a dropped connection.
 */
export function isEmptyResponseError(
  state: StreamingState,
  aborted: boolean
): boolean {
  if (aborted) return false;

  if (
    hasStreamingOutput(state) ||
    hasStreamingThinkingOrReasoningContent(state)
  ) {
    return false;
  }

  // Model intentionally ended with no content — valid empty turn, not an error
  if (state.stopReason) return false;

  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Append visible assistant text to an Anthropic content block and surface it
 * via `onTextDelta`. Shared by the live `text_delta` path and the native
 * tool-call flush so both keep the same content-block bookkeeping.
 */
function appendAnthropicVisibleText(
  state: StreamingState,
  callbacks: StreamingCallbacks,
  blockIndex: number,
  text: string
): void {
  if (!text) return;
  state.streamingContent += text;
  const block = state.contentBlocks[blockIndex];
  if (block?.type === StreamingContentBlockType.Text) {
    block.content += text;
  }
  callbacks.onTextDelta?.(blockIndex, text);
}

interface ProcessAnthropicVisibleContentOptions {
  state: StreamingState;
  callbacks: StreamingCallbacks;
  blockIndex: number;
  text: string;
  options: ChunkProcessingOptions;
}

/**
 * Stream Anthropic `text_delta` content. When AskUser is exposed to the turn,
 * a Claude AskUser invocation written as text instead of a `tool_use` block
 * (or a partial opener split across deltas) is withheld per content block in
 * `state.anthropicNativeToolCallBuffers` and recovered at finalization
 * (`flushAnthropicNativeToolCallContent`). Plain text streams through
 * unchanged.
 */
function processAnthropicVisibleContent({
  state,
  callbacks,
  blockIndex,
  text,
  options,
}: ProcessAnthropicVisibleContentOptions): void {
  if (!text) return;

  if (!options.allowedNativeToolCallNames?.has(TOOL_LLM_ID_ASK_USER)) {
    appendAnthropicVisibleText(state, callbacks, blockIndex, text);
    return;
  }

  const buffers =
    state.anthropicNativeToolCallBuffers ?? new Map<number, string>();
  const combined = (buffers.get(blockIndex) ?? '') + text;
  const { visible, buffered } = splitVisibleFromClaudeAskUserText(combined);
  if (buffered) {
    buffers.set(blockIndex, buffered);
    state.anthropicNativeToolCallBuffers = buffers;
  } else {
    buffers.delete(blockIndex);
  }
  appendAnthropicVisibleText(state, callbacks, blockIndex, visible);
}

/**
 * At a text block's `content_block_stop`, release withheld text that never
 * became an AskUser invocation. Returns true when the block holds an
 * invocation, so its completion waits for the end-of-message decision: a
 * later structured `tool_use` block in the same message wins over recovery.
 */
function holdAnthropicBlockForNativeToolCall(
  state: StreamingState,
  callbacks: StreamingCallbacks,
  blockIndex: number
): boolean {
  const buffers = state.anthropicNativeToolCallBuffers;
  const buffered = buffers?.get(blockIndex);
  if (!buffers || buffered === undefined) return false;
  if (parseClaudeAskUserInvokeCalls(buffered).toolCalls.length > 0) {
    return true;
  }
  buffers.delete(blockIndex);
  appendAnthropicVisibleText(state, callbacks, blockIndex, buffered);
  return false;
}

function releaseHeldAnthropicBlock(
  state: StreamingState,
  callbacks: StreamingCallbacks,
  blockIndex: number,
  text: string
): void {
  appendAnthropicVisibleText(state, callbacks, blockIndex, text);
  const block = state.contentBlocks[blockIndex];
  if (block && !block.isComplete) {
    completeContentBlock(block, callbacks);
  }
}

// A missing stop reason means the stream ended without a terminal event.
const ANTHROPIC_ASK_USER_RECOVERY_STOP_REASONS: ReadonlySet<
  string | undefined
> = new Set([
  undefined,
  AnthropicStopReason.EndTurn,
  AnthropicStopReason.StopSequence,
]);

/**
 * Whether held text in `blockIndex` is an AskUser invocation the model ended
 * its turn on. Quoted examples, mentions mid-prose, refusals, and invocations
 * cut off by `max_tokens` must stay text: converting them into a question the
 * model did not ask makes it apologize and re-quote the markup, which loops.
 */
function isTrailingAnthropicAskUserInvocation(
  state: StreamingState,
  blockIndex: number,
  heldText: string
): boolean {
  if (
    !ANTHROPIC_ASK_USER_RECOVERY_STOP_REASONS.has(state.anthropicStopReason)
  ) {
    return false;
  }
  if (!heldText.trimEnd().endsWith('</invoke>')) return false;
  const hasLaterText = state.contentBlocks.some(
    (block, index) =>
      index > blockIndex &&
      block?.type === StreamingContentBlockType.Text &&
      block.content.trim() !== ''
  );
  if (hasLaterText) return false;
  // Held text starts at the opener, so the block's visible text is everything
  // before it; an odd number of fences there means the opener is quoted.
  const visibleBeforeOpener = state.contentBlocks[blockIndex]?.content ?? '';
  return (visibleBeforeOpener.match(/```/g)?.length ?? 0) % 2 === 0;
}

/**
 * Flush any text withheld in `state.anthropicNativeToolCallBuffers` at stream
 * finalization. When Claude ended its turn on an AskUser invocation written as
 * text instead of a `tool_use` block, recover it into `state.toolUses` (with
 * its arguments in `toolInputBuffers` for the shared post-stream parse) and
 * keep the markup out of visible text. Any other held text, including
 * everything when the message has a structured `tool_use`, is released
 * unchanged so the question is never dropped silently. Mirrors
 * `flushNativeToolCallContent` on the Chat Completions path.
 */
function flushAnthropicNativeToolCallContent(
  state: StreamingState,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  const buffers = state.anthropicNativeToolCallBuffers;
  if (!buffers) return;
  state.anthropicNativeToolCallBuffers = undefined;

  const heldBlocks = [...buffers.entries()]
    .sort(([a], [b]) => a - b)
    .map(([blockIndex, text]) => ({ blockIndex, text }));
  const lastHeld = heldBlocks.at(-1);
  const recovered =
    lastHeld &&
    !state.toolUses.some((toolUse) => toolUse !== null) &&
    isTrailingAnthropicAskUserInvocation(
      state,
      lastHeld.blockIndex,
      lastHeld.text
    )
      ? parseClaudeAskUserInvokeCalls(lastHeld.text)
      : undefined;
  const parsedToolCalls = recovered?.toolCalls ?? [];

  for (const held of heldBlocks) {
    const visible =
      held === lastHeld && recovered && parsedToolCalls.length > 0
        ? recovered.cleanedText
        : held.text;
    releaseHeldAnthropicBlock(state, callbacks, held.blockIndex, visible);
  }
  // Later blocks streamed while this text was held, so appending it reordered
  // the flat content; rebuild it in provider block order. A rebuild only
  // reorders, so skip it when some text has no indexed block (a malformed
  // stream without `content_block_start`) and would be dropped.
  const orderedContent = state.contentBlocks
    .filter((block) => block?.type === StreamingContentBlockType.Text)
    .map((block) => block.content)
    .join('');
  if (orderedContent.length === state.streamingContent.length) {
    state.streamingContent = orderedContent;
  }

  if (parsedToolCalls.length === 0) return;

  for (const parsed of parsedToolCalls) {
    const index = Math.max(state.contentBlocks.length, state.toolUses.length);
    const toolUseId = generateStableToolCallId(parsed.nativeCallId, options);
    const parsedInput: unknown = JSON.parse(parsed.argumentsJson);
    const input = isPlainRecord(parsedInput) ? parsedInput : {};

    while (state.toolUses.length <= index) {
      state.toolUses.push(null);
    }
    state.toolUses[index] = { id: toolUseId, name: parsed.name, input };
    state.toolInputBuffers[index] = parsed.argumentsJson;
    const toolBlock: StreamingContentBlock = {
      type: StreamingContentBlockType.ToolUse,
      index,
      content: '',
      toolUseId,
      toolName: parsed.name,
      isComplete: true,
    };
    state.contentBlocks[index] = toolBlock;

    callbacks.onToolUseDetected?.({ id: toolUseId, name: parsed.name, input });
    callbacks.onContentBlockComplete?.(index, toolBlock);
  }

  logInfo('[LLM] Recovered Claude AskUser invocation from Anthropic text', {
    count: parsedToolCalls.length,
  });

  state.stopReason = mapAnthropicFinishReason(AnthropicStopReason.ToolUse);
}

/**
 * Finalize an Anthropic stream after the SSE loop ends. Idempotent and safe
 * to call even when a stop reason already finalized the stream: its only job
 * is to flush any AskUser invocation still withheld in
 * `state.anthropicNativeToolCallBuffers` for streams that never sent a stop
 * reason or `message_stop`, so withheld text and tool calls are never
 * silently dropped. Mirrors `finalizeOpenAIChatStream`.
 */
export function finalizeAnthropicStreamContent(
  state: StreamingState,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  flushAnthropicNativeToolCallContent(state, callbacks, options);
}

/**
 * Finalizes an Anthropic stream once the provider has declared a stop reason.
 * `message_delta.stop_reason` is semantically terminal and already carries the
 * final usage. Waiting for `message_stop` or transport EOF can otherwise hang
 * forever when an intermediary leaves the response body open.
 */
function finalizeAnthropicStream(
  state: StreamingState,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  if (state.finalStreamingContent !== undefined) return;

  flushAnthropicNativeToolCallContent(state, callbacks, options);
  state.finalStreamingContent = state.streamingContent;
  options.onTokenUsage?.(
    {
      inputTokens: state.usage.inputTokens,
      outputTokens: state.usage.outputTokens,
      cacheCreationTokens: state.usage.cacheCreationInputTokens,
      cacheReadTokens: state.usage.cacheReadInputTokens,
      ...(state.usage.thinkingTokens !== undefined && {
        thinkingTokens: state.usage.thinkingTokens,
      }),
    },
    false
  );
  callbacks.onMessageComplete?.();
}

/**
 * Processes an Anthropic streaming chunk and updates state.
 * @param event - The Anthropic message stream event
 * @param state - The streaming state (will be mutated)
 * @param callbacks - Callbacks for streaming events
 */
export function processAnthropicChunk(
  event: Anthropic.MessageStreamEvent,
  state: StreamingState,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  switch (event.type) {
    case 'message_start': {
      state.upstreamResponseId = event.message?.id ?? undefined;
      // Guard against missing message/usage from custom model proxies
      const messageUsage = event.message?.usage;
      if (!messageUsage) break;
      state.usage.inputTokens = messageUsage.input_tokens ?? 0;
      state.usage.cacheCreationInputTokens =
        messageUsage.cache_creation_input_tokens || 0;
      state.usage.cacheReadInputTokens =
        messageUsage.cache_read_input_tokens || 0;

      // Don't update session totals yet - wait for message_stop to ensure
      // we only count tokens from successful streams (no failed retries)
      break;
    }

    case 'content_block_start': {
      const blockIndex = event.index;

      // Guard against missing content_block from custom model proxies
      if (!event.content_block) break;

      // A server-side refusal fallback switch point, recorded for attribution.
      const fallbackBlock = anthropicFallbackContentBlockSchema.safeParse(
        event.content_block
      );
      if (fallbackBlock.success) {
        dropDeclinedFallbackOutput(state, blockIndex);
        state.contentBlocks[blockIndex] = {
          type: StreamingContentBlockType.Fallback,
          index: blockIndex,
          content: '',
          fallbackFromModel: fallbackBlock.data.from?.model ?? undefined,
          fallbackToModel: fallbackBlock.data.to?.model ?? undefined,
          fallbackCategory: fallbackBlock.data.trigger?.category ?? undefined,
          isComplete: true,
        };
        break;
      }

      if (event.content_block.type === 'tool_use') {
        // Pad with null so the tool call sits at the correct content-block index.
        while (state.toolUses.length <= blockIndex) {
          state.toolUses.push(null);
        }

        state.toolUses[blockIndex] = {
          id: event.content_block.id,
          name: event.content_block.name,
          input: event.content_block.input as Record<string, unknown>,
        };

        // Track in contentBlocks for interleaved thinking support
        state.contentBlocks[blockIndex] = {
          type: StreamingContentBlockType.ToolUse,
          index: blockIndex,
          content: '',
          toolUseId: event.content_block.id,
          toolName: event.content_block.name,
          isComplete: false,
        };

        // Notify about tool use detection immediately
        if (callbacks.onToolUseDetected) {
          callbacks.onToolUseDetected({
            id: event.content_block.id,
            name: event.content_block.name,
            input: event.content_block.input as Record<string, unknown>,
          });
        }
      } else if (event.content_block.type === 'thinking') {
        // Track thinking block for interleaved thinking support
        state.contentBlocks[blockIndex] = {
          type: StreamingContentBlockType.Thinking,
          index: blockIndex,
          content: '',
          signature: '',
          signatureProvider: ModelProvider.ANTHROPIC,
          isComplete: false,
        };
        callbacks.onThinkingBlockStart?.(blockIndex);
        callbacks.onThinking?.();
      } else if (event.content_block.type === 'redacted_thinking') {
        // Handle redacted thinking (safety system triggered)
        const redactedBlock = event.content_block as { data?: string };
        state.contentBlocks[blockIndex] = {
          type: StreamingContentBlockType.RedactedThinking,
          index: blockIndex,
          content: '',
          data: redactedBlock.data || '',
          isComplete: false,
        };
        callbacks.onRedactedThinkingBlock?.(
          blockIndex,
          redactedBlock.data || ''
        );
      } else if (event.content_block.type === 'text') {
        // Track text block for interleaved thinking support
        state.contentBlocks[blockIndex] = {
          type: StreamingContentBlockType.Text,
          index: blockIndex,
          content: '',
          isComplete: false,
        };
      }
      break;
    }

    case 'content_block_delta': {
      const blockIndex = event.index;
      const block = state.contentBlocks[blockIndex];

      // Guard against missing delta from custom model proxies
      if (!event.delta) break;

      if (event.delta.type === 'text_delta') {
        processAnthropicVisibleContent({
          state,
          callbacks,
          blockIndex,
          text: event.delta.text,
          options,
        });
      } else if (event.delta.type === 'thinking_delta') {
        const thinkingDelta = event.delta.thinking ?? '';
        if (thinkingDelta) {
          // Update indexed content block
          if (block?.type === StreamingContentBlockType.Thinking) {
            startThinkingDuration(block);
            block.content += thinkingDelta;
            callbacks.onThinkingDelta?.(blockIndex, thinkingDelta);
          }

          // Keep legacy accumulation for backward compatibility
          if (!state.thinkingContent) {
            state.thinkingContent = '';
          }
          state.thinkingContent += thinkingDelta;

          const deltaTokens = approxTokensFromChars(thinkingDelta.length);
          state.usage.thinkingTokens =
            (state.usage.thinkingTokens || 0) + deltaTokens;
          callbacks.onThinking?.();
        }
      } else if (event.delta.type === 'signature_delta') {
        // Accumulate signature for thinking block
        const signatureDelta =
          (event.delta as { signature?: string }).signature ?? '';
        if (signatureDelta) {
          // Update indexed content block. `signatureProvider` distinguishes
          // real Anthropic (cryptographically verifiable) from Fireworks-
          // Anthropic-compat routes (signature empty / unverifiable, must
          // be downgraded before forwarding to real Anthropic).
          if (block?.type === StreamingContentBlockType.Thinking) {
            block.signature = (block.signature || '') + signatureDelta;
            block.signatureProvider =
              state.modelProvider ?? ModelProvider.ANTHROPIC;
          }

          // Keep legacy accumulation for backward compatibility
          if (!state.thinkingSignature) {
            state.thinkingSignature = '';
          }
          state.thinkingSignature += signatureDelta;
        }
      } else if (
        event.delta.type === 'input_json_delta' &&
        event.index !== undefined
      ) {
        // Accumulate the partial JSON string
        const partialJson = event.delta.partial_json || '';
        const accumulatedInput =
          (state.toolInputBuffers[event.index] ?? '') + partialJson;
        state.toolInputBuffers[event.index] = accumulatedInput;

        // Try to parse partial input and notify streaming state manager
        if (callbacks.onToolInputDelta && partialJson) {
          const toolUse = state.toolUses[event.index];
          if (toolUse && toolUse.id) {
            // Parse the accumulated JSON optimistically
            const parseResult = parseOptimisticToolInput(
              accumulatedInput,
              toolUse.name
            );

            // Only send updates if we have some meaningful data
            if (Object.keys(parseResult.data).length > 0) {
              emitToolInputDeltaIfChanged({
                state,
                index: event.index,
                toolId: toolUse.id,
                toolName: toolUse.name,
                data: parseResult.data,
                callbacks,
              });
            }
          }
        }
      }
      break;
    }

    case 'content_block_stop': {
      // Mark content block as complete
      const stopBlockIndex = event.index;
      const stopBlock = state.contentBlocks[stopBlockIndex];
      if (
        stopBlock &&
        !holdAnthropicBlockForNativeToolCall(state, callbacks, stopBlockIndex)
      ) {
        completeContentBlock(stopBlock, callbacks);
      }
      break;
    }

    case 'message_delta': {
      if (event.usage) {
        // Store the token count in state but don't trigger update callback during streaming
        // This prevents excessive re-renders
        if (typeof event.usage.input_tokens === 'number') {
          state.usage.inputTokens = event.usage.input_tokens;
        }
        if (typeof event.usage.cache_creation_input_tokens === 'number') {
          state.usage.cacheCreationInputTokens =
            event.usage.cache_creation_input_tokens;
        }
        if (typeof event.usage.cache_read_input_tokens === 'number') {
          state.usage.cacheReadInputTokens =
            event.usage.cache_read_input_tokens;
        }
        state.usage.outputTokens = event.usage.output_tokens;
        // Prefer provider usage, retaining the streamed estimate when omitted.
        // The installed SDK does not yet type this usage breakdown.
        const thinkingTokens = (
          event.usage as {
            output_tokens_details?: { thinking_tokens?: number };
          }
        ).output_tokens_details?.thinking_tokens;
        if (typeof thinkingTokens === 'number') {
          state.usage.thinkingTokens = thinkingTokens;
        }
      }
      if (event.delta?.stop_reason) {
        state.stopReason = mapAnthropicFinishReason(event.delta.stop_reason);
        state.anthropicStopReason = event.delta.stop_reason;
      }
      const stopDetails: AnthropicStopDetails | null | undefined =
        event.delta?.stop_details;
      if (stopDetails) {
        state.stopDetails = {
          type: stopDetails.type,
          ...(stopDetails.category ? { category: stopDetails.category } : {}),
          ...(stopDetails.explanation
            ? { explanation: stopDetails.explanation }
            : {}),
          ...(stopDetails.recommended_model
            ? { recommendedModel: stopDetails.recommended_model }
            : {}),
          // Carried for the one retry that may consume it. Deliberately kept
          // out of every log and never persisted: it is a bearer token.
          ...(stopDetails.fallback_credit_token
            ? { creditToken: stopDetails.fallback_credit_token }
            : {}),
          ...(stopDetails.fallback_has_prefill_claim
            ? { hasPrefillClaim: true }
            : {}),
        };
      }
      if (event.delta?.stop_reason) {
        finalizeAnthropicStream(state, callbacks, options);
      }
      break;
    }

    case 'message_stop': {
      finalizeAnthropicStream(state, callbacks, options);
      break;
    }

    default:
      // Ignore other event types
      break;
  }
}

/**
 * A Responses final arguments payload replaces the buffered deltas that the
 * strict parse in sendMessage reads. An empty payload carries no bytes and
 * is not written, so a proxy that empties arguments on the done item cannot
 * turn a truncated stream into a no-argument call.
 */
function recordResponsesFinalArguments(
  state: StreamingState,
  outputIndex: number,
  argumentsJson: string
): void {
  if (argumentsJson !== '') {
    state.toolInputBuffers[outputIndex] = argumentsJson;
  }
}

/**
 * A native client `tool_search_call` follows the `function_call` contract:
 * the added item declares the call with an empty input, and the done item
 * carries the arguments the strict parse reads. The item streams no argument
 * deltas of its own, so the added-time payload stands when a proxy omits
 * arguments from the done item.
 */
function recordOpenAIClientToolSearchCall({
  item,
  outputIndex,
  state,
  toolCalls,
  callbacks,
  complete,
}: {
  item: {
    call_id?: unknown;
    arguments?: unknown;
    execution?: unknown;
  };
  outputIndex: number;
  state: StreamingState;
  toolCalls: Record<number, ToolCallInfo | undefined>;
  callbacks: StreamingCallbacks;
  complete: boolean;
}): void {
  if (
    item.execution !== 'client' ||
    typeof item.call_id !== 'string' ||
    item.call_id.length === 0
  ) {
    return;
  }

  const toolUseId = resolveResponsesToolCallId(state, item.call_id);
  const toolName = toolSearchCliTool.llmId as string;
  const argumentsJson =
    typeof item.arguments === 'string'
      ? item.arguments
      : item.arguments == null
        ? undefined
        : JSON.stringify(item.arguments);

  while (state.toolUses.length <= outputIndex) {
    state.toolUses.push(null);
  }
  if (state.toolUses[outputIndex] == null) {
    toolCalls[outputIndex] = {
      id: toolUseId,
      name: toolName,
      arguments: argumentsJson ?? '',
    };
    state.toolUses[outputIndex] = { id: toolUseId, name: toolName, input: {} };
    state.contentBlocks[outputIndex] = {
      type: StreamingContentBlockType.ToolUse,
      index: outputIndex,
      content: '',
      toolUseId,
      toolName,
      isComplete: false,
    };
    callbacks.onToolUseDetected?.({ id: toolUseId, name: toolName, input: {} });
  } else if (argumentsJson !== undefined) {
    toolCalls[outputIndex] = {
      id: toolUseId,
      name: toolName,
      arguments: argumentsJson,
    };
  }
  if (argumentsJson !== undefined) {
    recordResponsesFinalArguments(state, outputIndex, argumentsJson);
  }
  if (!complete) {
    return;
  }

  const toolBlock = state.contentBlocks[outputIndex];
  if (toolBlock?.type === StreamingContentBlockType.ToolUse) {
    toolBlock.isComplete = true;
    callbacks.onContentBlockComplete?.(outputIndex, toolBlock);
  }
}

/**
 * Optional `namespace` on a Responses `function_call` output item, present
 * on functions the model discovered through native client tool search.
 * Returned as a spreadable fragment so callers add the key only when set.
 */
function readFunctionCallNamespace(item: {
  namespace?: unknown;
}): { namespace: string } | undefined {
  return typeof item.namespace === 'string' && item.namespace.length > 0
    ? { namespace: item.namespace }
    : undefined;
}

/**
 * Processes an OpenAI streaming chunk and updates state
 * @param chunk - The OpenAI response chunk
 * @param state - The streaming state (will be mutated)
 * @param toolCalls - Tool call tracking for OpenAI
 * @param callbacks - Callbacks for streaming events
 */

export function processOpenAIChunk(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  chunk: any, // OpenAI ResponseStreamEvent type is complex and not exported
  state: StreamingState,
  toolCalls: Record<number, ToolCallInfo | undefined>,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  switch (chunk.type) {
    case 'response.created': {
      if (typeof chunk.response?.id === 'string' && chunk.response.id) {
        state.upstreamResponseId = chunk.response.id;
      }
      // Sometimes the initial response includes output with message IDs
      if (chunk.response && chunk.response.output) {
        const messageOutput = chunk.response.output.find(
          (item: { type?: string; id?: string }) =>
            item.type === 'message' && item.id
        );
        if (messageOutput && !state.openaiMessageId) {
          state.openaiMessageId = messageOutput.id;
        }
      }
      break;
    }

    case 'response.output_item.added': {
      const item = chunk.item;
      // Guard against missing item from custom model proxies
      if (!item) break;
      // Capture message ID if this is a message item
      if (item.type === 'message' && 'id' in item && item.id) {
        state.openaiMessageId = item.id;
        // Track text block in contentBlocks for unified content ordering
        state.contentBlocks[chunk.output_index] = {
          type: StreamingContentBlockType.Text,
          index: chunk.output_index,
          content: '',
          isComplete: false,
        };
      } else if (item.type === ChatCompletionReasoningField.Reasoning) {
        // Create thinking block for reasoning item (OpenAI Responses API).
        // Stamp the active model provider (OPENAI or XAI), not a hardcoded
        // OPENAI value. Hardcoding OPENAI makes XAI (Grok) turns look
        // cross-provider on the next request, so normalizeThinkingBlocks
        // rewrites the summary into literal `<thinking>...</thinking>` text
        // that pollutes session traces (same class as FAC-19104).
        // Fall back to OPENAI for tests / legacy callers that don't set
        // `state.modelProvider`.
        state.contentBlocks[chunk.output_index] = {
          type: StreamingContentBlockType.Thinking,
          index: chunk.output_index,
          content: '',
          signatureProvider: state.modelProvider ?? ModelProvider.OPENAI,
          isComplete: false,
        };
        callbacks.onThinkingBlockStart?.(chunk.output_index);
        callbacks.onThinking?.();
      } else if (item.type === 'function_call') {
        // Track tool call for parameter streaming
        const toolUseId = resolveResponsesToolCallId(state, item.call_id);
        const namespace = readFunctionCallNamespace(item);
        toolCalls[chunk.output_index] = {
          id: toolUseId,
          name: item.name,
          arguments: item.arguments,
          ...namespace,
        };

        // Pad with null so the tool call sits at the correct output index.
        while (state.toolUses.length <= chunk.output_index) {
          state.toolUses.push(null);
        }

        state.toolUses[chunk.output_index] = {
          id: toolUseId,
          name: item.name,
          input: {}, // Will be populated as parameters stream
          ...namespace,
        };

        // Track in contentBlocks for unified content ordering
        state.contentBlocks[chunk.output_index] = {
          type: StreamingContentBlockType.ToolUse,
          index: chunk.output_index,
          content: '',
          toolUseId,
          toolName: item.name,
          isComplete: false,
        };

        // Notify about tool use detection
        if (callbacks.onToolUseDetected) {
          callbacks.onToolUseDetected({
            id: toolUseId,
            name: item.name,
            input: {}, // Parameters will stream separately
            ...namespace,
          });
        }
      } else if (item.type === 'custom_tool_call') {
        const normalizedToolName = normalizeApplyPatchToolName(item.name);
        const toolUseId = resolveResponsesToolCallId(state, item.call_id);
        const initialInputValue = getPreferredCustomToolInput({
          directInput: item.input,
          bufferedInput: state.toolInputBuffers[chunk.output_index],
          existingInput: getNonEmptyCustomToolInput(
            normalizedToolName,
            state.toolUses[chunk.output_index]?.input
          ),
        });
        const initialInput = toCustomToolInput(
          normalizedToolName,
          initialInputValue
        );
        if (initialInputValue) {
          state.toolInputBuffers[chunk.output_index] = initialInputValue;
        }

        toolCalls[chunk.output_index] = {
          id: toolUseId,
          name: normalizedToolName,
          arguments: JSON.stringify({
            input: initialInputValue ?? item.input ?? '',
          }),
        };

        while (state.toolUses.length <= chunk.output_index) {
          state.toolUses.push(null);
        }

        state.toolUses[chunk.output_index] = {
          id: toolUseId,
          name: normalizedToolName,
          input: initialInput,
        };

        state.contentBlocks[chunk.output_index] = {
          type: StreamingContentBlockType.ToolUse,
          index: chunk.output_index,
          content: '',
          toolUseId,
          toolName: normalizedToolName,
          isComplete: false,
        };

        callbacks.onToolUseDetected?.({
          id: toolUseId,
          name: normalizedToolName,
          input: initialInput,
        });
      } else if (item.type === 'tool_search_call') {
        recordOpenAIClientToolSearchCall({
          item,
          outputIndex: chunk.output_index,
          state,
          toolCalls,
          callbacks,
          complete: false,
        });
      }
      break;
    }

    case 'response.output_item.done': {
      const item = chunk.item;
      // Guard against missing item from custom model proxies
      if (!item) break;

      if (item.type === 'message') {
        // Proxies can send a blank `id`, so only the id assignment may depend
        // on it — the rest of the message metadata must still be captured.
        if ('id' in item && item.id && !state.openaiMessageId) {
          state.openaiMessageId = item.id;
        }
        // Phase is only available on the done event, not on added.
        const phase: OpenAIPhase | null | undefined = item.phase;
        if (phase !== undefined) {
          state.openaiPhase = phase;
        }
        const status: OpenAIMessageStatus | undefined = item.status;
        if (status !== undefined) {
          state.openaiMessageStatus = status;
        }
        // Mark text block as complete
        const textBlock = state.contentBlocks[chunk.output_index];
        if (textBlock?.type === StreamingContentBlockType.Text) {
          textBlock.isComplete = true;
          callbacks.onContentBlockComplete?.(chunk.output_index, textBlock);
        }
      } else if (item.type === ChatCompletionReasoningField.Reasoning) {
        // Find the thinking block by output_index and mark as complete
        const thinkingBlock = state.contentBlocks[chunk.output_index];
        if (thinkingBlock?.type === StreamingContentBlockType.Thinking) {
          // Store serialized item as signature for restoration in multi-turn conversations.
          // signatureProvider was already stamped when the block was created
          // in the output_item.added reasoning branch above.
          thinkingBlock.signature = JSON.stringify(item);
          completeContentBlock(thinkingBlock, callbacks);
        }

        // Store reasoning ID and encrypted content (legacy)
        state.openaiReasoningId = item.id;
        state.openaiEncryptedContent = item.encrypted_content;

        if (!state.openaiReasoningSummary) {
          state.openaiReasoningSummary =
            extractTextBlocks(item.summary, 'summary_text') ||
            extractTextBlocks(item.content, 'reasoning_text', {
              requireNonEmpty: true,
            });
        }

        // Notify about encrypted thinking
        if (callbacks.onEncryptedThinking) {
          callbacks.onEncryptedThinking(item.encrypted_content, item.id);
        }
      } else if (item.type === 'function_call') {
        // Update final tool call state
        const toolCall = toolCalls[chunk.output_index];
        if (toolCall && state.toolUses[chunk.output_index]) {
          const toolUseId = resolveResponsesToolCallId(state, item.call_id);
          // The done item is authoritative, but keep the namespace seen on
          // the added item if a proxy strips it from the final copy.
          const namespace =
            readFunctionCallNamespace(item) ??
            (toolCall.namespace !== undefined
              ? { namespace: toolCall.namespace }
              : undefined);
          toolCalls[chunk.output_index] = {
            id: toolUseId,
            name: item.name,
            arguments: item.arguments,
            ...namespace,
          };
          state.toolUses[chunk.output_index] = {
            ...state.toolUses[chunk.output_index]!,
            id: toolUseId,
            name: item.name,
            ...namespace,
          };
          if (typeof item.arguments === 'string') {
            recordResponsesFinalArguments(
              state,
              chunk.output_index,
              item.arguments
            );
          }
        }

        // Mark tool_use block as complete in contentBlocks
        const toolBlock = state.contentBlocks[chunk.output_index];
        if (toolBlock?.type === StreamingContentBlockType.ToolUse) {
          toolBlock.isComplete = true;
          callbacks.onContentBlockComplete?.(chunk.output_index, toolBlock);
        }
      } else if (item.type === 'custom_tool_call') {
        const normalizedToolName = normalizeApplyPatchToolName(item.name);
        const toolUseId = resolveResponsesToolCallId(state, item.call_id);
        const finalInputValue = getPreferredCustomToolInput({
          directInput: item.input,
          bufferedInput: state.toolInputBuffers[chunk.output_index],
          existingInput: getNonEmptyCustomToolInput(
            normalizedToolName,
            state.toolUses[chunk.output_index]?.input
          ),
        });
        if (finalInputValue) {
          state.toolInputBuffers[chunk.output_index] = finalInputValue;
        }

        state.toolUses[chunk.output_index] = {
          id: toolUseId,
          name: normalizedToolName,
          input: toCustomToolInput(normalizedToolName, finalInputValue),
        };

        const toolBlock = state.contentBlocks[chunk.output_index];
        if (toolBlock?.type === StreamingContentBlockType.ToolUse) {
          toolBlock.isComplete = true;
          callbacks.onContentBlockComplete?.(chunk.output_index, toolBlock);
        }
      } else if (item.type === 'tool_search_call') {
        recordOpenAIClientToolSearchCall({
          item,
          outputIndex: chunk.output_index,
          state,
          toolCalls,
          callbacks,
          complete: true,
        });
      }
      break;
    }

    case 'response.output_text.done': {
      // Capture message ID from text done event if available
      if ('item_id' in chunk && chunk.item_id && !state.openaiMessageId) {
        state.openaiMessageId = chunk.item_id;
        logInfo(
          '[LLM] Captured OpenAI message ID from response.output_text.done',
          {
            messageId: state.openaiMessageId,
          }
        );
      }
      break;
    }

    case 'response.output_text.delta': {
      // Handle text streaming
      state.streamingContent += chunk.delta;

      // Update indexed content block for unified content tracking
      // Find the text block and its index
      const textBlockEntry = Object.entries(state.contentBlocks).find(
        ([, b]) => b?.type === StreamingContentBlockType.Text && !b.isComplete
      );
      if (textBlockEntry) {
        const [blockIndex, textBlock] = textBlockEntry;
        textBlock.content += chunk.delta;

        // Notify streaming state manager with block index
        if (callbacks.onTextDelta) {
          callbacks.onTextDelta(parseInt(blockIndex, 10), chunk.delta);
        }
      }
      break;
    }

    /* ----------------------------------------------
     * OpenAI Responses reasoning / thinking streaming
     * ---------------------------------------------- */
    case 'response.reasoning_summary_part.added':
    case 'response.reasoning_part.added': {
      callbacks.onThinking?.();
      break;
    }

    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta': {
      const delta = chunk.delta ?? '';
      const outputIndex =
        typeof chunk.output_index === 'number' ? chunk.output_index : 0;
      appendOpenAIReasoningDelta({
        state,
        callbacks,
        outputIndex,
        delta,
      });
      break;
    }

    case 'response.reasoning_summary_text.done':
    case 'response.reasoning_summary_part.done':
    case 'response.reasoning_text.done':
    case 'response.reasoning_part.done': {
      break;
    }

    case 'response.function_call_arguments.delta': {
      // Handle tool parameter streaming
      const toolCall = toolCalls[chunk.output_index];
      if (toolCall) {
        // Accumulate the partial arguments
        const accumulatedInput =
          (state.toolInputBuffers[chunk.output_index] ?? '') + chunk.delta;
        state.toolInputBuffers[chunk.output_index] = accumulatedInput;

        // Try to parse partial input and notify streaming state manager
        if (callbacks.onToolInputDelta && chunk.delta) {
          // Parse the accumulated arguments optimistically
          const parseResult = parseOptimisticToolInput(
            accumulatedInput,
            toolCall.name
          );

          // Only send updates if we have some meaningful data
          if (Object.keys(parseResult.data).length > 0) {
            emitToolInputDeltaIfChanged({
              state,
              index: chunk.output_index,
              toolId: toolCall.id,
              toolName: toolCall.name,
              data: parseResult.data,
              callbacks,
            });
          }
        }
      }
      break;
    }

    case 'response.function_call_arguments.done': {
      // Handle completion of tool arguments
      const toolCall = toolCalls[chunk.output_index];
      if (
        toolCall &&
        state.toolUses[chunk.output_index] &&
        typeof chunk.arguments === 'string'
      ) {
        recordResponsesFinalArguments(
          state,
          chunk.output_index,
          chunk.arguments
        );
      }
      break;
    }

    case 'response.custom_tool_call_input.delta': {
      if (!state.toolInputBuffers[chunk.output_index]) {
        state.toolInputBuffers[chunk.output_index] = '';
      }
      state.toolInputBuffers[chunk.output_index] += chunk.delta;

      const toolUseId =
        toolCalls[chunk.output_index]?.id ??
        state.toolUses[chunk.output_index]?.id;
      if (callbacks.onToolInputDelta && chunk.delta && toolUseId) {
        const bufferedInput = state.toolInputBuffers[chunk.output_index] ?? '';
        const toolName =
          toolCalls[chunk.output_index]?.name ??
          state.toolUses[chunk.output_index]?.name;
        // Completion still stores the full buffer; only notifications are capped.
        const streamedInput =
          toolName === TOOL_LLM_ID_SCRIPT
            ? bufferedInput.slice(0, SCRIPT_PARTIAL_INPUT_MAX_LENGTH)
            : bufferedInput;
        emitToolInputDeltaIfChanged({
          state,
          index: chunk.output_index,
          toolId: toolUseId,
          data: toCustomToolInput(toolName, streamedInput),
          callbacks,
        });
      }
      break;
    }

    case 'response.custom_tool_call_input.done': {
      const toolCall = toolCalls[chunk.output_index];
      const existingToolUse = state.toolUses[chunk.output_index];
      const toolName = toolCall?.name ?? existingToolUse?.name ?? '';
      const finalInputValue = getPreferredCustomToolInput({
        directInput: chunk.input,
        bufferedInput: state.toolInputBuffers[chunk.output_index],
        existingInput: getNonEmptyCustomToolInput(
          toolName,
          existingToolUse?.input
        ),
      });
      if (finalInputValue) {
        state.toolInputBuffers[chunk.output_index] = finalInputValue;
      }

      if (toolCall || existingToolUse) {
        state.toolUses[chunk.output_index] = {
          id: toolCall?.id ?? existingToolUse?.id ?? '',
          name: toolName,
          input: toCustomToolInput(toolName, finalInputValue),
        };
      }
      break;
    }

    case 'response.completed':
    case 'response.incomplete': {
      // Handle response completion (both completed and incomplete)
      state.finalStreamingContent = state.streamingContent;
      state.stopReason = mapOpenaiFinishReason(
        chunk.type === 'response.incomplete' ? 'max_output_tokens' : 'stop'
      );

      // Proxies that drop `response.created` still send the id here.
      if (
        !state.upstreamResponseId &&
        typeof chunk.response?.id === 'string' &&
        chunk.response.id
      ) {
        state.upstreamResponseId = chunk.response.id;
      }

      // Extract and store message ID from the response output if we don't have it yet
      if (!state.openaiMessageId && chunk.response?.output) {
        const messageOutput = chunk.response.output.find(
          (item: { type?: string; id?: string }) => item.type === 'message'
        );
        if (messageOutput && messageOutput.id) {
          state.openaiMessageId = messageOutput.id;
        }
      }

      if (chunk.response && chunk.response.usage) {
        const rawInputTokens = chunk.response.usage.input_tokens || 0;
        const inputDetails = chunk.response.usage.input_tokens_details;
        state.usage.outputTokens = chunk.response.usage.output_tokens || 0;
        // OpenAI names prompt-cache writes `cache_write_tokens`; the
        // Anthropic-style name is still accepted from gateways that use it.
        state.usage.cacheCreationInputTokens =
          inputDetails?.cache_write_tokens ||
          inputDetails?.cache_creation_input_tokens ||
          0;
        state.usage.cacheReadInputTokens = inputDetails?.cached_tokens || 0;

        // OpenAI Responses API reports input_tokens as TOTAL (including cache
        // reads and writes). Split it into the same disjoint buckets as the
        // Anthropic path so cache writes are priced as cache creation.
        state.usage.inputTokens = Math.max(
          0,
          rawInputTokens -
            state.usage.cacheReadInputTokens -
            state.usage.cacheCreationInputTokens
        );

        const finalThinking =
          chunk.response.usage.output_tokens_details?.reasoning_tokens;
        if (typeof finalThinking === 'number') {
          state.usage.thinkingTokens = finalThinking;
        }
        options.onTokenUsage?.(
          {
            inputTokens: state.usage.inputTokens,
            cacheCreationTokens: state.usage.cacheCreationInputTokens,
            cacheReadTokens: state.usage.cacheReadInputTokens,
            outputTokens: state.usage.outputTokens,
            ...(state.usage.thinkingTokens !== undefined && {
              thinkingTokens: state.usage.thinkingTokens,
            }),
          },
          false
        );
      }

      if (callbacks.onMessageComplete) {
        callbacks.onMessageComplete();
      }
      break;
    }

    case 'response.failed': {
      throwMappedOpenAIResponseFailedChunkError(chunk);
      break;
    }

    case 'error': {
      // Same flat-frame gap as in processOpenAIChatChunk: xAI and OpenAI end
      // Responses SSE streams with this frame and the SDK does not throw on it.
      throwMappedOpenAIResponsesErrorEvent(chunk);
      break;
    }

    default:
      // Ignore other chunk types
      break;
  }
}

function emitOpenAIChatToolUseDetected(params: {
  state: StreamingState;
  callbacks: StreamingCallbacks;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  thoughtSignature?: string;
}): void {
  const { state, callbacks, toolCallId, toolName, input, thoughtSignature } =
    params;

  if (!toolName) return;

  const existingBlock = state.contentBlocks.find(
    (block) =>
      block.type === StreamingContentBlockType.ToolUse &&
      block.toolUseId === toolCallId
  );
  if (existingBlock) return;

  callbacks.onToolUseDetected?.({
    id: toolCallId,
    name: toolName,
    input,
    ...(thoughtSignature && { thoughtSignature }),
  });

  const toolBlockIndex = state.contentBlocks.length;
  state.contentBlocks.push({
    type: StreamingContentBlockType.ToolUse,
    index: toolBlockIndex,
    content: '',
    toolUseId: toolCallId,
    toolName,
    isComplete: false,
  });
}

/**
 * Append visible assistant text to the open Chat-Completions text block,
 * creating one if needed, and surface it via `onTextDelta`. Shared by the
 * live `delta.content` path and the native-tool-call flush so both keep the
 * same content-block bookkeeping.
 */
function appendChatCompletionVisibleText(
  state: StreamingState,
  callbacks: StreamingCallbacks,
  text: string
): void {
  if (!text) return;

  completeOpenChatCompletionThinkingBlocks(state, callbacks);
  state.streamingContent += text;

  let textBlockIndex = state.contentBlocks.findIndex(
    (b) => b.type === StreamingContentBlockType.Text && !b.isComplete
  );
  let textBlock = state.contentBlocks[textBlockIndex];

  if (textBlock === undefined) {
    textBlockIndex = state.contentBlocks.length;
    textBlock = {
      type: StreamingContentBlockType.Text,
      index: textBlockIndex,
      content: '',
      isComplete: false,
    };
    state.contentBlocks.push(textBlock);
  }

  textBlock.content += text;
  callbacks.onTextDelta?.(textBlockIndex, text);
}

interface ProcessChatCompletionVisibleContentOptions {
  state: StreamingState;
  callbacks: StreamingCallbacks;
  text: string;
}

function processChatCompletionVisibleContent({
  state,
  callbacks,
  text,
}: ProcessChatCompletionVisibleContentOptions): void {
  if (!text) return;

  const combined = (state.chatNativeToolCallBuffer ?? '') + text;
  const { visible, buffered } = splitVisibleFromNativeToolCallText(combined);
  state.chatNativeToolCallBuffer = buffered || undefined;
  appendChatCompletionVisibleText(state, callbacks, visible);
}

interface AppendChatCompletionReasoningOptions {
  state: StreamingState;
  callbacks: StreamingCallbacks;
  modelProvider: ModelProvider | undefined;
  reasoningText: string;
  reasoningEntry: ChatCompletionReasoningField;
}

function appendChatCompletionReasoning({
  state,
  callbacks,
  modelProvider,
  reasoningText,
  reasoningEntry,
}: AppendChatCompletionReasoningOptions): void {
  if (!reasoningText) return;

  let thinkingBlockIndex = state.contentBlocks.findIndex(
    (block) =>
      block.type === StreamingContentBlockType.Thinking && !block.isComplete
  );
  let thinkingBlock = state.contentBlocks[thinkingBlockIndex];

  if (thinkingBlock === undefined) {
    thinkingBlockIndex = state.contentBlocks.length;
    // Stamp the active model's provider so replay preserves reasoning as a
    // thinking block instead of downgrading it to visible text.
    // Fall back to OPENAI for tests / legacy callers that don't
    // set `state.modelProvider`.
    thinkingBlock = {
      type: StreamingContentBlockType.Thinking,
      index: thinkingBlockIndex,
      content: '',
      signature: modelProvider === ModelProvider.GOOGLE ? '' : reasoningEntry,
      signatureProvider: modelProvider ?? ModelProvider.OPENAI,
      isComplete: false,
    };
    state.contentBlocks.push(thinkingBlock);
    callbacks.onThinkingBlockStart?.(thinkingBlockIndex);
  }

  startThinkingDuration(thinkingBlock);
  thinkingBlock.content += reasoningText;
  callbacks.onThinkingDelta?.(thinkingBlockIndex, reasoningText);

  // Keep legacy accumulation for backward compatibility
  if (!state.chatCompletionReasoningField) {
    state.chatCompletionReasoningField = reasoningEntry;
  }
  if (!state.chatCompletionReasoningContent) {
    state.chatCompletionReasoningContent = '';
  }
  state.chatCompletionReasoningContent += reasoningText;
  callbacks.onThinking?.();
}

interface ProcessStructuredChatCompletionContentOptions {
  content: unknown;
  state: StreamingState;
  callbacks: StreamingCallbacks;
  modelProvider: ModelProvider | undefined;
}

function processStructuredChatCompletionContent({
  content,
  state,
  callbacks,
  modelProvider,
}: ProcessStructuredChatCompletionContentOptions): boolean {
  const parsed =
    mistralStructuredChatCompletionContentSchema.safeParse(content);
  if (!parsed.success) return false;

  for (const part of parsed.data) {
    if (part === undefined) continue;

    if (part.type === 'text') {
      processChatCompletionVisibleContent({
        state,
        callbacks,
        text: part.text,
      });
      continue;
    }

    let thinkingText = '';
    for (const entry of part.thinking) {
      if (entry !== undefined) {
        thinkingText += entry.text;
      }
    }
    appendChatCompletionReasoning({
      state,
      callbacks,
      modelProvider,
      reasoningText: thinkingText,
      reasoningEntry: ChatCompletionReasoningField.ReasoningContent,
    });
  }

  return true;
}

function inferNativeToolNameFromInputShape(
  argumentsJson: string,
  options: ChunkProcessingOptions
): string | undefined {
  if (!options.nativeToolCallInputSchemas?.length) return undefined;

  const parsed = parseToolInputJson(argumentsJson);
  if (!parsed.success) return undefined;
  const { input } = parsed;

  const inputKeys = Object.keys(input);
  if (inputKeys.length === 0) return undefined;

  const candidates = options.nativeToolCallInputSchemas.filter((tool) => {
    if (!options.allowedNativeToolCallNames?.has(tool.name)) return false;
    const schema = tool.inputSchema;
    if (!isPlainRecord(schema)) return false;
    const properties = schema.properties;
    if (!isPlainRecord(properties)) return false;

    const propertyNames = new Set(Object.keys(properties));
    if (inputKeys.some((key) => !propertyNames.has(key))) return false;

    const required = Array.isArray(schema.required)
      ? schema.required.filter((key): key is string => typeof key === 'string')
      : [];
    return required.every((key) => Object.hasOwn(input, key));
  });

  const [candidate] = candidates;
  return candidates.length === 1 ? candidate?.name : undefined;
}

function resolveNativeToolCallName(
  parsed: ParsedNativeToolCall,
  options: ChunkProcessingOptions
): ParsedNativeToolCall {
  if (options.allowedNativeToolCallNames?.has(parsed.name)) return parsed;

  const inferredName = inferNativeToolNameFromInputShape(
    parsed.argumentsJson,
    options
  );
  return inferredName ? { ...parsed, name: inferredName } : parsed;
}

/**
 * Flush any text withheld in `state.chatNativeToolCallBuffer` at stream
 * finalization. When a model emitted its native tool-call envelope as text
 * instead of structured `delta.tool_calls`, recover the structured calls into
 * the `toolCalls` accumulator + `state.toolUses` (so the existing finish-reason
 * argument parsing handles them) and keep the marker envelope out of visible
 * text. Non-marker text (a withheld partial prefix, or text surrounding the
 * section) is surfaced normally. No-op when the provider already streamed
 * structured tool calls. See `native-tool-call-dsl.ts` (CL-564 / CL-680).
 */
function flushNativeToolCallContent(
  state: StreamingState,
  toolCalls: Record<number, ToolCallInfo | undefined>,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  const buffer = state.chatNativeToolCallBuffer;
  if (!buffer) return;
  state.chatNativeToolCallBuffer = undefined;

  const { toolCalls: parsedToolCalls, cleanedText } =
    parseNativeToolCallsFromText(buffer);
  const resolvedToolCalls = parsedToolCalls.map((parsed) =>
    resolveNativeToolCallName(parsed, options)
  );

  // Only synthesize tool calls from text when the provider did not already
  // stream structured ones — structured `delta.tool_calls` always win.
  if (resolvedToolCalls.length === 0 || Object.keys(toolCalls).length > 0) {
    // Surface any legitimate text (a withheld partial marker that never
    // completed, or prose surrounding the section) so we never drop content.
    appendChatCompletionVisibleText(state, callbacks, cleanedText);
    return;
  }

  const unexposedToolCall = resolvedToolCalls.find(
    (parsed) => !options.allowedNativeToolCallNames?.has(parsed.name)
  );
  if (unexposedToolCall) {
    // Leave marker-like text visible when it names a tool that was not exposed
    // to this turn; only the strict allowlisted path can synthesize executable
    // tool calls from text.
    appendChatCompletionVisibleText(state, callbacks, buffer);
    logWarn('[LLM] Ignoring native tool-call DSL with unexposed tool name', {
      toolName: unexposedToolCall.name,
    });
    return;
  }

  // Surface legitimate prose surrounding the parsed, allowlisted tool-call
  // section while keeping the marker envelope itself out of visible text.
  appendChatCompletionVisibleText(state, callbacks, cleanedText);

  for (const [ordinal, parsed] of resolvedToolCalls.entries()) {
    const index = state.toolUses.length;
    const toolCallId = generateStableToolCallId(
      parsed.nativeCallId || `${parsed.name}:${ordinal}`,
      options
    );

    toolCalls[index] = {
      id: toolCallId,
      name: parsed.name,
      arguments: parsed.argumentsJson,
    };
    state.toolUses.push({ id: toolCallId, name: parsed.name, input: {} });
    if (parsed.argumentsJson) {
      state.toolInputBuffers[index] = parsed.argumentsJson;
    }

    emitOpenAIChatToolUseDetected({
      state,
      callbacks,
      toolCallId,
      toolName: parsed.name,
      input: {},
    });
  }

  logInfo('[LLM] Recovered native tool-call DSL from text content', {
    count: resolvedToolCalls.length,
  });

  state.stopReason = mapOpenaiFinishReason('tool_calls');
}

function completeOpenAIChatToolUseBlocks(
  state: StreamingState,
  toolCalls: Record<number, ToolCallInfo | undefined>
): void {
  for (const toolCall of Object.values(toolCalls)) {
    if (!toolCall) continue;
    const toolBlock = state.contentBlocks.find(
      (b) =>
        b.type === StreamingContentBlockType.ToolUse &&
        b.toolUseId === toolCall.id
    );
    if (toolBlock) {
      toolBlock.isComplete = true;
    }
  }
}

function finalizeOpenAIChatToolCalls(
  state: StreamingState,
  toolCalls: Record<number, ToolCallInfo | undefined>,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  flushNativeToolCallContent(state, toolCalls, callbacks, options);
  completeOpenAIChatToolUseBlocks(state, toolCalls);
}

/**
 * Processes an OpenAI Chat Completions streaming chunk and updates state
 * @param chunk - The OpenAI chat completion chunk
 * @param state - The streaming state (will be mutated)
 * @param toolCalls - Tool calls accumulator
 * @param callbacks - Callbacks for streaming events
 * @param responseHeaders - Optional response headers (for Fireworks cached token usage)
 */
export function processOpenAIChatChunk(
  chunk: OpenAI.Chat.ChatCompletionChunk,
  state: StreamingState,
  toolCalls: Record<number, ToolCallInfo | undefined>,
  callbacks: StreamingCallbacks,
  responseHeaders?: Headers,
  options: ChunkProcessingOptions = {}
): void {
  // The SDK only throws when a stream `error` frame nests its details under
  // `error`; the flat frame Fireworks sends is yielded as an ordinary chunk and
  // would otherwise end the stream silently as an empty response.
  if ((chunk as { type?: unknown }).type === 'error') {
    throwMappedOpenAIResponsesErrorEvent(chunk);
  }

  const modelProvider = state.modelProvider;
  // Track provider tool call ID to local index, for providers without an
  // explicit index (e.g., Gemini) and for detecting a reused index. Keyed by
  // the id the provider sent (not a regenerated one) because that is what
  // later deltas carry. Scoped per chunk and rebuilt from existing toolCalls.
  const toolCallIdToIndex: Record<string, number> = {};
  let nextAutoIndex = 0;

  // Rebuild ID-to-index mapping from existing tool calls
  for (const [indexStr, toolCall] of Object.entries(toolCalls)) {
    if (!toolCall) continue;
    const idx = parseInt(indexStr, 10);
    nextAutoIndex = Math.max(nextAutoIndex, idx + 1);
    const providerId = toolCall.providerId ?? toolCall.id;
    if (providerId) {
      toolCallIdToIndex[providerId] = idx;
    }
  }

  // Session totals are committed per attempt by the send loop.
  if (chunk.usage) {
    // The SDK type predates `cache_write_tokens`, which GPT-5.6+ reports here
    // as it does in Responses `input_tokens_details`.
    const promptDetails:
      | { cached_tokens?: number; cache_write_tokens?: number }
      | null
      | undefined = chunk.usage.prompt_tokens_details;
    state.usage.cacheCreationInputTokens =
      promptDetails?.cache_write_tokens || 0;
    state.usage.cacheReadInputTokens = promptDetails?.cached_tokens || 0;
    // Check for Fireworks cached token header if not in chunk usage
    if (!state.usage.cacheReadInputTokens && responseHeaders) {
      const fireworksCachedTokens = responseHeaders.get(
        'fireworks-cached-prompt-tokens'
      );
      if (fireworksCachedTokens) {
        state.usage.cacheReadInputTokens = Number(fireworksCachedTokens);
      }
    }
    state.usage.inputTokens = Math.max(
      0,
      (chunk.usage.prompt_tokens || 0) -
        state.usage.cacheReadInputTokens -
        state.usage.cacheCreationInputTokens
    );
    state.usage.outputTokens = chunk.usage.completion_tokens || 0;

    options.onTokenUsage?.(
      {
        inputTokens: state.usage.inputTokens,
        cacheCreationTokens: state.usage.cacheCreationInputTokens,
        cacheReadTokens: state.usage.cacheReadInputTokens,
        outputTokens: state.usage.outputTokens,
      },
      true
    );
  }

  // Process each choice
  // Guard against chunks without choices (e.g., reasoning/thinking-only chunks)
  if (!chunk.choices) {
    return;
  }

  for (const choice of chunk.choices) {
    // Capture token logprobs when the provider returns them (requires
    // `logprobs: true` in extraRequestParams). Each chunk may carry
    // logprob entries for the tokens generated in that chunk.
    if (choice?.logprobs?.content) {
      for (const entry of choice.logprobs.content) {
        if (!entry) continue;
        state.tokenLogprobs ??= [];
        const topLogprobs: TokenLogprob['topLogprobs'] =
          entry.top_logprobs?.map((t) => ({
            token: t.token,
            logprob: t.logprob,
          })) ?? [];
        state.tokenLogprobs.push({
          token: entry.token,
          logprob: entry.logprob,
          topLogprobs,
        });
      }
    }

    // Process delta content when present (guard against missing delta from custom model proxies)
    if (choice?.delta) {
      const delta = choice.delta as ExtendedChatCompletionDelta;
      const content: unknown = delta.content;

      // Handle text content.
      //
      // Some Chat-Completions models (Kimi/Moonshot tokenizer DSL, or the
      // Hermes/Qwen3-Coder XML form emitted by NVIDIA Nemotron 3) emit their
      // native tool-call envelope as plain text instead of structured
      // `delta.tool_calls`. Route content through the native-tool-call splitter
      // so a marker section — or a partial marker split across SSE chunks — is
      // withheld from visible text and recovered into structured tool calls at
      // finalization (`finalizeOpenAIChatToolCalls`). Plain text streams through
      // unchanged. CL-564 / CL-680.
      const handledStructuredContent =
        options.parseMistralStructuredContent === true &&
        Array.isArray(content) &&
        processStructuredChatCompletionContent({
          content,
          state,
          callbacks,
          modelProvider,
        });
      if (!handledStructuredContent && typeof content === 'string') {
        processChatCompletionVisibleContent({
          state,
          callbacks,
          text: content,
        });
      }

      // Handle reasoning content (check all known field names)
      // Some providers use 'reasoning' (e.g., OpenAI), others use 'reasoning_content' (e.g., llama.cpp)
      const reasoningFields = [
        ChatCompletionReasoningField.Reasoning,
        ChatCompletionReasoningField.ReasoningContent,
      ] as const;
      const reasoningEntry = reasoningFields.find((field) => delta[field]);

      if (reasoningEntry && delta[reasoningEntry]) {
        appendChatCompletionReasoning({
          state,
          callbacks,
          modelProvider,
          reasoningText: delta[reasoningEntry],
          reasoningEntry,
        });
      }

      // Capture Gemini thought signature (for maintaining context across turns)
      if (
        modelProvider === ModelProvider.GOOGLE &&
        delta.extra_content?.google?.thought_signature
      ) {
        stampGeminiThoughtSignatureOnThinkingBlocks(
          state,
          delta.extra_content.google.thought_signature
        );
      }

      // Handle tool calls
      if (delta.tool_calls) {
        if (delta.tool_calls.length > 0) {
          completeOpenChatCompletionThinkingBlocks(state, callbacks);
        }
        for (const toolCallDelta of delta.tool_calls) {
          let index: number;
          let toolCallThoughtSignature: string | undefined;

          // Sanitize the tool call ID early for consistent lookups
          // (some providers like Kimi send IDs with leading whitespace)
          const sanitizedDeltaId = sanitizeToolCallId(toolCallDelta.id);

          // Handle missing index field (some providers like Gemini don't send it)
          if (typeof toolCallDelta.index === 'number') {
            // Standard OpenAI format: use provided index
            index = toolCallDelta.index;

            // Ollama's legacy tool-parsing path (ollama/ollama#15497) emits
            // every tool call of a turn at `index: 0`, each with its own id
            // and a complete `arguments` payload, either one call per chunk
            // or several in one chunk's `tool_calls`. Under the Chat
            // Completions contract an id is only sent on a call's first
            // delta, so a *different* non-empty id at an occupied index is a
            // new call, not a continuation; appending it would concatenate
            // two JSON objects and silently drop the second call.
            const occupant = toolCalls[index];
            if (
              sanitizedDeltaId &&
              occupant?.providerId &&
              occupant.providerId !== sanitizedDeltaId
            ) {
              const knownIndex = toolCallIdToIndex[sanitizedDeltaId];
              if (knownIndex !== undefined) {
                index = knownIndex;
              } else {
                index = nextAutoIndex;
                nextAutoIndex++;
                toolCallIdToIndex[sanitizedDeltaId] = index;
                logInfo(
                  '[LLM] OpenAI Chat provider reused tool_call index for a distinct call',
                  { toolCallIndex: toolCallDelta.index, index }
                );
              }
            }
          } else if (
            sanitizedDeltaId &&
            toolCallIdToIndex[sanitizedDeltaId] !== undefined
          ) {
            // Provider without index: reuse existing index for this ID
            index = toolCallIdToIndex[sanitizedDeltaId];
          } else {
            // New tool call without index: auto-assign next available index
            index = nextAutoIndex;
            nextAutoIndex++;

            // Track this ID's index for future chunks
            if (sanitizedDeltaId) {
              toolCallIdToIndex[sanitizedDeltaId] = index;
            }
          }

          // Capture Gemini thought signature from tool call delta (tool-call scoped only)
          if (modelProvider === ModelProvider.GOOGLE) {
            const toolCallDeltaTyped = toolCallDelta as typeof toolCallDelta & {
              extra_content?: { google?: { thought_signature?: string } };
            };

            const signature =
              toolCallDeltaTyped.extra_content?.google?.thought_signature;
            if (signature) {
              if (!state.toolCallSignatures) {
                state.toolCallSignatures = {};
              }
              state.toolCallSignatures[index] = signature;
              toolCallThoughtSignature = signature;
            }
          }

          if (!toolCalls[index]) {
            // Regenerate a unique id for providers whose raw tool_call ids
            // collide across turns:
            //   - Gemini reuses ids like tool names;
            //   - Fireworks/Kimi (vLLM native fn-call format) emits
            //     positional per-assistant-message ids like
            //     `functions.Read:0`, `Read:0`, or `Read_0` that reset each
            //     turn. The separator before the numeric index varies. These
            //     ids collide on replay, breaking tool_use ↔ tool_result
            //     pairing and sending the model into a retry loop. Other
            //     Fireworks-hosted
            //     Chat-Completions models (GLM `chatcmpl-tool-<hex>`,
            //     MiniMax `call_<hex>`) emit session-unique ids and are
            //     left alone. FAC-18554.
            const rawDeltaId = toolCallDelta.id;
            const isKimiPositionalId = isPositionalToolCallId(
              rawDeltaId,
              toolCallDelta.function?.name
            );
            let uniqueToolCallId = sanitizedDeltaId;
            if (isKimiPositionalId && rawDeltaId) {
              uniqueToolCallId = generateStableToolCallId(rawDeltaId, options);
            } else if (modelProvider === ModelProvider.GOOGLE) {
              uniqueToolCallId = generateToolCallId();
            }

            // Initialize new tool call
            toolCalls[index] = {
              id: uniqueToolCallId,
              name: toolCallDelta.function?.name || '',
              arguments: '',
              ...(sanitizedDeltaId && { providerId: sanitizedDeltaId }),
            };
            // Keep the per-chunk allocator ahead of every occupied slot so a
            // later delta in this same chunk cannot be handed this index.
            nextAutoIndex = Math.max(nextAutoIndex, index + 1);

            // Pad with null so the tool call sits at the correct index.
            while (state.toolUses.length <= index) {
              state.toolUses.push(null);
            }

            state.toolUses[index] = {
              id: uniqueToolCallId,
              name: toolCallDelta.function?.name || '',
              input: {},
            };

            emitOpenAIChatToolUseDetected({
              state,
              callbacks,
              toolCallId: uniqueToolCallId,
              toolName: toolCallDelta.function?.name || '',
              input: {},
              thoughtSignature: toolCallThoughtSignature,
            });
          } else if (toolCallDelta.function?.name) {
            const toolCall = toolCalls[index]!;
            const name = toolCallDelta.function.name;
            toolCall.name = name;

            const toolUse = state.toolUses[index];
            if (toolUse) {
              toolUse.name = name;
            }

            emitOpenAIChatToolUseDetected({
              state,
              callbacks,
              toolCallId: toolCall.id,
              toolName: name,
              input: toolUse?.input ?? {},
              thoughtSignature: toolCallThoughtSignature,
            });
          }

          // Accumulate function arguments
          if (toolCallDelta.function?.arguments) {
            toolCalls[index]!.arguments += toolCallDelta.function.arguments;

            // Store in buffer for later parsing
            if (!state.toolInputBuffers[index]) {
              state.toolInputBuffers[index] = '';
            }
            state.toolInputBuffers[index] += toolCallDelta.function.arguments;

            // Try optimistic parsing
            const currentArgs = toolCalls[index]!.arguments;
            const parseResult = parseOptimisticToolInput(
              currentArgs,
              toolCalls[index]!.name
            );

            const toolUse = state.toolUses[index];
            if (parseResult.data && callbacks.onToolInputDelta && toolUse) {
              emitToolInputDeltaIfChanged({
                state,
                index,
                toolId: toolUse.id,
                toolName: toolCalls[index]!.name,
                data: parseResult.data,
                callbacks,
              });
            }
          }
        }
      }
    } // end if (choice?.delta)

    // Check for finish reason — outside the delta guard so that a chunk with
    // finish_reason but a null/undefined delta still finalizes the stream.
    if (choice.finish_reason) {
      state.stopReason = mapOpenaiFinishReason(choice.finish_reason);
      // Recover any native tool-call envelope emitted as text, parse final tool
      // arguments, and mark tool_use blocks complete (CL-564).
      finalizeOpenAIChatToolCalls(state, toolCalls, callbacks, options);

      completeIncompleteContentBlocks(state, callbacks);

      // Notify message completion
      if (callbacks.onMessageComplete) {
        callbacks.onMessageComplete();
      }
    }
  }

  // Store message ID if present
  if (chunk.id) {
    state.openaiMessageId = chunk.id;
    state.upstreamResponseId = chunk.id;
  }
}

/**
 * Finalize a Chat-Completions stream after the SSE loop ends. Idempotent and
 * safe to call even when a `finish_reason` chunk already finalized the stream:
 * its only job is to flush any native tool-call envelope still withheld in
 * `state.chatNativeToolCallBuffer` for streams that never sent a
 * `finish_reason`, so withheld text/tool calls are never silently dropped
 * (CL-564). `state.toolUses` arguments are parsed by the shared post-stream
 * pass in `sendMessage`.
 */
export function finalizeOpenAIChatStream(
  state: StreamingState,
  toolCalls: Record<number, ToolCallInfo | undefined>,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  finalizeOpenAIChatToolCalls(state, toolCalls, callbacks, options);
}

/**
 * Processes a native Gemini API GenerateContentResponse chunk and updates state
 * @param response - The native Gemini GenerateContentResponse
 * @param state - The streaming state (will be mutated)
 * @param callbacks - Callbacks for streaming events
 */
export function processGeminiSSEChunk(
  response: GenerateContentResponse,
  state: StreamingState,
  callbacks: StreamingCallbacks,
  options: ChunkProcessingOptions = {}
): void {
  // Error envelopes never reach here: the stream reader throws them via
  // `isGeminiErrorEnvelope` before chunk processing.

  if (response.responseId) {
    state.upstreamResponseId = response.responseId;
  }

  // Prompts blocked before generation arrive as promptFeedback.blockReason
  // with no candidates; resolve them to a content-filter stop so the turn
  // surfaces as a moderation error rather than a retryable empty response.
  const promptFeedbackState = resolveGeminiPromptFeedbackState(
    response.promptFeedback
  );
  if (promptFeedbackState?.stopReason !== undefined) {
    state.stopReason = promptFeedbackState.stopReason;
    state.stopDetails = promptFeedbackState.stopDetails;
  }

  // Process candidates (content)
  const candidate = response.candidates?.[0];
  if (options.preserveNativeGeminiContent && candidate?.content) {
    const content = structuredClone(candidate.content);
    if (!state.geminiOriginalContent) {
      state.geminiOriginalContent = content;
    } else {
      const originalParts = state.geminiOriginalContent.parts;
      if (originalParts) originalParts.push(...(content.parts ?? []));
      Object.assign(state.geminiOriginalContent, content);
      if (originalParts) state.geminiOriginalContent.parts = originalParts;
    }
  }
  if (candidate?.content?.parts) {
    for (const part of candidate.content.parts) {
      // Handle thinking content (thought: true)
      if (part.thought && part.text) {
        let thinkingBlockIndex = state.contentBlocks.findIndex(
          (b) => b.type === StreamingContentBlockType.Thinking && !b.isComplete
        );
        let thinkingBlock = state.contentBlocks[thinkingBlockIndex];

        if (thinkingBlock === undefined) {
          thinkingBlockIndex = state.contentBlocks.length;
          thinkingBlock = {
            type: StreamingContentBlockType.Thinking,
            index: thinkingBlockIndex,
            content: '',
            signatureProvider: ModelProvider.GOOGLE,
            isComplete: false,
          };
          state.contentBlocks.push(thinkingBlock);
          callbacks.onThinkingBlockStart?.(thinkingBlockIndex);
        }

        startThinkingDuration(thinkingBlock);
        thinkingBlock.content += part.text;
        callbacks.onThinkingDelta?.(thinkingBlockIndex, part.text);
        callbacks.onThinking?.();

        if (!state.thinkingContent) {
          state.thinkingContent = '';
        }
        state.thinkingContent += part.text;

        if (part.thoughtSignature) {
          stampGeminiThoughtSignatureOnThinkingBlocks(
            state,
            part.thoughtSignature
          );
        }

        const deltaTokens = approxTokensFromChars(part.text.length);
        state.usage.thinkingTokens =
          (state.usage.thinkingTokens || 0) + deltaTokens;
      }
      // Handle regular text content (not thought, has text)
      else if (part.text !== undefined && !part.thought) {
        state.streamingContent += part.text;

        let textBlockIndex = state.contentBlocks.findIndex(
          (b) => b.type === StreamingContentBlockType.Text && !b.isComplete
        );
        let textBlock = state.contentBlocks[textBlockIndex];

        if (textBlock === undefined) {
          textBlockIndex = state.contentBlocks.length;
          textBlock = {
            type: StreamingContentBlockType.Text,
            index: textBlockIndex,
            content: '',
            isComplete: false,
          };
          state.contentBlocks.push(textBlock);
        }

        textBlock.content += part.text;
        callbacks.onTextDelta?.(textBlockIndex, part.text);

        if (part.thoughtSignature) {
          stampGeminiThoughtSignatureOnThinkingBlocks(
            state,
            part.thoughtSignature
          );
        }
      }
      // Handle function calls
      else if (part.functionCall?.name) {
        const toolCallId = generateToolCallId();
        const index = state.toolUses.length;
        const functionName = part.functionCall.name;

        state.toolUses.push({
          id: toolCallId,
          name: functionName,
          input: part.functionCall.args || {},
          thoughtSignature: part.thoughtSignature,
        });

        if (part.thoughtSignature) {
          if (!state.toolCallSignatures) {
            state.toolCallSignatures = {};
          }
          state.toolCallSignatures[index] = part.thoughtSignature;
        }

        state.toolInputBuffers[index] = JSON.stringify(
          part.functionCall.args || {}
        );

        state.contentBlocks.push({
          type: StreamingContentBlockType.ToolUse,
          index: state.contentBlocks.length,
          content: '',
          toolUseId: toolCallId,
          toolName: functionName,
          isComplete: false,
        });

        callbacks.onToolUseDetected?.({
          id: toolCallId,
          name: functionName,
          input: part.functionCall.args || {},
          ...(part.thoughtSignature && {
            thoughtSignature: part.thoughtSignature,
          }),
        });
      }
      // Handle inline image data (image-generation output)
      else if (part.inlineData?.data) {
        const mediaType = normalizeImageMediaType(part.inlineData.mimeType);
        if (!mediaType) {
          logWarn('[LLM] Dropped generated image with unsupported media type', {
            value: part.inlineData.mimeType,
          });
        } else {
          const index = state.contentBlocks.length;
          const imageBlock: StreamingContentBlock = {
            type: StreamingContentBlockType.Image,
            index,
            content: '',
            imageData: part.inlineData.data,
            imageMediaType: mediaType,
            isComplete: true,
          };
          state.contentBlocks.push(imageBlock);
          callbacks.onImageBlock?.(index, {
            mediaType,
            data: part.inlineData.data,
          });
          callbacks.onContentBlockComplete?.(index, imageBlock);
        }
      }
    }
  }

  // Resolve the stop state and mark blocks complete on finish. This runs
  // outside the content.parts guard because refused candidates often carry
  // only a finishReason (e.g. IMAGE_SAFETY with no content), and skipping
  // them would misclassify the refusal as a retryable empty response.
  if (candidate?.finishReason) {
    const finishState = resolveGeminiFinishState(candidate.finishReason, {
      hasStreamedContent:
        hasStreamingOutput(state) ||
        hasStreamingThinkingOrReasoningContent(state),
      hasToolCalls: state.toolUses.some((t) => t !== null),
    });
    if (finishState.stopReason !== undefined) {
      state.stopReason = finishState.stopReason;
    }
    if (finishState.stopDetails !== undefined) {
      state.stopDetails = finishState.stopDetails;
    }
    for (const block of state.contentBlocks) {
      if (!block.isComplete) {
        completeThinkingDuration(block);
        block.isComplete = true;
        callbacks.onContentBlockComplete?.(block.index, block);
      }
    }
  }

  // Process usage metadata
  if (response.usageMetadata) {
    const usage = response.usageMetadata;
    const promptTokenCount = usage.promptTokenCount;
    const candidatesTokenCount = usage.candidatesTokenCount;
    const thoughtsTokenCount = usage.thoughtsTokenCount;
    const cachedContentTokenCount = usage.cachedContentTokenCount;
    const hasPromptTokenCount = typeof promptTokenCount === 'number';
    const hasCandidatesTokenCount = typeof candidatesTokenCount === 'number';
    const hasThoughtsTokenCount = typeof thoughtsTokenCount === 'number';
    const hasCachedContentTokenCount =
      typeof cachedContentTokenCount === 'number';
    const hasTokenUsage =
      hasPromptTokenCount ||
      hasCandidatesTokenCount ||
      hasThoughtsTokenCount ||
      hasCachedContentTokenCount;
    if (!hasTokenUsage) return;

    // Gemini's promptTokenCount includes cached tokens, so we store total for state
    if (hasPromptTokenCount) {
      state.usage.inputTokens = promptTokenCount;
    }
    if (hasCandidatesTokenCount || hasThoughtsTokenCount) {
      state.usage.outputTokens =
        (hasCandidatesTokenCount ? candidatesTokenCount : 0) +
        (hasThoughtsTokenCount ? thoughtsTokenCount : 0);
    }
    if (hasCachedContentTokenCount) {
      state.usage.cacheReadInputTokens = cachedContentTokenCount;
    }

    // Subtract cached tokens from input to avoid double-counting
    // (cacheReadTokens is tracked separately)
    const rawInputTokens =
      state.usage.inputTokens - state.usage.cacheReadInputTokens;
    if (rawInputTokens < 0) {
      logError(
        '[LLM] cachedContentTokenCount exceeds promptTokenCount, clamping to 0',
        {
          inputTokens: state.usage.inputTokens,
          cachedTokensRead: state.usage.cacheReadInputTokens,
        }
      );
    }
    const inputTokensExcludingCache = Math.max(0, rawInputTokens);
    options.onTokenUsage?.(
      {
        inputTokens: inputTokensExcludingCache,
        outputTokens: state.usage.outputTokens,
        cacheReadTokens: state.usage.cacheReadInputTokens,
      },
      true
    );
  }
}

/**
 * Create the per-send empty-response retry state. Callers create one per
 * send and share it across that send's provider retry attempts so the
 * empty-retry cap and output-budget escalation survive rotation.
 */
export function createEmptyResponseRetryState(): EmptyResponseRetryState {
  return { attempts: 0 };
}

/** Clean-stop empties get one retry before caller-level recovery takes over. */
const MAX_EMPTY_RESPONSE_RETRIES = 1;

/**
 * Eligible non-interactive managed-model agent turns that close without
 * content or a terminal marker are transient provider truncations. Their
 * retry executor adds exponential backoff and jitter, so allow three retries.
 * Managed interactive HTTP responses also use that budget when the response
 * lacks Vercel's proxy marker, which indicates an intermediary may have
 * answered before Factory inference. BYOK, header-unobservable transports,
 * and text completions retain the single-retry budget.
 */
const MAX_TRUNCATED_STREAM_RETRIES = 3;

/**
 * Bounded output-budget hedge for responses that explicitly stopped at the
 * output length. No-terminal truncations use retries/backoff instead.
 */
const EMPTY_RESPONSE_BUDGET_ESCALATION_FACTOR = 3;

/**
 * Apply (and consume) a pending output-budget escalation for the current
 * attempt. Never lowers the current value; bounded by `ceiling` when known.
 */
export function applyEmptyResponseBudgetEscalation({
  retryState,
  currentMaxTokens,
  ceiling,
}: {
  retryState: EmptyResponseRetryState;
  currentMaxTokens: unknown;
  ceiling: number | undefined;
}): number | undefined {
  const factor = retryState.outputBudgetEscalationFactor;
  if (factor === undefined || typeof currentMaxTokens !== 'number') {
    return undefined;
  }
  retryState.outputBudgetEscalationFactor = undefined;
  const raised = Math.round(currentMaxTokens * factor);
  const bounded = ceiling !== undefined ? Math.min(raised, ceiling) : raised;
  return Math.max(currentMaxTokens, bounded);
}

/**
 * Throw {@link LLMEmptyResponseError} from inside a provider `attemptStream`
 * when the finished stream produced no usable output, so the retry/rotation
 * machinery re-issues the request instead of surfacing an empty turn as
 * success. `expectsText` callers (text completions) require assistant text
 * specifically: tool-only output does not satisfy them. `expectsProgress`
 * callers (agent loops) require text, thinking, or tool calls, unless
 * {@link providerClosedAssistantTurn}: a completed OpenAI assistant `message`
 * item or an Anthropic `end_turn` stop is a deliberate (if silent) answer,
 * and the agent loop's own no-output handling takes it from there. Refusals
 * (`content-filter`) are deterministic moderation outcomes, not empty-stream
 * transients: they are left for the shared post-stream content-filter
 * mapping in `sendMessage`, which raises `LLMContentModerationError` exactly
 * once (no empty retry, no provider rotation) so moderation-aware consumers
 * (e.g. the compaction summarizer's cross-vendor fallback) can react.
 * After one clean-stop `expectsProgress` retry is exhausted, the result is
 * returned to AgentLoop for its bounded prompt-level continuation instead of
 * failing the run on a second byte-identical response.
 */
export function assertNonEmptyLLMResponse({
  state,
  wasAborted,
  expectsText,
  expectsProgress,
  retryStrategy,
  responseHeaders,
  customModel,
  modelId,
  providerName,
  retryState,
}: {
  state: StreamingState;
  wasAborted: boolean;
  expectsText: boolean | undefined;
  expectsProgress?: boolean;
  retryStrategy: RetryStrategy;
  responseHeaders?: Headers;
  customModel: CustomModel | null;
  modelId: string;
  providerName: ModelProvider;
  retryState: EmptyResponseRetryState;
}): void {
  if (wasAborted) return;
  if (state.stopReason === LanguageModelFinishReason.ContentFilter) return;

  const trulyEmpty = isEmptyResponseError(state, wasAborted);
  const emptyForText =
    Boolean(expectsText) && state.streamingContent.trim().length === 0;
  const hasProgress =
    hasStreamingOutput(state) || hasStreamingThinkingOrReasoningContent(state);
  const emptyForProgress =
    Boolean(expectsProgress) &&
    !hasProgress &&
    !providerClosedAssistantTurn(state);
  if (!trulyEmpty && !emptyForText && !emptyForProgress) return;

  retryState.attempts += 1;

  const emptyResponseRetryStrategy =
    customModel === null &&
    responseHeaders !== undefined &&
    extractUpstreamRequestId(responseHeaders) === undefined
      ? RetryStrategy.NonInteractive
      : retryStrategy;
  const useTruncatedStreamBudget =
    trulyEmpty &&
    expectsProgress === true &&
    !expectsText &&
    emptyResponseRetryStrategy === RetryStrategy.NonInteractive &&
    customModel === null;
  const maxRetries = useTruncatedStreamBudget
    ? MAX_TRUNCATED_STREAM_RETRIES
    : MAX_EMPTY_RESPONSE_RETRIES;
  const retryable = retryState.attempts <= maxRetries;
  // Only an explicit length stop indicates output-budget starvation. Missing
  // terminal markers are transport truncations, while clean stops are
  // deliberate; a larger output budget does not address either case.
  if (
    retryable &&
    Boolean(expectsText || expectsProgress) &&
    state.stopReason === LanguageModelFinishReason.Length
  ) {
    retryState.outputBudgetEscalationFactor =
      EMPTY_RESPONSE_BUDGET_ESCALATION_FACTOR;
  }

  // A clean-stop agent turn gets one byte-identical transport retry. If that
  // also makes no progress, return the result to AgentLoop so its bounded
  // caller-level continuation can add a `Continue.` nudge and break the
  // deterministic request shape. Text completions remain strict, and truly
  // truncated streams still exhaust their larger transport retry budget.
  if (!retryable && emptyForProgress && !emptyForText && !trulyEmpty) {
    return;
  }

  throw new LLMEmptyResponseError({
    retryable,
    stopReason: state.stopReason,
    outputTokens: state.usage.outputTokens,
    thinkingContentLength:
      getStreamingThinkingOrReasoningContent(state)?.trim().length,
    modelId,
    providerName,
    emptyAttempts: retryState.attempts,
  });
}
