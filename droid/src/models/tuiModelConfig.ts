import {
  ModelKind,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarnOnce } from '@factory/logging';
import { getShieldModel, isShieldModelId } from '@factory/utils/droid-shield';
import {
  getImageModel,
  getImageModelTransportProvider,
  isImageModelId,
} from '@factory/utils/image-models';
import {
  getModelConfig,
  isAvailableInCLI,
  resolveModelId,
} from '@factory/utils/llm';
import {
  findCustomModel,
  getCustomModelReasoningMetadata,
  parseCustomModelId,
} from '@factory/utils/models';
import {
  applyDisabledReasoningEffortsToRow,
  getEffectiveDisabledReasoningEfforts,
  nextEnabledInCycle,
  type ReasoningEffortRules,
} from '@factory/utils/models/policy';

import type { ImageModelId } from '@factory/common/api/image-models';
import type { TuiModelConfig } from '@factory/common/cli';
import type { CustomModel } from '@factory/common/settings';
import type { ShieldModelId } from '@factory/droid-sdk-core/protocol/llm';

function resolveShieldTuiModelConfig(modelId: ShieldModelId): TuiModelConfig {
  const config = getShieldModel(modelId);
  return {
    id: modelId,
    modelProvider: config.provider,
    displayName: config.name,
    shortDisplayName: config.shortName,
    supportedReasoningEfforts: [config.reasoningEffort],
    defaultReasoningEffort: config.reasoningEffort,
    featureFlag: config.featureFlag,
    noImageSupport: true,
    supportsPDFs: false,
    usesUSBasedInference: config.usesUSBasedInference,
    tokenMultiplier: config.cost.tokenMultiplier,
  };
}

function resolveImageModelTuiConfig(modelId: ImageModelId): TuiModelConfig {
  const config = getImageModel(modelId);
  return {
    id: config.id,
    modelProvider: getImageModelTransportProvider(modelId),
    displayName: config.name,
    shortDisplayName: config.shortName,
    // Image requests carry no reasoning settings: the OpenAI Images API has
    // no reasoning channel and Gemini image requests drop thinking config.
    supportedReasoningEfforts: [ReasoningEffort.None],
    defaultReasoningEffort: ReasoningEffort.None,
  };
}

/**
 * Pure TUI model-config resolution: everything `@/models/config`'s
 * `getTuiModelConfig` computes, expressed against explicitly supplied
 * settings state instead of reading the settings service directly.
 *
 * This module must never import `@/services/*`: the models layer resolves
 * configs against settings state, and SettingsService itself needs config
 * resolution for reasoning-effort clamping and unknown-model detection.
 * Sharing this pure leaf keeps that dependency one-directional (no import
 * cycle). `@/models/config` remains the canonical public entry point; call
 * sites that already hold settings state (e.g. SettingsService) may resolve
 * through this module directly.
 *
 * Registry-only models that are intentionally absent from CLI_MODEL_ORDER
 * (never human-selectable) still resolve to their real config when addressed
 * by canonical id via an explicit modelId override: Droid Shield
 * classification models (outside the registry) and image-generation models (reached
 * only through the `generate_image` tool). Every other registry-only
 * canonical id (and any alias) falls through to the unknown-model default so
 * SettingsService.getModel() keeps its alias-migration and preserve-disk
 * semantics (FAC-19043) and SessionService keeps migrating persisted sessions
 * off hidden models.
 *
 * @param model The model option to get configuration for
 * @param deps Lazy settings-state accessors. Both are invoked only when the
 * resolution path actually needs them: `getCustomModels` once the built-in
 * and alias branches fall through to the custom lookup, `getDefaultModelId`
 * only on the unknown-model fallback — matching the historical behavior of
 * `@/models/config`'s getTuiModelConfig, where known models never pay for
 * (or depend on) settings-state reads.
 * The reasoning levels `getPolicy` disables for a built-in model are marked
 * on the returned config; without it nothing is marked.
 * Routers, custom models and the unknown-model fallback are never marked.
 * @returns The model configuration object
 */
