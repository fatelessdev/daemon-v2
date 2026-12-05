import { PROVIDER_FAMILY_KEYS } from '@factory/common/feature-flags';
import {
  ApiProvider,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarnOnce } from '@factory/logging';

import type { ProviderFamilyKey } from './types';

const PROVIDER_FAMILY_KEY_BY_MODEL_PROVIDER: Partial<
  Record<ModelProvider, ProviderFamilyKey>
> = {
  [ModelProvider.ANTHROPIC]: PROVIDER_FAMILY_KEYS.anthropic,
  [ModelProvider.OPENAI]: PROVIDER_FAMILY_KEYS.openai,
  [ModelProvider.FACTORY]: PROVIDER_FAMILY_KEYS.factory,
  [ModelProvider.GENERIC_CHAT_COMPLETION_API]: PROVIDER_FAMILY_KEYS.factory,
};

export function getProviderFamilyKey(
  modelProvider: ModelProvider
): ProviderFamilyKey | undefined {
  return PROVIDER_FAMILY_KEY_BY_MODEL_PROVIDER[modelProvider];
}

export function resolveProviderRoutingProviders({
  configuredProviders,
  modelProvider,
  familyDefaults,
  registryProviders,
  providerFilter = () => true,
  registryFallback = 'first',
  modelId,
}: {
  configuredProviders?: readonly ApiProvider[];
  modelProvider: ModelProvider;
  familyDefaults: Readonly<Record<string, readonly ApiProvider[]>>;
  registryProviders: readonly ApiProvider[];
  providerFilter?: (provider: ApiProvider) => boolean;
  registryFallback?: 'all' | 'first' | 'none';
  modelId?: string;
}): ApiProvider[] {
  const filterProviders = (providers: readonly ApiProvider[]) =>
    providers.filter(providerFilter);

  const registryProvidersSet = new Set(registryProviders);

  // Filter configured providers: intersect with registry apiProviders, then
  // apply providerFilter. This ensures routing configs cannot select providers
  // outside the model's declared apiProviders, preventing region-gate
  // rejections when Statsig config drift puts disallowed providers in the list.
  const rawConfiguredProviders = configuredProviders ?? [];
  const registryFilteredConfigured = rawConfiguredProviders.filter((provider) =>
    registryProvidersSet.has(provider)
  );

  // Log warning if routing config contained disallowed providers (config drift)
  if (
    rawConfiguredProviders.length > 0 &&
    registryFilteredConfigured.length < rawConfiguredProviders.length
  ) {
    const disallowedProviders = rawConfiguredProviders.filter(
      (provider) => !registryProvidersSet.has(provider)
    );
    // Routing resolves on every request, and the drift lasts until the
    // config changes, so each model and drift is reported once per process.
    // The key sorts a copy so reordered configs with the same drift share it.
    const driftKey = [...new Set(disallowedProviders)].sort().join(',');
    logWarnOnce(
      `provider-routing-drift:${modelProvider}:${modelId ?? ''}:${driftKey}`,
      '[LLM] Routing config returned providers not in model registry',
      {
        modelId,
        modelProvider,
        reason: `configured=${rawConfiguredProviders.join(',')}, registry=${registryProviders.join(',')}, disallowed=${disallowedProviders.join(',')}`,
      }
    );
  }

  const filteredConfiguredProviders = filterProviders(
    registryFilteredConfigured
  );
  if (filteredConfiguredProviders.length > 0) {
    return filteredConfiguredProviders;
  }

  const familyKey = getProviderFamilyKey(modelProvider);
  const familyProviders = familyKey ? (familyDefaults[familyKey] ?? []) : [];
  const registryFilteredFamilyProviders = familyProviders.filter((provider) =>
    registryProvidersSet.has(provider)
  );
  const filteredFamilyProviders = filterProviders(
    registryFilteredFamilyProviders
  );
  if (filteredFamilyProviders.length > 0) {
    return filteredFamilyProviders;
  }

  const filteredRegistryProviders = filterProviders(registryProviders);
  if (registryFallback === 'all') {
    return filteredRegistryProviders;
  }
  if (registryFallback === 'first') {
    return filteredRegistryProviders.slice(0, 1);
  }
  return [];
}
