import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import type { SendApiProviderMessageResult } from './types';
import type { CacheLabel } from '@factory/droid-sdk-core/protocol/sessionV2';

export const MODEL_INFERENCE_POLICY_BLOCKED_MESSAGE =
  'No compatible BYOK model is available for this inference request';
export const MODEL_CONFIGURATION_UNAVAILABLE_MESSAGE =
  'Custom model configuration is unavailable';

/** The global STS endpoint that checks a Bedrock model's AWS credentials. */
export const AWS_STS_ORIGIN = 'https://sts.amazonaws.com';

// API key placeholder for proxy authentication
// When using Factory's proxy, authentication is handled via headers, not API key

export const PROXY_API_KEY_PLACEHOLDER = 'placeholder';

/** Longest Script input a streamed preview shows; the complete input still runs. */
export const SCRIPT_PARTIAL_INPUT_MAX_LENGTH = 32_768;

/**
 * `defaultHeaders` for SDK clients that call the Factory proxy. A null value
 * removes the SDK's header. No proxy reads these, and each one counts against
 * Vercel's 100-line request header cap on functions with maxDuration above 800.
 */
export const PROXY_UNREAD_SDK_HEADERS = {
  'X-Api-Key': null,
  'X-Stainless-Arch': null,
  'X-Stainless-Lang': null,
  'X-Stainless-OS': null,
  'X-Stainless-Package-Version': null,
  'X-Stainless-Retry-Count': null,
  'X-Stainless-Runtime': null,
  'X-Stainless-Runtime-Version': null,
  'X-Stainless-Timeout': null,
} as const;

/**
 * Empty result for streaming requests aborted during retry
 */

export const ABORTED_RESULT: SendApiProviderMessageResult = {
  toolUses: [],
  finalStreamingContent: '',
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    thinkingTokens: 0,
  },
  toolInputBuffers: {},
  wasAborted: true,
};

/**
 * Message id prefixes for the synthesized turn produced by `sendCompletion`.
 * Shared with downstream consumers (e2e mocks, tests) so they can distinguish
 * one-shot completions from regular streaming turns.
 */
export const ONESHOT_USER_MESSAGE_ID_PREFIX = 'oneshot-user-';
export const ONESHOT_ASSISTANT_MESSAGE_ID_PREFIX = 'oneshot-assistant-';

/**
 * Well-known content-block id marking where the pinned first-message cache
 * breakpoint belongs. The first message mixes a stable session-start prefix
 * (tool catalog, skills, AGENTS.md) with trailing volatile reminders
 * (current date, ls/git snapshot) that must stay OUTSIDE the cached prefix,
 * so the message assembler tags the last stable block with this id instead
 * of letting the pin default to the message's final block. The tag is
 * in-memory only: persistence drops block ids, so clients re-derive it at
 * request assembly for histories rebuilt from disk (see ensureCachePinTag
 * in the CLI); converters never emit ids to the provider wire.
 */
export const CACHE_PIN_BLOCK_ID = 'prompt-cache-pin';

/**
 * Assistant-role text inserted at request time between a tool result and the
 * human-visible user message that follows it with no assistant reply between
 * them (interrupt, cancelled AskUser, mid-turn steering). Anthropic Messages
 * and Bedrock Converse have no tool-result role: both fold consecutive user
 * messages into one turn, and the newer Claude models then treat the human
 * request as a continuation of the tool exchange, answering it in thinking
 * and emitting only the next tool call. Never persisted or rendered.
 */
export const TURN_BOUNDARY_TEXT = '---';
export const TURN_BOUNDARY_ID_PREFIX = 'turn-boundary:';

export const PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH = 64;
export const ANTHROPIC_TOOL_NAME_MAX_LENGTH = 200;

/**
 * Enables fine-grained tool input streaming. `supportsEagerInputStreaming`
 * decides which providers receive this beta and which also receive the
 * per-tool `eager_input_streaming` field.
 */
