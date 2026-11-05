import * as fs from 'fs';
import * as path from 'path';

import { writeFileSync as writeFileAtomicSync } from 'atomically';

import { FeatureFlagsApiResponseSchema } from '@factory/common/api/backend';
import {
  DYNAMIC_CONFIG_SCHEMAS,
  FactoryFeatureFlags,
  PROVIDER_ROUTING,
} from '@factory/common/feature-flags';
import { PROVIDER_ROUTING_REFRESH_HEADER } from '@factory/common/llm';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  CredentialAvailability,
  getFactoryApiConfig,
  fetch,
  isSamePrincipal,
} from '@factory/utils/api';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode, getErrorKind } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';

import {
  getFeatureFlagConfig,
  _resetFeatureFlagConfigForTesting,
} from './config';
import { FeatureFlagsRefreshState } from './enums';
import {
  holdRoutingScopes,
  inspectRoutingCache,
  isRoutingNewer,
  routingCacheAge,
  routingNeedsRefresh,
} from './routing-cache-policy';
import {
  FeatureFlagsDiskCacheSchema,
  type FeatureFlagsDiskCache,
} from './schemas';
import { getFactoryHome } from '../../cli/src';

import type { FeatureFlagsApiResponse } from '@factory/common/api/backend';
import type {
  DynamicConfigKey,
  DynamicConfigTypes,
  FactoryFeatureFlag,
} from '@factory/common/feature-flags';
import type { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import type {
  FactoryApiConfig,
  InitialLoad,
  InitialLoadPrincipal,
} from '@factory/utils/api';

// Replaced at bundle time; absent when running development/test source.
declare const __FACTORY_ENV__: string | undefined;
// Set only by `build-sea --allow-feature-flag-overrides`; release builds never pass it.
declare const __FACTORY_ALLOW_FEATURE_FLAG_OVERRIDES__: boolean | undefined;

function readFeatureFlagsOverrides(): string | undefined {
  return getFeatureFlagConfig().featureFlagsOverrides;
}

function readFeatureFlagsSnapshotPath(): string | undefined {
  return getFeatureFlagConfig().featureFlagsSnapshotPath;
}

/**
 * Flags this build turns on in Airgap Mode whatever the account answered:
 * features that run on this machine alone. Missions 2.0, lead and agents on
 * this machine, with its shared folders served by `droid daemon` itself
 * (`packages/daemon-core/src/context-store`); listeners and Ledger with it.
 */
const AIRGAP_PINNED_FLAGS: Readonly<Record<string, boolean>> = {
  [FactoryFeatureFlags.MissionsV2.statsigName]: true,
  [FactoryFeatureFlags.MissionsV2Tui.statsigName]: true,
  // On in Factory's production flags. A workstream lead's automation delivers
  // into its session, which is what puts it in the workstream's Automations
  // tab (`iiu`), and listeners poll this way.
  [FactoryFeatureFlags.AutomationSharedSessionDelivery.statsigName]: true,
  [FactoryFeatureFlags.Listeners.statsigName]: true,
  [FactoryFeatureFlags.MissionLedger.statsigName]: true,
};

function withAirgapPins(
  flags: Record<string, boolean>
): Record<string, boolean> {
  return getFactoryApiConfig()?.airgapEnabled?.()
    ? { ...flags, ...AIRGAP_PINNED_FLAGS }
    : flags;
}

/**
 * Budget for each phase of a `fetchFeatureFlags()` call that can stall:
 * resolving the principal, and the remote answer (request preparation and
 * the network call, whether requested here or claimed from a startup root).
 * A remote answer that overruns it commits the disk or default fallback; a
 * principal resolution that overruns it releases only its caller, with the
 * committed caches when memory is warm and local defaults when it is cold.
 * No caller waits longer than two budgets.
 */
const FEATURE_FLAGS_REMOTE_TIMEOUT_MS = 10_000;
/**
 * Bounds an active process to one retry per minute during an outage.
 * A remaining delay beyond this entire interval means the wall clock moved
 * backwards, so the deadline must not postpone routing revalidation.
 */
const REFRESH_RETRY_AFTER_MS = 60_000;

// Registered once at startup to avoid circular dependencies with auth.
type PrincipalProvider = () =>
  | InitialLoadPrincipal
  | undefined
  | Promise<InitialLoadPrincipal | undefined>;
let principalProvider: PrincipalProvider | null = null;

/**
 * Register a provider that returns the current principal. Called once at
 * startup (e.g. CLI init) so fetchFeatureFlags can auto-resolve it without
 * callers passing it explicitly. `undefined` means unauthenticated: flags are
 * still fetched, but nothing is served from or persisted to the disk snapshot.
 */
export function setPrincipalProvider(provider: PrincipalProvider): void {
  principalProvider = provider;
}

// Cache and request management
let flagsCache: Record<string, boolean> | null = null;
type CachedConfigs = Record<string, unknown> & {
  [PROVIDER_ROUTING]?: ReturnType<typeof inspectRoutingCache>['parsedRouting'];
};
type CachedFeatureFlags = Omit<FeatureFlagsDiskCache, 'userId' | 'configs'> & {
  userId: string;
  configs: CachedConfigs;
};
let configsCache: CachedConfigs | null = null;
/**
 * The pin-free flags behind the last commit. `ignoreEnvOverrides` reads see
 * these through the disk tier, so a clean-value flip under a pin is a change
 * consumers must hear about even when the effective (pinned) value is fixed.
 */
let cleanFlagsCache: Record<string, boolean> | null = null;
let hasFetchedFlags = false;
let flagsInflight: Promise<Record<string, boolean>> | null = null;
/**
 * The refresh promise resolves the same way whether the remote answered or
 * the fallback committed, and the SWR path never awaits it, so this is the
 * only record of which flags a caller is running on.
 */
let flagsRefreshState = FeatureFlagsRefreshState.Settled;
/**
 * Advances whenever the in-memory caches are discarded (a reset, a principal
 * transition). A remote refresh, and the late recovery after a principal
 * budget overrun, capture it at their start and persist, commit, or write the
 * refresh state only while it still matches: once the caches are discarded
 * they belong to whatever refresh comes next, and the discarded refresh's late
 * answer or failure says nothing about them. A cold caller released at the
 * budget classifies the defaults it returns regardless of epoch: a reset
 * during its lookup still leaves that caller on them.
 */
let refreshEpoch = 0;
/**
 * The principal the caches belong to. `null` until the first
 * `fetchFeatureFlags()` resolves the provider, and for an unauthenticated
 * process; either way no disk snapshot can be trusted for it.
 */
let currentPrincipal: InitialLoadPrincipal | null = null;
/**
 * The epoch in which a lookup last vouched for `currentPrincipal`. A lookup
 * from an earlier epoch that resolves the same principal is still good
 * while this matches: the bump it missed was another caller adopting or
 * reconfirming that principal, not a reset left unconfirmed since.
 */
let confirmedEpoch = -1;
/** When true, skip SWR and force a synchronous remote fetch */
let forceRefresh: boolean = false;

let diskCacheSnapshot: CachedFeatureFlags | null | undefined;
let lastRemoteFetchAt = 0;
let retryAfter = 0;

const flagChangeListeners = new Set<() => void>();
let flagsGeneration = 0;

/**
 * Subscribe to in-memory flag/config commits: initial hydration, the SWR
 * background refresh landing, snapshot loads, and org-switch refetches.
 * Passive by contract — subscribing never triggers a fetch, so any consumer
 * may use it without violating the designated-entry-point fetch rule.
 */
export function subscribeFeatureFlagChanges(listener: () => void): () => void {
  flagChangeListeners.add(listener);
  return () => {
    flagChangeListeners.delete(listener);
  };
}

/**
 * Monotonic commit counter for useSyncExternalStore-style consumers: the
 * snapshot changes exactly when a commit lands, so React re-reads flag
 * values (getFlag/getFlagValues) at that point.
 */
export function getFeatureFlagsGeneration(): number {
  return flagsGeneration;
}

/**
 * Memoized parse of the env override JSON. `undefined` = not yet parsed,
 * `null` = none configured or unparseable. Overrides are process-lifetime
 * env pins, so `getFlag` honors them from the first call; without this, a
 * read that lands before the first `fetchFeatureFlags()` commit falls
 * through to the disk cache or compiled default and ignores the pin.
 */
let parsedFlagOverrides: Record<string, boolean> | null | undefined;

function getParsedFlagOverrides(): Record<string, boolean> | null {
  // Runtime env vars must not enable test pins in a production build.
  if (
    typeof __FACTORY_ENV__ !== 'undefined' &&
    __FACTORY_ENV__ !== 'development' &&
    !(
      typeof __FACTORY_ALLOW_FEATURE_FLAG_OVERRIDES__ !== 'undefined' &&
      __FACTORY_ALLOW_FEATURE_FLAG_OVERRIDES__ === true
    )
  ) {
    return null;
  }
  if (parsedFlagOverrides !== undefined) {
    return parsedFlagOverrides;
  }
  const raw = readFeatureFlagsOverrides();
  if (!raw) {
    parsedFlagOverrides = null;
    return parsedFlagOverrides;
  }
  try {
    const overrides: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(
      JSON.parse(raw) as Record<string, unknown>
    )) {
      if (typeof value === 'boolean') {
        overrides[key] = value;
      }
    }
    parsedFlagOverrides = overrides;
  } catch (err) {
    logWarn('Failed to parse FACTORY_FEATURE_FLAGS_OVERRIDES, ignoring', {
      source: raw,
      cause: err,
    });
    parsedFlagOverrides = null;
  }
  return parsedFlagOverrides;
}

