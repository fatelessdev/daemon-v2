import {
  ApiProvider,
  ModelID,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarn, MetaError } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';
import { isImageModelId } from '@factory/utils/image-models';
import {
  findClosestModelId,
  getLLMConfig,
  ModelApiEndpoint,
  resolveCustomModelCapabilityId,
} from '@factory/utils/llm';
import { isOpenAIPlatformApiProvider } from '@factory/utils/llm/providers/openai';

import { getLeasedCredentialProvider } from '../provider/leased-credentials';
import { BEDROCK_LEGACY_TOOL_STREAMING_MODEL } from './constants';
import { EagerInputStreamingCapability, ProviderRoute } from './enums';

import type { ManagedLlmProxyUrls } from './types';
import type { CustomModel } from '@factory/common/settings';
import type { LLMModelConfig } from '@factory/utils/llm';

// ---------------------------------------------------------------------------
// Provider detection helpers
// ---------------------------------------------------------------------------

/**
 * Check if a model provider is Google and should use the Gemini native API.
 */
function isGoogleProvider(
  modelProvider: ModelProvider
): modelProvider is ModelProvider.GOOGLE {
  return modelProvider === ModelProvider.GOOGLE;
}

function assertUnhandledModelProvider(provider: never): never {
  throw new MetaError('Unhandled model provider', { value: provider });
}

/**
 * Closed provider-to-transport classification consumed by the execution
 * registry. New ModelProvider members must make an explicit choice.
 */
export function resolveProviderRoute({
  modelProvider,
  apiModelProvider,
  apiEndpoint,
  modelId,
  e2eMockEnabled,
}: {
  modelProvider: ModelProvider;
  apiModelProvider?: ModelProvider;
  apiEndpoint?: ModelApiEndpoint;
  modelId?: string;
  e2eMockEnabled: boolean;
}): ProviderRoute {
  if (e2eMockEnabled) return ProviderRoute.E2EMock;
  if (isGoogleProvider(modelProvider)) return ProviderRoute.Gemini;
  switch (modelProvider) {
    case ModelProvider.BEDROCK_CONVERSE:
      return ProviderRoute.BedrockConverse;
    case ModelProvider.FACTORY:
      if (apiModelProvider === ModelProvider.ANTHROPIC) {
        return ProviderRoute.Anthropic;
      }
      return apiEndpoint === ModelApiEndpoint.Responses
        ? ProviderRoute.OpenAIResponses
        : ProviderRoute.OpenAIChat;
    case ModelProvider.GENERIC_CHAT_COMPLETION_API:
      return ProviderRoute.OpenAIChat;
    case ModelProvider.OPENAI:
    case ModelProvider.XAI:
      return modelId && isImageModelId(modelId)
        ? ProviderRoute.OpenAIImage
        : ProviderRoute.OpenAIResponses;
    case ModelProvider.ANTHROPIC:
      return ProviderRoute.Anthropic;
    default:
      return assertUnhandledModelProvider(modelProvider);
  }
}

/**
 * Whether a provider/model accepts the streaming beta header or per-tool
 * `eager_input_streaming` field. The Claude API, Vertex, and Azure Foundry
 * accept both. Bedrock accepts only the header, except for Opus 4.1, whose
 * legacy request remains unchanged pending live compatibility.
 * Anthropic-wire-compatible non-Claude providers support neither capability.
 */
export function supportsEagerInputStreaming(
  provider: ApiProvider | undefined,
  {
    model,
    capability,
  }: { model: string; capability: EagerInputStreamingCapability }
): boolean {
  const supportsToolField =
    provider === ApiProvider.ANTHROPIC ||
    provider === ApiProvider.VERTEX_ANTHROPIC ||
    provider === ApiProvider.AZURE_ANTHROPIC;
  switch (capability) {
    case EagerInputStreamingCapability.ToolField:
      return supportsToolField;
    case EagerInputStreamingCapability.BetaHeader:
      return (
        supportsToolField ||
        (provider === ApiProvider.BEDROCK_ANTHROPIC &&
          model !== BEDROCK_LEGACY_TOOL_STREAMING_MODEL)
      );
    default:
      return assertNever(capability);
  }
}