export const EAGER_INPUT_STREAMING_BETA_FLAG =
  'fine-grained-tool-streaming-2025-05-14';

/** Preserve this model's request until live Bedrock streaming is verified. */
export const BEDROCK_LEGACY_TOOL_STREAMING_MODEL = 'claude-opus-4-1-20250805';

/**
 * Anthropic beta flag that gates deferred placeholders, tool references, and
 * schemas added to later requests. Transmitted as an
 * `anthropic-beta` HTTP header; the Factory proxy forwards it for direct
 * Anthropic and Azure and hoists it into the `anthropic_beta` body field for
 * Bedrock (see `supportsMidConversationToolChanges` for the provider gate).
 */
export const MID_CONVERSATION_TOOL_CHANGES_BETA_FLAG =
  'mid-conversation-tool-changes-2026-07-01';

/** Synthetic Anthropic tool that keeps deferred loading active before loads. */
export const DEFERRED_TOOL_PLACEHOLDER_NAME =
  DROID_TOOL_NAMES.DeferredToolPlaceholder;

/**
 * Path of the OpenAI Images edits operation, relative to the SDK base URL.
 * Edits are dialed with the generic `post` verb because the upstream
 * operation is multipart while the Factory proxy takes an inline JSON body it
 * can validate (see `buildImageEditParams`).
 */
export const OPENAI_IMAGE_EDITS_PATH = '/images/edits';

/**
 * Path of the OpenAI Images generations operation. Dialed with `post` rather
 * than `images.generate` because the SDK's request type lacks the GPT Image
 * 2.6 controls (`complexity`, SVG and GIF output, frame settings).
 */
export const OPENAI_IMAGE_GENERATIONS_PATH = '/images/generations';

/** Media type of SVG documents returned by the Images API. */
export const SVG_MEDIA_TYPE = 'image/svg+xml';

/** Anthropic's default five-minute prompt-cache policy. */
export const FIVE_MINUTE_CACHE_CONTROL = {
  type: 'ephemeral',
} as const satisfies NonNullable<CacheLabel['cache_control']>;
export const ONE_HOUR_CACHE_CONTROL = {
  type: 'ephemeral',
  ttl: '1h',
} as const satisfies NonNullable<CacheLabel['cache_control']>;

/**
 * The diagnostic a custom-model request gets when its endpoint redirects it to
 * another origin and `BlockCustomModelCrossOriginRedirectCredentials` is on.
 * Use it only for that case: it says the request was deliberately not sent, not
 * that the endpoint failed.
 */
export const CROSS_ORIGIN_REDIRECT_BLOCKED_MESSAGE =
  "The custom model endpoint answered with a redirect to a different host, port or scheme (for example from http to https). The request was not sent there, so your credentials stay with the configured endpoint. Set the model's base URL to the final address.";

// Hosted HTTP sends only (not Prem, BYOK or the Responses WebSocket); leaves
// ~1 MB under the 4,500,000-byte route limit for system, tools and text.
export const MANAGED_INLINE_MEDIA_BYTES_BUDGET = 3_500_000;

/**
 * Custom-model headers whose values are protocol metadata, not credentials.
 * Their values (`application/json`, an API version date) also appear in
 * ordinary log lines, so they are not registered for redaction.
 */
export const NON_CREDENTIAL_HEADER_NAMES: ReadonlySet<string> = new Set([
  'accept',
  'anthropic-beta',
  'anthropic-version',
  'content-type',
  'openai-beta',
  'user-agent',
]);

export const MAX_IMAGES_IN_CONVERSATION = 10;
export const MAX_PDFS_IN_CONVERSATION = 5;

/** The notice a request with a full image or PDF window carries. */
export const MEDIA_LIMIT_REMINDER = `<system-reminder>Media limit: only the ${MAX_IMAGES_IN_CONVERSATION} most recent images and ${MAX_PDFS_IN_CONVERSATION} most recent PDFs stay in context. Write down what you need from each one as you view it; do not re-open any you have already viewed.</system-reminder>`;
