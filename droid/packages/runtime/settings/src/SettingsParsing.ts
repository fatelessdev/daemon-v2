import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import { z } from 'zod';

import {
  ENV_VAR_REFERENCE_REGEX_SOURCE,
  GeneralSettingsSchema,
  HookSettingsSchema,
  InternalCustomModelFieldsSchema,
  ManagedCustomModelSchema,
  McpConfigSchema,
  type CustomModel,
  type CustomModelBedrockConfig,
  type CustomModelSettings,
  type GeneralSettings,
  type ManagedCustomModel,
  type McpSettings,
} from '@factory/common/settings';
import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  CustomModelAuthModeSchema,
  CustomModelBedrockAuthMethodSchema,
  CustomModelBedrockRequestMetadataSchema,
  CustomModelConfigurationSchema,
  CustomModelCredentialSourceSchema,
  CustomModelProviderSchema,
  isPlaceholderCustomModelApiKey,
  type CustomModelConfiguration,
} from '@factory/droid-sdk-core/protocol/settings';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn, logWarnOnce } from '@factory/logging';
import { MetaError, ResponseError400BadRequest } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';
import {
  CREDENTIAL_SOURCE_BASE_URLS,
  parseBuiltInModelID,
  parseReasoningEffort,
} from '@factory/utils/llm';
import {
  buildCustomModelId,
  getStableCustomModelEntries,
} from '@factory/utils/models';

import {
  LEGACY_SESSION_FIELDS,
  LEGACY_SHOW_ROUTED_MODEL_FIELD,
} from './constants';
import { SettingsOrigin } from './enums';
import { getProcessEnvironmentVariable } from '../../environment/src';

import type { UnresolvedCustomModelCredential } from './types';

export function isPluginOrigin(origin: SettingsOrigin): boolean {
  return (
    origin === SettingsOrigin.OrgPlugin ||
    origin === SettingsOrigin.ProjectPlugin ||
    origin === SettingsOrigin.UserPlugin
  );
}

/**
 * Origins allowed to select credential helpers and provider destinations.
 * A `credentialSource` spends a Factory-managed credential on the user's
 * behalf, so only the user's own settings (and rows generated from them) may
 * claim it.
 */
export function getCustomModelCredentialTrust(
  origin: SettingsOrigin | undefined
) {
  const allowCredentialSource =
    origin === SettingsOrigin.UserSettings ||
    origin === SettingsOrigin.RuntimeGenerated;
  const allowCommands =
    allowCredentialSource ||
    origin === SettingsOrigin.OrgRemote ||
    origin === SettingsOrigin.OrgPlugin;
  return {
    allowCommands,
    allowCredentialSource,
    allowEnvRefs: allowCommands || origin === SettingsOrigin.Runtime,
  };
}

/**
 * Expand `${VAR}` references in a settings value. Unresolved references are
 * left as the literal `${VAR}` so callers can detect and report them rather
 * than silently substituting an empty string.
 */
export function expandSettingsEnvVarRefs(value: string): string {
  return value.replace(
    new RegExp(ENV_VAR_REFERENCE_REGEX_SOURCE, 'g'),
    (match: string, envVarName: string) =>
      getProcessEnvironmentVariable(envVarName) ?? match
  );
}

/**
 * The counterpart to `expandSettingsEnvVarRefs`: finds the references that
 * survived expansion, meaning the machine never had those variables set.
 *
 * Callers are expected to refuse the value rather than pass it on. A literal
 * `${VAR}` handed to a third party turns a configuration mistake into an opaque
 * downstream failure -- an AWS "not a valid hostname component" error, a 401
 * from a collector, a DNS lookup for a host named `${VAR}` -- none of which
 * name the variable that is actually missing.
 *
 * Keyed by field so the caller can tell the operator *which* setting is broken.
 */
export function findUnresolvedEnvVarRefs(
  fields: Record<string, string | undefined>
): { field: string; envVar: string }[] {
  const unresolved: { field: string; envVar: string }[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (!value) continue;
    for (const match of value.matchAll(
      new RegExp(ENV_VAR_REFERENCE_REGEX_SOURCE, 'g')
    )) {
      const envVar = match[1];
      if (envVar !== undefined) unresolved.push({ field, envVar });
    }
  }
  return unresolved;
}

