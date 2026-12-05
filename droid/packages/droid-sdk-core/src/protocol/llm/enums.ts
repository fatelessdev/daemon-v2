/**
 * ModelID enum defines unique identifiers for language models.
 *
 * These IDs are independent of provider (Anthropic, OpenAI, etc.) and reasoning effort (Low, Medium, High).
 * They represent the core model identity that remains consistent regardless of how the model is accessed.
 */
export enum ModelID {
  // Claude models
  CLAUDE_SONNET_3_5 = 'claude-3-5-sonnet-20241022',
  CLAUDE_SONNET_3_7 = 'claude-3-7-sonnet-20250219',
  CLAUDE_SONNET_4 = 'claude-sonnet-4-20250514',
  CLAUDE_OPUS_4 = 'claude-opus-4-1-20250805',
  CLAUDE_HAIKU_3_5 = 'claude-3-5-haiku-20241022',
  CLAUDE_SONNET_4_5 = 'claude-sonnet-4-5-20250929',
  CLAUDE_OPUS_4_5 = 'claude-opus-4-5-20251101',
  CLAUDE_HAIKU_4_5 = 'claude-haiku-4-5-20251001',
  CLAUDE_SONNET_4_6 = 'claude-sonnet-4-6',
  CLAUDE_OPUS_4_6 = 'claude-opus-4-6',
  CLAUDE_OPUS_4_6_FAST = 'claude-opus-4-6-fast',
  CLAUDE_OPUS_4_7 = 'claude-opus-4-7',
  CLAUDE_OPUS_4_7_FAST = 'claude-opus-4-7-fast',
  CLAUDE_OPUS_4_8 = 'claude-opus-4-8',
  CLAUDE_OPUS_4_8_FAST = 'claude-opus-4-8-fast',
  CLAUDE_OPUS_5 = 'claude-opus-5',
  CLAUDE_OPUS_5_FAST = 'claude-opus-5-fast',
  CLAUDE_OPUS_5_5 = 'claude-opus-5-5',
  CLAUDE_OPUS_5_5_FAST = 'claude-opus-5-5-fast',
  CLAUDE_SONNET_5 = 'claude-sonnet-5',
  CLAUDE_SONNET_5_5 = 'claude-sonnet-5-5',
  CLAUDE_HAIKU_5_5 = 'claude-haiku-5-5',
  CLAUDE_FABLE_5 = 'claude-fable-5',
  CLAUDE_FABLE_5_1 = 'claude-fable-5.1',
  CLAUDE_FABLE_5_2 = 'claude-fable-5.2',
  ATLAS_0721 = 'atlas-07-21',
  ASTER_0715 = 'aster-07-15',

  // OpenAI models
  GPT_5 = 'gpt-5-2025-08-07',
  GPT_5_MINI = 'gpt-5-mini-2025-08-07',
  GPT_5_NANO = 'gpt-5-nano-2025-08-07',
  GPT_5_CODEX = 'gpt-5-codex',
  GPT_5_1 = 'gpt-5.1',
  GPT_5_1_CODEX = 'gpt-5.1-codex',
  GPT_5_1_CODEX_MAX = 'gpt-5.1-codex-max',
  GPT_5_2 = 'gpt-5.2',
  GPT_5_2_CODEX = 'gpt-5.2-codex',
  GPT_5_3_CODEX = 'gpt-5.3-codex',
  GPT_5_3_CODEX_FAST = 'gpt-5.3-codex-fast',
  GPT_5_4 = 'gpt-5.4',
  GPT_5_4_FAST = 'gpt-5.4-fast',
  GPT_5_4_MINI = 'gpt-5.4-mini',
  GPT_5_4_MINI_FAST = 'gpt-5.4-mini-fast',
  GPT_5_5 = 'gpt-5.5',
  GPT_5_5_FAST = 'gpt-5.5-fast',
  GPT_5_5_PRO = 'gpt-5.5-pro',
  GPT_5_6_SOL = 'gpt-5.6-sol',
  GPT_5_6_SOL_FAST = 'gpt-5.6-sol-fast',
  GPT_5_6_TERRA = 'gpt-5.6-terra',
  GPT_5_6_TERRA_FLEX = 'gpt-5.6-terra-flex',
  GPT_5_6_LUNA = 'gpt-5.6-luna',
  GPT_5_6_LUNA_FLEX = 'gpt-5.6-luna-flex',
  GPT_6_2_ASTRA = 'gpt-6.2-astra',
  GPT_6_2_ASTRA_FAST = 'gpt-6.2-astra-fast',
  GPT_6_2_ASTRA_ULTRAFAST = 'gpt-6.2-astra-ultrafast',
  GPT_6_2_SOL = 'gpt-6.2-sol',
  GPT_6_2_SOL_FAST = 'gpt-6.2-sol-fast',
  GPT_6_2_SOL_ULTRAFAST = 'gpt-6.2-sol-ultrafast',
  GPT_6_ASTRA = 'gpt-6-astra',
  GPT_6_ASTRA_ULTRAFAST = 'gpt-6-astra-ultrafast',
  GPT_6_ASTRA_FLEX = 'gpt-6-astra-flex',
  GPT_6_1_SOL = 'gpt-6.1-sol',
  GPT_6_1_SOL_ULTRAFAST = 'gpt-6.1-sol-ultrafast',
  GPT_6_1_TERRA = 'gpt-6.1-terra',
  GPT_6_SOL = 'gpt-6-sol',
  GPT_6_SOL_FAST = 'gpt-6-sol-fast',
  GPT_6_SOL_FLEX = 'gpt-6-sol-flex',
  GPT_6_LUNA = 'gpt-6-luna',
  GPT_6_LUNA_FAST = 'gpt-6-luna-fast',
  GPT_6_LUNA_FLEX = 'gpt-6-luna-flex',

