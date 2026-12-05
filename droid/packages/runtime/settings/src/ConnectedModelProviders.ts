import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { writeFile } from 'atomically';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logInfo, logWarn } from '@factory/logging';
import { CredentialAvailability } from '@factory/utils/api';
import { getErrorKind } from '@factory/utils/errors/errorCode';
import { withTimeout } from '@factory/utils/function';
import { getLatestModelAliasCandidates } from '@factory/utils/llm';
import {
  CONNECTED_MODEL_PROVIDERS,
  getCustomModelProviderId,
  withCustomModelPrefix,
  type ConnectedModelProvider,
} from '@factory/utils/models';

import { getFactoryHomeOperationalPath } from '../../cli/src/home';
import { getFlag } from '../../feature-flags/src';
import {
  ExecProviderDiscoverySkipReason,
  ExecProviderDiscoveryStatus,
  RawSettingsMutationRejection,
} from './enums';
import { readModelProviderIdentities } from './ModelProviders';
import { resolveOrgSettingsIdentity } from './orgSettingsDiskCache';
import {
  ExecAvailableModelsCacheSchema,
  ExecConnectionCacheSchema,
} from './schemas';
import { SettingsManager } from './SettingsManager';
import { isObjectRecord } from './SettingsParsing';

import type {
  ConnectedModelProviderAvailableModels,
  ConnectedModelProviderEntry,
  ConnectedModelProvidersSource,
  ExecProviderDiscoveryResult,
  RawAuthoredSettingsPatch,
  RawSettingsMutationOptions,
} from './types';
import type { ConnectedModelProviderConnection } from '@factory/common/api/backend';

let connectedModelProvidersSource: ConnectedModelProvidersSource | null = null;
let latestSyncGeneration = 0;
let latestSync: Promise<void> = Promise.resolve();

/**
 * How long a model-list reader waits for the sync. Resolving the token and the
 * feature flags runs before the source's own request timeout starts, so a
 * stalled sync must not hold the catalog.
 */
const SYNC_WAIT_TIMEOUT_MS = 10_000;

/**
 * Install the process-wide source of the user's connected model providers.
 * Reaching the Factory backend needs the host's routing, which this package
 * cannot resolve itself.
 */
export function setConnectedModelProvidersSource(
  source: ConnectedModelProvidersSource | null
): void {
  connectedModelProvidersSource = source;
}

function providerEntry(
  provider: ConnectedModelProvider
): ConnectedModelProviderEntry {
  return {
    id: provider.providerType,
    type: provider.providerType,
    displayName: provider.displayName,
  };
}

const EXEC_CONNECTION_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const EXEC_CONNECTION_SYNC_TIMEOUT_MS = 1_500;

/**
 * How often a running daemon, TUI, or protocol exec rechecks the user's
 * connected accounts, so a plan, team, or policy change reaches it without a
 * restart.
 */
const CONNECTED_MODEL_PROVIDERS_REFRESH_INTERVAL_MS = 20 * 60 * 1_000;

/**
 * How long an exec run trusts the models each account last reported: the
 * freshness running daemons keep through their periodic refresh.
 */
const EXEC_AVAILABLE_MODELS_CACHE_TTL_MS =
  CONNECTED_MODEL_PROVIDERS_REFRESH_INTERVAL_MS;
/** Bounds a model-list request that outlives exec's startup wait. */
const EXEC_AVAILABLE_MODELS_REQUEST_TIMEOUT_MS = 10_000;

type ExecDiscovery =
  | {
      skip: ExecProviderDiscoverySkipReason;
      cause?: unknown;
      /** Set when the skip is an answer worth caching as no connections. */
      cachePath?: string;
    }
  | {
      providers: readonly ConnectedModelProvider[];
      connections: readonly string[];
      /** Set when the answer came from the source and should be cached. */
      cachePath?: string;
    };

function skipExecDiscovery(
  reason: ExecProviderDiscoverySkipReason,
  cause?: unknown
): ExecProviderDiscoveryResult {
  logInfo('[Settings] Exec connected-provider discovery skipped', {
    reason,
    ...(cause === undefined ? {} : { errorKind: getErrorKind(cause) }),
  });
  return { status: ExecProviderDiscoveryStatus.Skipped, reason };
}

