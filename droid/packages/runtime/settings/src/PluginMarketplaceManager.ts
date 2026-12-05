import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { writeFile as writeFileAtomic } from 'atomically';
import { z } from 'zod';

import { ConfigItemCategory } from '@factory/common/api/config-sync';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  GeneralSettingsSchema,
  InstalledPluginEntry,
  KnownMarketplacePluginSourceSchema,
  MarketplaceEntry,
  MarketplaceSource,
  type MarketplaceListItem,
  type Settings,
  type UnregisteredMarketplace,
} from '@factory/common/settings';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { getErrorCode } from '@factory/utils/errors';
import {
  redactGitUrlsInText,
  toClassifiedError,
} from '@factory/utils/settings';

import { getFlag } from '../../feature-flags/src';
import { withFileLock } from '../../file-lock/src';
import {
  MARKETPLACE_UPDATE_ERROR,
  PLUGIN_SCOPE_PRECEDENCE,
  PLUGIN_SCOPE_PRECEDENCE_RANK,
} from '../../plugins/src/constants';
import {
  PluginFailureReason,
  PluginInstallOrigin,
} from '../../plugins/src/enums';
import {
  areMarketplaceSourcesEqual,
  formatMarketplaceSourceForDisplay,
  getMarketplaceSourceIdentityHash,
  hasTrustedMarketplaceRegistration,
  isInstalledPluginProvenanceTrusted,
  isMarketplaceAutoUpdateDue,
  isMarketplaceSourceAllowed,
  isMarketplaceSourceAllowedBy,
  isStableLocalMarketplaceSource,
  MarketplaceService,
} from '../../plugins/src/MarketplaceService';
import {
  pluginAccessAfterInstall,
  withPluginAccess,
} from '../../plugins/src/pluginAccess';
import {
  getFailureReason,
  isDurablePluginFailure,
  strictPolicyDenial,
} from '../../plugins/src/pluginFailureReason';
import {
  invalidPluginIdError,
  parsePluginId,
} from '../../plugins/src/pluginId';
import {
  getExternalPluginSource,
  getPluginVersion,
  isRefreshSnapshotCurrent,
  PluginInstaller,
} from '../../plugins/src/PluginInstaller';
import {
  areMarketplaceNamesEquivalent,
  PluginRegistry,
} from '../../plugins/src/PluginRegistry';
import { expandTilde } from '../../shell/src';
import { waitForCloudOperation } from './cloudSync/CloudSyncAccess';
import { ConfigSyncIdentity } from './config-sync/ConfigSyncIdentity';
import { ConfigSyncError } from './config-sync/errors';
import { ConfigPluginReferenceSchema } from './config-sync/schemas';
import {
  buildPluginEnablement,
  getEnabledPluginIds,
  getConfiguredMarketplaceByName,
  indexMarketplaceManifest,
  isMarketplaceLocationPinned,
  isScopeBelowPluginPolicy,
  isStrictPluginEnforcementEnabled,
  PluginSettingsLoader,
  resolveConfiguredMarketplaces,
  resolveEnabledPluginIdsByScope,
  resolvePluginEnablementDecisions,
} from './PluginSettingsLoader';
import { SettingsManager } from './SettingsManager';
import { SettingsPaths } from './SettingsPaths';

import type {
  FailedMarketplaceInstall,
  FailedPluginInstall,
  MarketplaceOperationResult,
  MarketplaceRegistration,
  ParsedPluginId,
  PluginInstallResult,
  PluginLoadWarning,
} from '../../plugins/src/types';
import type {
  ConfigCommitGuard,
  ConfigPluginReference,
} from './config-sync/types';
import type {
  ConfiguredMarketplace,
  MarketplaceManifestIndex,
  MarketplaceSettingsLevel,
  OrgPolicy,
  PluginEnablement,
  PluginEnablementDecision,
  PluginMarketplaceSettingsProvider,
  ResolvedMarketplaceConfiguration,
} from './types';

type InstalledPluginStatus = {
  id: string;
  entry: InstalledPluginEntry;
  active: boolean;
  managed?: boolean;
  /**
   * Set when a strict plugin policy forced this plugin's disable (its entry
   * is authored `true` below the policy level), so surfaces can say which
   * level's policy turned it off rather than showing a plain local disable.
   * The daemon list-plugins projection does not carry this field yet, so
   * desktop/web surfaces show such a plugin as a plain disable until the
   * protocol schema gains it.
   */
  blockedByPolicyLevel?: SettingsLevel;
  /**
   * Wire mirror of `active` for the daemon projection. `'unknown'` means
   * enablement could not be resolved, so the plugin is reported inactive.
   */
  reason: 'enabled' | 'not enabled' | 'unknown';
};

type MissingEnabledPlugin = ParsedPluginId & {
  scope: SettingsLevel;
  // Both stale provenance and a missing cache require reinstalling the
  // registry entry rather than treating its presence as a healthy install.
  reason: 'not-installed' | 'stale-provenance' | 'missing-cache';
};

type AvailablePlugin = {
  name: string;
  marketplace: string;
  description?: string;
  category?: string;
};

type MarketplaceCatalogEntry = {
  marketplace: MarketplaceListItem;
  plugins: AvailablePlugin[];
};

type PluginSyncMetricCounts = {
  missingMarketplaceCount?: number;
  installedMarketplaceCount?: number;
  missingPluginCount?: number;
  installedPluginCount?: number;
};

type PluginMarketplaceManagerOptions = {
  workingDirectory?: string;
};

type MarketplaceRefresh =
  | {
      marketplace: MarketplaceEntry;
      version: string | null;
      /** Whether the pass fetched the marketplace, rather than finding it fresh. */
      fetched: boolean;
    }
  | { error: string; reason?: PluginFailureReason };
/** Fetches each marketplace at most once; pass one instance to every step of a sync so none refetches. */
type MarketplaceRefresher = (
  marketplaceName: string,
  options?: { automatic?: boolean }
) => Promise<MarketplaceRefresh>;

/** Whether the registration still serves `refreshed` from `source`, the snapshot a pass judged against. */
async function isRefreshLive(
  registry: PluginRegistry,
  marketplaceName: string,
  source: MarketplaceSource,
  refreshed: Exclude<MarketplaceRefresh, { error: string }>
): Promise<boolean> {
  const current = await registry.getMarketplaceRegistration(marketplaceName);
  return (
    !!current &&
    areMarketplaceSourcesEqual(current.entry.source, source) &&
    areMarketplaceSourcesEqual(refreshed.marketplace.source, source) &&
    isRefreshSnapshotCurrent({
      refreshedMarketplace: refreshed.marketplace,
      refreshedVersion: refreshed.version,
      liveVersion: await getPluginVersion(current.entry.installLocation, {
        format: 'full',
      }),
    })
  );
}

const PLUGIN_SYNC_STAMP_FILE = 'sync_stamp.json';
/**
 * How long any stamp suppresses the sync pass. For a `complete` stamp this
 * bounds how stale the auto-update passes can go while config is unchanged;
 * install/uninstall needs are config-driven and re-sync via fingerprint drift.
 * A `backoff` stamp shares it: a durable failure (bad credentials, a missing
 * repo, an org policy) is not expected to heal on its own inside this horizon,
 * and the configuration changes that would fix it change the sync fingerprint
 * anyway, invalidating the stamp immediately. The explicit
 * `droid plugin marketplace update` remains the repair path that does not wait
 * out the window.
 */
const PLUGIN_SYNC_STAMP_TTL_MS = 6 * 60 * 60 * 1000;
const PLUGIN_SYNC_STAMP_MAX_ENTRIES = 32;

/**
 * Registry fields a completed sync writes back, excluded from the sync
 * fingerprint: they are outputs, not inputs. Every marketplace the update pass
 * touches gets a fresh `lastUpdated` (local sources too, where the "update" is
 * only that timestamp), and a plugin update rewrites both timestamps. Hashing
 * them made each directory's sync invalidate every other directory's stamp,
 * because stamps are per-directory while the registry they hash is global, so
 * two active directories re-synced each other forever.
 */
const SYNC_WRITTEN_REGISTRY_FIELDS = new Set(['lastUpdated', 'installedAt']);

/** A snapshot may narrow a floating source, never replace a policy's repository, ref, subdirectory, or required commit. */
function isPinnedMarketplaceWithinPolicy(
  source: MarketplaceSource,
  policy: MarketplaceSource
): boolean {
  if (source.source === 'local' || policy.source === 'local') return false;
  return areMarketplaceSourcesEqual(
    policy,
    policy.sha ? source : { ...source, sha: undefined }
  );
}

/**
 * Whether the installed artifact did not come from the external source the
 * manifest now resolves, while the allowlist admits that source: an install
 * that predates external-source cloning copied the marketplace root and
 * recorded no externalSource, and a manifest can move a plugin to another
 * repository at the same commit, which the version compare cannot see. The
 * update records the source it cloned, so each holds once per change. Delete
 * the missing-record arm once the plugin registry requires externalSource on
 * every git-sourced entry.
 */
async function needsExternalReclone(
  entry: InstalledPluginEntry,
  manifest: MarketplaceManifestIndex | null | undefined,
  pluginName: string,
  allowlist: readonly MarketplaceSource[] | undefined
): Promise<boolean> {
  const recorded = entry.externalSource;
  if (!manifest || recorded === null) return false;
  const known = KnownMarketplacePluginSourceSchema.safeParse(
    manifest.plugins.get(pluginName)?.source
  );
  if (!known.success) return false;
  const resolved = await getExternalPluginSource(
    known.data,
    manifest.marketplace
  );
  if (resolved === null || resolved.source === 'archive') return false;
  if (recorded !== undefined && areMarketplaceSourcesEqual(recorded, resolved))
    return false;
  return isMarketplaceSourceAllowed(allowlist, resolved);
}

/**
 * Canonical JSON for a registry entry's fingerprint inputs: sync-written fields
 * dropped, keys sorted so a rewrite that only reorders them is not drift. New
 * fields are included by default, which is the safe direction for a guard that
 * must notice real change.
 */
function serializeRegistrySyncInputs(entry: object): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(entry)
        .filter(([field]) => !SYNC_WRITTEN_REGISTRY_FIELDS.has(field))
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    )
  );
}

// Cache checks run per installed entry and must not log errors containing user paths.
function isPluginCacheAvailable(cachePath: string): Promise<boolean> {
  return fs.promises
    .stat(cachePath)
    .then((stats) => stats.isDirectory())
    .catch(() => false);
}

/** Availability of each distinct install path, observed once per path. */
async function observeInstallAvailability(
  installPaths: readonly string[]
): Promise<ReadonlyMap<string, boolean>> {
  return new Map(
    await Promise.all(
      installPaths.map(
        async (installPath) =>
          [installPath, await isPluginCacheAvailable(installPath)] as const
      )
    )
  );
}

function serializeInstallAvailability(
  installPaths: readonly string[],
  availability: ReadonlyMap<string, boolean>
): string[] {
  return installPaths.map(
    (installPath) => `${installPath}\u0000${availability.get(installPath)}`
  );
}

/**
 * Identity of one registry file without reading it. The registries are
 * written by rename, so every write lands a new inode even when the size and
 * a coarse-grained mtime repeat. A stat failure only needs to differ from
 * every success and from other failure kinds; the read path reports it.
 */
