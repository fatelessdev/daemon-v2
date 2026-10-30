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
  listByokEligibleBuiltInModels,
  OPENROUTER_BYOK_MODEL_IDS,
  resolveApiProviderModelId,
  resolveProviderForSelection,
} from '../llm';
import { CREDENTIAL_SOURCE_BASE_URLS } from '../llm/constants';

import type { ConnectedModelProvider, ConnectedModelRoute } from './types';
import type { IsFeatureFlagEnabled } from '../llm/types';
import type { ModelProviderIntegrationType } from '@factory/common/integrations';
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
 * The model rows a connected provider's settings entry offers, for clients
 * that list them before any machine has derived them (a computer that does
 * not exist yet). Ids match what the machine derives, so a selection carries
 * over once it does.
 */
export function listConnectedProviderModels(
  provider: ConnectedModelProvider,
  isFeatureFlagEnabled: IsFeatureFlagEnabled
): { id: string; displayName: string; baseModelId: BuiltInModelID }[] {
  return listProviderOfferableModels(isFeatureFlagEnabled).flatMap((modelId) =>
    provider.route(modelId)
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
      : []
  );
}