export function isObjectRecord(
  value: unknown
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const KNOWN_HOOK_KEYS = new Set(Object.keys(HookSettingsSchema.shape));

/**
 * `HookSettingsSchema` is non-strict, so unrecognized event keys (usually a
 * misspelled event name) are dropped on parse. Warn so the author learns their
 * hook was ignored, once per process for the same source and keys.
 */
export function warnOnUnknownHookEventKeys(
  raw: unknown,
  context: Record<string, unknown>
): void {
  if (!isObjectRecord(raw)) return;
  const unknownKeys = Object.keys(raw).filter(
    (key) => !KNOWN_HOOK_KEYS.has(key)
  );
  if (unknownKeys.length === 0) return;
  // Settings files are re-parsed on every settings load, which a busy daemon
  // does every few seconds; an unchanged file would repeat the same warning.
  logWarnOnce(
    `unknown-hook-keys:${JSON.stringify([context, unknownKeys])}`,
    'Ignoring unknown hook event keys',
    { ...context, keys: unknownKeys }
  );
}

/**
 * Validates request metadata, expanding `${VAR}` references in both keys and
 * values with `expand`. Parsing leaves the references literal; only
 * `expandCustomModelEnvRefs` supplies a real expander, because whether a
 * reference may be expanded depends on which settings source it came from.
 *
 * Deliberately never throws. It owns semantic validation for both canonical
 * and historical configurations after the
 * historical adapter performs only shape coercion. Throwing here would make
 * `loadGeneralFromFile` discard the entire settings file.
 *
 * AWS-limit violations are therefore carried through and rejected per-model
 * at request time by `assertBedrockRequestMetadataUsable`, matching
 * how unresolved references and the sibling `awsRegion` / `awsProfile` /
 * `bedrockBaseUrl` fields already behave. Warn-and-ignore mirrors the invalid
 * `hooks` section in `FactorySettingsFolder.loadHooksFromFile`.
 */
function parseBedrockRequestMetadata(
  value: unknown,
  model: string,
  expand: (text: string) => string = (literal) => literal
): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;

  const drop = (violation: string): undefined => {
    logWarn('[SettingsParsing] Ignoring bedrock requestMetadata', {
      modelId: model,
      reason: violation,
    });
    return undefined;
  };

  const shape = CustomModelBedrockRequestMetadataSchema.safeParse(value);
  if (!shape.success) {
    return drop('must be an object mapping string keys to string values');
  }

  const metadata = new Map<string, string>();
  for (const [key, entry] of Object.entries(shape.data)) {
    const expandedKey = expand(key);
    // A `__proto__` own property cannot survive the plain-object rebuilds
    // downstream (the `GeneralSettingsSchema` record parse drops it), so the
    // tag would silently vanish after this function reports success. Refuse
    // it loudly instead, like every other unrepresentable shape here.
    if (expandedKey === '__proto__') {
      return drop(`key "${expandedKey}" cannot be a metadata key`);
    }
    // Distinct keys can expand onto each other; last-write-wins would drop an
    // attribution tag the customer expects to see in their cost report.
    if (metadata.has(expandedKey)) {
      return drop(`key "${expandedKey}" is set twice after expansion`);
    }
    metadata.set(expandedKey, expand(entry));
  }
  if (metadata.size === 0) return undefined;
  return Object.fromEntries(metadata);
}

/**
 * Expands `${VAR}` references in the plain bedrock config fields, mirroring
 * the `apiKey` expansion. `awsAuthRefresh` / `awsCredentialExport` are
 * intentionally NOT expanded: they run with `shell: true`, so the shell
 * substitutes `${VAR}` at run time against the child environment (which
 * includes the injected `AWS_PROFILE`).
 */
