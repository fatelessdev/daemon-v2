import { DecisionModelId } from '@factory/common/api/decision-models';
import { ImageModelId } from '@factory/common/api/image-models';
import { TranscriptionModelId } from '@factory/common/api/transcription-models';
import {
  ClientModelRegistryExtensionSchema,
  ModelRegistryExtensionSchema,
} from '@factory/common/feature-flags';
import { InferenceRegion } from '@factory/common/shared';
import {
  CACHE_CREATION_TOKENS_MULTIPLIER,
  DEFAULT_CACHE_READ_TOKENS_MULTIPLIER,
  ONE_HOUR_CACHE_CREATION_TOKENS_MULTIPLIER,
} from '@factory/common/usage';
import {
  ApiProvider,
  ModelID,
  ModelKind,
  ReasoningEffort,
  SHIELD_MODEL_ID_VALUES,
} from '@factory/droid-sdk-core/protocol/llm';

import { calculateFactoryTokenUsageFromModel } from '../usage/factory-credits';
import { ProviderPricingSnapshotSchema } from '../usage/schemas';
import { CLI_MODEL_LINES } from './constants';
import { PromptCacheRetention } from './enums';
import {
  CLI_MODEL_ORDER,
  getCompiledModelRegistryEntry,
  isLatestModelAlias,
  replaceModelRegistryExtensions,
  resolveModelId,
} from './model-registry';
import { getModelRegistryEntry } from './model-registry-accessor';
import { claudeModelSupportsThinkingDisplayUpdates } from './providers/anthropic';
import { RegistryPayloadSchema } from './schemas';

import type {
  ApiProviderModelConfig,
  LLMModelConfig,
  ModelRegistryAdmissionSnapshot,
  ModelRegistryExtensionInstallResult,
  ModelRegistryRejection,
  ParsedModelRegistryExtensions,
  ProviderModelPricing,
} from './types';
import type {
  ClientModelRegistryExtension,
  ClientModelRegistryExtensions,
  ModelRegistryExtension,
} from '@factory/common/feature-flags';

const RESERVED_MODEL_IDS: ReadonlySet<string> = new Set([
  ...Object.values(DecisionModelId),
  ...Object.values(ImageModelId),
  ...Object.values(TranscriptionModelId),
  ...SHIELD_MODEL_ID_VALUES,
]);

let revision = 0;
let definitions: readonly ModelRegistryExtension[] = Object.freeze([]);
let installed: readonly string[] = Object.freeze([]);
let fingerprint = JSON.stringify({ scope: 'internal', models: [] });

// structuredClone rejects the registry's executable behavior. Keep functions,
// but detach every data object, including Date and RegExp internal state.
function cloneFacts<T>(value: T): T;
function cloneFacts(value: unknown): unknown {
  if (value instanceof Date) return new Date(value);
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (Array.isArray(value))
    return value.map((item: unknown) => cloneFacts(item));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, cloneFacts(item)])
    );
  }
  return value;
}

function freezeFacts<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) freezeFacts(item);
    Object.freeze(value);
  }
  return value;
}

function readPayload(raw: unknown, client = false): unknown[] | undefined {
  const result = RegistryPayloadSchema.safeParse(raw);
  if (!result.success || (client && result.data.version !== 1))
    return undefined;
  return result.data.models;
}

function serializeCost(
  cost: LLMModelConfig['cost']
): NonNullable<ModelRegistryExtension['cost']> {
  return {
    tokenMultiplier: cost.tokenMultiplier,
    cacheReadTokenMultiplier: cost.cacheReadTokenMultiplier,
    outputTokenMultiplier: cost.outputTokenMultiplier,
    promotions: cost.promotions?.map((promotion) => ({
      discount: promotion.discount,
      startsAt: promotion.startsAt.toISOString(),
      expiresAt: promotion.expiresAt?.toISOString(),
      label: promotion.label,
    })),
  };
}

function mergeCost(
  base: LLMModelConfig['cost'],
  cost: ModelRegistryExtension['cost']
): LLMModelConfig['cost'] {
  return {
    tokenMultiplier: cost?.tokenMultiplier ?? base.tokenMultiplier,
    cacheReadTokenMultiplier:
      cost?.cacheReadTokenMultiplier ?? base.cacheReadTokenMultiplier,
    outputTokenMultiplier:
      cost?.outputTokenMultiplier ?? base.outputTokenMultiplier,
    promotions:
      cost?.promotions === undefined
        ? cloneFacts(base.promotions)
        : cost.promotions.map((promotion) => ({
            ...promotion,
            startsAt: new Date(promotion.startsAt),
            expiresAt:
              promotion.expiresAt === undefined
                ? undefined
                : new Date(promotion.expiresAt),
          })),
  };
}

