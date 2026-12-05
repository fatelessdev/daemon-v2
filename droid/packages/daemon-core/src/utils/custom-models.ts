import { createHmac, randomBytes } from 'node:crypto';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ENV_VAR_REFERENCE_REGEX_SOURCE,
  InternalCustomModelFieldsSchema,
  type CustomModel,
  type GeneralSettings,
  type ModelPolicy,
  CustomModelConfigurationSchema,
} from '@factory/common/settings';
import {
  DaemonModelProviderRequestSchema,
  DaemonUpsertModelProviderRequestParamsSchema,
  DaemonSettingsMethod,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  type DaemonCustomModelSummary,
  type DaemonDeleteCustomModelRequestParams,
  type DaemonDeleteCustomModelResult,
  type DaemonListCustomModelsResult,
  type DaemonListModelProvidersResult,
  type DaemonTestCustomModelRequestParams,
  type DaemonUpsertCustomModelRequestParams,
  type DaemonUpsertCustomModelResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  ByokProviderType,
  ModelProviderAuthoringSchema,
  ModelProviderConfigurationSchema,
  type ModelProviderConfiguration,
  SettingsLevel,
  isPlaceholderCustomModelApiKey,
  type CustomModelSecretPath,
} from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import {
  ResponseError400BadRequest,
  ResponseError403Forbidden,
  ResponseError404NotFound,
} from '@factory/logging/errors';
import { getProcessEnvironment } from '@factory/runtime/environment';
import {
  getFlag,
  getFeatureFlagsGeneration,
} from '@factory/runtime/feature-flags';
import {
  AuthoredCustomModelConfigurationSchema,
  materializeModelProviders,
  deriveProviderConfigurations,
  isModelProviderTypeEnabled,
  SettingsOrigin,
  isObjectRecord,
  findUnresolvedEnvVarRefs,
  mergeHierarchyWithChain,
  parseCustomModelProvider,
  expandCustomModelEnvRefs,
  getImageModelCatalog,
  parseCustomModelsFromSettings,
  SettingsManager,
  RawSettingsMutationRejection,
  waitForConnectedModelProvidersSync,
} from '@factory/runtime/settings';
import { getImageModelTransportProvider } from '@factory/utils/image-models';
import {
  getCustomModelPolicyBaseUrl,
  CUSTOM_MODELS_BLOCKED_MESSAGE,
  omitAzureCustomModelFallback,
  withAzureCustomModelFallback,
} from '@factory/utils/models';
import { validateModelAccess } from '@factory/utils/models/policy';
import { getAzureProviderModelCandidate } from '@factory/utils/settings';

import {
  NO_ORGANIZATION_AUTO_MODEL_CANDIDATES,
  resolveDaemonModelCatalog,
} from '../models/catalog';
import { CustomModelsConflictError } from '../server/handlers/errors';
import { CUSTOM_MODEL_BASE_URL_INVALID_REASON } from './constants';

import type { ModelInfo } from '@factory/droid-sdk-core/protocol/models';
import type { SettingsHierarchyLevel } from '@factory/runtime/settings';

const ENV_VAR_REFERENCE_PATTERN = new RegExp(
  `^${ENV_VAR_REFERENCE_REGEX_SOURCE}$`
);

// A keyed revision detects same-model edits/reorders without exposing a hash
// that could be used to guess stored credentials. Restarting requires a reload.
const revisionKey = randomBytes(32);

function getRevision(rawModels: unknown[]): string {
  return createHmac('sha256', revisionKey)
    .update(JSON.stringify(rawModels))
    .digest('hex');
}

function assertRevision(rawModels: unknown[], expectedRevision: string): void {
  if (getRevision(rawModels) !== expectedRevision) {
    throw new CustomModelsConflictError(
      'Custom models changed on disk; refresh and try again'
    );
  }
}

const editableModelFields = CustomModelConfigurationSchema.innerType().omit({
  apiKey: true,
  apiKeyHelper: true,
  extraHeaders: true,
  bedrock: true,
}).shape;
const editableBedrockFields = CustomModelConfigurationSchema.innerType()
  .shape.bedrock.unwrap()
  .omit({ awsAuthRefresh: true, awsCredentialExport: true }).shape;