async function observeFileIdentity(filePath: string): Promise<string> {
  try {
    const stats = await fs.promises.stat(filePath);
    return `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  } catch (error) {
    const code = getErrorCode(error);
    if (code !== 'ENOENT') {
      // A registry path may be user-supplied; report only the stable error code.
      logWarn('[PluginMarketplaceManager] Failed to observe registry file', {
        reason: code ?? 'unreadable',
      });
    }
    return code ?? 'unreadable';
  }
}

/** Identity of a per-entry registry directory: its file names and each file's identity. */
async function observeEntryDirIdentity(dirPath: string): Promise<string> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dirPath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code !== 'ENOENT') {
      logWarn(
        '[PluginMarketplaceManager] Failed to observe registry directory',
        {
          reason: code ?? 'unreadable',
        }
      );
    }
    return code ?? 'unreadable';
  }
  return (
    await Promise.all(
      names
        .sort()
        .map(
          async (name) =>
            `${name}=${await observeFileIdentity(path.join(dirPath, name))}`
        )
    )
  ).join(',');
}

type SyncFingerprints = {
  fingerprint: string;
  settingsFingerprint: string;
};

/**
 * The last computed fingerprints together with a cheap observation of every
 * input they hashed, so an unchanged observation proves the fingerprints
 * still hold without re-reading or re-hashing anything.
 */
type SyncFingerprintMemo = SyncFingerprints & {
  inputsIdentity: string;
  /** Distinct install paths whose availability the identity observes. */
  installPaths: readonly string[];
};

/**
 * A durable marketplace install failure a `backoff` stamp stands on, kept so a
 * process that skips the sync can still show why the marketplace is missing.
 * The source is not stored: the matching fingerprint pins the configuration,
 * which restoring reads it back from, so a credential embedded in a source URL
 * never lands in the stamp.
 */
const StampedMarketplaceFailureSchema = z.object({
  name: z.string(),
  error: z.string(),
  timestamp: z.string(),
  reason: z.nativeEnum(PluginFailureReason),
});

type StampedMarketplaceFailure = z.infer<
  typeof StampedMarketplaceFailureSchema
>;

/**
 * What a sync stamp certifies: `complete`, nothing left to do for these
 * inputs; `backoff`, the only work left is marketplace installs that failed
 * for a durable reason and would fail identically if retried.
 */
const PluginSyncStampOutcomeSchema = z.union([
  z.object({
    outcome: z.literal('backoff'),
    failures: z.array(StampedMarketplaceFailureSchema).min(1),
  }),
  z.object({
    // Absent on stamps written before the backoff outcome existed; absent
    // reads as 'complete', which is what those stamps always were.
    outcome: z.literal('complete').optional(),
  }),
]);

type PluginSyncStampOutcome = z.infer<typeof PluginSyncStampOutcomeSchema>;

const PluginSyncStampSchema = z
  .object({ fingerprint: z.string(), completedAt: z.number() })
  .and(PluginSyncStampOutcomeSchema);

type PluginSyncStamp = z.infer<typeof PluginSyncStampSchema>;

const PluginSyncStampFileSchema = z.record(PluginSyncStampSchema);

type PluginSyncStampFile = z.infer<typeof PluginSyncStampFileSchema>;

const SETTINGS_UNAVAILABLE_ERROR =
  'Unable to resolve plugin settings; no changes were made.';
const CREDENTIAL_REJECTED_ERROR =
  'Org plugin policy rejected this credential. Sign in again, update FACTORY_API_KEY, or ask an org admin to check your access. No changes were made.';

function resolveAddedMarketplaceSource(
  source: MarketplaceSource,
  workingDirectory: string
): MarketplaceSource {
  if (source.source !== 'local' || source.path.trim() === '') return source;

  return {
    ...source,
    path: path.resolve(workingDirectory, expandTilde(source.path)),
  };
}

function isDeclaredSource(
  declarations: ReadonlyMap<string, ConfiguredMarketplace>,
  name: string,
  source: MarketplaceSource
): boolean {
  const declared = getConfiguredMarketplaceByName(declarations, name);
  return (
    declared !== undefined &&
    areMarketplaceSourcesEqual(declared.source, source)
  );
}

/**
 * Canonicalize for identity comparisons: session cwds are stored
 * non-canonicalized while `process.cwd()` is kernel-canonicalized (macOS
 * `/tmp` vs `/private/tmp`), so `path.resolve` alone yields false-negative
 * ownership and split dedupe keys for the same physical directory.
 */
function canonicalizeDirectory(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch (error) {
    // Nonexistent paths (e.g. a deleted session cwd) cannot be realpath'd;
    // fall back to the resolved path as the identity.
    logWarn('Failed to canonicalize plugin scope directory', { cause: error });
    return resolved;
  }
}

export class PluginMarketplaceManager {
  // eslint-disable-next-line no-use-before-define
  private static instance: PluginMarketplaceManager | null = null;

  private paths: SettingsPaths;

  private pluginSettingsLoader: PluginSettingsLoader;

  private failedPluginInstalls: Map<string, FailedPluginInstall> = new Map();

  private failedMarketplaceInstalls: Map<string, FailedMarketplaceInstall> =
    new Map();

  private pluginLoadWarnings: PluginLoadWarning[] = [];

  private settingsProvider: PluginMarketplaceSettingsProvider;

  /**
   * False when a sync leaves source repair unfinished, including when
   * unavailable org policy prevents a required repair.
   */
  private lastSyncComplete = true;

  /**
   * Whether this sync pass must withhold its stamp for work the pending-work
   * check cannot see: enablement a status listing could not read, or an update
   * whose refreshed marketplace another sync rewrote first. Reset per pass.
   * Unlike an incomplete forced refresh, it keeps project-plugin skills visible.
   */
  private shouldDeferSyncStamp = false;

  isLastSyncComplete(): boolean {
    return this.lastSyncComplete;
  }

  private workingDirectory?: string;

  constructor(
    settingsProvider: PluginMarketplaceSettingsProvider,
    options: PluginMarketplaceManagerOptions = {}
  ) {
    this.settingsProvider = settingsProvider;
    this.workingDirectory = options.workingDirectory;
    this.paths = new SettingsPaths({
      workingDirectory: options.workingDirectory,
    });
    this.pluginSettingsLoader = new PluginSettingsLoader(this.paths);
  }

  static getInstance(): PluginMarketplaceManager {
    if (!PluginMarketplaceManager.instance) {
      PluginMarketplaceManager.instance = new PluginMarketplaceManager(
        SettingsManager.getInstance()
      );
    }
    return PluginMarketplaceManager.instance;
  }

  static resetInstance(): void {
    PluginMarketplaceManager.instance = null;
  }

  async addMarketplace(
    source: MarketplaceSource,
    options: {
      name?: string;
      persistToUserSettings?: boolean;
      workingDirectory?: string;
    } = {}
  ): Promise<MarketplaceOperationResult> {
    return this.addMarketplaceUnderPolicy(source, {
      ...options,
      policy: await this.readOrgPolicy(),
    });
  }

  private async addMarketplaceUnderPolicy(
    source: MarketplaceSource,
    options: {
      name?: string;
      persistToUserSettings?: boolean;
      workingDirectory?: string;
      policy: OrgPolicy;
      declaredScope?: SettingsLevel;
    }
  ): Promise<MarketplaceOperationResult> {
    const startTime = performance.now();
    const resolvedSource = resolveAddedMarketplaceSource(
      source,
      options.workingDirectory ?? this.workingDirectory ?? process.cwd()
    );
    logInfo('[PluginMarketplaceManager] addMarketplace start', {
      type: resolvedSource.source,
    });
    const registry = this.getUserPluginRegistry();
    const { policy } = options;
    const service = new MarketplaceService(registry, policy.allowlist);
    const movedName = policy.error
      ? undefined
      : await this.findDeclaredRemoteMove(resolvedSource, options.name);
    let result: MarketplaceOperationResult = policy.error
      ? { success: false, error: policy.error }
      : movedName
        ? await service.rebindRemoteMarketplace(movedName, resolvedSource)
        : await service.addMarketplace(
            resolvedSource,
            options.name || undefined
          );
    // Another process can register a declared marketplace first; that counts
    // as installed, so it must be decided before the add is recorded.
    if (
      !result.success &&
      !policy.error &&
      !movedName &&
      options.name &&
      options.declaredScope !== undefined &&
      hasTrustedMarketplaceRegistration(await registry.listMarketplaces(), {
        name: options.name,
        source: resolvedSource,
        scope: options.declaredScope,
      })
    ) {
      result = { success: true, name: options.name };
    }
    logInfo('[PluginMarketplaceManager] addMarketplace service result', {
      success: result.success,
      type: resolvedSource.source,
    });
    const latencyMs = performance.now() - startTime;
    const status = result.success ? 'success' : 'failure';
    const reason = result.success
      ? undefined
      : policy.error
        ? PluginFailureReason.SettingsUnavailable
        : getFailureReason(result);
    Metrics.addToCounter(Metric.MARKETPLACE_OPERATION_COUNT, 1, {
      operation: 'add',
      status,
      marketplaceSourceType: resolvedSource.source,
      reason,
    });
    Metrics.recordHistogram(Metric.MARKETPLACE_ADD_LATENCY_MS, latencyMs, {
      status,
      marketplaceSourceType: resolvedSource.source,
      reason,
    });

    // A move leaves installed caches on the replaced source until a forced
    // refresh, which a retry is not followed by otherwise.
    if (result.success && movedName) {
      const reboundName = result.name ?? movedName;
      const rebound =
        await this.getUserPluginRegistry().getMarketplaceRegistration(
          reboundName
        );
      await this.autoUpdateInstalledPlugins(
        policy,
        new Set([reboundName]),
        await this.createMarketplaceRefreshPass(
          policy,
          new Map(rebound ? [[rebound.name, rebound.entry]] : [])
        )
      );
    }

    if (
      result.success &&
      result.name &&
      !movedName &&
      options.persistToUserSettings !== false
    ) {
      try {
        await this.addMarketplaceToUserSettings(result.name, resolvedSource);
        this.settingsProvider.refresh({ scope: 'local' });
      } catch (error) {
        logException(
          error,
          '[PluginMarketplaceManager] Failed to persist marketplace setting',
          { type: resolvedSource.source }
        );
        await service.removeMarketplace(result.name);
        return {
          success: false,
          name: result.name,
          error: 'Could not save marketplace setting.',
        };
      }
    }

    return result;
  }

  /**
   * The registered name when `source` is the org or user declaration of a
   * remote marketplace still registered from another remote source. Adding it
   * then finishes the move config sync could not complete.
   */
  private async findDeclaredRemoteMove(
    source: MarketplaceSource,
    name: string | undefined
  ): Promise<string | undefined> {
    if (!name || source.source === 'local') return undefined;
    const declarations = await this.readMarketplaceConfigurationBestEffort(() =>
      this.getMarketplaceDeclarations()
    );
    if (!declarations || !isDeclaredSource(declarations.global, name, source)) {
      return undefined;
    }
    const registration =
      await this.getUserPluginRegistry().getMarketplaceRegistration(name);
    if (
      !registration ||
      registration.entry.source.source === 'local' ||
      areMarketplaceSourcesEqual(registration.entry.source, source)
    ) {
      return undefined;
    }
    return registration.name;
  }

  async removeMarketplace(name: string): Promise<MarketplaceOperationResult> {
    const configured = await this.getConfiguredMarketplacesBestEffort();
    const scope = configured
      ? getConfiguredMarketplaceByName(configured, name)?.scope
      : undefined;
    if (scope === SettingsLevel.Org || scope === SettingsLevel.Project) {
      Metrics.addToCounter(Metric.MARKETPLACE_OPERATION_COUNT, 1, {
        operation: 'remove',
        status: 'failure',
        reason: PluginFailureReason.ProvisionedMarketplace,
      });
      return {
        success: false,
        name,
        error: `This marketplace is provisioned by ${scope} settings. Remove it from those settings instead.`,
      };
    }

    // Explicit user ownership does not require a fresh org-policy load.
    // Unknown ownership still needs authoritative settings before deletion.
    if (
      !configured ||
      (scope !== SettingsLevel.User &&
        !this.settingsProvider.isOrgPolicyAuthoritative())
    ) {
      Metrics.addToCounter(Metric.MARKETPLACE_OPERATION_COUNT, 1, {
        operation: 'remove',
        status: 'failure',
        reason: PluginFailureReason.SettingsUnavailable,
      });
      return { success: false, name, error: SETTINGS_UNAVAILABLE_ERROR };
    }

    const registry = this.getUserPluginRegistry();
    const service = new MarketplaceService(registry, undefined);
    const result = await service.removeMarketplace(name);

    if (result.success) {
      const registeredName = result.name ?? name;
      try {
        await this.removeMarketplaceFromUserSettings(registeredName);
        this.settingsProvider.refresh({ scope: 'local' });
      } catch (error) {
        logException(
          error,
          '[PluginMarketplaceManager] Failed to remove marketplace setting'
        );
      }
    }

    Metrics.addToCounter(Metric.MARKETPLACE_OPERATION_COUNT, 1, {
      operation: 'remove',
      status: result.success ? 'success' : 'failure',
      reason: result.success ? undefined : getFailureReason(result),
    });

    return result;
  }

  async updateMarketplace(
    name?: string
  ): Promise<MarketplaceOperationResult[]> {
    const registry = this.getUserPluginRegistry();
    const policy = await this.readOrgPolicy();
    if (policy.error) {
      Metrics.addToCounter(Metric.MARKETPLACE_OPERATION_COUNT, 1, {
        operation: 'update',
        status: 'failure',
        reason: PluginFailureReason.SettingsUnavailable,
      });
      return [{ success: false, name, error: policy.error }];
    }
    const service = new MarketplaceService(registry, policy.allowlist);
    const results = await service.updateMarketplace(name);
    await this.clearBackoffSyncStamps();

    for (const result of results) {
      Metrics.addToCounter(Metric.MARKETPLACE_OPERATION_COUNT, 1, {
        operation: 'update',
        status: result.success ? 'success' : 'failure',
        reason: result.success ? undefined : getFailureReason(result),
      });
    }

    // The fetch restamps the registration, so the next sync would find it
    // fresh and leave its external plugins' upstreams unasked until the next
    // due refresh. The plugin pass runs now against what was just fetched.
    const acquired = new Map<string, MarketplaceEntry>();
    for (const result of results) {
      if (!result.success || !result.name) continue;
      const registration = await registry.getMarketplaceRegistration(
        result.name
      );
      if (registration) acquired.set(registration.name, registration.entry);
    }
    if (acquired.size > 0) {
      await this.autoUpdateInstalledPlugins(
        policy,
        new Set(),
        await this.createMarketplaceRefreshPass(policy, acquired, {
          onlyAcquired: true,
        })
      );
    }

    return results;
  }

  async setMarketplaceAutoUpdate(
    name: string,
    enabled: boolean
  ): Promise<MarketplaceOperationResult> {
    const registry = this.getUserPluginRegistry();
    const service = new MarketplaceService(registry, undefined);
    return service.setAutoUpdate(name, enabled);
  }

  async autoUpdateMarketplaces(refresh: MarketplaceRefresher): Promise<void> {
    const registry = this.getUserPluginRegistry();

    let active: MarketplaceRegistration[];
    try {
      active = this.filterActiveMarketplaces(
        await registry.listMarketplaces(),
        await this.getConfiguredMarketplacesBestEffort()
      );
    } catch (error) {
      logException(
        error,
        '[PluginMarketplaceManager] Failed to get marketplaces for auto-update'
      );
      return;
    }

    // The service decides again under its lock; this pass only avoids
    // queueing on that lock for marketplaces already known to be fresh.
    const marketplacesToUpdate = active.filter(({ entry }) =>
      isMarketplaceAutoUpdateDue(entry)
    );
    if (marketplacesToUpdate.length === 0) return;

    logInfo('[PluginMarketplaceManager] Auto-updating marketplaces', {
      count: marketplacesToUpdate.length,
      // Entries left alone by auto-update settings or the freshness window.
      skippedCount: active.length - marketplacesToUpdate.length,
    });

    for (const { name, entry } of marketplacesToUpdate) {
      try {
        const result = await refresh(name, { automatic: true });
        if ('error' in result) {
          logWarn(
            '[PluginMarketplaceManager] Failed to auto-update marketplace',
            {
              type: entry.source.source,
              reason: getFailureReason(result),
            }
          );
        }
      } catch (error) {
        logException(
          error,
          '[PluginMarketplaceManager] Error auto-updating marketplace',
          { type: entry.source.source }
        );
      }
    }
  }

  /**
   * Returns whether every forced (rebind-driven) refresh completed. Incomplete
   * forced work is reported instead of thrown so the missing marketplace and
   * plugin repair passes still run; the caller withholds the sync stamp to
   * keep the refresh pending for the next sync.
   */
  async autoUpdateInstalledPlugins(
    policy: OrgPolicy,
    forceMarketplaces: ReadonlySet<string>,
    refreshMarketplace: MarketplaceRefresher
  ): Promise<{ forcedRefreshComplete: boolean }> {
    const shouldForceUpdate = (marketplaceName: string): boolean =>
      [...forceMarketplaces].some((name) =>
        areMarketplaceNamesEquivalent(name, marketplaceName)
      );
    const forcedEntriesById = new Map<string, InstalledPluginEntry[]>();
    const installedPluginsById = new Map(
      (await this.listInstalledPlugins()).map((plugin) => [plugin.id, plugin])
    );
    if (forceMarketplaces.size > 0) {
      for (const { id, entry } of await this.listAllInstalledPlugins()) {
        const marketplaceName = parsePluginId(id)?.marketplace;
        if (
          marketplaceName === undefined ||
          !shouldForceUpdate(marketplaceName)
        ) {
          continue;
        }
        const entries = forcedEntriesById.get(id) ?? [];
        entries.push(entry);
        forcedEntriesById.set(id, entries);
      }
      for (const [id, entries] of forcedEntriesById) {
        const [entry] = entries;
        if (entry !== undefined) installedPluginsById.set(id, { id, entry });
      }
    }
    const installedPlugins = [...installedPluginsById.values()];
    if (installedPlugins.length === 0) return { forcedRefreshComplete: true };

    const userRegistry = this.getUserPluginRegistry();
    let installer: PluginInstaller | undefined;
    const getInstaller = async (): Promise<PluginInstaller> => {
      installer ??= await this.getPluginInstaller(policy);
      return installer;
    };
    const configured = await this.getConfiguredMarketplacesBestEffort();
    const marketplaceByName = new Map<string, MarketplaceEntry | null>();
    const revalidatedMarketplaces = new Set<string>();
    const pluginsToUpdate: Array<{
      id: string;
      marketplaceName: string;
      source: MarketplaceSource;
      entry: InstalledPluginEntry;
      currentVersion: string;
      forced: boolean;
    }> = [];
    let forcedRefreshIncomplete = false;
    let unlistedCount = 0;
    // Indexed once per pass, after that marketplace's refresh.
    const manifestByMarketplace = new Map<
      string,
      MarketplaceManifestIndex | null
    >();

    for (const { id, entry } of installedPlugins) {
      try {
        const parsed = parsePluginId(id);
        if (!parsed) continue;

        const marketplaceName = parsed.marketplace;
        const forceUpdate = shouldForceUpdate(marketplaceName);
        if (!marketplaceByName.has(marketplaceName)) {
          marketplaceByName.set(
            marketplaceName,
            await userRegistry.getMarketplace(marketplaceName)
          );
        }
        const marketplace = marketplaceByName.get(marketplaceName);
        if (!marketplace) {
          forcedRefreshIncomplete ||= forceUpdate;
          continue;
        }
        const expected = configured
          ? getConfiguredMarketplaceByName(configured, marketplaceName)
          : undefined;
        if (
          expected &&
          !areMarketplaceSourcesEqual(expected.source, marketplace.source)
        ) {
          forcedRefreshIncomplete ||= forceUpdate;
          continue;
        }

        if (!forceUpdate && marketplace.autoUpdate === false) continue;

        // Staleness is judged against the pass's snapshot, the one the
        // installer publishes from; the registry checkout may be older.
        const refreshed = await refreshMarketplace(marketplaceName, {
          automatic: !forceUpdate,
        });
        // Null when the refresh failed or the checkout has no commit.
        // Installed plugins record the short commit.
        let currentVersion =
          'error' in refreshed
            ? null
            : (refreshed.version?.slice(0, 12) ?? null);
        if (!forceUpdate) {
          // A local folder has no commit, yet its external plugins still
          // compare their upstream; a git checkout without one cannot publish.
          if (
            'error' in refreshed ||
            (refreshed.version === null &&
              marketplace.source.source !== 'local')
          )
            continue;
          const registration =
            await userRegistry.getMarketplaceRegistration(marketplaceName);
          // Keyed by the registration's own name so plugin IDs that spell the
          // marketplace differently share one index.
          const manifestKey = registration?.name ?? marketplaceName;
          if (!manifestByMarketplace.has(manifestKey)) {
            manifestByMarketplace.set(
              manifestKey,
              await indexMarketplaceManifest(
                new MarketplaceService(userRegistry, undefined),
                registration
              )
            );
          }
          const manifest = manifestByMarketplace.get(manifestKey);
          const listing = manifest?.plugins.get(parsed.pluginName);
          // Either verdict below holds only against this pass's snapshot;
          // another process may have moved the checkout since, so a complete
          // stamp waits. Asked once per marketplace.
          const revalidateSnapshot = async () => {
            if (revalidatedMarketplaces.has(marketplaceName)) return;
            revalidatedMarketplaces.add(marketplaceName);
            this.shouldDeferSyncStamp ||= !(await isRefreshLive(
              userRegistry,
              marketplaceName,
              marketplace.source,
              refreshed
            ));
          };
          // The marketplace moved on without this plugin, so the installer
          // has nothing to publish and would fail the same way every pass.
          // The installed copy stays as it is.
          if (manifest && !listing) {
            unlistedCount++;
            await revalidateSnapshot();
            continue;
          }
          const pluginSource = listing?.source;
          // Only an external plugin has an upstream of its own to compare, and
          // only a pass that fetched the marketplace asks it; one that found
          // the marketplace fresh leaves an installed commit where it is.
          const upstreamVersion =
            manifest && typeof pluginSource === 'object'
              ? refreshed.fetched
                ? await (
                    await getInstaller()
                  ).readUpstreamVersion(
                    manifest.marketplace,
                    pluginSource,
                    refreshed.version
                  )
                : entry.externalCommit === undefined
                  ? undefined
                  : entry.version
              : undefined;
          if (upstreamVersion !== undefined) currentVersion = upstreamVersion;
          if (!currentVersion) continue;
          if (
            currentVersion === entry.version &&
            !(await needsExternalReclone(
              entry,
              manifest,
              parsed.pluginName,
              policy.allowlist
            ))
          ) {
            await revalidateSnapshot();
            continue;
          }
        }

        pluginsToUpdate.push({
          id,
          marketplaceName,
          source: marketplace.source,
          entry,
          currentVersion: currentVersion ?? entry.version,
          forced: forceUpdate,
        });
      } catch (error) {
        const marketplaceName = parsePluginId(id)?.marketplace;
        forcedRefreshIncomplete ||=
          marketplaceName !== undefined && shouldForceUpdate(marketplaceName);
        logException(
          error,
          '[PluginMarketplaceManager] Error checking plugin version'
        );
      }
    }

    if (unlistedCount > 0) {
      logInfo(
        '[PluginMarketplaceManager] Skipped auto-update of plugins their marketplace no longer lists',
        { count: unlistedCount }
      );
    }
    if (pluginsToUpdate.length === 0) {
      return { forcedRefreshComplete: !forcedRefreshIncomplete };
    }

    logInfo('[PluginMarketplaceManager] Auto-updating installed plugins', {
      count: pluginsToUpdate.length,
    });

    const updater = await getInstaller();
    for (const {
      id,
      marketplaceName,
      source,
      entry,
      currentVersion,
      forced,
    } of pluginsToUpdate) {
      try {
        // A plugin id is `<plugin>@<marketplace>`, so logging one names the
        // organization exactly as the marketplace name does. Same below.
        logInfo('[PluginMarketplaceManager] Auto-updating plugin', {
          state: entry.version,
          version: currentVersion,
        });

        // A forced rebind skips the auto-update freshness window; the pass
        // still fetches each marketplace at most once.
        const { result, refreshed } = await this.updateFromRefresh(
          updater,
          refreshMarketplace,
          id,
          entry.scope,
          {
            automatic: !forced,
            // Another directory's sync can rebind the name after the version check.
            expectedSource: source,
            shouldRepointSiblingScopes: forced,
          }
        );
        if (!result.success) {
          forcedRefreshIncomplete ||= forced;
          if (refreshed)
            this.shouldDeferSyncStamp ||= !(await isRefreshLive(
              userRegistry,
              marketplaceName,
              source,
              refreshed
            ));
          logWarn('[PluginMarketplaceManager] Failed to auto-update plugin', {
            state: entry.scope,
            reason: getFailureReason(result),
          });
        }
      } catch (error) {
        forcedRefreshIncomplete ||= forced;
        logException(
          error,
          '[PluginMarketplaceManager] Error auto-updating plugin',
          { state: entry.scope }
        );
      }
    }

    this.settingsProvider.refresh({ scope: 'local' });
    if (forcedRefreshIncomplete) {
      logWarn(
        '[PluginMarketplaceManager] Forced plugin refresh left pending work after rebinding'
      );
    }
    return { forcedRefreshComplete: !forcedRefreshIncomplete };
  }

  /**
   * Uninstall org-scoped installs for plugins the org no longer distributes.
   * Skips when the org level carries no `enabledPlugins` map: org-settings
   * load failures collapse to `{}` (indistinguishable from an unmanaged org),
   * and retracting on that signal would mass-uninstall org plugins during a
   * transient outage. A present-but-empty map is authoritative.
   */
  async autoUninstallRetractedOrgPlugins(policy: OrgPolicy): Promise<void> {
    let retracted: Array<{ pluginId: string; keepUserEnablement: boolean }>;
    try {
      const orgSettings = await this.settingsProvider.getLevelSettings(
        SettingsLevel.Org
      );
      if (orgSettings.general?.enabledPlugins === undefined) return;

      // Derive the keep-set from the same load the guard validated: a second
      // org fetch could race a refresh() and collapse to {} without throwing,
      // turning a transient outage into a mass retraction.
      const orgEnabledIds = getEnabledPluginIds(orgSettings);
      const installedPlugins =
        await this.getUserPluginRegistry().loadInstalledPlugins();

      retracted = Object.entries(installedPlugins.plugins)
        .filter(
          ([pluginId, entries]) =>
            !orgEnabledIds.has(pluginId) &&
            entries.some((entry) => entry.scope === SettingsLevel.Org)
        )
        .map(([pluginId, entries]) => ({
          pluginId,
          // Registry-entry heuristic only: org auto-install writes the same
          // user-level enabledPlugins key a user would, so a user-authored
          // enablement with no user-scope install entry is indistinguishable
          // and gets deleted. Intended cost of the FAC-20985 resurrection
          // cleanup; keying off settings rows instead would resurrect every
          // retracted plugin at user scope on the next sync.
          keepUserEnablement: entries.some(
            (entry) => entry.scope === SettingsLevel.User
          ),
        }));
    } catch (error) {
      logException(
        error,
        '[PluginMarketplaceManager] Failed to compute org plugin retractions'
      );
      return;
    }

    if (retracted.length === 0) return;

    const installer = await this.getPluginInstaller(policy);
    let removedAny = false;

    for (const { pluginId, keepUserEnablement } of retracted) {
      let status: 'success' | 'failure' = 'failure';
      try {
        // The uninstall's enabledPlugins write targets the User level (the
        // same mapping org auto-install used), which would clobber a
        // coexisting user-scope install's own enablement; suppress it then.
        const success = await installer.uninstall(pluginId, SettingsLevel.Org, {
          updateEnabledPlugins: !keepUserEnablement,
        });
        status = success ? 'success' : 'failure';
        if (success) {
          removedAny = true;
          logInfo(
            '[PluginMarketplaceManager] Uninstalled org-retracted plugin'
          );
        } else {
          logWarn(
            '[PluginMarketplaceManager] Failed to uninstall org-retracted plugin'
          );
        }
      } catch (error) {
        logException(
          error,
          '[PluginMarketplaceManager] Error uninstalling org-retracted plugin'
        );
      } finally {
        Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
          operation: 'uninstall',
          status,
          settingsScope: SettingsLevel.Org,
          installType: 'auto',
        });
      }
    }

    if (removedAny) {
      this.settingsProvider.refresh({ scope: 'local' });
    }
  }

  async syncConfiguredPlugins(): Promise<{ forcedRefreshComplete: boolean }> {
    const startTime = performance.now();
    let status: 'success' | 'failure' = 'success';
    try {
      // Retractions and installs would both act on a guessed org policy. An
      // incomplete result withholds the sync stamp, so the next sync retries.
      const policy = await this.readOrgPolicy();
      if (policy.error) {
        status = 'failure';
        this.lastSyncComplete = !(await this.hasOwedSourceRepair());
        return { forcedRefreshComplete: false };
      }
      await this.autoUninstallRetractedOrgPlugins(policy);
      const local = await this.reconcileRelativeLocalMarketplaces(policy);
      const moved = await this.reconcileMovedRemoteMarketplaces(policy);
      const marketplacesNeedingRefresh = new Set([
        ...local.marketplacesNeedingRefresh,
        ...moved.marketplacesNeedingRefresh,
      ]);
      const didRebindAllMarketplaces =
        local.didRebindAllMarketplaces && moved.didRebindAllMarketplaces;
      const refreshMarketplace = await this.createMarketplaceRefreshPass(
        policy,
        moved.acquired
      );
      await this.autoUpdateMarketplaces(refreshMarketplace);
      const { forcedRefreshComplete: didRefreshAllPlugins } =
        await this.autoUpdateInstalledPlugins(
          policy,
          marketplacesNeedingRefresh,
          refreshMarketplace
        );
      await this.autoInstallMissingMarketplaces(policy);
      await this.autoInstallMissingPlugins(policy, refreshMarketplace);
      const forcedRefreshComplete =
        didRebindAllMarketplaces && didRefreshAllPlugins;
      this.lastSyncComplete = forcedRefreshComplete;
      if (!forcedRefreshComplete) status = 'failure';
      return { forcedRefreshComplete };
    } catch (error) {
      status = 'failure';
      throw error;
    } finally {
      Metrics.recordHistogram(
        Metric.PLUGIN_CONFIGURED_SYNC_LATENCY_MS,
        performance.now() - startTime,
        { status }
      );
    }
  }

  private async reconcileRelativeLocalMarketplaces(policy: OrgPolicy): Promise<{
    marketplacesNeedingRefresh: Set<string>;
    didRebindAllMarketplaces: boolean;
  }> {
    const configured = await this.getResolvedMarketplaceConfiguration();
    const marketplacesNeedingRefresh = new Set<string>();
    let didRebindAllMarketplaces = true;
    if (
      ![...configured.marketplaces.values()].some(
        (marketplace) =>
          marketplace.scope === SettingsLevel.Project &&
          marketplace.source.source === 'local' &&
          !marketplace.hasStableSource
      )
    ) {
      return { marketplacesNeedingRefresh, didRebindAllMarketplaces };
    }

    const registry = this.getUserPluginRegistry();
    const registered = await registry.listMarketplaces();
    const service = new MarketplaceService(registry, policy.allowlist);

    for (const [name, marketplace] of configured.marketplaces) {
      if (
        marketplace.scope !== SettingsLevel.Project ||
        marketplace.source.source !== 'local' ||
        marketplace.hasStableSource
      ) {
        continue;
      }
      const registration = registered.find(({ name: registeredName }) =>
        areMarketplaceNamesEquivalent(registeredName, name)
      );
      if (
        !registration ||
        registration.entry.source.source !== 'local' ||
        areMarketplaceSourcesEqual(
          registration.entry.source,
          marketplace.source
        )
      ) {
        continue;
      }

      const result = await service.rebindLocalMarketplace(
        name,
        marketplace.source
      );
      if (result.success) {
        marketplacesNeedingRefresh.add(result.name ?? name);
        this.clearFailedMarketplaceInstall(name);
        logInfo(
          '[PluginMarketplaceManager] Rebound relative local marketplace',
          { state: marketplace.scope }
        );
        continue;
      }

      // One broken declaration must not abort the sync for every other
      // marketplace and plugin; record it and keep reconciling, matching the
      // per-item discipline of the install passes below.
      logWarn(
        '[PluginMarketplaceManager] Configured relative local marketplace could not be rebound',
        {
          reason: getFailureReason(result),
          state: marketplace.scope,
        }
      );
      didRebindAllMarketplaces = false;
      this.addFailedMarketplaceInstall({
        name,
        source: marketplace.source,
        scope: marketplace.scope,
        error: result.error ?? 'Could not rebind marketplace.',
        timestamp: new Date().toISOString(),
      });
    }

    const currentRegistrationsPromise =
      marketplacesNeedingRefresh.size > 0
        ? registry.listMarketplaces()
        : Promise.resolve(registered);
    const [currentRegistrations, installed] = await Promise.all([
      currentRegistrationsPromise,
      registry.loadInstalledPlugins(),
    ]);
    for (const [name, marketplace] of configured.marketplaces) {
      if (
        marketplace.scope !== SettingsLevel.Project ||
        marketplace.source.source !== 'local' ||
        marketplace.hasStableSource
      ) {
        continue;
      }
      const registration = currentRegistrations.find(
        ({ name: registeredName, entry }) =>
          entry.source.source === 'local' &&
          areMarketplaceNamesEquivalent(registeredName, name) &&
          areMarketplaceSourcesEqual(entry.source, marketplace.source)
      );
      if (!registration) continue;

      if (
        await this.hasInstallsFromAnotherSource(
          service,
          registration,
          installed
        )
      ) {
        marketplacesNeedingRefresh.add(registration.name);
      }
    }

    return { marketplacesNeedingRefresh, didRebindAllMarketplaces };
  }

  /**
   * Whether a plugin installed from `registration` was installed from a
   * different source than the one now registered, so it must refresh from the
   * current checkout. Entries absent from the checkout are ignored or they
   * force every sync to refresh; an unreadable manifest keeps every entry
   * eligible. `ignoreUnhashed` skips pre-provenance entries, which carry no
   * source to compare.
   */
  private async hasInstallsFromAnotherSource(
    service: MarketplaceService,
    registration: MarketplaceRegistration,
    installed: Awaited<ReturnType<PluginRegistry['loadInstalledPlugins']>>,
    { ignoreUnhashed = false }: { ignoreUnhashed?: boolean } = {}
  ): Promise<boolean> {
    const expectedSourceHash = getMarketplaceSourceIdentityHash(
      registration.entry.source
    );
    const manifest = await service.getMarketplaceManifest(registration.name);
    const publishedPlugins = manifest
      ? new Set(manifest.plugins.map((plugin) => plugin.name))
      : null;
    return Object.entries(installed.plugins).some(([pluginId, entries]) => {
      const parsed = parsePluginId(pluginId);
      if (
        !parsed ||
        !areMarketplaceNamesEquivalent(parsed.marketplace, registration.name)
      ) {
        return false;
      }
      if (
        publishedPlugins !== null &&
        !publishedPlugins.has(parsed.pluginName)
      ) {
        return false;
      }
      return entries.some(
        (entry) =>
          !(ignoreUnhashed && entry.marketplaceSourceHash === undefined) &&
          entry.marketplaceSourceHash !== expectedSourceHash
      );
    });
  }

  /**
   * Whether a sync owes a source repair the reconcilers would make: a declared
   * relative local or org/user remote marketplace registered from another
   * source, or with installs hashed to a source other than the registered
   * one. Installed plugins wait for that repair. Unreadable state counts as
   * owed.
   */
  private async hasOwedSourceRepair(): Promise<boolean> {
    try {
      const { configured, global } = await this.getMarketplaceDeclarations();
      const registry = this.getUserPluginRegistry();
      const [registered, installed] = await Promise.all([
        registry.listMarketplaces(),
        registry.loadInstalledPlugins(),
      ]);
      const service = new MarketplaceService(registry, undefined);
      for (const [name, marketplace] of configured) {
        const { source } = marketplace;
        const isLocal = source.source === 'local';
        const repairable = isLocal
          ? marketplace.scope === SettingsLevel.Project &&
            !marketplace.hasStableSource
          : isDeclaredSource(global, name, source);
        const registration = registered.find(({ name: registeredName }) =>
          areMarketplaceNamesEquivalent(registeredName, name)
        );
        if (
          !repairable ||
          !registration ||
          (registration.entry.source.source === 'local') !== isLocal
        ) {
          continue;
        }
        if (
          !areMarketplaceSourcesEqual(registration.entry.source, source) ||
          (await this.hasInstallsFromAnotherSource(
            service,
            registration,
            installed,
            { ignoreUnhashed: !isLocal }
          ))
        ) {
          return true;
        }
      }
      return false;
    } catch (error) {
      logException(
        toClassifiedError(error, 'Reading marketplace state failed'),
        '[PluginMarketplaceManager] Could not check owed marketplace repairs'
      );
      return true;
    }
  }

  /**
   * Moves registered remote marketplaces whose org or user declaration now
   * names another remote source (the repository moved), keeping the name and
   * registration options, and refreshes plugins installed from the old
   * source. Only a source org or user settings chose can redirect a remote
   * registration, so a cloned repository cannot swap a marketplace for
   * another host; that mismatch is recorded as a failed marketplace naming
   * both sources.
   */
  private async reconcileMovedRemoteMarketplaces(policy: OrgPolicy): Promise<{
    marketplacesNeedingRefresh: Set<string>;
    didRebindAllMarketplaces: boolean;
    acquired: Map<string, MarketplaceEntry>;
  }> {
    const marketplacesNeedingRefresh = new Set<string>();
    const acquired = new Map<string, MarketplaceEntry>();
    let didRebindAllMarketplaces = true;
    const { configured, global } = await this.getMarketplaceDeclarations();
    const remoteDeclarations = [...configured].filter(
      ([, marketplace]) => marketplace.source.source !== 'local'
    );
    if (remoteDeclarations.length === 0) {
      return { marketplacesNeedingRefresh, didRebindAllMarketplaces, acquired };
    }

    const registry = this.getUserPluginRegistry();
    const registered = await registry.listMarketplaces();
    const service = new MarketplaceService(registry, policy.allowlist);

    for (const [name, marketplace] of remoteDeclarations) {
      const { source, scope } = marketplace;
      const registration = registered.find(({ name: registeredName }) =>
        areMarketplaceNamesEquivalent(registeredName, name)
      );
      if (!registration || registration.entry.source.source === 'local') {
        continue;
      }
      if (areMarketplaceSourcesEqual(registration.entry.source, source)) {
        this.clearFailedMarketplaceInstall(name);
        continue;
      }

      if (!isDeclaredSource(global, name, source)) {
        this.addFailedMarketplaceInstall({
          name,
          source,
          scope,
          error: `Project settings name ${formatMarketplaceSourceForDisplay(source)}, but "${registration.name}" is registered from ${formatMarketplaceSourceForDisplay(registration.entry.source)}. Project settings cannot move a registered marketplace. To switch, run \`droid plugin marketplace remove ${registration.name}\` outside this project.`,
          timestamp: new Date().toISOString(),
          reason: PluginFailureReason.SourceMismatch,
        });
        continue;
      }

      const result = await service
        .rebindRemoteMarketplace(registration.name, source)
        .catch((error: unknown): MarketplaceOperationResult => {
          logException(
            toClassifiedError(error, 'Moving a marketplace failed'),
            '[PluginMarketplaceManager] Error moving marketplace',
            { type: source.source, state: scope }
          );
          return {
            success: false,
            error: 'Could not move marketplace. Please try again.',
          };
        });
      if (result.success) {
        const reboundName = result.name ?? registration.name;
        marketplacesNeedingRefresh.add(reboundName);
        const rebound = await registry.getMarketplaceRegistration(reboundName);
        if (rebound) acquired.set(rebound.name, rebound.entry);
        this.clearFailedMarketplaceInstall(name);
        logInfo('[PluginMarketplaceManager] Rebound moved marketplace', {
          type: source.source,
          state: scope,
        });
        continue;
      }

      const reason = getFailureReason(result);
      logWarn(
        '[PluginMarketplaceManager] Moved marketplace could not be rebound',
        { type: source.source, state: scope, reason }
      );
      didRebindAllMarketplaces = false;
      this.addFailedMarketplaceInstall({
        name,
        source,
        scope,
        error: result.error ?? 'Could not move marketplace.',
        timestamp: new Date().toISOString(),
        reason,
      });
    }

    // A rebind whose plugin refresh did not finish leaves entries hashed with
    // the replaced source; refresh them on a later sync too.
    const [currentRegistrations, installed] = await Promise.all([
      marketplacesNeedingRefresh.size > 0
        ? registry.listMarketplaces()
        : Promise.resolve(registered),
      registry.loadInstalledPlugins(),
    ]);
    for (const [name, marketplace] of remoteDeclarations) {
      if (!isDeclaredSource(global, name, marketplace.source)) continue;
      const registration = currentRegistrations.find(
        ({ name: registeredName, entry }) =>
          areMarketplaceNamesEquivalent(registeredName, name) &&
          areMarketplaceSourcesEqual(entry.source, marketplace.source)
      );
      if (
        registration &&
        !marketplacesNeedingRefresh.has(registration.name) &&
        (await this.hasInstallsFromAnotherSource(
          service,
          registration,
          installed,
          { ignoreUnhashed: true }
        ))
      ) {
        marketplacesNeedingRefresh.add(registration.name);
      }
    }

    return { marketplacesNeedingRefresh, didRebindAllMarketplaces, acquired };
  }

  private async loadMarketplaceCatalog(
    configured?: ReadonlyMap<string, ConfiguredMarketplace> | null
  ): Promise<MarketplaceCatalogEntry[]> {
    const registry = this.getUserPluginRegistry();
    const service = new MarketplaceService(registry, undefined);
    const marketplaces = this.filterActiveMarketplaces(
      await registry.listMarketplaces(),
      configured === undefined
        ? await this.getConfiguredMarketplacesBestEffort()
        : configured
    );

    return Promise.all(
      marketplaces.map(async ({ name, entry }) => {
        const manifest = await service.getMarketplaceManifest(name);
        const displayName = manifest?.name.trim();
        return {
          marketplace: {
            name,
            ...(displayName ? { displayName } : {}),
            entry,
            pluginCount: manifest?.plugins.length ?? 0,
          },
          plugins:
            manifest?.plugins.map((plugin) => ({
              name: plugin.name,
              marketplace: name,
              description: plugin.description,
              category: plugin.category,
            })) ?? [],
        };
      })
    );
  }

  async listMarketplaces(): Promise<MarketplaceListItem[]> {
    const configured = await this.getConfiguredMarketplacesBestEffort();
    const catalog = await this.loadMarketplaceCatalog(configured);

    return catalog.map(({ marketplace }) => {
      // A failed settings read leaves provenance unresolved, so removability is
      // left unreported instead of defaulting to removable.
      if (!configured) return marketplace;
      const scope = getConfiguredMarketplaceByName(
        configured,
        marketplace.name
      )?.scope;
      return scope === SettingsLevel.Org || scope === SettingsLevel.Project
        ? { ...marketplace, provisionedBy: scope, removable: false }
        : { ...marketplace, removable: true };
    });
  }

  // Undefined allowlist is allow all and empty allowlist is deny all.
  async isMarketplaceAllowed(source: MarketplaceSource): Promise<boolean> {
    const registry = this.getUserPluginRegistry();
    const { allowlist } = await this.readOrgPolicy();
    const service = new MarketplaceService(registry, allowlist);
    return service.isMarketplaceAllowed(source);
  }

  async installPlugin(
    marketplaceName: string,
    pluginName: string,
    scope: SettingsLevel = SettingsLevel.User
  ): Promise<PluginInstallResult> {
    return this.installPluginUnderPolicy({
      marketplaceName,
      pluginName,
      scope,
      installType: 'manual',
      policy: await this.readOrgPolicy(),
    });
  }

  private async installPluginUnderPolicy({
    marketplaceName,
    pluginName,
    scope,
    installType,
    policy,
  }: {
    marketplaceName: string;
    pluginName: string;
    scope: SettingsLevel;
    installType: 'manual' | 'auto';
    policy: OrgPolicy;
  }): Promise<PluginInstallResult> {
    const startTime = performance.now();
    let status: 'success' | 'failure' = 'failure';

    try {
      const userRegistry = this.getUserPluginRegistry();
      const marketplace = await userRegistry.getMarketplace(marketplaceName);

      if (!marketplace) {
        const error = await userRegistry.getMarketplaceNotFoundError(
          marketplaceName,
          pluginName
        );
        Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
          operation: 'install',
          status: 'failure',
          reason: PluginFailureReason.MarketplaceNotFound,
          settingsScope: scope,
          installType,
        });
        return { success: false, error };
      }

      const configured = await this.getConfiguredMarketplaces();
      const expected = getConfiguredMarketplaceByName(
        configured,
        marketplaceName
      );
      if (
        expected &&
        !areMarketplaceSourcesEqual(expected.source, marketplace.source)
      ) {
        const error = `Marketplace "${marketplaceName}" does not match its configured source`;
        Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
          operation: 'install',
          status: 'failure',
          reason: PluginFailureReason.SourceMismatch,
          settingsScope: scope,
          installType,
        });
        return { success: false, error };
      }

      if (
        policy.error ||
        !isMarketplaceSourceAllowed(policy.allowlist, marketplace.source)
      ) {
        Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
          operation: 'install',
          status: 'failure',
          reason: policy.error
            ? PluginFailureReason.SettingsUnavailable
            : PluginFailureReason.OrgPolicyDenied,
          settingsScope: scope,
          installType,
        });
        return {
          success: false,
          error:
            policy.error ??
            `Installing plugins from "${marketplaceName}" is not allowed by organization policy`,
        };
      }

      // Under a strict plugin policy, a below-policy install of a plugin the
      // policy has not enabled would clone code that can never activate.
      // Auto-install already resolves scopes through the policy, so only
      // manual installs pay the enablement fetch and can be rejected here.
      // The kill-switch check comes first so that with enforcement off the
      // install path adds no settings read beyond the pre-existing
      // configured-marketplaces check; with it on, an unresolvable hierarchy
      // fails closed rather than installing blind.
      // Matching by parsed ID tolerates marketplace-name alias spellings the
      // way enablement resolution does.
      if (installType === 'manual') {
        const denial = await this.manualInstallDenial({
          marketplaceName,
          pluginName,
          scope,
        });
        if (denial) {
          Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
            operation: 'install',
            status: 'failure',
            reason: denial.reason,
            settingsScope: scope,
            installType,
          });
          return { success: false, error: denial.message };
        }
      }

      const installer = await this.getPluginInstaller(policy);
      // An automatic install acts on enablement already authored and has none
      // to add. Asking for the enable write would put `true` into a settings
      // file that does not hold it, such as one another process has since
      // edited.
      const result = await installer.install(
        marketplaceName,
        pluginName,
        scope,
        {
          expectedSource: marketplace.source,
          updateEnabledPlugins: installType === 'manual',
        }
      );

      status = result.success ? 'success' : 'failure';
      Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
        operation: 'install',
        status,
        reason: result.success ? undefined : getFailureReason(result),
        settingsScope: scope,
        installType,
      });

      if (result.success) {
        this.settingsProvider.refresh({ scope: 'local' });
      }

      return result;
    } finally {
      Metrics.recordHistogram(
        Metric.PLUGIN_INSTALL_LATENCY_MS,
        performance.now() - startTime,
        {
          installType,
          settingsScope: scope,
          status,
        }
      );
    }
  }

  private async manualInstallDenial({
    marketplaceName,
    pluginName,
    scope,
  }: {
    marketplaceName: string;
    pluginName: string;
    scope: SettingsLevel;
  }): Promise<{ reason: PluginFailureReason; message: string } | undefined> {
    if (!isStrictPluginEnforcementEnabled()) return undefined;
    let enablement: PluginEnablement;
    try {
      enablement = await this.getPluginEnablementByScope();
    } catch (cause) {
      logException(
        cause,
        'Failed to resolve plugin enablement before manual install'
      );
      return {
        reason: PluginFailureReason.SettingsUnavailable,
        message: SETTINGS_UNAVAILABLE_ERROR,
      };
    }
    const { strictPolicyLevel } = enablement;
    if (
      strictPolicyLevel === undefined ||
      !isScopeBelowPluginPolicy(scope, strictPolicyLevel)
    )
      return undefined;
    const allowed = [...resolvePluginEnablementDecisions(enablement)].some(
      ([id, decision]) => {
        const parsed = parsePluginId(id);
        return (
          decision.enabled &&
          parsed?.pluginName === pluginName &&
          areMarketplaceNamesEquivalent(parsed.marketplace, marketplaceName)
        );
      }
    );
    return allowed
      ? undefined
      : strictPolicyDenial(strictPolicyLevel, `Installing "${pluginName}"`);
  }

  /** Recheck policy for an immutable cloud plugin reference. */
  async assertPinnedPluginAllowed({
    reference: input,
    scope,
    guard,
  }: {
    reference: ConfigPluginReference;
    scope: SettingsLevel;
    guard: ConfigCommitGuard;
  }): Promise<void> {
    const parsedReference = ConfigPluginReferenceSchema.safeParse(input);
    if (!parsedReference.success)
      throw new MetaError('Invalid pinned plugin reference');
    const reference = parsedReference.data;
    const id = parsePluginId(reference.pluginId);
    if (!id) throw new MetaError('Invalid pinned plugin identity');
    await guard.beforeCommit();
    // Reading policy first waits out org hydration, so enablement below is
    // read from the same hydrated org level.
    const { allowlist: allowed, error } = await waitForCloudOperation(
      this.readOrgPolicy(),
      guard.signal
    );
    const denial = await waitForCloudOperation(
      this.manualInstallDenial({
        marketplaceName: id.marketplace,
        pluginName: id.pluginName,
        scope,
      }),
      guard.signal
    );
    if (denial && denial.reason !== PluginFailureReason.SettingsUnavailable)
      throw new ConfigSyncError(
        'Plugin policy does not allow this pinned plugin',
        ConfigSyncFailureReason.PolicyDenied
      );
    if (error || denial)
      throw new ConfigSyncError(
        'Plugin policy settings are unavailable; retry after settings load',
        ConfigSyncFailureReason.SettingsUnavailable
      );
    const decisions = resolvePluginEnablementDecisions(
      await waitForCloudOperation(
        this.getPluginEnablementByScope(),
        guard.signal
      )
    );
    const explicitlyDisabled = [...decisions].some(([pluginId, decision]) => {
      const parsed = parsePluginId(pluginId);
      return (
        !decision.enabled &&
        !isScopeBelowPluginPolicy(decision.scope, scope) &&
        parsed?.pluginName === id.pluginName &&
        areMarketplaceNamesEquivalent(parsed.marketplace, id.marketplace)
      );
    });
    if (explicitlyDisabled)
      throw new ConfigSyncError(
        'Plugin policy does not allow this pinned plugin',
        ConfigSyncFailureReason.PolicyDenied
      );
    const configured = getConfiguredMarketplaceByName(
      await waitForCloudOperation(
        this.getConfiguredMarketplaces(),
        guard.signal
      ),
      id.marketplace
    );
    if (reference.source.source === 'npm') {
      if (allowed !== undefined || configured)
        throw new MetaError(
          'A standalone npm reference cannot override configured marketplace policy'
        );
    } else {
      const pinnedSource = reference.source;
      if (
        configured &&
        !isPinnedMarketplaceWithinPolicy(pinnedSource, configured.source)
      )
        throw new MetaError(
          'Pinned marketplace does not match its configured source'
        );
      if (
        allowed &&
        !allowed.some((source) =>
          isMarketplaceSourceAllowedBy(source, pinnedSource)
        )
      )
        throw new MetaError(
          'Pinned marketplace is not allowed by organization policy'
        );
    }
    guard.assertCanCommit();
  }

  /** Materialize one immutable reference into isolated storage without editing global enablement. */
  async materializePinnedPlugin({
    reference: input,
    scope,
    directory,
    guard,
    allowDownload,
  }: {
    reference: ConfigPluginReference;
    scope: SettingsLevel;
    directory: string;
    guard: ConfigCommitGuard;
    allowDownload: boolean;
  }): Promise<InstalledPluginEntry> {
    const parsed = ConfigPluginReferenceSchema.safeParse(input);
    if (!parsed.success) throw new MetaError('Invalid pinned plugin reference');
    const reference = parsed.data;
    const id = parsePluginId(reference.pluginId);
    if (!id) throw new MetaError('Invalid pinned plugin identity');
    const checkPolicy = () =>
      this.assertPinnedPluginAllowed({ reference, scope, guard });
    await checkPolicy();
    const options = {
      signal: guard.signal,
      authorization: {
        prepare: checkPolicy,
        assertCurrent: guard.assertCanCommit,
      },
    };
    const registry = new PluginRegistry(SettingsLevel.User, directory);
    // `PluginInstaller.materialize` can return the installed record's files
    // or install into this registry's shared cache, so no uninstall or update
    // may run between that call and the publication. Its download runs inside
    // the hold.
    return await registry.withMarketplaceMutationLock(
      id.marketplace,
      async () => {
        const { allowlist } = await waitForCloudOperation(
          this.readOrgPolicy(),
          guard.signal
        );
        const configured = getConfiguredMarketplaceByName(
          await waitForCloudOperation(
            this.getConfiguredMarketplaces(),
            guard.signal
          ),
          id.marketplace
        );
        let artifact: Awaited<ReturnType<typeof PluginInstaller.materialize>>;
        try {
          artifact = await PluginInstaller.materialize({
            ...options,
            ...reference,
            scope,
            directory,
            allowDownload,
            configuredSource: configured?.source,
            strictMarketplaces: allowlist,
          });
        } catch (error) {
          if (
            error instanceof MetaError &&
            error.metadata?.reason === PluginFailureReason.OrgPolicyDenied
          )
            throw new ConfigSyncError(
              'Pinned plugin external source is not allowed by organization policy',
              ConfigSyncFailureReason.PluginUnavailable
            );
          throw error;
        }
        const locallyEnabled =
          (
            await waitForCloudOperation(
              this.getPluginEnablementByScope(),
              guard.signal
            )
          ).byScope
            .get(scope)
            ?.get(reference.pluginId) === true;
        return await registry.updateInstalledPlugin(
          reference.pluginId,
          scope,
          (previous) =>
            withPluginAccess(
              { ...artifact, scope },
              pluginAccessAfterInstall({
                previous,
                origin: PluginInstallOrigin.CloudSync,
                locallyEnabled,
              })
            ),
          options
        );
      },
      guard.signal
    );
  }

  /** Materialization and registration preserve grants; enablement is a separate guarded settings write. */
  async installConfigurationPlugin(options: {
    reference: ConfigPluginReference;
    scope: SettingsLevel.User | SettingsLevel.Project;
    guard: ConfigCommitGuard;
  }): Promise<void> {
    if (options.reference.enabled)
      await this.materializePinnedPlugin({
        ...options,
        directory: this.paths.getPathsSync().userPath,
        allowDownload: true,
      });
    await options.guard.beforeCommit();
    options.guard.assertCanCommit();
  }

  /** Bind a reviewed plugin import to its local identity, installation, and guarded enablement write. */
  async applyConfigurationPlugin(options: {
    itemId: string;
    reference: ConfigPluginReference;
    scope: SettingsLevel.User | SettingsLevel.Project;
    guard: ConfigCommitGuard;
  }): Promise<void> {
    const { itemId, reference, scope, guard } = options;
    const paths = this.paths.getPathsSync();
    const root =
      scope === SettingsLevel.User ? paths.userPath : paths.projectPath;
    if (!root)
      throw new ConfigSyncError(
        'Plugin directory is unavailable',
        ConfigSyncFailureReason.InvalidInput
      );
    const location = {
      directory: root,
      bindingPath: `plugins/${createHash('sha256').update(reference.pluginId).digest('hex')}`,
    };
    const identity = new ConfigSyncIdentity();
    const existing = await identity.read(location, ConfigItemCategory.Plugin);
    if (existing && existing.itemId !== itemId)
      throw new ConfigSyncError(
        'Another configuration owns this plugin',
        ConfigSyncFailureReason.LocalChanged
      );
    await identity.relink({
      location,
      identity: { itemId, category: ConfigItemCategory.Plugin },
      expected: existing,
      guard,
    });
    await this.installConfigurationPlugin({ reference, scope, guard });
    const { write } = await this.settingsProvider.mutateLevelSettingsJsonRaw(
      scope,
      (raw) => {
        const parsed = GeneralSettingsSchema.shape.enabledPlugins.safeParse(
          raw.enabledPlugins
        );
        if (!parsed.success)
          throw new ConfigSyncError(
            'Plugin enablement settings are invalid',
            ConfigSyncFailureReason.InvalidRecord
          );
        const enabled = parsed.data ?? {};
        return {
          patch:
            enabled[reference.pluginId] === reference.enabled
              ? {}
              : {
                  enabledPlugins: {
                    ...enabled,
                    [reference.pluginId]: reference.enabled,
                  },
                },
          result: undefined,
          beforeCommit: guard.beforeCommit,
          commitCheck: () => {
            guard.assertCanCommit();
            return true;
          },
        };
      }
    );
    if (write.kind === 'rejected')
      throw new ConfigSyncError(
        'Plugin settings changed before committing',
        ConfigSyncFailureReason.LocalChanged
      );
  }

  async uninstallPlugin(
    pluginId: string,
    scope: SettingsLevel
  ): Promise<boolean> {
    // Uninstall never consults the allowlist, so it skips the org policy read
    // and its hydration wait.
    const installer = await this.getPluginInstaller({ allowlist: [] });
    const success = await installer.uninstall(pluginId, scope);

    Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
      operation: 'uninstall',
      status: success ? 'success' : 'failure',
      settingsScope: scope,
      installType: 'manual',
    });

    if (success) {
      this.settingsProvider.refresh({ scope: 'local' });
    }

    return success;
  }

  async setPluginEnabled(
    pluginId: string,
    scope: SettingsLevel,
    enabled: boolean
  ): Promise<{ success: boolean; error?: string }> {
    const fail = (
      error: string,
      settingsScope: SettingsLevel | 'unknown',
      reason: PluginFailureReason
    ): { success: false; error: string } => {
      Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
        operation: enabled ? 'enable' : 'disable',
        status: 'failure',
        reason,
        settingsScope,
        installType: 'manual',
      });
      return { success: false, error };
    };

    let resolvedScope: SettingsLevel;
    let strictPolicyLevel: SettingsLevel | undefined;
    try {
      const enablement = await this.getPluginEnablementByScope();
      strictPolicyLevel = enablement.strictPolicyLevel;
      const decisions = resolvePluginEnablementDecisions(enablement);
      // Decision scopes are authored scopes, so gating and writing on them
      // can never land at the level a strict policy attributes disables to,
      // which would widen the allowlist the policy defines.
      resolvedScope = decisions.get(pluginId)?.scope ?? scope;
    } catch (cause) {
      logException(
        cause,
        'Failed to resolve plugin enablement before changing its state'
      );
      return fail(
        SETTINGS_UNAVAILABLE_ERROR,
        'unknown',
        PluginFailureReason.SettingsUnavailable
      );
    }

    if (resolvedScope === SettingsLevel.Org) {
      return fail(
        'This plugin is managed by your organization.',
        resolvedScope,
        PluginFailureReason.OrgPolicyDenied
      );
    }

    // The gate runs on the authored scope: the caller's scope when no entry
    // exists anywhere, else the scope that wrote the entry. Under a strict
    // policy an enable below the policy level could never activate, so it
    // fails closed instead of writing dead config. Disables still write: an
    // explicit `false` is harmless there.
    if (
      enabled &&
      strictPolicyLevel !== undefined &&
      isScopeBelowPluginPolicy(resolvedScope, strictPolicyLevel)
    ) {
      const denial = strictPolicyDenial(
        strictPolicyLevel,
        'Enabling this plugin'
      );
      return fail(denial.message, resolvedScope, denial.reason);
    }

    if (
      resolvedScope !== SettingsLevel.User &&
      resolvedScope !== SettingsLevel.Project
    ) {
      return fail(
        `Cannot change the enabled state of ${resolvedScope}-scoped plugins`,
        resolvedScope,
        PluginFailureReason.ScopeUnsupported
      );
    }

    if (
      resolvedScope === SettingsLevel.Project &&
      !this.hasProjectDirectory()
    ) {
      return fail(
        'No project directory in this session; project-scoped plugins can only be changed from inside a project.',
        resolvedScope,
        PluginFailureReason.NoProjectDirectory
      );
    }

    await this.writeEnabledPluginSetting(pluginId, enabled, resolvedScope);
    this.settingsProvider.refresh({ scope: 'local' });

    Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
      operation: enabled ? 'enable' : 'disable',
      status: 'success',
      settingsScope: resolvedScope,
      installType: 'manual',
    });

    return { success: true };
  }

  async updatePlugin(
    pluginId?: string,
    scope?: SettingsLevel
  ): Promise<PluginInstallResult[]> {
    const policy = await this.readOrgPolicy();
    if (policy.error) {
      Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
        operation: 'update',
        status: 'failure',
        reason: PluginFailureReason.SettingsUnavailable,
        settingsScope: scope ?? 'unknown',
        installType: 'manual',
      });
      return [{ success: false, pluginId, error: policy.error }];
    }
    const installer = await this.getPluginInstaller(policy);
    const refreshMarketplace = await this.createMarketplaceRefreshPass(policy);
    const results: PluginInstallResult[] = [];

    if (pluginId) {
      const { result } = await this.updateFromRefresh(
        installer,
        refreshMarketplace,
        pluginId,
        scope
      );
      Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
        operation: 'update',
        status: result.success ? 'success' : 'failure',
        reason: result.success ? undefined : getFailureReason(result),
        settingsScope: scope ?? 'unknown',
        installType: 'manual',
      });
      results.push(result);
    } else {
      const userPlugins = await this.listInstalledPluginStatuses(
        SettingsLevel.User
      );
      const projectPlugins = await this.listInstalledPluginStatuses(
        SettingsLevel.Project
      );

      const seen = new Set<string>();
      const uniquePlugins: Array<{ id: string; scope: SettingsLevel }> = [];

      for (const { id, entry, active, reason } of [
        ...userPlugins,
        ...projectPlugins,
      ]) {
        const key = `${id}:${entry.scope}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (active) {
          uniquePlugins.push({ id, scope: entry.scope });
        } else if (reason === 'unknown') {
          // Report the skip so update-all doesn't claim nothing is installed.
          results.push({
            success: false,
            pluginId: id,
            error: SETTINGS_UNAVAILABLE_ERROR,
          });
        }
      }

      const updateResults = await Promise.all(
        uniquePlugins.map(async ({ id, scope: pluginScope }) => {
          const { result } = await this.updateFromRefresh(
            installer,
            refreshMarketplace,
            id,
            pluginScope
          );
          Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
            operation: 'update',
            status: result.success ? 'success' : 'failure',
            reason: result.success ? undefined : getFailureReason(result),
            settingsScope: pluginScope,
            installType: 'manual',
          });
          return result;
        })
      );
      results.push(...updateResults);
    }

    this.settingsProvider.refresh({ scope: 'local' });
    return results;
  }

  async listInstalledPlugins(
    scope?: SettingsLevel
  ): Promise<Array<{ id: string; entry: InstalledPluginEntry }>> {
    const statuses = await this.listInstalledPluginStatuses(scope);
    return statuses
      .filter((plugin) => plugin.active)
      .map(({ id, entry }) => ({ id, entry }));
  }

  private async listAllInstalledPlugins(): Promise<
    Array<{ id: string; entry: InstalledPluginEntry }>
  > {
    const installed = await this.getUserPluginRegistry().loadInstalledPlugins();
    return Object.entries(installed.plugins).flatMap(([id, entries]) =>
      entries.map((entry) => ({ id, entry }))
    );
  }

  async listInstalledPluginStatuses(
    scope?: SettingsLevel
  ): Promise<InstalledPluginStatus[]> {
    return (await this.listInstalledPluginsWithLoadWarnings(scope)).plugins;
  }

  /**
   * Installed plugin statuses plus the load warnings this call collected.
   * Concurrent listings share this manager, so a caller that needs both must
   * take the warnings from here rather than from the shared field.
   */
  async listInstalledPluginsWithLoadWarnings(scope?: SettingsLevel): Promise<{
    plugins: InstalledPluginStatus[];
    loadWarnings: PluginLoadWarning[];
  }> {
    const loadWarnings = await this.refreshPluginLoadWarnings();
    const userRegistry = this.getUserPluginRegistry();
    const allPlugins = await userRegistry.loadInstalledPlugins();
    const enablementDecisions =
      await this.getPluginEnablementDecisionsBestEffort();
    if (enablementDecisions === null) this.shouldDeferSyncStamp = true;
    const hasProjectDirectory = this.hasProjectDirectory();

    const results: InstalledPluginStatus[] = [];
    for (const [id, entries] of Object.entries(allPlugins.plugins)) {
      for (const entry of entries) {
        if (scope && entry.scope !== scope) continue;
        // Without a project directory, project-scoped plugins have nothing to
        // apply to and their enabled state cannot be persisted, so they must
        // never surface as actionable (mirrors getProjectPluginRegistry()).
        if (!hasProjectDirectory && entry.scope === SettingsLevel.Project) {
          continue;
        }
        const decision = enablementDecisions?.get(id);
        // Unresolved enablement reads as inactive: `active` gates ordinary
        // auto-update and update-all, which must not touch a plugin that may
        // be disabled. Forced marketplace repair is the deliberate exception.
        const active = decision?.enabled === true;
        results.push({
          id,
          entry,
          active,
          // When resolution fails (null decisions), report managed as
          // undefined rather than false so the UI falls back to install-scope
          // detection and locks org rows the toggle would reject anyway.
          managed: enablementDecisions
            ? (decision?.policyAttributedScope ?? decision?.scope) ===
              SettingsLevel.Org
            : undefined,
          blockedByPolicyLevel: decision?.policyAttributedScope,
          reason:
            enablementDecisions === null
              ? 'unknown'
              : active
                ? 'enabled'
                : 'not enabled',
        });
      }
    }
    return {
      plugins: scope
        ? results
        : this.deduplicateInstalledPluginStatuses(results),
      loadWarnings,
    };
  }

  async getInstalledPlugin(
    pluginId: string,
    scope?: SettingsLevel
  ): Promise<InstalledPluginEntry | null> {
    const userRegistry = this.getUserPluginRegistry();
    return userRegistry.getInstalledPlugin(pluginId, scope);
  }

  /** Installed registry IDs across all scopes, independent of cwd applicability. */
  async listInstalledPluginIds(): Promise<string[]> {
    const installedPlugins =
      await this.getUserPluginRegistry().loadInstalledPlugins();
    return Object.entries(installedPlugins.plugins)
      .filter(([, entries]) => entries.length > 0)
      .map(([pluginId]) => pluginId);
  }

  async isPluginInstallAllowed(marketplaceName: string): Promise<boolean> {
    const userRegistry = this.getUserPluginRegistry();
    const marketplace = await userRegistry.getMarketplace(marketplaceName);

    if (!marketplace) {
      return false;
    }

    const configured = await this.getConfiguredMarketplaces();
    const expected = getConfiguredMarketplaceByName(
      configured,
      marketplaceName
    );
    if (
      expected &&
      !areMarketplaceSourcesEqual(expected.source, marketplace.source)
    ) {
      return false;
    }

    return this.isMarketplaceAllowed(marketplace.source);
  }

  /**
   * Returns marketplace summaries and installable plugins from one manifest
   * snapshot. Use when a caller needs both views together.
   */
  async listAvailablePluginsWithMarketplaces(): Promise<{
    marketplaces: MarketplaceListItem[];
    plugins: AvailablePlugin[];
  }> {
    const catalog = await this.loadMarketplaceCatalog();

    return {
      marketplaces: catalog.map(({ marketplace }) => marketplace),
      plugins: catalog.flatMap((entry) => entry.plugins),
    };
  }

  async listAvailablePlugins(): Promise<AvailablePlugin[]> {
    const { plugins } = await this.listAvailablePluginsWithMarketplaces();
    return plugins;
  }

  async getMissingExtraMarketplaces(): Promise<UnregisteredMarketplace[]> {
    const configured = await this.getResolvedMarketplaceConfiguration();
    const registry = this.getUserPluginRegistry();
    const registered = await registry.listMarketplaces();
    // Gated like the repair path it feeds: with enforcement off that repair is
    // skipped, so reporting a mismatch only leaves `addMarketplace` failing
    // closed on the name every session. Off, name equivalence is the test.
    const enforcementEnabled = getFlag(
      FactoryFeatureFlags.MarketplaceProvenanceEnforcement
    );

    const missing: UnregisteredMarketplace[] = [];
    for (const [name, marketplace] of configured.marketplaces) {
      const { source, scope } = marketplace;
      const registeredUnderName = registered.some(({ name: registeredName }) =>
        areMarketplaceNamesEquivalent(registeredName, name)
      );

      if (!enforcementEnabled) {
        if (!registeredUnderName) missing.push({ name, source, scope });
        continue;
      }

      if (
        hasTrustedMarketplaceRegistration(registered, { name, source, scope })
      ) {
        continue;
      }

      // Re-adding cannot repair a name already registered from another location;
      // `addMarketplace` refuses it and every session retries the same failure.
      // A relative declaration re-resolves per checkout, so agree with revocation.
      if (
        !isMarketplaceLocationPinned(
          marketplace,
          configured.strictPolicyEnabled
        ) &&
        registeredUnderName
      ) {
        continue;
      }

      missing.push({ name, source, scope });
    }

    return missing;
  }

  /**
   * Plugins to auto-install: enabled at their precedence-resolved deciding
   * scope but installed at none. An explicit disable at a higher scope
   * therefore blocks lower-scope enablements from cloning plugins that could
   * never activate.
   */
  async getMissingEnabledPlugins(): Promise<MissingEnabledPlugin[]> {
    const enabledPluginIdsByScope = resolveEnabledPluginIdsByScope(
      await this.getPluginEnablementByScope()
    );
    const installedPlugins =
      await this.getUserPluginRegistry().loadInstalledPlugins();
    const configured = await this.getResolvedMarketplaceConfiguration();

    const registered = await this.getUserPluginRegistry().listMarketplaces();
    const enforcementEnabled = getFlag(
      FactoryFeatureFlags.MarketplaceProvenanceEnforcement
    );

    const missing: MissingEnabledPlugin[] = [];
    for (const [scope, pluginIds] of enabledPluginIdsByScope) {
      for (const pluginId of pluginIds) {
        const parsed = parsePluginId(pluginId);
        if (!parsed) continue;

        const entries = installedPlugins.plugins[pluginId] ?? [];
        const expected = getConfiguredMarketplaceByName(
          configured.sources,
          parsed.marketplace
        );

        if (
          scope === SettingsLevel.Org &&
          (!expected || expected.scope !== SettingsLevel.Org)
        ) {
          continue;
        }

        // Provenance the loader rejects has to count as missing here, or the
        // plugin is revoked at load and never reinstalled. Untrusted and
        // unregistered marketplaces stay with the repair path, and the flag
        // gate keeps a disabled rollout from reinstalling.
        const verifiable =
          enforcementEnabled &&
          expected &&
          isMarketplaceLocationPinned(
            expected,
            configured.strictPolicyEnabled
          ) &&
          (scope === SettingsLevel.Org ||
            hasTrustedMarketplaceRegistration(registered, {
              name: parsed.marketplace,
              source: expected.source,
              scope,
            }));

        const installCandidates = verifiable
          ? entries.filter((entry) =>
              isInstalledPluginProvenanceTrusted({
                entry,
                expectedSourceHash: getMarketplaceSourceIdentityHash(
                  expected.source
                ),
                scope,
                strictPolicyEnabled: configured.strictPolicyEnabled,
              })
            )
          : entries.filter((entry) => typeof entry.scope === 'string');
        const installed =
          installCandidates[0] !== undefined &&
          (await isPluginCacheAvailable(installCandidates[0].installPath));

        if (!installed) {
          missing.push({
            ...parsed,
            scope,
            reason:
              entries.length === 0
                ? 'not-installed'
                : installCandidates.length === 0
                  ? 'stale-provenance'
                  : 'missing-cache',
          });
        }
      }
    }

    return missing;
  }

  async autoInstallMissingMarketplaces(policy: OrgPolicy): Promise<void> {
    // Removing a registration the user did not ask to remove is the most
    // destructive step of this rollout, so it waits for the org to be gated in
    // rather than running ahead of the trust check below.
    const enforcementEnabled = getFlag(
      FactoryFeatureFlags.MarketplaceProvenanceEnforcement
    );
    let missing: UnregisteredMarketplace[];
    try {
      missing = await this.getMissingExtraMarketplaces();
    } catch (error) {
      logException(
        error,
        '[PluginMarketplaceManager] Failed to get missing marketplaces'
      );
      return;
    }

    logInfo('[PluginMarketplaceManager] Missing marketplaces', {
      count: missing.length,
    });
    if (missing.length === 0) return;

    for (const { name, source, scope } of missing) {
      try {
        const registered = (
          await this.getUserPluginRegistry().listMarketplaces()
        ).filter(({ name: registeredName }) =>
          areMarketplaceNamesEquivalent(registeredName, name)
        );
        // reconcileMovedRemoteMarketplaces owns a remote registration whose
        // declared source moved to another remote; removing it here would
        // discard the checkout a failed move keeps.
        const [onlyRegistration] = registered;
        if (
          registered.length === 1 &&
          onlyRegistration &&
          onlyRegistration.entry.source.source !== 'local' &&
          source.source !== 'local' &&
          !areMarketplaceSourcesEqual(onlyRegistration.entry.source, source)
        ) {
          continue;
        }
        if (
          scope === SettingsLevel.Org &&
          enforcementEnabled &&
          !hasTrustedMarketplaceRegistration(registered, {
            name,
            source,
            scope,
          })
        ) {
          // Removal ignores the allowlist, so a replacement this policy
          // snapshot would refuse (including the deny-all of an unknown
          // policy) must keep the registration it would otherwise lose.
          const service = new MarketplaceService(
            this.getUserPluginRegistry(),
            policy.allowlist
          );
          if (!policy.error && service.isMarketplaceAllowed(source)) {
            for (const registration of registered) {
              const removal = await service.removeMarketplace(
                registration.name
              );
              // Counted here rather than left to the public `removeMarketplace`,
              // which this path deliberately bypasses: an unrequested removal is
              // the one that has to be visible when a rollout goes wrong. Only
              // static labels: marketplace names are user-generated content.
              Metrics.addToCounter(Metric.MARKETPLACE_OPERATION_COUNT, 1, {
                operation: 'remove',
                status: removal.success ? 'success' : 'failure',
                reason: 'untrusted-org-registration',
              });
            }
          }
        }

        const result = await this.addMarketplaceUnderPolicy(source, {
          name,
          persistToUserSettings: false,
          policy,
          declaredScope: scope,
        });
        if (result.success) {
          logInfo('[PluginMarketplaceManager] Auto-installed marketplace', {
            type: source.source,
            state: scope,
          });
          this.clearFailedMarketplaceInstall(name);
        } else {
          const reason = getFailureReason(result);
          logWarn(
            '[PluginMarketplaceManager] Failed to auto-install marketplace',
            {
              type: source.source,
              state: scope,
              reason,
            }
          );
          this.addFailedMarketplaceInstall({
            name,
            source,
            scope,
            error: result.error ?? 'Could not add marketplace.',
            timestamp: new Date().toISOString(),
            reason,
          });
        }
      } catch (error) {
        logException(
          error,
          '[PluginMarketplaceManager] Error auto-installing marketplace',
          { type: source.source, state: scope }
        );
        this.addFailedMarketplaceInstall({
          name,
          source,
          scope,
          error: 'Could not add marketplace. Please try again.',
          timestamp: new Date().toISOString(),
        });
      }
    }
  }

  async autoInstallMissingPlugins(
    policy: OrgPolicy,
    refresh?: MarketplaceRefresher
  ): Promise<void> {
    let missing: MissingEnabledPlugin[];
    try {
      missing = await this.getMissingEnabledPlugins();
    } catch (error) {
      logException(
        error,
        '[PluginMarketplaceManager] Failed to get missing plugins'
      );
      return;
    }

    if (missing.length === 0) return;

    const installer = await this.getPluginInstaller(policy);
    const userRegistry = this.getUserPluginRegistry();
    let repairedAny = false;
    let refreshMarketplace = refresh;

    for (const {
      pluginId,
      pluginName,
      marketplace,
      scope,
      reason,
    } of missing) {
      const marketplaceEntry = await userRegistry.getMarketplace(marketplace);

      if (!marketplaceEntry) {
        logWarn(
          '[PluginMarketplaceManager] Skipping plugin auto-install: marketplace not registered',
          { state: scope }
        );
        continue;
      }

      const installedEntry = await userRegistry.getInstalledPlugin(pluginId);
      if (
        installedEntry &&
        scope !== SettingsLevel.Org &&
        reason !== 'stale-provenance' &&
        reason !== 'missing-cache'
      ) {
        this.failedPluginInstalls.delete(pluginId);
        continue;
      }

      try {
        let result: PluginInstallResult;
        if (!installedEntry) {
          result = await this.installPluginUnderPolicy({
            marketplaceName: marketplace,
            pluginName,
            scope,
            installType: 'auto',
            policy,
          });
        } else if (policy.error) {
          result = { success: false, pluginId, error: policy.error };
        } else {
          refreshMarketplace ??=
            await this.createMarketplaceRefreshPass(policy);
          ({ result } = await this.updateFromRefresh(
            installer,
            refreshMarketplace,
            pluginId,
            installedEntry.scope,
            { automatic: true }
          ));
        }
        if (result.success) {
          logInfo('[PluginMarketplaceManager] Auto-installed plugin', {
            state: scope,
          });
          repairedAny ||= installedEntry !== null;
          this.failedPluginInstalls.delete(pluginId);
        } else if (
          PluginMarketplaceManager.isAlreadyInstalledError(result.error)
        ) {
          this.failedPluginInstalls.delete(pluginId);
        } else {
          logWarn('[PluginMarketplaceManager] Failed to auto-install plugin', {
            state: scope,
            reason: getFailureReason(result),
          });
          this.failedPluginInstalls.set(pluginId, {
            pluginId,
            scope,
            error: result.error ?? 'Could not install plugin.',
            timestamp: new Date().toISOString(),
          });
        }
      } catch (error) {
        logException(
          error,
          '[PluginMarketplaceManager] Error auto-installing plugin',
          { state: scope }
        );
        this.failedPluginInstalls.set(pluginId, {
          pluginId,
          scope,
          error: 'Could not install plugin. Please try again.',
          timestamp: new Date().toISOString(),
        });
      }
    }

    if (repairedAny) {
      this.settingsProvider.refresh({ scope: 'local' });
    }
  }

  // Dedupes concurrent install passes for the same directory; not a permanent cache,
  // so plugins enabled later still install on the next session.
  private inFlightInstall = new Map<string, Promise<void>>();

  private settingsSyncFingerprint: string | undefined;

  private syncFingerprintMemo: SyncFingerprintMemo | null = null;

  // Memoized per canonical directory: a fresh manager per RPC would rebuild
  // a bare SettingsManager each call, re-issuing managed-settings fetches
  // (reintroducing the FAC-20543 401 storm under broken org auth) and Statsig
  // dynamic-config fetches that the singleton's sticky flags exist to stop.
  private scopedManagers = new Map<string, PluginMarketplaceManager>();

  /**
   * Resolve the manager whose settings are scoped to `workingDirectory`:
   * this instance when it already owns that directory, otherwise a memoized
   * foreign manager seeded with the failure state at construction (callers
   * that mutate that state must reconcile it back).
   *
   * Use for per-session daemon operations: the process-wide singleton resolves
   * project scope from its own cwd, so using it for another directory throws
   * or targets the wrong project.
   */
  forWorkingDirectory(
    workingDirectory: string | undefined
  ): PluginMarketplaceManager {
    if (workingDirectory === undefined) return this;
    const key = canonicalizeDirectory(workingDirectory);
    // Ownership must compare against the directory the cached paths were
    // resolved from, not the live process.cwd(): after an in-process chdir
    // the two can disagree and the stale manager would target the old project.
    const ownsDirectory =
      key === canonicalizeDirectory(this.paths.getAnchorDirectory());
    if (ownsDirectory) return this;
    const existing = this.scopedManagers.get(key);
    if (existing) {
      // Scoped settings managers never watch their files, and the daemon keeps
      // them for its lifetime, so a reuse must reread local settings files or
      // it serves whatever the first caller saw. Remote levels stay warm.
      existing.settingsProvider.refresh({ scope: 'local' });
      return existing;
    }
    const manager = new PluginMarketplaceManager(
      SettingsManager.createForWorkingDirectory(key),
      { workingDirectory: key }
    );
    manager.copyFailureStateFrom(this);
    this.scopedManagers.set(key, manager);
    return manager;
  }

  releaseWorkingDirectory(workingDirectory: string): void {
    const key = canonicalizeDirectory(workingDirectory);
    const manager = this.scopedManagers.get(key);
    if (manager) {
      if (manager.settingsProvider instanceof SettingsManager) {
        manager.settingsProvider.dispose();
      }
      this.scopedManagers.delete(key);
    }
  }

  /**
   * Re-anchor cached path discovery to the current `process.cwd()`.
   * Call after `process.chdir()` on session-entry paths, alongside
   * `SettingsManager.refresh()`, or this manager keeps resolving the
   * previous directory's project.
   */
  refreshPaths(): void {
    this.paths.reset();
    // The new anchor may now own a directory a scoped manager was minted for.
    for (const [key, manager] of this.scopedManagers) {
      // A discovery install can outlive a cwd change; its provider remains
      // owned by that install until the caller releases the scoped manager.
      if (this.inFlightInstall.has(key)) continue;
      if (manager.settingsProvider instanceof SettingsManager) {
        manager.settingsProvider.dispose();
      }
      this.scopedManagers.delete(key);
    }
  }

  // Test seam: stamp IO from unit suites must never touch the real user
  // settings directory, which manager instances otherwise resolve to.
  static syncStampDirOverrideForTesting: string | null = null;

  private getSyncStampPath(): string {
    const dir =
      PluginMarketplaceManager.syncStampDirOverrideForTesting ??
      this.getUserPluginRegistry().getPluginsBasePath();
    return path.join(dir, PLUGIN_SYNC_STAMP_FILE);
  }

  /**
   * The persisted stamps: empty when the file is missing (the normal
   * never-synced state), null when it exists but cannot be read or is not a
   * stamp file. Null proves nothing, so the sync runs, and must never be
   * written through: replacing bytes this client cannot read would destroy
   * them.
   */
  private readSyncStamps(): PluginSyncStampFile | null {
    try {
      return PluginSyncStampFileSchema.parse(
        JSON.parse(fs.readFileSync(this.getSyncStampPath(), 'utf-8'))
      );
    } catch (error) {
      const code = getErrorCode(error);
      if (code === 'ENOENT') return {};
      // A JSON syntax error quotes the stamp's bytes, which include failure
      // text; report only the classification.
      logWarn('[PluginMarketplaceManager] Failed to read plugin sync stamp', {
        reason:
          error instanceof z.ZodError
            ? 'invalid-schema'
            : (code ?? 'invalid-json'),
      });
      return null;
    }
  }

  /**
   * The fresh stamp matching `fingerprint`, or undefined when no stamp, a
   * stale one or one for different inputs stands.
   */
  private freshSyncStamp(
    key: string,
    fingerprint: string
  ): PluginSyncStamp | undefined {
    const stamp = this.readSyncStamps()?.[key];
    if (stamp === undefined || stamp.fingerprint !== fingerprint) {
      return undefined;
    }
    // A future completedAt (clock skew, restored VM snapshot) must read as
    // stale, or the stamp outlives its window until wall time catches up.
    const age = Date.now() - stamp.completedAt;
    return age >= 0 && age < PLUGIN_SYNC_STAMP_TTL_MS ? stamp : undefined;
  }

  /**
   * Re-surfaces the failures a fresh `backoff` stamp stands on, for a manager
   * that skips the sync and so never observed them. Each takes its source and
   * scope from the configured marketplace still missing under its name.
   */
  private async restoreStampedFailures(
    failures: readonly StampedMarketplaceFailure[]
  ): Promise<void> {
    let missing: UnregisteredMarketplace[];
    try {
      missing = await this.getMissingExtraMarketplaces();
    } catch (error) {
      logWarn(
        '[PluginMarketplaceManager] Failed to restore marketplace install failures',
        { cause: error }
      );
      return;
    }
    for (const { name, source, scope } of missing) {
      const failure = failures.find((stamped) =>
        areMarketplaceNamesEquivalent(stamped.name, name)
      );
      if (failure) {
        this.addFailedMarketplaceInstall({ ...failure, name, source, scope });
      }
    }
  }

  private refreshSettingsForSync(fingerprint: string): void {
    // A disk stamp proves installation, not that this process loaded it.
    // Preserve remote policy while notifying consumers to reload local plugins.
    this.settingsProvider.refresh({ scope: 'paths' });
    this.settingsSyncFingerprint = fingerprint;
  }

  // Only a sync with nothing left to retry, or one whose remaining work is a
  // durable marketplace failure (the `backoff` outcome), writes a stamp: a
  // transiently failing machine keeps retrying on every entry, and the
  // fingerprint is recomputed here because the sync itself mutates the
  // registry inputs.
  private async recordCompletedSync(
    key: string,
    outcome: PluginSyncStampOutcome
  ): Promise<void> {
    try {
      const fingerprints = await this.computeSyncFingerprints();
      if (fingerprints === null) return;
      this.refreshSettingsForSync(fingerprints.settingsFingerprint);
      const stampPath = this.getSyncStampPath();
      fs.mkdirSync(path.dirname(stampPath), { recursive: true });
      // Locked because an entry lost to last-writer-wins would drop the
      // failures a backoff stamp carries, not just cost one extra sync.
      await withFileLock(`${stampPath}.lock`, async () => {
        const stamps = this.readSyncStamps();
        if (stamps === null) return;
        stamps[key] = {
          ...outcome,
          fingerprint: fingerprints.fingerprint,
          completedAt: Date.now(),
        };
        const pruned = Object.fromEntries(
          Object.entries(stamps)
            .sort((a, b) => b[1].completedAt - a[1].completedAt)
            .slice(0, PLUGIN_SYNC_STAMP_MAX_ENTRIES)
        );
        // Owner-only: failure records quote marketplace names and git errors.
        await writeFileAtomic(stampPath, JSON.stringify(pruned), {
          mode: 0o600,
        });
      });
    } catch (error) {
      logWarn(
        '[PluginMarketplaceManager] Failed to persist plugin sync stamp',
        { cause: error }
      );
    }
  }

  /**
   * Drops every `backoff` stamp so the next sync retries its failed installs.
   * A failed install never registers, so an update changes no fingerprint
   * input and could not otherwise end the window.
   */
  private async clearBackoffSyncStamps(): Promise<void> {
    const hasBackoff = (stamps: PluginSyncStampFile | null) =>
      Object.values(stamps ?? {}).some((stamp) => stamp.outcome === 'backoff');
    if (!hasBackoff(this.readSyncStamps())) return;
    const stampPath = this.getSyncStampPath();
    try {
      await withFileLock(`${stampPath}.lock`, async () => {
        const stamps = this.readSyncStamps();
        if (stamps === null || !hasBackoff(stamps)) return;
        const kept = Object.fromEntries(
          Object.entries(stamps).filter(
            ([, stamp]) => stamp.outcome !== 'backoff'
          )
        );
        await writeFileAtomic(stampPath, JSON.stringify(kept), {
          mode: 0o600,
        });
      });
    } catch (error) {
      logWarn(
        '[PluginMarketplaceManager] Failed to clear plugin sync backoff',
        { cause: error }
      );
    }
  }

  /**
   * Observation of every fingerprint input other than install availability,
   * taken without reading any of them.
   */
  private async observeSyncInputs(registry: PluginRegistry): Promise<{
    settingsRevision: number;
    workingDirectory: string;
    provenanceEnforcement: boolean;
    registryFiles: string[];
  }> {
    const { files, entryDirs } = registry.syncInputPaths();
    return {
      settingsRevision: this.settingsProvider.getSettingsRevision(),
      workingDirectory: this.workingDirectory ?? process.cwd(),
      provenanceEnforcement: getFlag(
        FactoryFeatureFlags.MarketplaceProvenanceEnforcement
      ),
      registryFiles: await Promise.all([
        ...files.map(observeFileIdentity),
        ...entryDirs.map(observeEntryDirIdentity),
      ]),
    };
  }

  /**
   * Hash of every input the sync passes act on, including strict-policy state
   * and the provenance-enforcement flag, so any drift reruns the sync by
   * construction. Null means an input was unreadable: sync instead of
   * trusting a stale proof.
   *
   * Reused from the memo while a cheap observation of the inputs matches the
   * one taken for the memoized hash. Inputs are observed before they are
   * read, so a write landing in between leaves the memo describing older
   * inputs than its hash covers, which the next observation rejects; the
   * unsafe pairing (newer observation, older hash) cannot be produced.
   */
  private async computeSyncFingerprints(): Promise<SyncFingerprints | null> {
    try {
      const registry = this.getUserPluginRegistry();
      const observed = await this.observeSyncInputs(registry);
      const memo = this.syncFingerprintMemo;
      if (memo !== null) {
        const availability = await observeInstallAvailability(
          memo.installPaths
        );
        const identity = JSON.stringify({
          ...observed,
          installAvailability: serializeInstallAvailability(
            memo.installPaths,
            availability
          ),
        });
        if (identity === memo.inputsIdentity) return memo;
      }
      // Resolve marketplace configuration and enablement from the same
      // hierarchy snapshot.
      const [{ hierarchy }, marketplaces, installed, allowlist] =
        await Promise.all([
          this.settingsProvider.getResolvedSettingsSnapshotWithHierarchy(),
          registry.listMarketplaces(),
          registry.loadInstalledPlugins(),
          this.readOrgPolicy().then((policy) => policy.allowlist),
        ]);
      const installPaths = [
        ...new Set(
          Object.values(installed.plugins)
            .flat()
            .map((entry) => entry.installPath)
        ),
      ].sort();
      const availability = await observeInstallAvailability(installPaths);
      const resolved = this.resolveMarketplaceConfiguration(hierarchy);
      const enablement = buildPluginEnablement(hierarchy);
      const serializeConfigured = (map: Map<string, ConfiguredMarketplace>) =>
        [...map.entries()]
          .map(
            ([name, cfg]) =>
              `${name}\u0000${cfg.scope}\u0000${cfg.hasStableSource}\u0000${JSON.stringify(cfg.source)}`
          )
          .sort();
      const parts = {
        configured: serializeConfigured(resolved.marketplaces),
        sources: serializeConfigured(resolved.sources),
        strictPolicy: [
          resolved.strictPolicyEnabled,
          resolved.strictPolicyUnresolvable,
        ],
        // Install-time policy reads every allowlist entry, while the maps
        // above keep only the first source per marketplace name.
        allowlist:
          allowlist?.map((source) => JSON.stringify(source)).sort() ?? null,
        provenanceEnforcement: observed.provenanceEnforcement,
        strictPolicyLevel: enablement.strictPolicyLevel ?? null,
        enablement: [...enablement.byScope.entries()]
          .map(
            ([scope, ids]) =>
              `${scope}\u0000${JSON.stringify([...ids.entries()].sort())}`
          )
          .sort(),
        marketplaces: marketplaces
          .map(
            ({ name, entry }) =>
              `${name}\u0000${serializeRegistrySyncInputs(entry)}`
          )
          .sort(),
        installed: Object.entries(installed.plugins)
          .map(
            ([id, entries]) =>
              `${id}\u0000${JSON.stringify(
                entries.map(serializeRegistrySyncInputs)
              )}`
          )
          .sort(),
        installAvailability: Object.entries(installed.plugins)
          .flatMap(([id, entries]) =>
            entries.map((entry) =>
              [id, entry.scope, availability.get(entry.installPath)].join(
                '\u0000'
              )
            )
          )
          .sort(),
      };
      const fingerprint = createHash('sha256')
        .update(JSON.stringify(parts))
        .digest('hex');
      // Same-version reinstalls reuse the sync fingerprint, but not the
      // settings snapshot. Keep install timestamps only in the local key.
      const settingsFingerprint = createHash('sha256')
        .update(fingerprint)
        .update(JSON.stringify(installed))
        .digest('hex');
      this.syncFingerprintMemo = {
        fingerprint,
        settingsFingerprint,
        installPaths,
        inputsIdentity: JSON.stringify({
          ...observed,
          installAvailability: serializeInstallAvailability(
            installPaths,
            availability
          ),
        }),
      };
      return this.syncFingerprintMemo;
    } catch (error) {
      // Fail open. One warn per attempt at most: the registry reads warn
      // internally instead of throwing, so a broken machine cannot re-create
      // a per-entry warn storm here.
      logWarn(
        '[PluginMarketplaceManager] Failed to compute plugin sync fingerprint',
        { cause: error }
      );
      return null;
    }
  }

  /**
   * The configured marketplace and plugin work a sync pass left pending, or
   * null when that check itself failed (no stamp can then be trusted).
   */
  private async getPendingConfiguredWork(): Promise<{
    marketplaces: UnregisteredMarketplace[];
    plugins: MissingEnabledPlugin[];
  } | null> {
    try {
      const [marketplaces, plugins] = await Promise.all([
        this.getMissingExtraMarketplaces(),
        this.getMissingEnabledPlugins(),
      ]);
      return { marketplaces, plugins };
    } catch (error) {
      logWarn(
        '[PluginMarketplaceManager] Failed to verify configured plugin sync',
        { cause: error }
      );
      return null;
    }
  }

  /** Check whether configured marketplaces or plugins still need installation or repair. */
  async hasPendingConfiguredPluginWork(): Promise<boolean> {
    const pending = await this.getPendingConfiguredWork();
    return (
      pending === null ||
      pending.marketplaces.length > 0 ||
      pending.plugins.length > 0
    );
  }

  /**
   * The stamp outcome a completed sync pass earns for its pending work:
   * 'complete' when nothing is pending; 'backoff' when every pending item is
   * explained by a marketplace install that failed for a durable reason —
   * retrying would repeat it verbatim, so the pass stands down until the sync
   * fingerprint changes or the explicit update command repairs access — and
   * undefined when work remains that the next pass must retry (transient
   * failures, plugins a durable failure does not explain).
   *
   * Plugins of a failed marketplace count as explained by that failure; a
   * plugin failing on its own, whatever the reason, never earns a backoff.
   * A backoff carries the failures of the pending marketplaces, with git URLs
   * in their error text redacted before they reach disk. A pass that could
   * not read plugin enablement earns no stamp: the updates it skipped are not
   * pending installs, so only a retry catches them up.
   */
  private async getSyncStampOutcome(): Promise<
    PluginSyncStampOutcome | undefined
  > {
    if (this.shouldDeferSyncStamp) return undefined;
    const pending = await this.getPendingConfiguredWork();
    if (pending === null) return undefined;
    if (pending.marketplaces.length === 0 && pending.plugins.length === 0) {
      return { outcome: 'complete' };
    }
    const isPending = (marketplace: string): boolean =>
      pending.marketplaces.some(({ name }) =>
        areMarketplaceNamesEquivalent(name, marketplace)
      );
    const failures = [...this.failedMarketplaceInstalls.values()].flatMap(
      ({ name, error, timestamp, reason }): StampedMarketplaceFailure[] =>
        reason !== undefined &&
        isDurablePluginFailure(reason) &&
        isPending(name)
          ? [{ name, error: redactGitUrlsInText(error), timestamp, reason }]
          : []
    );
    const explains = (marketplace: string): boolean =>
      failures.some(({ name }) =>
        areMarketplaceNamesEquivalent(name, marketplace)
      );
    const everyPendingExplained =
      pending.marketplaces.every(({ name }) => explains(name)) &&
      pending.plugins.every(({ marketplace }) => explains(marketplace));
    return everyPendingExplained ? { outcome: 'backoff', failures } : undefined;
  }

  /**
   * Installs what `workingDirectory` configures, joining a pass already
   * running for it. `retryBackoff` is for a caller that knows repository
   * access changed, which no fingerprint input records: the pass drops every
   * `backoff` stamp first. It joins no pass that began before the call, since
   * that pass read its stamp, and may have cloned, with the old access, and
   * it starts only once those passes have settled, since each would stamp
   * its failure again after the stamps were dropped.
   */
  async ensureInstalledForDirectory(
    workingDirectory = process.cwd(),
    { retryBackoff = false }: { retryBackoff?: boolean } = {}
  ): Promise<void> {
    const key = canonicalizeDirectory(workingDirectory);
    if (retryBackoff) {
      while (this.inFlightInstall.size > 0) {
        await Promise.allSettled(this.inFlightInstall.values());
      }
    }
    const existing = this.inFlightInstall.get(key);
    if (existing) return existing;
    const run = (async () => {
      if (retryBackoff) await this.clearBackoffSyncStamps();
      const manager = this.forWorkingDirectory(key);
      manager.lastSyncComplete = true;
      manager.shouldDeferSyncStamp = false;
      if (manager !== this) {
        // Memoized managers keep their construction-time seed; re-seed before
        // each sync so it reconciles against current failure state, matching
        // the previous build-per-call behavior.
        manager.copyFailureStateFrom(this);
      }
      const startTime = performance.now();
      // A cold org load still in flight reads as unavailable; join it so a
      // slow first load can still trust a fresh stamp.
      await manager.settingsProvider.waitForOrgSettingsHydration();
      const fingerprints = await manager.computeSyncFingerprints();
      // An unreadable org policy can serve the same empty hierarchy an
      // unrestricted org stamped, so only the sync may decide it's skipped.
      const stamp =
        fingerprints !== null &&
        manager.orgPolicyUnavailableError() === undefined
          ? manager.freshSyncStamp(key, fingerprints.fingerprint)
          : undefined;
      if (stamp !== undefined && fingerprints !== null) {
        if (
          manager.settingsSyncFingerprint !== fingerprints.settingsFingerprint
        ) {
          manager.refreshSettingsForSync(fingerprints.settingsFingerprint);
        }
        if (stamp.outcome === 'backoff') {
          await manager.restoreStampedFailures(stamp.failures);
          if (manager !== this) this.copyFailureStateFrom(manager);
        }
        Metrics.recordHistogram(
          Metric.PLUGIN_ENSURE_INSTALLED_FOR_CWD_LATENCY_MS,
          performance.now() - startTime,
          {
            installType: 'auto',
            status: 'skipped',
            skipReason: stamp.outcome ?? 'complete',
          }
        );
        return;
      }
      const counts = await manager.getPluginSyncMetricCounts();
      // Immediately before the try so that the completion record in its
      // finally always follows this start; a deduped join never gets here.
      Metrics.addToCounter(Metric.PLUGIN_INSTALL_PASS_STARTED_COUNT, 1);
      let status: 'success' | 'failure' = 'success';
      try {
        const { forcedRefreshComplete } = await manager.syncConfiguredPlugins();
        if (forcedRefreshComplete) {
          const outcome = await manager.getSyncStampOutcome();
          if (outcome !== undefined) {
            await manager.recordCompletedSync(key, outcome);
          }
        }
      } catch (error) {
        status = 'failure';
        throw error;
      } finally {
        if (manager !== this) {
          // Reconcile both plugin and marketplace failure state: a successful
          // foreign sync must clear stale failures, not just append new ones.
          this.copyFailureStateFrom(manager);
        }
        Metrics.recordHistogram(
          Metric.PLUGIN_ENSURE_INSTALLED_FOR_CWD_LATENCY_MS,
          performance.now() - startTime,
          {
            installType: 'auto',
            status,
            ...counts,
          }
        );
      }
    })().finally(() => this.inFlightInstall.delete(key));
    this.inFlightInstall.set(key, run);
    return run;
  }

  private async getPluginSyncMetricCounts(): Promise<PluginSyncMetricCounts> {
    const userRegistry = this.getUserPluginRegistry();
    const [
      missingMarketplaces,
      missingPlugins,
      installedMarketplaces,
      installedPlugins,
    ] = await Promise.all([
      this.getMissingExtraMarketplaces().catch((error) => {
        logWarn(
          '[PluginMarketplaceManager] Failed to collect missing marketplace count',
          {
            cause: error instanceof Error ? error.message : String(error),
          }
        );
        return undefined;
      }),
      this.getMissingEnabledPlugins().catch((error) => {
        logWarn(
          '[PluginMarketplaceManager] Failed to collect missing plugin count',
          {
            cause: error instanceof Error ? error.message : String(error),
          }
        );
        return undefined;
      }),
      userRegistry.listMarketplaces().catch((error) => {
        logWarn(
          '[PluginMarketplaceManager] Failed to collect installed marketplace count',
          {
            cause: error instanceof Error ? error.message : String(error),
          }
        );
        return undefined;
      }),
      userRegistry.loadInstalledPlugins().catch((error) => {
        logWarn(
          '[PluginMarketplaceManager] Failed to collect installed plugin count',
          {
            cause: error instanceof Error ? error.message : String(error),
          }
        );
        return undefined;
      }),
    ]);

    return {
      ...(missingMarketplaces && {
        missingMarketplaceCount: missingMarketplaces.length,
      }),
      ...(installedMarketplaces && {
        installedMarketplaceCount: installedMarketplaces.length,
      }),
      ...(missingPlugins && { missingPluginCount: missingPlugins.length }),
      ...(installedPlugins && {
        installedPluginCount: Object.values(installedPlugins.plugins).reduce(
          (count, entries) => count + entries.length,
          0
        ),
      }),
    };
  }

  // Replaces this manager's plugin and marketplace failure state with a copy of
  // another manager's. Used to seed a foreign-directory sync manager and to
  // reconcile its results back into the singleton.
  private copyFailureStateFrom(source: PluginMarketplaceManager): void {
    this.failedPluginInstalls = new Map(source.failedPluginInstalls);
    this.failedMarketplaceInstalls = new Map(source.failedMarketplaceInstalls);
  }

  getFailedPluginInstalls(): FailedPluginInstall[] {
    return Array.from(this.failedPluginInstalls.values());
  }

  dismissFailedPluginInstall(pluginId: string): void {
    this.failedPluginInstalls.delete(pluginId);
  }

  async retryFailedPluginInstall(
    pluginId: string
  ): Promise<PluginInstallResult> {
    const failed = this.failedPluginInstalls.get(pluginId);
    if (!failed) {
      return { success: false, error: 'Plugin not found in failed list.' };
    }

    const parsed = parsePluginId(pluginId);
    if (!parsed) {
      return { success: false, error: 'Invalid plugin ID.' };
    }

    const result = await this.installPlugin(
      parsed.marketplace,
      parsed.pluginName,
      failed.scope
    );
    if (result.success) {
      this.failedPluginInstalls.delete(pluginId);
    }
    return result;
  }

  getPluginLoadWarningsByPlugin(): Map<string, PluginLoadWarning[]> {
    return Map.groupBy(this.pluginLoadWarnings, (warning) => warning.pluginId);
  }

  getFailedMarketplaceInstalls(): FailedMarketplaceInstall[] {
    return Array.from(this.failedMarketplaceInstalls.values());
  }

  addFailedMarketplaceInstall(failed: FailedMarketplaceInstall): void {
    this.failedMarketplaceInstalls.set(failed.name, failed);
  }

  dismissFailedMarketplaceInstall(name: string): void {
    this.failedMarketplaceInstalls.delete(name);
  }

  clearFailedMarketplaceInstall(name: string): void {
    this.failedMarketplaceInstalls.delete(name);
  }

  private static isAlreadyInstalledError(error?: string): boolean {
    return (
      typeof error === 'string' &&
      error.includes('is already installed at') &&
      error.includes('scope')
    );
  }

  private getUserPluginRegistry(): PluginRegistry {
    const { userPath } = this.paths.getPathsSync();
    return new PluginRegistry(SettingsLevel.User, userPath);
  }

  private getProjectPluginRegistry(): PluginRegistry | null {
    const { projectPath } = this.paths.getPathsSync();
    if (!projectPath) return null;
    return new PluginRegistry(SettingsLevel.Project, projectPath);
  }

  private hasProjectDirectory(): boolean {
    return Boolean(this.paths.getPathsSync().projectPath);
  }

  /**
   * Read-only snapshot of the settings directories install scopes resolve
   * to, for scope pickers. `projectPath` is null when the cwd has no
   * project (exactly the case setPluginEnabled rejects for Project scope).
   */
  getSettingsScopePaths(): { userPath: string; projectPath: string | null } {
    const { userPath, projectPath } = this.paths.getPathsSync();
    return { userPath, projectPath };
  }

  /**
   * Waits out a cold org load before reading policy, so a slow first load is
   * not mistaken for an unavailable one. Each operation reads once and hands
   * that snapshot to every step, so no step decides under a different policy.
   */
  async readOrgPolicy(): Promise<OrgPolicy> {
    const unavailable = this.orgPolicyUnavailableError() !== undefined;
    if (unavailable) {
      // A cached resolution never reaches the org load again, so drop it and
      // let the settings owner's retry floor decide whether to refetch.
      this.settingsProvider.invalidateResolvedCache();
    }
    let settings: Settings;
    try {
      if (unavailable) await this.settingsProvider.retryDegradedOrgLoad();
      // Resolving before joining hydration serves the saved org snapshot; a
      // hydration that fails first would leave it unread.
      await this.settingsProvider.getResolvedSettings();
      await this.settingsProvider.waitForOrgSettingsHydration();
      settings = await this.settingsProvider.getResolvedSettings();
    } catch (cause) {
      logException(
        cause,
        '[PluginMarketplaceManager] Failed to read org policy'
      );
      return { allowlist: [], error: SETTINGS_UNAVAILABLE_ERROR };
    }
    const error = this.orgPolicyUnavailableError();
    if (error) return { allowlist: [], error };
    const strict = settings.general?.strictKnownMarketplaces;
    // Undefined allowlist means allow-all; adding extras would wrongly narrow it.
    if (strict === undefined) return { allowlist: undefined };

    // Marketplaces the org itself pushes are implicitly sanctioned, so union
    // them into the allowlist. Read the Org level directly so user-added extras
    // cannot widen an org-authoritative allowlist.
    const orgSettings = await this.settingsProvider.getLevelSettings(
      SettingsLevel.Org
    );
    const safeStrictSources = strict.filter(isStableLocalMarketplaceSource);
    const orgExtraSources = Object.values(
      orgSettings.general?.extraKnownMarketplaces ?? {}
    )
      .map((entry) => entry.source)
      .filter(isStableLocalMarketplaceSource);

    return { allowlist: [...safeStrictSources, ...orgExtraSources] };
  }

  /**
   * Until a server load succeeds in this process, the org allowlist is unknown
   * rather than absent, so plugin changes are refused instead of reading it as
   * allow-all. The saved disk snapshot never counts: the user can edit it.
   */
  private orgPolicyUnavailableError(): string | undefined {
    if (this.settingsProvider.getOrgAuthoritySnapshot().authFailed) {
      return CREDENTIAL_REJECTED_ERROR;
    }
    return this.settingsProvider.isOrgPolicyAuthoritative()
      ? undefined
      : SETTINGS_UNAVAILABLE_ERROR;
  }

  private async addMarketplaceToUserSettings(
    name: string,
    source: MarketplaceSource
  ): Promise<void> {
    await this.settingsProvider.updateLevelSettings(SettingsLevel.User, {
      general: { extraKnownMarketplaces: { [name]: { source } } },
    });
  }

  /**
   * The name is looked up in the settings the settings write validates from
   * its own read of settings.json under its lock. An entry another process
   * saved after this one last read its settings is still deleted; a name
   * those settings do not hold is not written.
   */
  private async removeMarketplaceFromUserSettings(name: string): Promise<void> {
    await this.settingsProvider.updateLevelSettings(
      SettingsLevel.User,
      (current) =>
        Object.hasOwn(current.general?.extraKnownMarketplaces ?? {}, name)
          ? { general: { extraKnownMarketplaces: { [name]: undefined } } }
          : current
    );
  }

  private filterActiveMarketplaces(
    marketplaces: MarketplaceRegistration[],
    configured: ReadonlyMap<string, ConfiguredMarketplace> | null
  ): MarketplaceRegistration[] {
    if (!configured) return marketplaces;

    return marketplaces.filter(({ name, entry }) => {
      const expected = getConfiguredMarketplaceByName(configured, name);
      return (
        expected !== undefined &&
        areMarketplaceSourcesEqual(expected.source, entry.source)
      );
    });
  }

  private getConfiguredMarketplacesBestEffort(): Promise<Map<
    string,
    ConfiguredMarketplace
  > | null> {
    return this.readMarketplaceConfigurationBestEffort(() =>
      this.getConfiguredMarketplaces()
    );
  }

  private async readMarketplaceConfigurationBestEffort<T>(
    read: () => Promise<T>
  ): Promise<T | null> {
    try {
      return await read();
    } catch (error) {
      logException(
        error,
        '[PluginMarketplaceManager] Failed to compute configured marketplaces'
      );
      return null;
    }
  }

  private async getConfiguredMarketplaces(): Promise<
    Map<string, ConfiguredMarketplace>
  > {
    return (await this.getResolvedMarketplaceConfiguration()).marketplaces;
  }

  private async getResolvedMarketplaceConfiguration(): Promise<ResolvedMarketplaceConfiguration> {
    const { hierarchy } =
      await this.settingsProvider.getResolvedSettingsSnapshotWithHierarchy();
    return this.resolveMarketplaceConfiguration(hierarchy);
  }

  /**
   * Marketplace declarations, plus a `global` view resolved without project
   * settings. A project allowlist entry can replace the source of a user
   * declaration while keeping its scope, so only `global` says which source
   * org or user settings chose for a registration every project shares.
   */
  private async getMarketplaceDeclarations(): Promise<{
    configured: ReadonlyMap<string, ConfiguredMarketplace>;
    global: ReadonlyMap<string, ConfiguredMarketplace>;
  }> {
    const { hierarchy } =
      await this.settingsProvider.getResolvedSettingsSnapshotWithHierarchy();
    return {
      configured: this.resolveMarketplaceConfiguration(hierarchy).marketplaces,
      global: this.resolveMarketplaceConfiguration(
        hierarchy.filter(({ level }) => level !== SettingsLevel.Project)
      ).marketplaces,
    };
  }

  private resolveMarketplaceConfiguration(
    levels: readonly MarketplaceSettingsLevel[]
  ): ResolvedMarketplaceConfiguration {
    return resolveConfiguredMarketplaces(
      levels,
      this.workingDirectory ?? process.cwd()
    );
  }

  private async getPluginEnablementDecisionsBestEffort(): Promise<Map<
    string,
    PluginEnablementDecision
  > | null> {
    try {
      return resolvePluginEnablementDecisions(
        await this.getPluginEnablementByScope()
      );
    } catch (error) {
      logException(
        error,
        'Failed to compute plugin enablement decisions for installed plugin listing'
      );
      return null;
    }
  }

  private deduplicateInstalledPluginStatuses(
    statuses: InstalledPluginStatus[]
  ): InstalledPluginStatus[] {
    const byPluginId = new Map<string, InstalledPluginStatus>();

    for (const status of statuses) {
      const existing = byPluginId.get(status.id);
      if (
        !existing ||
        this.compareInstalledPluginStatus(status, existing) < 0
      ) {
        byPluginId.set(status.id, status);
      }
    }

    return [...byPluginId.values()];
  }

  private compareInstalledPluginStatus(
    a: InstalledPluginStatus,
    b: InstalledPluginStatus
  ): number {
    if (a.active !== b.active) {
      return a.active ? -1 : 1;
    }

    return (
      (PLUGIN_SCOPE_PRECEDENCE_RANK.get(a.entry.scope) ??
        Number.MAX_SAFE_INTEGER) -
      (PLUGIN_SCOPE_PRECEDENCE_RANK.get(b.entry.scope) ??
        Number.MAX_SAFE_INTEGER)
    );
  }

  /**
   * Toggle-path writer: disabling records an explicit `false` instead of
   * deleting the key. Precedence resolution honors explicit disables, so a
   * deleted key would hand the decision back to another scope's `true` and
   * silently re-activate the plugin, with repeat disables no-oping on the
   * absent key. This writes at the deciding scope, which can differ from the
   * install scope; uninstall (removeEnabledPluginSetting) clears only the
   * install-level key, so a `false` written here at a different scope persists
   * until a later enable at that scope overwrites it with `true`.
   */
  private async writeEnabledPluginSetting(
    pluginId: string,
    enabled: boolean,
    level: SettingsLevel.User | SettingsLevel.Project
  ): Promise<void> {
    // The files, not the cached level: a copy from before another process's
    // write would skip a toggle that has to land.
    const { general } = this.settingsProvider.readSettingsFiles(level);
    if (general?.enabledPlugins?.[pluginId] === enabled) {
      return;
    }

    await this.settingsProvider.updateLevelSettings(level, {
      general: { enabledPlugins: { [pluginId]: enabled } },
    });
  }

  /**
   * Uninstall-path writer: clears the key at the level it is called for.
   * Writing a `false` here instead would outlive the uninstalled plugin and
   * block a future enablement at a lower scope. This only clears that one
   * level; a toggle-written `false` at a different deciding scope (e.g.
   * project settings for a user-installed plugin) is left in place, since
   * clearing a committed project file on a personal uninstall is a separate
   * product decision. Re-enabling at that scope overwrites the residue.
   */
  private async removeEnabledPluginSetting(
    pluginId: string,
    level: SettingsLevel.User | SettingsLevel.Project
  ): Promise<void> {
    // settings.json's own map as the file holds it now: the delete edits that
    // file, whose key a settings.local.json map or a cached level can hide. A
    // file that cannot be loaded shows no absence, so its delete goes to the
    // write, which refuses the file.
    const { settingsJson } = this.settingsProvider.readSettingsFiles(level);
    if (
      settingsJson &&
      !Object.hasOwn(settingsJson.enabledPlugins ?? {}, pluginId)
    ) {
      return;
    }

    await this.settingsProvider.updateLevelSettings(level, {
      general: { enabledPlugins: { [pluginId]: undefined } },
    });
  }

  /**
   * Keyed by registered name so aliases share a fetch. A forced request reuses
   * any earlier attempt that reached git. Resolves to the registration the
   * fetch left, which the installer re-checks under its lock. `acquired`
   * seeds checkouts this sync already fetched, keyed by registered name;
   * with `onlyAcquired`, every other marketplace reads as an error and
   * never reaches git.
   */
  async createMarketplaceRefreshPass(
    policy: OrgPolicy,
    acquired: ReadonlyMap<string, MarketplaceEntry> = new Map(),
    { onlyAcquired = false }: { onlyAcquired?: boolean } = {}
  ): Promise<MarketplaceRefresher> {
    const registry = this.getUserPluginRegistry();
    const service = new MarketplaceService(registry, policy.allowlist);
    // Read once per refresh: the staleness check and the installer's
    // under-lock comparison must see the same commit.
    const snapshot = async (
      marketplace: MarketplaceEntry,
      fetched: boolean
    ): Promise<MarketplaceRefresh> => ({
      marketplace,
      version: await getPluginVersion(marketplace.installLocation, {
        format: 'full',
      }),
      fetched,
    });
    const refreshes = new Map<
      string,
      { automatic: boolean; refresh: Promise<MarketplaceRefresh> }
    >(
      [...acquired].map(([name, marketplace]) => [
        name,
        { automatic: false, refresh: snapshot(marketplace, true) },
      ])
    );
    return async (marketplaceName, { automatic = false } = {}) => {
      const registration =
        await registry.getMarketplaceRegistration(marketplaceName);
      // An unregistered name goes to the service too, which reports it.
      const name = registration?.name ?? marketplaceName;
      const cached = refreshes.get(name);
      if (cached) {
        const settled = await cached.refresh;
        // A failed attempt reached git too, so a forced request reuses it.
        if (
          automatic ||
          !cached.automatic ||
          'error' in settled ||
          settled.fetched
        ) {
          return settled;
        }
      }
      if (onlyAcquired) {
        return { error: 'Marketplace was not part of this update' };
      }
      // A successful fetch always restamps `lastUpdated`; an automatic skip of a
      // fresh registration leaves it untouched.
      const before = registration?.entry.lastUpdated;
      const refresh = service
        .updateMarketplace(name, { automatic })
        .then(async ([result]): Promise<MarketplaceRefresh> => {
          const refreshed = result?.success
            ? await registry.getMarketplaceRegistration(name)
            : null;
          return refreshed
            ? await snapshot(
                refreshed.entry,
                refreshed.entry.lastUpdated !== before
              )
            : {
                error: result?.error ?? MARKETPLACE_UPDATE_ERROR,
                reason: result?.reason,
              };
        });
      refreshes.set(name, { automatic, refresh });
      return await refresh;
    };
  }

  private async updateFromRefresh(
    installer: PluginInstaller,
    refresh: MarketplaceRefresher,
    pluginId: string,
    scope: SettingsLevel | undefined,
    options: {
      automatic?: boolean;
      expectedSource?: MarketplaceSource;
      shouldRepointSiblingScopes?: boolean;
    } = {}
  ): Promise<{
    result: PluginInstallResult;
    refreshed?: Exclude<MarketplaceRefresh, { error: string }>;
  }> {
    const { automatic, ...updateOptions } = options;
    const marketplaceName = parsePluginId(pluginId)?.marketplace;
    if (marketplaceName === undefined) {
      return {
        result: {
          success: false,
          pluginId,
          error: invalidPluginIdError(pluginId),
        },
      };
    }
    const notInstalled = await installer.checkInstalled(pluginId, scope);
    if (notInstalled) return { result: notInstalled };
    const refreshed = await refresh(marketplaceName, { automatic });
    if ('error' in refreshed) {
      return {
        result: {
          success: false,
          pluginId,
          error: refreshed.error,
          reason: refreshed.reason,
        },
      };
    }
    return {
      result: await installer.update(pluginId, scope, {
        ...updateOptions,
        refreshedMarketplace: refreshed.marketplace,
        refreshedVersion: refreshed.version,
      }),
      refreshed,
    };
  }

  private async getPluginInstaller(
    policy: OrgPolicy
  ): Promise<PluginInstaller> {
    const userRegistry = this.getUserPluginRegistry();
    const projectRegistry = this.getProjectPluginRegistry();
    const marketplaceService = new MarketplaceService(
      userRegistry,
      policy.allowlist
    );

    const onPluginEnabled = async (
      pluginId: string,
      enabled: boolean,
      scope: SettingsLevel
    ): Promise<void> => {
      // Org enablement is authored in org settings, which activate the
      // plugin on their own. Mirroring it into user settings would let the
      // synthetic `true` outlive an org retraction and keep the plugin
      // active from user scope. The disable branch still maps Org to User
      // so uninstalls clear synthetic keys written by older versions.
      if (enabled && scope === SettingsLevel.Org) {
        return;
      }
      const level =
        scope === SettingsLevel.Project
          ? SettingsLevel.Project
          : SettingsLevel.User;
      if (enabled) {
        await this.writeEnabledPluginSetting(pluginId, true, level);
      } else {
        await this.removeEnabledPluginSetting(pluginId, level);
      }
    };

    // Project settings come from the repository, so they cannot bind a token.
    const getPluginTokenHosts = async () => {
      const [user, org] = await Promise.all([
        this.settingsProvider.getLevelSettings(SettingsLevel.User),
        this.settingsProvider.getLevelSettings(SettingsLevel.Org),
      ]);
      return {
        ...user.general?.pluginTokenHosts,
        ...org.general?.pluginTokenHosts,
      };
    };

    return new PluginInstaller(
      userRegistry,
      projectRegistry,
      marketplaceService,
      onPluginEnabled,
      getPluginTokenHosts
    );
  }

  private async refreshPluginLoadWarnings(): Promise<PluginLoadWarning[]> {
    // Collected locally and published once: concurrent listings share this
    // manager, so appending to the field across awaits would interleave them.
    const warnings: PluginLoadWarning[] = [];

    let enabledPluginIdsByScope = new Map<SettingsLevel, Set<string>>();
    let configuredMarketplaces:
      | ReadonlyMap<string, ConfiguredMarketplace>
      | undefined;
    let strictPolicyEnabled = false;
    let strictPolicyUnresolvable = false;
    let allowedSources: MarketplaceSource[] | undefined;
    try {
      const configured = await this.getResolvedMarketplaceConfiguration();
      configuredMarketplaces = configured.sources;
      strictPolicyEnabled = configured.strictPolicyEnabled;
      strictPolicyUnresolvable = configured.strictPolicyUnresolvable;
      allowedSources = configured.allowedSources;
    } catch (error) {
      logException(
        error,
        '[PluginMarketplaceManager] Failed to compute configured marketplaces for plugin load warnings'
      );
    }
    try {
      enabledPluginIdsByScope = resolveEnabledPluginIdsByScope(
        await this.getPluginEnablementByScope()
      );
    } catch (error) {
      logException(
        error,
        'Failed to compute enabled plugin IDs for plugin load warnings'
      );
    }

    for (const scope of PLUGIN_SCOPE_PRECEDENCE) {
      try {
        const result = await this.pluginSettingsLoader.load({
          scope,
          enabledPluginIds: enabledPluginIdsByScope.get(scope) ?? new Set(),
          configuredMarketplaces,
          strictPolicyEnabled,
          strictPolicyUnresolvable,
          allowedSources,
        });
        warnings.push(...result.warnings);
      } catch (error) {
        logException(
          error,
          'Failed to load plugin settings (marketplace manager)',
          { name: scope }
        );
      }
    }
    this.pluginLoadWarnings = warnings;
    return warnings;
  }

  /**
   * Explicit per-plugin enablement authored at each installable scope
   * (org/user/project), plus the resolved strict plugin policy level. Other
   * levels (runtime overlay, folder, dynamic config) are excluded: they are
   * not valid registry scopes, and auto-installing for them would persist an
   * entry that fails schema validation and wipes the registry on the next
   * read.
   */
  private async getPluginEnablementByScope(): Promise<PluginEnablement> {
    const { hierarchy } =
      await this.settingsProvider.getResolvedSettingsSnapshotWithHierarchy();
    return buildPluginEnablement(hierarchy);
  }
}
