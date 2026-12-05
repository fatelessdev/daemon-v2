import { LLM_BEDROCK_DEFAULT_REGION } from '@factory/common/settings';
import {
  CUSTOM_MODEL_ID_PREFIX,
  FACTORY_ROUTER_MODEL_ID,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  AZURE_CUSTOM_MODEL_PROVIDERS,
  AZURE_TENANT_ID_PATTERN,
  CustomModelAuthMode,
  CustomModelAzureAuthMethod,
  CustomModelCredentialSource,
  isAzureAiEndpointUrl,
} from '@factory/droid-sdk-core/protocol/settings';
import { logWarn, MetaError } from '@factory/logging';

import {
  getModelConfig,
  isCustomModelID,
  listModelIdsForApiProviderModelId,
  MISSION_ORCHESTRATOR_RECOMMENDED_MODELS,
  resolveCustomModelBuiltInId,
  resolveModelIdForProviderModelName,
} from '../llm';
import {
  BEDROCK_MODEL_API_PROVIDERS,
  KNOWN_BYOK_PROVIDER_BASE_URLS,
} from '../llm/constants';
import {
  resolveConfirmedCustomModelCapabilityId,
  resolveCustomModelCapabilityId,
} from '../llm/model-matching';
import { getModelRegistryEntry } from '../llm/model-registry-accessor';
import { resolveCustomModelReasoningEffort } from '../llm/providers/reasoning';
import { CUSTOM_MODEL_SESSION_ID_PLACEHOLDER } from './constants';