function parseHistoricalCustomModelBedrockConfig(
  value: unknown,
  model: string
): CustomModelBedrockConfig | undefined {
  if (!isObjectRecord(value)) return undefined;
  const literalString = (field: unknown): string | undefined =>
    typeof field === 'string' ? field : undefined;
  const requestMetadata = CustomModelBedrockRequestMetadataSchema.safeParse(
    value.requestMetadata
  );
  const authMethod = CustomModelBedrockAuthMethodSchema.safeParse(
    value.authMethod
  );
  if (value.requestMetadata !== undefined && !requestMetadata.success) {
    logWarn('[SettingsParsing] Ignoring historical bedrock requestMetadata', {
      modelId: model,
      reason: 'must be an object mapping string keys to string values',
    });
  }
  return {
    authMethod: authMethod.success ? authMethod.data : undefined,
    awsProfile: literalString(value.awsProfile),
    awsRegion: literalString(value.awsRegion),
    bedrockBaseUrl: literalString(value.bedrockBaseUrl),
    awsAuthRefresh: literalString(value.awsAuthRefresh),
    awsCredentialExport: literalString(value.awsCredentialExport),
    requestMetadata: requestMetadata.data,
  };
}

function tryParseCustomModelProvider(provider: string) {
  return CustomModelProviderSchema.safeParse(
    provider.toLowerCase().replaceAll('_', '-')
  );
}

export function parseCustomModelProvider(
  provider: string
): CustomModelConfiguration['provider'] {
  const parsed = tryParseCustomModelProvider(provider);
  if (!parsed.success) {
    throw new ResponseError400BadRequest('Unsupported custom model provider');
  }
  return parsed.data;
}

function parseFileEditToolProfile(value: unknown) {
  if (value === undefined) return undefined;
  const result =
    InternalCustomModelFieldsSchema.shape.fileEditToolProfile.safeParse(value);
  if (result.success) return result.data;
  logWarn('Ignoring unsupported custom model file edit tool profile');
  return undefined;
}

function customModelProviderSupportsImagesByDefault(provider: string): boolean {
  const parsed = parseCustomModelProvider(provider);
  switch (parsed) {
    case ModelProvider.OPENAI:
    case ModelProvider.ANTHROPIC:
    case ModelProvider.BEDROCK_CONVERSE:
      return true;
    case ModelProvider.GENERIC_CHAT_COMPLETION_API:
      return false;
    default:
      return assertNever(parsed);
  }
}

export function parseJsoncObjectFile(
  content: string,
  settingsPath: string,
  source: string
): Record<string, unknown> {
  const parseErrors: ParseError[] = [];
  const parsed = parseJsonc(content, parseErrors);

  if (parseErrors.length > 0) {
    logWarn('[SettingsParsing] Malformed settings file', {
      path: settingsPath,
      source,
      cause: parseErrors,
    });
    throw new MetaError(`${source} file contains invalid JSON/JSONC`, {
      path: settingsPath,
    });
  }

  if (!isObjectRecord(parsed)) {
    throw new MetaError(`${source} file must contain a JSON object`, {
      path: settingsPath,
    });
  }

  return parsed;
}

const LegacyCustomModelSchema = z
  .object({
    model: z.string(),
    provider: z.string(),
  })
  .passthrough();

/**
 * Historical settings.json tolerance only. Canonical configurations never
 * enter this projection, so legacy coercions cannot redefine JSON authoring.
 */