function validDate(value: string): boolean {
  // Date-only inputs mean midnight UTC. Timestamped inputs must identify an
  // instant explicitly rather than depending on the installer's local TZ.
  return (
    (/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
        value
      )) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) ===
      value.slice(0, 10)
  );
}

function validCost(cost: ModelRegistryExtension['cost']): boolean {
  if (cost === undefined) return true;
  if (
    cost.tokenMultiplier !== undefined &&
    (!Number.isFinite(cost.tokenMultiplier) || cost.tokenMultiplier <= 0)
  )
    return false;
  for (const multiplier of [
    cost.cacheReadTokenMultiplier,
    cost.outputTokenMultiplier,
  ]) {
    if (
      multiplier !== undefined &&
      (!Number.isFinite(multiplier) || multiplier < 0)
    )
      return false;
  }
  return (
    cost.promotions?.every(
      (promotion) =>
        Number.isFinite(promotion.discount) &&
        promotion.discount >= 0 &&
        promotion.discount <= 1 &&
        validDate(promotion.startsAt) &&
        (promotion.expiresAt === undefined ||
          (validDate(promotion.expiresAt) &&
            Date.parse(promotion.expiresAt) > Date.parse(promotion.startsAt)))
    ) ?? true
  );
}

function modelLine(id: string) {
  return CLI_MODEL_LINES.find((line) =>
    line.generations.some(
      (generation) =>
        generation.id === id ||
        generation.variants?.some((variant) => variant === id)
    )
  );
}

function safeCombinedCost(
  base: LLMModelConfig,
  cost: ModelRegistryExtension['cost']
): boolean {
  const merged = mergeCost(base.cost, cost);
  // Discounts never increase credits. Check the undiscounted maximum so an
  // active promotion cannot conceal a configuration that fails on expiry.
  const modelConfig = {
    provider: base.provider,
    cost: { ...merged, promotions: undefined },
  };
  const maxInputWeight = Math.max(
    1,
    CACHE_CREATION_TOKENS_MULTIPLIER,
    ONE_HOUR_CACHE_CREATION_TOKENS_MULTIPLIER,
    merged.cacheReadTokenMultiplier ?? DEFAULT_CACHE_READ_TOKENS_MULTIPLIER
  );
  const contextLimits = [
    base.contextLimits,
    ...Object.values(base.regionOverrides ?? {}).flatMap((override) =>
      override?.contextLimits ? [override.contextLimits] : []
    ),
  ];
  for (const effort of base.reasoningEffort.supported) {
    for (const limits of contextLimits) {
      const { maxInputTokens, maxOutputTokens } = limits(effort);
      const credits = calculateFactoryTokenUsageFromModel({
        modelConfig,
        inputTokens: maxInputTokens * maxInputWeight,
        outputTokens: maxOutputTokens,
      });
      if (!Number.isSafeInteger(credits) || credits < 0) return false;
    }
  }
  return true;
}

