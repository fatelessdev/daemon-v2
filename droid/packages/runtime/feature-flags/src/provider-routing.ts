import {
  FactoryFeatureFlags,
  PROVIDER_ROUTING,
} from '@factory/common/feature-flags';

import {
  inspectRoutingCacheActivity,
  reconcileRoutingCacheActivity,
  withRenewedRoutingCacheActivity,
} from './routing-cache-policy';
import { createCachedConfigUpdater, readDynamicConfig } from './service';

import type { ProviderRoutingCacheActivity } from './types';
import type { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';

/** Read once at the provider-selection boundary, then reuse for every candidate. */
export function getBlockedProvidersForModel(
  modelId: string
): ReadonlySet<ApiProvider> {
  const config = readDynamicConfig(PROVIDER_ROUTING);
  return new Set(config?.blockedProviders[modelId] ?? []);
}

/**
 * Bind ownership before dispatch without I/O. A late completion cannot renew a
 * different principal or revive discarded state. Coalesce before taking a lock.
 */
export function createProviderRoutingCacheActivityRecorder(): (
  activity: ProviderRoutingCacheActivity
) => void {
  const cache = createCachedConfigUpdater();
  return (activity) => {
    const snapshot = cache.read();
    const gate = FactoryFeatureFlags.AutoProviderRouting;
    if (!snapshot || !(snapshot.flags[gate.statsigName] ?? gate.defaultValue))
      return;
    const memoryRouting = snapshot.configs[PROVIDER_ROUTING];
    if (
      !memoryRouting ||
      !inspectRoutingCacheActivity(memoryRouting, activity)
        .needsDiskReconciliation
    )
      return;

    cache.update((disk) => {
      const diskRouting = disk.configs[PROVIDER_ROUTING];
      if (!diskRouting) return;
      const previous = reconcileRoutingCacheActivity(
        diskRouting,
        memoryRouting
      );
      if (!previous) return;
      const next = withRenewedRoutingCacheActivity(previous, activity);
      if (next === previous) return;
      return { [PROVIDER_ROUTING]: next };
    });
  };
}
