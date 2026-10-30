import { ENV_VAR_REFERENCE_REGEX_SOURCE } from '@factory/common/settings';

import {
  findManagedCustomModel,
  getAvailableManagedCustomModels,
} from './availability';
import {
  findCustomModel,
  findChatGptPlanModel,
  getCustomModelPolicyBaseUrl,
} from './customModels';
import { validateModelAccess } from './policy';
import { getLatestModelAliasCandidates } from '../llm/model-registry';

import type { AnnotatedModelConfig } from './types';
import type {
  CustomModel,
  ManagedCustomModel,
  ModelPolicy,
} from '@factory/common/settings';
import type { AvailableModelConfig } from '@factory/droid-sdk-core/protocol/droid';
import type {
  ListModelsOptions,
  ModelInfo,
} from '@factory/droid-sdk-core/protocol/models';

const ENV_VAR_REFERENCE_REGEX = new RegExp(ENV_VAR_REFERENCE_REGEX_SOURCE);

interface ResolveModelCatalogOptions extends ListModelsOptions {
  models: AvailableModelConfig[];
  policy: ModelPolicy | undefined;
  customModels: CustomModel[];
  environment?: Record<string, string | undefined>;
}

/**
 * Resolve a candidate model id against an annotated model list. Returns the
 * candidate if it's present and enabled; otherwise returns the first enabled
 * model so callers never end up with a selection the backend can't route
 * (e.g. a stale persisted id, a daemon default that conflicts with org
 * policy, or an org-blocked id). A latest-model alias such as `claude-opus-*`
 * resolves to the newest enabled model it names; `models` already reflects
 * flags, region, and policy. Hosts may also exclude Factory models by known
 * entitlement and supply credential-bearing custom rows for plan aliases.
 * Entitlement only steers what the resolver picks (alias candidates and the
 * fallback); an exact id the user chose, such as Auto, is kept as the CLI
 * keeps it.
 */
export function resolveSelectableModel(
  candidateModelId: string | undefined,
  models: readonly AnnotatedModelConfig[],
  {
    customModels = [],
    factoryModelsSelectable = true,
  }: {
    customModels?: readonly CustomModel[];
    factoryModelsSelectable?: boolean;
  } = {}
): AnnotatedModelConfig | undefined {
  const isSelectable = (model: AnnotatedModelConfig) =>
    !model.disabled && (factoryModelsSelectable || model.isCustom === true);
  if (candidateModelId !== undefined) {
    const candidates = getLatestModelAliasCandidates(candidateModelId);
    if (candidates === undefined) {
      const match = models.find(
        (model) => model.id === candidateModelId && !model.disabled
      );
      if (match) return match;
    }
    for (const candidate of candidates ?? []) {
      const match = models.find((m) => m.id === candidate && isSelectable(m));
      if (match) return match;
      // Only aliases may substitute a plan row for their built-in candidate.
      if (candidate === candidateModelId) continue;
      const plan = findChatGptPlanModel(candidate, customModels, (id) =>
        models.some((model) => model.id === id && isSelectable(model))
      );
      if (plan) return models.find((model) => model.id === plan.id);
    }
  }
  return models.find(isSelectable);
}

/**
 * Annotate available models with `disabled` / `disabledReason` based on the
 * org model policy. Models that fail `allowCustomModels` are dropped
 * entirely; factory models blocked by allow/block lists are returned with
 * `disabled: true` so the picker can render them as grayed-out. Callers
 * that want only enabled models can filter on `!m.disabled`.
 *
 * Explicit-opt-in models fail closed without a policy: opt-in approvals only
 * exist on managed-settings versions, so an org with no policy (self-serve
 * without managed settings, or a failed settings sync) cannot have approved
 * one — rendering it selectable would just 403 at serve time.
 */
export function applyModelPolicy(
  models: AvailableModelConfig[],
  policy: ModelPolicy | undefined
): AnnotatedModelConfig[] {
  const out: AnnotatedModelConfig[] = [];

  for (const model of models) {
    if (model.isCustom) {
      if (policy?.allowCustomModels === false) continue;
      out.push({ ...model, disabled: false });
      continue;
    }

    const decision = validateModelAccess({
      model: { id: model.id, isCustom: false },
      policy,
    });
    out.push(
      decision.allowed
        ? { ...model, disabled: false }
        : { ...model, disabled: true, disabledReason: decision.reason }
    );
  }

  return out;
}

/**
 * Org-managed custom models a server or browser may offer under `policy`.
 * `applyModelPolicy` cannot check `allowedBaseUrls` for custom entries, so
 * rows whose endpoint is knowable here get the full shared check; the CLI
 * would otherwise reject them at spawn and silently run its default model.
 * Rows whose endpoint depends on the running machine are left to that check.
 */
export function getPolicyAllowedManagedCustomModels(
  customModels: readonly ManagedCustomModel[],
  policy: ModelPolicy | undefined
): AvailableModelConfig[] {
  if (policy?.allowCustomModels === false) return [];
  return getAvailableManagedCustomModels(customModels).filter((model) => {
    const customModel = findManagedCustomModel(model.id, customModels);
    // Settings parsing expands `${VAR}` in Bedrock endpoint fields on the
    // running machine, but never in an HTTP `baseUrl`. An explicit Bedrock
    // base URL takes precedence over the region, so only the field that
    // actually decides the endpoint can make it unknowable here.
    const bedrockEndpointSource =
      customModel?.bedrock?.bedrockBaseUrl || customModel?.bedrock?.awsRegion;
    const hasMachineExpandedEndpoint =
      bedrockEndpointSource !== undefined &&
      ENV_VAR_REFERENCE_REGEX.test(bedrockEndpointSource);
    if (
      hasMachineExpandedEndpoint ||
      getCustomModelPolicyBaseUrl(customModel) === undefined
    ) {
      return true;
    }
    return validateModelAccess({
      model: { id: model.id, isCustom: true, customModel },
      policy,
    }).allowed;
  });
}

/** Single spelling of the catalog's "disabled means hidden" rule. */
export function filterEnabledModels(models: readonly ModelInfo[]): ModelInfo[] {
  return models.filter((model) => model.disabled !== true);
}

/**
 * Build a public model catalog in a host that owns concrete custom-model
 * configuration and can therefore enforce endpoint allowlists.
 */
export function resolveModelCatalog({
  models,
  policy,
  customModels,
  environment = {},
  includeDisabled = false,
}: ResolveModelCatalogOptions): ModelInfo[] {
  const customModelsById = new Map(
    customModels.map((customModel) => [customModel.id, customModel])
  );
  const catalog = models.map((model): ModelInfo => {
    const decision = validateModelAccess({
      model: model.isCustom
        ? {
            id: model.id,
            isCustom: true,
            customModel:
              customModelsById.get(model.id) ??
              findCustomModel(model.id, customModels),
          }
        : { id: model.id, isCustom: false },
      policy,
      environment,
    });

    return decision.allowed
      ? { ...model, disabled: false }
      : { ...model, disabled: true, disabledReason: decision.reason };
  });

  return includeDisabled ? catalog : filterEnabledModels(catalog);
}
