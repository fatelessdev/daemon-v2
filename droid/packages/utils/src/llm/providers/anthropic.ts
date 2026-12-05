/**
 * Anthropic/Claude provider-specific configuration closures.
 */

import {
  ApiProvider,
  ModelID,
  ReasoningEffort,
  ThinkingDisplay,
} from '@factory/droid-sdk-core/protocol/llm';

import {
  ANTHROPIC_EFFORT_BETA_FLAG,
  ANTHROPIC_MAX_INPUT_TOKENS_WITHOUT_LONG_CONTEXT,
  CLAUDE_MODELS_WITH_THINKING_DISPLAY_UPDATES,
} from '../constants';
import { getModelRegistryEntry } from '../model-registry-accessor';
import {
  shouldDisableThinkingForCompaction,
  shouldDisableThinkingForModelSwitching,
  stripThinkingFromHistory,
} from '../thinking-guards';
import {
  clampMaxTokensAboveThinkingBudget,
  getClaudeReasoningTokens,
} from './reasoning';

import type {
  AnthropicReasoningEffort,
  AnthropicRequestConfig,
  AnthropicThinkingResult,
  ConfigureAnthropicRequestParams,
  ConfigureAnthropicRequestResult,
  ContextLimitsFn,
  CustomModelThinkingConfig,
  MessageForThinkingGuards,
} from '../types';

const SERVER_SIDE_FALLBACK_BETA_FLAG = 'server-side-fallback-2026-06-01';
// Opting in makes a refusal carry `fallback_credit_token`, which reprices the
// retry. It must be sent on the original request *and* the retry, so it is
// attached whenever the model has a client-side retry target configured.
const FALLBACK_CREDIT_BETA_FLAG = 'fallback-credit-2026-06-01';
const THINKING_DISPLAY_UPDATES_BETA_FLAG =
  'thinking-display-updates-2026-08-18';
const THINKING_BINDING_CONTROLS_BETA_FLAG =
  'thinking-binding-controls-2026-08-01';

// ============ TOKEN UTILITIES ============

/**
 * Get reasoning effort level from token count.
 */
export function getClaudeReasoningEffort(
  reasoningTokens?: number
): ReasoningEffort {
  if (!reasoningTokens || reasoningTokens <= 0) {
    return ReasoningEffort.Off;
  }
  if (reasoningTokens <= getClaudeReasoningTokens(ReasoningEffort.Low)) {
    return ReasoningEffort.Low;
  }
  if (reasoningTokens <= getClaudeReasoningTokens(ReasoningEffort.Medium)) {
    return ReasoningEffort.Medium;
  }
  return ReasoningEffort.High;
}

/**
 * Check if a model uses output_config.effort instead of thinking budget.
 */
export function isEffortModel(modelId: string): boolean {
  const model = getModelRegistryEntry(modelId as ModelID);
  if (!model?.thinking) return false;
  const thinkingResult = model.thinking(ReasoningEffort.Medium);
  return thinkingResult?.output_config?.effort !== undefined;
}

export function isAnthropicReasoningEffort(
  effort: ReasoningEffort | undefined
): effort is AnthropicReasoningEffort {
  return (
    effort === ReasoningEffort.Low ||
    effort === ReasoningEffort.Medium ||
    effort === ReasoningEffort.High ||
    effort === ReasoningEffort.ExtraHigh ||
    effort === ReasoningEffort.Max
  );
}

// ============ CONTEXT LIMITS ============

/**
 * Default Claude context limits with thinking budget considerations.
 * Used by models with 32K max output (Sonnet 4.0/4.5, Opus 4.1, Haiku 4.5).
 * For models with higher output limits, use claudeLimits({ maxOutputTokens }) instead.
 */
export function claudeDefaultLimits(effort: ReasoningEffort) {
  const isThinking =
    effort !== ReasoningEffort.Off && effort !== ReasoningEffort.None;

  if (!isThinking) {
    return {
      maxInputTokens: ANTHROPIC_MAX_INPUT_TOKENS_WITHOUT_LONG_CONTEXT,
      defaultCompactionLimit: ANTHROPIC_MAX_INPUT_TOKENS_WITHOUT_LONG_CONTEXT,
      maxOutputTokens: 32000,
    };
  }

  const thinkingBudget = getClaudeReasoningTokens(effort);
  const inputTokens = 200000 - thinkingBudget - 32000 - 10000;
  return {
    maxInputTokens: inputTokens,
    defaultCompactionLimit: inputTokens,
    maxOutputTokens: 32000,
    temperature: 1,
  };
}