  // Google models
  GEMINI_2_5_FLASH = 'gemini-2.5-flash',
  GEMINI_2_5_PRO = 'gemini-2.5-pro',
  GEMINI_3_PRO = 'gemini-3-pro-preview',
  GEMINI_3_FLASH = 'gemini-3-flash-preview',
  GEMINI_3_1_PRO = 'gemini-3.1-pro-preview',
  GEMINI_3_5_FLASH = 'gemini-3.5-flash',
  GEMINI_3_6_FLASH = 'gemini-3.6-flash',
  GEMINI_3_7_FLASH = 'gemini-3.7-flash',
  GEMINI_3_8_FLASH = 'gemini-3.8-flash',
  GEMINI_4_HYDROGEN = 'gemini-4-hydrogen',
  GEMINI_4_NEON = 'gemini-4-neon',
  GEMINI_4_CARBON = 'gemini-4-carbon',
  GEMINI_4_ARGON = 'gemini-4-argon',
  GARNET_0715 = 'garnet-07-15',

  // XAI models
  GROK_4_5 = 'grok-4.5',
  GROK_4_6 = 'grok-4.6',
  GROK_4_7 = 'grok-4.7',

  // Open source models
  GLM_4_6 = 'glm-4.6',
  GLM_4_7 = 'glm-4.7',
  KIMI_K2_5 = 'kimi-k2.5',
  KIMI_K2_6 = 'kimi-k2.6',
  KIMI_K2_7_CODE = 'kimi-k2.7-code',
  KIMI_K3 = 'kimi-k3',
  KIMI_K3_1_PRO = 'kimi-k3.1-pro',
  QWEN_3_8_MAX = 'qwen3.8-max',
  DEEPSEEK_V4_1_FLASH_1017 = 'deepseek-v4.1-flash-1017',
  DEEPSEEK_V4_1_FLASH = 'deepseek-v4.1-flash',
  DEEPSEEK_V4_FLASH_0731 = 'deepseek-v4-flash-0731',
  DEEPSEEK_V4_PRO = 'deepseek-v4-pro',
  MINIMAX_M2_5 = 'minimax-m2.5',
  MINIMAX_M2_7 = 'minimax-m2.7',
  MINIMAX_M3 = 'minimax-m3',
  MINIMAX_M3_1_FLASH = 'minimax-m3.1-flash',
  GLM_5 = 'glm-5',
  GLM_5_1 = 'glm-5.1',
  GLM_5_2 = 'glm-5.2',
  GLM_5_2_FAST = 'glm-5.2-fast',
  GLM_5_3 = 'glm-5.3',
  GLM_5_3_FLASH = 'glm-5.3-flash',
  MISTRAL_MEDIUM_3_5 = 'mistral-medium-3.5',
  MISTRAL_LARGE_4 = 'mistral-large-4',
  INKLING = 'inkling',
  NEMOTRON_3_ULTRA = 'nemotron-3-ultra',
  NEMOTRON_3_5_SUPER = 'nemotron-3.5-super',
  MUSE_SPARK_1_2 = 'muse-spark-1.2',
  MUSE_SPARK_1_3 = 'muse-spark-1.3',
  MUSE_SPARK_OPEN = 'muse-spark-open',
  BEAM_1_0 = 'beam-1.0',

