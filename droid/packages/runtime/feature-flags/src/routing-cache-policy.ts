import {
  PROVIDER_ROUTING,
  ProviderRoutingOrderingSchema,
} from '@factory/common/feature-flags';
import {
  ApiProvider,
  ModelID,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { logInfo, logWarn } from '@factory/logging';
import { isRecord } from '@factory/utils/json';
import {
  getProviderFamilyKey,
  getLLMConfig,
  getCrossSessionPromptCacheTtl,
  providerSupportsCrossSessionPromptCache,
  resolveModelId,
} from '@factory/utils/llm';

import { ProviderRoutingCacheSchema } from './schemas';

import type { CachedConfigs, ProviderRoutingCacheActivity } from './types';
import type { DynamicConfigTypes } from '@factory/common/feature-flags';
import type { z } from 'zod';

type RoutingCache = z.output<typeof ProviderRoutingCacheSchema>;

export function toServedRouting(
  routing: RoutingCache | undefined
): DynamicConfigTypes[typeof PROVIDER_ROUTING] | undefined {
  return routing ? ProviderRoutingOrderingSchema.parse(routing) : undefined;
}

const ROUTING_REFRESH_AFTER_MS = 5 * 60_000;
const CLOCK_SKEW_MS = 60_000;

export function routingNeedsRefresh(age: number): boolean {
  return age < -CLOCK_SKEW_MS || age >= ROUTING_REFRESH_AFTER_MS;
}

export function timestampAge(timestamp: string | undefined): number {
  const time = timestamp ? Date.parse(timestamp) : NaN;
  const age = Date.now() - time;
  return Number.isFinite(age) && age >= -CLOCK_SKEW_MS
    ? Math.max(0, age)
    : Infinity;
}

function countSkippedRoutingEntries(
  raw: unknown,
  routing: DynamicConfigTypes[typeof PROVIDER_ROUTING] | undefined
): number {
  if (!routing || !isRecord(raw)) return 0;
  let skipped = 0;
  for (const field of ['defaults', 'models', 'blockedProviders'] as const) {
    const lists = raw[field];
    if (!isRecord(lists)) continue;
    for (const [scope, entries] of Object.entries(lists)) {
      if (Array.isArray(entries)) {
        skipped += entries.length - (routing[field][scope]?.length ?? 0);
      }
    }
  }
  return skipped;
}

export function inspectRoutingCache(raw: unknown) {
  const parsed = ProviderRoutingCacheSchema.safeParse(raw);
  const skipped = countSkippedRoutingEntries(
    raw,
    toServedRouting(parsed.success ? parsed.data : undefined)
  );
  return {
    parsedRouting: parsed.success ? parsed.data : undefined,
    issueCount:
      raw !== undefined && !parsed.success ? parsed.error.issues.length : 0,
    skippedProviders: skipped,
  };
}

export function routingCacheAge(
  routing: Readonly<RoutingCache> | undefined
): number {
  return timestampAge(routing?.fetchedAt);
}

export function isRoutingNewer(
  candidate: Readonly<RoutingCache> | undefined,
  current: Readonly<RoutingCache> | undefined
): boolean {
  const candidateTime = Date.parse(candidate?.fetchedAt ?? '');
  const currentTime = Date.parse(current?.fetchedAt ?? '');
  return (
    candidate !== undefined &&
    (!current ||
      (Number.isFinite(candidateTime) &&
        (!Number.isFinite(currentTime) || candidateTime > currentTime)))
  );
}

function scopeCacheTtlMs(
  key: string,
  provider: string,
  isModel: boolean,
  selectedTtl: string
): number {
  const apiProvider = Object.values(ApiProvider).find(
    (candidate) => candidate === provider
  );
  if (!apiProvider) return 0;
  if (!isModel) {
    const wireProvider = Object.values(ModelProvider).find(
      (candidate) =>
        getProviderFamilyKey(candidate) === key &&
        providerSupportsCrossSessionPromptCache(apiProvider, candidate)
    );
    return wireProvider
      ? (getCrossSessionPromptCacheTtl(apiProvider, wireProvider, selectedTtl)
          ?.ms ?? 0)
      : 0;
  }
  const modelId = resolveModelId(key);
  return modelId !== undefined && Object.values(ModelID).includes(modelId)
    ? (getCrossSessionPromptCacheTtl(
        apiProvider,
        getLLMConfig({ modelId }).provider,
        selectedTtl
      )?.ms ?? 0)
    : 0;
}

function heldCacheTtl(
  routing: Readonly<RoutingCache>,
  kind: 'defaults' | 'models',
  key: string
): string {
  return routing.primaryCacheTtl
    ? (routing.primaryCacheTtl[kind][key] ?? '5m')
    : '1h';
}

function scopeDeadline(
  routing: Readonly<RoutingCache>,
  kind: 'defaults' | 'models',
  key: string
): number {
  const primary = routing[kind][key]?.[0];
  const age = timestampAge(
    routing.primaryHeldAt?.[kind][key] ?? routing.fetchedAt
  );
  return primary && Number.isFinite(age)
    ? Date.now() -
        age +
        scopeCacheTtlMs(
          key,
          primary,
          kind === 'models',
          heldCacheTtl(routing, kind, key)
        )
    : -Infinity;
}

function copyActivity(routing: Readonly<RoutingCache>) {
  const next = {
    ...routing,
    primaryHeldAt: {
      ...routing.primaryHeldAt,
      defaults: { ...routing.primaryHeldAt?.defaults },
      models: { ...routing.primaryHeldAt?.models },
    },
    primaryCacheTtl: {
      ...routing.primaryCacheTtl,
      defaults: { ...routing.primaryCacheTtl?.defaults },
      models: { ...routing.primaryCacheTtl?.models },
    },
  };
  if (!routing.primaryCacheTtl) {
    for (const kind of ['defaults', 'models'] as const) {
      for (const key of Object.keys(routing[kind])) {
        next.primaryCacheTtl[kind][key] = heldCacheTtl(routing, kind, key);
      }
    }
  }
  return next;
}

/**
 * Keep the caller-preferred roster and fetch clock, merging only later deadlines
 * for matching primaries. Use when roster precedence is already decided;
 * equal deadlines retain the preferred activity.
 */
export function mergeRoutingCacheActivity(
  preferred: Readonly<RoutingCache> | undefined,
  other: Readonly<RoutingCache> | undefined
): RoutingCache | undefined {
  if (!preferred || !other) return preferred ?? other;
  const activity = copyActivity(preferred);
  const next = {
    ...other,
    ...activity,
    primaryHeldAt: { ...other.primaryHeldAt, ...activity.primaryHeldAt },
    primaryCacheTtl: { ...other.primaryCacheTtl, ...activity.primaryCacheTtl },
  };
  for (const kind of ['defaults', 'models'] as const) {
    for (const [key, providers] of Object.entries(preferred[kind])) {
      if (
        providers[0] &&
        providers[0] === other[kind][key]?.[0] &&
        scopeDeadline(other, kind, key) > scopeDeadline(preferred, kind, key)
      ) {
        const heldAt = other.primaryHeldAt?.[kind][key] ?? other.fetchedAt;
        if (heldAt) next.primaryHeldAt[kind][key] = heldAt;
        next.primaryCacheTtl[kind][key] = heldCacheTtl(other, kind, key);
      }
    }
  }
  return next;
}

/**
 * Choose the newer fetched roster, then merge matching-primary activity.
 * Use when either snapshot may be fresher; equal fetch times favor `preferred`.
 */
export function reconcileRoutingCacheActivity(
  preferred: Readonly<RoutingCache> | undefined,
  other: Readonly<RoutingCache> | undefined
): RoutingCache | undefined {
  return isRoutingNewer(other, preferred)
    ? mergeRoutingCacheActivity(other, preferred)
    : mergeRoutingCacheActivity(preferred, other);
}

/** Unmatched memory primaries cannot rule out activity on a newer peer route. */
export function inspectRoutingCacheActivity(
  routing: Readonly<RoutingCache>,
  {
    modelId: model,
    apiProvider,
    startedAt,
    selectedTtl,
  }: ProviderRoutingCacheActivity
): { routing: RoutingCache; needsDiskReconciliation: boolean } {
  const modelId = resolveModelId(model);
  const heldAt = new Date(startedAt);
  if (
    !modelId ||
    !Object.values(ModelID).includes(modelId) ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(heldAt.getTime()) ||
    !Number.isFinite(timestampAge(heldAt.toISOString()))
  )
    return { routing, needsDiskReconciliation: false };
  const wireProvider = getLLMConfig({ modelId }).provider;
  const cacheTtl = getCrossSessionPromptCacheTtl(
    apiProvider,
    wireProvider,
    selectedTtl
  );
  if (!cacheTtl || startedAt + cacheTtl.ms <= Date.now())
    return { routing, needsDiskReconciliation: false };
  const family = getProviderFamilyKey(wireProvider);
  const next = copyActivity(routing);
  let changed = false;
  let hasRelevantScope = false;
  let needsDiskReconciliation = false;
  for (const kind of ['defaults', 'models'] as const) {
    for (const [key, providers] of Object.entries(routing[kind])) {
      if (
        kind === 'defaults' ? key !== family : resolveModelId(key) !== modelId
      )
        continue;
      hasRelevantScope = true;
      if (providers[0] !== apiProvider) {
        needsDiskReconciliation = true;
        continue;
      }
      if (
        startedAt + cacheTtl.ms >
        scopeDeadline(routing, kind, key) + cacheTtl.ms / 12
      ) {
        next.primaryHeldAt[kind][key] = heldAt.toISOString();
        next.primaryCacheTtl[kind][key] = cacheTtl.ttl;
        changed = true;
      }
    }
  }
  return {
    routing: changed ? next : routing,
    needsDiskReconciliation:
      changed || needsDiskReconciliation || !hasRelevantScope,
  };
}

/** Return renewed matching-primary activity without mutating or persisting routing. */
export function withRenewedRoutingCacheActivity(
  routing: Readonly<RoutingCache>,
  activity: ProviderRoutingCacheActivity
): RoutingCache {
  return inspectRoutingCacheActivity(routing, activity).routing;
}

export function holdRoutingScopes(
  previous: Readonly<RoutingCache> | undefined,
  incoming: Readonly<RoutingCache>
): RoutingCache {
  const fetchedAt = new Date().toISOString();
  const primaryHeldAt: NonNullable<RoutingCache['primaryHeldAt']> = {
    ...previous?.primaryHeldAt,
    ...incoming.primaryHeldAt,
    defaults: {},
    models: {},
  };
  const primaryCacheTtl: NonNullable<RoutingCache['primaryCacheTtl']> = {
    ...previous?.primaryCacheTtl,
    ...incoming.primaryCacheTtl,
    defaults: {},
    models: {},
  };
  const next: RoutingCache = {
    ...incoming,
    defaults: { ...incoming.defaults },
    models: { ...incoming.models },
    fetchedAt,
    primaryHeldAt,
    primaryCacheTtl,
  };
  for (const kind of ['defaults', 'models'] as const) {
    const oldOrders = previous?.[kind];
    const newOrders = next[kind];
    for (const [key, providers] of Object.entries(newOrders)) {
      const primary = oldOrders?.[key]?.[0];
      const heldAt =
        previous?.primaryHeldAt?.[kind][key] ?? previous?.fetchedAt;
      if (
        primary &&
        heldAt &&
        previous &&
        scopeDeadline(previous, kind, key) > Date.now() &&
        providers.includes(primary)
      ) {
        newOrders[key] = [
          primary,
          ...providers.filter((provider) => provider !== primary),
        ];
        primaryHeldAt[kind][key] = heldAt;
        primaryCacheTtl[kind][key] = heldCacheTtl(previous, kind, key);
      } else {
        primaryHeldAt[kind][key] = fetchedAt;
      }
    }
  }
  return next;
}

export function ingestRoutingConfigs(
  configs: Record<string, unknown>
): CachedConfigs {
  const { parsedRouting, issueCount, skippedProviders } = inspectRoutingCache(
    configs[PROVIDER_ROUTING]
  );
  if (issueCount > 0) {
    logWarn('[FeatureFlags] Discarded malformed routing payload', {
      key: PROVIDER_ROUTING,
      reason: 'invalid-routing-payload',
      errorCount: issueCount,
    });
  }
  if (skippedProviders > 0) {
    logInfo('[FeatureFlags] Skipped unknown routing providers', {
      key: PROVIDER_ROUTING,
      reason: 'unknown-provider',
      count: skippedProviders,
    });
  }
  const normalized: CachedConfigs = { ...configs };
  delete normalized[PROVIDER_ROUTING];
  if (parsedRouting) normalized[PROVIDER_ROUTING] = parsedRouting;
  return normalized;
}

interface PrepareRoutingConfigsOptions {
  received: CachedConfigs;
  memory: CachedConfigs | null;
  disk: RoutingCache | undefined;
  enabled: boolean;
  malformed: boolean;
}

export function prepareRoutingConfigs({
  received,
  memory,
  disk,
  enabled,
  malformed,
}: PrepareRoutingConfigsOptions): CachedConfigs {
  const configs = { ...received };
  const incoming = received[PROVIDER_ROUTING];
  if (incoming || malformed) {
    const previous = reconcileRoutingCacheActivity(
      memory?.[PROVIDER_ROUTING],
      disk
    );
    const next = incoming
      ? holdRoutingScopes(enabled ? previous : undefined, incoming)
      : previous;
    if (next) configs[PROVIDER_ROUTING] = next;
    else delete configs[PROVIDER_ROUTING];
  } else {
    delete configs[PROVIDER_ROUTING];
  }
  return configs;
}

/**
 * Preserve preferred non-routing configs while reconciling the freshest routing
 * roster and matching-primary activity. Equal fetch times favor `preferred`.
 */
export function reconcileRoutingConfigs(
  preferred: CachedConfigs,
  other: CachedConfigs | null
): CachedConfigs {
  const routing = reconcileRoutingCacheActivity(
    preferred[PROVIDER_ROUTING],
    other?.[PROVIDER_ROUTING]
  );
  return routing ? { ...preferred, [PROVIDER_ROUTING]: routing } : preferred;
}

/**
 * Preserve the caller-preferred configs and routing roster, merging only later
 * matching-primary deadlines. Use after choosing roster precedence, not freshness.
 */
export function mergeRoutingConfigs(
  preferred: CachedConfigs,
  other: CachedConfigs | null
): CachedConfigs {
  return {
    ...preferred,
    [PROVIDER_ROUTING]: mergeRoutingCacheActivity(
      preferred[PROVIDER_ROUTING],
      other?.[PROVIDER_ROUTING]
    ),
  };
}