/**
 * Claude limits with custom options.
 *
 * @param opts.maxInputTokens - Absolute max input tokens allowed by the API provider.
 *   Defaults to 180000 (200K context window minus output).
 * @param opts.defaultCompactionLimit - Default compaction threshold. When the model's
 *   maxInputTokens >= 400K, this defaults to 400K. Otherwise matches maxInputTokens.
 * @param opts.thinkingConsumesContext - Whether thinking tokens reduce available input tokens.
 * @param opts.maxOutputTokens - Maximum output tokens.
 */
export function claudeLimits(opts: {
  thinkingConsumesContext?: boolean;
  maxInputTokens?: number;
  defaultCompactionLimit?: number;
  maxOutputTokens?: number;
}): ContextLimitsFn {
  const maxInput =
    opts.maxInputTokens ?? ANTHROPIC_MAX_INPUT_TOKENS_WITHOUT_LONG_CONTEXT;
  const maxOutput = opts.maxOutputTokens ?? 32000;
  const consumesContext = opts.thinkingConsumesContext ?? true;
  const compactionLimit =
    opts.defaultCompactionLimit ?? (maxInput >= 400000 ? 400000 : maxInput);

  return (effort) => {
    const isThinking =
      effort !== ReasoningEffort.Off && effort !== ReasoningEffort.None;

    if (!isThinking) {
      return {
        maxInputTokens: maxInput,
        defaultCompactionLimit: Math.min(compactionLimit, maxInput),
        maxOutputTokens: maxOutput,
      };
    }

    const thinkingBudget = getClaudeReasoningTokens(effort);
    const inputTokens = consumesContext
      ? 200000 - thinkingBudget - maxOutput - 10000
      : maxInput;

    return {
      maxInputTokens: inputTokens,
      defaultCompactionLimit: Math.min(compactionLimit, inputTokens),
      maxOutputTokens: maxOutput,
      temperature: 1,
    };
  };
}

/**
 * Fixed limits for legacy Claude models (Haiku 3.5, Sonnet 3.5).
 */
export function claudeHaikuLimits() {
  return {
    maxInputTokens: 190000,
    defaultCompactionLimit: 190000,
    maxOutputTokens: 8192,
  };
}

// ============ THINKING CONFIGURATION ============

/**
 * Standard Claude thinking configuration.
 */
export function claudeThinking(
  effort: ReasoningEffort
): AnthropicThinkingResult | undefined {
  if (effort === ReasoningEffort.Off || effort === ReasoningEffort.None) {
    return undefined;
  }

  const budgetTokens = getClaudeReasoningTokens(effort);
  return {
    thinking: { type: 'enabled', budget_tokens: budgetTokens },
    betaFlags: ['interleaved-thinking-2025-05-14'],
  };
}

function buildEnabledThinkingWithEffort(
  effort: ReasoningEffort,
  betaFlags: readonly string[]
): AnthropicThinkingResult | undefined {
  if (effort === ReasoningEffort.Off || effort === ReasoningEffort.None) {
    return undefined;
  }

  const budgetTokens = getClaudeReasoningTokens(effort);
  const effortMap: Partial<Record<ReasoningEffort, 'low' | 'medium' | 'high'>> =
    {
      [ReasoningEffort.Low]: 'low',
      [ReasoningEffort.Medium]: 'medium',
      [ReasoningEffort.High]: 'high',
    };

  return {
    thinking: { type: 'enabled', budget_tokens: budgetTokens },
    output_config: { effort: effortMap[effort] ?? 'high' },
    betaFlags: [...betaFlags],
  };
}

/**
 * Claude effort mode thinking (Opus 4.5).
 * Uses output_config.effort alongside an enabled-thinking budget. The
 * `effort-2025-11-24` Anthropic beta flag is required for upstream
 * validators (direct Anthropic / Bedrock / Vertex) to accept the
 * top-level `output_config` field; without it Bedrock and Vertex
 * reject the request with `400 Extra inputs are not permitted`.
 */