async function writeExecCacheFile(
  filePath: string,
  contents: Record<string, unknown>
): Promise<void> {
  await fs
    .mkdir(path.dirname(filePath), { recursive: true })
    .then(
      async () =>
        await writeFile(
          filePath,
          JSON.stringify({ checkedAt: Date.now(), ...contents }),
          { mode: 0o600 }
        )
    )
    .catch((error: unknown) => {
      logInfo('[Settings] Exec connection cache write skipped', {
        reason: getErrorKind(error),
      });
    });
}

/**
 * A per-principal exec cache file under `folder`, named by a hash of the
 * signed-in (org, user) so the file carries no identity. Undefined without a
 * readable identity of the user's own.
 */
async function resolveExecPrincipalCachePath(
  folder: string
): Promise<string | undefined> {
  const resolved = await resolveOrgSettingsIdentity();
  if (
    resolved.availability !== CredentialAvailability.Present ||
    resolved.user.origin
  ) {
    return undefined;
  }
  const { orgId, userId } = resolved.user;
  const principal = createHash('sha256')
    .update(JSON.stringify([orgId, userId]))
    .digest('hex');
  return getFactoryHomeOperationalPath('cache', folder, `${principal}.json`);
}

async function discoverForExec({
  providers,
  source,
  requestedModel,
  manager,
  signal,
}: {
  providers: readonly ConnectedModelProvider[];
  source: (
    requestSignal: AbortSignal
  ) => Promise<readonly string[] | undefined>;
  requestedModel: string | undefined;
  manager: Pick<SettingsManager, 'readUserSettingsJsonRaw'>;
  signal: AbortSignal;
}): Promise<ExecDiscovery> {
  const raw = await manager.readUserSettingsJsonRaw();
  const identities = readModelProviderIdentities(raw.modelProviders);
  if (identities === null) {
    return { skip: ExecProviderDiscoverySkipReason.MalformedProviders };
  }
  const missing = providers.filter(
    (provider) =>
      !identities?.some(({ type }) => type === provider.providerType)
  );
  if (missing.length === 0) {
    return { skip: ExecProviderDiscoverySkipReason.AlreadyConfigured };
  }
  const discoverable = missing.filter(
    (provider) =>
      !identities?.some(({ id }) => id === providerEntry(provider).id)
  );
  if (discoverable.length === 0) {
    return { skip: ExecProviderDiscoverySkipReason.IdTaken };
  }

  const requested = requestedModel?.trim() || undefined;
  const requestedProviderId =
    requested === undefined
      ? undefined
      : getCustomModelProviderId(withCustomModelPrefix(requested));
  // A model the user asked for by name deserves a fresh answer over a
  // snapshot that may predate its connection.
  const bypassCache = discoverable.some(
    (provider) => providerEntry(provider).id === requestedProviderId
  );
  // Only a latest-model alias can resolve to a plan row it does not name.
  if (
    requested !== undefined &&
    !bypassCache &&
    getLatestModelAliasCandidates(requested) === undefined
  ) {
    return { skip: ExecProviderDiscoverySkipReason.OtherModelRequested };
  }

  const cachePath = await resolveExecPrincipalCachePath(
    'connected-model-providers'
  );
  if (cachePath === undefined) {
    return { skip: ExecProviderDiscoverySkipReason.NoIdentity };
  }
  if (!bypassCache) {
    const cached = await fs
      .readFile(cachePath, 'utf8')
      .then((contents) => ExecConnectionCacheSchema.parse(JSON.parse(contents)))
      .catch((error: unknown) => {
        logInfo('[Settings] Exec connection cache miss', {
          reason: getErrorKind(error),
        });
        return undefined;
      });
    const age = cached ? Date.now() - cached.checkedAt : -1;
    // A future-dated snapshot (clock moved back) would otherwise never expire.
    if (cached && age >= 0 && age < EXEC_CONNECTION_CACHE_TTL_MS) {
      return { providers: discoverable, connections: cached.connections };
    }
  }
  if (signal.aborted) {
    return { skip: ExecProviderDiscoverySkipReason.Failed };
  }
  const connections = await source(signal);
  if (connections === undefined) {
    // A client that cannot lease keeps answering this way; without a cache
    // entry every run would pay the round trip again.
    return { skip: ExecProviderDiscoverySkipReason.Unknown, cachePath };
  }
  return {
    providers: discoverable,
    connections: connections.filter((connection) =>
      CONNECTED_MODEL_PROVIDERS.some(
        (provider) => provider.integration === connection
      )
    ),
    cachePath,
  };
}