import type { ChatCompletionRequestConfig } from '../llm/types';
import type {
  CustomModelLookupRow,
  CustomModelReasoningMetadata,
  CustomModelReasoningOptions,
  HttpCustomModel,
  LatestModelAliasCustomModel,
} from './types';
import type {
  CustomModel,
  CustomModelBedrockConfig,
} from '@factory/common/settings';
import type {
  CustomModelID,
  ModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import type { ModelFallback } from '@factory/droid-sdk-core/protocol/models';

function sanitizeDisplayName(name: string): string {
  return name.trim().replace(/\s+/g, '-');
}

const ALL_REASONING_EFFORTS: ReasoningEffort[] = Object.values(ReasoningEffort);

// Conservative baseline for custom models whose upstream `model` string does
// not resolve to a known builtin (or resolves to a non-reasoning builtin).
// If the user explicitly configures a different valid ReasoningEffort, it is
// unioned in by `withConfiguredReasoningEffort` below.
const CUSTOM_MODEL_REASONING_EFFORTS_FALLBACK: ReasoningEffort[] = [
  ReasoningEffort.Off,
  ReasoningEffort.Low,
  ReasoningEffort.Medium,
  ReasoningEffort.High,
];

function withConfiguredReasoningEffort(
  supportedEfforts: readonly ReasoningEffort[],
  configuredEffort: ReasoningEffort | undefined
): ReasoningEffort[] {
  const supported = new Set(supportedEfforts);
  if (configuredEffort) {
    supported.add(configuredEffort);
  }
  return ALL_REASONING_EFFORTS.filter((effort) => supported.has(effort));
}

function getSupportedCustomModelDefaultEffort(
  configuredEffort: ReasoningEffort | undefined,
  supportedEfforts: readonly ReasoningEffort[]
): ReasoningEffort {
  if (configuredEffort && supportedEfforts.includes(configuredEffort)) {
    return configuredEffort;
  }
  if (supportedEfforts.includes(ReasoningEffort.None)) {
    return ReasoningEffort.None;
  }
  return supportedEfforts[0] ?? ReasoningEffort.None;
}

function resolveBuiltinReasoningMetadata(
  builtinId: ModelID
): CustomModelReasoningMetadata | undefined {
  try {
    const config = getModelConfig(builtinId);
    return {
      supportedReasoningEfforts: [...config.supportedReasoningEfforts],
      defaultReasoningEffort: config.defaultReasoningEffort,
    };
  } catch (err) {
    logWarn(
      'getCustomModelSupportedEfforts: failed to load builtin model config',
      { cause: err, modelId: builtinId }
    );
    return undefined;
  }
}

function resolveCustomBuiltinReasoningMetadata(
  model: string | undefined,
  baseModelId: CustomModel['baseModelId']
): CustomModelReasoningMetadata | undefined {
  const identity = {
    model: model ?? '',
    baseModelId,
  };
  const capabilityId = resolveCustomModelCapabilityId(identity);
  if (!capabilityId) return undefined;

  const metadata = resolveBuiltinReasoningMetadata(capabilityId);
  if (
    !metadata ||
    getModelRegistryEntry(capabilityId)?.provider !== ModelProvider.OPENAI ||
    resolveConfirmedCustomModelCapabilityId(identity) === capabilityId ||
    !metadata.supportedReasoningEfforts.some(
      (effort) =>
        effort !== ReasoningEffort.None &&
        effort !== ReasoningEffort.Off &&
        effort !== ReasoningEffort.Dynamic
    )
  ) {
    return metadata;
  }

  const supportedReasoningEfforts: ReasoningEffort[] =
    metadata.supportedReasoningEfforts.filter(
      (effort) =>
        effort !== ReasoningEffort.None && effort !== ReasoningEffort.Off
    );
  return {
    supportedReasoningEfforts,
    defaultReasoningEffort: supportedReasoningEfforts.includes(
      metadata.defaultReasoningEffort
    )
      ? metadata.defaultReasoningEffort
      : getSupportedCustomModelDefaultEffort(
          undefined,
          supportedReasoningEfforts
        ),
  };
}

function resolveUncappedReasoningMetadata({
  reasoningEffort,
  model,
  baseModelId,
}: CustomModelReasoningOptions): CustomModelReasoningMetadata {
  const builtinMetadata = resolveCustomBuiltinReasoningMetadata(
    model,
    baseModelId
  );
  if (builtinMetadata) {
    return builtinMetadata;
  }

  const hasReasoningEffort =
    reasoningEffort !== undefined && reasoningEffort !== ReasoningEffort.None;
  const supportedReasoningEfforts = hasReasoningEffort
    ? withConfiguredReasoningEffort(
        CUSTOM_MODEL_REASONING_EFFORTS_FALLBACK,
        reasoningEffort
      )
    : [ReasoningEffort.None];
  return {
    supportedReasoningEfforts,
    defaultReasoningEffort: getSupportedCustomModelDefaultEffort(
      reasoningEffort,
      supportedReasoningEfforts
    ),
  };
}

export function getCustomModelReasoningMetadata(
  options: CustomModelReasoningOptions
): CustomModelReasoningMetadata {
  const { provider, reasoningEffort: configured } = options;
  const metadata = resolveUncappedReasoningMetadata(options);
  const levels = metadata.supportedReasoningEfforts;
  const supported = new Set(
    levels.map((reasoningEffort) =>
      resolveCustomModelReasoningEffort({
        provider,
        reasoningEffort,
        supported: levels,
        configured,
      })
    )
  );
  return {
    supportedReasoningEfforts: ALL_REASONING_EFFORTS.filter((effort) =>
      supported.has(effort)
    ),
    defaultReasoningEffort: resolveCustomModelReasoningEffort({
      provider,
      reasoningEffort: metadata.defaultReasoningEffort,
      supported: levels,
      configured,
    }),
  };
}

/**
 * Compute the reasoning effort levels surfaced for a custom BYOK model.
 *
 * Resolution order:
 * 1. If `baseModelId` is configured, surface that builtin's registry-backed
 *    `supportedReasoningEfforts`.
 * 2. Otherwise, if `model` resolves to a known builtin, surface that builtin's
 *    registry-backed `supportedReasoningEfforts`. Fuzzy-only OpenAI reasoning
 *    identities exclude None/Off because the request cannot confirm support.
 * 3. If `reasoningEffort` is `undefined` or `None`, the model has not opted
 *    into reasoning -> return `[None]`.
 * 4. Otherwise (truly unknown custom endpoint) surface the conservative
 *    `[Off, Low, Medium, High]` list while preserving any explicitly
 *    configured ReasoningEffort enum value.
 *
 * Every level, and the default, then goes through
 * `resolveCustomModelReasoningEffort` for the model's `provider` and
 * configured `reasoningEffort`, so a generic Chat Completions model never
 * offers a level it would not send.
 *
 * Note: each provider request path applies its own additional validation on
 * the resolved effort (Chat Completions: logs + omits via
 * `resolveChatCompletionsReasoningRequestConfig`; Anthropic: drops thinking
 * config via `model.reasoningEffort.supported`; Responses API: relies on the
 * surfaced supported list; Gemini: registry-only). This helper is the single
 * source of truth for what gets *surfaced* in the UI / model switcher.
 */
export function getCustomModelSupportedEfforts(
  options: CustomModelReasoningOptions
): ReasoningEffort[] {
  return getCustomModelReasoningMetadata(options).supportedReasoningEfforts;
}

/**
 * The effort a request to `customModel` is sent at: its provider's ceiling
 * (`resolveCustomModelReasoningEffort`) stepped over the levels
 * `getCustomModelSupportedEfforts` reports for its identity, the same levels
 * the Chat Completions request is validated against.
 */
export function resolveCustomModelRequestEffort(
  customModel:
    | Pick<
        CustomModel,
        'provider' | 'reasoningEffort' | 'model' | 'baseModelId'
      >
    | null
    | undefined,
  reasoningEffort: ReasoningEffort
): ReasoningEffort {
  if (!customModel) return reasoningEffort;
  return resolveCustomModelReasoningEffort({
    provider: customModel.provider,
    reasoningEffort,
    supported: getCustomModelSupportedEfforts({
      reasoningEffort: customModel.reasoningEffort,
      model: customModel.model,
      baseModelId: customModel.baseModelId,
    }),
    configured: customModel.reasoningEffort,
  });
}

/**
 * Build a custom model ID from display name and index
 * Format: "custom:<displayName>-<index>"
 */
export function buildCustomModelId(
  displayName: string,
  index: number
): CustomModelID {
  return `custom:${sanitizeDisplayName(displayName)}-${index}`;
}

/** Keep each row and its once-derived name paired with its persisted index. */
export function getStableCustomModelEntries<T>(
  models: readonly T[],
  getDisplayName: (model: T) => string
): { model: T; displayName: string; index: number; stableIndex: number }[] {
  const seen = new Map<string, number>();
  return models.map((model, index) => {
    const displayName = getDisplayName(model);
    const key = sanitizeDisplayName(displayName);
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    return { model, displayName, index, stableIndex: count };
  });
}

/**
 * Compute stable per-display-name indices for an array of display names.
 * Unlike array positions, these indices only change when models with the
 * *same* display name are added/removed — not when unrelated models are
 * inserted elsewhere in the list.
 *
 * First occurrence of a name gets 0, second gets 1, etc.
 */
export function computeStableIndices(displayNames: string[]): number[] {
  return getStableCustomModelEntries(displayNames, (name) => name).map(
    ({ stableIndex }) => stableIndex
  );
}

/**
 * Parse a custom model ID to extract display name and index
 */
export function parseCustomModelId(
  fullId: string,
  models?: readonly Pick<CustomModel, 'id' | 'index' | 'displayName'>[]
): { displayName: string; index: number; isNewFormat: boolean } | null {
  if (!isCustomModelID(fullId)) return null;

  const withoutPrefix = fullId.slice('custom:'.length);

  const lastDashIndex = withoutPrefix.lastIndexOf('-');
  if (lastDashIndex > 0) {
    const potentialIndex = withoutPrefix.slice(lastDashIndex + 1);
    const index = parseInt(potentialIndex, 10);

    if (
      !Number.isNaN(index) &&
      index >= 0 &&
      potentialIndex === index.toString()
    ) {
      const displayName = withoutPrefix.slice(0, lastDashIndex);

      if (models) {
        const indexedModel = models[index];
        if (indexedModel !== undefined) {
          const expectedId = buildCustomModelId(
            indexedModel.displayName,
            index
          );
          if (expectedId === fullId) {
            return { displayName, index, isNewFormat: true };
          }
        }

        // The numeric suffix was out of bounds (or didn't match the expected
        // canonical form), but the full ID may still be a stored model's
        // canonical id — e.g. "custom:claude-opus-4-6-thinking-32000" where
        // "-32000" looks like an index but is actually part of the model name.
        // A direct id match means no migration is needed.
        const directMatch = models.find((m) => m.id === fullId);
        if (directMatch) {
          return {
            displayName: directMatch.displayName,
            index: directMatch.index,
            isNewFormat: true,
          };
        }
      } else {
        return { displayName, index, isNewFormat: true };
      }
    }
  }

  return { displayName: withoutPrefix, index: -1, isNewFormat: false };
}

/**
 * Display label for a model id whose definition is not on hand, recovered
 * from the id alone. Without the model catalog, a generated occurrence index
 * cannot be distinguished from a number in an explicit model id, so only the
 * `custom:` namespace is removed. Callers holding the definition should use
 * its display name instead.
 */
export function formatMissingModelLabel(modelId: string): string {
  const parsed = parseCustomModelId(modelId);
  if (!parsed) return modelId;
  if (parsed.isNewFormat) return modelId.slice('custom:'.length);
  return parsed.displayName || modelId;
}

const PROVIDER_CONTEXT = Symbol('custom-model-provider');
type ProviderContextModel = CustomModel & {
  [PROVIDER_CONTEXT]?: { ids: ReadonlySet<string>; derived: boolean };
};

/** Copies retain hidden provenance; JSON omits the enumerable context symbol. */
export function withCustomModelProviderContext(
  model: ProviderContextModel,
  ids: ReadonlySet<string>,
  derived = false
): CustomModel {
  if (ids.size === 0 && !model[PROVIDER_CONTEXT]) return model;
  const copy = { ...model };
  for (const symbol of Object.getOwnPropertySymbols(model)) {
    const descriptor = Object.getOwnPropertyDescriptor(model, symbol);
    if (descriptor?.enumerable === false)
      Object.defineProperty(copy, symbol, descriptor);
  }
  if (ids.size > 0) copy[PROVIDER_CONTEXT] = { ids, derived };
  else delete copy[PROVIDER_CONTEXT];
  return copy;
}

export function getCustomModelProviderId(id: string): string | undefined {
  return /^custom:([^/]+)\//.exec(id)?.[1];
}

/** A requested model id in the `custom:` namespace, which selection may omit. */
export function withCustomModelPrefix(id: string): string {
  return isCustomModelID(id) ? id : `${CUSTOM_MODEL_ID_PREFIX}${id}`;
}

/**
 * The id a selection names `model` by. A legacy row keeps its unprefixed id,
 * which {@link findCustomModel} never resolves; only its upstream-name id does.
 */
export function getCustomModelRequestId(
  model: Pick<CustomModel, 'id' | 'model'>
): string {
  return isCustomModelID(model.id)
    ? model.id
    : `${CUSTOM_MODEL_ID_PREFIX}${model.model}`;
}

/**
 * Whether a row was generated from an organization's `modelProviders`
 * declaration rather than authored in `customModels`. Such rows are named
 * only by their provider-scoped id, so a legacy `custom:<model>` id never
 * resolves to one: several providers can serve the same upstream name, and
 * matching it would pick one of them arbitrarily.
 */
export function isDerivedCustomModel(
  model: Pick<ProviderContextModel, 'id' | typeof PROVIDER_CONTEXT>
): boolean {
  return model[PROVIDER_CONTEXT]?.derived === true;
}

export function isReservedCustomModelId(
  modelId: string,
  models: readonly Pick<ProviderContextModel, 'id' | typeof PROVIDER_CONTEXT>[]
): boolean {
  const providerId = getCustomModelProviderId(modelId);
  return (
    providerId !== undefined &&
    models.some((m) => m[PROVIDER_CONTEXT]?.ids.has(providerId))
  );
}

/** A plan row is identified by its credential binding and base model, never its id spelling. */
export function findChatGptPlanModel(
  baseModelId: string,
  models: readonly CustomModel[],
  isSelectable: (modelId: string) => boolean
): CustomModel | undefined {
  return models.find(
    (model) =>
      model.credentialSource === CustomModelCredentialSource.ChatGptPlan &&
      model.baseModelId === baseModelId &&
      isSelectable(model.id)
  );
}

const BEDROCK_REGION_PREFIXES = ['us', 'eu', 'apac', 'in', 'global'] as const;
type BedrockRegionPrefix = (typeof BEDROCK_REGION_PREFIXES)[number];

function detectBedrockRegionPrefix(
  modelId: string
): BedrockRegionPrefix | null {
  for (const prefix of BEDROCK_REGION_PREFIXES) {
    if (modelId.startsWith(`${prefix}.`)) return prefix;
  }
  return null;
}

/** A Bedrock model ID without its cross-region inference profile prefix. */
function stripBedrockRegionPrefix(modelId: string): string {
  const prefix = detectBedrockRegionPrefix(modelId);
  return prefix === null ? modelId : modelId.slice(prefix.length + 1);
}

/**
 * `name` without its cross-region prefix when the rest is a name Bedrock
 * serves a registry model under; any other name is kept whole, so `us.` in
 * front of an ordinary deployment name confirms nothing.
 */
function stripServedBedrockRegionPrefix(name: string): string {
  const unprefixed = stripBedrockRegionPrefix(name);
  return unprefixed !== name &&
    BEDROCK_MODEL_API_PROVIDERS.some(
      (apiProvider) =>
        listModelIdsForApiProviderModelId(apiProvider, unprefixed).length > 0
    )
    ? unprefixed
    : name;
}

// Only a system inference profile names its model in the ARN; an application
// inference profile's resource is an opaque id.
const BEDROCK_SYSTEM_INFERENCE_PROFILE_ARN =
  /^arn:aws[a-z-]*:bedrock:[^:]*:[^:]*:inference-profile\/(.+)$/;

/**
 * Whether the row's `extraArgs` name a model other than its own: they merge
 * over the request body, so the provider runs that model instead.
 */
function overridesRequestModel({
  model,
  extraArgs,
}: LatestModelAliasCustomModel): boolean {
  return (
    extraArgs !== undefined &&
    Object.hasOwn(extraArgs, 'model') &&
    extraArgs.model !== model
  );
}

const SNAPSHOT_DATE_SUFFIX = /-(\d{4}-\d{2}-\d{2}|\d{8})$/;

/**
 * The registry model an upstream model name confirms a custom row runs: its
 * exact registry id, or a name an API provider or connected account serves
 * it under, in any case and with or without a snapshot date. Bedrock names
 * count with or without a cross-region prefix, which the registry leaves off,
 * and as a system inference profile ARN. A fuzzy match is only good enough to
 * infer capabilities, so it confirms nothing.
 */
export function resolveModelIdForCustomModelName(
  name: string
): ModelID | undefined {
  const trimmed = name.trim();
  const lowered = trimmed.toLowerCase();
  const unprefixed = stripServedBedrockRegionPrefix(
    BEDROCK_SYSTEM_INFERENCE_PROFILE_ARN.exec(lowered)?.[1] ?? lowered
  );
  // A public launch id can itself end in a date, so the whole name goes first.
  for (const candidate of [
    trimmed,
    unprefixed,
    unprefixed.replace(SNAPSHOT_DATE_SUFFIX, ''),
  ]) {
    const modelId =
      resolveConfirmedCustomModelCapabilityId({ model: candidate }) ??
      resolveModelIdForProviderModelName(candidate);
    if (modelId !== undefined) return modelId;
  }
  return undefined;
}

/**
 * The registry model a custom row is confirmed to run: an explicit
 * `baseModelId`, else the one its upstream name confirms (see
 * {@link resolveModelIdForCustomModelName}).
 */
function resolveCustomModelRunsModelId(
  model: LatestModelAliasCustomModel
): ModelID | undefined {
  if (overridesRequestModel(model)) return undefined;
  return (
    resolveConfirmedCustomModelCapabilityId(model) ??
    resolveModelIdForCustomModelName(model.model)
  );
}

/**
 * Find a custom model by ID from the provided models array.
 * Supports both new format (custom:<displayName>-<index>) and legacy format (custom:<modelName>).
 */
export function findCustomModel<T extends CustomModelLookupRow>(
  modelId: string,
  models: readonly T[]
): T | null {
  if (!isCustomModelID(modelId)) return null;
  if (!Array.isArray(models) || models.length === 0) return null;

  const parsed = parseCustomModelId(modelId, models);
  const syntacticParsed = parseCustomModelId(modelId);
  if (!parsed) return null;

  if (parsed.isNewFormat && parsed.index >= 0) {
    if (parsed.index < models.length) {
      const model = models[parsed.index];
      if (model && model.id === modelId) {
        return model;
      }
    }
    // Index-based lookup failed (models may have been reordered by settings
    // hierarchy merging). Fall through to linear scan by id.
  }

  // Match by model.id (the canonical custom model ID)
  const matchById = models.find((m) => m.id === modelId);
  if (matchById) {
    return matchById;
  }
  if (isReservedCustomModelId(modelId, models)) return null;

  if (syntacticParsed?.isNewFormat) {
    const matchByLegacyPositionId = models.find(
      (m) =>
        m.id.startsWith(`custom:${sanitizeDisplayName(m.displayName)}-`) &&
        buildCustomModelId(m.displayName, m.index) === modelId
    );
    if (matchByLegacyPositionId) {
      return matchByLegacyPositionId;
    }

    const displayNameMatches = models.filter(
      (m) => sanitizeDisplayName(m.displayName) === syntacticParsed.displayName
    );
    const [displayNameMatch] = displayNameMatches;
    if (
      displayNameMatches.length === 1 &&
      displayNameMatch !== undefined &&
      displayNameMatch.id.startsWith(`custom:${syntacticParsed.displayName}-`)
    ) {
      return displayNameMatch;
    }
  }

  // Legacy format: match by model name
  const rawModel = modelId.slice('custom:'.length);
  return (
    models.find((m) => !isDerivedCustomModel(m) && m.model === rawModel) ?? null
  );
}

/**
 * Whether `model` is the row its {@link getCustomModelRequestId} runs among
 * `models`, as {@link findCustomModel} resolves that id. A legacy row loses
 * its id to an earlier row with the same upstream name, or to a row whose
 * display name the id's numeric suffix makes it look like.
 */
export function isCustomModelRequestIdTarget<T extends CustomModelLookupRow>(
  model: T,
  models: readonly T[]
): boolean {
  return findCustomModel(getCustomModelRequestId(model), models) === model;
}

/**
 * The custom row that runs a latest-model alias candidate when its Factory
 * model cannot: a connected account first, whose identity Factory set, then a
 * row with its own credentials, each in settings order. Identity must be
 * confirmed (see {@link resolveCustomModelRunsModelId}) because this picks the
 * model that runs; a fuzzy name match is only good enough to infer
 * capabilities. `isSelectable` receives only a row that its
 * {@link getCustomModelRequestId} runs, so it can judge that row directly.
 */
export function findLatestModelAliasCustomModel<
  T extends LatestModelAliasCustomModel,
>(
  baseModelId: ModelID,
  models: readonly T[],
  isSelectable: (model: T) => boolean
): T | undefined {
  const runsCandidate = (model: T) =>
    resolveCustomModelRunsModelId(model) === baseModelId &&
    isCustomModelRequestIdTarget(model, models) &&
    isSelectable(model);
  return (
    models.find(
      (model) => model.credentialSource !== undefined && runsCandidate(model)
    ) ?? models.find(runsCandidate)
  );
}

/**
 * The id a model catalog lists `model` by: its
 * {@link getCustomModelRequestId} while that id still runs it among
 * `models`, so picking a legacy row runs it, else its stored id.
 */
export function getCustomModelCatalogId<T extends CustomModelLookupRow>(
  model: T,
  models: readonly T[]
): string {
  // A prefixed id is its own request id, so only a legacy row needs the scan.
  if (isCustomModelID(model.id)) return model.id;
  return isCustomModelRequestIdTarget(model, models)
    ? getCustomModelRequestId(model)
    : model.id;
}

/**
 * Lookup that binds the organization's Auto Model candidate overrides to its
 * own custom models: only the exact id of a model the organization alone
 * defines resolves. Once the organization deletes a model, neither a
 * workspace or local model reusing the id nor a sibling reached through a
 * legacy alias (as {@link findCustomModel} would) takes over its override.
 * `getOrganizationModelIds` is read on first use.
 */
export function createOrganizationCustomModelLookup<T extends { id: string }>(
  customModels: readonly T[],
  getOrganizationModelIds: () => ReadonlySet<string>
): (modelId: string) => T | undefined {
  let organizationModelIds: ReadonlySet<string> | undefined;
  return (modelId) => {
    organizationModelIds ??= getOrganizationModelIds();
    return organizationModelIds.has(modelId)
      ? customModels.find((model) => model.id === modelId)
      : undefined;
  };
}

/**
 * The model ID that drives behavior for a selection: capability lookups,
 * prompts, tool formats, transcript dialect, and Script eligibility. Built-in
 * IDs are returned unchanged. A custom model resolves to its explicit
 * `baseModelId`, else the closest built-in to its upstream `model`; an
 * unknown or unresolvable custom ID is returned as-is so callers keep their
 * generic behavior. Do not use this for billing, provider routing, or
 * credential decisions: those stay keyed on the custom identity.
 */
export function resolveEffectiveModelId(
  modelId: string,
  customModels: readonly CustomModel[]
): string {
  if (!isCustomModelID(modelId)) return modelId;
  return (
    resolveCustomModelBuiltInId(findCustomModel(modelId, customModels)) ??
    modelId
  );
}

/**
 * Whether a selection is, or behaves like, a model recommended for Mission
 * orchestration.
 */
export function isMissionOrchestratorRecommendedModel(
  modelId: string,
  customModels: readonly CustomModel[]
): boolean {
  return MISSION_ORCHESTRATOR_RECOMMENDED_MODELS.includes(
    resolveEffectiveModelId(modelId, customModels)
  );
}

/**
 * Decide whether a configured model can run against a machine's resolved
 * custom-model list. Only BYOK `custom:*` ids are checked: their definitions
 * live in machine settings, so the process holding that list is the only one
 * that can rule on existence. Built-in ids pass through untouched — registry
 * membership and entitlement are other layers' calls, and second-guessing
 * them here would drop valid models.
 *
 * A missing custom model yields `{ model: undefined }` plus a fallback notice
 * so the caller can substitute its default model instead of failing at send
 * time with "Custom model configuration is unavailable".
 */
export function resolveCustomModelOrFallback(
  model: string | undefined,
  customModels: CustomModel[]
): { model?: string; modelFallback?: ModelFallback } {
  if (!model || !isCustomModelID(model)) {
    return { model };
  }
  if (findCustomModel(model, customModels)) {
    return { model };
  }
  return {
    model: undefined,
    modelFallback: {
      requestedModel: model,
      reason: 'custom_model_not_configured',
    },
  };
}

/**
 * Drops the credential fields a settings origin may not supply: the
 * executable `apiKeyHelper` and Bedrock `awsAuthRefresh` /
 * `awsCredentialExport` hooks, and `credentialSource`, which spends a
 * Factory-managed credential such as the user's ChatGPT plan. Static
 * API keys, AWS profiles, bearer credentials, and every other field are
 * preserved. `strippedFields` names what was removed so callers can report
 * the decision without echoing command text; when it is empty the input model
 * is returned as-is.
 */
export function stripExecutableCredentialCommands(
  model: CustomModel,
  retain: {
    apiKeyHelper: boolean;
    bedrockHooks: boolean;
    credentialSource: boolean;
  }
): { model: CustomModel; strippedFields: string[] } {
  const strippedFields: string[] = [];
  let sanitized = model;
  if (!retain.apiKeyHelper && sanitized.apiKeyHelper !== undefined) {
    const { apiKeyHelper: _apiKeyHelper, ...withoutHelper } = sanitized;
    sanitized = withoutHelper;
    strippedFields.push('apiKeyHelper');
  }
  if (!retain.credentialSource && sanitized.credentialSource !== undefined) {
    const { credentialSource: _credentialSource, ...withoutSource } = sanitized;
    sanitized = withoutSource;
    strippedFields.push('credentialSource');
  }
  if (!retain.bedrockHooks && sanitized.bedrock) {
    const { awsAuthRefresh, awsCredentialExport, ...bedrock } =
      sanitized.bedrock;
    if (awsAuthRefresh !== undefined) strippedFields.push('awsAuthRefresh');
    if (awsCredentialExport !== undefined) {
      strippedFields.push('awsCredentialExport');
    }
    if (awsAuthRefresh !== undefined || awsCredentialExport !== undefined) {
      sanitized = { ...sanitized, bedrock };
    }
  }
  return { model: sanitized, strippedFields };
}

/**
 * Returns true when the host should defer SDK client construction to
 * droid-core's Bedrock branch instead of building its own
 * `Anthropic` / `OpenAI` SDK client. The Bedrock streaming path
 * constructs an `AnthropicBedrock` client inside `bedrock/anthropic.ts`
 * and caches it on the shared `llmClientsRef.bedrock` slot, so the
 * host's `llmClientsRef.anthropic` / `.openai` are not consulted for
 * those turns.
 */
export function isBedrockCustomModel(
  customModel: Pick<CustomModel, 'bedrock'> | null | undefined
): boolean {
  return !!customModel?.bedrock;
}

/**
 * Whether a custom model setting value is filled in per session through
 * `${sessionId}`. Historical settings keep non-string header values, so any
 * value is accepted.
 */
export function hasSessionIdPlaceholder(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.includes(CUSTOM_MODEL_SESSION_ID_PLACEHOLDER)
  );
}