export function claudeEffortThinking(
  effort: ReasoningEffort
): AnthropicThinkingResult | undefined {
  return buildEnabledThinkingWithEffort(effort, ['effort-2025-11-24']);
}

/**
 * MiniMax effort thinking (Fireworks-hosted MiniMax M2.5 / M2.7).
 *
 * Mirrors the Claude effort-mode wire shape (Anthropic Messages API with
 * `output_config.effort` + an enabled-thinking budget) since Fireworks
 * accepts that body for its MiniMax deployments — but does NOT carry the
 * Anthropic-specific `effort-2025-11-24` beta flag, which Fireworks
 * neither understands nor needs.
 */
export function minimaxEffortThinking(
  effort: ReasoningEffort
): AnthropicThinkingResult | undefined {
  return buildEnabledThinkingWithEffort(effort, []);
}

function buildClaudeAdaptiveThinking(
  effort: ReasoningEffort,
  opts?: {
    display?: 'summarized' | 'updates';
    alwaysEnabled?: boolean;
    supportsDisabledThinking?: boolean;
  }
): AnthropicThinkingResult | undefined {
  if (effort === ReasoningEffort.Off || effort === ReasoningEffort.None) {
    if (!opts?.alwaysEnabled) {
      return opts?.supportsDisabledThinking
        ? { thinking: { type: 'disabled' }, betaFlags: [] }
        : undefined;
    }
  }

  const effortMap: Record<
    AnthropicReasoningEffort,
    NonNullable<AnthropicThinkingResult['output_config']>['effort']
  > = {
    [ReasoningEffort.Low]: 'low',
    [ReasoningEffort.Medium]: 'medium',
    [ReasoningEffort.High]: 'high',
    [ReasoningEffort.ExtraHigh]: 'xhigh',
    [ReasoningEffort.Max]: 'max',
  };

  const thinking: {
    type: 'adaptive';
    display?: 'summarized' | 'updates';
  } = {
    type: 'adaptive',
  };
  if (opts?.display) {
    thinking.display = opts.display;
  }

  const outputEffort =
    effort === ReasoningEffort.Off || effort === ReasoningEffort.None
      ? undefined
      : isAnthropicReasoningEffort(effort)
        ? effortMap[effort]
        : ReasoningEffort.High;

  return {
    thinking,
    ...(outputEffort ? { output_config: { effort: outputEffort } } : {}),
    betaFlags:
      opts?.display === 'updates' ? [THINKING_DISPLAY_UPDATES_BETA_FLAG] : [],
  };
}

/**
 * Claude adaptive thinking mode (Sonnet 4.6, Opus 4.6, and later models).
 * Uses thinking.type='adaptive' — Claude dynamically decides when and how
 * much to think. Works on all providers (direct, Bedrock, Vertex).
 *
 * @param opts.display - Controls whether adaptive thinking is summarized or
 *   streamed as updates. The updates mode includes its required beta flag.
 */
export function claudeAdaptiveThinking(
  effort: ReasoningEffort,
  opts?: {
    display?: 'summarized' | 'updates';
    supportsDisabledThinking?: boolean;
  }
): AnthropicThinkingResult | undefined {
  return buildClaudeAdaptiveThinking(effort, opts);
}

export function claudeAlwaysOnAdaptiveThinking(
  effort: ReasoningEffort,
  opts?: { display?: 'summarized' | 'updates' }
): AnthropicThinkingResult {
  return buildClaudeAdaptiveThinking(effort, {
    ...opts,
    alwaysEnabled: true,
  })!;
}

/**
 * Always-on adaptive thinking for models that reject `thinking.type:
 * 'disabled'` (Sonnet 5.5). Off sends `between_tools` instead, pinned to
 * high effort because `between_tools` rejects xhigh and max.
 */
export function claudeBetweenToolsAdaptiveThinking(
  effort: ReasoningEffort,
  opts?: { display?: 'summarized' | 'updates' }
): AnthropicThinkingResult {
  if (effort === ReasoningEffort.Off) {
    return {
      thinking: { type: 'between_tools' },
      output_config: { effort: 'high' },
      betaFlags: [],
    };
  }
  return claudeAlwaysOnAdaptiveThinking(effort, opts);
}