/**
 * Exec cannot write user settings. Discovers the user's connected providers
 * that the settings do not define yet, before session initialization, and
 * adds them to the manager's user level in memory, where the ordinary
 * provider materializer derives their models. Answers, positive and negative
 * (including a source that cannot tell), are cached per principal for a day;
 * a requested model of a connected provider bypasses the cache, and a run
 * that names any other model skips discovery.
 *
 * Fails open and never throws: a refused configuration, an unknown status, an
 * error or no answer within `EXEC_CONNECTION_SYNC_TIMEOUT_MS` is `Skipped`
 * with settings as authored. Only `Connected` changes the manager's resolved
 * settings, so only it obliges the host to refresh what it materialized from
 * the manager. The answer is cached after it is applied, outside the budget.
 * An answer that settles after the manager retired a principal is `Skipped`
 * too, and is neither applied nor cached.
 */
export async function syncConnectedModelProvidersForExec({
  source,
  requestedModel,
  manager = SettingsManager.getInstance(),
}: {
  source: (signal: AbortSignal) => Promise<readonly string[] | undefined>;
  requestedModel?: string;
  manager?: Pick<
    SettingsManager,
    | 'getPrincipalEpoch'
    | 'readUserSettingsJsonRaw'
    | 'setConnectedModelProviders'
  >;
}): Promise<ExecProviderDiscoveryResult> {
  const providers = getFlag(FactoryFeatureFlags.ByokProviders)
    ? CONNECTED_MODEL_PROVIDERS.filter((provider) =>
        getFlag(provider.featureFlag)
      )
    : [];
  if (providers.length === 0) {
    return skipExecDiscovery(ExecProviderDiscoverySkipReason.Disabled);
  }

  const epoch = manager.getPrincipalEpoch();
  const controller = new AbortController();
  const discovery = await withTimeout(
    discoverForExec({
      providers,
      source,
      requestedModel,
      manager,
      signal: controller.signal,
    }),
    EXEC_CONNECTION_SYNC_TIMEOUT_MS
  )
    .catch((error: unknown): ExecDiscovery => ({
      skip: ExecProviderDiscoverySkipReason.Failed,
      cause: error,
    }))
    .finally(() => {
      controller.abort();
    });
  // A retire since discovery began means the answer may be for another
  // account than the one whose identity names the cache file.
  if (epoch !== manager.getPrincipalEpoch()) {
    return skipExecDiscovery(ExecProviderDiscoverySkipReason.PrincipalEnded);
  }
  if ('skip' in discovery) {
    if (discovery.cachePath !== undefined) {
      void writeExecCacheFile(discovery.cachePath, { connections: [] });
    }
    return skipExecDiscovery(discovery.skip, discovery.cause);
  }

  const connected = discovery.providers.filter((provider) =>
    discovery.connections.includes(provider.integration)
  );
  manager.setConnectedModelProviders(connected.map(providerEntry));
  if (discovery.cachePath !== undefined) {
    // Best-effort: a slow disk must not hold startup or the providers above.
    void writeExecCacheFile(discovery.cachePath, {
      connections: discovery.connections,
    });
  }
  return {
    status:
      connected.length > 0
        ? ExecProviderDiscoveryStatus.Connected
        : ExecProviderDiscoveryStatus.Disconnected,
  };
}

function providerChange(
  raw: Record<string, unknown>,
  provider: ConnectedModelProvider,
  connected: boolean
): Pick<RawSettingsMutationOptions, 'edits'> & {
  patch: RawAuthoredSettingsPatch;
} {
  const isProvider = (entry: unknown) =>
    isObjectRecord(entry) && entry.type === provider.providerType;
  const current = raw.modelProviders;
  if (current === undefined) {
    return {
      patch: connected ? { modelProviders: [providerEntry(provider)] } : {},
    };
  }
  if (!Array.isArray(current)) return { patch: {} };
  const entries: unknown[] = current;
  if (entries.some(isProvider) === connected) return { patch: {} };
  if (!connected) {
    if (entries.every(isProvider)) {
      return { patch: { modelProviders: undefined } };
    }
    // Highest index first, so each removal leaves the earlier indexes valid.
    const edits = entries
      .flatMap((entry, index) => (isProvider(entry) ? [index] : []))
      .reverse()
      .map((index) => ({ path: ['modelProviders', index], value: undefined }));
    return { patch: {}, edits };
  }
  const idTaken = entries.some(
    (entry) => isObjectRecord(entry) && entry.id === provider.providerType
  );
  return idTaken
    ? { patch: {} }
    : {
        patch: {},
        edits: [
          { path: ['modelProviders', -1], value: providerEntry(provider) },
        ],
      };
}

