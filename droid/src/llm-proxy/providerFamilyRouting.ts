import { PROVIDER_ROUTING } from '@factory/common/feature-flags';
import { ProviderRoutingSource } from '@factory/common/llm';
import { ChatFailureReason } from '@factory/droid-core/core/enums';
import { LLMError } from '@factory/droid-core/llms/errors';
import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import { logInfo, MetaError } from '@factory/logging';
import { getCachedInferenceRegion } from '@factory/runtime/auth';
import { getFlag, readDynamicConfig } from '@factory/runtime/feature-flags';
import {
  MODEL_UNAVAILABLE_IN_REGION_MESSAGE,
  getProxyModelProvidersForRegion,
} from '@factory/utils/models';

import { getModelProviderInfo } from '@/llm-proxy/getModelProviderInfo';
import type {
  ModelProviderInfo,
  ProviderRoutingSession,
  ProviderRoutingSnapshot,
} from '@/llm-proxy/types';
import { getSessionService } from '@/services/SessionService';
import {
  ProviderRoutingFailoverState,
  resolveProviders,
} from '@/utils/providerLocking';

import type {
  ProviderResolution,
  ProviderRotationRequest,
} from '@factory/droid-core/llms/client/types';

const detachedRoutingSessions = new WeakSet<ProviderRoutingSession>();

/**
 * Captures a fixed provider lock and private, mutable failover state for one
 * detached send or replay candidate. The returned instance is registered to
 * bypass the active-chat guard in isRoutingSessionActive.
 * Reuse the instance across retries and recursive recovery to retain failed
 * provider/roster memory; never share it across concurrent sends or candidates.
 */
export function createOneShotProviderRoutingSession(
  routingSnapshot?: ProviderRoutingSnapshot
): ProviderRoutingSession {
  const state = new ProviderRoutingFailoverState();
  const lockedProvider = routingSnapshot?.apiProviderLock ?? null;
  const session: ProviderRoutingSession = {
    getCurrentSessionId: () => null,
    getProviderRoutingFailover: (modelId) => state.roster(modelId),
    freezeProviderRoutingFailover: (modelId, providers) =>
      state.freeze(modelId, providers),
    getProviderRoutingFailoverProvider: (modelId) =>
      state.selectedProvider(modelId),
    setProviderRoutingFailoverProvider: (modelId, provider) =>
      state.setProvider(modelId, provider),
    getLockedApiProvider: () => lockedProvider,
  };
  detachedRoutingSessions.add(session);
  return session;
}

export function isRoutingSessionActive(
  sessionId: string | undefined,
  sessionService: ProviderRoutingSession
): boolean {
  return (
    sessionId === undefined ||
    detachedRoutingSessions.has(sessionService) ||
    sessionService.getCurrentSessionId() === sessionId
  );
}

function eligibleProviders(
  modelInfo: ModelProviderInfo
): ReadonlySet<ApiProvider> {
  try {
    return new Set(
      getProxyModelProvidersForRegion(
        modelInfo.id,
        getCachedInferenceRegion(),
        getFlag
      )
    );
  } catch {
    return new Set(modelInfo.apiProviders);
  }
}

export function getEnabledProviders(modelId: string): ApiProvider[] {
  const routingConfig = readDynamicConfig(PROVIDER_ROUTING);
  if (!routingConfig) return [];
  const info = getModelProviderInfo(modelId);
  const eligible = eligibleProviders(info);
  return resolveProviders(
    routingConfig,
    info.id,
    info.modelProvider,
    info.apiProviders.filter((provider) => eligible.has(provider)),
    'none'
  );
}

export function getProviderRoutingAttributionForModel({
  lockedApiProvider,
  modelId,
  apiProvider,
}: {
  lockedApiProvider: ApiProvider | null;
  modelId: string | undefined;
  apiProvider: ApiProvider | undefined;
}): { source: ProviderRoutingSource } {
  return {
    source:
      lockedApiProvider === apiProvider && lockedApiProvider
        ? ProviderRoutingSource.SessionLock
        : modelId &&
            apiProvider &&
            getEnabledProviders(modelId).includes(apiProvider)
          ? ProviderRoutingSource.ConfiguredOrder
          : ProviderRoutingSource.RegistryDefault,
  };
}

function isModelRouteDisabled(modelId: string): boolean {
  return readDynamicConfig(PROVIDER_ROUTING)?.models[modelId]?.length === 0;
}

export function getRoutedApiProviders(
  modelInfo: ModelProviderInfo,
  sessionService: ProviderRoutingSession = getSessionService()
): ApiProvider[] {
  if (isModelRouteDisabled(modelInfo.id)) return [];
  const eligible = eligibleProviders(modelInfo);
  const registryProviders = modelInfo.apiProviders.filter((provider) =>
    eligible.has(provider)
  );
  const retained = sessionService.getProviderRoutingFailover(modelInfo.id);
  if (retained)
    return retained.filter((provider) => registryProviders.includes(provider));
  const configured = readDynamicConfig(PROVIDER_ROUTING);
  return configured
    ? resolveProviders(
        configured,
        modelInfo.id,
        modelInfo.modelProvider,
        registryProviders
      )
    : registryProviders.slice(0, 1);
}

