import {
  CUSTOM_MODEL_API_FORMATS,
  CUSTOM_MODEL_AZURE_FIELD_SURFACES,
  CUSTOM_MODEL_AZURE_PROVIDER_PRESET,
  CUSTOM_MODEL_BEDROCK_API_FORMATS,
  CUSTOM_MODEL_BEDROCK_PROVIDER_PRESET,
  CUSTOM_MODEL_DEFAULT_PROVIDER_PRESET,
  CUSTOM_MODEL_OTHER_PROVIDER_PRESET,
  CUSTOM_MODEL_PROVIDER_PRESETS,
  CUSTOM_MODEL_BEDROCK_FIELD_SURFACES,
  CUSTOM_MODEL_DEFAULT_OPTION,
  CUSTOM_MODEL_FIELD_SURFACES,
  CustomModelAuthentication,
  CustomModelEditorIssueCode,
  CustomModelEditorMode,
  CustomModelEditorGroup,
  ENV_VAR_REFERENCE_REGEX_SOURCE,
  CustomModelConfigurationSchema,
} from '@factory/common/settings';
import {
  ApiProvider,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  ModelProviderConfigurationSchema,
  ModelProviderAuthoringSchema,
  ByokProviderType,
  CustomModelAuthMode,
  CustomModelAzureAuthMethod,
  CustomModelBedrockAuthMethod,
  isAzureAiEndpointUrl,
} from '@factory/droid-sdk-core/protocol/settings';

import { parseJsonValue } from '../json';
import {
  findClosestModelId,
  listByokEligibleBuiltInModels,
  listByokModelsForApiProvider,
  parseBuiltInModelID,
  resolveApiProviderModelId,
} from '../llm';
import {
  OPENROUTER_BYOK_MODEL_IDS,
  REASONING_EFFORT_LABELS,
} from '../llm/constants';
import { MODEL_REGISTRY } from '../llm/model-registry';
import { ModelProviderEditorSchema } from './schema';

import type {
  CustomModelEditorState,
  CustomModelEditorAction,
  CustomModelEditorField,
  CustomModelEditorEntry,
  CustomModelFormField,
  CustomModelBedrockFormField,
  CustomModelEditorIssue,
  CustomModelEditorValidation,
  CustomModelProviderPreset,
  CustomModelConfiguration,
} from '@factory/common/settings';
import type { CustomModelSecretPath } from '@factory/droid-sdk-core/protocol/settings';
import type { z } from 'zod';

const ENVIRONMENT_REFERENCE = new RegExp(`^${ENV_VAR_REFERENCE_REGEX_SOURCE}$`);
const OPTIONAL_BOOLEAN_FIELDS = ['enableThinking', 'noImageSupport'] as const;

/** Returns header names that collide with another header case-insensitively. */
export function getCaseInsensitiveDuplicateHeaderNames(
  headers: Readonly<Record<string, unknown>> | undefined
): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const name of Object.keys(headers ?? {})) {
    const normalized = name.toLowerCase();
    if (seen.has(normalized)) duplicates.push(name);
    seen.add(normalized);
  }
  return duplicates;
}

/** Creates starter JSON for the selected entity, defaulting to a model. */
export function createCustomModelEditorJson(
  entityType?: CustomModelEditorState['entityType']
): string {
  const preset = CUSTOM_MODEL_DEFAULT_PROVIDER_PRESET;
  return JSON.stringify(
    {
      ...(entityType === 'provider'
        ? { id: '', type: preset.id }
        : { model: '', provider: preset.provider }),
      baseUrl: preset.baseUrl,
      apiKey: '',
    },
    null,
    2
  );
}