/**
 * Returns true when the custom model is routed over the AWS Bedrock
 * **Converse** API (native Converse schema) rather than the
 * Anthropic-on-Bedrock path. Both share the same `bedrock` credential
 * block; the discriminator is the `bedrock-converse` provider.
 *
 * Note: {@link isBedrockCustomModel} still returns true for Converse
 * models — it gates SDK-client deferral and the synthetic usage URL,
 * which apply to every Bedrock-routed custom model regardless of dialect.
 */
export function isConverseBedrockCustomModel(
  customModel: CustomModel | null | undefined
): boolean {
  return (
    customModel?.provider === ModelProvider.BEDROCK_CONVERSE &&
    !!customModel?.bedrock
  );
}

/**
 * Returns true when an OpenAI custom model should use Bedrock Mantle instead of direct HTTP.
 */
export function isOpenAIBedrockCustomModel(
  customModel: Pick<CustomModel, 'provider' | 'bedrock'> | null | undefined
): boolean {
  return (
    customModel?.provider === ModelProvider.OPENAI && !!customModel?.bedrock
  );
}

// `expires_on` (epoch seconds) lets the helper cache the token for its real
// lifetime instead of re-running the slow CLI on every TTL.
const AZURE_ENTRA_TOKEN_COMMAND =
  'az account get-access-token --scope https://ai.azure.com/.default --query "[accessToken,expires_on]" --output tsv';