/**
 * The eligible rotation state two predicates share, or `undefined` when the
 * request cannot rotate at all. `canRotateProvider` and
 * `usesFailoverRetryPolicy` differ only in how they read the retained branch,
 * so they derive the guard and the routed providers here so the two cannot
 * drift apart.
 */
function resolveRotationState(
  { model, currentProvider, sessionId, customModel }: ProviderRotationRequest,
  routingSession: ProviderRoutingSession
):
  | {
      providers: ApiProvider[];
      retained: ApiProvider[] | undefined;
      currentProvider: ApiProvider;
    }
  | undefined {
  if (
    customModel ||
    currentProvider === undefined ||
    !isRoutingSessionActive(sessionId, routingSession)
  )
    return undefined;
  const modelInfo = getModelProviderInfo(model);
  return {
    providers: getRoutedApiProviders(modelInfo, routingSession),
    retained: routingSession.getProviderRoutingFailover(modelInfo.id),
    currentProvider,
  };
}

export function canRotateProvider(
  request: ProviderRotationRequest,
  routingSession: ProviderRoutingSession = getSessionService()
): boolean {
  const state = resolveRotationState(request, routingSession);
  if (!state) return false;
  const { providers, retained, currentProvider } = state;
  return retained
    ? retained
        .slice(retained.indexOf(currentProvider) + 1)
        .some((provider) => providers.includes(provider))
    : providers.some((provider) => provider !== currentProvider);
}

export function usesFailoverRetryPolicy(
  request: ProviderRotationRequest,
  routingSession: ProviderRoutingSession = getSessionService()
): boolean {
  const state = resolveRotationState(request, routingSession);
  if (!state) return false;
  const { providers, retained, currentProvider } = state;
  return retained
    ? providers.length > 0
    : providers.some((provider) => provider !== currentProvider);
}

export function getNextProvider(
  {
    model,
    sessionId,
    currentProvider: requestedProvider,
    lockedProvider,
    onRotate,
    rotateIfValid: requestedRotation = true,
  }: ProviderResolution,
  sessionService: ProviderRoutingSession = getSessionService()
): ApiProvider {
  if (!isRoutingSessionActive(sessionId, sessionService)) {
    throw new DOMException(
      'Originating session is no longer active',
      'AbortError'
    );
  }
  const modelInfo = getModelProviderInfo(model);
  const eligible = eligibleProviders(modelInfo);
  const refusal =
    eligible.size === 0
      ? `${MODEL_UNAVAILABLE_IN_REGION_MESSAGE}. Select a different model.`
      : 'No providers available for this turn';
  if (isModelRouteDisabled(modelInfo.id)) {
    throw new LLMError({
      reason: ChatFailureReason.InvalidRequest,
      isRetryable: false,
      humanReadableMessage: refusal,
      metadata: {
        modelId: model,
        providerType: modelInfo.modelProvider,
      },
    });
  }
  const retainedAtEntry = sessionService.getProviderRoutingFailover(
    modelInfo.id
  );
  const selectedProvider = sessionService.getProviderRoutingFailoverProvider(
    modelInfo.id
  );
  const recoveringProvider =
    retainedAtEntry !== undefined && requestedProvider === undefined;
  const rotateIfValid = !recoveringProvider && requestedRotation;
  const currentProvider = rotateIfValid ? requestedProvider : selectedProvider;
  if (
    (!retainedAtEntry || lockedProvider === selectedProvider) &&
    lockedProvider &&
    modelInfo.apiProviders.includes(lockedProvider) &&
    eligible.has(lockedProvider)
  ) {
    sessionService.setProviderRoutingFailoverProvider(
      modelInfo.id,
      lockedProvider
    );
    return lockedProvider;
  }
  if (
    currentProvider &&
    !rotateIfValid &&
    modelInfo.apiProviders.includes(currentProvider) &&
    eligible.has(currentProvider)
  ) {
    return currentProvider;
  }
  if (
    currentProvider &&
    rotateIfValid &&
    !sessionService.getProviderRoutingFailover(modelInfo.id)
  ) {
    sessionService.freezeProviderRoutingFailover(modelInfo.id, [
      ...new Set(
        getRoutedApiProviders(modelInfo, sessionService).filter(
          (provider) => provider !== currentProvider
        )
      ),
    ]);
  }
  const providers = getRoutedApiProviders(modelInfo, sessionService);
  const retained = sessionService.getProviderRoutingFailover(modelInfo.id);
  const ordering = retained ?? providers;
  const index = currentProvider ? ordering.indexOf(currentProvider) + 1 : 0;
  const next = ordering
    .slice(index)
    .find((provider) => providers.includes(provider));
  if (!next) {
    throw new MetaError(refusal, {
      modelId: model,
      providerType: modelInfo.modelProvider,
    });
  }
  if (currentProvider && next !== currentProvider) {
    logInfo('[LLM] Rotating provider', {
      modelId: model,
      providerType: modelInfo.modelProvider,
      fromApiProvider: currentProvider,
      toApiProvider: next,
    });
    onRotate?.(currentProvider, next);
  }
  sessionService.setProviderRoutingFailoverProvider(modelInfo.id, next);
  return next;
}