// ============ THINKING DISPLAY UPDATES ============

const THINKING_DISPLAY_UPDATES_PROVIDERS: ReadonlySet<ApiProvider> = new Set([
  ApiProvider.ANTHROPIC,
  ApiProvider.AZURE_ANTHROPIC,
  ApiProvider.BEDROCK_ANTHROPIC,
  ApiProvider.VERTEX_ANTHROPIC,
  ApiProvider.SNOWFLAKE,
]);

/**
 * Whether a Claude model writes progress updates on any route. Independent
 * of the route, so it stays stable for a session while routes rotate.
 */
export function claudeModelSupportsThinkingDisplayUpdates(
  modelId: string
): boolean {
  return (
    getModelRegistryEntry(modelId)?.thinkingDisplayUpdates ??
    CLAUDE_MODELS_WITH_THINKING_DISPLAY_UPDATES.has(modelId)
  );
}

/**
 * Whether a managed Claude model on this route may request
 * `thinking.display: "updates"`. BYOK models are excluded by the caller.
 */
function supportsThinkingDisplayUpdates(
  modelId: string,
  apiProvider: ApiProvider | undefined
): boolean {
  return (
    apiProvider !== undefined &&
    THINKING_DISPLAY_UPDATES_PROVIDERS.has(apiProvider) &&
    claudeModelSupportsThinkingDisplayUpdates(modelId)
  );
}

// ============ API REQUEST CONFIGURATION ============

function getCustomModelConfig(
  customThinkingConfig: CustomModelThinkingConfig,
  reasoningEffort: ReasoningEffort
): AnthropicRequestConfig {
  const budgetTokens =
    customThinkingConfig.thinkingMaxTokens ??
    getClaudeReasoningTokens(reasoningEffort);
  if (budgetTokens <= 0) {
    return { betaFlags: [] };
  }

  return {
    thinking: {
      type: 'enabled',
      budget_tokens: budgetTokens,
    },
    betaFlags: ['interleaved-thinking-2025-05-14'],
  };
}

/**
 * Gets Anthropic API request configuration for a model and reasoning effort.
 * Uses the model's thinking closure from the registry to get the correct config.
 */
function getAnthropicRequestConfig(
  modelId: ModelID,
  reasoningEffort: ReasoningEffort
): AnthropicRequestConfig {
  const model = getModelRegistryEntry(modelId);

  // No thinking closure = model doesn't support thinking
  if (!model?.thinking) {
    return { betaFlags: [] };
  }

  // Get thinking config from registry closure
  const thinkingResult = model.thinking(reasoningEffort);
  if (!thinkingResult) {
    return { betaFlags: [] };
  }

  return {
    thinking: thinkingResult.thinking,
    outputConfig: thinkingResult.output_config,
    speed: thinkingResult.speed,
    betaFlags: thinkingResult.betaFlags,
  };
}

/**
 * Merges call-site beta flags (e.g. eager tool streaming) that aren't derived
 * from the model's thinking/effort config, then builds the final headers.
 * Every `configureAnthropicRequest` return path must go through this so
 * beta-gated request fields are never sent without their beta flag.
 */
function finalizeAnthropicHeaders(
  baseHeaders: Record<string, string>,
  config: AnthropicRequestConfig,
  extraBetaFlags: string[] | undefined
): ConfigureAnthropicRequestResult {
  if (extraBetaFlags?.length) {
    const newFlags = extraBetaFlags.filter(
      (flag) => !config.betaFlags.includes(flag)
    );
    if (newFlags.length > 0) {
      config.betaFlags = [...config.betaFlags, ...newFlags];
    }
  }

  let headers = { ...baseHeaders };
  if (config.betaFlags.length > 0) {
    const existingBeta = headers['anthropic-beta'];
    const allFlags = existingBeta
      ? `${existingBeta},${config.betaFlags.join(',')}`
      : config.betaFlags.join(',');
    headers = { ...headers, 'anthropic-beta': allFlags };
  }

  return { headers, config };
}

