import { ModelID, ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import { isRecord } from '@factory/utils/json';
import {
  getProviderFamilyKey,
  getLLMConfig,
  providerSupportsCrossSessionPromptCache,
  resolveModelId,
} from '@factory/utils/llm';

import { ProviderRoutingCacheSchema } from './schemas';

import type { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import type { z } from 'zod';

type RoutingCache = z.output<typeof ProviderRoutingCacheSchema>;

const ROUTING_REFRESH_AFTER_MS = 5 * 60_000;
const ROUTING_HOLD_MS = 60 * 60_000;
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
  routing: RoutingCache | undefined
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
    parsed.success ? parsed.data : undefined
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

function keepsPromptCache(
  key: string,
  provider: ApiProvider,
  isModel: boolean
): boolean {
  if (!isModel)
    return Object.values(ModelProvider).some(
      (wireProvider) =>
        getProviderFamilyKey(wireProvider) === key &&
        providerSupportsCrossSessionPromptCache(provider, wireProvider)
    );
  const modelId = resolveModelId(key);
  return (
    modelId !== undefined &&
    Object.values(ModelID).includes(modelId) &&
    providerSupportsCrossSessionPromptCache(
      provider,
      getLLMConfig({ modelId }).provider
    )
  );
}

export function holdRoutingScopes(
  previous: Readonly<RoutingCache> | undefined,
  incoming: Readonly<RoutingCache>
): RoutingCache {
  const fetchedAt = new Date().toISOString();
  const primaryHeldAt: NonNullable<RoutingCache['primaryHeldAt']> = {
    defaults: {},
    models: {},
  };
  const next: RoutingCache = {
    ...incoming,
    defaults: { ...incoming.defaults },
    models: { ...incoming.models },
    fetchedAt,
    primaryHeldAt,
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
        keepsPromptCache(key, primary, kind === 'models') &&
        timestampAge(heldAt) < ROUTING_HOLD_MS &&
        providers.includes(primary)
      ) {
        newOrders[key] = [
          primary,
          ...providers.filter((provider) => provider !== primary),
        ];
        primaryHeldAt[kind][key] = heldAt;
      } else {
        primaryHeldAt[kind][key] = fetchedAt;
      }
    }
  }
  return next;
}