  // Amazon models
  ERGO_1_0 = 'ergo-1.0',

  // Routers
  FACTORY_ROUTER = 'auto',
  FACTORY_ROUTER_FAST = 'auto-fast',
}

/**
 * Phase of an OpenAI Responses API assistant message (gpt-5.3-codex+).
 *
 * When a Codex model produces multi-part responses (e.g. a preamble followed by
 * a final answer), the API tags each output message item with a `phase` field.
 * We persist this value so that on the next turn we can send it back inside the
 * conversation history, which tells the API where the model left off and
 * prevents it from repeating or skipping phases (early-stopping avoidance).
 *
 * - `Commentary`: Intermediate commentary / preamble text.
 * - `FinalAnswer`: The definitive answer the model considers complete.
 */
export enum OpenAIPhase {
  Commentary = 'commentary',
  FinalAnswer = 'final_answer',
}

export enum ModelKind {
  Concrete = 'concrete',
  Router = 'router',
}

/**
 * Wire-format field name for assistant-message reasoning on the OpenAI
 * Chat Completions endpoint. OpenAI / XAI capture reasoning in `reasoning`;
 * vLLM / SGLang / Fireworks' Kimi deployments use `reasoning_content`.
 */
export enum ChatCompletionReasoningField {
  Reasoning = 'reasoning',
  ReasoningContent = 'reasoning_content',
}

/**
 * Enum defining the reasoning effort levels for LLMs.
 * This determines how much "thinking" the model does before responding.
 */
export enum ReasoningEffort {
  None = 'none',
  Dynamic = 'dynamic',
  Off = 'off',
  Minimal = 'minimal',
  Low = 'low',
  Medium = 'medium',
  High = 'high',
  ExtraHigh = 'xhigh',
  Max = 'max',
}

export enum ModelProvider {
  ANTHROPIC = 'anthropic',
  OPENAI = 'openai',
  GENERIC_CHAT_COMPLETION_API = 'generic-chat-completion-api',
  FACTORY = 'factory',
  GOOGLE = 'google',
  XAI = 'xai',
  /**
   * BYOK custom models served over the AWS Bedrock Converse API
   * (`ConverseStream`). Distinct from {@link ModelProvider.ANTHROPIC}
   * Bedrock routing (which speaks the Anthropic Messages dialect over the
   * Bedrock SDK): this provider speaks the native Converse schema and is
   * never used for first-party / proxy-routed models.
   */
  BEDROCK_CONVERSE = 'bedrock-converse',
}

/**
 * How a session asks Claude to return thinking. `Updates` (beta) returns
 * ordinary thinking empty and the model's short notes to the user as
 * separate thinking blocks with text.
 */
export enum ThinkingDisplay {
  Summarized = 'summarized',
  Updates = 'updates',
}

export enum ApiProvider {
  BEDROCK = 'bedrock', // Ideally we deprecate!
  ANTHROPIC = 'anthropic',
  VERTEX_ANTHROPIC = 'vertex_anthropic', // A minimal wrapper for Anthropic's API on GCP
  BEDROCK_ANTHROPIC = 'bedrock_anthropic', // A minimal wrapper for Anthropic's API on AWS
  BEDROCK_CONVERSE = 'bedrock_converse', // BYOK custom models over the Bedrock Converse API (metric labeling only)
  BEDROCK_OPENAI = 'bedrock_openai', // OpenAI Responses-compatible API on AWS Bedrock
  OPENAI = 'openai',
  AZURE_OPENAI = 'azure_openai',
  AZURE_ANTHROPIC = 'azure_anthropic',
  GOOGLE = 'google',
  XAI = 'xai',
  MISTRAL = 'mistral',
  FIREWORKS = 'fireworks',
  BASETEN = 'baseten',
  TOGETHER = 'together',
  SNOWFLAKE = 'snowflake',
  DATABRICKS = 'databricks',
}

export enum LLMModelTier {
  Standard = 'standard',
  // Deprecated
  Premium = 'premium',
  // Extra Usage (overage) billing tier
  Overage = 'overage',
}

/**
 * Billing pool for token rate limits.
 * - 'standard': Regular models that consume standard pool tokens
 * - 'core': Free tier models (GLM, Kimi) that consume core pool tokens
 */
export enum BillingPool {
  Standard = 'standard',
  Core = 'core',
}