function getEditableConfig(
  record: Record<string, unknown>,
  additionalFields: readonly string[] = []
) {
  const editableConfig: Record<string, unknown> = {};
  const redactedSecrets: CustomModelSecretPath[] = [];
  for (const field of [
    ...Object.keys(editableModelFields),
    ...additionalFields,
  ]) {
    if (record[field] !== undefined) editableConfig[field] = record[field];
  }

  if (record.apiKey !== undefined && record.apiKey !== '') {
    if (
      typeof record.apiKey === 'string' &&
      ENV_VAR_REFERENCE_PATTERN.test(record.apiKey)
    ) {
      editableConfig.apiKey = record.apiKey;
    } else {
      redactedSecrets.push(['apiKey']);
    }
  }
  if (record.apiKeyHelper !== undefined) {
    redactedSecrets.push(['apiKeyHelper']);
  }
  if (isObjectRecord(record.bedrock)) {
    const bedrock: Record<string, unknown> = {};
    for (const field of Object.keys(editableBedrockFields)) {
      if (record.bedrock[field] !== undefined) {
        bedrock[field] = record.bedrock[field];
      }
    }
    if (record.bedrock.awsAuthRefresh !== undefined) {
      redactedSecrets.push(['bedrock', 'awsAuthRefresh']);
    }
    if (record.bedrock.awsCredentialExport !== undefined) {
      redactedSecrets.push(['bedrock', 'awsCredentialExport']);
    }
    editableConfig.bedrock = bedrock;
  }
  if (isObjectRecord(record.extraHeaders)) {
    // Arbitrary HTTP headers can carry credentials, regardless of their name.
    editableConfig.extraHeaders = {};
    for (const name of Object.keys(record.extraHeaders)) {
      redactedSecrets.push(['extraHeaders', name]);
    }
  } else if (record.extraHeaders !== undefined) {
    redactedSecrets.push(['extraHeaders']);
  }
  return { editableConfig, redactedSecrets };
}