/** True when a custom model's credential is an Entra ID token from the Azure CLI. */
export function isAzureEntraCustomModel(
  customModel: Pick<CustomModel, 'azure'> | null | undefined
): boolean {
  return customModel?.azure?.authMethod === CustomModelAzureAuthMethod.EntraId;
}

/** The Foundry endpoint an `azure` block targets: the resource's host, else its endpoint. */
export function getAzureCustomModelEndpoint(
  azure: Pick<NonNullable<CustomModel['azure']>, 'resource' | 'endpoint'>
): string | undefined {
  return azure.resource
    ? `https://${azure.resource}.services.ai.azure.com`
    : azure.endpoint;
}

/**
 * The route an `azure` block sends `provider` requests to, or undefined when
 * the destination is not an Azure AI host or cannot serve the provider
 * (`/anthropic` exists only on `*.services.ai.azure.com`).
 */
function getAzureCustomModelBaseUrl(
  azure: NonNullable<CustomModel['azure']>,
  provider: CustomModel['provider'] | undefined
): string | undefined {
  const endpoint = getAzureCustomModelEndpoint(azure);
  if (!endpoint || !isAzureAiEndpointUrl(endpoint)) return undefined;
  const { origin, hostname } = new URL(endpoint);
  const anthropic = provider === ModelProvider.ANTHROPIC;
  if (anthropic && !hostname.endsWith('.services.ai.azure.com')) {
    return undefined;
  }
  return `${origin}${anthropic ? '/anthropic' : '/openai/v1'}`;
}