/**
 * Whether a request may use a provider-native deferred-tool protocol.
 * Requires both:
 *
 * - A model whose registry entry opts in
 *   (`LLMModelConfig.supportsMidConversationToolChanges`); custom/unknown
 *   models have no registry entry (`undefined`) and are always excluded.
 * - An ApiProvider that accepts its native protocol. Anthropic documents its
 *   beta on the Claude API, Bedrock, and Vertex, but Vertex is excluded:
 *   continuations through the proxy's global Vertex endpoint rarely land on
 *   the regional cache holding the previous turn's prefix, so the beta's
 *   cache-preservation benefit does not materialize there. Azure Foundry
 *   also accepts the beta, and needs it most: it enforces the
 *   preserved-thinking prefix check, so growing the eager `tools` array
 *   would invalidate every earlier signed thinking block. Wire-compatible
 *   non-Claude providers (Fireworks/MiniMax, Snowflake) neither implement
 *   the beta nor forward the header. OpenAI, Azure, and Bedrock's
 *   OpenAI-compatible Responses endpoint support client-executed tool use.
 */
export function supportsMidConversationToolChanges(
  provider: ApiProvider | undefined,
  modelConfig:
    | Pick<LLMModelConfig, 'supportsMidConversationToolChanges'>
    | undefined
): boolean {
  return (
    modelConfig?.supportsMidConversationToolChanges === true &&
    (provider === ApiProvider.ANTHROPIC ||
      provider === ApiProvider.BEDROCK_ANTHROPIC ||
      provider === ApiProvider.AZURE_ANTHROPIC ||
      provider === ApiProvider.OPENAI ||
      provider === ApiProvider.AZURE_OPENAI ||
      provider === ApiProvider.BEDROCK_OPENAI)
  );
}

/**
 * Whether a request can carry in-band effort changes (see
 * `planMidConversationEffort`). Requires a model whose registry entry opts
 * in (`LLMModelConfig.supportsMidConversationEffortChanges`) and an
 * ApiProvider that accepts OpenAI's `configuration_update` items: OpenAI,
 * Azure OpenAI and Databricks. Bedrock's and Snowflake's Responses endpoints
 * reject them for the same models. Claude is absent: it holds a change made
 * inside a tool loop until the next user message with new input, and a
 * top-level effort change keeps its cached prefix.
 */
export function supportsMidConversationEffortChanges(
  provider: ApiProvider | undefined,
  modelConfig:
    | Pick<LLMModelConfig, 'supportsMidConversationEffortChanges'>
    | undefined
): boolean {
  return (
    modelConfig?.supportsMidConversationEffortChanges === true &&
    (provider === ApiProvider.OPENAI ||
      provider === ApiProvider.AZURE_OPENAI ||
      provider === ApiProvider.DATABRICKS)
  );
}

/**
 * Whether a Responses request sends the reminder rows the harness wrote in
 * full as `developer` messages. Requires a built-in OpenAI model and an
 * ApiProvider whose wire accepts mid-conversation developer messages: OpenAI
 * and Azure OpenAI both document the role. Bedrock, Snowflake and Databricks
 * are absent until their OpenAI-compatible endpoints are verified. A custom
 * model can fuzzy-match a registry entry without being served by its
 * provider, so it always keeps user-role reminders.
 */
export function supportsDeveloperRoleSystemReminders(
  provider: ApiProvider | undefined,
  modelConfig: Pick<LLMModelConfig, 'provider'> | undefined,
  { isCustomModel }: { isCustomModel: boolean }
): boolean {
  return (
    !isCustomModel &&
    modelConfig?.provider === ModelProvider.OPENAI &&
    isOpenAIPlatformApiProvider(provider)
  );
}