/** Parses authored JSON only when its root is an object. */
export function parseCustomModelObject(
  json: string
): Record<string, unknown> | undefined {
  try {
    const value = parseJsonValue(json);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Finds a provider preset by type, or a model preset by transport and URL. */
export function getCustomModelPreset(
  value: Record<string, unknown> | undefined,
  entityType?: CustomModelEditorState['entityType']
): CustomModelProviderPreset {
  if (value?.bedrock !== undefined) return CUSTOM_MODEL_BEDROCK_PROVIDER_PRESET;
  if (value?.azure !== undefined) return CUSTOM_MODEL_AZURE_PROVIDER_PRESET;
  if (entityType)
    return (
      CUSTOM_MODEL_PROVIDER_PRESETS.find(
        (preset) => preset.id === value?.type
      ) ?? CUSTOM_MODEL_OTHER_PROVIDER_PRESET
    );
  return (
    CUSTOM_MODEL_PROVIDER_PRESETS.find(
      (preset) =>
        preset.id !== 'custom' &&
        preset.id !== 'bedrock' &&
        preset.provider === value?.provider &&
        preset.baseUrl === value.baseUrl
    ) ?? CUSTOM_MODEL_OTHER_PROVIDER_PRESET
  );
}

/** Presets a draft may pick: Azure only when enabled or already selected. */
export function getCustomModelEditorPresets(
  state: Pick<CustomModelEditorState, 'azureFoundry' | 'json'>
): CustomModelProviderPreset[] {
  if (
    !state.azureFoundry &&
    parseCustomModelObject(state.json)?.azure === undefined
  )
    return CUSTOM_MODEL_PROVIDER_PRESETS;
  const afterBedrock =
    CUSTOM_MODEL_PROVIDER_PRESETS.indexOf(
      CUSTOM_MODEL_BEDROCK_PROVIDER_PRESET
    ) + 1;
  return [
    ...CUSTOM_MODEL_PROVIDER_PRESETS.slice(0, afterBedrock),
    CUSTOM_MODEL_AZURE_PROVIDER_PRESET,
    ...CUSTOM_MODEL_PROVIDER_PRESETS.slice(afterBedrock),
  ];
}

function getProviderEditorShape(value: Readonly<Record<string, unknown>>) {
  return ModelProviderConfigurationSchema.options.find(
    (definition) => definition.shape.type.value === value.type
  )?.shape;
}

function getEditorApiFormat(value: Readonly<Record<string, unknown>>) {
  const preset = getCustomModelPreset(value, 'provider');
  return preset.id === ByokProviderType.Bedrock || preset.id === 'azure'
    ? (value.wire ?? ModelProvider.ANTHROPIC)
    : preset.provider;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isObjectRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function isKeyValueEntries(value: unknown): value is CustomModelEditorEntry[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof entry.name === 'string' &&
        typeof entry.value === 'string'
    )
  );
}

function getKeyValueEntries(value: unknown): CustomModelEditorEntry[] {
  if (isKeyValueEntries(value)) return value;
  return isStringRecord(value)
    ? Object.entries(value).map(([name, entry]) => ({ name, value: entry }))
    : [];
}

/** Preserve invalid scoped input as an invalid field until it can be fixed. */
function parseCustomModelExtraArgs(value: string): unknown {
  try {
    return parseJsonValue(value);
  } catch (error) {
    if (error instanceof SyntaxError) return value;
    throw error;
  }
}

/** Registry-backed hints, not provider discovery or an account-specific allowlist. */
export function getCustomModelSuggestions(
  preset: CustomModelProviderPreset,
  configuration?: Record<string, unknown>
): { model: string; label: string }[] {
  if (preset.id === 'custom' || preset.id === 'ollama') return [];
  const bedrockApiProvider =
    configuration?.provider === ModelProvider.OPENAI
      ? ApiProvider.BEDROCK_OPENAI
      : configuration?.provider === ModelProvider.ANTHROPIC ||
          configuration?.provider === ModelProvider.BEDROCK_CONVERSE
        ? ApiProvider.BEDROCK_ANTHROPIC
        : undefined;
  const azureApiProvider =
    configuration?.provider === ModelProvider.OPENAI
      ? ApiProvider.AZURE_OPENAI
      : configuration?.provider === ModelProvider.ANTHROPIC
        ? ApiProvider.AZURE_ANTHROPIC
        : undefined;
  if (preset.id === 'bedrock' || preset.id === 'azure') {
    const cloudApiProvider =
      preset.id === 'bedrock' ? bedrockApiProvider : azureApiProvider;
    if (cloudApiProvider === undefined) return [];
    return listByokModelsForApiProvider(cloudApiProvider).flatMap((id) => {
      const config = MODEL_REGISTRY[id];
      if (config.baseVariant) return [];
      const model = resolveApiProviderModelId(id, cloudApiProvider);
      return model ? [{ model, label: config.name }] : [];
    });
  }
  const apiProvider =
    preset.id === 'anthropic'
      ? ApiProvider.ANTHROPIC
      : preset.id === 'openai'
        ? ApiProvider.OPENAI
        : undefined;
  return listByokEligibleBuiltInModels().flatMap((id) => {
    const config = MODEL_REGISTRY[id];
    if (config.availableInCLI === false || config.baseVariant) return [];
    const model =
      preset.id === 'openrouter'
        ? OPENROUTER_BYOK_MODEL_IDS[id]
        : apiProvider !== undefined &&
            config.provider === preset.provider &&
            config.apiProviders.includes(apiProvider)
          ? resolveApiProviderModelId(id, apiProvider)
          : undefined;
    return model ? [{ model, label: config.name }] : [];
  });
}

/**
 * Checks structural Form support, allowing incomplete provider drafts.
 * Full save validation belongs to the caller's validator.
 */
export function canUseCustomModelForm(
  value: Record<string, unknown> | undefined,
  entityType?: CustomModelEditorState['entityType']
): boolean {
  if (!value) return false;
  if (entityType)
    return ModelProviderAuthoringSchema.options.some(
      (schema: z.AnyZodObject) => {
        const result = schema.partial({ id: true }).safeParse(value);
        return (
          result.success ||
          result.error.issues.every(
            (issue) =>
              issue.code === 'too_small' ||
              // A blank or half-typed Azure destination is still a draft.
              (issue.path[0] === 'azure' &&
                issue.path.length === 2 &&
                (issue.code === 'invalid_string' || issue.code === 'custom')) ||
              (issue.code === 'invalid_type' &&
                ((issue.received === 'undefined' && issue.path.length > 1) ||
                  (issue.path.length === 1 &&
                    ((issue.path[0] === 'extraHeaders' &&
                      isKeyValueEntries(value.extraHeaders)) ||
                      (issue.path[0] === 'apiKeyHelperTtlMs' &&
                        typeof value.apiKeyHelperTtlMs === 'string'))) ||
                  (issue.path.length === 2 &&
                    issue.path[0] === 'bedrock' &&
                    issue.path[1] === 'requestMetadata' &&
                    isObjectRecord(value.bedrock) &&
                    isKeyValueEntries(value.bedrock.requestMetadata))))
          )
        );
      }
    );
  const isBedrock = value.bedrock !== undefined;
  if (
    isBedrock &&
    (!isObjectRecord(value.bedrock) || value.baseUrl !== undefined)
  )
    return false;
  if (
    value.azure !== undefined &&
    (isBedrock ||
      value.baseUrl !== undefined ||
      !isObjectRecord(value.azure) ||
      !Object.entries(value.azure).every(
        ([key, field]) =>
          Object.hasOwn(CUSTOM_MODEL_AZURE_FIELD_SURFACES, key) &&
          typeof field === 'string'
      ))
  )
    return false;
  return (
    (isBedrock
      ? CUSTOM_MODEL_BEDROCK_API_FORMATS
      : CUSTOM_MODEL_API_FORMATS
    ).some((item) => item.value === value.provider) &&
    (!isBedrock ||
      ['apiKey', 'apiKeyHelper', 'apiKeyHelperTtlMs', 'authMode'].every(
        (key) => value[key] === undefined
      )) &&
    (!isBedrock ||
      (isObjectRecord(value.bedrock) &&
        Object.entries(value.bedrock).every(([key, field]) => {
          if (!Object.hasOwn(CUSTOM_MODEL_BEDROCK_FIELD_SURFACES, key))
            return false;
          if (key === 'requestMetadata')
            return isStringRecord(field) || isKeyValueEntries(field);
          return typeof field === 'string';
        }))) &&
    (value.extraHeaders === undefined ||
      isStringRecord(value.extraHeaders) ||
      isKeyValueEntries(value.extraHeaders)) &&
    ['model', 'displayName', 'apiKey', 'apiKeyHelper', 'baseUrl', 'id'].every(
      (key) => value[key] === undefined || typeof value[key] === 'string'
    )
  );
}

/** Derives the selected authentication method without exposing retained secrets. */
export function getCustomModelAuthentication({
  value,
  preservedSecrets = [],
}: {
  value: Record<string, unknown> | undefined;
  preservedSecrets?: CustomModelSecretPath[];
}): CustomModelAuthentication {
  if (value?.apiKeyHelper !== undefined)
    return CustomModelAuthentication.Helper;
  if (typeof value?.apiKey === 'string') {
    if (!value.apiKey) return CustomModelAuthentication.ApiKey;
    return ENVIRONMENT_REFERENCE.test(value.apiKey)
      ? CustomModelAuthentication.Environment
      : CustomModelAuthentication.ApiKey;
  }
  if (
    preservedSecrets.some(
      (path) => path[0] === 'apiKey' || path[0] === 'apiKeyHelper'
    )
  )
    return CustomModelAuthentication.Stored;
  return CustomModelAuthentication.None;
}

/** Applies Form-owned fields while preserving unknown JSON-only configuration. */
export function serializePatchedCustomModelObject(
  value: Record<string, unknown>,
  patch: Record<string, unknown>
): string {
  const next = { ...value };
  for (const [key, field] of Object.entries(patch)) {
    if (field === undefined) delete next[key];
    else next[key] = field;
  }
  return JSON.stringify(next, null, 2);
}

/** Binds a schema to the shared credential checks and issue mapping. */
function createEditorValidator<
  TModel extends Pick<
    CustomModelConfiguration,
    'apiKey' | 'extraHeaders' | 'bedrock'
  >,
>(schema: z.ZodType<TModel, z.ZodTypeDef, unknown>) {
  return function validateEditor(
    json: string,
    authentication?: `${CustomModelAuthentication}`,
    preservedSecrets: CustomModelSecretPath[] = []
  ): CustomModelEditorValidation<TModel> {
    const value = parseCustomModelObject(json);
    const bedrock = isObjectRecord(value?.bedrock) ? value.bedrock : undefined;
    const retainCredentialsCommand =
      bedrock?.authMethod === CustomModelBedrockAuthMethod.CredentialsCommand &&
      bedrock.awsCredentialExport === undefined &&
      preservedSecrets.some(
        (path) => path[0] === 'bedrock' && path[1] === 'awsCredentialExport'
      );
    const requiredCredential =
      authentication === 'helper'
        ? {
            field: 'apiKeyHelper',
            code: CustomModelEditorIssueCode.RequiredHelper,
          }
        : authentication === 'api-key' || authentication === 'environment'
          ? {
              field: 'apiKey',
              code:
                authentication === 'environment'
                  ? CustomModelEditorIssueCode.RequiredEnvironment
                  : CustomModelEditorIssueCode.RequiredApiKey,
            }
          : undefined;
    if (requiredCredential && !value?.[requiredCredential.field]) {
      return { ok: false, errors: [requiredCredential] };
    }
    if (
      bedrock?.authMethod === CustomModelBedrockAuthMethod.CredentialsCommand &&
      !retainCredentialsCommand &&
      (bedrock.awsCredentialExport === undefined ||
        (typeof bedrock.awsCredentialExport === 'string' &&
          !bedrock.awsCredentialExport.trim()))
    ) {
      return {
        ok: false,
        errors: [
          {
            field: 'bedrock.awsCredentialExport',
            code: CustomModelEditorIssueCode.RequiredBedrockCredentialsCommand,
          },
        ],
      };
    }
    // Validate the complete configuration, including a redacted command kept
    // by the daemon, without copying its value into the editable JSON.
    const result = schema.safeParse(
      retainCredentialsCommand
        ? {
            ...value,
            bedrock: {
              ...bedrock,
              awsCredentialExport: '__retained_credentials_command__',
            },
          }
        : value
    );
    if (!result.success) {
      return {
        ok: false,
        errors: result.error.issues.map((issue) => {
          const rootField = String(issue.path[0] ?? '');
          const label =
            rootField === 'id' ||
            rootField === 'modelOverrides' ||
            Object.hasOwn(CUSTOM_MODEL_FIELD_SURFACES, rootField)
              ? rootField
              : 'Configuration';
          // Neither rejected enum values nor arbitrary object keys belong in errors.
          const field =
            label === 'Configuration'
              ? ''
              : (rootField === 'bedrock' || rootField === 'azure') &&
                  issue.path.length > 1
                ? `${rootField}.${String(issue.path[1])}`
                : rootField;
          return {
            field,
            code:
              issue.code === 'invalid_enum_value'
                ? CustomModelEditorIssueCode.UnsupportedValue
                : issue.code === 'unrecognized_keys'
                  ? CustomModelEditorIssueCode.UnsupportedFields
                  : issue.message ===
                      'Header names must be unique regardless of case.'
                    ? CustomModelEditorIssueCode.DuplicateHeaders
                    : CustomModelEditorIssueCode.InvalidField,
          };
        }),
      };
    }
    if (
      Object.keys(result.data.extraHeaders ?? {}).some((name) => !name.trim())
    )
      return {
        ok: false,
        errors: [
          {
            field: 'extraHeaders',
            code: CustomModelEditorIssueCode.InvalidField,
          },
        ],
      };
    if (
      authentication === 'environment' &&
      result.data.apiKey !== undefined &&
      !ENVIRONMENT_REFERENCE.test(result.data.apiKey)
    ) {
      return {
        ok: false,
        errors: [
          {
            field: 'apiKey',
            code: CustomModelEditorIssueCode.EnvironmentReference,
          },
        ],
      };
    }
    if (retainCredentialsCommand && result.data.bedrock) {
      const { awsCredentialExport: _stored, ...bedrockWithoutCommand } =
        result.data.bedrock;
      return {
        ok: true,
        model: { ...result.data, bedrock: bedrockWithoutCommand },
        errors: [],
      };
    }
    return { ok: true, model: result.data, errors: [] };
  };
}
/** Validates authored models into normalized data and renderer-owned issue codes. */
export const validateCustomModelEditor = createEditorValidator(
  CustomModelConfigurationSchema
);
export const validateModelProviderEditor = createEditorValidator(
  ModelProviderEditorSchema
);

/** Default English validation copy for surfaces without localization. */
export function getCustomModelEditorIssueMessage(
  issue: CustomModelEditorIssue
): string {
  switch (issue.code) {
    case CustomModelEditorIssueCode.RequiredHelper:
      return 'Enter a credential helper command.';
    case CustomModelEditorIssueCode.RequiredBedrockCredentialsCommand:
      return 'Enter a credentials command or choose another Bedrock authentication method.';
    case CustomModelEditorIssueCode.RequiredEnvironment:
      return 'Enter an environment variable name.';
    case CustomModelEditorIssueCode.RequiredApiKey:
      return 'Enter an API key or choose another authentication method.';
    case CustomModelEditorIssueCode.UnsupportedValue:
      return 'Choose a supported value.';
    case CustomModelEditorIssueCode.UnsupportedFields:
      return 'Remove unsupported fields.';
    case CustomModelEditorIssueCode.DuplicateHeaders:
      return 'Header names must be unique regardless of case.';
    case CustomModelEditorIssueCode.InvalidField:
      return 'Enter a valid value.';
    case CustomModelEditorIssueCode.EnvironmentReference:
      return 'Use an environment variable, not a literal API key.';
    default: {
      const unreachable: never = issue.code;
      return unreachable;
    }
  }
}

/** A value explicitly supplied in JSON replaces that redacted field. */
export function getRetainedCustomModelSecrets(
  value: Record<string, unknown>,
  paths: CustomModelSecretPath[]
): CustomModelSecretPath[] {
  return paths.filter((path) => {
    if (path.length === 1) return value[path[0]] === undefined;
    const parent = value[path[0]];
    if (!parent || typeof parent !== 'object') return true;
    return path[0] === 'extraHeaders'
      ? !Object.keys(parent).some(
          (name) => name.toLowerCase() === path[1].toLowerCase()
        )
      : !Object.hasOwn(parent, path[1]);
  });
}

/** Initialize from raw authored JSON and explicit redaction paths, never effective settings. */
export function createCustomModelEditorState({
  entityType,
  json = createCustomModelEditorJson(entityType),
  isEditing = false,
  preservedSecrets = [],
  azureFoundry,
}: Partial<
  Pick<
    CustomModelEditorState,
    'json' | 'isEditing' | 'preservedSecrets' | 'entityType' | 'azureFoundry'
  >
> = {}): CustomModelEditorState {
  const value = parseCustomModelObject(json);
  return {
    entityType,
    json,
    isEditing,
    preservedSecrets,
    mode: canUseCustomModelForm(value, entityType)
      ? CustomModelEditorMode.Form
      : CustomModelEditorMode.Json,
    authentication: getCustomModelAuthentication({
      value,
      preservedSecrets,
    }),
    authenticationTouched: false,
    ...(azureFoundry ? { azureFoundry } : {}),
  };
}

/** Returns preservation intent after explicit JSON replacements (header names are case-insensitive). */
export function getCustomModelEditorSecrets(state: CustomModelEditorState) {
  const value = parseCustomModelObject(state.json);
  return value
    ? getRetainedCustomModelSecrets(value, state.preservedSecrets)
    : state.preservedSecrets;
}

/** Extracts one model from pasted settings JSON, when exactly one is present. */
export function getWrappedCustomModel(json: string) {
  const models = parseCustomModelObject(json)?.customModels;
  const candidate: unknown =
    Array.isArray(models) && models.length === 1 ? models[0] : undefined;
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    ? candidate
    : undefined;
}

/**
 * The built-in model a custom model's upstream ID auto-detects as when it
 * sets no baseModelId. Undefined when nothing in the registry matches.
 */
export function detectCustomModelBaseModelId(model: unknown) {
  return typeof model === 'string' && model
    ? parseBuiltInModelID(findClosestModelId(model))
    : undefined;
}

/** Shared field inventory, visibility and values. Both renderers must consume this list. */
export function getCustomModelEditorFields(
  state: CustomModelEditorState
): CustomModelEditorField[] {
  const value = parseCustomModelObject(state.json);
  if (!value) return [];
  if (!state.entityType && !canUseCustomModelForm(value)) return [];
  if (state.entityType && !getProviderEditorShape(value)) return [];
  const isBedrock = value.bedrock !== undefined;
  const bedrock = isObjectRecord(value.bedrock) ? value.bedrock : undefined;
  const isAzure = value.azure !== undefined;
  const azure = isObjectRecord(value.azure) ? value.azure : undefined;
  const azureEntra = azure?.authMethod === CustomModelAzureAuthMethod.EntraId;
  const preset = getCustomModelPreset(value, state.entityType);
  const environment =
    state.authentication === CustomModelAuthentication.Environment;
  const detectedBaseModelId = detectCustomModelBaseModelId(value.model);
  const baseModelOptions = listByokEligibleBuiltInModels().map((id) => ({
    value: id,
    label: MODEL_REGISTRY[id].name,
  }));
  const storedBaseModelId = parseBuiltInModelID(value.baseModelId);
  // Mirrors the settings reader, which drops a baseModelId naming no built-in
  // model and falls back to detection from the Model ID.
  const effectiveBaseModelId = storedBaseModelId ?? detectedBaseModelId;
  if (
    storedBaseModelId &&
    !baseModelOptions.some((option) => option.value === storedBaseModelId)
  ) {
    baseModelOptions.push({
      value: storedBaseModelId,
      label: MODEL_REGISTRY[storedBaseModelId].name,
    });
  }
  const fields: Record<
    CustomModelFormField,
    Omit<CustomModelEditorField, 'id' | 'group' | 'value' | 'options'> & {
      visible?: boolean;
      options?: CustomModelEditorField['options'];
      value?: string;
      entries?: CustomModelEditorEntry[];
    }
  > = {
    model: {
      control: 'text',
      label: 'Model ID',
      helper: "The model identifier sent to the provider's API.",
      placeholder: preset.modelPlaceholder,
    },
    apiKey: {
      control: environment ? 'text' : 'secret',
      label: environment ? 'Environment variable' : 'API key',
      visible:
        environment ||
        state.authentication === CustomModelAuthentication.ApiKey,
      placeholder:
        environment || preset.id === 'bedrock' || preset.id === 'azure'
          ? 'MODEL_API_KEY'
          : preset.apiKeyPlaceholder,
      helper: environment
        ? 'Resolved from the environment when Droid uses this model.'
        : 'Stored locally on this computer and never sent to Factory.',
      value:
        typeof value?.apiKey === 'string'
          ? environment && /^\$\{[^}]*\}$/.test(value.apiKey)
            ? value.apiKey.slice(2, -1)
            : value.apiKey
          : '',
    },
    apiKeyHelper: {
      control: 'text',
      label: 'Credential helper command',
      helper:
        'Runs on the computer using this model. Prints a token to stdout. Only use a command you trust.',
      placeholder: '/usr/local/bin/mint-model-token',
      visible: state.authentication === CustomModelAuthentication.Helper,
    },
    authMode: {
      control: 'choice',
      label: 'Send credential as',
      visible:
        (state.entityType ? getEditorApiFormat(value) : value.provider) ===
          ModelProvider.ANTHROPIC &&
        value.bedrock === undefined &&
        !isAzure,
      value:
        typeof value?.authMode === 'string'
          ? value.authMode
          : CustomModelAuthMode.ProviderDefault,
      options: [
        {
          label: 'x-api-key (default)',
          value: CustomModelAuthMode.ProviderDefault,
        },
        { label: 'Authorization: Bearer', value: CustomModelAuthMode.Bearer },
      ],
    },
    apiKeyHelperTtlMs: {
      control: 'number',
      label: 'Credential refresh interval (ms)',
      helper:
        'Defaults to 300000 ms (5 minutes). FACTORY_API_KEY_HELPER_TTL_MS takes precedence.',
      placeholder: 'Use default',
      visible: state.authentication === CustomModelAuthentication.Helper,
    },
    displayName: {
      control: 'text',
      label: 'Display name (optional)',
      placeholder: 'How this model appears in the model picker',
    },
    provider: {
      control: 'choice',
      label: 'API format',
      options: isBedrock
        ? CUSTOM_MODEL_BEDROCK_API_FORMATS
        : CUSTOM_MODEL_API_FORMATS,
      ...(state.entityType ? { value: String(getEditorApiFormat(value)) } : {}),
    },
    baseUrl: {
      control: 'text',
      label: 'Base URL',
      placeholder: 'https://api.provider.com/v1',
      visible: !isBedrock && !isAzure,
    },
    maxOutputTokens: {
      control: 'number',
      label: 'Max output tokens (optional)',
      helper:
        'Maximum number of tokens in a model response. Leave blank to use the default.',
      placeholder: 'Use default',
    },
    maxContextLimit: {
      control: 'number',
      label: 'Max context limit (optional)',
      helper:
        'Input-token limit used to determine when Droid compacts the conversation.',
      placeholder: 'Use default',
    },
    id: {
      control: 'text',
      label: 'Custom model ID (optional)',
      helper:
        'Identifier for programmatic access in Droid. Useful when configurations share the same provider Model ID.',
      placeholder: 'Use default',
    },
    enableThinking: {
      control: 'choice',
      label: 'Thinking',
      value:
        value.enableThinking === undefined
          ? CUSTOM_MODEL_DEFAULT_OPTION
          : String(value.enableThinking),
      options: [
        { label: 'Use default', value: CUSTOM_MODEL_DEFAULT_OPTION },
        { label: 'Enabled', value: 'true' },
        { label: 'Disabled', value: 'false' },
      ],
    },
    thinkingMaxTokens: {
      control: 'number',
      label: 'Thinking max tokens (optional)',
      placeholder: 'Use default',
    },
    reasoningEffort: {
      control: 'choice',
      label: 'Reasoning effort',
      value:
        value.reasoningEffort === undefined
          ? CUSTOM_MODEL_DEFAULT_OPTION
          : String(value.reasoningEffort),
      options: [
        { label: 'Use default', value: CUSTOM_MODEL_DEFAULT_OPTION },
        ...Object.values(ReasoningEffort).map((effort) => ({
          label: REASONING_EFFORT_LABELS[effort],
          value: effort,
        })),
      ],
    },
    noImageSupport: {
      control: 'choice',
      label: 'Image support override',
      value:
        value.noImageSupport === undefined
          ? CUSTOM_MODEL_DEFAULT_OPTION
          : String(value.noImageSupport),
      options: [
        { label: 'Use default', value: CUSTOM_MODEL_DEFAULT_OPTION },
        { label: 'Images supported', value: 'false' },
        { label: 'Images not supported', value: 'true' },
      ],
    },
    baseModelId: {
      control: 'choice',
      label: 'Behaves like',
      helper: effectiveBaseModelId
        ? 'Built-in model whose tools, prompts, reasoning settings, and Script mode this model uses.'
        : "No built-in model matches this Model ID, so this model does not inherit any built-in model's tools, prompts, reasoning settings, or Script mode eligibility. Choose the built-in model this deployment serves.",
      value:
        typeof value.baseModelId === 'string'
          ? value.baseModelId
          : CUSTOM_MODEL_DEFAULT_OPTION,
      options: [
        {
          label: detectedBaseModelId
            ? `Auto-detect (${MODEL_REGISTRY[detectedBaseModelId].name})`
            : 'Auto-detect (no match)',
          value: CUSTOM_MODEL_DEFAULT_OPTION,
        },
        ...baseModelOptions,
      ],
    },
    extraHeaders: {
      control: 'key-value',
      label: 'Extra request headers',
      helper: 'Headers sent with requests to this model.',
      entries: getKeyValueEntries(value.extraHeaders),
    },
    extraArgs: {
      control: 'json-object',
      label: 'Extra request arguments (JSON object)',
      helper:
        'Provider-specific request options. Nested JSON values are supported.',
      value:
        state.extraArgsDraft ??
        (value.extraArgs === undefined
          ? ''
          : typeof value.extraArgs === 'string'
            ? value.extraArgs
            : JSON.stringify(value.extraArgs)),
    },
  };
  const result: CustomModelEditorField[] = [
    {
      id: 'preset',
      group: CustomModelEditorGroup.Model,
      label: 'Provider',
      control: 'choice',
      value: preset.id,
      options: getCustomModelEditorPresets(state).map((item) => ({
        value: item.id,
        label: item.label,
      })),
    },
  ];
  if (!isBedrock && !azureEntra) {
    result.push({
      id: 'authentication',
      group: CustomModelEditorGroup.Authentication,
      label: 'Authentication',
      control: 'choice',
      value: state.authentication,
      options: [
        { label: 'API key', value: CustomModelAuthentication.ApiKey },
        {
          label: 'Environment variable',
          value: CustomModelAuthentication.Environment,
        },
        {
          label: 'Credential helper',
          value: CustomModelAuthentication.Helper,
        },
        { label: 'No API credential', value: CustomModelAuthentication.None },
        ...(getCustomModelEditorSecrets(state).some(
          (path) => path[0] === 'apiKey' || path[0] === 'apiKeyHelper'
        )
          ? [
              {
                label: 'Keep stored credential',
                value: CustomModelAuthentication.Stored,
              },
            ]
          : []),
      ],
    });
  }
  for (const [id, definition] of Object.entries(fields)) {
    // The typed inventory above makes a new Form field a compile-time obligation.
    const fieldId = Object.keys(CUSTOM_MODEL_FIELD_SURFACES).find(
      (key): key is CustomModelFormField => key === id && key in fields
    );
    if (!fieldId || definition.visible === false) continue;
    result.push({
      ...definition,
      id: fieldId,
      group:
        fieldId === 'provider' && (isBedrock || isAzure)
          ? CustomModelEditorGroup.Model
          : CUSTOM_MODEL_FIELD_SURFACES[fieldId],
      options: definition.options ?? [],
      value:
        definition.value ??
        (typeof value[id] === 'string' ||
        typeof value[id] === 'number' ||
        typeof value[id] === 'boolean'
          ? String(value[id])
          : ''),
    });
  }
  if (isBedrock) {
    const definitions: Record<
      keyof typeof CUSTOM_MODEL_BEDROCK_FIELD_SURFACES,
      Omit<CustomModelEditorField, 'id' | 'group' | 'value' | 'options'> & {
        entries?: CustomModelEditorEntry[];
        options?: CustomModelEditorField['options'];
        value?: string;
        visible?: boolean;
      }
    > = {
      authMethod: {
        control: 'choice',
        label: 'Bedrock authentication',
        helper:
          'Select a credential source. Existing models without a selection keep their original precedence.',
        value:
          typeof bedrock?.authMethod === 'string'
            ? bedrock.authMethod
            : CUSTOM_MODEL_DEFAULT_OPTION,
        options: [
          {
            label: 'AWS credentials',
            value: CustomModelBedrockAuthMethod.AwsCredentials,
          },
          {
            label: 'Provide credentials with a command',
            value: CustomModelBedrockAuthMethod.CredentialsCommand,
          },
          {
            label: 'Bedrock API key from environment',
            value: CustomModelBedrockAuthMethod.EnvironmentApiKey,
          },
          ...(bedrock?.authMethod === undefined
            ? [
                {
                  label: 'Use existing configuration',
                  value: CUSTOM_MODEL_DEFAULT_OPTION,
                },
              ]
            : []),
        ],
      },
      awsRegion: {
        control: 'text',
        label: 'AWS region',
        helper:
          'Required to use the model. Leave blank only if this machine supplies a region.',
      },
      bedrockBaseUrl: {
        control: 'text',
        label: 'Bedrock endpoint (optional)',
        helper: `Use an HTTPS endpoint or an environment reference such as \${BEDROCK_BASE_URL}.`,
      },
      awsProfile: {
        control: 'text',
        label: 'AWS profile (optional)',
        helper:
          'Resolved locally from your AWS configuration. Leave blank for the default credential chain.',
        visible:
          bedrock?.authMethod !==
          CustomModelBedrockAuthMethod.EnvironmentApiKey,
      },
      awsAuthRefresh: {
        control: 'text',
        label: 'AWS auth refresh command (optional)',
        helper:
          'Runs locally only when the AWS credential chain lacks usable credentials, then retries the chain. Only use a command you trust.',
        visible:
          bedrock?.authMethod === undefined ||
          bedrock.authMethod === CustomModelBedrockAuthMethod.AwsCredentials,
      },
      awsCredentialExport: {
        control: 'text',
        label:
          bedrock?.authMethod === undefined
            ? 'Credentials command (optional)'
            : 'Credentials command',
        helper:
          'Runs locally if existing AWS credentials are not usable. The command must print AWS STS Credentials JSON. Only use a command you trust.',
        visible:
          bedrock?.authMethod === undefined ||
          bedrock.authMethod ===
            CustomModelBedrockAuthMethod.CredentialsCommand,
      },
      requestMetadata: {
        control: 'key-value',
        label: 'Bedrock request metadata',
        helper:
          'Metadata sent with each Bedrock request. Environment references resolve locally.',
        entries: getKeyValueEntries(bedrock?.requestMetadata),
      },
    };
    for (const key of Object.keys(definitions)) {
      const bedrockKey = Object.keys(CUSTOM_MODEL_BEDROCK_FIELD_SURFACES).find(
        (
          candidate
        ): candidate is keyof typeof CUSTOM_MODEL_BEDROCK_FIELD_SURFACES =>
          candidate === key
      );
      if (!bedrockKey || definitions[bedrockKey].visible === false) continue;
      // Responses ignores request metadata; keep the JSON value for other formats.
      if (
        bedrockKey === 'requestMetadata' &&
        value.provider === ModelProvider.OPENAI
      )
        continue;
      const fieldId: CustomModelBedrockFormField = `bedrock.${bedrockKey}`;
      const raw = bedrock?.[key];
      result.push({
        ...definitions[bedrockKey],
        id: fieldId,
        group: CUSTOM_MODEL_BEDROCK_FIELD_SURFACES[bedrockKey],
        options: definitions[bedrockKey].options ?? [],
        value:
          definitions[bedrockKey].value ?? (typeof raw === 'string' ? raw : ''),
      });
    }
  }
  if (isAzure) {
    const definitions: Record<
      keyof typeof CUSTOM_MODEL_AZURE_FIELD_SURFACES,
      Omit<CustomModelEditorField, 'id' | 'group' | 'value' | 'options'> & {
        options?: CustomModelEditorField['options'];
        value?: string;
        visible?: boolean;
      }
    > = {
      resource: {
        control: 'text',
        label: 'Azure resource name',
        helper:
          'Your Foundry resource, served at https://<resource>.services.ai.azure.com. Leave blank to enter an endpoint instead.',
        placeholder: 'contoso-ai',
      },
      endpoint: {
        control: 'text',
        label: 'Azure endpoint (optional)',
        helper:
          'An https://<resource>.services.ai.azure.com, .openai.azure.com, or .cognitiveservices.azure.com endpoint, or an environment reference.',
      },
      authMethod: {
        control: 'choice',
        label: 'Azure authentication',
        helper: azureEntra
          ? 'Uses the Azure CLI on the computer running this model. Sign in with az login, az login --identity, or az login --service-principal.'
          : undefined,
        value: azureEntra
          ? CustomModelAzureAuthMethod.EntraId
          : CustomModelAzureAuthMethod.ApiKey,
        options: [
          { label: 'API key', value: CustomModelAzureAuthMethod.ApiKey },
          {
            label: 'Microsoft Entra ID (Azure CLI)',
            value: CustomModelAzureAuthMethod.EntraId,
          },
        ],
      },
      tenantId: {
        control: 'text',
        label: 'Tenant ID (optional)',
        helper: 'Use when the resource is in another Microsoft Entra tenant.',
        visible: azureEntra,
      },
    };
    for (const key of Object.keys(definitions)) {
      const azureKey = Object.keys(CUSTOM_MODEL_AZURE_FIELD_SURFACES).find(
        (
          candidate
        ): candidate is keyof typeof CUSTOM_MODEL_AZURE_FIELD_SURFACES =>
          candidate === key
      );
      if (!azureKey || definitions[azureKey].visible === false) continue;
      const raw = azure?.[key];
      const azureField: CustomModelEditorField = {
        ...definitions[azureKey],
        id: `azure.${azureKey}`,
        group: CUSTOM_MODEL_AZURE_FIELD_SURFACES[azureKey],
        options: definitions[azureKey].options ?? [],
        value:
          definitions[azureKey].value ?? (typeof raw === 'string' ? raw : ''),
      };
      // The Azure method decides whether the credential choice applies at all.
      const authenticationIndex = result.findIndex(
        (item) => item.id === 'authentication'
      );
      if (azureKey === 'authMethod' && authenticationIndex >= 0)
        result.splice(authenticationIndex, 0, azureField);
      else result.push(azureField);
    }
  }
  return state.entityType === 'provider'
    ? result.flatMap((field) => {
        if (field.id === 'preset')
          return [
            {
              ...field,
              readOnly: state.isEditing,
              options: field.options.filter((option) =>
                Object.values(ByokProviderType).some(
                  (type) => type === option.value
                )
              ),
            },
          ];
        if (field.id === 'id')
          return [
            { ...field, label: 'Provider ID', readOnly: state.isEditing },
          ];
        if (field.id === 'provider')
          return isBedrock
            ? [
                {
                  ...field,
                  options: field.options.filter(
                    (option) => option.value !== ModelProvider.OPENAI
                  ),
                },
              ]
            : [];
        if (field.id === 'displayName')
          return [{ ...field, group: CustomModelEditorGroup.Model }];
        return field.id === 'authentication' ||
          field.id.startsWith('bedrock.') ||
          field.id.startsWith('azure.') ||
          Object.hasOwn(getProviderEditorShape(value) ?? {}, field.id)
          ? [field]
          : [];
      })
    : result;
}