function metadataRejection(
  definition: ClientModelRegistryExtension | ModelRegistryExtension,
  providers: readonly ApiProvider[],
  base: LLMModelConfig | undefined,
  client = false
): ModelRegistryRejection['reason'] | undefined {
  if (
    !/^[a-z0-9][a-z0-9._-]*$/.test(definition.id) ||
    Object.hasOwn(Object.prototype, definition.id) ||
    Object.hasOwn(ModelID, definition.id)
  )
    return 'invalid-id';
  if (
    RESERVED_MODEL_IDS.has(definition.id) ||
    isLatestModelAlias(definition.id)
  )
    return 'reserved-id';
  const resolved = resolveModelId(definition.id);
  if (resolved !== undefined && resolved !== definition.id)
    return 'reserved-id';
  if (
    !base ||
    base.kind === ModelKind.Router ||
    base.baseVariant ||
    base.inheritsPolicyFrom ||
    base.alwaysAllowed ||
    base.explicitOptInRequirement ||
    base.zdrApiProviders?.length ||
    base.availableInCLI === false ||
    base.deprecation ||
    base.anthropicFastMode
  )
    return 'unsupported-base';
  if (
    definition.name.trim().length === 0 ||
    definition.shortName?.trim().length === 0
  )
    return 'invalid-name';
  if (
    providers.length === 0 ||
    providers.some((provider) => !base.apiProviders.includes(provider))
  )
    return 'unsupported-provider';
  const effort = Object.values(ReasoningEffort).find(
    (value) => value === definition.defaultReasoningEffort
  );
  if (effort !== undefined && !base.reasoningEffort.supported.includes(effort))
    return 'unsupported-effort';
  if (!validCost(definition.cost) || !safeCombinedCost(base, definition.cost))
    return 'invalid-cost';
  if (
    definition.selector?.newUntil !== undefined &&
    !validDate(definition.selector.newUntil)
  )
    return 'invalid-selector';
  const before = definition.selector?.placeBefore;
  if (
    before !== undefined &&
    !(client && !getCompiledModelRegistryEntry(before)) &&
    (!getCompiledModelRegistryEntry(before) ||
      !CLI_MODEL_ORDER.some((id) => id === before) ||
      modelLine(base.id) === undefined ||
      modelLine(base.id) !== modelLine(before))
  )
    return 'unsupported-placement';
  return undefined;
}

function normalizeMetadata<
  T extends ClientModelRegistryExtension | ModelRegistryExtension,
>(definition: T, base: LLMModelConfig): T {
  const effort = Object.values(ReasoningEffort).find(
    (value) => value === definition.defaultReasoningEffort
  );
  return {
    ...definition,
    defaultReasoningEffort: effort ?? base.reasoningEffort.default,
    cost: serializeCost(mergeCost(base.cost, definition.cost)),
    selector:
      definition.selector === undefined
        ? undefined
        : {
            ...definition.selector,
            newUntil:
              definition.selector.newUntil === undefined
                ? undefined
                : new Date(definition.selector.newUntil).toISOString(),
          },
  };
}

function orderedProviders(
  definition: ClientModelRegistryExtension | ModelRegistryExtension,
  base: LLMModelConfig | undefined
): ApiProvider[] {
  const providers = definition.apiProviders;
  return (base?.apiProviders ?? []).filter((provider) =>
    Array.isArray(providers)
      ? providers.includes(provider)
      : Object.hasOwn(providers, provider)
  );
}

function parseProviderPricing(
  pricing: NonNullable<
    ModelRegistryExtension['apiProviders'][string]['pricing']
  >
): ProviderModelPricing | undefined {
  const filterRates = (rates: typeof pricing.rates) => ({
    ...rates,
    cacheWrite:
      rates.cacheWrite === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(rates.cacheWrite).filter(([key]) =>
              Object.values(PromptCacheRetention).some(
                (retention) => retention === key
              )
            )
          ),
  });
  const result = ProviderPricingSnapshotSchema.safeParse({
    ...pricing,
    rates: filterRates(pricing.rates),
    regionalMultipliers: Object.fromEntries(
      Object.entries(pricing.regionalMultipliers ?? {})
        .filter(([key]) =>
          Object.values(InferenceRegion).some((region) => region === key)
        )
        .map(([region, multiplier]) => [region, multiplier ?? undefined])
    ),
    longContext:
      pricing.longContext === undefined
        ? undefined
        : {
            ...pricing.longContext,
            rates: filterRates(pricing.longContext.rates),
          },
  });
  return result.success ? result.data : undefined;
}

/** Parse once, then use these exact detached definitions for gates and projection. */
export function parseModelRegistryExtensions(
  raw: unknown
): ParsedModelRegistryExtensions | undefined {
  const entries = readPayload(raw);
  if (entries === undefined) return undefined;
  const models: ModelRegistryExtension[] = [];
  const rejected: ModelRegistryRejection[] = [];
  const ids = new Set<string>();
  entries.forEach((entry, index) => {
    const result = ModelRegistryExtensionSchema.safeParse(entry);
    if (!result.success) {
      rejected.push({ index, reason: 'invalid-definition' });
      return;
    }
    const definition = result.data;
    const base = getCompiledModelRegistryEntry(definition.extends);
    const providers = Object.values(ApiProvider).filter((provider) =>
      Object.hasOwn(definition.apiProviders, provider)
    );
    const reason = metadataRejection(definition, providers, base);
    if (
      reason ||
      !base ||
      definition.featureGate.trim().length === 0 ||
      ids.has(definition.id)
    ) {
      rejected.push({
        index,
        reason:
          reason ?? (ids.has(definition.id) ? 'duplicate-id' : 'invalid-gate'),
      });
      return;
    }
    for (const provider of providers) {
      const config = definition.apiProviders[provider];
      if (
        !config ||
        config.modelId.trim().length === 0 ||
        (config.pricing !== undefined && !parseProviderPricing(config.pricing))
      ) {
        rejected.push({ index, reason: 'invalid-provider-definition' });
        return;
      }
    }
    ids.add(definition.id);
    models.push(normalizeMetadata(definition, base));
  });
  return freezeFacts({ models, rejected });
}