/**
 * Apply dev-build JSON overrides on top of the current flagsCache.
 * Used in E2E tests to pin specific flags on top of a snapshot fixture.
 */
function applyFlagOverrides(flags: Record<string, boolean>): void {
  const overrides = getParsedFlagOverrides();
  if (!overrides) return;
  for (const [key, value] of Object.entries(overrides)) {
    flags[key] = value;
  }
}

function toServedRouting(
  routing: CachedConfigs[typeof PROVIDER_ROUTING]
): DynamicConfigTypes[typeof PROVIDER_ROUTING] | undefined {
  return routing
    ? {
        version: routing.version,
        defaults: routing.defaults,
        models: routing.models,
        blockedProviders: routing.blockedProviders,
      }
    : undefined;
}

/** Advance the generation and tell subscribers to re-read. */
function publishFlagsChange(): void {
  flagsGeneration += 1;
  for (const listener of flagChangeListeners) {
    try {
      listener();
    } catch (error) {
      logWarn('Feature flag change listener failed', { error });
    }
  }
}

/**
 * Single write path for in-memory caches. Takes the pin-free flags and
 * derives the effective (env-pinned) set itself, so the two stay paired.
 * Every non-routing value change publishes through {@link publishFlagsChange}.
 */
function commitFlagsAndConfigs(
  cleanFlags: Record<string, boolean>,
  configs: CachedConfigs,
  routingOnly = false
): void {
  if (routingOnly) {
    configsCache = {
      ...configsCache,
      [PROVIDER_ROUTING]: configs[PROVIDER_ROUTING],
    };
    return;
  }
  // A value-identical recommit — the common SWR shape, where the background
  // refresh lands exactly what the disk cache already served — must not bump
  // the generation: every useSyncExternalStore consumer re-renders on the
  // bump, and that wave lands right after first paint. Both commit paths
  // build flags in mergeWithDefaults order, so string equality is stable.
  // Pins are process constants, so equal clean flags mean equal effective ones.
  if (
    cleanFlagsCache !== null &&
    configsCache !== null &&
    JSON.stringify(cleanFlags) === JSON.stringify(cleanFlagsCache) &&
    JSON.stringify({
      ...configs,
      [PROVIDER_ROUTING]: toServedRouting(configs[PROVIDER_ROUTING]),
    }) ===
      JSON.stringify({
        ...configsCache,
        [PROVIDER_ROUTING]: toServedRouting(configsCache[PROVIDER_ROUTING]),
      })
  ) {
    configsCache = configs;
    return;
  }
  const flags = { ...cleanFlags };
  applyFlagOverrides(flags);
  flagsCache = flags;
  cleanFlagsCache = cleanFlags;
  configsCache = configs;
  publishFlagsChange();
}

