import { useEffect, useState, useSyncExternalStore } from 'react';

import { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import {
  getCachedInferenceRegion,
  getInferenceRegion,
} from '@factory/runtime/auth';
import {
  getFeatureFlagsGeneration,
  getFlag,
  subscribeFeatureFlagChanges,
} from '@factory/runtime/feature-flags';
import {
  getModelConfig,
  isDroidCoreModel,
  resolveDefaultCoreModel,
  resolveDefaultFactoryModel,
} from '@factory/utils/llm';
import {
  applyModelPolicy,
  applyReasoningEffortPolicyToModels,
  getAvailableModelsForResponse as getAvailableModelsForResponseShared,
  resolveModelCatalog,
} from '@factory/utils/models';
import { isModelAllowedInDeployment } from '@factory/utils/models/policy';

import { getRuntimeAuthConfig } from '@/environment';
import {
  getAvailableModels,
  getModelFlagValues,
} from '@/models/availabilityCore';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { getSettingsService } from '@/services/SettingsService';

import type { CustomModel } from '@factory/common/settings';
import type { AvailableModelConfig } from '@factory/droid-sdk-core/protocol/droid';
import type { BuiltInModelID } from '@factory/droid-sdk-core/protocol/llm';
import type {
  ListModelsOptions,
  ModelInfo,
} from '@factory/droid-sdk-core/protocol/models';

export function getAvailableModelIds(): ReadonlySet<string> {
  return new Set(getAvailableModels());
}

export function getDefaultModelId(): BuiltInModelID {
  return resolveDefaultFactoryModel(getAvailableModelIds());
}

/** Get available models for CLI exec context (non-React). */
export async function getAvailableModelsForExec(): Promise<ModelID[]> {
  return getAvailableModels();
}

/**
 * Region-gated availability must react to the auth region resolving. The pinned
 * region caches asynchronously (WorkOS JWTs carry no region claim, so
 * getCachedInferenceRegion() returns Global until the eager whoami populate
 * lands). Resolve it once on mount to force the post-populate re-render; a
 * later org/account switch self-heals because getCachedInferenceRegion() is
 * read live below.
 *
 * Flag-gated availability must react to flag hydration the same way: startup
 * defers the flag fetch past input readiness and fetchFeatureFlags resolves
 * with SWR disk values while the remote refresh lands later, so a mount-time
 * getFlagValues() read can hold a launch-stale set for the whole session.
 * Subscribing to commit generations re-renders exactly when values change.
 */
export function useAvailableModels(): ModelID[] {
  const [, setRegionResolved] = useState(false);
  useSyncExternalStore(subscribeFeatureFlagChanges, getFeatureFlagsGeneration);
  useEffect(() => {
    let cancelled = false;
    void getInferenceRegion(getRuntimeAuthConfig()).then(() => {
      if (!cancelled) setRegionResolved(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return getAvailableModels(getCachedInferenceRegion());
}

/**
 * The models this deployment can serve, before organization policy: whether
 * a model exists here, apart from whether the organization allows it.
 */
export async function getDeployableModels(
  customModels: CustomModel[] = getSettingsService().getCustomModels()
): Promise<AvailableModelConfig[]> {
  const models = await getAvailableModelsForResponseShared(
    () => Promise.resolve(getModelFlagValues()),
    customModels,
    await getInferenceRegion(getRuntimeAuthConfig())
  );
  return getRuntimeAuthConfig().airgapEnabled
    ? models.filter(
        (model) =>
          model.isCustom || isModelAllowedInDeployment({ id: model.id }, true)
      )
    : models;
}

/**
 * Format available models for the session init/load response.
 * Combines built-in models (feature-flag filtered) with custom BYOK models.
 */
export async function getAvailableModelsForResponse(
  customModels: CustomModel[] = getSettingsService().getCustomModels()
): Promise<AvailableModelConfig[]> {
  const deployableModels = await getDeployableModels(customModels);
  const policy = getSettingsService().getModelPolicy();
  // These rows cross the wire without `disabled`, so an org-denied model is
  // dropped here rather than marked; clients would otherwise offer it.
  const allowedIds = new Set(
    applyModelPolicy(deployableModels, policy)
      .filter((model) => !model.disabled)
      .map((model) => model.id)
  );
  return applyReasoningEffortPolicyToModels({
    models: deployableModels.filter((model) => allowedIds.has(model.id)),
    policy,
  });
}

/** Build the canonical public model catalog for SDK discovery. */
export async function listModels(
  options: ListModelsOptions = {}
): Promise<ModelInfo[]> {
  const settingsService = getSettingsService();
  const customModels = settingsService.getCustomModels();
  return resolveModelCatalog({
    models: applyReasoningEffortPolicyToModels({
      models: await getDeployableModels(customModels),
      policy: settingsService.getModelPolicy(),
    }),
    policy: settingsService.getModelPolicy(),
    customModels,
    environment: getAgentProcessHost().env(),
    ...options,
  });
}

/**
 * Check whether a model is allowed by its feature flag.
 * Returns true for models without a feature flag.
 */
export function isModelFeatureFlagEnabled(modelId: string): boolean {
  try {
    const flag = getModelConfig(modelId).featureFlag;
    if (!flag) return true;
    return getFlag(flag);
  } catch {
    return false;
  }
}

/**
 * Region + feature-flag + deployment + org-policy admission. Router callers
 * separately require an eligible candidate pool.
 */
export function isModelAllowed(modelId: string): boolean {
  if (!getAvailableModelIds().has(modelId)) return false;
  return getSettingsService().validateModelAccess(modelId).allowed;
}

export function getAllowedModelIds(): ReadonlySet<string> {
  const settings = getSettingsService();
  return new Set(
    getAvailableModels().filter(
      (modelId) => settings.validateModelAccess(modelId).allowed
    )
  );
}

/**
 * Every model this session can run now: the allowed built-ins and the saved
 * custom models organization policy allows.
 */
export function getRunnableModelIds(): string[] {
  const settings = getSettingsService();
  return [
    ...getAllowedModelIds(),
    ...settings
      .getCustomModels()
      .map((model) => model.id)
      .filter((modelId) => settings.validateModelAccess(modelId).allowed),
  ];
}

/**
 * The Droid Core model used when Standard usage runs out: the user's
 * preferred Droid Core model while it is allowed and available, otherwise
 * the highest-ranked allowed Droid Core model.
 */
export function resolveDroidCoreModel(): string | undefined {
  const allowedModelIds = getAllowedModelIds();
  const preference = getSettingsService().getDroidCoreModelPreference();
  if (
    preference !== undefined &&
    isDroidCoreModel(preference) &&
    allowedModelIds.has(preference)
  ) {
    return preference;
  }
  return resolveDefaultCoreModel(allowedModelIds);
}

/** Droid Core models the user may pick as their preferred Droid Core model. */
export function getAllowedDroidCoreModelIds(): string[] {
  return [...getAllowedModelIds()].filter(isDroidCoreModel);
}