function parseLegacyCustomModel({
  raw: m,
  index,
  displayName,
  defaultId,
}: {
  raw: z.infer<typeof LegacyCustomModelSchema>;
  index: number;
  displayName: string;
  defaultId: string;
}): ManagedCustomModel {
  const model = m.model;
  const baseUrl = typeof m.baseUrl === 'string' ? m.baseUrl : undefined;
  const apiKey = typeof m.apiKey === 'string' ? m.apiKey : undefined;
  // Not `${VAR}`-expanded: the command runs under `shell: true`, so the shell
  // substitutes any `${VAR}` at run time against the child environment. Same
  // treatment as the bedrock `awsAuthRefresh` / `awsCredentialExport` hooks.
  const apiKeyHelper =
    typeof m.apiKeyHelper === 'string' ? m.apiKeyHelper : undefined;
  const authModeResult = CustomModelAuthModeSchema.safeParse(m.authMode);
  const credentialSourceResult = CustomModelCredentialSourceSchema.safeParse(
    m.credentialSource
  );
  const id = typeof m.id === 'string' ? m.id : defaultId;

  return {
    model,
    id,
    index: typeof m.index === 'number' ? m.index : index,
    baseUrl,
    apiKey,
    apiKeyHelper,
    apiKeyHelperTtlMs:
      typeof m.apiKeyHelperTtlMs === 'number' &&
      Number.isInteger(m.apiKeyHelperTtlMs) &&
      m.apiKeyHelperTtlMs > 0
        ? m.apiKeyHelperTtlMs
        : undefined,
    credentialSource: credentialSourceResult.success
      ? credentialSourceResult.data
      : undefined,
    authMode: authModeResult.success ? authModeResult.data : undefined,
    displayName,
    maxContextLimit:
      typeof m.maxContextLimit === 'number' ? m.maxContextLimit : undefined,
    enableThinking:
      typeof m.enableThinking === 'boolean' ? m.enableThinking : undefined,
    thinkingMaxTokens:
      typeof m.thinkingMaxTokens === 'number' ? m.thinkingMaxTokens : undefined,
    maxOutputTokens:
      typeof m.maxOutputTokens === 'number' ? m.maxOutputTokens : undefined,
    reasoningEffort:
      typeof m.reasoningEffort === 'string'
        ? parseReasoningEffort(m.reasoningEffort)
        : undefined,
    // Historical rows kept any object here and requests spread it as-is, so
    // non-string header values and arrays must survive unchanged.
    extraHeaders:
      typeof m.extraHeaders === 'object' && m.extraHeaders !== null
        ? (m.extraHeaders as Record<string, string>)
        : undefined,
    extraArgs:
      typeof m.extraArgs === 'object' && m.extraArgs !== null
        ? (m.extraArgs as Record<string, unknown>)
        : undefined,
    bedrock: parseHistoricalCustomModelBedrockConfig(m.bedrock, model),
    baseModelId: parseBuiltInModelID(m.baseModelId),
    useInRouter: typeof m.useInRouter === 'boolean' ? m.useInRouter : undefined,
    fileEditToolProfile: parseFileEditToolProfile(m.fileEditToolProfile),
    // Only an explicit true disabled images; any other present value kept them.
    noImageSupport:
      m.noImageSupport === undefined ? undefined : m.noImageSupport === true,
    provider: parseCustomModelProvider(m.provider),
  };
}

function materializeCustomModel({
  configuration,
  index,
  displayName,
  defaultId,
}: {
  configuration: ManagedCustomModel;
  index: number;
  displayName: string;
  defaultId: string;
}): CustomModel {
  const bedrock = configuration.bedrock;
  return {
    ...configuration,
    id: configuration.id ?? defaultId,
    index: configuration.index ?? index,
    displayName,
    noImageSupport:
      configuration.noImageSupport ??
      !customModelProviderSupportsImagesByDefault(configuration.provider),
    bedrock: bedrock && {
      ...bedrock,
      requestMetadata: parseBedrockRequestMetadata(
        bedrock.requestMetadata,
        configuration.model
      ),
    },
  };
}

/**
 * Holds the model as it was before `${VAR}` expansion. A non-enumerable
 * symbol property keeps it out of JSON, equality checks and the settings
 * schemas; merging hands models over by reference, so it survives.
 */
const UNEXPANDED_CUSTOM_MODEL = Symbol('unexpandedCustomModel');

/** Names the credential fields of `model` that still hold `${VAR}` references. */
export function findCustomModelEnvRefFields(model: CustomModel): string[] {
  const bedrock = model.bedrock;
  const fields: Record<string, string | undefined> = {
    apiKey: model.apiKey,
    extraHeaders: Object.values(model.extraHeaders ?? {})
      .filter((value) => typeof value === 'string')
      .join('\n'),
    'bedrock.awsProfile': bedrock?.awsProfile,
    'bedrock.awsRegion': bedrock?.awsRegion,
    'bedrock.bedrockBaseUrl': bedrock?.bedrockBaseUrl,
    'bedrock.requestMetadata': Object.entries(bedrock?.requestMetadata ?? {})
      .flat()
      .join('\n'),
  };
  return [
    ...new Set(findUnresolvedEnvVarRefs(fields).map(({ field }) => field)),
  ];
}

/**
 * Names where a model's literal `${VAR}` references came from when its source
 * is never expanded, so readiness can tell the user which file to move it out
 * of instead of reporting a variable that is "not set".
 */