/**
 * Whether an `azure` row is shaped as {@link resolveAzureCustomModel} accepts,
 * whatever its endpoint value: a provider Azure serves, no `bedrock` block, a
 * resource or an endpoint but not both, and a well-formed Entra tenant.
 * Persisted rows are read without the authoring refinements, and settings
 * schemas reject such a tenant, but rows can be built elsewhere.
 */
export function hasAzureCustomModelShape(
  customModel: Pick<CustomModel, 'provider' | 'azure' | 'bedrock'>
): boolean {
  const { azure } = customModel;
  if (!azure) return false;
  const tenantId = isAzureEntraCustomModel(customModel)
    ? azure.tenantId
    : undefined;
  return (
    AZURE_CUSTOM_MODEL_PROVIDERS.includes(customModel.provider) &&
    !customModel.bedrock &&
    (azure.resource === undefined || azure.endpoint === undefined) &&
    (!tenantId || AZURE_TENANT_ID_PATTERN.test(tenantId))
  );
}

/**
 * Resolves an `azure` custom model into the plain HTTP model the Anthropic,
 * Responses and Chat Completions paths already send: the route derived from
 * the resource or endpoint and, for Entra ID, a built-in Azure CLI token
 * helper sent as a bearer token. Returns undefined when the destination is not
 * an Azure AI host or cannot serve the provider (`/anthropic` exists only on
 * `*.services.ai.azure.com`). Other models are returned unchanged.
 */
export function resolveAzureCustomModel<
  T extends Pick<CustomModel, 'provider' | 'azure' | 'bedrock'>,
>(customModel: T): T | undefined {
  const { azure } = customModel;
  if (!azure) return customModel;
  if (!hasAzureCustomModelShape(customModel)) return undefined;
  const baseUrl = getAzureCustomModelBaseUrl(azure, customModel.provider);
  if (!baseUrl) return undefined;
  const anthropic = customModel.provider === ModelProvider.ANTHROPIC;
  const resolved = { ...customModel, baseUrl };
  if (!isAzureEntraCustomModel(customModel)) return resolved;
  return {
    ...resolved,
    apiKeyHelper: azure.tenantId
      ? `${AZURE_ENTRA_TOKEN_COMMAND} --tenant ${azure.tenantId}`
      : AZURE_ENTRA_TOKEN_COMMAND,
    ...(anthropic ? { authMode: CustomModelAuthMode.Bearer } : {}),
  };
}

// Older clients send the whole `apiKeyHelper` stdout as the token, so the
// fallback asks the Azure CLI for the token alone.
const AZURE_ENTRA_FALLBACK_TOKEN_COMMAND =
  'az account get-access-token --scope https://ai.azure.com/.default --query accessToken --output tsv';

const AZURE_ENDPOINT_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

type AzureFallbackModel = Pick<
  CustomModel,
  'provider' | 'azure' | 'bedrock' | 'baseUrl' | 'apiKeyHelper' | 'authMode'
>;

