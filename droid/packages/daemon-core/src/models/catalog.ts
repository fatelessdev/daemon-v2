import {
  FACTORY_ROUTER_CANDIDATES,
  FactoryFeatureFlags,
} from '@factory/common/feature-flags';
import { InferenceRegion } from '@factory/common/shared';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { getInferenceRegion } from '@factory/runtime/auth';
import { getProcessEnvironment } from '@factory/runtime/environment';
import {
  fetchFeatureFlags,
  getFlag,
  getFlagValues,
  readDynamicConfig,
} from '@factory/runtime/feature-flags';
import {
  getOrganizationOnlyCustomModelIds,
  SettingsManager,
  waitForConnectedModelProvidersSync,
} from '@factory/runtime/settings';
import { getModelFeatureFlags, isRouterModel } from '@factory/utils/llm';
import {
  applyReasoningEffortPolicyToModels,
  createOrganizationCustomModelLookup,
  filterEnabledModels,
  getCustomModelCatalogId,
  MODEL_DISABLED_BY_ADMIN_REASON,
  resolveModelCatalog,
  resolveAvailableModelsForResponse,
} from '@factory/utils/models';
import {
  computeFactoryRouterInferenceCoverage,
  FactoryRouterInferenceCoverage,
  isModelAllowedInDeployment,
} from '@factory/utils/models/policy';
import { createResolutionEvent } from '@factory/utils/settings';

import { getApiClient } from '../services/ApiClient';
import { refreshDaemonSettingsRead } from '../utils/settings-read';

import type {
  DaemonModelCatalog,
  OrganizationAutoModelCandidates,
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
import type { SettingsAttributionLevel } from '@factory/runtime/settings';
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
  customModels: readonly CustomModel[];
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
    const catalogId = getCustomModelCatalogId(model, customModels);
    const catalogModel = catalogById.get(catalogId);
    const isDisabled = catalogModel?.disabled === true;
    events.push(
      createResolutionEvent('daemon-custom-model-check', {
        keys: [`availableModels.${catalogId}`],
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

/** No organization overrides: Auto Model coverage uses Factory's pool. */
export const NO_ORGANIZATION_AUTO_MODEL_CANDIDATES: OrganizationAutoModelCandidates =
  Object.freeze({ candidates: undefined, customModelIds: new Set<string>() });

/**
 * The organization's Auto Model candidate overrides, and the custom model ids
 * they can name, read from one settings hierarchy so both match the effective
 * custom models resolved from it. Only org rows carry overrides, and only once
 * routing honors them. An override counts only for a custom model the
 * organization alone defines (see `getOrganizationOnlyCustomModelIds`).
 */
export function resolveOrganizationAutoModelCandidates(
  hierarchy: readonly Pick<
    SettingsAttributionLevel,
    'level' | 'origin' | 'settings'
  >[]
): OrganizationAutoModelCandidates {
  if (!getFlag(FactoryFeatureFlags.FactoryRouterPickVisibility)) {
    return NO_ORGANIZATION_AUTO_MODEL_CANDIDATES;
  }
  return {
    candidates: hierarchy.find(
      (entry) =>
        entry.level === SettingsLevel.Org &&
        entry.settings.general?.factoryRouterCandidates !== undefined
    )?.settings.general?.factoryRouterCandidates,
    customModelIds: getOrganizationOnlyCustomModelIds(hierarchy),
  };
}

interface DisableUnroutableAirgapRoutersOptions {
  catalog: ModelInfo[];
  builtInDecisions: readonly ModelAvailabilityDecision[];
  customModels: CustomModel[];
  modelPolicy: ModelPolicy | undefined;
  organization: OrganizationAutoModelCandidates;
}

/**
 * Airgap routes Auto Model only to eligible BYOK candidates, so a router row
 * with none is disabled, as the CLI model picker shows it.
 */
function disableUnroutableAirgapRouters({
  catalog,
  builtInDecisions,
  customModels,
  modelPolicy,
  organization,
}: DisableUnroutableAirgapRoutersOptions): ModelInfo[] {
  if (!catalog.some((model) => isRouterModel(model.id) && !model.disabled)) {
    return catalog;
  }
  const availableModelIds = new Set<string>(
    builtInDecisions
      .filter((decision) => decision.available)
      .map((decision) => decision.modelId)
  );
  const coverage = computeFactoryRouterInferenceCoverage({
    modelPolicy,
    customModels,
    environment: getProcessEnvironment(),
    airgapEnabled: true,
    candidateModelIds: readDynamicConfig(FACTORY_ROUTER_CANDIDATES)?.modelIds,
    organizationCandidates: organization.candidates,
    isModelAvailable: (modelId) => availableModelIds.has(modelId),
    // The binding CLI candidate construction uses. BYOK slot mappings read
    // `customModels` and are unaffected.
    findCustomModel: createOrganizationCustomModelLookup(
      customModels,
      () => organization.customModelIds
    ),
  });
  if (coverage !== FactoryRouterInferenceCoverage.Unavailable) return catalog;
  return catalog.map((model) =>
    isRouterModel(model.id) && !model.disabled
      ? {
          ...model,
          disabled: true,
          disabledReason: MODEL_DISABLED_BY_ADMIN_REASON,
        }
      : model
  );
}

/**
 * Resolve the full (disabled-inclusive) catalog plus the inputs that
 * resolution-event generation needs, without paying for the events.
 */
async function resolveCatalog(
  customModels: CustomModel[],
  modelPolicy: ModelPolicy | undefined,
  organization: OrganizationAutoModelCandidates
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
  const airgapEnabled = runtimeAuthConfig?.airgapEnabled === true;
  // Airgap admits custom models and the routers that dispatch to them.
  const visibleModels = airgapEnabled
    ? models.filter(
        (model) =>
          model.isCustom || isModelAllowedInDeployment({ id: model.id }, true)
      )
    : models;
  const catalog = resolveModelCatalog({
    models: applyReasoningEffortPolicyToModels({
      models: visibleModels,
      policy: modelPolicy,
    }),
    policy: modelPolicy,
    customModels,
    environment: getProcessEnvironment(),
    includeDisabled: true,
  });

  return {
    builtInDecisions,
    catalog: airgapEnabled
      ? disableUnroutableAirgapRouters({
          catalog,
          builtInDecisions,
          customModels,
          modelPolicy,
          organization,
        })
      : catalog,
  };
}

/** Resolve models and diagnostics for daemon-owned settings surfaces. */
export async function resolveDaemonModelCatalog(
  options: ResolveDaemonModelCatalogOptions
): Promise<DaemonModelCatalog> {
  const {
    customModels,
    modelPolicy,
    organizationAutoModelCandidates,
    includeDisabled,
  } = options;
  const { builtInDecisions, catalog } = await resolveCatalog(
    customModels,
    modelPolicy,
    organizationAutoModelCandidates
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
  await refreshDaemonSettingsRead(settingsManager);
  // Effective models and the hierarchy they came from, from one revision.
  const { snapshot, hierarchy } =
    await settingsManager.getResolvedSettingsSnapshotWithHierarchy();
  const { catalog } = await resolveCatalog(
    snapshot.settings.general?.customModels ?? [],
    snapshot.settings.general?.modelPolicy,
    resolveOrganizationAutoModelCandidates(hierarchy)
  );
  return options.includeDisabled ? catalog : filterEnabledModels(catalog);
}