/** Compares redacted credential paths segment by segment. */
export function isSameCustomModelSecretPath(
  left: CustomModelSecretPath,
  right: CustomModelSecretPath
): boolean {
  return (
    left.length === right.length &&
    left.every((segment, index) => segment === right[index])
  );
}

/** Pure editing transitions. No environment expansion, helper execution, or persistence. */
export function reduceCustomModelEditor(
  state: CustomModelEditorState,
  action: CustomModelEditorAction
): CustomModelEditorState {
  const value = parseCustomModelObject(state.json);
  switch (action.type) {
    case 'json':
      return {
        ...state,
        json: action.value,
        mode: CustomModelEditorMode.Json,
        extraArgsDraft: undefined,
      };
    case 'format':
      return value ? { ...state, json: JSON.stringify(value, null, 2) } : state;
    case 'unwrap': {
      const wrapped = getWrappedCustomModel(state.json);
      return wrapped
        ? { ...state, json: JSON.stringify(wrapped, null, 2) }
        : state;
    }
    case 'remove-secret':
      return {
        ...state,
        authentication:
          (action.path[0] === 'apiKey' || action.path[0] === 'apiKeyHelper') &&
          state.authentication === CustomModelAuthentication.Stored
            ? CustomModelAuthentication.None
            : state.authentication,
        preservedSecrets: state.preservedSecrets.filter(
          (path) => !isSameCustomModelSecretPath(path, action.path)
        ),
      };
    case 'mode':
      if (
        action.value === CustomModelEditorMode.Form &&
        !canUseCustomModelForm(value, state.entityType)
      )
        return state;
      return {
        ...state,
        mode: action.value,
        extraArgsDraft:
          action.value === CustomModelEditorMode.Json
            ? undefined
            : state.extraArgsDraft,
        ...(action.value === CustomModelEditorMode.Form
          ? {
              authenticationTouched: true,
              authentication: getCustomModelAuthentication({
                value,
                preservedSecrets: getCustomModelEditorSecrets(state),
              }),
            }
          : {}),
      };
    case 'entries':
      break;
    case 'field':
      break;
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
  if (!value) return state;
  if (action.type !== 'entries' && action.type !== 'field') return state;
  const field = getCustomModelEditorFields(state).find(
    (item) => item.id === action.field
  );
  if (field?.readOnly) return state;
  if (action.type === 'entries') {
    if (field?.control !== 'key-value') return state;
    const names = action.entries.map((entry) => entry.name);
    const hasIncompleteOrDuplicateName = action.entries.some(
      ({ name, value: entryValue }, index) =>
        !name.trim() ||
        !entryValue ||
        names.some(
          (other, otherIndex) =>
            otherIndex < index &&
            (action.field === 'extraHeaders'
              ? other.toLowerCase() === name.toLowerCase()
              : other === name)
        )
    );
    const entriesValue = action.entries.length
      ? hasIncompleteOrDuplicateName
        ? action.entries
        : Object.fromEntries(
            action.entries.map(({ name, value: entryValue }) => [
              name,
              entryValue,
            ])
          )
      : undefined;
    return {
      ...state,
      json:
        action.field === 'extraHeaders'
          ? serializePatchedCustomModelObject(value, {
              extraHeaders: entriesValue,
            })
          : serializePatchedCustomModelObject(value, {
              bedrock: {
                ...(isObjectRecord(value.bedrock) ? value.bedrock : {}),
                requestMetadata: entriesValue,
              },
            }),
    };
  }
  if (action.type !== 'field') return state;
  if (
    !field ||
    (field.control === 'choice' &&
      !field.options.some((option) => option.value === action.value))
  )
    return state;
  let next = state;
  let patch: Record<string, unknown>;
  const providerPatch = (provider: string) => ({
    provider,
    ...(provider !== ModelProvider.ANTHROPIC &&
    value.authMode === CustomModelAuthMode.Bearer
      ? { authMode: undefined }
      : {}),
  });
  switch (action.field) {
    case 'preset': {
      const preset = getCustomModelEditorPresets(state).find(
        (item) => item.id === action.value
      );
      if (!preset) return state;
      const applyDefault =
        !state.isEditing &&
        !state.authenticationTouched &&
        !value.apiKey &&
        !value.apiKeyHelper &&
        !getCustomModelEditorSecrets(state).some(
          (path) => path[0] === 'apiKey' || path[0] === 'apiKeyHelper'
        );
      if (preset.id === 'azure') {
        if (value.azure !== undefined) return state;
        // A hand-written Azure endpoint becomes the block's destination.
        const endpoint =
          typeof value.baseUrl === 'string' &&
          isAzureAiEndpointUrl(value.baseUrl)
            ? new URL(value.baseUrl).origin
            : undefined;
        patch = {
          ...providerPatch(
            String(
              value.provider === ModelProvider.BEDROCK_CONVERSE
                ? ModelProvider.ANTHROPIC
                : value.provider
            )
          ),
          baseUrl: undefined,
          bedrock: undefined,
          azure: endpoint ? { endpoint } : { resource: '' },
          ...(applyDefault ? { apiKey: '' } : {}),
        };
        if (value.bedrock !== undefined)
          next = {
            ...next,
            preservedSecrets: state.preservedSecrets.filter(
              (path) => path[0] !== 'bedrock'
            ),
          };
        if (applyDefault)
          next = { ...next, authentication: CustomModelAuthentication.ApiKey };
        break;
      }
      if (preset.id === 'bedrock') {
        if (value.bedrock !== undefined) return state;
        const provider =
          value.provider === ModelProvider.GENERIC_CHAT_COMPLETION_API
            ? ModelProvider.BEDROCK_CONVERSE
            : value.provider;
        patch = {
          ...providerPatch(String(provider)),
          baseUrl: undefined,
          apiKey: undefined,
          apiKeyHelper: undefined,
          apiKeyHelperTtlMs: undefined,
          authMode: undefined,
          extraHeaders:
            state.entityType === 'provider' ? undefined : value.extraHeaders,
          bedrock: { authMethod: CustomModelBedrockAuthMethod.AwsCredentials },
          azure: undefined,
        };
        next = {
          ...state,
          authentication: CustomModelAuthentication.None,
          preservedSecrets: state.preservedSecrets.filter(
            (path) =>
              path[0] !== 'apiKey' &&
              path[0] !== 'apiKeyHelper' &&
              (state.entityType !== 'provider' || path[0] !== 'extraHeaders')
          ),
        };
        break;
      }
      patch = {
        ...providerPatch(preset.provider),
        bedrock: undefined,
        azure: undefined,
        baseUrl: preset.baseUrl,
        ...(applyDefault ? { apiKey: preset.isKeyless ? undefined : '' } : {}),
      };
      if (value.bedrock !== undefined)
        next = {
          ...next,
          preservedSecrets: state.preservedSecrets.filter(
            (path) => path[0] !== 'bedrock'
          ),
        };
      if (applyDefault)
        next = {
          ...next,
          authentication: preset.isKeyless
            ? CustomModelAuthentication.None
            : CustomModelAuthentication.ApiKey,
        };
      break;
    }
    case 'authentication': {
      const authentication = Object.values(CustomModelAuthentication).find(
        (item) => item === action.value
      );
      if (!authentication) return state;
      if (authentication === state.authentication)
        return { ...state, authenticationTouched: true };
      next = {
        ...next,
        authentication,
        authenticationTouched: true,
        preservedSecrets:
          authentication === CustomModelAuthentication.Stored
            ? state.preservedSecrets
            : state.preservedSecrets.filter(
                (path) => path[0] !== 'apiKey' && path[0] !== 'apiKeyHelper'
              ),
      };
      patch = {
        apiKey:
          authentication === CustomModelAuthentication.ApiKey ||
          authentication === CustomModelAuthentication.Environment
            ? ''
            : undefined,
        apiKeyHelper:
          authentication === CustomModelAuthentication.Helper ? '' : undefined,
        apiKeyHelperTtlMs: undefined,
      };
      break;
    }
    case 'apiKey':
      next = {
        ...next,
        authenticationTouched: true,
        preservedSecrets: state.preservedSecrets.filter(
          (path) => path[0] !== 'apiKey' && path[0] !== 'apiKeyHelper'
        ),
      };
      patch = {
        apiKey:
          state.authentication === CustomModelAuthentication.Environment &&
          action.value &&
          !action.value.startsWith('${')
            ? `\${${action.value}}`
            : action.value,
      };
      break;
    case 'provider':
      patch = providerPatch(action.value);
      break;
    case 'authMode':
      patch = {
        authMode:
          action.value === CustomModelAuthMode.ProviderDefault
            ? undefined
            : action.value,
      };
      break;
    case 'bedrock.awsProfile':
    case 'bedrock.authMethod':
    case 'bedrock.awsRegion':
    case 'bedrock.bedrockBaseUrl':
    case 'bedrock.awsAuthRefresh':
    case 'bedrock.awsCredentialExport': {
      const bedrock = value.bedrock;
      if (!isObjectRecord(bedrock)) return state;
      const key = action.field.slice('bedrock.'.length);
      const updated: Record<string, unknown> = { ...bedrock };
      if (action.field === 'bedrock.authMethod') {
        if (
          action.value === CUSTOM_MODEL_DEFAULT_OPTION ||
          action.value === bedrock.authMethod
        )
          return state;
        updated.authMethod = action.value;
        if (action.value !== CustomModelBedrockAuthMethod.AwsCredentials)
          delete updated.awsAuthRefresh;
        if (action.value !== CustomModelBedrockAuthMethod.CredentialsCommand)
          delete updated.awsCredentialExport;
        if (action.value === CustomModelBedrockAuthMethod.EnvironmentApiKey)
          delete updated.awsProfile;
        next = {
          ...next,
          preservedSecrets: state.preservedSecrets.filter(
            (path) =>
              path[0] !== 'bedrock' ||
              (path[1] === 'awsAuthRefresh' &&
                action.value === CustomModelBedrockAuthMethod.AwsCredentials) ||
              (path[1] === 'awsCredentialExport' &&
                action.value ===
                  CustomModelBedrockAuthMethod.CredentialsCommand)
          ),
        };
        patch = { bedrock: updated };
        break;
      }
      if (action.value) updated[key] = action.value;
      else delete updated[key];
      patch = { bedrock: updated };
      break;
    }
    case 'azure.resource':
    case 'azure.endpoint':
    case 'azure.tenantId':
    case 'azure.authMethod': {
      const azure = value.azure;
      if (!isObjectRecord(azure)) return state;
      const updated: Record<string, unknown> = { ...azure };
      if (action.field === 'azure.authMethod') {
        const entra = action.value === CustomModelAzureAuthMethod.EntraId;
        if (entra === (azure.authMethod === CustomModelAzureAuthMethod.EntraId))
          return state;
        if (entra) {
          updated.authMethod = CustomModelAzureAuthMethod.EntraId;
          patch = {
            azure: updated,
            apiKey: undefined,
            apiKeyHelper: undefined,
            apiKeyHelperTtlMs: undefined,
          };
          next = {
            ...next,
            authentication: CustomModelAuthentication.None,
            authenticationTouched: true,
            preservedSecrets: state.preservedSecrets.filter(
              (path) => path[0] !== 'apiKey' && path[0] !== 'apiKeyHelper'
            ),
          };
        } else {
          delete updated.authMethod;
          delete updated.tenantId;
          patch = { azure: updated, apiKey: '' };
          next = {
            ...next,
            authentication: CustomModelAuthentication.ApiKey,
            authenticationTouched: true,
          };
        }
        break;
      }
      const key = action.field.slice('azure.'.length);
      if (action.value) updated[key] = action.value;
      else delete updated[key];
      // The schema accepts exactly one destination.
      if (action.value && key === 'resource') delete updated.endpoint;
      if (action.value && key === 'endpoint') delete updated.resource;
      patch = { azure: updated };
      break;
    }
    case 'extraArgs':
      next = { ...state, extraArgsDraft: action.value };
      patch = {
        extraArgs: action.value
          ? parseCustomModelExtraArgs(action.value)
          : undefined,
      };
      break;
    default:
      patch = {
        [action.field]: !action.value
          ? undefined
          : field.control === 'choice' &&
              action.value === CUSTOM_MODEL_DEFAULT_OPTION
            ? undefined
            : OPTIONAL_BOOLEAN_FIELDS.some((key) => key === action.field)
              ? action.value === 'true'
              : field.control === 'number' && /^\d+$/.test(action.value)
                ? Number(action.value)
                : action.value,
      };
  }
  if (state.entityType === 'provider') {
    const suggestedId = (name: string) =>
      name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^[-_]+|-+$/g, '');
    if (
      !state.isEditing &&
      action.field === 'displayName' &&
      (!value.id || value.id === suggestedId(String(value.displayName ?? '')))
    )
      patch.id = suggestedId(action.value);
    if (action.field === 'preset')
      patch = {
        ...patch,
        type: action.value,
        provider: undefined,
        wire:
          action.value === ByokProviderType.Bedrock
            ? ModelProvider.ANTHROPIC
            : undefined,
      };
    if (action.field === 'provider') patch = { wire: action.value };
  }
  return { ...next, json: serializePatchedCustomModelObject(value, patch) };
}