export function resolveTuiModelConfig(
  model: string,
  deps: {
    getCustomModels: () => CustomModel[];
    getDefaultModelId: () => string;
    getPolicy?: () => ReasoningEffortRules;
  }
): TuiModelConfig {
  const withDisabledEfforts = (config: TuiModelConfig): TuiModelConfig =>
    applyDisabledReasoningEffortsToRow(
      config,
      getEffectiveDisabledReasoningEfforts(deps.getPolicy?.(), model)
    );
  if (isAvailableInCLI(model)) {
    const config = getModelConfig(model);
    if (config.kind === ModelKind.Router) {
      // Strip cost fields: routers bill at the routed pick's rate.
      const {
        modelId: _modelId,
        tokenMultiplier: _tokenMultiplier,
        promoLabel: _promoLabel,
        ...rest
      } = config;
      return rest;
    }
    return withDisabledEfforts(config);
  }
  // Alias canonicalization: a deprecated alias (e.g. `gemini-3-pro-preview`)
  // resolves via MODEL_ALIASES to a canonical id that IS in CLI_MODEL_ORDER
  // (e.g. `gemini-3.1-pro-preview`). Returning the canonical config keeps
  // routing aligned with the request body for users on a model line whose
  // canonical id is still available -- without this, routing call sites
  // would fall through to the isUnknownFallback branch and bump them off
  // the model line entirely (Pattern A of FAC-16834).
  const canonical = resolveModelId(model);
  if (canonical && canonical !== model && isAvailableInCLI(canonical)) {
    return withDisabledEfforts(getModelConfig(canonical));
  }
  // Custom model fallback
  const customModels = deps.getCustomModels();
  const custom = findCustomModel(model, customModels);
  if (custom) {
    const displayName = custom.displayName || custom.model;
    const reasoningMetadata = getCustomModelReasoningMetadata({
      reasoningEffort: custom.reasoningEffort,
      model: custom.model,
      baseModelId: custom.baseModelId,
      provider: custom.provider,
    });

    return {
      id: custom.model,
      modelProvider: custom.provider,
      displayName,
      shortDisplayName: displayName,
      ...reasoningMetadata,
      isCustom: true,
      noImageSupport: custom.noImageSupport,
    };
  }

  // If model starts with custom: but wasn't found, return a safe default
  // This can happen during rendering before the custom models are fully loaded
  if (model.startsWith('custom:')) {
    const parsed = parseCustomModelId(model);
    const displayName = parsed?.displayName || model.slice('custom:'.length);

    return {
      id: displayName,
      modelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API, // Safe default
      displayName,
      shortDisplayName: displayName,
      supportedReasoningEfforts: [ReasoningEffort.None],
      defaultReasoningEffort: ReasoningEffort.None,
      isCustom: true,
      noImageSupport: true, // Safe default for unknown custom models
    };
  }

  // Shield and image models resolve by canonical id only; everything else
  // falls through so alias migration keeps working (see function JSDoc).
  if (isShieldModelId(model)) {
    return resolveShieldTuiModelConfig(model);
  }
  if (isImageModelId(model)) {
    return resolveImageModelTuiConfig(model);
  }

  // Unknown model - log warning and return default model config tagged
  // with `isUnknownFallback: true` so request-routing call sites can
  // refuse to send a request keyed on the original unknown id (FAC-19594)
  // and display call sites can avoid mislabeling the unknown model with the
  // default model's names (see getTuiModelDisplayInfo).
  const defaultModelId = deps.getDefaultModelId();
  logWarnOnce(
    `unknown-model:${model}`,
    '[LLM] Unknown model, falling back to default TUI model config',
    {
      modelId: model,
      fallbackModelId: defaultModelId,
    }
  );

  return { ...getModelConfig(defaultModelId), isUnknownFallback: true };
}

/**
 * Calculate the next reasoning effort in the cycle for a given model config.
 * Cycles to the next supported effort the organization has not disabled,
 * wrapping around; returns the current effort when the model supports at most
 * one.
 */
export function calculateNextReasoningEffortForConfig(
  config: TuiModelConfig,
  currentEffort: ReasoningEffort
): ReasoningEffort {
  const supportedEfforts = config.supportedReasoningEfforts || [];
  if (supportedEfforts.length <= 1) return currentEffort;
  return (
    nextEnabledInCycle(
      supportedEfforts,
      currentEffort,
      config.disabledReasoningEfforts
    ) ?? currentEffort
  );
}