function retainTopLevelSecret({
  field,
  existing,
  entry,
}: {
  field: 'apiKey' | 'apiKeyHelper';
  existing: Readonly<Record<string, unknown>>;
  entry: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  if (typeof existing[field] !== 'string') {
    throw new ResponseError400BadRequest(
      field === 'apiKey'
        ? 'Stored API key is malformed; choose another authentication method'
        : 'Stored credential helper is malformed; choose another authentication method',
      {
        reason:
          field === 'apiKey'
            ? 'malformed_stored_api_key'
            : 'malformed_stored_api_key_helper',
      }
    );
  }
  if (entry[field] !== undefined) {
    throw new ResponseError400BadRequest(
      'Cannot retain and replace the same credential'
    );
  }
  return { ...entry, [field]: existing[field] };
}

function retainBedrockSecret({
  field,
  existing,
  entry,
}: {
  field: 'awsAuthRefresh' | 'awsCredentialExport';
  existing: Readonly<Record<string, unknown>>;
  entry: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  const existingBedrock = existing.bedrock;
  const nextBedrock = entry.bedrock;
  if (
    !isObjectRecord(existingBedrock) ||
    typeof existingBedrock[field] !== 'string'
  ) {
    throw new ResponseError400BadRequest(
      'Stored Bedrock credential helper is malformed; replace it',
      { reason: 'malformed_stored_bedrock_credential_helper' }
    );
  }
  if (!isObjectRecord(nextBedrock)) {
    throw new ResponseError400BadRequest(
      'Cannot retain a Bedrock credential without a Bedrock configuration'
    );
  }
  if (nextBedrock[field] !== undefined) {
    throw new ResponseError400BadRequest(
      'Cannot retain and replace the same credential'
    );
  }
  return {
    ...entry,
    bedrock: { ...nextBedrock, [field]: existingBedrock[field] },
  };
}

function retainStoredSecret({
  path,
  existing,
  entry,
}: {
  path: CustomModelSecretPath;
  existing: Readonly<Record<string, unknown>>;
  entry: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  if (path[0] === 'apiKey' || path[0] === 'apiKeyHelper') {
    return retainTopLevelSecret({ field: path[0], existing, entry });
  }
  if (path[0] === 'bedrock') {
    return retainBedrockSecret({ field: path[1], existing, entry });
  }
  if (path.length === 1) {
    if (
      entry.extraHeaders !== undefined ||
      existing.extraHeaders === undefined
    ) {
      throw new ResponseError400BadRequest(
        'Cannot retain and replace the same headers'
      );
    }
    return { ...entry, extraHeaders: existing.extraHeaders };
  }
  const name = path[1];
  const storedHeaders = existing.extraHeaders;
  const nextHeaders = entry.extraHeaders ?? {};
  if (
    !isObjectRecord(storedHeaders) ||
    typeof storedHeaders[name] !== 'string' ||
    !Object.hasOwn(storedHeaders, name) ||
    !isObjectRecord(nextHeaders) ||
    Object.keys(nextHeaders).some(
      (nextName) => nextName.toLowerCase() === name.toLowerCase()
    )
  ) {
    throw new ResponseError400BadRequest(
      'Cannot retain and replace the same header'
    );
  }
  return {
    ...entry,
    extraHeaders: { ...nextHeaders, [name]: storedHeaders[name] },
  };
}

/**
 * Display-safe mask for a stored API key. Env var references (`${VAR}`) are
 * returned verbatim since they name a variable rather than contain a secret;
 * literal keys are masked down to their last 4 characters.
 */
function maskApiKey(apiKey: string): string {
  if (ENV_VAR_REFERENCE_PATTERN.test(apiKey)) {
    return apiKey;
  }
  if (apiKey.length > 8) {
    return `••••${apiKey.slice(-4)}`;
  }
  return '••••';
}

function parseSingleCustomModel(entry: unknown) {
  if (!isObjectRecord(entry)) return undefined;
  try {
    const parsed = parseCustomModelsFromSettings([entry]) ?? [];
    return parsed.length === 1 ? parsed[0] : undefined;
  } catch (error) {
    logWarn('[Daemon] Failed to parse custom model settings entry', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

function buildSummaries(rawModels: unknown[]): DaemonCustomModelSummary[] {
  return rawModels.map((entry, rawIndex) => {
    const record = isObjectRecord(entry) ? entry : {};
    const apiKey = typeof record.apiKey === 'string' ? record.apiKey : '';
    return {
      rawIndex,
      model: typeof record.model === 'string' ? record.model : '',
      displayName:
        typeof record.displayName === 'string' ? record.displayName : undefined,
      provider: typeof record.provider === 'string' ? record.provider : '',
      baseUrl: typeof record.baseUrl === 'string' ? record.baseUrl : undefined,
      hasApiKey: apiKey.length > 0,
      apiKeyMask: apiKey.length > 0 ? maskApiKey(apiKey) : undefined,
      maxOutputTokens:
        typeof record.maxOutputTokens === 'number'
          ? record.maxOutputTokens
          : undefined,
      noImageSupport:
        typeof record.noImageSupport === 'boolean'
          ? record.noImageSupport
          : undefined,
      hasBedrockConfig: isObjectRecord(record.bedrock),
      isValid: parseSingleCustomModel(entry) !== undefined,
      ...getEditableConfig(omitAzureCustomModelFallback(record)),
    };
  });
}

function getRawCustomModels(raw: Record<string, unknown>): unknown[] {
  return Array.isArray(raw.customModels) ? [...raw.customModels] : [];
}

async function readRawCustomModels(
  settingsManager: SettingsManager
): Promise<unknown[]> {
  return getRawCustomModels(await settingsManager.readUserSettingsJsonRaw());
}

async function getOrgModelPolicy(
  settingsManager: SettingsManager
): Promise<ModelPolicy | undefined> {
  const hierarchy = await settingsManager.getSettingsHierarchyWithAttribution();
  const { settings } = mergeHierarchyWithChain(hierarchy);
  return settings.general?.modelPolicy;
}

function assertWriteAllowedByPolicy(
  policy: ModelPolicy | undefined,
  baseUrl: string | undefined,
  isBedrock: boolean
): void {
  const decision = validateModelAccess({
    model: { id: '', isCustom: true, customModel: { baseUrl } },
    policy,
  });
  if (!decision.allowed && decision.reason === CUSTOM_MODELS_BLOCKED_MESSAGE) {
    throw new ResponseError403Forbidden(
      'Custom models are disabled by your organization policy'
    );
  }
  if (
    policy?.allowedBaseUrls &&
    policy.allowedBaseUrls.length > 0 &&
    isBedrock &&
    (!baseUrl ||
      findUnresolvedEnvVarRefs({ bedrockEndpoint: baseUrl }).length > 0)
  ) {
    throw new ResponseError403Forbidden(
      'Cannot verify the Bedrock endpoint against your organization allowlist. Set bedrock.bedrockBaseUrl or bedrock.awsRegion and try again'
    );
  }
  if (!decision.allowed) {
    throw new ResponseError403Forbidden(
      'Base URL is not allowed by your organization policy'
    );
  }
}

function buildMutationResult(rawModels: unknown[]) {
  return {
    success: true as const,
    models: buildSummaries(rawModels),
    revision: getRevision(rawModels),
  };
}

/**
 * Looks up the raw entry at rawIndex, enforcing the expectedModel
 * concurrency guard with the same normalization buildSummaries uses
 * (a missing/non-string `model` compares as ''). Malformed non-object rows
 * are returned as an empty record so invalid entries listed in the UI can
 * still be repaired or deleted instead of being stuck behind an error.
 */
function getMatchingEntry(
  rawModels: unknown[],
  rawIndex: number,
  expectedModel: string | undefined
): Record<string, unknown> {
  if (
    !Number.isInteger(rawIndex) ||
    rawIndex < 0 ||
    rawIndex >= rawModels.length
  ) {
    throw new ResponseError404NotFound('Custom model entry not found');
  }
  const existing = rawModels[rawIndex];
  const record = isObjectRecord(existing) ? existing : {};
  const currentModel = typeof record.model === 'string' ? record.model : '';
  if (expectedModel !== undefined && currentModel !== expectedModel) {
    throw new CustomModelsConflictError(
      'Custom models changed on disk; refresh and try again'
    );
  }
  return record;
}

/**
 * Lists the `customModels` entries from the raw user-level settings.json
 * with API keys redacted. Entries from other settings levels (project,
 * legacy config.json) are intentionally excluded: this surface manages only
 * the user file the desktop app can safely write to.
 */
export async function listCustomModels(): Promise<DaemonListCustomModelsResult> {
  await waitForConnectedModelProvidersSync();
  const settingsManager = SettingsManager.getInstance();
  const rawModels = await readRawCustomModels(settingsManager);
  return {
    models: buildSummaries(rawModels),
    revision: getRevision(rawModels),
  };
}

export async function upsertCustomModel(
  params: DaemonUpsertCustomModelRequestParams
): Promise<DaemonUpsertCustomModelResult> {
  const settingsManager = SettingsManager.getInstance();
  const policy = await getOrgModelPolicy(settingsManager);
  return await settingsManager.mutateUserSettingsJsonRaw((raw) => {
    const rawModels = getRawCustomModels(raw);
    if (params.expectedRevision !== undefined) {
      assertRevision(rawModels, params.expectedRevision);
    }
    const existing: Record<string, unknown> =
      params.rawIndex !== undefined
        ? {
            ...getMatchingEntry(
              rawModels,
              params.rawIndex,
              params.expectedModel
            ),
          }
        : {};

    let entry: Record<string, unknown>;
    if (params.configuration !== undefined) {
      if (params.expectedRevision === undefined) {
        throw new ResponseError400BadRequest(
          'Reload custom models before editing configuration'
        );
      }
      entry = { ...params.configuration };
      for (const path of params.preservedSecrets ?? []) {
        if (params.rawIndex === undefined) {
          throw new ResponseError400BadRequest(
            'Only an existing model can retain stored credentials'
          );
        }
        entry = retainStoredSecret({ path, existing, entry });
      }
      const validated = AuthoredCustomModelConfigurationSchema.safeParse(entry);
      if (!validated.success) {
        // Schema messages can include rejected input. Do not echo credentials.
        throw new ResponseError400BadRequest(
          'Custom model configuration is invalid; check field names and values',
          {
            reason: 'invalid_custom_model_configuration',
          }
        );
      }
      entry = withAzureCustomModelFallback(validated.data);
      // Public replacement edits cannot author or erase internal harness settings.
      for (const field of Object.keys(InternalCustomModelFieldsSchema.shape)) {
        if (existing[field] !== undefined) entry[field] = existing[field];
      }
    } else {
      entry = existing;
      const model = params.model.trim();
      if (!model) {
        throw new ResponseError400BadRequest('Model ID cannot be empty');
      }
      entry.model = model;

      entry.provider = parseCustomModelProvider(params.provider);

      if (params.displayName !== undefined) {
        const displayName = params.displayName.trim();
        if (displayName) {
          entry.displayName = displayName;
        } else {
          delete entry.displayName;
        }
      }

      if (params.baseUrl !== undefined) {
        const baseUrl = params.baseUrl.trim();
        if (baseUrl) {
          if (!URL.canParse(baseUrl)) {
            throw new ResponseError400BadRequest(
              'Base URL must be a valid URL',
              { reason: CUSTOM_MODEL_BASE_URL_INVALID_REASON }
            );
          }
          entry.baseUrl = baseUrl;
        } else {
          delete entry.baseUrl;
        }
      }

      if (params.apiKey !== undefined && params.apiKey.trim().length > 0) {
        entry.apiKey = params.apiKey.trim();
      }

      if (params.maxOutputTokens === null) {
        delete entry.maxOutputTokens;
      } else if (params.maxOutputTokens !== undefined) {
        entry.maxOutputTokens = params.maxOutputTokens;
      }

      if (params.noImageSupport === null) {
        delete entry.noImageSupport;
      } else if (params.noImageSupport !== undefined) {
        entry.noImageSupport = params.noImageSupport;
      }

      const hasBedrockConfig = isObjectRecord(entry.bedrock);
      if (!hasBedrockConfig) {
        if (typeof entry.baseUrl !== 'string' || entry.baseUrl.length === 0) {
          throw new ResponseError400BadRequest('Base URL is required', {
            reason: CUSTOM_MODEL_BASE_URL_INVALID_REASON,
          });
        }
      }
      // Validate without resolving a credential reference, which may only exist
      // in the terminal that eventually uses this configuration.
      if (!parseSingleCustomModel({ ...entry, apiKey: undefined })) {
        throw new ResponseError400BadRequest(
          'Custom model configuration is invalid'
        );
      }
    }

    if (
      isPlaceholderCustomModelApiKey(
        typeof entry.apiKey === 'string' ? entry.apiKey : undefined
      )
    ) {
      throw new ResponseError400BadRequest(
        'Custom model configuration is invalid'
      );
    }

    // Derive the policy URL from the parsed entry so Bedrock entries (which
    // have no baseUrl) are checked against the allowlist too.
    // Entries are written to user settings, a source whose references expand,
    // so the policy sees the endpoint the resolver will actually use.
    const parsedPolicyModel = policy?.allowedBaseUrls?.length
      ? parseSingleCustomModel({ ...entry, apiKey: undefined })
      : undefined;
    const policyModel = parsedPolicyModel
      ? expandCustomModelEnvRefs(parsedPolicyModel)
      : undefined;
    assertWriteAllowedByPolicy(
      policy,
      getCustomModelPolicyBaseUrl(policyModel, getProcessEnvironment()),
      isObjectRecord(entry.bedrock)
    );

    const nextModels = [...rawModels];
    if (params.rawIndex !== undefined) {
      nextModels[params.rawIndex] = entry;
    } else {
      nextModels.push(entry);
    }

    return {
      patch: { customModels: nextModels },
      result: buildMutationResult(nextModels),
    };
  });
}

/**
 * Resolves one user-settings entry to the runtime model a session builds from
 * it, with env references expanded, for daemon.test_custom_model. Throws 404
 * when the entry is gone, a conflict when it changed, 400 when the entry is
 * not a usable configuration, and 403 when organization policy no longer
 * admits it, before any credential helper or provider request runs.
 */
export async function resolveCustomModelForTest(
  params: DaemonTestCustomModelRequestParams
): Promise<CustomModel> {
  const settingsManager = SettingsManager.getInstance();
  const policy = await getOrgModelPolicy(settingsManager);
  const rawModels = await readRawCustomModels(settingsManager);
  if (params.expectedRevision !== undefined) {
    assertRevision(rawModels, params.expectedRevision);
  }
  const entry = getMatchingEntry(
    rawModels,
    params.rawIndex,
    params.expectedModel
  );
  // Parsing the list up to this entry keeps the per-name index, and so the
  // model id, that the full list assigns it.
  const model =
    parseSingleCustomModel(entry) &&
    parseCustomModelsFromSettings(rawModels.slice(0, params.rawIndex + 1))?.at(
      -1
    );
  if (!model) {
    throw new ResponseError400BadRequest(
      'Custom model configuration is invalid',
      { reason: 'invalid_custom_model_configuration' }
    );
  }
  const expanded = expandCustomModelEnvRefs(model);
  assertWriteAllowedByPolicy(
    policy,
    getCustomModelPolicyBaseUrl(expanded, getProcessEnvironment()),
    isObjectRecord(entry) && isObjectRecord(entry.bedrock)
  );
  return expanded;
}

/** Editors must pass expectedRevision; omission preserves legacy identity-only deletes. */
export async function deleteCustomModel(
  params: DaemonDeleteCustomModelRequestParams
): Promise<DaemonDeleteCustomModelResult> {
  const settingsManager = SettingsManager.getInstance();
  return await settingsManager.mutateUserSettingsJsonRaw((raw) => {
    const rawModels = getRawCustomModels(raw);
    if (params.expectedRevision !== undefined) {
      assertRevision(rawModels, params.expectedRevision);
    }
    getMatchingEntry(rawModels, params.rawIndex, params.expectedModel);

    const nextModels = rawModels.filter(
      (_, index) => index !== params.rawIndex
    );
    return {
      patch: { customModels: nextModels.length > 0 ? nextModels : undefined },
      result: buildMutationResult(nextModels),
    };
  });
}

async function providerState(
  manager: SettingsManager,
  raw?: Record<string, unknown>
) {
  const user = raw ?? (await manager.readUserSettingsJsonRaw());
  if (!getFlag(FactoryFeatureFlags.ByokProviders))
    throw new ResponseError400BadRequest('Provider management is disabled');
  if (user.modelProviders !== undefined && !Array.isArray(user.modelProviders))
    throw new ResponseError400BadRequest(
      'Repair the provider collection before editing'
    );
  const providers: unknown[] = user.modelProviders ?? [];
  const counts = new Map<string, number>();
  for (const entry of providers) {
    if (isObjectRecord(entry) && typeof entry.id === 'string')
      counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
  }
  const validIndexes = new Set<number>();
  const records = providers.flatMap((entry, index) => {
    const parsed = ModelProviderAuthoringSchema.safeParse(entry);
    if (
      !parsed.success ||
      !isModelProviderTypeEnabled(parsed.data.type) ||
      counts.get(parsed.data.id) !== 1
    )
      return [];
    const { editableConfig, redactedSecrets } = getEditableConfig(parsed.data, [
      'id',
      'type',
      'models',
      'modelOverrides',
      'wire',
    ]);
    const record = ModelProviderConfigurationSchema.safeParse(editableConfig);
    if (record.success) validIndexes.add(index);
    return record.success ? [{ ...record.data, redactedSecrets }] : [];
  });
  const invalidProviders: NonNullable<
    DaemonListModelProvidersResult['invalidProviders']
  > = providers.flatMap((entry, index) =>
    validIndexes.has(index)
      ? []
      : [
          {
            index,
            reason:
              isObjectRecord(entry) &&
              typeof entry.id === 'string' &&
              (counts.get(entry.id) ?? 0) > 1
                ? 'duplicate'
                : 'invalid',
            entryFingerprint: getRevision([index, entry]),
          },
        ]
  );
  return {
    providers,
    records,
    invalidProviders,
    revision: getRevision(providers),
  };
}

function providerIndex(providers: unknown[], id: string): number {
  const matches = providers.flatMap((entry, index) =>
    isObjectRecord(entry) && entry.id === id ? [index] : []
  );
  if (matches.length > 1)
    throw new CustomModelsConflictError(
      'Provider identity is ambiguous; repair the settings file'
    );
  return matches[0] ?? -1;
}

function providerCandidate(
  state: Awaited<ReturnType<typeof providerState>>,
  params: ReturnType<typeof DaemonUpsertModelProviderRequestParamsSchema.parse>
) {
  assertRevision(state.providers, params.expectedRevision);
  const id = params.configuration.id;
  const index =
    typeof id === 'string' ? providerIndex(state.providers, id) : -1;
  const existing = index === -1 ? undefined : state.providers[index];
  if (
    existing !== undefined &&
    !ModelProviderAuthoringSchema.safeParse(existing).success
  )
    throw new ResponseError400BadRequest(
      'Unsupported provider configuration cannot be replaced'
    );
  let entry = { ...params.configuration };
  for (const path of params.preservedSecrets ?? []) {
    if (!isObjectRecord(existing))
      throw new ResponseError400BadRequest(
        'Only a stored provider can retain credentials'
      );
    entry = retainStoredSecret({ path, existing, entry });
  }
  const parsed = ModelProviderAuthoringSchema.safeParse(entry);
  if (
    !parsed.success ||
    !isModelProviderTypeEnabled(parsed.data.type) ||
    deriveProviderConfigurations({ ...parsed.data, models: undefined }) ===
      undefined ||
    (parsed.data.type === ByokProviderType.Azure &&
      !CustomModelConfigurationSchema.safeParse(
        getAzureProviderModelCandidate(parsed.data)
      ).success)
  )
    throw new ResponseError400BadRequest('Provider configuration is invalid');
  if (isObjectRecord(existing) && existing.type !== parsed.data.type)
    throw new ResponseError400BadRequest(
      'Provider type is immutable; add a new provider instead'
    );
  return { configuration: parsed.data, index };
}

function providerLevels(
  record: ModelProviderConfiguration,
  {
    unfiltered = false,
    policy,
  }: { unfiltered?: boolean; policy?: ModelPolicy } = {}
) {
  return materializeModelProviders<SettingsHierarchyLevel>([
    {
      level: SettingsLevel.User,
      origin: SettingsOrigin.UserSettings,
      label: 'user',
      settings: {
        general: {
          modelPolicy: policy,
          modelProviders: [
            {
              ...record,
              ...(record.type === ByokProviderType.Bedrock
                ? { bedrock: { ...record.bedrock, requestMetadata: undefined } }
                : {}),
              ...(unfiltered ? { models: undefined } : {}),
            },
          ],
        },
      },
    },
  ]);
}

function providerModels(
  record: ModelProviderConfiguration,
  options: { unfiltered?: boolean; policy?: ModelPolicy } = {}
) {
  return providerLevels(record, options).flatMap(
    (level) => level.settings.general?.customModels ?? []
  );
}

/**
 * The image models a candidate provider would add to the `generate_image`
 * catalog, as preview rows marked `supportsImageGeneration`. Only rows the
 * org admits are listed, because the image catalog has no disabled state.
 */
function providerImagePreview(
  levels: readonly SettingsHierarchyLevel[],
  modelPolicy: ModelPolicy | undefined,
  general: GeneralSettings | undefined
): ModelInfo[] {
  if (general?.imageGenerationEnabled === false) return [];
  const offered = new Set(
    levels.flatMap((level) => level.modelCatalog?.image ?? [])
  );
  return getImageModelCatalog(levels, {
    modelPolicy,
    imageGenerationAllowedModelIds: general?.imageGenerationAllowedModelIds,
  })
    .filter((row) => offered.has(row))
    .map((row) => ({
      id: row.id,
      displayName: row.displayName,
      shortDisplayName: row.config.shortName,
      modelProvider: getImageModelTransportProvider(row.config.id),
      supportedReasoningEfforts: [],
      defaultReasoningEffort: ReasoningEffort.None,
      isCustom: true,
      supportsImageGeneration: true,
    }));
}

function assertProviderAdmission(
  policy: ModelPolicy | undefined,
  candidate: ModelProviderConfiguration
) {
  const models = providerModels(candidate);
  for (const model of models.length
    ? models
    : [providerModels(candidate, { unfiltered: true })[0]]) {
    const expanded = model ? expandCustomModelEnvRefs(model) : undefined;
    assertWriteAllowedByPolicy(
      policy,
      getCustomModelPolicyBaseUrl(expanded, getProcessEnvironment()),
      candidate.type === 'bedrock'
    );
  }
}

export async function manageModelProviders({
  request,
  canWrite,
  isCurrent,
}: {
  request: ReturnType<typeof DaemonModelProviderRequestSchema.parse>;
  canWrite: () => boolean;
  isCurrent: () => boolean;
}) {
  if (!getFlag(FactoryFeatureFlags.ByokProviders))
    throw new ResponseError400BadRequest('Provider management is disabled');
  const manager = SettingsManager.getInstance();
  const state = await providerState(manager);
  if (!isCurrent()) throw new ResponseError403Forbidden('Connection changed');
  if (request.method === DaemonSettingsMethod.LIST_MODEL_PROVIDERS)
    return {
      providers: state.records,
      invalidProviders: state.invalidProviders,
      revision: state.revision,
    };
  if (request.method === DaemonSettingsMethod.PREVIEW_MODEL_PROVIDER) {
    const { configuration } = providerCandidate(state, request.params);
    const policy = await getOrgModelPolicy(manager);
    const models = providerModels(configuration, { policy }).map((model) =>
      expandCustomModelEnvRefs(model)
    );
    const catalog = await resolveDaemonModelCatalog({
      customModels: models,
      modelPolicy: policy,
      // Organization overrides only change Auto Model rows, which the
      // response below drops.
      organizationAutoModelCandidates: NO_ORGANIZATION_AUTO_MODEL_CANDIDATES,
      includeDisabled: true,
    });
    if (!getFlag(FactoryFeatureFlags.ByokProviders))
      throw new ResponseError400BadRequest('Provider management is disabled');
    if (!isCurrent()) throw new ResponseError403Forbidden('Connection changed');
    // Materialize again: the catalog request can refresh feature flags.
    const levels = providerLevels(configuration, { policy });
    const ids = new Set(
      levels.flatMap((level) =>
        (level.settings.general?.customModels ?? []).map((model) => model.id)
      )
    );
    return [
      ...catalog.models.filter((model) => ids.has(model.id)),
      ...providerImagePreview(
        levels,
        policy,
        (await manager.getResolvedSettings()).general
      ),
    ];
  }
  if (!canWrite())
    throw new ResponseError403Forbidden('Provider settings are read-only');
  const mutation = await manager.mutateLevelSettingsJsonRaw(
    SettingsLevel.User,
    async (raw) => {
      const fresh = await providerState(manager, raw);
      assertRevision(fresh.providers, request.params.expectedRevision);
      const candidate =
        request.method === DaemonSettingsMethod.UPSERT_MODEL_PROVIDER
          ? providerCandidate(fresh, request.params)
          : undefined;
      const index =
        request.method === DaemonSettingsMethod.DELETE_MODEL_PROVIDER_ENTRY
          ? request.params.index
          : request.method === DaemonSettingsMethod.DELETE_MODEL_PROVIDER
            ? providerIndex(fresh.providers, request.params.id)
            : (candidate?.index ?? -1);
      if (request.method === DaemonSettingsMethod.DELETE_MODEL_PROVIDER_ENTRY) {
        const entry = fresh.invalidProviders.find((row) => row.index === index);
        if (!entry)
          throw new ResponseError400BadRequest(
            'Only invalid provider entries can be deleted by index'
          );
        if (entry.entryFingerprint !== request.params.expectedEntryFingerprint)
          throw new CustomModelsConflictError(
            'Provider entry changed; refresh and try again'
          );
      }
      if (!candidate && index === -1)
        throw new ResponseError404NotFound('Provider not found');
      const checkAuthority = () => {
        if (
          !isCurrent() ||
          !canWrite() ||
          !getFlag(FactoryFeatureFlags.ByokProviders)
        )
          throw new ResponseError403Forbidden(
            'Provider write authority changed'
          );
        if (candidate && !manager.isOrgPolicyAuthoritative())
          throw new ResponseError403Forbidden(
            'Organization policy is unavailable'
          );
      };
      const policy = candidate ? await getOrgModelPolicy(manager) : undefined;
      checkAuthority();
      if (candidate) assertProviderAdmission(policy, candidate.configuration);
      const version = manager.getOrgAuthoritySnapshot().version;
      const generation = getFeatureFlagsGeneration();
      const next = [...fresh.providers];
      if (candidate)
        next[index === -1 ? next.length : index] = candidate.configuration;
      else next.splice(index, 1);
      return {
        patch: { modelProviders: next.length ? next : undefined },
        result: undefined,
        beforeCommit: async () => {
          checkAuthority();
          if (candidate)
            assertProviderAdmission(
              await getOrgModelPolicy(manager),
              candidate.configuration
            );
        },
        commitCheck: () =>
          isCurrent() &&
          canWrite() &&
          getFlag(FactoryFeatureFlags.ByokProviders) &&
          version === manager.getOrgAuthoritySnapshot().version &&
          generation === getFeatureFlagsGeneration() &&
          (!candidate || manager.isOrgPolicyAuthoritative())
            ? true
            : RawSettingsMutationRejection.Superseded,
      };
    }
  );
  if (mutation.write.kind === 'rejected')
    throw new CustomModelsConflictError(
      'Provider settings changed before commit'
    );
  const updated = await providerState(manager);
  if (!isCurrent()) throw new ResponseError403Forbidden('Connection changed');
  return {
    success: true,
    providers: updated.records,
    invalidProviders: updated.invalidProviders,
    revision: updated.revision,
  };
}