// Azure Foundry, the Claude API, and direct api.anthropic.com BYOK run the
// preserved-thinking prefix check for models flagged with
// `compactThroughLatestSignedThinking`: an edit before a signed thinking block
// (a tool loaded mid-session, a re-rendered reminder, an evicted image)
// rejects the whole request wherever enforcement applies, and Fable 5.2
// enforces it on every account. `drop_block` discards only the stale blocks
// instead. BYOK callers also set `forceThinkingBlockBinding` for routes that
// already returned Anthropic's prefix-binding 400 (including unmapped custom
// models and passthrough adaptive thinking).
function shouldEnableThinkingBlockBinding({
  apiProvider,
  model,
  directAnthropicEndpoint,
  forceThinkingBlockBinding,
}: {
  apiProvider: ApiProvider | undefined;
  model: ConfigureAnthropicRequestParams['model'];
  directAnthropicEndpoint: boolean | undefined;
  forceThinkingBlockBinding: boolean | undefined;
}): boolean {
  return (
    forceThinkingBlockBinding === true ||
    ((apiProvider === ApiProvider.AZURE_ANTHROPIC ||
      apiProvider === ApiProvider.ANTHROPIC ||
      directAnthropicEndpoint === true) &&
      model?.compactThroughLatestSignedThinking === true)
  );
}

function applyThinkingBlockBinding({
  baseParams,
  betaFlags,
  config,
}: {
  baseParams: Record<string, unknown>;
  betaFlags: string[];
  config?: AnthropicRequestConfig;
}): string[] {
  const effectiveThinking =
    typeof baseParams.thinking === 'object' && baseParams.thinking !== null
      ? (baseParams.thinking as Record<string, unknown>)
      : undefined;
  if (effectiveThinking?.type !== 'adaptive') {
    return betaFlags;
  }
  baseParams.thinking = {
    ...effectiveThinking,
    block_binding: { prefix_mismatch_behavior: 'drop_block' },
  };
  if (config?.thinking?.type === 'adaptive') {
    config.thinking = {
      ...config.thinking,
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    };
  }
  return betaFlags.includes(THINKING_BINDING_CONTROLS_BETA_FLAG)
    ? betaFlags
    : [...betaFlags, THINKING_BINDING_CONTROLS_BETA_FLAG];
}

/**
 * Configures Anthropic request with thinking/effort parameters and guards.
 *
 * Main entry point for configuring Anthropic API requests. Handles:
 * - Custom model thinking configuration
 * - Standard model thinking/effort configuration
 * - Thinking guards for compaction and model switching
 * - Applying config to request params
 * - Merging beta flags into headers
 */