/** Drops blank values and blank editor rows, which hold no user data. */
function pruneEmptyCustomModelValue(field: unknown): unknown {
  if (Array.isArray(field)) {
    const entries = field
      .map(pruneEmptyCustomModelValue)
      .filter((entry) => entry !== undefined);
    return entries.length ? entries : undefined;
  }
  if (isObjectRecord(field)) {
    const entries = Object.entries(field).flatMap(([key, entry]) => {
      const pruned = pruneEmptyCustomModelValue(entry);
      return pruned === undefined ? [] : [[key, pruned] as const];
    });
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  return field === '' ? undefined : field;
}

/**
 * Whether selecting a provider preset removes or changes something the user
 * set. Empty values and the current preset's own defaults are not user data, so
 * a fresh draft switches without a confirmation.
 */
export function customModelPresetChangeRisksUserData(
  state: CustomModelEditorState,
  presetId: string
): boolean {
  const value = parseCustomModelObject(state.json);
  if (!value) return false;
  const next = reduceCustomModelEditor(state, {
    type: 'field',
    field: 'preset',
    value: presetId,
  });
  if (next.preservedSecrets.length < state.preservedSecrets.length) return true;
  const after = parseCustomModelObject(next.json) ?? {};
  const fresh = createCustomModelEditorState({
    entityType: state.entityType,
    azureFoundry: state.azureFoundry,
  });
  // Bedrock and Azure keep the API format of the preset chosen before them,
  // so their defaults start from the current format rather than Anthropic's.
  const defaults =
    parseCustomModelObject(
      reduceCustomModelEditor(
        state.entityType
          ? fresh
          : {
              ...fresh,
              json: serializePatchedCustomModelObject(
                parseCustomModelObject(fresh.json) ?? {},
                { provider: value.provider }
              ),
            },
        {
          type: 'field',
          field: 'preset',
          value: getCustomModelPreset(value, state.entityType).id,
        }
      ).json
    ) ?? {};
  // Values are parsed JSON, so serialized comparison is structural equality.
  const same = (left: unknown, right: unknown) =>
    JSON.stringify(pruneEmptyCustomModelValue(left)) ===
    JSON.stringify(pruneEmptyCustomModelValue(right));
  return Object.entries(value).some(
    ([key, field]) =>
      pruneEmptyCustomModelValue(field) !== undefined &&
      !same(field, defaults[key]) &&
      !same(field, after[key])
  );
}