const WITHHELD_FROM_ORIGIN = Symbol('withheldFromOrigin');

const WITHHELD_ORIGIN_SOURCES: Partial<Record<SettingsOrigin, string>> = {
  [SettingsOrigin.ProjectSettings]: "the project's .factory/settings.json",
  [SettingsOrigin.ProjectAgentDir]: "the project's .agent directory",
  [SettingsOrigin.ProjectPlugin]: 'a project plugin',
  [SettingsOrigin.Folder]: 'a folder settings.json',
};

type ExpandedCustomModel = CustomModel & {
  [UNEXPANDED_CUSTOM_MODEL]?: CustomModel;
  [WITHHELD_FROM_ORIGIN]?: { origin: SettingsOrigin | undefined };
};

/**
 * Returns a copy of a model whose environment references stay literal because
 * `origin` may not choose where credentials are sent, tagged with that origin
 * (a hidden, non-enumerable property) so readiness can name the source.
 * Models without references are returned unchanged.
 */
export function withholdCustomModelEnvRefs(
  model: CustomModel,
  origin: SettingsOrigin | undefined
): CustomModel {
  if (findCustomModelEnvRefFields(model).length === 0) return model;
  const marked: ExpandedCustomModel = { ...model };
  Object.defineProperty(marked, WITHHELD_FROM_ORIGIN, { value: { origin } });
  return marked;
}

/**
 * The first credential reference on `model` that no expansion replaced, with
 * the withheld origin when its source is never expanded. Covers only what a
 * non-Bedrock request sends: `apiKey` and `extraHeaders`.
 */
export function findUnresolvedCustomModelCredential(
  model: ExpandedCustomModel,
  { ignoreApiKey = false }: { ignoreApiKey?: boolean } = {}
): UnresolvedCustomModelCredential | undefined {
  const [unresolved] = findUnresolvedEnvVarRefs({
    apiKey: ignoreApiKey ? undefined : model.apiKey,
    ...Object.fromEntries(
      Object.entries(model.extraHeaders ?? {}).map(([name, value]) => [
        `extraHeaders.${name}`,
        typeof value === 'string' ? value : undefined,
      ])
    ),
  });
  if (!unresolved) return undefined;
  const withheld = model[WITHHELD_FROM_ORIGIN];
  if (!withheld) return unresolved;
  return {
    ...unresolved,
    withheldSource:
      (withheld.origin && WITHHELD_ORIGIN_SOURCES[withheld.origin]) ??
      'this settings source',
  };
}

/**
 * Expands `${VAR}` references in `apiKey`, `extraHeaders` values and the plain
 * bedrock fields (helpers are expanded by the shell at run time, not here).
 * This primitive does not authorize expansion. SettingsResolver applies the
 * shared credential-origin trust decision and endpoint policy first.
 *
 * The result carries a hidden reference to the pre-expansion model for
 * `toUnexpandedCustomModel`. Spreading it drops that reference, so derived rows
 * must be built from the original and expanded again.
 */
export function expandCustomModelEnvRefs(model: CustomModel): CustomModel {
  const bedrock = model.bedrock;
  const expanded: ExpandedCustomModel = {
    ...model,
    apiKey:
      model.apiKey === undefined
        ? undefined
        : expandSettingsEnvVarRefs(model.apiKey),
    extraHeaders:
      model.extraHeaders &&
      Object.fromEntries(
        Object.entries(model.extraHeaders).map(([name, value]) => [
          name,
          typeof value === 'string' ? expandSettingsEnvVarRefs(value) : value,
        ])
      ),
    bedrock: bedrock && {
      ...bedrock,
      awsProfile:
        bedrock.awsProfile === undefined
          ? undefined
          : expandSettingsEnvVarRefs(bedrock.awsProfile),
      awsRegion:
        bedrock.awsRegion === undefined
          ? undefined
          : expandSettingsEnvVarRefs(bedrock.awsRegion),
      bedrockBaseUrl:
        bedrock.bedrockBaseUrl === undefined
          ? undefined
          : expandSettingsEnvVarRefs(bedrock.bedrockBaseUrl),
      requestMetadata: parseBedrockRequestMetadata(
        bedrock.requestMetadata,
        model.model,
        expandSettingsEnvVarRefs
      ),
    },
  };
  Object.defineProperty(expanded, UNEXPANDED_CUSTOM_MODEL, { value: model });
  return expanded;
}