function ingestRoutingConfigs(configs: Record<string, unknown>): CachedConfigs {
  const raw = configs[PROVIDER_ROUTING];
  const { parsedRouting, issueCount, skippedProviders } =
    inspectRoutingCache(raw);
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
  if (parsedRouting) {
    normalized[PROVIDER_ROUTING] = parsedRouting;
  }
  return normalized;
}

function getDiskCachePath(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    'cache',
    'feature-flags.json'
  );
}

function loadDiskCache(): CachedFeatureFlags | null {
  try {
    const raw = fs.readFileSync(getDiskCachePath(), 'utf-8');
    const { userId, ...cache } = FeatureFlagsDiskCacheSchema.parse(
      JSON.parse(raw)
    );
    // An org-keyed snapshot from CLI < 0.212 belongs to no principal.
    if (userId === undefined) return null;
    return { ...cache, userId, configs: ingestRoutingConfigs(cache.configs) };
  } catch (error) {
    // An absent snapshot (first use, logout, failed persist) is a cache miss.
    if (getErrorCode(error) !== 'ENOENT') {
      logWarn('Failed to load feature flags disk cache', { error });
    }
  }
  return null;
}

function getDiskCacheSnapshot(): CachedFeatureFlags | null {
  if (diskCacheSnapshot === undefined) {
    diskCacheSnapshot = loadDiskCache();
  }
  return diskCacheSnapshot;
}

function persistCacheToDisk(
  principal: InitialLoadPrincipal,
  flags: Record<string, boolean>,
  configs: CachedConfigs
): void {
  try {
    const cachePath = getDiskCachePath();
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const data: CachedFeatureFlags = {
      userId: principal.userId,
      orgId: principal.orgId,
      ...(principal.origin ? { origin: principal.origin } : {}),
      flags,
      configs,
    };
    writeFileAtomicSync(cachePath, JSON.stringify(data));
    // Keep the memoized snapshot current: `ignoreEnvOverrides` reads fall to
    // this tier for pinned flags, and without the refresh they would serve
    // the process-start disk state forever.
    diskCacheSnapshot = data;
  } catch (error) {
    logWarn('Failed to persist feature flags to disk cache', { error });
  }
}

export function clearFeatureFlagDiskCache(): void {
  try {
    fs.unlinkSync(getDiskCachePath());
  } catch (err) {
    logWarn('Failed to clear feature flag disk cache', { cause: err });
  }
  // Drop the memoized snapshot so subsequent synchronous getFlag() reads
  // re-load from disk (which is now gone) and fall through to defaults
  // instead of returning stale post-deletion values.
  diskCacheSnapshot = undefined;
  lastRemoteFetchAt = 0;
  retryAfter = 0;
}

function clearInMemoryCache(): void {
  flagsCache = null;
  cleanFlagsCache = null;
  hasFetchedFlags = false;
  configsCache = null;
  flagsInflight = null;
  flagsRefreshState = FeatureFlagsRefreshState.Settled;
  refreshEpoch += 1;
  diskCacheSnapshot = undefined;
  lastRemoteFetchAt = 0;
  retryAfter = 0;
}

/**
 * Reset the feature flag and config cache after login or an explicit clear.
 * Forces the next fetchFeatureFlags call to do a synchronous remote fetch
 * (bypasses stale-while-revalidate).
 */
export function resetFeatureFlagCache(): void {
  clearInMemoryCache();
  forceRefresh = true;
}

/**
 * After a failed refresh, lifts the retry cooldown so the next
 * fetchFeatureFlags call starts a full refresh at once. Unlike
 * resetFeatureFlagCache, the fallback stays committed, so synchronous readers
 * keep it until that refresh commits its answer or a new fallback.
 */
export function retryFailedFeatureFlagsRefresh(): void {
  if (flagsRefreshState !== FeatureFlagsRefreshState.Failed) return;
  retryAfter = 0;
}

/**
 * Reset all module state to initial values.
 * Intended for test isolation — simulates a fresh process start.
 * @public
 */
