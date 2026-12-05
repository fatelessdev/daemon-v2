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

/**
 * Stable code on the 403 for a reasoning level the organization disabled for
 * the requested model. The `detail` names the level and the model.
 */
export const PROXY_REASONING_EFFORT_POLICY_CODE =
  'reasoning_effort_policy_rejected';

/** Stable code on the 402 for an organization with no active plan. */
export const PROXY_NO_ACTIVE_SUBSCRIPTION_CODE = 'no_active_subscription';

/**
 * Stable code on the 402 for a workstream at its FSC limit. It survives both the
 * HTTP body and the Responses WebSocket error frame, which drops metadata.
 * Every model costs FSC, so clients must not fall back to another model.
 */
export const PROXY_WORKSTREAM_BUDGET_REACHED_CODE = 'workstream_budget_reached';

/**
 * Stable code on the 400 for a model the proxy will not serve the caller. An
 * id the proxy does not know and one the caller's organization is not offered
 * carry the same code and `detail`, so the response never says which.
 */
export const PROXY_INVALID_MODEL_CODE = 'invalid_model_id';

/**
 * First line of every no-plan 402 `detail`. Clients that predate
 * {@link PROXY_NO_ACTIVE_SUBSCRIPTION_CODE}, and web transcripts of the CLI's
 * persisted notice, recognize the error by this exact English line.
 */
export const PROXY_NO_ACTIVE_SUBSCRIPTION_FIRST_LINE =
  'No active subscription found.';

/** Public `detail` of the no-plan 402. */
export const PROXY_NO_ACTIVE_SUBSCRIPTION_MESSAGE = `${PROXY_NO_ACTIVE_SUBSCRIPTION_FIRST_LINE}\nAdd your own model key or start a plan to keep using Droid.`;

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
 * request; the proxy ends the stream there, with
 * {@link LLM_PROXY_STREAM_DEADLINE_MARKER} when the terminal event had not come.
 */
export const LLM_PROXY_STREAM_DEADLINE_HEADER = 'x-factory-stream-deadline-ms';

/**
 * Last line of an SSE stream the proxy ended at its deadline before the
 * terminal event, in place of any unfinished line. SSE parsers skip comment
 * lines, so a client that does not look for it reads the stream as before.
 */
export const LLM_PROXY_STREAM_DEADLINE_MARKER = ': factory-stream-deadline\n';

/**
 * Deadline outside the extended rollout, and the one clients assume when a
 * Factory-hosted response advertises none.
 */
export const LLM_PROXY_DEFAULT_STREAM_DEADLINE_MS = 600_000;