/**
 * Whether an Anthropic Messages request sends the reminder rows the harness
 * wrote in full as mid-conversation `system` messages. Requires a model whose
 * registry entry opts in (`LLMModelConfig.supportsMidConversationSystemMessages`;
 * models without it reject the role with a 400) and an ApiProvider that
 * serves the role for those models: the Claude API, Vertex, Bedrock and
 * Azure Foundry. Snowflake and other wire-compatible providers are absent. A
 * custom model can fuzzy-match a registry entry without being served by its
 * provider, so it always keeps user-role reminders.
 */
export function supportsMidConversationSystemMessages(
  provider: ApiProvider | undefined,
  modelConfig:
    | Pick<LLMModelConfig, 'supportsMidConversationSystemMessages'>
    | undefined,
  { isCustomModel }: { isCustomModel: boolean }
): boolean {
  return (
    !isCustomModel &&
    modelConfig?.supportsMidConversationSystemMessages === true &&
    (provider === ApiProvider.ANTHROPIC ||
      provider === ApiProvider.VERTEX_ANTHROPIC ||
      provider === ApiProvider.BEDROCK_ANTHROPIC ||
      provider === ApiProvider.AZURE_ANTHROPIC)
  );
}

function isOpenAIClientToolSearchModel(modelId: string): boolean {
  const version = /(?:^|[._-])gpt[._-]?(\d+)(?:[.-](\d+))?/i.exec(modelId);
  if (version === null) return false;
  const major = Number(version[1]);
  const minor = version[2] === undefined ? 0 : Number(version[2]);
  return major > 5 || (major === 5 && minor >= 4);
}

/**
 * Native OpenAI client tool search is available on GPT-5.4+ Responses
 * endpoints. Registry models use their explicit capability. BYOK models can
 * fuzzy-match unrelated registry entries, so when an upstream model id is
 * supplied it is the sole source of truth and must identify GPT-5.4+. A
 * custom model whose leased-credential route rejects the native tool never
 * uses it.
 */
export function supportsOpenAIClientToolSearch(
  provider: ApiProvider,
  modelConfig:
    | Pick<LLMModelConfig, 'supportsMidConversationToolChanges'>
    | undefined,
  modelId?: string,
  customModel?: CustomModel | null
): boolean {
  if (
    getLeasedCredentialProvider(customModel)?.supportsClientToolSearch === false
  ) {
    return false;
  }
  const modelSupportsToolSearch =
    modelId !== undefined
      ? isOpenAIClientToolSearchModel(modelId)
      : modelConfig?.supportsMidConversationToolChanges === true;
  return (
    modelSupportsToolSearch &&
    (provider === ApiProvider.OPENAI ||
      provider === ApiProvider.AZURE_OPENAI ||
      provider === ApiProvider.BEDROCK_OPENAI)
  );
}

/**
 * Determine whether the given model should use the OpenAI SDK (and `/api/llm/o/v1` proxy).
 * This mirrors the provider routing logic in `createLLMStreamingCore.ts`.
 *
 * Note: Google is NOT included here because it uses the Gemini native API
 * (`/api/llm/g/v1/generate`) with raw fetch + SSE, not the OpenAI SDK.
 */
function isOpenAICompatibleProvider(modelProvider: ModelProvider): boolean {
  return (
    modelProvider === ModelProvider.OPENAI ||
    modelProvider === ModelProvider.XAI ||
    modelProvider === ModelProvider.FACTORY ||
    modelProvider === ModelProvider.GENERIC_CHAT_COMPLETION_API
  );
}

/**
 * Whether reasoning signed under `modelProvider` is OpenAI Responses-format
 * history that a Responses turn may keep instead of downgrading it to text.
 * Thinking-block normalization is its only consumer.
 *
 * This is not transport selection; `resolveProviderRoute` owns that. A
 * Factory model served through `ModelApiEndpoint.Responses` is sent through
 * Responses but stays excluded here, so its encrypted reasoning is
 * deliberately not replayed on later turns.
 */
export function shouldUseResponsesAPI(modelProvider: ModelProvider): boolean {
  return (
    modelProvider === ModelProvider.OPENAI ||
    modelProvider === ModelProvider.XAI
  );
}