export function _resetAllForTesting(): void {
  flagsCache = null;
  cleanFlagsCache = null;
  hasFetchedFlags = false;
  configsCache = null;
  flagsInflight = null;
  flagsRefreshState = FeatureFlagsRefreshState.Settled;
  // Advanced, never recycled: a lookup still pending from before the reset
  // must not find its captured epoch reissued by the state after it.
  refreshEpoch += 1;
  currentPrincipal = null;
  confirmedEpoch = -1;
  forceRefresh = false;
  diskCacheSnapshot = undefined;
  lastRemoteFetchAt = 0;
  retryAfter = 0;
  parsedFlagOverrides = undefined;
  principalProvider = null;
  flagsGeneration = 0;
  flagChangeListeners.clear();
  _resetFeatureFlagConfigForTesting();
}

/**
 * Synchronously read a feature flag's current value with the SWR-friendly
 * fallback chain: in-memory cache (post-fetch) -> disk cache snapshot ->
 * compiled-in `defaultValue`. Always returns a boolean.
 *
 * Use this for reads outside an `await` context (renderers, model
 * availability filters, hot paths). Pair with an explicit
 * `fetchFeatureFlags()` warm-up at startup so the in-memory cache is
 * primed; sync reads remain correct during a Statsig outage as long as a
 * successful fetch was previously persisted to disk.
 *
 * `ignoreEnvOverrides` is for policy-enforcement gates: a local
 * `FACTORY_FEATURE_FLAGS_OVERRIDES` pin must not be able to switch an
 * enterprise control off. Fetch commits bake the pin into the in-memory
 * cache, so an ignoring read uses the pin-free in-memory value, then the
 * disk snapshot, which never stores overrides.
 *
 * The disk tier serves only the snapshot written for the resolved
 * principal. Until `fetchFeatureFlags()` has resolved one, a read falls to
 * the compiled default: the previous principal on this machine must not be
 * able to choose an enforcement gate's pre-warm value.
 */
export function getFlag(
  flag: FactoryFeatureFlag,
  options?: { ignoreEnvOverrides?: boolean }
): boolean {
  const { statsigName, defaultValue } = flag;
  // Env pins outrank every cache tier, exactly as the async paths already
  // guarantee via applyFlagOverrides on each commit.
  const override = getParsedFlagOverrides()?.[statsigName];
  if (override !== undefined) {
    // Every commit re-applies the pin, so a pinned flag's `flagsCache` entry
    // IS the pin: an ignoring read uses the frozen clean process value before
    // falling back to the shared disk snapshot.
    if (!options?.ignoreEnvOverrides) {
      return override;
    }
    if (cleanFlagsCache?.[statsigName] !== undefined) {
      return cleanFlagsCache[statsigName];
    }
  } else if (flagsCache !== null && flagsCache[statsigName] !== undefined) {
    return flagsCache[statsigName];
  }
  // Airgap Mode: the disk cache may hold values persisted by an earlier
  // non-airgap run, and the airgap contract is compiled defaults plus env
  // pins. Skip the disk tier so a read that lands before the warm-up
  // commit cannot observe them.
  if (getFactoryApiConfig()?.airgapEnabled?.()) {
    return AIRGAP_PINNED_FLAGS[statsigName] ?? defaultValue;
  }
  const disk = currentPrincipal && getDiskCacheSnapshot();
  if (
    disk &&
    isSamePrincipal(disk, currentPrincipal) &&
    disk.flags[statsigName] !== undefined
  ) {
    return disk.flags[statsigName];
  }
  return defaultValue;
}

/**
 * Bulk version of {@link getFlag}. Returns a `{ statsigName: value }`
 * map using the same fallback chain.
 */
export function getFlagValues(
  flags: FactoryFeatureFlag[]
): Record<string, boolean> {
  const values: Record<string, boolean> = {};
  for (const flag of flags) {
    values[flag.statsigName] = getFlag(flag);
  }
  return values;
}

/**
 * Synchronously read a dynamic config blob from the org-validated in-memory
 * cache. `fetchFeatureFlags()` primes this cache from matching durable state
 * during startup before refreshing it from the API.
 *
 * Routing is validated at ingest. Other config payloads remain raw;
 * callers can use readDynamicConfig for their typed view.
 */
export function getDynamicConfig(name: string): unknown {
  return configsCache?.[name];
}

/**
 * Typed counterpart to {@link getDynamicConfig}: validates the cached payload
 * against the config's schema. Returns `undefined` both before the first
 * successful fetch and when validation fails, so callers fall back to their own
 * default instead of acting on a partially valid payload.
 */