/** Projection is deliberately not authorization. The caller supplies admitted IDs. */
export function projectModelRegistryExtensions(
  models: readonly ModelRegistryExtension[],
  allowedModelIds: ReadonlySet<string>
): ClientModelRegistryExtensions {
  return {
    version: 1,
    models: models
      .filter((model) => allowedModelIds.has(model.id))
      .map((model) =>
        ClientModelRegistryExtensionSchema.parse({
          id: model.id,
          extends: model.extends,
          name: model.name,
          shortName: model.shortName,
          defaultReasoningEffort: model.defaultReasoningEffort,
          unreleased: model.unreleased,
          apiProviders: orderedProviders(
            model,
            getCompiledModelRegistryEntry(model.extends)
          ),
          cost: model.cost,
          selector: model.selector,
        })
      ),
  };
}

function compileModel(
  definition: ClientModelRegistryExtension | ModelRegistryExtension,
  base: LLMModelConfig
): LLMModelConfig {
  const model = cloneFacts(base);
  // ModelID is the legacy config representation, not proof of compiled enum
  // membership. Keep this compatibility conversion inside the validated owner.
  model.id = definition.id as ModelID;
  model.name = definition.name;
  model.shortName = definition.shortName ?? definition.name;
  model.managedInferenceOnly = true;
  model.publicModelProfile = Array.isArray(definition.apiProviders);
  model.thinkingDisplayUpdates = claudeModelSupportsThinkingDisplayUpdates(
    base.id
  );
  model.apiProviders = orderedProviders(definition, base);
  const apiProviderConfig: Partial<
    Record<ApiProvider, ApiProviderModelConfig>
  > = {};
  for (const provider of model.apiProviders) {
    const config = model.apiProviderConfig?.[provider] ?? {};
    delete config.modelId;
    delete config.pricing;
    config.publicEndpoint = false;
    if (!Array.isArray(definition.apiProviders)) {
      const internal = definition.apiProviders[provider];
      if (internal) {
        config.modelId = internal.modelId;
        config.pricing =
          internal.pricing === undefined
            ? undefined
            : parseProviderPricing(internal.pricing);
      }
    }
    apiProviderConfig[provider] = config;
  }
  model.apiProviderConfig = apiProviderConfig;
  if (model.regionOverrides) {
    for (const override of Object.values(model.regionOverrides)) {
      if (override?.apiProviders) {
        override.apiProviders = override.apiProviders.filter((provider) =>
          model.apiProviders.includes(provider)
        );
      }
    }
  }
  model.featureFlag =
    'featureGate' in definition
      ? {
          displayName: definition.name,
          statsigName: definition.featureGate,
          defaultValue: false,
        }
      : undefined;
  model.reasoningEffort.default =
    Object.values(ReasoningEffort).find(
      (effort) => effort === definition.defaultReasoningEffort
    ) ?? base.reasoningEffort.default;
  model.unreleased = definition.unreleased ?? base.unreleased;
  model.newUntil = new Date(
    definition.selector?.newUntil ?? '2000-01-01T00:00:00Z'
  );
  model.cost = mergeCost(base.cost, definition.cost);
  model.matchPatterns = model.publicModelProfile
    ? [
        new RegExp(
          `${definition.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d|\\.\\d|-(?!\\d{4}(?:-\\d{2}-\\d{2}|\\d{4})(?:$|\\D))\\d)`,
          'i'
        ),
      ]
    : undefined;
  if (!model.publicModelProfile) {
    model.inferCustomModelCapabilities = false;
  }
  return freezeFacts(model);
}