/**
 * Check if a model is a Fireworks Anthropic-compat model (Factory model routed
 * via Fireworks using Anthropic wire format). These use the Anthropic SDK despite
 * having a FACTORY modelProvider.
 *
 * Examples: MiniMax M2.5 (provider: FACTORY, apiModelProvider: ANTHROPIC,
 * apiProviders: [FIREWORKS]).
 */
export function isFireworksAnthropicCompatModel(
  modelId: string,
  modelProvider: ModelProvider
): boolean {
  if (modelProvider !== ModelProvider.FACTORY) return false;
  try {
    const registryConfig = getLLMConfig({ modelId: modelId as ModelID });
    return (
      (registryConfig.apiProviders?.includes(ApiProvider.FIREWORKS) ?? false) &&
      registryConfig.apiModelProvider === ModelProvider.ANTHROPIC
    );
  } catch (error) {
    logWarn(
      '[LLM] Unknown model; assuming not a Fireworks Anthropic-compatible model',
      { modelId, cause: error }
    );
    return false;
  }
}

/**
 * Resolve the effective provider semantics for OpenAI Chat Completions interop.
 *
 * Some BYOK/custom models use the generic chat-completions path while still
 * speaking Gemini's OpenAI-compatible dialect, which requires preserving
 * `extra_content.google.thought_signature` across tool turns.
 */
export function resolveChatCompletionsInteropProvider(
  modelId: string,
  modelProvider: ModelProvider,
  customModel?: Pick<CustomModel, 'baseUrl' | 'baseModelId'> | null
): ModelProvider {
  if (modelProvider !== ModelProvider.GENERIC_CHAT_COMPLETION_API) {
    return modelProvider;
  }

  const registryModelId = customModel
    ? resolveCustomModelCapabilityId({
        model: modelId,
        baseModelId: customModel.baseModelId,
      })
    : findClosestModelId(modelId);
  const capabilityModelId = registryModelId ?? modelId;
  const normalizedModelId = capabilityModelId.toLowerCase();
  const normalizedBaseUrl = customModel?.baseUrl?.toLowerCase() ?? '';
  const isGeminiModel =
    normalizedModelId.startsWith('gemini-') ||
    (registryModelId !== undefined &&
      getLLMConfig({ modelId: registryModelId }).provider ===
        ModelProvider.GOOGLE);
  const isGoogleCompatibleBaseUrl =
    normalizedBaseUrl.includes('generativelanguage.googleapis.com') ||
    normalizedBaseUrl.includes('aiplatform.googleapis.com');

  return isGeminiModel || isGoogleCompatibleBaseUrl
    ? ModelProvider.GOOGLE
    : modelProvider;
}

// ---------------------------------------------------------------------------
// URL resolution helpers
// ---------------------------------------------------------------------------

/**
 * Determine the proxy base URL for the given model and provider, relative to
 * the caller-resolved managed proxy root
 * (`SendMessagePlatform.managedLlmProxyRoot`).
 *
 * - Fireworks Anthropic-compat → `/a` (Anthropic SDK path)
 * - OpenAI, XAI, Factory, Generic → `/o/v1`
 * - Google → `/o/v1` (OpenAI client placeholder; Gemini actually
 *   uses raw fetch to `llmProxyUrls.geminiGenerateUrl`)
 * - Anthropic → `/a`
 */
export function getProxyBaseURL(
  modelId: string,
  modelProvider: ModelProvider,
  proxyUrls: Pick<
    ManagedLlmProxyUrls,
    'anthropicMessagesBaseUrl' | 'openAIResponsesBaseUrl'
  >
): string {
  if (isFireworksAnthropicCompatModel(modelId, modelProvider)) {
    return proxyUrls.anthropicMessagesBaseUrl;
  }
  // Google gets /o/v1 because AgentLoop creates an OpenAI client
  // as a placeholder, even though Gemini uses raw fetch to a different endpoint.
  if (
    isOpenAICompatibleProvider(modelProvider) ||
    isGoogleProvider(modelProvider)
  ) {
    return proxyUrls.openAIResponsesBaseUrl;
  }
  // Anthropic and other non-OpenAI-compatible providers
  return proxyUrls.anthropicMessagesBaseUrl;
}