/** The models each connection's account reported, keyed by provider type. */
function readAvailableModels(
  connections: readonly ConnectedModelProviderConnection[]
): ConnectedModelProviderAvailableModels {
  return new Map(
    CONNECTED_MODEL_PROVIDERS.flatMap((provider) => {
      const availableModels = connections.find(
        (connection) => connection.provider === provider.integration
      )?.availableModels;
      return availableModels ? [[provider.providerType, availableModels]] : [];
    })
  );
}

type SyncedSettingsManager = Pick<
  SettingsManager,
  | 'getPrincipalEpoch'
  | 'mutateUserSettingsJsonRaw'
  | 'readUserSettingsJsonRaw'
  | 'setConnectedModelProviderAvailableModels'
>;

async function runSync(
  manager: SyncedSettingsManager,
  source: ConnectedModelProvidersSource,
  isLatest: () => boolean
): Promise<void> {
  try {
    const connections = await source();
    if (!isLatest()) return;
    if (!connections) {
      // Fail open: a previous answer must not keep narrowing models.
      manager.setConnectedModelProviderAvailableModels(new Map());
      return;
    }
    // Applied before the provider entries are written, so the models they
    // derive are already narrowed.
    manager.setConnectedModelProviderAvailableModels(
      readAvailableModels(connections)
    );
    // Path discovery runs on reads; the write lock needs it settled.
    await manager.readUserSettingsJsonRaw();
    for (const provider of CONNECTED_MODEL_PROVIDERS) {
      if (!isLatest()) return;
      const connected = connections.some(
        (connection) => connection.provider === provider.integration
      );
      await manager.mutateUserSettingsJsonRaw((raw) => ({
        ...providerChange(raw, provider, connected),
        result: undefined,
        commitCheck: () =>
          isLatest() ? true : RawSettingsMutationRejection.Superseded,
      }));
    }
  } catch (error) {
    logWarn('[Settings] Failed to sync connected model providers', {
      cause: error,
    });
    if (isLatest()) manager.setConnectedModelProviderAvailableModels(new Map());
  }
}

/**
 * Adds each connected provider (such as ChatGPT) to the user's settings.json
 * while the user has a usable connection to it, and removes it once they do
 * not. Only those elements are written, so the user's other entries keep
 * their comments and formatting. The models each account reported it can use
 * narrow that provider's models in memory. Leaves the file alone when the status is
 * unknown, the collection is malformed, or another provider already owns the
 * id. When syncs overlap, only the most recently started one may write, so a
 * slow, stale connection result cannot undo a newer one. A sync the manager
 * retired a principal under may not write either: its result may be the
 * previous account's. Never throws.
 */
export async function syncConnectedModelProviders(
  manager: SyncedSettingsManager = SettingsManager.getInstance()
): Promise<void> {
  if (!connectedModelProvidersSource) return;
  const generation = ++latestSyncGeneration;
  const epoch = manager.getPrincipalEpoch();
  const sync = runSync(
    manager,
    connectedModelProvidersSource,
    () =>
      generation === latestSyncGeneration &&
      epoch === manager.getPrincipalEpoch()
  );
  latestSync = sync;
  await sync;
}

async function settleLatestSync(): Promise<void> {
  // A superseded sync returns without writing, so join its replacement.
  let pending: Promise<void>;
  do {
    pending = latestSync;
    await pending;
  } while (pending !== latestSync);
}

/**
 * Settles once the most recently started sync has, so a model list read right
 * after startup (a computer created for a session) includes the connected
 * providers' models. Gives up after `SYNC_WAIT_TIMEOUT_MS` and lets the
 * reader see the catalog as it is.
 */
