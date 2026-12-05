import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';

import { CustomModelEditorGroup } from './enums';

import type { CustomModelConfiguration } from '../types';
import type { CustomModelProviderPreset } from './types';

/** Distinct from empty input because Select options cannot have an empty value. */
export const CUSTOM_MODEL_DEFAULT_OPTION = '__use-default__';

export const CUSTOM_MODEL_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export const CUSTOM_MODEL_DEFAULT_PROVIDER_PRESET = {
  id: 'anthropic',
  label: 'Anthropic',
  provider: ModelProvider.ANTHROPIC,
  baseUrl: 'https://api.anthropic.com',
  modelPlaceholder: 'claude-sonnet-4-5',
  apiKeyPlaceholder: 'sk-ant-...',
} satisfies CustomModelProviderPreset;

export const CUSTOM_MODEL_OTHER_PROVIDER_PRESET = {
  id: 'custom',
  label: 'Other provider',
  provider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
  baseUrl: '',
  modelPlaceholder: 'model-id',
  apiKeyPlaceholder: 'Your provider API key',
} satisfies CustomModelProviderPreset;

export const CUSTOM_MODEL_BEDROCK_PROVIDER_PRESET = {
  id: 'bedrock',
  label: 'AWS Bedrock',
  modelPlaceholder: 'anthropic.model',
} satisfies CustomModelProviderPreset;

/** Offered only when the editor state enables Azure AI Foundry. */
export const CUSTOM_MODEL_AZURE_PROVIDER_PRESET = {
  id: 'azure',
  label: 'Azure AI Foundry',
  modelPlaceholder: 'deployment-name',
} satisfies CustomModelProviderPreset;

export const CUSTOM_MODEL_PROVIDER_PRESETS: Exclude<
  CustomModelProviderPreset,
  { id: 'azure' }
>[] = [
  CUSTOM_MODEL_DEFAULT_PROVIDER_PRESET,
  {
    id: 'openai',
    label: 'OpenAI',
    provider: ModelProvider.OPENAI,
    baseUrl: 'https://api.openai.com/v1',
    modelPlaceholder: 'gpt-5-codex',
    apiKeyPlaceholder: 'sk-...',
  },
  CUSTOM_MODEL_BEDROCK_PROVIDER_PRESET,
  {
    id: 'openrouter',
    label: 'OpenRouter',
    provider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    baseUrl: CUSTOM_MODEL_OPENROUTER_BASE_URL,
    modelPlaceholder: 'qwen/qwen3-coder',
    apiKeyPlaceholder: 'sk-or-...',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    provider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    baseUrl: 'http://localhost:11434/v1',
    modelPlaceholder: 'qwen3:32b',
    apiKeyPlaceholder: 'Optional server credential',
    isKeyless: true,
  },
  CUSTOM_MODEL_OTHER_PROVIDER_PRESET,
];

/**
 * Every canonical field must have an explicit authoring surface on both
 * platforms. New fields belong in Advanced; a test pins the primary form.
 */
export const CUSTOM_MODEL_FIELD_SURFACES = {
  model: CustomModelEditorGroup.Model,
  id: CustomModelEditorGroup.Advanced,
  index: 'json',
  baseUrl: CustomModelEditorGroup.Advanced,
  apiKey: CustomModelEditorGroup.Authentication,
  apiKeyHelper: CustomModelEditorGroup.Authentication,
  apiKeyHelperTtlMs: CustomModelEditorGroup.AuthenticationOptions,
  // Each user's ChatGPT connection is managed in Settings > General; a
  // model opts in through its JSON definition.
  credentialSource: 'json',
  authMode: CustomModelEditorGroup.AuthenticationOptions,
  provider: CustomModelEditorGroup.Advanced,
  displayName: CustomModelEditorGroup.Display,
  maxContextLimit: CustomModelEditorGroup.Advanced,
  enableThinking: CustomModelEditorGroup.Advanced,
  thinkingMaxTokens: CustomModelEditorGroup.Advanced,
  maxOutputTokens: CustomModelEditorGroup.Advanced,
  reasoningEffort: CustomModelEditorGroup.Advanced,
  extraHeaders: CustomModelEditorGroup.Advanced,
  extraArgs: CustomModelEditorGroup.Advanced,
  noImageSupport: CustomModelEditorGroup.Advanced,
  // The Provider picker and nested fields own this container in Form.
  bedrock: CustomModelEditorGroup.Model,
  azure: CustomModelEditorGroup.Model,
  baseModelId: CustomModelEditorGroup.Advanced,
  useInRouter: 'json',
} as const satisfies Record<
  keyof CustomModelConfiguration,
  CustomModelEditorGroup | 'json'
>;

export const CUSTOM_MODEL_BEDROCK_FIELD_SURFACES = {
  authMethod: CustomModelEditorGroup.Authentication,
  awsProfile: CustomModelEditorGroup.Authentication,
  awsRegion: CustomModelEditorGroup.Model,
  bedrockBaseUrl: CustomModelEditorGroup.Model,
  awsAuthRefresh: CustomModelEditorGroup.Authentication,
  awsCredentialExport: CustomModelEditorGroup.Authentication,
  requestMetadata: CustomModelEditorGroup.Advanced,
} as const satisfies Record<
  keyof NonNullable<CustomModelConfiguration['bedrock']>,
  CustomModelEditorGroup | 'json'
>;

export const CUSTOM_MODEL_AZURE_FIELD_SURFACES = {
  resource: CustomModelEditorGroup.Model,
  endpoint: CustomModelEditorGroup.Model,
  authMethod: CustomModelEditorGroup.Authentication,
  tenantId: CustomModelEditorGroup.Authentication,
} as const satisfies Record<
  keyof NonNullable<CustomModelConfiguration['azure']>,
  CustomModelEditorGroup | 'json'
>;
