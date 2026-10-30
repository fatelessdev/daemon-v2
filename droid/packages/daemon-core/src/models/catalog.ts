import { InferenceRegion } from '@factory/common/shared';
import { logWarn } from '@factory/logging';
import { getInferenceRegion } from '@factory/runtime/auth';
import { getProcessEnvironment } from '@factory/runtime/environment';
import {
  fetchFeatureFlags,
  getFlagValues,
} from '@factory/runtime/feature-flags';
import {
  SettingsManager,
  waitForConnectedModelProvidersSync,
} from '@factory/runtime/settings';
import { getModelFeatureFlags } from '@factory/utils/llm';
import {
  filterEnabledModels,
  resolveModelCatalog,
  resolveAvailableModelsForResponse,
} from '@factory/utils/models';
import { createResolutionEvent } from '@factory/utils/settings';

import { getApiClient } from '../services/ApiClient';

import type {
  DaemonModelCatalog,
  ResolveDaemonModelCatalogOptions,
} from './types';
import type {
  CustomModel,
  ModelPolicy,
  SettingsResolutionEvent,
} from '@factory/common/settings';
import type {
  ListModelsOptions,
  ModelInfo,
} from '@factory/droid-sdk-core/protocol/models';
import type { ModelAvailabilityDecision } from '@factory/utils/models';

async function getModelFlagValues(): Promise<Record<string, boolean>> {
  try {
    return await fetchFeatureFlags();
  } catch (error) {
    logWarn('[Daemon] Failed to initialize feature flags for model discovery', {
      cause: error,
    });
    return getFlagValues(getModelFeatureFlags());
  }
}

interface BuildModelResolutionEventsOptions {
  builtInDecisions: readonly ModelAvailabilityDecision[];
  catalog: readonly ModelInfo[];
  customModels: readonly Pick<CustomModel, 'id'>[];
}

interface ModelResolutionReasonOptions {
  decision: ModelAvailabilityDecision;
  catalogModel: ModelInfo | undefined;
}

function getModelResolutionReason({
  decision,
  catalogModel,
}: ModelResolutionReasonOptions): string {
  if (!decision.available && decision.cause === 'feature-flag-disabled') {
    return 'Model disabled by feature flag';
  }
  if (!decision.available && decision.cause === 'hard-deprecated') {
    return decision.flagName
      ? 'Model disabled by hard-deprecation flag'
      : 'Model is hard-deprecated';
  }
  if (!decision.available && decision.cause === 'region-unavailable') {
    return 'Model unavailable in the current environment';
  }
  if (catalogModel?.disabled) {
    return catalogModel.disabledReason;
  }
  if (!catalogModel) {
    return 'Model unavailable in the current environment';
  }
  return decision.flagName
    ? 'Model enabled by feature flag'
    : 'No feature flag gate (always available)';
}

function buildModelResolutionEvents({
  builtInDecisions,
  catalog,
  customModels,
}: BuildModelResolutionEventsOptions): SettingsResolutionEvent[] {
  const events: SettingsResolutionEvent[] = [];
  const catalogById = new Map(catalog.map((model) => [model.id, model]));

  for (const decision of builtInDecisions) {
    const catalogModel = catalogById.get(decision.modelId);

    events.push(
      createResolutionEvent('daemon-model-flag-check', {
        keys: [`availableModels.${decision.modelId}`],
        action:
          decision.available && catalogModel && !catalogModel.disabled
            ? 'set'
            : 'skip',
        source: decision.flagName
          ? { type: 'feature-flag', flagName: decision.flagName }
          : { type: 'builtin-default' },
        reason: getModelResolutionReason({
          decision,
          catalogModel,
        }),
      })
    );
  }

  for (const model of customModels) {
    const catalogModel = catalogById.get(model.id);
    const isDisabled = catalogModel?.disabled === true;
    events.push(
      createResolutionEvent('daemon-custom-model-check', {
        keys: [`availableModels.${model.id}`],
        action: catalogModel && !isDisabled ? 'set' : 'skip',
        source: { type: 'user', filePath: '~/.factory/settings.json' },
        reason: isDisabled
          ? catalogModel.disabledReason
          : catalogModel
            ? 'Custom BYOK model'
            : 'Custom model unavailable in the current environment',
      })
    );
  }

  return events;
}

interface ResolvedCatalog {
  builtInDecisions: ModelAvailabilityDecision[];
  catalog: ModelInfo[];
}

/**
 * Resolve the full (disabled-inclusive) catalog plus the inputs that
 * resolution-event generation needs, without paying for the events.
 */
async function resolveCatalog(
  customModels: CustomModel[],
  modelPolicy: ModelPolicy | undefined
): Promise<ResolvedCatalog> {
  const runtimeAuthConfig = getApiClient()?.getRuntimeAuthConfig();
  const [flagValues, inferenceRegion] = await Promise.all([
    getModelFlagValues(),
    runtimeAuthConfig
      ? getInferenceRegion(runtimeAuthConfig)
      : Promise.resolve(InferenceRegion.Global),
  ]);

  const { models, builtInDecisions } = await resolveAvailableModelsForResponse(
    () => Promise.resolve(flagValues),
    customModels,
    inferenceRegion
  );
  const visibleModels = runtimeAuthConfig?.airgapEnabled
    ? models.filter((model) => model.isCustom)
    : models;
  const catalog = resolveModelCatalog({
    models: visibleModels,
    policy: modelPolicy,
    customModels,
    environment: getProcessEnvironment(),
    includeDisabled: true,
  });

  return { builtInDecisions, catalog };
}

/** Resolve models and diagnostics for daemon-owned settings surfaces. */
export async function resolveDaemonModelCatalog(
  options: ResolveDaemonModelCatalogOptions
): Promise<DaemonModelCatalog> {
  const { customModels, modelPolicy, includeDisabled } = options;
  const { builtInDecisions, catalog } = await resolveCatalog(
    customModels,
    modelPolicy
  );

  return {
    models: includeDisabled ? catalog : filterEnabledModels(catalog),
    resolutionEvents: buildModelResolutionEvents({
      builtInDecisions,
      catalog,
      customModels,
    }),
  };
}

/** List models without creating or loading a daemon session. */
export async function listModels(
  options: ListModelsOptions = {}
): Promise<ModelInfo[]> {
  await waitForConnectedModelProvidersSync();
  const settingsManager = SettingsManager.getInstance();
  // Narrow user/project invalidation (not a full refresh) so a settings.json
  // edited since the daemon cached settings is reflected in the catalog
  // without re-fetching org-managed settings on every discovery call.
  settingsManager.invalidateResolvedCache();
  const settings = await settingsManager.getResolvedSettings();
  const { catalog } = await resolveCatalog(
    settings.general?.customModels ?? [],
    settings.general?.modelPolicy
  );
  return options.includeDisabled ? catalog : filterEnabledModels(catalog);
}
