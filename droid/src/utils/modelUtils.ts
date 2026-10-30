import { MODEL_DEPRECATIONS } from '@factory/common/feature-flags';
import { resolveHardDeprecatedModelFallback as resolveHardDeprecatedModelFallbackShared } from '@factory/droid-core/llms/client/model-deprecation';
import { ComplexityTier } from '@factory/droid-core/tools/enums';
import {
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { readDynamicConfig } from '@factory/runtime/feature-flags';
import { getModel } from '@factory/utils/llm';

import { getI18n } from '@/i18n';
import { getAvailableModelIds } from '@/models/availability';
import {
  getReasoningEffortDisplayName,
  getTuiModelConfig,
} from '@/models/config';
import {
  calculateNextReasoningEffortForConfig,
  clampReasoningEffortForConfig,
} from '@/models/tuiModelConfig';

import type { TuiModelConfig } from '@factory/common/cli';
import type { ModelFallback } from '@factory/droid-core/llms/client/types';

interface ActiveModelDeps {
  isSpecMode: () => boolean;
  hasSpecModeModel: () => boolean;
  getSpecModeModel: () => string;
  getModel: () => string;
}

interface TurnModelContextDeps extends ActiveModelDeps {
  getReasoningEffort: () => ReasoningEffort;
  getSpecModeReasoningEffort: () => ReasoningEffort;
}

interface TurnModelContext {
  modelSetting: string;
  modelConfig: TuiModelConfig;
  provider: ModelProvider;
  reasoningEffort: ReasoningEffort;
}

function getNoticeModelDisplayName(modelId: string): string {
  try {
    return getModel(modelId).name;
  } catch (error) {
    logWarn('[modelUtils] failed to resolve model display name for notice', {
      cause: error,
      modelId,
    });
    return modelId;
  }
}

function buildDeprecatedModelNotice(
  modelId: string,
  deprecationDate?: string
): { message: string } {
  const modelName = getNoticeModelDisplayName(modelId);
  const date = deprecationDate?.trim();
  return {
    message: date
      ? getI18n().t('common:appMessages.modelDeprecatedNoticeWithDate', {
          model: modelName,
          date,
        })
      : getI18n().t('common:appMessages.modelDeprecatedNotice', {
          model: modelName,
        }),
  };
}

/**
 * Resolve the active model ID considering spec mode state.
 *
 * When spec mode is active AND an explicit spec model is configured,
 * returns the spec model. Otherwise returns the main session model.
 *
 * The hasSpecModeModel() guard is critical: getSpecModeModel() has a
 * fallback chain that returns the global default model when no explicit
 * spec model is set, which can silently differ from the session model.
 */
export function resolveActiveModel(deps: ActiveModelDeps): string {
  if (deps.isSpecMode() && deps.hasSpecModeModel()) {
    return deps.getSpecModeModel();
  }
  return deps.getModel();
}

/**
 * Resolve the model, provider, and reasoning effort for a turn in one read.
 * Shared by the agent loop's pre-priming setup and post-priming re-sync so
 * both derive the same fields the same way.
 */
export function resolveTurnModelContext(
  deps: TurnModelContextDeps
): TurnModelContext {
  const modelSetting = resolveActiveModel(deps);
  const modelConfig = getTuiModelConfig(modelSetting);
  const reasoningEffort =
    deps.isSpecMode() && deps.hasSpecModeModel()
      ? deps.getSpecModeReasoningEffort()
      : deps.getReasoningEffort();
  return {
    modelSetting,
    modelConfig,
    provider: modelConfig.modelProvider,
    reasoningEffort,
  };
}

export function getDeprecatedModelNotice(
  modelId: string
): { message: string } | null {
  const deprecationsConfig = readDynamicConfig(MODEL_DEPRECATIONS);
  if (deprecationsConfig) {
    const deprecation = deprecationsConfig.deprecations.find(
      (entry) => entry.deprecatedModelId === modelId
    );
    return deprecation
      ? buildDeprecatedModelNotice(modelId, deprecation.deprecationDate)
      : null;
  }

  const config = getTuiModelConfig(modelId);
  if (!config.deprecated) {
    return null;
  }

  return buildDeprecatedModelNotice(modelId, config.deprecationDate);
}

/**
 * Effective token multipliers above this threshold trigger a cost warning
 * notice when the model is activated (e.g. the 12x Opus fast modes).
 */
const EXPENSIVE_MODEL_TOKEN_MULTIPLIER_THRESHOLD = 4;

export function getExpensiveModelNotice(
  modelId: string
): { message: string } | null {
  const config = getTuiModelConfig(modelId);
  if (config.isCustom || config.isUnknownFallback) {
    return null;
  }
  const multiplier = config.tokenMultiplier;
  if (
    multiplier === undefined ||
    multiplier <= EXPENSIVE_MODEL_TOKEN_MULTIPLIER_THRESHOLD
  ) {
    return null;
  }
  return {
    message: getI18n().t('common:appMessages.expensiveModelNotice', {
      model: getNoticeModelDisplayName(modelId),
      multiplier,
    }),
  };
}

/**
 * Format a model display string with optional reasoning effort, e.g.
 * "Sonnet 4.5" or "Sonnet 4.5 with High reasoning".
 */
function formatModelDisplay(
  modelId: string,
  reasoningEffort?: ReasoningEffort | null
): string {
  const config = getTuiModelConfig(modelId);
  const modelName = config.shortDisplayName || config.displayName;

  if (reasoningEffort && reasoningEffort !== ReasoningEffort.None) {
    const reasoningName = getReasoningEffortDisplayName(reasoningEffort);
    return `${modelName} with ${reasoningName} reasoning`;
  }

  return modelName;
}

/**
 * Single source of truth for the one-line model-activation transcript message
 * (given a `common:appMessages.*` i18n key), so every model-switch entry point
 * renders identical receipt text.
 */
export function getModelActivationMessage(
  messageKey: string,
  modelId: string,
  reasoningEffort?: ReasoningEffort | null
): string {
  return getI18n().t(messageKey, {
    model: formatModelDisplay(modelId, reasoningEffort),
  });
}

export function resolveHardDeprecatedModelFallback(
  modelId: string,
  options?: {
    candidateModelIds?: readonly string[];
    isCandidateAllowed?: (candidateModelId: string) => boolean;
  }
): ModelFallback | null {
  return resolveHardDeprecatedModelFallbackShared(modelId, {
    translate: (key, translateOptions) => getI18n().t(key, translateOptions),
    ...(options?.candidateModelIds
      ? { candidateModelIds: options.candidateModelIds }
      : { getCandidateModelIds: getAvailableModelIds }),
    ...(options?.isCandidateAllowed
      ? { isCandidateAllowed: options.isCandidateAllowed }
      : {}),
  });
}

export function isMessageText<
  T extends { content: string | Array<{ type: string; text?: string }> },
>(message: T | undefined, expectedText: string): boolean {
  if (!message) {
    return false;
  }

  const actualText =
    typeof message.content === 'string'
      ? message.content.trim()
      : message.content
          .map((block) =>
            block.type === MessageContentBlockType.Text
              ? (block.text ?? '')
              : ''
          )
          .filter(Boolean)
          .join('\n')
          .trim();

  return actualText === expectedText.trim();
}

export function isLastMessageText<
  T extends { content: string | Array<{ type: string; text?: string }> },
>(messages: readonly T[], expectedText: string): boolean {
  return isMessageText(messages.at(-1), expectedText);
}

/**
 * Clamp a reasoning effort to the supported efforts of the given model.
 * Returns the effort if supported, otherwise the model's default effort.
 */
export function clampReasoningEffortForModel(
  model: string,
  effort: ReasoningEffort
): ReasoningEffort {
  return clampReasoningEffortForConfig(getTuiModelConfig(model), effort);
}

/**
 * Reasoning efforts ordered from cheapest to most expensive. `None`, `Off`,
 * and `Dynamic` are deliberately absent: they mean "no reasoning" or
 * "provider decides" rather than a point on the intensity scale, so they are
 * neither comparable to nor substitutable for a real reasoning level. `Off` is
 * still reachable as a deliberate target; see `reduceReasoningEffortForModel`.
 */
const REASONING_EFFORT_LADDER: readonly ReasoningEffort[] = [
  ReasoningEffort.Minimal,
  ReasoningEffort.Low,
  ReasoningEffort.Medium,
  ReasoningEffort.High,
  ReasoningEffort.ExtraHigh,
  ReasoningEffort.Max,
];

/**
 * Position of a reasoning effort on the intensity ladder, or -1 for the
 * non-reasoning states (`none` / `off` / `dynamic`).
 */
function getReasoningEffortRank(effort: ReasoningEffort): number {
  return REASONING_EFFORT_LADDER.indexOf(effort);
}

/**
 * `off` is the only effort that actually switches reasoning off. `none` and
 * `dynamic` both surface as "Dynamic" and mean "let the provider decide", so
 * selecting one is not a way to stop a model from thinking.
 */
function disablesReasoning(effort: ReasoningEffort): boolean {
  return effort === ReasoningEffort.Off;
}

/**
 * Reasoning-effort ceiling per subagent complexity tier.
 *
 * A subagent that inherits the spawning session's model also inherits its
 * reasoning effort, so a `light` explorer spawned from a `max`-effort session
 * spends max-effort thinking on greps. These are ceilings rather than targets
 * so a tier can only ever reduce work: a session already reasoning below the
 * ceiling keeps its weaker effort.
 *
 * `light` targets no reasoning at all. Light work is the dispatch, grep, and
 * file-read traffic that a thinking budget does not improve, so the tier turns
 * reasoning off on models that support it and settles for their weakest level
 * on models that always think.
 */
const COMPLEXITY_TIER_REASONING_CEILING: Record<
  ComplexityTier,
  ReasoningEffort
> = {
  [ComplexityTier.Light]: ReasoningEffort.Off,
  [ComplexityTier.Medium]: ReasoningEffort.Medium,
  [ComplexityTier.Heavy]: ReasoningEffort.High,
};

/**
 * The model's supported reasoning settings that are points on the intensity
 * ladder, weakest first. Excludes `off` / `none` / `dynamic`, which are modes
 * rather than levels, and is empty for an unknown model.
 */
function ladderLevelsForModel(model: string): ReasoningEffort[] {
  const config = getTuiModelConfig(model);
  if (config.isUnknownFallback) {
    return [];
  }
  return config.supportedReasoningEfforts
    .filter((effort) => getReasoningEffortRank(effort) !== -1)
    .sort((a, b) => getReasoningEffortRank(a) - getReasoningEffortRank(b));
}

/**
 * Resolve the weakest reasoning setting the model supports that is still no
 * stronger than `target`.
 *
 * This is the ordering-aware counterpart to `clampReasoningEffortForModel`,
 * which cannot be used to weaken an effort: it falls back to the model's
 * *default*, which is frequently higher than the request. GLM 5.2 supports
 * only `[off, high, max]` and defaults to `high`, so clamping it to `low`
 * returns `high`, an increase disguised as a clamp.
 *
 * Pass `off` to ask for no reasoning at all; only models that can switch
 * thinking off satisfy that. A target on the intensity ladder never disables
 * reasoning, so `off` is never returned for one: silently switching thinking
 * off is a far bigger change than declining to weaken it.
 *
 * Returns undefined whenever the model has nothing at or below the target --
 * including an unknown model, a target that is not a point on the scale
 * (`none` / `dynamic`), and a model whose weakest setting is still stronger
 * than the target. This never returns a setting *above* the target, so
 * callers deciding what to do with a model that cannot go low enough must
 * handle undefined themselves rather than receiving a silent increase.
 */
export function reduceReasoningEffortForModel(
  model: string,
  target: ReasoningEffort
): ReasoningEffort | undefined {
  const targetDisablesReasoning = disablesReasoning(target);
  if (!targetDisablesReasoning && getReasoningEffortRank(target) === -1) {
    return undefined;
  }

  const config = getTuiModelConfig(model);
  // An unknown model resolves to the *default* model's config, whose
  // supported efforts say nothing about the model actually being used.
  if (config.isUnknownFallback) {
    return undefined;
  }

  if (targetDisablesReasoning) {
    return config.supportedReasoningEfforts.some(disablesReasoning)
      ? ReasoningEffort.Off
      : undefined;
  }

  const targetRank = getReasoningEffortRank(target);
  return ladderLevelsForModel(model)
    .filter((effort) => getReasoningEffortRank(effort) <= targetRank)
    .at(-1);
}

/**
 * Resolve the reasoning effort a subagent should run at when it inherits the
 * spawning session's model, by capping `inherited` at the complexity tier's
 * ceiling.
 *
 * Shared by the Task spawn path and the settings UI so the effort shown next
 * to an "Inherit" tier is the effort that tier will actually use.
 *
 * The inherited effort is returned untouched when there is no tier, when the
 * model exposes no reasoning levels, or when the session's own effort is not a
 * point on the ladder: reasoning already `off` stays off, and a `dynamic` /
 * provider-decides selection is not something a ceiling can compare against.
 */
export function applyComplexityReasoningCeiling({
  modelId,
  complexity,
  inherited,
}: {
  modelId: string;
  complexity: ComplexityTier | undefined;
  inherited: ReasoningEffort | undefined;
}): ReasoningEffort | undefined {
  if (!complexity || inherited === undefined) {
    return inherited;
  }

  const inheritedRank = getReasoningEffortRank(inherited);
  if (inheritedRank === -1) {
    return inherited;
  }

  // A model with no setting at or below the tier's target cannot honor the
  // ceiling exactly -- GLM 5.2 offers only `[off, high, max]`, so `medium` is
  // unreachable. Its weakest level is the closest it can get, and the
  // comparison below still stops that from raising the inherited effort.
  const ceiling =
    reduceReasoningEffortForModel(
      modelId,
      COMPLEXITY_TIER_REASONING_CEILING[complexity]
    ) ?? ladderLevelsForModel(modelId)[0];
  if (ceiling === undefined) {
    return inherited;
  }

  // `inherited` is a real level here, so an `off` ceiling is always below it.
  return disablesReasoning(ceiling) ||
    getReasoningEffortRank(ceiling) < inheritedRank
    ? ceiling
    : inherited;
}

/**
 * Calculate the next reasoning effort in the cycle for a given model.
 *
 * @param model - The model to calculate the cycle for
 * @param currentEffort - The current reasoning effort
 * @returns The next reasoning effort in the cycle
 */
export function calculateNextReasoningEffort(
  model: string,
  currentEffort: ReasoningEffort
): ReasoningEffort {
  return calculateNextReasoningEffortForConfig(
    getTuiModelConfig(model),
    currentEffort
  );
}