function install(
  models: readonly (ClientModelRegistryExtension | ModelRegistryExtension)[],
  rejected: readonly ModelRegistryRejection[],
  scope: 'client' | 'internal'
): ModelRegistryExtensionInstallResult {
  const nextFingerprint = JSON.stringify({ scope, models });
  if (nextFingerprint === fingerprint)
    return { status: 'applied', changed: false, installed, rejected };
  const next: LLMModelConfig[] = [];
  const placements = new Map<string, string>();
  for (const definition of models) {
    // Graduation wins locally, but delivery definitions remain for older readers.
    if (getCompiledModelRegistryEntry(definition.id)) continue;
    const base = getCompiledModelRegistryEntry(definition.extends);
    if (!base) continue;
    const model = compileModel(definition, base);
    next.push(model);
    const before = definition.selector?.placeBefore;
    placements.set(
      model.id,
      before !== undefined && getCompiledModelRegistryEntry(before)
        ? before
        : base.id
    );
  }
  const nextInstalled = Object.freeze(next.map((model) => model.id));
  const nextDefinitions =
    scope === 'internal'
      ? Object.freeze(
          models.filter(
            (model): model is ModelRegistryExtension => 'featureGate' in model
          )
        )
      : Object.freeze([]);
  // The publication helper prepares both live views before updating them.
  replaceModelRegistryExtensions(next, placements);
  definitions = nextDefinitions;
  installed = nextInstalled;
  fingerprint = nextFingerprint;
  revision += 1;
  return { status: 'applied', changed: true, installed, rejected };
}

/**
 * Internal execution-process installer. Definitions contain confidential
 * checkpoints and prices; never deliver them to clients. Unavailable input
 * preserves last-good state, while a readable list authoritatively replaces
 * it. Neither installer authorizes access.
 */
export function applyModelRegistryExtensions(
  raw: unknown
): ModelRegistryExtensionInstallResult {
  const parsed = parseModelRegistryExtensions(raw);
  if (!parsed)
    return { status: 'unavailable', changed: false, installed, rejected: [] };
  return install(parsed.models, parsed.rejected, 'internal');
}

/**
 * Client-process installer for an already authorized, caller-scoped public
 * catalog. Replaces the same process-local overlay as the internal installer;
 * do not mix process roles. Unavailable input preserves state; a readable list
 * replaces it, including withdrawal. No checkpoint or access grant is installed.
 */
export function applyClientModelRegistryExtensions(
  raw: unknown
): ModelRegistryExtensionInstallResult {
  const entries = readPayload(raw, true);
  if (!entries)
    return { status: 'unavailable', changed: false, installed, rejected: [] };
  const models: ClientModelRegistryExtension[] = [];
  const rejected: ModelRegistryRejection[] = [];
  const ids = new Set<string>();
  entries.forEach((entry, index) => {
    const result = ClientModelRegistryExtensionSchema.safeParse(entry);
    if (!result.success) {
      rejected.push({ index, reason: 'invalid-definition' });
      return;
    }
    const definition = result.data;
    const base = getCompiledModelRegistryEntry(definition.extends);
    const reason = metadataRejection(
      definition,
      definition.apiProviders,
      base,
      true
    );
    if (reason || !base || ids.has(definition.id)) {
      rejected.push({ index, reason: reason ?? 'duplicate-id' });
      return;
    }
    ids.add(definition.id);
    models.push(normalizeMetadata(definition, base));
  });
  return install(freezeFacts(models), freezeFacts(rejected), 'client');
}

/** Exact effective membership, not a predicate for the closed ModelID enum. */
export function isRegisteredModelId(id: string): boolean {
  return getModelRegistryEntry(id) !== undefined;
}

/** Confidential internal definitions, for server-side gates and projection only. */
export function getModelRegistryExtensions(): readonly ModelRegistryExtension[] {
  return definitions;
}

/**
 * Capture detached facts before request awaits; absent for an unknown ID.
 * This grants no access and captures no pricing clock. Capture the usage
 * instant separately when settling time-dependent promotions.
 */
export function captureModelRegistryAdmissionSnapshot(
  id: string
): ModelRegistryAdmissionSnapshot | undefined {
  const model = getModelRegistryEntry(id);
  if (!model) return undefined;
  return freezeFacts({
    revision,
    model: cloneFacts(model),
    definition: definitions.find(
      (definition) => definition.id === id && !getCompiledModelRegistryEntry(id)
    ),
  });
}