function isAzureFallbackTokenCommand(command: unknown): boolean {
  return (
    typeof command === 'string' &&
    (command === AZURE_ENTRA_FALLBACK_TOKEN_COMMAND ||
      command.startsWith(`${AZURE_ENTRA_FALLBACK_TOKEN_COMMAND} --tenant `))
  );
}

/**
 * The plain fields a client without `azure` support needs to reach the
 * deployment an `azure` block describes, or undefined when the block names no
 * usable destination.
 */
function getAzureCustomModelFallbackFields(
  model: AzureFallbackModel
): Pick<CustomModel, 'baseUrl' | 'apiKeyHelper' | 'authMode'> | undefined {
  const { azure } = model;
  if (!azure) return undefined;
  const anthropic = model.provider === ModelProvider.ANTHROPIC;
  // Unexpanded here; the client that reads the row expands it.
  const endpointReference =
    azure.resource === undefined &&
    azure.endpoint !== undefined &&
    AZURE_ENDPOINT_REFERENCE.test(azure.endpoint) &&
    AZURE_CUSTOM_MODEL_PROVIDERS.includes(model.provider) &&
    !model.bedrock;
  const baseUrl = endpointReference
    ? `${azure.endpoint}${anthropic ? '/anthropic' : '/openai/v1'}`
    : resolveAzureCustomModel(model)?.baseUrl;
  if (!baseUrl) return undefined;
  if (!isAzureEntraCustomModel(model)) return { baseUrl };
  if (azure.tenantId && !AZURE_TENANT_ID_PATTERN.test(azure.tenantId)) {
    return undefined;
  }
  return {
    baseUrl,
    apiKeyHelper: azure.tenantId
      ? `${AZURE_ENTRA_FALLBACK_TOKEN_COMMAND} --tenant ${azure.tenantId}`
      : AZURE_ENTRA_FALLBACK_TOKEN_COMMAND,
    ...(anthropic ? { authMode: CustomModelAuthMode.Bearer } : {}),
  };
}

/**
 * Adds the plain fields an older client reads in place of the `azure` block
 * it strips, so a saved Azure row still parses and reaches the same
 * deployment. Every writer of `azure` rows calls this; clients that read the
 * block resolve from it and ignore these fields.
 */
export function withAzureCustomModelFallback<T extends AzureFallbackModel>(
  model: T
): T {
  if (!model.azure) return model;
  const saved = { ...model };
  if (isAzureFallbackTokenCommand(saved.apiKeyHelper)) {
    delete saved.apiKeyHelper;
  }
  return { ...saved, ...getAzureCustomModelFallbackFields(model) };
}

/** Removes the fields {@link withAzureCustomModelFallback} derives, for editing. */
export function omitAzureCustomModelFallback(
  model: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const { azure } = model;
  if (typeof azure !== 'object' || azure === null) return { ...model };
  const editable: Record<string, unknown> = { ...model };
  delete editable.baseUrl;
  if (isAzureFallbackTokenCommand(editable.apiKeyHelper)) {
    delete editable.apiKeyHelper;
    if (
      editable.authMode === CustomModelAuthMode.Bearer &&
      'authMethod' in azure &&
      azure.authMethod === CustomModelAzureAuthMethod.EntraId
    ) {
      delete editable.authMode;
    }
  }
  return editable;
}
/**
 * Type guard: true when `customModel` is reachable over plain HTTP and
 * the regular Anthropic / OpenAI SDK client paths can be used directly.
 * Internal helper for {@link getRequiredHttpCustomModel}.
 */
function isHttpCustomModel(
  customModel: CustomModel | null | undefined
): customModel is HttpCustomModel {
  return (
    !!customModel &&
    !customModel.bedrock &&
    typeof customModel.baseUrl === 'string'
  );
}

/**
 * Resolves the {@link HttpCustomModel} subset of `customModel` for code
 * paths that need direct HTTP transport. Returns `null` for Bedrock-routed
 * custom models (they should be sent through the dedicated Bedrock branch
 * instead). Throws when a non-Bedrock custom model is missing `baseUrl`,
 * which would otherwise produce confusing downstream errors.
 */
export function getRequiredHttpCustomModel(
  customModel: CustomModel | null | undefined
): HttpCustomModel | null {
  if (!customModel) return null;
  if (isHttpCustomModel(customModel)) return customModel;
  if (customModel.bedrock) return null;
  throw new MetaError('Custom model is missing baseUrl', {
    modelId: customModel.id,
  });
}

/**
 * The synchronously knowable part of the AWS region chain (config value and
 * env vars). Returns `undefined` instead of a default so policy code can
 * fail closed (see `getCustomModelPolicyBaseUrl`).
 */
function resolveSyncBedrockRegion(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>
): string | undefined {
  return (
    bedrock.awsRegion ||
    environment.AWS_REGION ||
    environment.AWS_DEFAULT_REGION ||
    undefined
  );
}

/**
 * Sync region chain for URL building when the caller has not already
 * resolved a region. The request path (droid-core `resolveBedrockClientConfig`)
 * never relies on this default: it resolves the full AWS chain (including the
 * profile region) and passes the result in via the `region` parameter.
 */
function resolveBedrockCustomModelRegion(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined> = {}
): string {
  return (
    resolveSyncBedrockRegion(bedrock, environment) || LLM_BEDROCK_DEFAULT_REGION
  );
}

/**
 * Explicit endpoint override shared by URL building and policy derivation,
 * so both surfaces agree on when the regional URL template applies.
 */
function getBedrockExplicitBaseUrl({
  bedrock,
  provider,
  environment,
}: {
  bedrock: CustomModelBedrockConfig;
  provider: ModelProvider | undefined;
  environment: Record<string, string | undefined>;
}): string | undefined {
  if (provider === ModelProvider.OPENAI) {
    return bedrock.bedrockBaseUrl || undefined;
  }
  return (
    bedrock.bedrockBaseUrl ||
    environment.BEDROCK_RUNTIME_BASE_URL ||
    environment.ANTHROPIC_BEDROCK_BASE_URL ||
    undefined
  );
}

function inferBedrockRegionPrefix(
  awsRegion: string
): BedrockRegionPrefix | null {
  if (awsRegion.startsWith('us-')) return 'us';
  if (awsRegion.startsWith('eu-')) return 'eu';
  // Mumbai and Hyderabad have India-only profiles; `apac` would let requests
  // leave India.
  if (awsRegion.startsWith('ap-south-')) return 'in';
  if (awsRegion.startsWith('ap-')) return 'apac';
  return null;
}

/**
 * Adds a Bedrock cross-region inference profile prefix to bare model IDs
 * when the active AWS region maps cleanly to one.
 *
 * Returns the model ID unchanged when:
 *  - it is an inference profile ARN (starts with `arn:`)
 *  - it already has an explicit `us.` / `eu.` / `apac.` / `in.` / `global.` prefix
 *  - the region cannot be mapped to a known prefix (e.g. unknown gov-cloud)
 *  - the model ID is not an `anthropic.`, `openai.`, or US-routed Runtime-pinned
 *    Bedrock OpenAI model (such as `amazon.ergo-1.0`)
 */
