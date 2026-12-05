/**
 * Selects optional model-specific blocks appended to the shared system prompt.
 *
 * Use these values in registry entries only when a model family needs the
 * corresponding instruction beyond the provider-neutral prompt.
 */
/**
 * OpenAI-compatible endpoint flavor a Factory-provided model is served
 * through. Chat Completions is the default when a registry entry omits it.
 */
export enum ModelApiEndpoint {
  ChatCompletions = 'chat-completions',
  Responses = 'responses',
}

/** Retention of a separately metered prompt-cache write. */
export enum PromptCacheRetention {
  FiveMinutes = '5m',
  OneHour = '1h',
  ThirtyMinutes = '30m',
  TwelveHours = '12h',
}

export enum ModelSystemPromptReminder {
  /** Add Astra-specific initiative guidance to the CLI system prompt. */
  AstraAutonomy = 'astra-autonomy',
  /** Keep changes minimal and stop validation once required checks pass. */
  BoundedValidation = 'bounded-validation',
  /** Describe Execute risk fields when the advertised schema includes them. */
  GeminiRiskLevel = 'gemini-risk-level',
  /** Reinforce Gemini-specific constraints while planning in spec mode. */
  GeminiSpecMode = 'gemini-spec-mode',
  /** Explain Gemini's preferred names and argument shapes for CLI tools. */
  GeminiToolPreference = 'gemini-tool-preference',
  /** Discourage comments that do not add necessary context. */
  NoComments = 'no-comments',
  /** Encourage batching independent tool calls in one assistant message. */
  ParallelToolCalls = 'parallel-tool-calls',
  /** Discourage mannered prose and compressed shorthand. */
  PlainProse = 'plain-prose',
  /** Keep Sol's file work on the user's machine instead of a hosted sandbox. */
  SolTask = 'sol-task',
}
