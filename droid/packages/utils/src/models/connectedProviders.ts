import {
  IntegrationTitles,
  IntegrationType,
  MODEL_PROVIDER_CONNECTIONS,
} from '@factory/common/integrations';
import {
  ApiProvider,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';

import {
  getModel,
  getProviderPublicBaseUrl,
  GITHUB_COPILOT_MODEL_ROUTES,
  isCustomModelID,
  listByokEligibleBuiltInModels,
  OPENROUTER_BYOK_MODEL_IDS,
  resolveApiProviderModelId,
  resolveProviderForSelection,
  VERCEL_AI_GATEWAY_MAX_OUTPUT_TOKENS,
  VERCEL_AI_GATEWAY_MODEL_IDS,
} from '../llm';
import {
  BEDROCK_MODEL_API_PROVIDERS,
  CREDENTIAL_SOURCE_BASE_URLS,
} from '../llm/constants';
import { matchesWildcard } from '../text/glob';
import {
  getAzureCustomModelEndpoint,
  resolveModelIdForCustomModelName,
} from './customModels';

import type { IsFeatureFlagEnabled } from '../llm/types';
import type { ConnectedModelProvider, ConnectedModelRoute } from './types';
import type { ModelProviderIntegrationType } from '@factory/common/integrations';
import type { AvailableModelConfig } from '@factory/droid-sdk-core/protocol/droid';
import type { BuiltInModelID } from '@factory/droid-sdk-core/protocol/llm';

/** The id an HTTP provider serves a built-in model under on `wire`, if it serves it there. */
function resolveHttpUpstreamModelId(
  modelId: BuiltInModelID,
  apiProvider: ApiProvider,
  wire: ModelProvider.ANTHROPIC | ModelProvider.OPENAI
): string | undefined {
  if (
    !getModel(modelId).apiProviders.includes(apiProvider) ||
    resolveProviderForSelection(modelId) !== wire
  ) {
    return undefined;
  }
  return resolveApiProviderModelId(modelId, apiProvider);
}

/** OpenRouter serves a built-in model under its own slug over Chat Completions. */
export function resolveOpenRouterRoute(
  modelId: BuiltInModelID
): ConnectedModelRoute | undefined {
  const upstreamModelId = OPENROUTER_BYOK_MODEL_IDS[modelId];
  return upstreamModelId === undefined
    ? undefined
    : { provider: ModelProvider.GENERIC_CHAT_COMPLETION_API, upstreamModelId };
}

/** Serves the models `apiProvider` hosts on `wire`, under that provider's own ids. */
function routeHttpModels(
  apiProvider: ApiProvider,
  wire: ModelProvider.ANTHROPIC | ModelProvider.OPENAI
): ConnectedModelProvider['route'] {
  return (modelId) => {
    const upstreamModelId = resolveHttpUpstreamModelId(
      modelId,
      apiProvider,
      wire
    );
    return upstreamModelId === undefined
      ? undefined
      : { provider: wire, upstreamModelId };
  };
}

/** How each connected account serves built-in models; every connection needs one. */
const CONNECTED_MODEL_PROVIDER_ROUTES = {
  [IntegrationType.CHATGPT]: routeHttpModels(
    ApiProvider.OPENAI,
    ModelProvider.OPENAI
  ),
  [IntegrationType.OPENROUTER]: resolveOpenRouterRoute,
  [IntegrationType.GITHUB_COPILOT]: (modelId) =>
    GITHUB_COPILOT_MODEL_ROUTES[modelId],
  [IntegrationType.VERCEL_AI_GATEWAY]: (modelId) => {
    const upstreamModelId = VERCEL_AI_GATEWAY_MODEL_IDS[modelId];
    if (upstreamModelId === undefined) return undefined;
    const maxOutputTokens = VERCEL_AI_GATEWAY_MAX_OUTPUT_TOKENS[modelId];
    return {
      provider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
      upstreamModelId,
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    };
  },
} as const satisfies Readonly<
  Record<ModelProviderIntegrationType, ConnectedModelProvider['route']>
>;

/** `MODEL_PROVIDER_CONNECTIONS` with the routing that turns each into models. */
export const CONNECTED_MODEL_PROVIDERS: readonly ConnectedModelProvider[] =
  Object.values(MODEL_PROVIDER_CONNECTIONS).map((connection) => ({
    ...connection,
    displayName: IntegrationTitles[connection.integration],
    baseUrl: CREDENTIAL_SOURCE_BASE_URLS[connection.credentialSource],
    route: CONNECTED_MODEL_PROVIDER_ROUTES[connection.integration],
  }));

export function getConnectedModelProvider(
  type: unknown
): ConnectedModelProvider | undefined {
  return CONNECTED_MODEL_PROVIDERS.find(
    (provider) => provider.providerType === type
  );
}

/**
 * Built-in models a provider entry may offer, in CLI display order: the
 * registry's BYOK list minus fast variants (a Factory billing construct, not
 * a separate upstream model), models hidden from the CLI, and models whose
 * launch flag is off.
 */
export function listProviderOfferableModels(
  isFeatureFlagEnabled: IsFeatureFlagEnabled
): BuiltInModelID[] {
  return listByokEligibleBuiltInModels().filter((modelId) => {
    const config = getModel(modelId);
    return (
      !config.baseVariant &&
      config.availableInCLI !== false &&
      (!config.featureFlag || isFeatureFlagEnabled(config.featureFlag))
    );
  });
}

/** Whether a provider entry's include/exclude filters admit a model. */
export function isProviderModelIncluded(
  models: { include?: string[]; exclude?: string[] } | undefined,
  modelId: string
): boolean {
  return (
    !models?.exclude?.some((pattern) => matchesWildcard(modelId, pattern)) &&
    (models?.include === undefined ||
      models.include.some((pattern) => matchesWildcard(modelId, pattern)))
  );
}

/**
 * The Azure API an Azure provider entry sends one model through, or
 * undefined when its resource serves the model on neither. Claude is served
 * only on Foundry hosts; a ${VAR} endpoint is checked once expanded.
 */
export function resolveAzureProviderApiProvider(
  azure: Parameters<typeof getAzureCustomModelEndpoint>[0],
  modelId: BuiltInModelID
): ApiProvider | undefined {
  const endpoint = getAzureCustomModelEndpoint(azure);
  const servesAnthropic =
    !endpoint ||
    !URL.canParse(endpoint) ||
    new URL(endpoint).hostname.endsWith('.services.ai.azure.com');
  const { apiProviders } = getModel(modelId);
  return [
    ...(servesAnthropic ? [ApiProvider.AZURE_ANTHROPIC] : []),
    ApiProvider.AZURE_OPENAI,
  ].find((candidate) => apiProviders.includes(candidate));
}

/**
 * The Bedrock API a Bedrock provider entry sends one model through, or
 * undefined when Bedrock serves it on neither.
 */
export function resolveBedrockProviderApiProvider(
  modelId: BuiltInModelID
): ApiProvider | undefined {
  const { apiProviders } = getModel(modelId);
  return BEDROCK_MODEL_API_PROVIDERS.find((candidate) =>
    apiProviders.includes(candidate)
  );
}

/**
 * The upstream model id and base URL an HTTP provider sends one model to, or
 * undefined when that provider does not serve it.
 */
export function resolveHttpProviderRoute({
  baseUrl,
  modelId,
  apiProvider,
  wire,
}: {
  baseUrl: string | undefined;
  modelId: BuiltInModelID;
  apiProvider: ApiProvider;
  wire: ModelProvider.ANTHROPIC | ModelProvider.OPENAI;
}): { upstreamModelId: string; baseUrl: string } | undefined {
  const upstreamModelId = resolveHttpUpstreamModelId(
    modelId,
    apiProvider,
    wire
  );
  const url = baseUrl ?? getProviderPublicBaseUrl(apiProvider, wire);
  if (upstreamModelId === undefined || url === undefined) return undefined;
  return { upstreamModelId, baseUrl: url };
}

/** The id and name of the custom model row a provider entry offers for one built-in model. */
export function getProviderModelIdentity({
  providerId,
  providerLabel,
  modelId,
}: {
  providerId: string;
  providerLabel: string;
  modelId: BuiltInModelID;
}): { id: string; displayName: string } {
  return {
    id: `custom:${providerId}/${modelId}`,
    displayName: `${getModel(modelId).name} · ${providerLabel}`,
  };
}

/**
 * The built-in model a custom row is, not merely behaves like, so clients can
 * list both as one model: a row a provider entry derived from the built-in
 * (see {@link getProviderModelIdentity}), or one whose upstream model name
 * confirms the model the way a latest-model alias reads it (see
 * {@link resolveModelIdForCustomModelName}). Undefined for a row that only
 * borrows a built-in's behavior, such as an admin's model sent under another
 * upstream ID, and for rows from hosts that do not report one.
 */
export function resolveCustomModelSameBuiltInId({
  id,
  behavesLikeModelId,
  upstreamModelId,
}: Pick<
  AvailableModelConfig,
  'id' | 'behavesLikeModelId' | 'upstreamModelId'
>): string | undefined {
  if (
    behavesLikeModelId !== undefined &&
    isCustomModelID(id) &&
    id.endsWith(`/${behavesLikeModelId}`)
  ) {
    return behavesLikeModelId;
  }
  return upstreamModelId === undefined
    ? undefined
    : resolveModelIdForCustomModelName(upstreamModelId);
}

/**
 * The model rows a connected provider's settings entry offers, for clients
 * that list them before any machine has derived them (a computer that does
 * not exist yet). Ids match what the machine derives, so a selection carries
 * over once it does. `availableModels` (upstream ids the account can use)
 * narrows the rows when the provider reported it; absent offers every
 * routable model.
 */
export function listConnectedProviderModels(
  provider: ConnectedModelProvider,
  isFeatureFlagEnabled: IsFeatureFlagEnabled,
  availableModels?: readonly string[]
): { id: string; displayName: string; baseModelId: BuiltInModelID }[] {
  return listProviderOfferableModels(isFeatureFlagEnabled).flatMap(
    (modelId) => {
      const route = provider.route(modelId);
      return route &&
        (availableModels === undefined ||
          availableModels.includes(route.upstreamModelId))
        ? [
            {
              ...getProviderModelIdentity({
                providerId: provider.providerType,
                providerLabel: provider.displayName,
                modelId,
              }),
              baseModelId: modelId,
            },
          ]
        : [];
    }
  );
}