/**
 * Prepares a model for persistence outside settings files (the mission
 * runtime overlay) without writing the secrets expansion produced. An expanded
 * model returns to its pre-expansion form. A model whose references were
 * withheld returns `undefined`: the overlay is read back as trusted, so keeping
 * the references would launder them into expansion, and stripping them would
 * let a rejected model authenticate through ambient defaults. Callers omit it.
 * A derived row without references is returned as it stands.
 */
function toUnexpandedCustomModel(
  model: ExpandedCustomModel
): CustomModel | undefined {
  const unexpanded = model[UNEXPANDED_CUSTOM_MODEL];
  if (unexpanded) return unexpanded;
  return findCustomModelEnvRefFields(model).length === 0 ? model : undefined;
}

/** Workers expand references themselves; never persist the parent's expansion. */
export function toUnexpandedCustomModels(
  models: readonly CustomModel[]
): CustomModel[] {
  return models.flatMap((model) => toUnexpandedCustomModel(model) ?? []);
}

/**
 * A Factory-managed credential (a connected account's token) may only be sent
 * to that provider's public API. The settings contract in droid-sdk-core
 * cannot read the provider URL table, so settings admission enforces this
 * here. An unknown source is the contract's to reject.
 */
function getCredentialSourceBaseUrlIssue(model: {
  credentialSource?: unknown;
  baseUrl?: unknown;
}): string | undefined {
  const credentialSource = CustomModelCredentialSourceSchema.safeParse(
    model.credentialSource
  );
  if (!credentialSource.success) return undefined;
  const baseUrl = CREDENTIAL_SOURCE_BASE_URLS[credentialSource.data];
  if (model.baseUrl === baseUrl) return undefined;
  return `credentialSource "${credentialSource.data}" can only be used with ${baseUrl}`;
}

function refineCredentialSourceBaseUrl(
  model: { credentialSource?: unknown; baseUrl?: unknown },
  ctx: z.RefinementCtx
): void {
  const message = getCredentialSourceBaseUrlIssue(model);
  if (message) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['credentialSource'],
      message,
    });
  }
}

/**
 * The authoring contract plus the runtime-owned credential destination rule;
 * validate settings writes with this rather than the bare contract.
 */
export const AuthoredCustomModelConfigurationSchema = wireRole(
  CustomModelConfigurationSchema.superRefine(refineCredentialSourceBaseUrl),
  'write'
);

/**
 * Canonical admission for a custom model row stored in settings: the strict
 * configuration fields plus runtime-owned internal ones, piped through the
 * managed schema. Values are trimmed and `${VAR}` references stay unexpanded
 * (expansion happens per origin later). Unlike `parseCustomModelsFromSettings`
 * it has no legacy fallback, so it suits rows generated now; keep its parsed
 * output rather than the input. As a read schema it does not enforce the
 * credential destination rule; `GeneralSettingsSectionSchema` rejects a
 * row whose credential source targets another host, and an unknown credential
 * source reads as none.
 */
export const StoredCustomModelConfigurationSchema =
  CustomModelConfigurationSchema.innerType()
    .extend({
      ...InternalCustomModelFieldsSchema.shape,
      credentialSource:
        CustomModelCredentialSourceSchema.optional().catch(undefined),
    })
    .pipe(ManagedCustomModelSchema);