export function configureAnthropicRequest(
  params: ConfigureAnthropicRequestParams
): ConfigureAnthropicRequestResult {
  const {
    model,
    reasoningEffort,
    apiProvider,
    customThinkingConfig,
    conversationHistory,
    baseParams,
    baseHeaders,
    extraBetaFlags,
    fallbackCreditToken,
    availableModelIds,
    thinkingDisplay,
    directAnthropicEndpoint,
    forceThinkingBlockBinding,
  } = params;
  const available = availableModelIds && new Set(availableModelIds);
  const refusalFallbackModels = (model?.refusalFallbackModels ?? []).filter(
    (fallbackModelId) => available?.has(fallbackModelId) ?? true
  );

  let config: AnthropicRequestConfig;

  if (customThinkingConfig?.enableThinking) {
    // For custom models with thinking enabled:
    // If we have a matched model that uses effort mode, use its config
    // Otherwise use the generic interleaved-thinking config
    if (model && isEffortModel(model.id)) {
      config = getAnthropicRequestConfig(model.id, reasoningEffort);
      // Override thinking budget if custom thinkingMaxTokens was specified
      // (only for 'enabled' type thinking, not 'auto' type)
      if (
        config.thinking?.type === 'enabled' &&
        customThinkingConfig.thinkingMaxTokens
      ) {
        config.thinking = {
          type: 'enabled',
          budget_tokens: customThinkingConfig.thinkingMaxTokens,
        };
      }
    } else {
      config = getCustomModelConfig(customThinkingConfig, reasoningEffort);
    }
  } else if (!model) {
    // No model definition provided (custom model without thinking config).
    // Still merge extraBetaFlags: the request may carry beta-gated fields
    // (e.g. eager tool streaming) that require the header regardless of
    // thinking config.
    const betaFlags = shouldEnableThinkingBlockBinding({
      apiProvider,
      model,
      directAnthropicEndpoint,
      forceThinkingBlockBinding,
    })
      ? applyThinkingBlockBinding({ baseParams, betaFlags: [] })
      : [];
    return finalizeAnthropicHeaders(baseHeaders, { betaFlags }, extraBetaFlags);
  } else {
    // Validate reasoning effort against model's supported efforts
    if (
      reasoningEffort !== ReasoningEffort.None &&
      reasoningEffort !== ReasoningEffort.Off &&
      !model.reasoningEffort.supported.includes(reasoningEffort)
    ) {
      const betaFlags = shouldEnableThinkingBlockBinding({
        apiProvider,
        model,
        directAnthropicEndpoint,
        forceThinkingBlockBinding,
      })
        ? applyThinkingBlockBinding({ baseParams, betaFlags: [] })
        : [];
      return finalizeAnthropicHeaders(
        baseHeaders,
        { betaFlags },
        extraBetaFlags
      );
    }

    config = getAnthropicRequestConfig(model.id, reasoningEffort);
  }

  if (
    apiProvider === ApiProvider.SNOWFLAKE &&
    model?.thinking &&
    (reasoningEffort === ReasoningEffort.None ||
      reasoningEffort === ReasoningEffort.Off)
  ) {
    // Snowflake defaults Opus 5 to adaptive thinking when the field is
    // omitted, so off modes must send the Anthropic explicit-disable shape.
    config.thinking = { type: 'disabled' };
  }

  const modelId = model?.id ?? '';

  if (
    config.thinking &&
    config.thinking.type !== 'adaptive' &&
    config.thinking.type !== 'between_tools'
  ) {
    if (
      config.thinking.type === 'disabled' ||
      shouldDisableThinkingForCompaction(conversationHistory) ||
      shouldDisableThinkingForModelSwitching(conversationHistory)
    ) {
      if (config.thinking.type !== 'disabled') {
        if (isEffortModel(modelId)) {
          config = {
            outputConfig: config.outputConfig,
            betaFlags: config.betaFlags,
          };
        } else {
          config = { betaFlags: [] };
        }
      }

      if (baseParams.messages && Array.isArray(baseParams.messages)) {
        baseParams.messages = stripThinkingFromHistory(
          baseParams.messages as MessageForThinkingGuards[]
        );
      }
    }
  }

  if (
    thinkingDisplay === ThinkingDisplay.Updates &&
    model &&
    !customThinkingConfig?.enableThinking &&
    (config.thinking?.type === 'adaptive' ||
      config.thinking?.type === 'enabled') &&
    supportsThinkingDisplayUpdates(model.id, apiProvider)
  ) {
    config.thinking = { ...config.thinking, display: 'updates' };
    if (!config.betaFlags.includes(THINKING_DISPLAY_UPDATES_BETA_FLAG)) {
      config.betaFlags = [
        ...config.betaFlags,
        THINKING_DISPLAY_UPDATES_BETA_FLAG,
      ];
    }
  }

  // Custom output limits are ceilings, not replacements for smaller calls.
  if (customThinkingConfig?.maxOutputTokens != null) {
    baseParams.max_tokens = Math.min(
      typeof baseParams.max_tokens === 'number'
        ? baseParams.max_tokens
        : customThinkingConfig.maxOutputTokens,
      customThinkingConfig.maxOutputTokens
    );
  }

  // Apply config to base params
  if (config.thinking) {
    baseParams.thinking = config.thinking;
  }

  // Apply preserved-thinking block binding to the final effective thinking
  // field so both model-generated and surviving passthrough adaptive configs
  // share one wire shape and beta header.
  if (
    shouldEnableThinkingBlockBinding({
      apiProvider,
      model,
      directAnthropicEndpoint,
      forceThinkingBlockBinding,
    })
  ) {
    config.betaFlags = applyThinkingBlockBinding({
      baseParams,
      betaFlags: config.betaFlags,
      config,
    });
  }

  // Anthropic requires `max_tokens > thinking.budget_tokens` for enabled
  // thinking, so small output caps (completions, title generation,
  // BYOK `thinkingMaxTokens` configs) would be rejected with a deterministic
  // 400. Raise the cap so the requested budget remains available for text on
  // top of the thinking budget. No-op for normal turns, whose caps already
  // exceed every thinking budget.
  if (
    config.thinking?.type === 'enabled' &&
    config.thinking.budget_tokens > 0 &&
    typeof baseParams.max_tokens === 'number'
  ) {
    // BYOK customs without a registry model still have a real provider
    // ceiling; fall back to the user-configured output cap so the raise
    // cannot exceed it.
    const ceiling = Math.min(
      model?.contextLimits(reasoningEffort).maxOutputTokens ??
        Number.POSITIVE_INFINITY,
      customThinkingConfig?.maxOutputTokens ?? Number.POSITIVE_INFINITY
    );
    const { budgetTokens, maxTokens } = clampMaxTokensAboveThinkingBudget({
      budgetTokens: config.thinking.budget_tokens,
      requestedMaxTokens: baseParams.max_tokens,
      ceiling,
    });
    if (budgetTokens !== config.thinking.budget_tokens) {
      baseParams.thinking = { ...config.thinking, budget_tokens: budgetTokens };
    }
    baseParams.max_tokens = maxTokens;
  }
  if (config.outputConfig) {
    baseParams.output_config = config.outputConfig;
  }
  if (config.speed) {
    baseParams.speed = config.speed;
  }

  // Bedrock / Vertex Anthropic upstreams reject the top-level
  // `output_config` field with `400 Extra inputs are not permitted`
  // unless the `effort-2025-11-24` Anthropic beta flag is sent. Direct
  // Anthropic accepts the field unconditionally for adaptive thinking,
  // and `claudeEffortThinking` already emits the flag for effort mode,
  // so this gate only fires for Bedrock / Vertex adaptive callers.
  if (
    config.outputConfig &&
    (apiProvider === ApiProvider.BEDROCK_ANTHROPIC ||
      apiProvider === ApiProvider.VERTEX_ANTHROPIC) &&
    !config.betaFlags.includes(ANTHROPIC_EFFORT_BETA_FLAG)
  ) {
    config.betaFlags = [...config.betaFlags, ANTHROPIC_EFFORT_BETA_FLAG];
  }

  // Apply fast mode from model config (independent of thinking state)
  if (model?.anthropicFastMode) {
    baseParams.speed = 'fast';
    if (!config.betaFlags.includes('fast-mode-2026-02-01')) {
      config.betaFlags = [...config.betaFlags, 'fast-mode-2026-02-01'];
    }
  }

  // Only direct Anthropic supports `fallbacks`. The client constructs the
  // complete request and the proxy forwards it unchanged.
  if (refusalFallbackModels.length && apiProvider === ApiProvider.ANTHROPIC) {
    baseParams.fallbacks = refusalFallbackModels.map((fallbackModelId) => ({
      model: fallbackModelId,
    }));
    if (!config.betaFlags.includes(SERVER_SIDE_FALLBACK_BETA_FLAG)) {
      config.betaFlags = [...config.betaFlags, SERVER_SIDE_FALLBACK_BETA_FLAG];
    }
  }

  // Fallback credit: opt in when a refusal on this model could be retried
  // client-side, and echo the token when this *is* that retry. Anthropic
  // requires the header on both halves for the credit to be redeemable.
  const supportsFallbackCredit =
    apiProvider === ApiProvider.ANTHROPIC &&
    (refusalFallbackModels.length > 0 || fallbackCreditToken !== undefined);
  if (supportsFallbackCredit) {
    if (!config.betaFlags.includes(FALLBACK_CREDIT_BETA_FLAG)) {
      config.betaFlags = [...config.betaFlags, FALLBACK_CREDIT_BETA_FLAG];
    }
    if (fallbackCreditToken) {
      baseParams.fallback_credit_token = fallbackCreditToken;
    }
  }

  return finalizeAnthropicHeaders(baseHeaders, config, extraBetaFlags);
}
