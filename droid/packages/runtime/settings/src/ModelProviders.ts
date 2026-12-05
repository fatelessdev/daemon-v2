/**
 * `modelProviders` settings entries, turned into ordinary custom models.
 *
 * A provider is configured once and offers every registry model it can serve.
 * This module is the only place that reads provider entries: it runs on the
 * raw settings hierarchy, writes chat rows into `customModels` and non-chat
 * rows into executor-only per-type catalogs, then removes `modelProviders`.
 * Credential bindings stay private to this owner.
 */
import {
  EmbeddingModelId,
  EmbeddingModelProvider,
} from '@factory/common/api/embedding-models';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  IntegrationType,
  MODEL_PROVIDER_DEFAULT_MODEL_ALIASES,
} from '@factory/common/integrations';
import { CUSTOM_MODEL_OPENROUTER_BASE_URL } from '@factory/common/settings';
import {
  ApiProvider,
  ModelProvider,
  ReasoningEffort,
  type BuiltInModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import { ByokProviderType } from '@factory/droid-sdk-core/protocol/settings';
import { logWarnOnce } from '@factory/logging';
import { getFactoryApiConfig } from '@factory/utils/api';
import { getEmbeddingModel } from '@factory/utils/embedding-models';
import { assertNever } from '@factory/utils/errors';
import {
  getImageModel,
  getSelectableImageGenerationModelIds,
} from '@factory/utils/image-models';
import { isConnectedModelProvider } from '@factory/utils/integrations/modelProviders';
import {
  CLI_MODELS,
  getModel,
  isDefaultModelCandidate,
  PROVIDER_PUBLIC_BASE_URLS,
  resolveApiProviderModelId,
  resolveLatestModelAlias,
} from '@factory/utils/llm';
import {
  getConnectedModelProvider,
  getCustomModelProviderId as providerIdOf,
  findChatGptPlanModel,
  getAzureCustomModelEndpoint,
  getProviderModelIdentity,
  isProviderModelIncluded,
  listProviderOfferableModels,
  resolveAzureProviderApiProvider,
  resolveBedrockProviderApiProvider,
  resolveHttpProviderRoute,
  resolveOpenRouterRoute,
  withCustomModelProviderContext,
} from '@factory/utils/models';
import {
  getPolicyAllowedImageGenerationModelIds,
  isProviderBaseModelAllowed,
  validateModelAccess,
} from '@factory/utils/models/policy';
import { PROVIDER_ID_PATTERN } from '@factory/utils/settings';

import { getFlag } from '../../feature-flags/src';
import { mergeGeneral } from './mergeGeneral';
import {
  ModelProviderIdentitySchema,
  ProviderSchema,
  type ManagedByokProvider,
} from './schemas';
import {
  parseCustomModelsFromSettings,
  StoredCustomModelConfigurationSchema,
  toUnexpandedCustomModels,
  expandCustomModelEnvRefs,
  getCustomModelCredentialTrust,
  isObjectRecord,
} from './SettingsParsing';

import type { SettingsOrigin } from './enums';
import type {
  AuxiliaryModelCatalog,
  ConnectedModelProviderAvailableModels,
  ConnectedModelProviderEntry,
  ModelCatalogEntry,
} from './types';
import type { ImageModelId } from '@factory/common/api/image-models';
import type {
  CustomModel,
  CustomModelConfiguration,
  GeneralSettings,
  Settings,
} from '@factory/common/settings';
import type { EmbeddingModelConfig } from '@factory/utils/embedding-models';
import type { ImageModelConfig } from '@factory/utils/image-models';

type DerivedConfiguration = CustomModelConfiguration & {
  id: string;
  baseModelId: BuiltInModelID;
};

interface ProviderLevel {
  origin?: SettingsOrigin;
  settings: Settings;
  modelCatalog?: AuxiliaryModelCatalog;
}

/**
 * The provider entry each derived row came from, as read (credential
 * references unexpanded). Held beside the rows rather than on them so it never
 * reaches a schema, a catalog response or a settings write.
 */
const providerEntries = new WeakMap<object, Readonly<ManagedByokProvider>>();
const modelCredentials = new WeakMap<object, CustomModel>();
const CREDENTIAL_REGISTRY_ID = Symbol('credential-registry-id');
type ImageCredential = CustomModel & {
  [CREDENTIAL_REGISTRY_ID]?: ImageModelId;
};

const OPENAI_API_BASE_URL =
  PROVIDER_PUBLIC_BASE_URLS[ApiProvider.OPENAI][ModelProvider.OPENAI];

/** Supported non-chat models and route, keyed only by configured provider type. */
const PROVIDER_MODEL_TYPES: Partial<
  Record<
    ByokProviderType,
    {
      image: readonly ImageModelId[];
      embedding: readonly EmbeddingModelId[];
      wire: ModelProvider;
      baseUrl: string;
    }
  >
> = {
  [ByokProviderType.OpenAI]: {
    image: getSelectableImageGenerationModelIds().filter((id) =>
      getImageModel(id).apiProviders.includes(ApiProvider.OPENAI)
    ),
    embedding: Object.values(EmbeddingModelId).filter(
      (id) => getEmbeddingModel(id).provider === EmbeddingModelProvider.OpenAI
    ),
    wire: ModelProvider.OPENAI,
    baseUrl: OPENAI_API_BASE_URL,
  },
};

function deriveAuxiliaryCatalog(
  provider: Readonly<ManagedByokProvider>
): AuxiliaryModelCatalog {
  const supported = PROVIDER_MODEL_TYPES[provider.type];
  if (
    !supported ||
    isConnectedModelProvider(provider) ||
    provider.type === ByokProviderType.Azure
  )
    return { image: [], embedding: [] };
  const bind = <T extends { id: string }>(
    config: T,
    name: string
  ): ModelCatalogEntry<T> => {
    const row = Object.freeze({
      id: `custom:${provider.id}/${config.id}`,
      displayName: `${name} · ${provider.displayName ?? provider.id}`,
      config,
    });
    const model: CustomModel = {
      id: row.id,
      index: 0,
      displayName: row.displayName,
      model: provider.modelOverrides?.[config.id]?.model ?? config.id,
      provider: supported.wire,
      noImageSupport: false,
      baseUrl:
        provider.type === ByokProviderType.Bedrock
          ? supported.baseUrl
          : (provider.baseUrl ?? supported.baseUrl),
      ...(provider.type === ByokProviderType.Bedrock
        ? { bedrock: provider.bedrock }
        : {
            apiKey: provider.apiKey,
            apiKeyHelper: provider.apiKeyHelper,
            apiKeyHelperTtlMs: provider.apiKeyHelperTtlMs,
            authMode: provider.authMode,
            extraHeaders: provider.extraHeaders,
          }),
    };
    const parsed = StoredCustomModelConfigurationSchema.safeParse(model);
    if (parsed.success)
      modelCredentials.set(
        row,
        withCustomModelProviderContext(
          { ...model, ...parsed.data },
          new Set([provider.id]),
          true
        )
      );
    providerEntries.set(model, provider);
    providerEntries.set(row, provider);
    return row;
  };
  const image = supported.image
    .filter((id) => isProviderModelIncluded(provider.models, id))
    .map((id) => bind(getImageModel(id), getImageModel(id).name));
  const embedding = supported.embedding
    .filter((id) => isProviderModelIncluded(provider.models, id))
    .map((id) => bind(getEmbeddingModel(id), id));
  return Object.freeze({
    image: Object.freeze(image),
    embedding: Object.freeze(embedding),
  });
}

/** Credential-owner access only. References expand under the trusted provider's origin. */
export function getModelCredential(
  row: ModelCatalogEntry<ImageModelConfig | EmbeddingModelConfig>
): CustomModel | undefined {
  const binding = modelCredentials.get(row);
  if (!binding) return undefined;
  const model: ImageCredential = expandCustomModelEnvRefs(binding);
  const entry = providerEntries.get(row);
  if (entry) providerEntries.set(model, entry);
  if ('name' in row.config) model[CREDENTIAL_REGISTRY_ID] = row.config.id;
  return model;
}

/** Exact capability identity for a credential binding, independent of deployment names. */
export function getModelCredentialRegistryId(
  model: ImageCredential
): ImageModelId | undefined {
  return model[CREDENTIAL_REGISTRY_ID];
}

function catalogModelAllowed(
  row: ModelCatalogEntry<{ id: string }>,
  general: GeneralSettings
): boolean {
  const binding = modelCredentials.get(row);
  if (!binding) return true;
  return (
    isProviderBaseModelAllowed(row.config.id, general.modelPolicy) &&
    validateModelAccess({
      model: {
        id: row.id,
        isCustom: true,
        customModel: expandCustomModelEnvRefs(binding),
      },
      policy: general.modelPolicy,
    }).allowed
  );
}

/**
 * The actual image catalog, with the same policy and legacy image allowlist for
 * every row. Airgap leaves only provider rows: managed rows run through the
 * Factory LLM proxy, which airgap blocks.
 */
export function getImageModelCatalog(
  levels: readonly ProviderLevel[],
  general: GeneralSettings
): ModelCatalogEntry<ImageModelConfig>[] {
  const managed = getFactoryApiConfig()?.airgapEnabled?.()
    ? []
    : getPolicyAllowedImageGenerationModelIds({
        modelPolicy: general.modelPolicy,
        legacyAllowedModelIds: general.imageGenerationAllowedModelIds,
      }).map((id) => ({
        id,
        displayName: getImageModel(id).name,
        config: getImageModel(id),
      }));
  return [
    ...managed,
    ...levels
      .flatMap((level) => level.modelCatalog?.image ?? [])
      .filter(
        (row) =>
          catalogModelAllowed(row, general) &&
          (general.imageGenerationAllowedModelIds === undefined ||
            general.imageGenerationAllowedModelIds.includes(row.config.id))
      ),
  ];
}

/** Reorders within one destination's chain; a failed provider request never reaches managed inference. */
export function getImageGenerationModels(
  levels: readonly ProviderLevel[],
  general: GeneralSettings
): ModelCatalogEntry<ImageModelConfig>[] {
  const models = getImageModelCatalog(levels, general);
  const preferred =
    models.find((row) => row.id === general.imageGenerationModel) ?? models[0];
  if (!preferred) return [];
  const group = providerEntries.get(preferred);
  return [
    preferred,
    ...models.filter(
      (row) => row.id !== preferred.id && providerEntries.get(row) === group
    ),
  ];
}

export function getEmbeddingModelCatalog(
  levels: readonly ProviderLevel[],
  general: GeneralSettings
): ModelCatalogEntry<EmbeddingModelConfig>[] {
  return [
    ...Object.values(EmbeddingModelId).map((id) => ({
      id,
      displayName: id,
      config: getEmbeddingModel(id),
    })),
    ...levels
      .flatMap((level) => level.modelCatalog?.embedding ?? [])
      .filter((row) => catalogModelAllowed(row, general)),
  ];
}

/**
 * Whether Azure AI Foundry BYOK (`azure` custom models and the Azure provider
 * type) is on. Airgap Mode reads no flag service, so the rollout flag would
 * keep it off there for good, while BYOK is the only way Airgap reaches a model.
 */
export function isAzureFoundryByokEnabled(readFlag = getFlag): boolean {
  return (
    readFlag(FactoryFeatureFlags.AzureFoundryByok) ||
    getFactoryApiConfig()?.airgapEnabled?.() === true
  );
}

/**
 * Whether entries of a provider type are read at all. A type behind a rollout
 * flag reads, while the flag is off, exactly like an unknown type.
 */
export function isModelProviderTypeEnabled(
  type: ByokProviderType,
  readFlag = getFlag
): boolean {
  return type !== ByokProviderType.Azure || isAzureFoundryByokEnabled(readFlag);
}

/**
 * An entry that is malformed, has an unknown `type`, or repeats an earlier id
 * is dropped on its own, so one bad entry never costs the document its other
 * settings or models.
 */
function readProviders(
  raw: readonly unknown[],
  readFlag = getFlag
): ManagedByokProvider[] {
  const seen = new Set<string>();
  return raw.flatMap((entry) => {
    const parsed = ProviderSchema.safeParse(entry);
    if (
      !parsed.success ||
      !isModelProviderTypeEnabled(parsed.data.type, readFlag) ||
      seen.has(parsed.data.id)
    )
      return [];
    seen.add(parsed.data.id);
    return [parsed.data];
  });
}

type Route = Pick<
  CustomModelConfiguration,
  'provider' | 'baseUrl' | 'bedrock' | 'azure' | 'maxOutputTokens'
> & {
  upstreamModelId: string;
};

function routeForHttpProvider(
  baseUrl: string | undefined,
  modelId: BuiltInModelID,
  apiProvider: ApiProvider,
  wire: ModelProvider.ANTHROPIC | ModelProvider.OPENAI
): Route | undefined {
  const route = resolveHttpProviderRoute({
    baseUrl,
    modelId,
    apiProvider,
    wire,
  });
  return route && { provider: wire, ...route };
}

function routeFor(
  provider: Readonly<ManagedByokProvider>,
  modelId: BuiltInModelID
): Route | undefined {
  // A connected provider's route is fixed by its definition, never by the entry.
  if (isConnectedModelProvider(provider)) {
    const connected = getConnectedModelProvider(provider.type);
    const route = connected?.route(modelId);
    return connected && route && { ...route, baseUrl: connected.baseUrl };
  }
  switch (provider.type) {
    case ByokProviderType.Anthropic:
      return routeForHttpProvider(
        provider.baseUrl,
        modelId,
        ApiProvider.ANTHROPIC,
        ModelProvider.ANTHROPIC
      );
    case ByokProviderType.OpenAI:
      return routeForHttpProvider(
        provider.baseUrl,
        modelId,
        ApiProvider.OPENAI,
        ModelProvider.OPENAI
      );
    case ByokProviderType.OpenRouter: {
      const route = resolveOpenRouterRoute(modelId);
      return (
        route && {
          ...route,
          baseUrl: provider.baseUrl ?? CUSTOM_MODEL_OPENROUTER_BASE_URL,
        }
      );
    }
    case ByokProviderType.Bedrock: {
      const apiProvider = resolveBedrockProviderApiProvider(modelId);
      if (apiProvider === undefined) return undefined;
      const upstreamModelId = resolveApiProviderModelId(modelId, apiProvider);
      if (upstreamModelId === undefined) return undefined;
      return {
        provider:
          apiProvider === ApiProvider.BEDROCK_OPENAI
            ? ModelProvider.OPENAI
            : (provider.wire ?? ModelProvider.ANTHROPIC),
        upstreamModelId,
        bedrock: provider.bedrock,
      };
    }
    case ByokProviderType.Azure: {
      // The resolver's Azure stage turns the block into the Foundry route.
      const apiProvider = resolveAzureProviderApiProvider(
        provider.azure,
        modelId
      );
      if (apiProvider === undefined) return undefined;
      const upstreamModelId = resolveApiProviderModelId(modelId, apiProvider);
      if (upstreamModelId === undefined) return undefined;
      return {
        provider:
          apiProvider === ApiProvider.AZURE_ANTHROPIC
            ? ModelProvider.ANTHROPIC
            : ModelProvider.OPENAI,
        upstreamModelId,
        azure: provider.azure,
      };
    }
    default:
      return assertNever(provider);
  }
}

/** The credential fields every row a provider offers carries. */
function providerCredentials(
  provider: Readonly<ManagedByokProvider>
): Pick<
  CustomModelConfiguration,
  | 'apiKey'
  | 'apiKeyHelper'
  | 'apiKeyHelperTtlMs'
  | 'authMode'
  | 'extraHeaders'
  | 'credentialSource'
> {
  if (isConnectedModelProvider(provider)) {
    const connected = getConnectedModelProvider(provider.type);
    return connected ? { credentialSource: connected.credentialSource } : {};
  }
  switch (provider.type) {
    case ByokProviderType.Bedrock:
      return {};
    case ByokProviderType.Azure:
      return {
        apiKey: provider.apiKey,
        apiKeyHelper: provider.apiKeyHelper,
        apiKeyHelperTtlMs: provider.apiKeyHelperTtlMs,
        extraHeaders: provider.extraHeaders,
      };
    default:
      return {
        apiKey: provider.apiKey,
        apiKeyHelper: provider.apiKeyHelper,
        apiKeyHelperTtlMs: provider.apiKeyHelperTtlMs,
        authMode: provider.authMode,
        extraHeaders: provider.extraHeaders,
      };
  }
}

/**
 * The custom model configurations one provider offers, in CLI display order.
 * Eligibility is the registry's BYOK list minus fast variants (a Factory
 * billing construct, not a separate upstream model) and models whose launch
 * flag is off, then the provider's route, then its filters: `exclude` always
 * wins, and a present `include` admits only matching models, future ones
 * included. A connected provider whose account reported the models it can
 * use offers only those. Auth fields are copied verbatim, `${VAR}`
 * references included. Undefined when a row is not a valid custom model,
 * which drops the whole provider.
 */
export function deriveProviderConfigurations(
  provider: Readonly<ManagedByokProvider>,
  availableModels?: ConnectedModelProviderAvailableModels,
  readFlag = getFlag
): DerivedConfiguration[] | undefined {
  if (!PROVIDER_ID_PATTERN.test(provider.id)) return undefined;
  if (provider.models?.include?.length === 0) return [];
  const available = getConnectedModelProvider(provider.type)
    ? availableModels?.get(provider.type)
    : undefined;
  const configurations: DerivedConfiguration[] = [];
  for (const modelId of listProviderOfferableModels(readFlag)) {
    const config = getModel(modelId);
    const route = routeFor(provider, modelId);
    if (!route) continue;
    if (!isProviderModelIncluded(provider.models, modelId)) continue;
    const { upstreamModelId, ...endpoint } = route;
    const model = provider.modelOverrides?.[modelId]?.model ?? upstreamModelId;
    if (available && !available.includes(model.trim())) continue;
    const configuration = {
      ...getProviderModelIdentity({
        providerId: provider.id,
        providerLabel: provider.displayName ?? provider.id,
        modelId,
      }),
      model,
      baseModelId: modelId,
      noImageSupport: config.images === false,
      // Use the registry ceiling at its default reasoning effort.
      maxContextLimit: config.contextLimits(config.reasoningEffort.default)
        .maxInputTokens,
      ...endpoint,
      ...providerCredentials(provider),
    } satisfies DerivedConfiguration;
    // The schema that stores the rows admits them, so storing drops none, and
    // its canonical values are what explicit rows are compared in.
    const parsed =
      StoredCustomModelConfigurationSchema.safeParse(configuration);
    if (!parsed.success) return undefined;
    const derived = {
      ...parsed.data,
      id: configuration.id,
      provider: configuration.provider,
      baseModelId: modelId,
    };
    providerEntries.set(derived, provider);
    configurations.push(derived);
  }
  return configurations;
}

/**
 * The id and type of each authored `modelProviders` entry, in order, for
 * deciding whether a connected provider may be added beside them. Undefined
 * when the setting is absent; null when it is not a list, a malformed
 * collection that must be neither extended nor repaired.
 */
export function readModelProviderIdentities(
  value: unknown
): readonly { id?: string; type?: string }[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const entries: readonly unknown[] = value;
  return entries.map((entry) => {
    const parsed = ModelProviderIdentitySchema.safeParse(entry);
    return parsed.success ? parsed.data : {};
  });
}

/**
 * User settings with the connected providers a read-only host discovered
 * appended to the authored `modelProviders`, never persisted. An authored
 * entry keeps its id, even one of another type, and a malformed collection is
 * returned as authored.
 */
export function withConnectedModelProviders(
  settings: Settings,
  connected: readonly ConnectedModelProviderEntry[]
): Settings {
  const authored = settings.general?.modelProviders;
  const identities = readModelProviderIdentities(authored);
  if (connected.length === 0 || identities === null) return settings;
  const authoredEntries: readonly unknown[] = Array.isArray(authored)
    ? authored
    : [];
  return {
    ...settings,
    general: {
      ...settings.general,
      modelProviders: [
        ...authoredEntries,
        ...connected.filter(
          (provider) => !identities?.some(({ id }) => id === provider.id)
        ),
      ],
    },
  };
}

/**
 * The session default for a user who made no model choice and can run models
 * only through a connected ChatGPT plan: the plan row ChatGPT's configured
 * default model alias resolves to, at High effort. Undefined while any
 * Factory default candidate is selectable or no plan row is.
 * `isSelectable` is the caller's catalog (flags, region, org policy);
 * `factoryModelsSelectable` also accounts for known subscription entitlement.
 * This is a read-time default: written to settings, it would outlive the plan
 * connection and subscription state it was chosen for.
 */
export function resolveChatGptPlanDefaultModel(
  customModels: readonly CustomModel[],
  isSelectable: (modelId: string) => boolean,
  factoryModelsSelectable: boolean
): { modelId: string; reasoningEffort: ReasoningEffort } | undefined {
  const baseModelId = resolveLatestModelAlias(
    MODEL_PROVIDER_DEFAULT_MODEL_ALIASES[IntegrationType.CHATGPT],
    (candidate) =>
      findChatGptPlanModel(candidate, customModels, isSelectable) !== undefined
  );
  const model = baseModelId
    ? findChatGptPlanModel(baseModelId, customModels, isSelectable)
    : undefined;
  if (
    model === undefined ||
    (factoryModelsSelectable &&
      CLI_MODELS.some((id) => isDefaultModelCandidate(id) && isSelectable(id)))
  )
    return undefined;
  return { modelId: model.id, reasoningEffort: ReasoningEffort.High };
}

/**
 * An Azure row's destination, ignoring the older-client `baseUrl` writers
 * store beside the block and how the resource or endpoint is spelled.
 */
function azureDestination(
  azure: NonNullable<CustomModel['azure']>
): string | undefined {
  const endpoint = getAzureCustomModelEndpoint(azure);
  return endpoint && URL.canParse(endpoint)
    ? new URL(endpoint).origin
    : endpoint;
}

/** Same wire, endpoint and upstream model: the request two rows would send. */
function routeKey(
  model: Readonly<
    Pick<
      CustomModel,
      | 'provider'
      | 'baseUrl'
      | 'bedrock'
      | 'azure'
      | 'model'
      | 'credentialSource'
    >
  >
): string {
  const region = model.bedrock?.awsRegion;
  return JSON.stringify([
    model.credentialSource,
    model.provider,
    model.azure
      ? azureDestination(model.azure)
      : model.baseUrl?.replace(/\/+$/, ''),
    model.bedrock?.awsRegion,
    model.bedrock?.bedrockBaseUrl?.replace(/\/+$/, ''),
    !region || region.includes('${') ? model.bedrock?.awsProfile : undefined,
    model.model,
  ]);
}

/**
 * The models each trusted level's providers offer, keyed by level index, and
 * every provider id a trusted level defines, including ids whose models were
 * all filtered out.
 */
function deriveTrustedProviderModels(
  levels: readonly ProviderLevel[],
  modelPolicy: GeneralSettings['modelPolicy'],
  availableModels: ConnectedModelProviderAvailableModels | undefined,
  readFlag: typeof getFlag
): {
  derivedByLevel: Map<number, DerivedConfiguration[]>;
  providerIds: Set<string>;
  auxiliaryByLevel: Map<number, AuxiliaryModelCatalog>;
} {
  const providerIds = new Set<string>();
  const derivedByLevel = new Map<number, DerivedConfiguration[]>();
  const auxiliaryByLevel = new Map<number, AuxiliaryModelCatalog>();
  let unusable = 0;
  levels.forEach((level, index) => {
    const authored = level.settings.general?.modelProviders;
    if (!Array.isArray(authored)) return;
    // A connected provider whose rollout is off offers nothing, as if absent.
    const raw = authored.filter((entry) => {
      const connected = isObjectRecord(entry)
        ? getConnectedModelProvider(entry.type)
        : undefined;
      return !connected || readFlag(connected.featureFlag);
    });
    if (raw.length === 0) return;
    const trust = getCustomModelCredentialTrust(level.origin);
    if (!trust.allowCommands) {
      // Origin and count only: never provider ids, paths or values.
      logWarnOnce(
        `byok-providers-ignored:${level.origin ?? 'unknown'}`,
        '[Settings] Ignored modelProviders from an untrusted source',
        { origin: level.origin ?? 'unknown', count: raw.length }
      );
      return;
    }
    const providers = readProviders(raw, readFlag);
    unusable += raw.length - providers.length;
    const derived = providers.flatMap((provider) => {
      // A connected provider spends the user's own credential, so only
      // origins that may claim one can offer it.
      if (
        getConnectedModelProvider(provider.type) &&
        !trust.allowCredentialSource
      ) {
        unusable += 1;
        return [];
      }
      // Namespace safety is an execution constraint, not an authoring limit.
      if (!PROVIDER_ID_PATTERN.test(provider.id)) {
        unusable += 1;
        return [];
      }
      if (providerIds.has(provider.id)) return [];
      providerIds.add(provider.id);
      const configurations = deriveProviderConfigurations(
        provider,
        availableModels,
        readFlag
      );
      if (configurations === undefined) {
        unusable += 1;
        return [];
      }
      const auxiliary = deriveAuxiliaryCatalog(provider);
      unusable += Object.values(auxiliary)
        .flat()
        .filter((row) => !modelCredentials.has(row)).length;
      const existing = auxiliaryByLevel.get(index);
      auxiliaryByLevel.set(
        index,
        Object.freeze({
          image: Object.freeze([
            ...(existing?.image ?? []),
            ...auxiliary.image,
          ]),
          embedding: Object.freeze([
            ...(existing?.embedding ?? []),
            ...auxiliary.embedding,
          ]),
        })
      );
      return configurations.filter((configuration) =>
        isProviderBaseModelAllowed(configuration.baseModelId, modelPolicy)
      );
    });
    if (derived.length > 0) derivedByLevel.set(index, derived);
  });
  if (unusable > 0) {
    // A count only: provider ids and the reason can name hosts or credentials.
    // A provider whose filters leave nothing is deliberate and not counted.
    logWarnOnce(
      'byok-providers-unusable',
      '[Settings] Ignored modelProviders entries that are unreadable or invalid',
      { count: unusable }
    );
  }
  return { derivedByLevel, providerIds, auxiliaryByLevel };
}

/**
 * The explicit custom models a level keeps. An untrusted level loses rows in
 * a trusted provider's namespace.
 */
function admitExplicitModels(
  level: ProviderLevel,
  providerIds: ReadonlySet<string>
): CustomModel[] {
  const authored = level.settings.general?.customModels ?? [];
  if (getCustomModelCredentialTrust(level.origin).allowCommands)
    return authored;
  const explicit = authored.filter((model) => {
    const providerId = providerIdOf(model.id);
    return providerId === undefined || !providerIds.has(providerId);
  });
  if (explicit.length < authored.length) {
    logWarnOnce(
      `byok-providers-reserved-id:${level.origin ?? 'unknown'}`,
      '[Settings] Ignored custom models that reuse a provider model id',
      {
        origin: level.origin ?? 'unknown',
        count: authored.length - explicit.length,
      }
    );
  }
  return explicit;
}

/**
 * Writes the models every `modelProviders` entry offers into the hierarchy
 * (listed highest priority first) and removes the key from every level.
 *
 * - Providers set the endpoint and credentials for every model they offer,
 *   so only origins that may already choose where credentials go
 *   (`getCustomModelCredentialTrust().allowCommands`) can define one; others are
 *   ignored whole.
 * - A provider id defined at several levels takes its whole entry from the
 *   highest-priority one, so a lower level cannot add models a higher
 *   level's filter excluded. Its models join that level's `customModels`.
 * - A trusted explicit custom model that survives id precedence wins over a
 *   provider model with the same id or the same wire, endpoint and upstream
 *   model.
 * - An untrusted explicit model never takes an id in a trusted provider's
 *   namespace (`custom:<providerId>/...`), even one the provider does not
 *   offer: it would receive the user's prompts under the provider's name.
 * - Provider models whose base model the organization blocks are not offered.
 * - A connected provider (such as `chatgpt`) spends the user's own
 *   credential, so only origins that may claim a `credentialSource` can
 *   define one. It is offered only while its rollout flag is on.
 *
 * - A connected provider whose account reported the models it can use
 *   (`availableModels`) offers only those.
 *
 * Rows are written unexpanded, so the resolver expands their `${VAR}`
 * references per origin exactly as it does for explicit models.
 */
export function materializeModelProviders<T extends ProviderLevel>(
  levels: readonly T[],
  availableModels?: ConnectedModelProviderAvailableModels,
  readFlag = getFlag
): T[] {
  const enabled = readFlag(FactoryFeatureFlags.ByokProviders);
  const modelPolicy = levels.reduce<GeneralSettings | undefined>(
    (merged, level) =>
      mergeGeneral(
        merged,
        level.settings.general?.modelPolicy && {
          modelPolicy: level.settings.general.modelPolicy,
        }
      ),
    undefined
  )?.modelPolicy;
  const { derivedByLevel, providerIds, auxiliaryByLevel } = enabled
    ? deriveTrustedProviderModels(
        levels,
        modelPolicy,
        availableModels,
        readFlag
      )
    : {
        derivedByLevel: new Map<number, DerivedConfiguration[]>(),
        providerIds: new Set<string>(),
        auxiliaryByLevel: new Map<number, AuxiliaryModelCatalog>(),
      };
  const explicitByLevel = levels.map((level) =>
    admitExplicitModels(level, providerIds).map((model) => {
      const [unexpanded] = toUnexpandedCustomModels([model]);
      const entry =
        providerEntries.get(model) ??
        (unexpanded && providerEntries.get(unexpanded));
      const row = withCustomModelProviderContext(
        model,
        providerIds,
        entry !== undefined
      );
      if (entry) providerEntries.set(row, entry);
      return row;
    })
  );

  if (derivedByLevel.size > 0 || auxiliaryByLevel.size > 0) {
    // Only the explicit row that wins its id across levels can shadow a
    // provider row, as `mergeCustomModels` keeps the first by id.
    const trustedIds = new Set<string>();
    const trustedRoutes = new Set<string>();
    levels.forEach((level, index) => {
      if (!getCustomModelCredentialTrust(level.origin).allowCommands) return;
      for (const model of explicitByLevel[index] ?? []) {
        if (trustedIds.has(model.id)) continue;
        trustedIds.add(model.id);
        trustedRoutes.add(routeKey(model));
      }
    });
    for (const [index, derived] of derivedByLevel) {
      derivedByLevel.set(
        index,
        derived.filter(
          (model) =>
            !trustedIds.has(model.id) && !trustedRoutes.has(routeKey(model))
        )
      );
    }
    // Auxiliary models use different API operations, even with matching routes.
    const unshadowed = (row: ModelCatalogEntry<unknown>) =>
      modelCredentials.has(row) && !trustedIds.has(row.id);
    for (const [index, catalog] of auxiliaryByLevel) {
      auxiliaryByLevel.set(
        index,
        Object.freeze({
          image: Object.freeze(catalog.image.filter(unshadowed)),
          embedding: Object.freeze(catalog.embedding.filter(unshadowed)),
        })
      );
    }
  }

  return levels.map((level, index) => {
    const general = level.settings.general;
    if (!general) return level;
    const { modelProviders, ...rest } = general;
    const modelCatalog =
      auxiliaryByLevel.get(index) ??
      (enabled && modelProviders === undefined
        ? level.modelCatalog
        : undefined);
    const authoredCount = general.customModels?.length ?? 0;
    const explicit = explicitByLevel[index] ?? [];
    const configurations = derivedByLevel.get(index) ?? [];
    const derived = parseCustomModelsFromSettings(configurations)?.map(
      (model, position) => {
        const row = withCustomModelProviderContext(
          { ...model, index: explicit.length + position },
          providerIds,
          true
        );
        const entry = providerEntries.get(configurations[position] ?? {});
        if (entry) providerEntries.set(row, entry);
        return row;
      }
    );
    const customModels = derived ? [...explicit, ...derived] : explicit;
    if (
      modelProviders === undefined &&
      level.modelCatalog === modelCatalog &&
      explicit.length === authoredCount &&
      explicit.every(
        (model, position) => model === general.customModels?.[position]
      ) &&
      !derived?.length
    ) {
      return level;
    }
    return {
      ...level,
      modelCatalog,
      settings: {
        ...level.settings,
        general: {
          ...rest,
          ...(general.customModels === undefined && customModels.length === 0
            ? {}
            : { customModels }),
        },
      },
    };
  });
}

/**
 * The mission runtime overlay for a resolved catalog, with credential
 * references unexpanded. A provider row is carried as the provider entry that
 * derived it, so the worker derives it again under its own gate and
 * organization policy; every other row is copied as an explicit model. Rows
 * whose references were withheld are left out and counted.
 */
export function toRuntimeCustomModelsSnapshot(
  models: readonly CustomModel[],
  auxiliaryModels: readonly ModelCatalogEntry<
    ImageModelConfig | EmbeddingModelConfig
  >[] = []
): {
  settings: Pick<GeneralSettings, 'customModels' | 'modelProviders'>;
  omitted: number;
} {
  const customModels: CustomModel[] = [];
  const modelProviders = new Set<Readonly<ManagedByokProvider>>();
  for (const row of auxiliaryModels) {
    const entry = providerEntries.get(row);
    if (entry) modelProviders.add(entry);
  }
  const unexpanded = toUnexpandedCustomModels(models);
  const omitted = models.length - unexpanded.length;
  for (const model of unexpanded) {
    const entry = providerEntries.get(model);
    if (entry) modelProviders.add(entry);
    else customModels.push(model);
  }
  return {
    settings: {
      customModels,
      ...(modelProviders.size > 0
        ? { modelProviders: [...modelProviders] }
        : {}),
    },
    omitted,
  };
}