export function parseCustomModelsFromSettings(
  models: unknown[]
): CustomModelSettings | undefined {
  const filteredModels = models
    .map((raw) => {
      const canonical = StoredCustomModelConfigurationSchema.safeParse(raw);
      let parsed;
      if (canonical.success) {
        parsed = canonical.data;
      } else {
        // These admission rules exist only for historical persisted input.
        const legacy = LegacyCustomModelSchema.safeParse(raw);
        if (
          !legacy.success ||
          (typeof legacy.data.baseUrl !== 'string' &&
            !isObjectRecord(legacy.data.bedrock)) ||
          isPlaceholderCustomModelApiKey(
            typeof legacy.data.apiKey === 'string'
              ? legacy.data.apiKey
              : undefined
          )
        ) {
          return undefined;
        }
        // An unsupported historical provider belongs to this row alone.
        // Throwing while materializing it would discard the entire settings
        // file, including valid sibling models and unrelated preferences.
        const provider = tryParseCustomModelProvider(legacy.data.provider);
        if (!provider.success) return undefined;
        parsed = legacy.data;
      }
      return {
        raw: parsed,
        canonical: canonical.success ? canonical.data : undefined,
      };
    })
    .filter((entry) => entry !== undefined);

  const entries = getStableCustomModelEntries(
    filteredModels,
    ({ raw, canonical }) => {
      const model = canonical ?? raw;
      return typeof model.displayName === 'string'
        ? model.displayName
        : model.model;
    }
  );

  const validModels = entries.map<CustomModel>(
    ({ model: { raw, canonical }, index, displayName, stableIndex }) => {
      const defaultId = buildCustomModelId(displayName, stableIndex);
      return materializeCustomModel({
        configuration:
          canonical ??
          parseLegacyCustomModel({ raw, index, displayName, defaultId }),
        index,
        displayName,
        defaultId,
      });
    }
  );

  return validModels.length > 0 ? validModels : undefined;
}

export function migrateLegacyRoutedModelVisibility(
  settings: Record<string, unknown>
): void {
  if (settings[LEGACY_SHOW_ROUTED_MODEL_FIELD] !== undefined) {
    if (settings.showRoutedModel === undefined) {
      settings.showRoutedModel = settings[LEGACY_SHOW_ROUTED_MODEL_FIELD];
    }
    delete settings[LEGACY_SHOW_ROUTED_MODEL_FIELD];
  }
}

export function normalizeGeneralSettings(
  input: Record<string, unknown>
): Record<string, unknown> {
  const parsed = { ...input };

  const hasLegacySessionFields = LEGACY_SESSION_FIELDS.some(
    (field) => parsed[field] !== undefined
  );

  if (hasLegacySessionFields) {
    const currentSessionDefaults = parsed.sessionDefaultSettings;
    const sessionDefaults: Record<string, unknown> = isObjectRecord(
      currentSessionDefaults
    )
      ? currentSessionDefaults
      : {};

    for (const field of LEGACY_SESSION_FIELDS) {
      if (parsed[field] !== undefined) {
        if (sessionDefaults[field] === undefined) {
          sessionDefaults[field] = parsed[field];
        }
        delete parsed[field];
      }
    }

    parsed.sessionDefaultSettings = sessionDefaults;
  }

  migrateLegacyRoutedModelVisibility(parsed);

  if (Array.isArray(parsed.customModels)) {
    parsed.customModels = parseCustomModelsFromSettings(parsed.customModels);
  }

  return parsed;
}

const GeneralSettingsSectionSchema = GeneralSettingsSchema.superRefine(
  (settings, ctx) => {
    settings.customModels?.forEach((model, index) => {
      const message = getCredentialSourceBaseUrlIssue(model);
      if (message) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['customModels', index, 'credentialSource'],
          message,
        });
      }
    });
  }
);

function throwSchemaError(
  source: string,
  section: string,
  settingsPath: string,
  issues: string[]
): never {
  const details = issues.join('; ');
  throw new MetaError(`Invalid ${source}: "${section}" failed validation`, {
    path: settingsPath,
    cause: details,
  });
}

export function parseGeneralSettingsSection(
  raw: Record<string, unknown>,
  settingsPath: string,
  source = 'runtime settings'
): GeneralSettings {
  const normalized = normalizeGeneralSettings(raw);
  const parsed = GeneralSettingsSectionSchema.safeParse(normalized);
  if (!parsed.success) {
    throwSchemaError(
      source,
      'general',
      settingsPath,
      parsed.error.issues.map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message
      )
    );
  }

  return parsed.data as GeneralSettings;
}

export function parseMcpSettingsSection(
  raw: Record<string, unknown>,
  settingsPath: string,
  source = 'runtime settings'
): McpSettings {
  const parsed = McpConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throwSchemaError(
      source,
      'mcp',
      settingsPath,
      parsed.error.issues.map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message
      )
    );
  }

  return parsed.data;
}