export function applyBedrockCrossRegionPrefix(
  modelId: string,
  awsRegion: string
): string {
  if (modelId.startsWith('arn:')) return modelId;
  const targetPrefix = inferBedrockRegionPrefix(awsRegion);
  if (!targetPrefix) return modelId;

  if (detectBedrockRegionPrefix(modelId)) return modelId;

  const builtInId = resolveCustomModelBuiltInId({ model: modelId });
  if (
    builtInId !== undefined &&
    getModelRegistryEntry(builtInId)?.bedrockOpenAIEndpoint === 'runtime'
  ) {
    // Models pinned to Bedrock Runtime (`bedrockOpenAIEndpoint: 'runtime'`, e.g.
    // Amazon Ergo 1.0) publish only `us.` and `global.` profiles; do not fabricate
    // unsupported regional prefixes or silently opt non-US regions into Global.
    return targetPrefix === 'us' ? `us.${modelId}` : modelId;
  }

  if (modelId.startsWith('anthropic.') || modelId.startsWith('openai.')) {
    return `${targetPrefix}.${modelId}`;
  }
  return modelId;
}

const BEDROCK_MANTLE_HOST_PATTERN = /^bedrock-mantle\.[a-z0-9-]+\.api\.aws$/;

/** Identifies the AWS Mantle host, not customer proxies or Runtime endpoints. */
export function isBedrockMantleUrl(baseURL: string): boolean {
  return (
    URL.canParse(baseURL) &&
    BEDROCK_MANTLE_HOST_PATTERN.test(new URL(baseURL).hostname)
  );
}

/**
 * Builds the Bedrock Runtime OpenAI Responses base URL, honoring explicit endpoint overrides.
 * `region` short-circuits the sync chain when the caller has already resolved
 * the region through the full async chain (env vars + AWS profile config).
 */
export function buildBedrockOpenAIBaseUrl(
  bedrock: CustomModelBedrockConfig,
  environment?: Record<string, string | undefined>,
  region?: string
): string {
  const resolvedRegion =
    region ?? resolveBedrockCustomModelRegion(bedrock, environment);
  return (
    getBedrockExplicitBaseUrl({
      bedrock,
      provider: ModelProvider.OPENAI,
      environment: environment ?? {},
    }) || `https://bedrock-runtime.${resolvedRegion}.amazonaws.com/openai/v1`
  );
}

type BuildBedrockCustomModelBaseUrlParams = {
  bedrock: CustomModelBedrockConfig;
  provider?: ModelProvider | undefined;
  environment?: Record<string, string | undefined> | undefined;
  region?: string | undefined;
};

export function buildBedrockCustomModelBaseUrl({
  bedrock,
  provider,
  environment = {},
  region,
}: BuildBedrockCustomModelBaseUrlParams): string {
  if (provider === ModelProvider.OPENAI) {
    return buildBedrockOpenAIBaseUrl(bedrock, environment, region);
  }
  const resolvedRegion =
    region ?? resolveBedrockCustomModelRegion(bedrock, environment);
  return (
    getBedrockExplicitBaseUrl({ bedrock, provider, environment }) ||
    `https://bedrock-runtime.${resolvedRegion}.amazonaws.com`
  );
}

function parsePolicyUrl(value: string): URL | null {
  if (!URL.canParse(value)) return null;
  return new URL(value);
}

function stripTrailingSlash(pathname: string): string {
  if (pathname === '/') return pathname;
  return pathname.replace(/\/+$/, '');
}

// A region label (us-east-1, us-gov-west-1, cn-north-1, us-iso-east-1). Not
// `[a-z0-9-]+`: that would also accept `bedrock-x.s3.amazonaws.com`, a bucket
// anyone can register.
const AWS_REGION_LABEL = '[a-z]{2,6}(?:-[a-z]+)+-\\d+';

const AWS_BEDROCK_HOST_PATTERNS = [
  // bedrock-runtime(-fips), bedrock, bedrock-mantle... in a commercial,
  // GovCloud, China or European Sovereign Cloud region, including the
  // dual-stack `api.aws` domain.
  new RegExp(
    `^bedrock(?:-[a-z]+)*\\.${AWS_REGION_LABEL}\\.(?:amazonaws\\.com(?:\\.cn)?|amazonaws\\.eu|api\\.aws)$`
  ),
  // Interface VPC endpoints (optionally pinned to an availability zone).
  new RegExp(
    `^vpce-[a-z0-9-]+\\.bedrock(?:-[a-z]+)*\\.${AWS_REGION_LABEL}\\.vpce\\.amazonaws\\.(?:com(?:\\.cn)?|eu)$`
  ),
];

/**
 * True when `url` names an AWS Bedrock endpoint. Matches Bedrock service hosts
 * only, not every `*.amazonaws.com` host: an API Gateway or similar endpoint
 * under that suffix can be owned by anyone, so credentials sent to it would
 * leave the customer's AWS account.
 */
export function isAwsBedrockEndpointUrl(url: string): boolean {
  const parsed = parsePolicyUrl(url);
  if (!parsed || parsed.protocol !== 'https:') return false;
  const hostname = parsed.hostname.toLowerCase();
  return AWS_BEDROCK_HOST_PATTERNS.some((pattern) => pattern.test(hostname));
}

export function isCustomModelBaseUrlAllowed(
  customBaseUrl: string,
  allowedBaseUrls: string[]
): boolean {
  const customUrl = parsePolicyUrl(customBaseUrl);
  if (!customUrl) return false;
  const customPath = stripTrailingSlash(customUrl.pathname);

  return allowedBaseUrls.some((allowedBaseUrl) => {
    const allowedUrl = parsePolicyUrl(allowedBaseUrl);
    if (!allowedUrl) return false;
    if (customUrl.origin !== allowedUrl.origin) return false;

    const allowedPath = stripTrailingSlash(allowedUrl.pathname);
    return (
      allowedPath === '/' ||
      customPath === allowedPath ||
      customPath.startsWith(`${allowedPath}/`)
    );
  });
}

/**
 * True when `url` is a public BYOK provider API: an entry of
 * `KNOWN_BYOK_PROVIDER_BASE_URLS` or an Azure OpenAI / AI Foundry resource
 * host, whose per-tenant subdomains a fixed list cannot name.
 */
export function isKnownByokProviderEndpointUrl(url: string): boolean {
  return (
    isCustomModelBaseUrlAllowed(url, KNOWN_BYOK_PROVIDER_BASE_URLS) ||
    isAzureAiEndpointUrl(url)
  );
}

const ZAI_API_HOSTS: ReadonlySet<string> = new Set([
  'api.z.ai',
  'open.bigmodel.cn',
]);
const FIREWORKS_API_HOST = 'api.fireworks.ai';

/**
 * Hosts of public chat APIs and cloud gateways that may reject request fields
 * they don't know, so they get no `clear_thinking` switch. Matched on hostname
 * alone and kept apart from `KNOWN_BYOK_PROVIDER_BASE_URLS`, which decides
 * where a credential may go, not which request fields a server reads.
 */
