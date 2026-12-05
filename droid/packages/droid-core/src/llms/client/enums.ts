/** Why a tool call's final arguments could not be parsed into a JSON object. */
export enum ToolInputParseFailureKind {
  /** The JSON stopped before it was complete: an open string or bracket. */
  Incomplete = 'incomplete',
  /** The JSON was complete but syntactically invalid. */
  Malformed = 'malformed',
  /** Valid JSON, but not an object. */
  NotObject = 'not_object',
  /**
   * Restored from disk with its placeholder `{}` input; the reason was not
   * persisted.
   */
  Restored = 'restored',
}

export enum StreamingContentBlockType {
  Text = 'text',
  Thinking = 'thinking',
  RedactedThinking = 'redacted_thinking',
  ToolUse = 'tool_use',
  Image = 'image',
  Fallback = 'fallback',
}

/**
 * Status of an OpenAI Responses `message` output item. `Completed` means the
 * provider deliberately closed the assistant turn, so an empty message is a
 * silent answer rather than a dropped stream.
 */
export enum OpenAIMessageStatus {
  InProgress = 'in_progress',
  Completed = 'completed',
  Incomplete = 'incomplete',
}

/** Terminal `response.status` of an OpenAI Responses stream. */
export enum OpenAIResponseStatus {
  Completed = 'completed',
  Incomplete = 'incomplete',
}

/**
 * Anthropic-protocol `stop_reason` values we branch on. Values match the wire
 * strings from the Anthropic Messages API (`message_delta.stop_reason`) and
 * Bedrock Converse (`messageStop.stopReason`); only the reasons the client
 * actually inspects are enumerated.
 */
export enum AnthropicStopReason {
  EndTurn = 'end_turn',
  StopSequence = 'stop_sequence',
  ToolUse = 'tool_use',
}

export enum ThinkingDowngradeReason {
  EmptySignature = 'empty_signature',
  CrossProvider = 'cross_provider',
  OpenAIHeuristic = 'openai_heuristic',
  InvalidSignature = 'invalid_signature',
}

export enum ToolSearchPhase {
  Disabled = 'disabled',
  PreToolSearch = 'pre_tool_search',
  PostToolSearch = 'post_tool_search',
}

/**
 * Retry posture chosen by the host for the current turn. Drives how
 * aggressively the engine retries transient provider errors:
 * `Interactive` is the chat UI default (a human is watching; bail
 * faster), `NonInteractive` covers exec-mode / mission-worker / eval /
 * prompt-tuning runs (no human; retry budget is wider), and `NoRetry`
 * performs exactly one provider attempt for best-effort background work.
 */
export enum RetryStrategy {
  Interactive = 'interactive',
  NonInteractive = 'non_interactive',
  NoRetry = 'no_retry',
}

/**
 * Closed transport routes that the execution registry handles exhaustively,
 * requiring explicit initialization and send behavior for every transport.
 */
export enum ProviderRoute {
  E2EMock = 'e2e_mock',
  BedrockConverse = 'bedrock_converse',
  Anthropic = 'anthropic',
  OpenAIResponses = 'openai_responses',
  OpenAIChat = 'openai_chat',
  OpenAIImage = 'openai_image',
  Gemini = 'gemini',
}

export enum EagerInputStreamingCapability {
  BetaHeader = 'beta-header',
  ToolField = 'tool-field',
}

/**
 * Why a session's concrete model changed. Sources that already have a
 * dedicated pre-existing log (refusal retry, hard-deprecation fallback,
 * session-slot migration) are intentionally absent; this enum only labels
 * the canonical `[Model-Router] Model transition` event.
 */
export enum ModelTransitionSource {
  PolicyInvalidation = 'policy_invalidation',
  Vision = 'vision',
  DetectorRecovery = 'detector_recovery',
  ModelSelfUpgrade = 'model_self_upgrade',
  Mission = 'mission',
  Manual = 'manual',
}

/**
 * Bounded sub-cause of a transition whose {@link ModelTransitionSource} is
 * shared by several call paths. Lets the canonical transition event replace
 * per-call-site logs without losing which path fired.
 */
export enum ModelTransitionDetail {
  /** Gated fast variant downgraded on resume because its flag turned off. */
  FeatureFlagDowngrade = 'feature_flag_downgrade',
  /** Droid Core overage swap ahead of a predicted 402. */
  OverageProactive = 'overage_proactive',
  /** Droid Core overage swap in response to a 402. */
  OverageReactive402 = 'overage_reactive_402',
  /** Return from Droid Core after Standard usage became available again. */
  StandardUsageRestored = 'standard_usage_restored',
}

export enum ModelTransitionSlot {
  Main = 'main',
  Spec = 'spec',
}

/**
 * Bounded, telemetry-safe class of an auth-command failure. Carried as
 * `failureReason` metadata on the shell runner's and each credential hook's
 * `MetaError` so a wrapped credential failure can be split by cause without
 * exposing the command, its output, or the configured identity.
 */
export enum AuthCommandFailureReason {
  InvalidCommand = 'invalid_command',
  TimedOut = 'timed_out',
  TooMuchOutput = 'too_much_output',
  CommandFailed = 'command_failed',
  NoOutput = 'no_output',
  InvalidOutput = 'invalid_output',
}

/**
 * How a Bedrock SDK client's auth differs from its resolved config because
 * the SDK read process.env or its default credential chain. Carried as
 * `reason` on the warning logged while `bedrock_pin_configured_auth` is off.
 */
export enum AmbientBedrockAuthReason {
  ReplacedSigV4 = 'ambient_auth_replaced_sigv4',
  ReplacedBearer = 'ambient_auth_replaced_bearer',
  ApiKeyHeader = 'ambient_api_key_header',
}

export enum CrossOriginRedirectStatus {
  Warned = 'warned',
  Blocked = 'blocked',
}

/** How a read of streamed JSON string content stopped. */
export enum StringReadStatus {
  /** The closing quote was consumed. */
  Closed,
  /** The value reached its cap or an escape is invalid; nothing more is read. */
  Frozen,
  /** The text ended inside a token that later text may complete. */
  NeedsMore,
}
