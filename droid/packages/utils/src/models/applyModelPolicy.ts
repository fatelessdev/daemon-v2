import { ENV_VAR_REFERENCE_REGEX_SOURCE } from '@factory/common/settings';

import { isCustomModelID, isRouterModel } from '../llm';
import { DEFAULT_FACTORY_MODEL_CANDIDATES } from '../llm/constants';
import { isLatestModelAlias } from '../llm/model-registry';
import {
  getManagedCustomModelRows,
  resolveAvailableLatestModelAlias,
} from './availability';
import { CUSTOM_MODEL_SESSION_ID_PLACEHOLDER } from './constants';
import {
  findCustomModel,
  getCustomModelPolicyBaseUrl,
  getCustomModelRequestId,
  hasAzureCustomModelShape,
  isCustomModelRequestIdTarget,
  isOpenAIBedrockCustomModel,
  resolveAzureCustomModel,
} from './customModels';
import {
  applyDisabledReasoningEffortsToRow,
  getEffectiveDisabledReasoningEfforts,
  isByokOnlyPolicy,
  validateModelAccess,
} from './policy';

import type {
  AnnotatedModelConfig,
  LatestModelAliasCustomModel,
  ManagedCustomModelRow,
  ReasoningEffortPolicyRow,
  ReasoningEffortRules,
} from './types';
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
 * candidate if it's present and enabled; otherwise returns the highest-ranked
 * enabled Factory default candidate, else the first enabled concrete model (a
 * router such as Auto only when nothing else is enabled) so
 * callers never end up with a selection the backend can't route
 * (e.g. a stale persisted id, a daemon default that conflicts with org
 * policy, or an org-blocked id). A latest-model alias such as `claude-opus-*`
 * resolves to the newest enabled model it names; `models` already reflects
 * flags, region, and policy. Hosts may also exclude Factory models by known
 * entitlement and supply credential-bearing custom rows for plan aliases.
 * Entitlement only steers what the resolver picks (alias candidates and the
 * fallback); an exact id the user chose, such as Auto, is kept as the CLI
 * keeps it. Set `fallbackToFirstAvailable` to false when the host owns a
 * different fallback order, such as the CLI's org-first policy fallback.
 *
 * A custom id resolves as a session resolves it and is returned as the id the
 * session runs the row by, so a legacy row named by its stored id is still
 * found. Hosts without runtime rows, such as a server holding only managed
 * ones, may pass any rows that identify the model each runs.
 * `isAliasCustomModelAllowed` lets a host refuse rows an alias must not
 * fall back to on its own, such as a repository's; it does not apply to an
 * exact id.
 */
export function resolveSelectableModel<
  T extends LatestModelAliasCustomModel = CustomModel,
