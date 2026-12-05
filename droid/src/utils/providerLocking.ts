import {
  ApiProvider,
  type ModelID,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { resolveProviderRoutingProviders } from '@factory/utils/llm';

import type {
  DynamicConfigTypes,
  PROVIDER_ROUTING,
} from '@factory/common/feature-flags';

export class ProviderRoutingFailoverState {
  private readonly failovers = new Map<string, ApiProvider[]>();

  private readonly selected = new Map<string, ApiProvider>();

  roster(modelId: string): ApiProvider[] | undefined {
    return this.failovers.get(modelId);
  }

  freeze(modelId: string, providers: readonly ApiProvider[]): void {
    if (!this.failovers.has(modelId))
      this.failovers.set(modelId, [...providers]);
  }

  selectedProvider(modelId: string): ApiProvider | undefined {
    return this.selected.get(modelId);
  }

  setProvider(modelId: string, provider: ApiProvider): void {
    const roster = this.failovers.get(modelId);
    if (roster === undefined || roster.includes(provider))
      this.selected.set(modelId, provider);
  }

  clear(): void {
    this.failovers.clear();
    this.selected.clear();
  }
}

export function resolveProviders(
  routingConfig: Readonly<DynamicConfigTypes[typeof PROVIDER_ROUTING]>,
  modelId: ModelID | string,
  modelProvider: ModelProvider,
  registryProviders: readonly ApiProvider[],
  registryFallback: 'first' | 'none' = 'first'
): ApiProvider[] {
  if (
    Object.hasOwn(routingConfig.models, modelId) &&
    routingConfig.models[modelId]?.length === 0
  )
    return [];
  const blocked = routingConfig.blockedProviders?.[modelId] ?? [];
  return resolveProviderRoutingProviders({
    configuredProviders: routingConfig.models[modelId],
    modelProvider,
    familyDefaults: routingConfig.defaults,
    registryProviders,
    registryFallback,
    providerFilter: (provider) =>
      registryProviders.includes(provider) && !blocked.includes(provider),
    modelId,
  });
}

interface SessionServiceLike {
  setLockedModelProviderOnce: (provider: ModelProvider) => void;
  getLockedApiProvider: () => ApiProvider | null;
  setLockedApiProviderOnce: (apiProvider: ApiProvider) => void;
  updateLockedApiProvider: (apiProvider: ApiProvider) => void;
  clearLockedApiProvider: () => void;
}

interface EnsureProviderLocksParams {
  sessionService: SessionServiceLike;
  provider: ModelProvider;
  isCustomModel?: boolean;
}

/**
 * Ensures session provider locks (model provider and API provider family) are
 * consistent with the selected model.
 */
export function ensureProviderLocks({
  sessionService,
  provider,
  isCustomModel,
}: EnsureProviderLocksParams): void {
  sessionService.setLockedModelProviderOnce(provider);

  const existingApiLock = sessionService.getLockedApiProvider();

  // Custom models bypass the Factory proxy. Clear any stale built-in
  // apiProviderLock so routing relies on the custom model settings instead.
  if (isCustomModel) {
    if (existingApiLock) {
      sessionService.clearLockedApiProvider();
    }
    return;
  }

  if (provider === ModelProvider.XAI) {
    if (!existingApiLock) {
      sessionService.setLockedApiProviderOnce(ApiProvider.XAI);
    } else if (existingApiLock !== ApiProvider.XAI) {
      sessionService.updateLockedApiProvider(ApiProvider.XAI);
    }
    return;
  }

  if (provider === ModelProvider.GOOGLE) {
    if (!existingApiLock) {
      sessionService.setLockedApiProviderOnce(ApiProvider.GOOGLE);
    } else if (existingApiLock !== ApiProvider.GOOGLE) {
      sessionService.updateLockedApiProvider(ApiProvider.GOOGLE);
    }
  }
  // Routed API provider locks (OpenAI, Anthropic, Factory, and generic chat
  // completions) are resolved, rotated, and persisted after successful responses
  // in the send path so failed providers are not saved before retry rotation
  // can run.
}