export async function waitForConnectedModelProvidersSync(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SYNC_WAIT_TIMEOUT_MS);
  });
  try {
    await Promise.race([settleLatestSync(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function readExecAvailableModelsCache(
  filePath: string
): Promise<ConnectedModelProviderAvailableModels | undefined> {
  const cached = await fs
    .readFile(filePath, 'utf8')
    .then((contents) =>
      ExecAvailableModelsCacheSchema.parse(JSON.parse(contents))
    )
    .catch((error: unknown) => {
      logInfo('[Settings] Exec available-models cache miss', {
        reason: getErrorKind(error),
      });
      return undefined;
    });
  const age = cached ? Date.now() - cached.checkedAt : -1;
  // A future-dated snapshot (clock moved back) would otherwise never expire.
  return cached && age >= 0 && age < EXEC_AVAILABLE_MODELS_CACHE_TTL_MS
    ? new Map(Object.entries(cached.availableModels))
    : undefined;
}

function requestsConnectedProviderModel(requestedModel: string | undefined) {
  const requested = requestedModel?.trim();
  if (!requested) return false;
  const providerId = getCustomModelProviderId(withCustomModelPrefix(requested));
  return CONNECTED_MODEL_PROVIDERS.some(
    (provider) => providerEntry(provider).id === providerId
  );
}

/**
 * Narrows an exec run's connected providers to the models each account can
 * use, independently of discovery, so providers already in settings.json are
 * narrowed too. Applies the per-principal snapshot while it is younger than
 * the refresh interval, unless `bypassCache` or the run requested a model of
 * a connected provider (the snapshot may predate a change that made it
 * usable); otherwise asks `source` and applies its answer whenever it lands,
 * unless the manager retired the principal meanwhile, then caches it. Fails
 * open and never rejects: without an answer every model is offered again,
 * even if an earlier answer narrowed them. Resolves true when the models
 * changed, so the host refreshes what it materialized from the manager.
 */
export async function syncConnectedModelProviderAvailableModelsForExec({
  source,
  manager = SettingsManager.getInstance(),
  bypassCache = false,
  requestedModel,
}: {
  source: (
    signal: AbortSignal
  ) => Promise<readonly ConnectedModelProviderConnection[] | undefined>;
  requestedModel?: string;
  manager?: Pick<
    SettingsManager,
    'getPrincipalEpoch' | 'setConnectedModelProviderAvailableModels'
  >;
  bypassCache?: boolean;
}): Promise<boolean> {
  if (
    !getFlag(FactoryFeatureFlags.ByokProviders) ||
    !CONNECTED_MODEL_PROVIDERS.some((provider) => getFlag(provider.featureFlag))
  ) {
    return false;
  }
  const epoch = manager.getPrincipalEpoch();
  // A retire since the read began means the answer may be another account's.
  const apply = (availableModels: ConnectedModelProviderAvailableModels) =>
    epoch === manager.getPrincipalEpoch() &&
    manager.setConnectedModelProviderAvailableModels(availableModels);
  try {
    const cachePath = await resolveExecPrincipalCachePath(
      'connected-model-provider-models'
    );
    if (cachePath === undefined) return false;
    const cached =
      bypassCache || requestsConnectedProviderModel(requestedModel)
        ? undefined
        : await readExecAvailableModelsCache(cachePath);
    const availableModels =
      cached ??
      (await source(
        AbortSignal.timeout(EXEC_AVAILABLE_MODELS_REQUEST_TIMEOUT_MS)
      ).then((connections) => connections && readAvailableModels(connections)));
    if (!availableModels) return apply(new Map());
    if (epoch !== manager.getPrincipalEpoch()) return false;
    const changed = apply(availableModels);
    if (!cached) {
      // Best-effort: a slow disk must not hold the run.
      void writeExecCacheFile(cachePath, {
        availableModels: Object.fromEntries(availableModels),
      });
    }
    return changed;
  } catch (error) {
    logWarn('[Settings] Exec available-models sync skipped', {
      cause: error,
    });
    return apply(new Map());
  }
}

/**
 * Runs `refresh` every `intervalMs` until the returned function stops it.
 * A tick that finds the previous refresh still running skips, so a slow
 * backend never stacks refreshes; a rejection only ends that refresh. The
 * timer does not keep the process alive.
 */
export function startPeriodicConnectedModelProvidersRefresh(
  refresh: () => Promise<unknown> = async () =>
    await syncConnectedModelProviders(),
  intervalMs = CONNECTED_MODEL_PROVIDERS_REFRESH_INTERVAL_MS
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void refresh()
      .catch((error: unknown) => {
        logWarn('[Settings] Periodic connected-provider refresh failed', {
          cause: error,
        });
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
  };
}
