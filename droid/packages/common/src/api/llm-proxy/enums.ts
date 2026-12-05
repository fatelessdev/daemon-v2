/**
 * Wire paths of the managed LLM proxy routes, relative to the API base URL.
 *
 * Except for HostedEmbeddings, both hosts that serve managed inference mount these: the control plane
 * (`apps/backend`, as filesystem routes under `src/app/api/llm/`) and the
 * on-prem proxy (`apps/prem`, as explicit `app.route()` mounts). Clients build
 * request URLs from the same values, so a path that changes on one side without
 * the other silently routes traffic to the wrong host. Anything that names one
 * of these routes should read it from here rather than repeat the literal.
 */
export enum LlmProxyPath {
  /**
   * Hosted session-index embeddings. Unlike chat routes this is only mounted
   * on the Factory backend, never on Prem.
   */
  HostedEmbeddings = '/api/llm/o/v1/embeddings',
  /** Anthropic-shaped Messages route. */
  AnthropicMessages = '/api/llm/a/v1/messages',
  /**
   * Anthropic-native alias for {@link LlmProxyPath.AnthropicMessages}, served
   * only by the on-prem proxy so an unmodified Anthropic SDK pointed at a prem
   * host resolves `/v1/messages` under the `/api/llm` prefix.
   */
  AnthropicMessagesNative = '/api/llm/v1/messages',
  /** OpenAI Responses route. */
  OpenAIResponses = '/api/llm/o/v1/responses',
  /** Direct OpenAI Responses WebSocket upgrade. */
  OpenAIResponsesWebSocket = '/api/llm/o/v1/responses/ws',
  /** OpenAI Chat Completions route. */
  OpenAIChatCompletions = '/api/llm/o/v1/chat/completions',
  /** OpenAI Images generation and inline-JSON editing routes. */
  OpenAIImageGenerations = '/api/llm/o/v1/images/generations',
  OpenAIImageEdits = '/api/llm/o/v1/images/edits',
  /** Gemini generateContent route. */
  GeminiGenerate = '/api/llm/g/v1/generate',
  /** Admission and settlement route for client-configured custom models. */
  CustomModelUsage = '/api/llm/custom/usage',
}

/** Close reasons the Responses WebSocket proxy sends. */
export enum ResponsesWsCloseReason {
  /**
   * The connection reached its lifetime deadline. The deadline belongs to the
   * connection, not the response, so clients recover on a fresh connection.
   */
  ConnectionDeadline = 'connection deadline',
  /** The connection sat idle. */
  Idle = 'idle',
  /** The connection stopped taking turns as it neared its deadline. */
  Draining = 'connection draining',
  /** A turn reached its stream deadline. */
  TurnDeadline = 'turn deadline',
  /** A turn went too long without progress, as a stalled HTTP stream would. */
  TurnStalled = 'turn stalled',
}

/**
 * Kinds of a Chat Completions `reasoning_details` entry. An entry carries its
 * payload in the field its kind names (`{ type: 'summary', summary }`), which
 * clients replay and the proxy reads to tell progress from empty entries.
 */
export enum ChatCompletionReasoningDetailType {
  Summary = 'summary',
  Encrypted = 'encrypted',
}