>(
  candidateModelId: string | undefined,
  models: readonly AnnotatedModelConfig[],
  {
    customModels = [],
    factoryModelsSelectable = true,
    fallbackToFirstAvailable = true,
    isAliasCustomModelAllowed = () => true,
  }: {
    customModels?: readonly T[];
    factoryModelsSelectable?: boolean;
    fallbackToFirstAvailable?: boolean;
    isAliasCustomModelAllowed?: (customModel: T) => boolean;
  } = {}
): AnnotatedModelConfig | undefined {
  const isSelectable = (model: AnnotatedModelConfig) =>
    !model.disabled && (factoryModelsSelectable || model.isCustom === true);
  const findModel = (id: string): AnnotatedModelConfig | undefined => {
    const listed = models.find((model) => model.id === id);
    if (listed || !isCustomModelID(id)) return listed;
    const customModel = findCustomModel(id, customModels);
    if (!customModel) return undefined;
    const requestId = getCustomModelRequestId(customModel);
    const entry =
      models.find((model) => model.id === requestId) ??
      models.find((model) => model.id === customModel.id);
    return (
      entry && (entry.id === requestId ? entry : { ...entry, id: requestId })
    );
  };
  if (candidateModelId !== undefined) {
    if (!isLatestModelAlias(candidateModelId)) {
      const match = findModel(candidateModelId);
      if (match && !match.disabled) return match;
    } else {
      const pinned = resolveAvailableLatestModelAlias(candidateModelId, {
        customModels,
        factoryModelsSelectable,
        isCandidateAvailable: (id) => findModel(id) !== undefined,
        isCandidateAllowed: (id) => {
          const model = findModel(id);
          return model !== undefined && isSelectable(model);
        },
        isCustomModelAllowed: isAliasCustomModelAllowed,
      });
      if (pinned) return findModel(pinned);
    }
  }
  if (!fallbackToFirstAvailable) return undefined;
  for (const defaultCandidateId of DEFAULT_FACTORY_MODEL_CANDIDATES) {
    const ranked = models.find(
      (model) => model.id === defaultCandidateId && isSelectable(model)
    );
    if (ranked) return ranked;
  }
  return (
    models.find((model) => isSelectable(model) && !isRouterModel(model.id)) ??
    models.find(isSelectable)
  );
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
 * Whether `policy`'s endpoint allowlist admits the destination a runner sends
 * a managed row's requests to. Rows whose endpoint depends on the running
 * machine are left to that machine's check.
 */
function isManagedCustomModelEndpointAllowed(
  { config, entry }: ManagedCustomModelRow,
  policy: ModelPolicy | undefined
): boolean {
  // Settings parsing expands `${VAR}` in Bedrock and Azure endpoint fields on
  // the running machine, but never in an HTTP `baseUrl`. An explicit Bedrock
  // base URL takes precedence over the region, and an `azure` endpoint over
  // the `baseUrl` persisted for older clients, so only the field that
  // actually decides the endpoint can make it unknowable here.
  const endpointSource = config.azure
    ? config.azure.endpoint
    : config.bedrock?.bedrockBaseUrl || config.bedrock?.awsRegion;
  if (
    endpointSource !== undefined &&
    ENV_VAR_REFERENCE_REGEX.test(endpointSource)
  ) {
    return true;
  }
  // A runner replaces that `baseUrl` with the route the `azure` block
  // resolves to; a row that resolves to none is dropped there anyway.
  const customModel =
    (config.azure && resolveAzureCustomModel(config)) || config;
  if (getCustomModelPolicyBaseUrl(customModel) === undefined) return true;
  return validateModelAccess({
    model: { id: entry.id, isCustom: true, customModel },
    policy,
  }).allowed;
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
  return getManagedCustomModelRows(customModels)
    .filter((row) => isManagedCustomModelEndpointAllowed(row, policy))
    .map(({ entry }) => entry);
}

/**
 * Whether a runner keeps an `azure` row: only while `AzureFoundryByok` is on,
 * and only when its destination resolves. An endpoint named by `${VAR}`
 * resolves on the running machine, so only the row's shape is checked here.
 */
function isManagedAzureCustomModelAdmitted(
  customModel: ManagedCustomModel,
  azureFoundryByok: boolean
): boolean {
  const { azure } = customModel;
  if (!azure) return true;
  if (!azureFoundryByok) return false;
  return azure.endpoint !== undefined &&
    ENV_VAR_REFERENCE_REGEX.test(azure.endpoint)
    ? hasAzureCustomModelShape(customModel)
    : resolveAzureCustomModel(customModel) !== undefined;
}

/**
 * Whether a managed row's requests need a `${VAR}` reference that the
 * running machine expands: in a credential or Bedrock request metadata it
 * sends, or in the Bedrock or Azure field that decides its endpoint.
 */
function readsRunnerEnvironment(customModel: ManagedCustomModel): boolean {
  const {
    apiKey,
    apiKeyHelper,
    credentialSource,
    extraHeaders,
    bedrock,
    azure,
  } = customModel;
  // A Bedrock row signs its requests, a connected account uses the host's
  // credential, and a helper supplies its own token, so none sends `apiKey`.
  const sendsApiKey = !bedrock && !credentialSource && !apiKeyHelper;
  // OpenAI Responses never sends Bedrock request metadata.
  const sentRequestMetadata = isOpenAIBedrockCustomModel(customModel)
    ? undefined
    : bedrock?.requestMetadata;
  return [
    sendsApiKey ? apiKey : undefined,
    // A send fills in a header's `${sessionId}`; it reads no variable.
    ...Object.values(extraHeaders ?? {}).map((value) =>
      typeof value === 'string'
        ? value.replaceAll(CUSTOM_MODEL_SESSION_ID_PLACEHOLDER, '')
        : value
    ),
    ...Object.entries(sentRequestMetadata ?? {}).flat(),
    bedrock?.awsRegion,
    bedrock?.awsProfile,
    bedrock?.bedrockBaseUrl,
    azure?.endpoint,
  ].some(
    (value) => typeof value === 'string' && ENV_VAR_REFERENCE_REGEX.test(value)
  );
}

/**
 * The org-managed custom models {@link getPolicyAllowedManagedCustomModels}
 * offers under `policy`, with the fields that confirm which built-in model
 * each runs, for resolving or validating a latest-model alias. Pass whether
 * the runner's `AzureFoundryByok` gate is on, or false where it is unknown:
 * a runner drops `azure` rows while it is off. Pass
 * `expandsEnvironmentReferences: false` for a runner that exports no
 * variable a row may reference, such as a generated hosted workflow, so a row
 * whose credentials or endpoint read one is left out. Each row carries the id
 * the runner stores it under, and is kept only while its request id still
 * names it among every row the runner keeps, since the runner resolves that
 * id before checking policy. Its endpoint is judged on its own definition, as
 * stored ids can repeat. Of its `extraArgs`, only a `model` override is
 * kept, since that alone can change which model runs.
 */
export function getPolicyAllowedManagedAliasCustomModels(
  customModels: readonly ManagedCustomModel[],
  policy: ModelPolicy | undefined,
  {
    azureFoundryByok,
    expandsEnvironmentReferences = true,
  }: { azureFoundryByok: boolean; expandsEnvironmentReferences?: boolean }
): Array<AvailableModelConfig & LatestModelAliasCustomModel> {
  if (policy?.allowCustomModels === false) return [];
  const kept = getManagedCustomModelRows(customModels).flatMap((row) => {
    const { id, index, config, entry } = row;
    if (!isManagedAzureCustomModelAdmitted(config, azureFoundryByok)) return [];
    const { extraArgs } = config;
    return [
      {
        allowed:
          isManagedCustomModelEndpointAllowed(row, policy) &&
          (expandsEnvironmentReferences || !readsRunnerEnvironment(config)),
        model: {
          ...entry,
          id,
          index,
          model: config.model,
          baseModelId: config.baseModelId,
          ...(extraArgs &&
            Object.hasOwn(extraArgs, 'model') && {
              extraArgs: { model: extraArgs.model },
            }),
        },
      },
    ];
  });
  const keptModels = kept.map(({ model }) => model);
  return kept.flatMap(({ allowed, model }) =>
    allowed && isCustomModelRequestIdTarget(model, keptModels) ? [model] : []
  );
}

/** Undefined keeps the premium alias; null leaves BYOK selection to the worker. */
export function getProfileByokDefault({
  managedInferenceOff,
  policy,
  preferred,
  allowedCustomModels,
}: {
  managedInferenceOff: boolean;
  policy: ModelPolicy | undefined;
  preferred: string | undefined;
  allowedCustomModels: readonly AvailableModelConfig[];
}): string | null | undefined {
  if (!managedInferenceOff && !isByokOnlyPolicy(policy)) return undefined;
  if (preferred) {
    // The worker may know provider models absent from the managed catalog.
    return allowedCustomModels.some((model) => model.id === preferred)
      ? preferred
      : null;
  }
  return allowedCustomModels.length === 1
    ? (allowedCustomModels[0]?.id ?? null)
    : null;
}

/** Single spelling of the catalog's "disabled means hidden" rule. */
export function filterEnabledModels(models: readonly ModelInfo[]): ModelInfo[] {
  return models.filter((model) => model.disabled !== true);
}

/**
 * Mark the reasoning levels the organization turned off for a Factory model.
 * The row keeps the model's real default; the allowed level is resolved where
 * it is shown or sent. Custom models are outside the rule, and a model with
 * no rule keeps its row reference unchanged.
 */
function applyReasoningEffortPolicy<Row extends ReasoningEffortPolicyRow>(
  model: Row,
  policy: ReasoningEffortRules | null | undefined
): Row {
  if (model.isCustom) return model;
  return applyDisabledReasoningEffortsToRow(
    model,
    getEffectiveDisabledReasoningEfforts(policy, model.id)
  );
}

/**
 * {@link applyReasoningEffortPolicy} over a list of rows. Hosts pass the
 * rules only while they apply, so an absent `policy` leaves rows as is.
 * Returns `models` itself when no row changed, and keeps the reference of
 * every unchanged row otherwise.
 */
export function applyReasoningEffortPolicyToModels<
  Row extends ReasoningEffortPolicyRow,
>({
  models,
  policy,
}: {
  models: Row[];
  policy: ReasoningEffortRules | null | undefined;
}): Row[] {
  const mapped = models.map((model) =>
    applyReasoningEffortPolicy(model, policy)
  );
  return mapped.some((row, index) => row !== models[index]) ? mapped : models;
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
