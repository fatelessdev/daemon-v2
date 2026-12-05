import { TuiModelConfig } from '@factory/common/cli';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  isCliModelDisplayName,
  predictSelectionSwitchEffects,
} from '@factory/utils/llm';

import { getI18n } from '@/i18n';
import { getDefaultModelId } from '@/models/availability';
import { resolveTuiModelConfig } from '@/models/tuiModelConfig';
import { getSettingsService } from '@/services/SettingsService';

import type { ReasoningEffortRules } from '@factory/utils/models/policy';

const REASONING_EFFORT_DISPLAY_NAME_KEYS: Record<ReasoningEffort, string> = {
  [ReasoningEffort.None]: 'common:reasoningEffort.dynamic',
  [ReasoningEffort.Dynamic]: 'common:reasoningEffort.dynamic',
  [ReasoningEffort.Off]: 'common:reasoningEffort.off',
  [ReasoningEffort.Minimal]: 'common:reasoningEffort.minimal',
  [ReasoningEffort.Low]: 'common:reasoningEffort.low',
  [ReasoningEffort.Medium]: 'common:reasoningEffort.medium',
  [ReasoningEffort.High]: 'common:reasoningEffort.high',
  [ReasoningEffort.ExtraHigh]: 'common:reasoningEffort.extraHigh',
  [ReasoningEffort.Max]: 'common:reasoningEffort.max',
};

function resolveTuiModelForSettings(
  model: string,
  getPolicy: (() => ReasoningEffortRules) | undefined
): TuiModelConfig {
  return resolveTuiModelConfig(model, {
    getCustomModels: () => getSettingsService().getCustomModels(),
    // Arrow-wrapped so the availability binding is only *accessed* on the
    // unknown-model path — matching the historical lazy read and keeping
    // partial `@/models/availability` test mocks safe.
    getDefaultModelId: () => getDefaultModelId(),
    getPolicy,
  });
}

/**
 * Get the configuration for a TUI model.
 *
 * Resolves against live settings state (custom models) and the current
 * default model; the resolution logic itself lives in the pure
 * `@/models/tuiModelConfig` leaf so SettingsService can reuse it without a
 * circular import. See that module for the full resolution contract
 * (alias canonicalization, registry-only shield/image models, and the
 * `isUnknownFallback` default; FAC-16834, FAC-19043, FAC-19594).
 *
 * Reasoning levels the organization disabled for the model are listed in
 * `disabledReasoningEfforts`, and `defaultReasoningEffort` is then a level
 * that is still allowed.
 *
 * @param model The model option to get configuration for
 * @returns The model configuration object
 */
export function getTuiModelConfig(model: string): TuiModelConfig {
  return resolveTuiModelForSettings(model, () =>
    getSettingsService().getModelPolicy()
  );
}

/**
 * {@link getTuiModelConfig} without the organization's disabled reasoning
 * levels marked: for a capability-only clamp, or a row another machine's
 * daemon did not report, to which this machine's policy does not apply.
 */
export function getTuiModelCapabilityConfig(model: string): TuiModelConfig {
  return resolveTuiModelForSettings(model, undefined);
}

/**
 * {@link predictSelectionSwitchEffects} for a switch in this CLI, where the
 * settings name the API each custom model is configured with.
 */
export function predictModelSwitchEffects(
  currentModelId: string,
  newModelId: string
): ReturnType<typeof predictSelectionSwitchEffects> {
  return predictSelectionSwitchEffects(
    currentModelId,
    newModelId,
    (modelId) => getTuiModelConfig(modelId).modelProvider
  );
}

export function getTuiModelDisplayInfo(model: string) {
  const config = getTuiModelConfig(model);
  // An unknown-fallback config carries the *default model's* names, so using
  // them would mislabel the unknown model (e.g. an org-policy substitution
  // note rendering "Sonnet 4.5 → Sonnet 4.5"). Show the raw id instead.
  const baseName = config.isUnknownFallback
    ? String(model)
    : config.shortDisplayName || config.displayName || String(model);
  const displayName =
    config.isCustom && isCliModelDisplayName(baseName)
      ? `${baseName} [BYOK]`
      : baseName;

  return { config, displayName };
}

/**
 * Get the default reasoning effort for a model.
 * @param model The model option to get the default reasoning effort for
 * @returns The default reasoning effort, or High if not specified
 */
/** A model's display name, or its id when it has none or cannot be resolved. */
export function getModelDisplayName(modelId: string): string {
  try {
    return getTuiModelConfig(modelId).displayName ?? modelId;
  } catch {
    return modelId;
  }
}

export function getModelDefaultReasoningEffort(model: string): ReasoningEffort {
  return getTuiModelConfig(model).defaultReasoningEffort;
}

/**
 * Get the display name for a reasoning effort level.
 * @param effort The reasoning effort to get the display name for
 * @returns The human-readable display name
 */
export function getReasoningEffortDisplayName(effort: ReasoningEffort): string {
  const key = REASONING_EFFORT_DISPLAY_NAME_KEYS[effort];
  return key ? getI18n().t(key) : effort;
}

/**
 * Check if a model supports image attachments.
 * @param model The model option to check
 * @returns True if the model supports images, false otherwise
 *
 * Note: This function reads from the model config's noImageSupport property,
 * which is set by getTuiModelConfig() based on the model's provider and configuration.
 */
export function modelSupportsImages(model: string): boolean {
  const config = getTuiModelConfig(model);
  // If noImageSupport is explicitly set, use its inverse
  // Otherwise default to true for built-in models, false for custom models
  return config.noImageSupport !== undefined
    ? !config.noImageSupport
    : !config.isCustom;
}

/**
 * Check if a model supports native PDF document input.
 * Reads from the `supportsPDFs` field in the model config (set via `pdf` in the model registry).
 * Defaults to false for custom/unknown models.
 */
export function modelSupportsPDFs(model: string): boolean {
  const config = getTuiModelConfig(model);
  return config.supportsPDFs === true;
}