export function readDynamicConfig<K extends DynamicConfigKey>(
  key: K
): DynamicConfigTypes[K] | undefined {
  const raw = getDynamicConfig(key);
  if (raw === undefined) return undefined;
  if (key === PROVIDER_ROUTING) {
    return toServedRouting(configsCache?.[PROVIDER_ROUTING]) as
      | DynamicConfigTypes[K]
      | undefined;
  }
  const schema = DYNAMIC_CONFIG_SCHEMAS[key];
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    logWarn('[FeatureFlags] Cached dynamic config failed schema validation', {
      key,
      error: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return undefined;
  }
  return parsed.data as DynamicConfigTypes[K];
}

/**
 * Reads and validates the blocked-provider set for one model.
 *
 * Use once at a provider-selection boundary, then reuse the returned set for
 * every candidate in that selection.
 */
export function getBlockedProvidersForModel(
  modelId: string
): ReadonlySet<ApiProvider> {
  const config = readDynamicConfig(PROVIDER_ROUTING);
  return new Set(config?.blockedProviders[modelId] ?? []);
}

function buildDefaultFlags(): Record<string, boolean> {
  const defaultFlags: Record<string, boolean> = {};
  Object.entries(FactoryFeatureFlags).forEach(([_key, flag]) => {
    defaultFlags[flag.statsigName] = flag.defaultValue;
  });
  return defaultFlags;
}

/**
 * Merge remote flags with compiled-in defaults so every known flag has a value.
 */
function mergeWithDefaults(
  remoteFlags: Record<string, boolean>
): Record<string, boolean> {
  const mergedFlags: Record<string, boolean> = {};
  Object.entries(FactoryFeatureFlags).forEach(([_key, flag]) => {
    const { statsigName, defaultValue } = flag;
    mergedFlags[statsigName] =
      remoteFlags[statsigName] !== undefined
        ? remoteFlags[statsigName]
        : defaultValue;
  });
  return mergedFlags;
}

/** The effective flags a caller sees: overrides applied to `flags`. */
function withOverrides(
  flags: Record<string, boolean>
): Record<string, boolean> {
  const effective = { ...flags };
  applyFlagOverrides(effective);
  return effective;
}

/**
 * The flags endpoint's request and validation, sent with `api`. A startup
 * root sends this same request, so the answer it offers is the one this
 * owner's own load would have received.
 */
export async function requestFeatureFlags(
  init: { signal: AbortSignal },
  api?: FactoryApiConfig
): Promise<FeatureFlagsApiResponse> {
  const response = await fetch(
    '/api/feature-flags',
    {
      signal: init.signal,
      headers: { [PROVIDER_ROUTING_REFRESH_HEADER]: '1' },
    },
    api
  );
  return FeatureFlagsApiResponseSchema.parse(await response.json());
}

/**
 * The remote answer: the endpoint itself, or the answer a startup root
 * already requested for `principal`. Either is bounded by the same budget
 * from this load's own start.
 */
function requestRemoteFlags(
  principal: InitialLoadPrincipal | null,
  initial: InitialLoad<FeatureFlagsApiResponse> | undefined
): Promise<FeatureFlagsApiResponse> {
  const signal = AbortSignal.timeout(FEATURE_FLAGS_REMOTE_TIMEOUT_MS);
  const answer = async (): Promise<FeatureFlagsApiResponse> => {
    if (initial) {
      // An offer withdrawn without a request behind it, or answered for
      // another principal, leaves this load to ask on its own; a failed one
      // fails it.
      const offered = await initial.claim(signal, principal);
      if (offered) return offered;
    }
    const api = getFactoryApiConfig() ?? undefined;
    // A stored user whose credential does not work would be sent the
    // logged-out answer, which must not be committed or saved under that user.
    if (principal && api?.getCredentialAvailability) {
      const availability = await api.getCredentialAvailability();
      if (availability !== CredentialAvailability.Present) {
        throw new MetaError(
          'Feature flags request skipped: credential not usable',
          { state: availability }
        );
      }
    }
    return await requestFeatureFlags({ signal }, api);
  };
  // The AbortSignal only covers the native fetch; the request's pre-fetch
  // work (base-URL and auth-header resolution, which can await a token
  // refresh) is not abortable through it, so withTimeout bounds the answer
  // end-to-end.
  return withTimeout(answer(), FEATURE_FLAGS_REMOTE_TIMEOUT_MS);
}

/**
 * Fetch flags from the remote API, merge with defaults, and persist to disk.
 * Returns the merged flags record.
 */
function fetchRemoteFlags(
  principal: InitialLoadPrincipal | null,
  initial: InitialLoad<FeatureFlagsApiResponse> | undefined,
  validity: AbortSignal | undefined,
  routingOnly: boolean,
  epoch: number
): Promise<Record<string, boolean>> {
  return requestRemoteFlags(principal, initial).then((data) => {
    // An answer whose validity ended while it was in flight is not
    // persisted, committed, or returned, whatever it says.
    if (validity?.aborted) throw validity.reason;
    if (
      epoch !== refreshEpoch ||
      !isSamePrincipal(currentPrincipal, principal)
    ) {
      return flagsCache ?? withOverrides(buildDefaultFlags());
    }
    const remoteFlags = mergeWithDefaults(data.flags);
    const mergedFlags =
      routingOnly && cleanFlagsCache ? cleanFlagsCache : remoteFlags;
    const configs = ingestRoutingConfigs(data.configs);
    const incoming = configs[PROVIDER_ROUTING];
    const malformedRouting =
      !incoming && Object.hasOwn(data.configs, PROVIDER_ROUTING);
    if (incoming || malformedRouting) {
      // A newer process may already have refreshed the shared snapshot.
      const disk = principal && loadDiskCache();
      const diskRouting =
        disk && isSamePrincipal(disk, principal)
          ? disk.configs[PROVIDER_ROUTING]
          : undefined;
      const memoryRouting = configsCache?.[PROVIDER_ROUTING];
      const previous = isRoutingNewer(diskRouting, memoryRouting)
        ? diskRouting
        : memoryRouting;
      const routingEnabled =
        data.flags[FactoryFeatureFlags.AutoProviderRouting.statsigName] ??
        FactoryFeatureFlags.AutoProviderRouting.defaultValue;
      const nextRouting = incoming
        ? holdRoutingScopes(routingEnabled ? previous : undefined, incoming)
        : previous;
      if (nextRouting) configs[PROVIDER_ROUTING] = nextRouting;
      else delete configs[PROVIDER_ROUTING];
    } else {
      delete configs[PROVIDER_ROUTING];
    }
    const routingAge = malformedRouting
      ? routingCacheAge(configs[PROVIDER_ROUTING])
      : 0;
    lastRemoteFetchAt = Number.isFinite(routingAge)
      ? Date.now() - routingAge
      : 0;
    retryAfter = malformedRouting ? Date.now() + REFRESH_RETRY_AFTER_MS : 0;

    // Persist clean (non-overridden) flags to disk so env-specific
    // overrides don't leak into the shared cache for future processes.
    if (principal) {
      persistCacheToDisk(principal, remoteFlags, configs);
    }

    commitFlagsAndConfigs(mergedFlags, configs, routingOnly);
    hasFetchedFlags = true;
    flagsRefreshState = FeatureFlagsRefreshState.Settled;

    return withOverrides(mergedFlags);
  });
}

function buildRefreshFailureFallback(
  error: unknown,
  principal: InitialLoadPrincipal | null,
  validity: AbortSignal | undefined,
  routingOnly: boolean,
  epoch: number
): Record<string, boolean> {
  if (epoch !== refreshEpoch || validity?.aborted) {
    // The caches were discarded mid-flight, or the answer's validity ended:
    // this failure says nothing about what is committed now. Serve it
    // without touching it.
    logWarn('Failed to fetch feature flags for a superseded principal', {
      error,
    });
    // Discarded caches get their refresh state from the refresh that follows.
    // A refresh that still owns them and lost its offered answer leaves them
    // with no fresh answer and nothing in flight, which is a failed refresh,
    // not one still pending.
    if (epoch === refreshEpoch) {
      flagsRefreshState = FeatureFlagsRefreshState.Failed;
      retryAfter = Date.now() + REFRESH_RETRY_AFTER_MS;
    }
    return flagsCache ?? withOverrides(buildDefaultFlags());
  }
  retryAfter = Date.now() + REFRESH_RETRY_AFTER_MS;
  // Re-read disk cache at catch time (not the snapshot from before the fetch)
  // in case another process or background SWR updated it while we were waiting.
  const freshDiskCached = principal && loadDiskCache();
  let fallbackFlags: Record<string, boolean>;
  let fallbackConfigs: CachedConfigs;
  if (routingOnly && cleanFlagsCache && configsCache) {
    logWarn('Failed to fetch routing, keeping in-memory values', {
      errorName: getErrorKind(error),
    });
    fallbackFlags = cleanFlagsCache;
    fallbackConfigs = configsCache;
    if (
      freshDiskCached &&
      isSamePrincipal(freshDiskCached, principal) &&
      isRoutingNewer(
        freshDiskCached.configs[PROVIDER_ROUTING],
        configsCache[PROVIDER_ROUTING]
      )
    ) {
      fallbackConfigs = {
        ...configsCache,
        [PROVIDER_ROUTING]: freshDiskCached.configs[PROVIDER_ROUTING],
      };
    }
  } else if (freshDiskCached && isSamePrincipal(freshDiskCached, principal)) {
    logWarn('Failed to fetch feature flags, using locally cached values', {
      error,
    });
    fallbackFlags = freshDiskCached.flags;
    fallbackConfigs = freshDiskCached.configs;
  } else if (cleanFlagsCache && configsCache) {
    logWarn('Failed to fetch feature flags, keeping in-memory values', {
      errorName: getErrorKind(error),
    });
    fallbackFlags = cleanFlagsCache;
    fallbackConfigs = configsCache;
  } else {
    logWarn('Failed to fetch feature flags, using default values', {
      error,
    });
    fallbackFlags = buildDefaultFlags();
    fallbackConfigs = {};
  }
  const memoryRouting = configsCache?.[PROVIDER_ROUTING];
  const fallbackRouting = fallbackConfigs[PROVIDER_ROUTING];
  if (isRoutingNewer(memoryRouting, fallbackRouting)) {
    fallbackConfigs = {
      ...fallbackConfigs,
      [PROVIDER_ROUTING]: memoryRouting,
    };
  }
  commitFlagsAndConfigs(fallbackFlags, fallbackConfigs, routingOnly);
  flagsRefreshState = FeatureFlagsRefreshState.Failed;
  return flagsCache!;
}

/**
 * Which answer or fallback is in force for this process, not the result of
 * any one call: `Settled` is also the fresh-process and post-reset value
 * before a fetch, `Pending` means the disk snapshot is in force while its
 * stale-while-revalidate refresh is still in flight (so a `fetchFeatureFlags()`
 * that just resolved can still read `Pending`), and `Failed` means a fallback
 * is in force: the last refresh's disk cache or defaults, or the local
 * defaults a cold caller was released with at the principal budget. Read it
 * right after the awaited `fetchFeatureFlags()` whose flags the caller is
 * about to use.
 */
export function getFeatureFlagsRefreshState(): FeatureFlagsRefreshState {
  return flagsRefreshState;
}

/**
 * Resolves once the remote refresh in flight, if any, has committed its answer
 * or failure fallback. For gates that must not act on a disk snapshot while
 * its stale-while-revalidate refresh is still pending; never starts a fetch.
 */
export async function waitForFeatureFlagsRefresh(): Promise<void> {
  await flagsInflight;
}

/**
 * One refresh per process at a time. The failure fallback rides on the
 * shared promise so every joiner (a synchronous first fetch, a concurrent
 * cold consumer, the SWR background refresh) sees one commit and one warning.
 */
function getOrStartRemoteRefresh(
  principal: InitialLoadPrincipal | null,
  initial: InitialLoad<FeatureFlagsApiResponse> | undefined,
  validity: AbortSignal | undefined,
  routingOnly = false
): Promise<Record<string, boolean>> {
  if (!flagsInflight) {
    const epoch = refreshEpoch;
    const refreshPromise = fetchRemoteFlags(
      principal,
      initial,
      validity,
      routingOnly,
      epoch
    )
      .catch((error) =>
        buildRefreshFailureFallback(
          error,
          principal,
          validity,
          routingOnly,
          epoch
        )
      )
      .finally(() => {
        if (flagsInflight === refreshPromise) {
          flagsInflight = null;
        }
      });
    flagsInflight = refreshPromise;
  }

  return flagsInflight;
}

type FetchFeatureFlagsOptions = {
  initial?: InitialLoad<FeatureFlagsApiResponse>;
  /** Request a fresh draw; cached reads return immediately, cold reads await it. */
  refreshRouting?: boolean;
};

type LoadFeatureFlagsOptions = FetchFeatureFlagsOptions & {
  /**
   * The authority the answer is fenced on, `initial.validity` unless given:
   * a load that runs after its caller's offer was released still answers
   * for the principal resolved under that offer's authority.
   */
  validity?: AbortSignal;
};

/**
 * One call's answer. `configs` are the committed configs behind `flags`,
 * or empty for a cold caller released at the principal budget.
 */
type FeatureFlagsAnswer = {
  flags: Record<string, boolean>;
  configs: CachedConfigs;
};

function committedAnswer(): FeatureFlagsAnswer {
  return { flags: flagsCache!, configs: configsCache ?? {} };
}

/** Cache selection and refresh for a call whose principal is known. */
async function loadFeatureFlagsForPrincipal(
  nextPrincipal: InitialLoadPrincipal | null,
  {
    initial,
    refreshRouting = false,
    validity = initial?.validity,
  }: LoadFeatureFlagsOptions
): Promise<FeatureFlagsAnswer> {
  if (!isSamePrincipal(currentPrincipal, nextPrincipal)) {
    // The disk cache's own principal decides whether it may serve the new
    // one, so a principal transition (including the first call of every
    // authenticated process) must not force the synchronous path reserved
    // for resets.
    clearInMemoryCache();
    currentPrincipal = nextPrincipal;
  }
  confirmedEpoch = refreshEpoch;

  // Return in-memory cached flags if available
  if (flagsCache) {
    if (nextPrincipal && routingNeedsRefresh(Date.now() - lastRemoteFetchAt)) {
      const disk = loadDiskCache();
      const diskRouting =
        disk && isSamePrincipal(disk, nextPrincipal)
          ? disk.configs[PROVIDER_ROUTING]
          : undefined;
      const age = routingCacheAge(diskRouting);
      if (
        disk &&
        Number.isFinite(age) &&
        isRoutingNewer(diskRouting, configsCache?.[PROVIDER_ROUTING]) &&
        Date.now() - age > lastRemoteFetchAt
      ) {
        commitFlagsAndConfigs(disk.flags, disk.configs, true);
        diskCacheSnapshot = {
          ...disk,
          flags: cleanFlagsCache ?? disk.flags,
          configs: configsCache ?? disk.configs,
        };
        lastRemoteFetchAt = Date.now() - age;
      }
    }
    const retryDelay = retryAfter - Date.now();
    if (
      (retryDelay <= 0 || retryDelay > REFRESH_RETRY_AFTER_MS) &&
      (refreshRouting ||
        !hasFetchedFlags ||
        routingNeedsRefresh(Date.now() - lastRemoteFetchAt))
    ) {
      void getOrStartRemoteRefresh(
        nextPrincipal,
        initial,
        validity,
        hasFetchedFlags
      );
    }
    return committedAnswer();
  }

  // --- Stale-while-revalidate: check disk cache ---
  // Skip SWR if a manual reset was requested (e.g. after login, explicit
  // reset), and while the synchronous load that request (or a cold start)
  // began still owns the answer: memory is empty only until it commits, and
  // hydrating the snapshot meanwhile would serve what the reset discarded.
  const diskCached = nextPrincipal && loadDiskCache();
  if (
    !forceRefresh &&
    !flagsInflight &&
    diskCached &&
    isSamePrincipal(diskCached, nextPrincipal)
  ) {
    // Populate in-memory caches from disk
    commitFlagsAndConfigs(diskCached.flags, diskCached.configs);
    const routing = diskCached.configs[PROVIDER_ROUTING];
    const age = routingCacheAge(routing);
    lastRemoteFetchAt = Number.isFinite(age) ? Date.now() - age : 0;
    flagsRefreshState = FeatureFlagsRefreshState.Pending;

    // Fire-and-forget background refresh; its failure fallback is on the
    // shared promise, so the value it resolves to is not needed here.
    void getOrStartRemoteRefresh(nextPrincipal, initial, validity);

    return committedAnswer();
  }

  // --- No valid cache: synchronous fetch (first-ever startup, principal mismatch, or forced) ---
  forceRefresh = false;

  // Handle concurrent requests - reuse in-flight promise
  const flags = await getOrStartRemoteRefresh(nextPrincipal, initial, validity);
  return { flags, configs: configsCache ?? {} };
}

/**
 * Load feature flags with stale-while-revalidate caching; the body behind
 * `fetchFeatureFlags()` and `fetchDynamicConfigs()`.
 *
 * Behavior:
 * 1. If in-memory flags are cached, return immediately. Refresh routing in the
 *    background when requested or after its freshness window, subject to cooldown.
 * 2. If a valid disk cache exists for the current principal, load it into
 *    memory and return immediately. Always revalidate general flags/configs in
 *    the background, independently of the routing draw's freshness.
 * 3. If no cache exists (first-ever startup, unauthenticated), fetch
 *    synchronously.
 * 4. A principal switch invalidates all caches.
 * 5. Corrupt disk cache falls back to defaults + fresh synchronous fetch.
 *
 * `initial` is a remote answer a startup root already requested for this
 * process; the refresh this call starts claims it instead of issuing its own
 * request. A refresh already in flight is joined as-is.
 */
async function loadFeatureFlags({
  initial,
  refreshRouting = false,
}: FetchFeatureFlagsOptions): Promise<FeatureFlagsAnswer> {
  // Snapshot override: when FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH is set,
  // load flags from the committed snapshot file instead of the remote API.
  // Used in E2E tests to isolate from live Statsig flag changes.
  const snapshotPath = readFeatureFlagsSnapshotPath();
  if (snapshotPath) {
    if (!flagsCache) {
      let snapshotFlags: Record<string, boolean>;
      let snapshotConfigs: CachedConfigs;
      try {
        const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
          flags?: Record<string, boolean>;
          configs?: Record<string, unknown>;
        };
        snapshotFlags = withAirgapPins(mergeWithDefaults(raw.flags ?? {}));
        snapshotConfigs = ingestRoutingConfigs(raw.configs ?? {});
      } catch (error) {
        logWarn('Failed to load feature flags snapshot, using defaults', {
          error,
          path: snapshotPath,
        });
        snapshotFlags = withAirgapPins(buildDefaultFlags());
        snapshotConfigs = {};
      }
      commitFlagsAndConfigs(snapshotFlags, snapshotConfigs);
    }
    return committedAnswer();
  }

  // Airgap Mode: the Factory API is unreachable by policy, so a remote
  // refresh can never succeed and must not be attempted (the airgap fetch
  // gate would reject it and the failure fallback would log a warning on
  // every refresh). Airgap cannot flip mid-process; commit compiled-in
  // defaults plus env overrides once and serve them for the process
  // lifetime.
  if (getFactoryApiConfig()?.airgapEnabled?.()) {
    if (!flagsCache) {
      logInfo(
        '[FeatureFlags] Airgap Mode is enabled; using default flag values'
      );
      commitFlagsAndConfigs(withAirgapPins(buildDefaultFlags()), {});
    }
    return committedAnswer();
  }

  if (!principalProvider) {
    throw new MetaError(
      'fetchFeatureFlags called before setPrincipalProvider was registered'
    );
  }
  const deadline = performance.now() + FEATURE_FLAGS_REMOTE_TIMEOUT_MS;
  let epoch = refreshEpoch;
  let principalResolution = Promise.resolve(principalProvider());
  // `undefined` once the budget is spent, by a lookup that stalled or by
  // lookups the current owner retired.
  let nextPrincipal: InitialLoadPrincipal | null | undefined;
  for (;;) {
    nextPrincipal = await withTimeout(
      principalResolution,
      deadline - performance.now()
    ).then(
      (principal) => principal ?? null,
      (error: unknown) => {
        if (!isTimeoutError(error)) throw error;
        return undefined;
      }
    );
    if (
      nextPrincipal === undefined ||
      epoch === refreshEpoch ||
      (refreshEpoch === confirmedEpoch &&
        isSamePrincipal(currentPrincipal, nextPrincipal))
    ) {
      break;
    }
    // A reset or principal switch during the lookup retired it: look the
    // principal up again under the current owner, within the same budget.
    // An answer already resolved would win the race against an elapsed
    // timer, so the budget is checked before each further lookup.
    if (performance.now() >= deadline) {
      nextPrincipal = undefined;
      break;
    }
    epoch = refreshEpoch;
    principalResolution = Promise.resolve(principalProvider());
  }
  if (nextPrincipal === undefined) {
    // The provider awaits auth storage and token refresh, which can stall
    // indefinitely. Warm memory is the last committed process snapshot,
    // which synchronous reads already serve. A cold caller gets local
    // defaults, and the load it would have run continues once the lookup
    // answers, unless a reset, a principal transition, or another caller's
    // commit has claimed the caches since.
    logWarn('Feature flags principal resolution exceeded its budget', {
      timeout: FEATURE_FLAGS_REMOTE_TIMEOUT_MS,
    });
    if (flagsCache) return committedAnswer();
    // Defaults with no refresh behind them are a fallback in force until the
    // late load commits or a reset clears it. The root releases this caller's
    // startup offer on return; late recovery requests its own answer, still
    // fenced on the offer's validity: the principal it adopts was resolved
    // under that authority, and nothing is adopted or kept once it ends.
    flagsRefreshState = FeatureFlagsRefreshState.Failed;
    void principalResolution
      .then((principal) => {
        if (epoch !== refreshEpoch || flagsCache || initial?.validity.aborted) {
          return;
        }
        return loadFeatureFlagsForPrincipal(principal ?? null, {
          refreshRouting,
          validity: initial?.validity,
        });
      })
      .catch((cause) => {
        logWarn('Feature flags late principal recovery failed', { cause });
      });
    return { flags: withOverrides(buildDefaultFlags()), configs: {} };
  }
  return loadFeatureFlagsForPrincipal(nextPrincipal, {
    initial,
    refreshRouting,
  });
}

/**
 * Fetch feature flags with stale-while-revalidate caching; see
 * {@link loadFeatureFlags} for the behavior.
 *
 * @returns Record of feature flag names to their boolean values
 */
export async function fetchFeatureFlags(
  options: FetchFeatureFlagsOptions = {}
): Promise<Record<string, boolean>> {
  return (await loadFeatureFlags(options)).flags;
}

/**
 * Fetch dynamic configs with caching
 * Ensures feature flags are fetched first (which populates the configs cache)
 *
 * @returns Record of config names to their values
 */
export async function fetchDynamicConfigs(): Promise<Record<string, unknown>> {
  const configs = { ...(await loadFeatureFlags({})).configs };
  if (!getDynamicConfig(PROVIDER_ROUTING)) {
    delete configs[PROVIDER_ROUTING];
  }
  return configs;
}