const STRICT_CHAT_API_HOSTS: ReadonlySet<string> = new Set([
  'api.anthropic.com',
  'api.openai.com',
  'generativelanguage.googleapis.com',
  'api.x.ai',
  'api.together.xyz',
  'api.together.ai',
  'openrouter.ai',
  'api.groq.com',
  'api.deepseek.com',
  'api.moonshot.ai',
  'api.moonshot.cn',
  'api.kimi.com',
  'api.minimax.io',
  'api.minimaxi.com',
  'api.minimax.cn',
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'api.cerebras.ai',
  'inference.baseten.co',
  'api.perplexity.ai',
  'api.cohere.ai',
  'api.cohere.com',
  'router.huggingface.co',
  'ai-gateway.vercel.sh',
  'api.tokenfactory.nebius.com',
  'api.sambanova.ai',
  'api.novita.ai',
  'api.deepinfra.com',
  'ollama.com',
  'integrate.api.nvidia.com',
]);
const STRICT_CHAT_API_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)mistral\.ai$/,
  /(?:^|\.)aiplatform\.googleapis\.com$/,
  /\.(?:services\.ai|openai|cognitiveservices)\.azure\.com$/,
  /(?:^|\.)(?:cloud\.databricks\.com|gcp\.databricks\.com|azuredatabricks\.net)$/,
  /(?:^|\.)bedrock(?:-[a-z]+)*\.[a-z0-9-]+\.(?:vpce\.)?(?:amazonaws\.com(?:\.cn)?|amazonaws\.eu|api\.aws)$/,
];

/**
 * Request fields that keep replayed reasoning in the chat template of a
 * custom endpoint whose model reads `clear_thinking` (see
 * `ChatCompletionRequestConfig.templateClearsThinking`). Each server takes
 * the switch in its own field: Z.ai's `thinking`, Fireworks'
 * `reasoning_history`, and `chat_template_kwargs` for vLLM and SGLang
 * servers, which is what an endpoint outside the known public APIs usually
 * is. Other public APIs and cloud gateways may reject unknown fields, so they
 * get none.
 */
export function getCustomModelPreservedThinkingParams({
  baseUrl,
  requestConfig,
  reasoningEnabled,
}: {
  baseUrl: string;
  requestConfig: ChatCompletionRequestConfig | undefined;
  reasoningEnabled: boolean;
}): Record<string, unknown> {
  if (!requestConfig?.templateClearsThinking || !reasoningEnabled) return {};
  const url = parsePolicyUrl(baseUrl);
  if (!url) return {};
  const hostname = url.hostname.toLowerCase();
  if (ZAI_API_HOSTS.has(hostname)) {
    return { thinking: { type: 'enabled', clear_thinking: false } };
  }
  if (hostname === FIREWORKS_API_HOST) {
    return { reasoning_history: 'preserved' };
  }
  if (
    STRICT_CHAT_API_HOSTS.has(hostname) ||
    STRICT_CHAT_API_HOST_PATTERNS.some((pattern) => pattern.test(hostname))
  ) {
    return {};
  }
  return { chat_template_kwargs: { clear_thinking: false } };
}

/**
 * Returns the URL that policy code (organization `allowedBaseUrls`, usage
 * telemetry, debugging) should treat as the effective endpoint for a
 * custom model. Bedrock entries derive a synthetic provider-specific AWS URL
 * from their config so the same allowlist mechanism works for Bedrock and
 * HTTP BYOK endpoints alike. Azure AI Foundry entries not yet resolved to a
 * `baseUrl` derive the route their `azure` block resolves to.
 *
 * Returns `undefined` when no URL can be derived: legacy custom-model rows
 * missing `baseUrl`, and Bedrock entries whose region is not synchronously
 * knowable (no config value or env var). The latter fails CLOSED on purpose:
 * the request path may resolve a profile region from `~/.aws/config` that
 * this helper cannot see, so deriving a default-region URL here would let an
 * allowlist check pass for an endpoint the request never contacts. Callers
 * enforcing `allowedBaseUrls` treat `undefined` as not allowed.
 */
export function getCustomModelPolicyBaseUrl(
  customModel:
    | (Pick<CustomModel, 'baseUrl' | 'bedrock'> &
        Partial<Pick<CustomModel, 'provider' | 'azure'>>)
    | null
    | undefined,
  environment: Record<string, string | undefined> = {}
): string | undefined {
  if (!customModel) return undefined;
  if (customModel.azure && customModel.baseUrl === undefined) {
    return getAzureCustomModelBaseUrl(customModel.azure, customModel.provider);
  }
  const bedrock = customModel.bedrock;
  if (bedrock) {
    const explicitBaseUrl = getBedrockExplicitBaseUrl({
      bedrock,
      provider: customModel.provider,
      environment,
    });
    if (explicitBaseUrl) return explicitBaseUrl;
    const region = resolveSyncBedrockRegion(bedrock, environment);
    if (!region) return undefined;
    return buildBedrockCustomModelBaseUrl({
      bedrock,
      provider: customModel.provider,
      environment,
      region,
    });
  }
  return customModel.baseUrl;
}

/**
 * URL-shaped identifier emitted on telemetry / cost-usage records so the
 * same accounting pipeline can distinguish each provider. HTTP BYOK rows
 * use their `baseUrl`; Bedrock rows use a `bedrock://<region>/<modelId>`
 * pseudo-URL keyed by region + Bedrock model id for downstream grouping.
 */
export function getCustomModelUsageBaseUrl(customModel: CustomModel): string {
  if (customModel.bedrock) {
    return `bedrock://${customModel.bedrock.awsRegion ?? LLM_BEDROCK_DEFAULT_REGION}/${customModel.model}`;
  }
  return customModel.baseUrl ?? '';
}

/**
 * Whether `modelId` can still answer while Factory-managed inference is
 * blocked (for example, the org has no active subscription). A custom model
 * runs on the user's own key. Auto runs only when the org routes it entirely
 * to the user's own models (`managedInferenceUnentitled`, behind the
 * `free_org_auto_own_models` gate, or a fully BYOK Auto policy) and the user
 * has a usable custom model; otherwise Auto still needs managed inference.
 * Managed built-ins cannot run.
 */
export function canRunWithoutManagedInference({
  modelId,
  hasUsableCustomModel,
  autoUsesOwnModels,
}: {
  modelId: string | undefined;
  hasUsableCustomModel: boolean;
  autoUsesOwnModels: boolean;
}): boolean {
  if (modelId === undefined) return false;
  if (modelId === FACTORY_ROUTER_MODEL_ID) {
    return autoUsesOwnModels && hasUsableCustomModel;
  }
  return isCustomModelID(modelId);
}

/**
 * Credential-free endpoint label for metric dimensions. A BYOK `baseUrl` is
 * free-form and can carry userinfo, a path or a query that hold a gateway
 * token, so HTTP(S) rows reduce to their origin (`URL.origin` drops all
 * three). Bedrock rows keep their `bedrock://<region>/<modelId>` pseudo-URL,
 * which holds no credential. Returns undefined for an unparseable or
 * non-HTTP(S) URL rather than echoing it.
 */
export function getCustomModelTelemetryEndpoint(
  customModel: CustomModel | null | undefined
): string | undefined {
  if (!customModel) return undefined;
  if (customModel.bedrock) {
    return getCustomModelUsageBaseUrl(customModel);
  }
  const { baseUrl } = customModel;
  if (!baseUrl || !URL.canParse(baseUrl)) return undefined;
  const url = new URL(baseUrl);
  return url.protocol === 'http:' || url.protocol === 'https:'
    ? url.origin
    : undefined;
}
