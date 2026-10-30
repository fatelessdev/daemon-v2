import { LlmProxyPath, ResponsesWsCloseReason } from './enums';

/** Path of the OpenAI Responses WebSocket proxy route, relative to the API base URL. */
export const OPENAI_RESPONSES_WS_PATH = LlmProxyPath.OpenAIResponsesWebSocket;

/**
 * Prefix every {@link LlmProxyPath} route shares.
 *
 * Clients need this apart from the absolute paths because a deployment may
 * serve the proxy from its own host: they compose a base URL from that host
 * plus {@link LlmProxyProviderPath}, so the absolute values do not apply.
 */
export const LLM_PROXY_ROOT_PATH = '/api/llm';

/**
 * A route's provider segment: the wire path minus the shared root and the
 * operation suffix the provider SDK appends itself. String enums cannot have
 * computed members, so {@link LlmProxyPath} holds the literals and the
 * segments derive from it rather than the other way around.
 */
const providerSegment = (route: LlmProxyPath, sdkSuffix: string): string =>
  route.slice(LLM_PROXY_ROOT_PATH.length, route.length - sdkSuffix.length);

/**
 * Provider segments of the managed proxy routes, relative to
 * {@link LLM_PROXY_ROOT_PATH}. Anthropic and OpenAI are SDK base URLs, so they
 * stop short of the operation the SDK appends; Gemini is dialed with raw fetch
 * and is therefore complete. Derived from {@link LlmProxyPath} so the two can
 * never disagree; `constants.test.ts` pins the resulting segments.
 */
export const LlmProxyProviderPath = {
  Anthropic: providerSegment(LlmProxyPath.AnthropicMessages, '/v1/messages'),
  OpenAI: providerSegment(LlmProxyPath.OpenAIResponses, '/responses'),
  Gemini: providerSegment(LlmProxyPath.GeminiGenerate, ''),
} as const;

/** Public `detail` of the proxy content-gate 403; clients recognize it by value. */
export const PROXY_FORBIDDEN_MESSAGE = 'Forbidden';

/** Stable code on the content-gate 403; the proxies never say which check fired. */
export const PROXY_CONTENT_POLICY_CODE = 'content_policy_rejected';

/** Public gate `detail`; older clients print it, so avoid their firewall/network phrases. */
export const PROXY_CONTENT_POLICY_MESSAGE =
  "This request was blocked by Factory's usage policy check.";

export const RESPONSES_WS_PROVIDER_MISMATCH_MESSAGE =
  'This model requires a different inference provider.';

/**
 * Response header the Factory LLM proxies (backend and prem) set when they
 * forward an upstream provider's error response to the client. Clients use
 * its absence on a status-only 5xx (empty or HTML body) to tell that a
 * network hop between them and the proxy produced the error, not a provider.
 */
export const LLM_PROXY_UPSTREAM_ERROR_HEADER = 'x-factory-upstream-error';

/** Append to modelId for the proxy's public provider-account credit-exhaustion 503 detail. */
export const PROVIDER_CREDITS_EXHAUSTED_MESSAGE_SUFFIX =
  ' is temporarily unavailable. Try again later or choose another model.';

/**
 * Key of the Factory extension object on `response.create` frames. Underscore
 * prefix keeps it visually distinct from OpenAI request params; the proxy
 * removes it before the frame reaches OpenAI.
 */
export const FACTORY_WS_EXTENSION_KEY = '_factory';

/**
 * Proxy close reasons that belong to the connection rather than the response,
 * so a fresh WebSocket connection does not repeat them.
 */
export const RESPONSES_WS_CONNECTION_SCOPED_CLOSE_REASONS: ReadonlySet<string> =
  new Set([
    ResponsesWsCloseReason.ConnectionDeadline,
    ResponsesWsCloseReason.Idle,
    ResponsesWsCloseReason.Draining,
  ]);

/**
 * Stream deadline in milliseconds from when the proxy began handling the
 * request; the proxy ends the stream with a clean EOF there.
 */
export const LLM_PROXY_STREAM_DEADLINE_HEADER = 'x-factory-stream-deadline-ms';

/**
 * Deadline outside the extended rollout, and the one clients assume when a
 * Factory-hosted response advertises none.
 */
export const LLM_PROXY_DEFAULT_STREAM_DEADLINE_MS = 600_000;
