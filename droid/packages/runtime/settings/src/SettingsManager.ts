/**
 * SettingsManager - Main API for hierarchical settings
 *
 * Singleton that manages settings across multiple hierarchy levels:
 * - user: ~/.factory/
 * - project: <git-root>/.factory/
 * - folder: intermediate .factory/ folders between git root and cwd
 *
 * Provides:
 * - getResolvedSettings(): Merged settings from all levels
 * - getLevelSettings(): Settings from a specific level
 * - updateLevelSettings(): Update and persist settings at a specific level
 * - enableWatching(): Start watching for file changes
 * - disableWatching(): Stop watching for file changes
 *
 * Emits 'settings-changed' event when watched files change.
 */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import { AsyncResource } from 'node:async_hooks';
// The `node:` scheme keeps this the builtin under jsdom-environment consumers,
// where a bare `util` resolves to the browser polyfill, which lacks it.
import { isDeepStrictEqual } from 'node:util';
import * as path from 'path';

import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

import { AUTOMATIONS_DIR_NAME } from '@factory/common/automations';
import {
  CLI_DEFAULT_SETTINGS,
  FactoryFeatureFlags,
} from '@factory/common/feature-flags';
import { FactoryTier } from '@factory/common/organization';
import {
  ManagedSettingsSchema,
  type ManagedSettingsResponse,
  type Settings,
  type AuthoredSettings,
  type ResolvedSettings,
  type GeneralSettings,
  type SettingsResolutionEvent,
} from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { EnvironmentVariable } from '@factory/environment';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  SpanAttribute,
  SpanName,
  StartupOperationOutcome,
  computeStartupStateDigest,
  StartupPhase,
  getStartupTraceRecorder,
  type StartupOperationScope,
} from '@factory/logging/tracing/startup';
import {
  CredentialAvailability,
  getFactoryApiConfig,
  type InitialLoad,
} from '@factory/utils/api';
import { assertNever } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import { CONNECTED_MODEL_PROVIDERS } from '@factory/utils/models';
import { getFirstTaskError, promisePool } from '@factory/utils/promise';
import {
  assertAuthoredSettings,
  createResolutionEvent,
  modelUpgradeFacts,
  resolvedSettings,
  SettingsProvenanceSource,
} from '@factory/utils/settings';

import { AgentSettingsFolder } from './AgentSettingsFolder';
import { AgentSettingsPaths } from './AgentSettingsPaths';
import {
  AutomationSettingsFolder,
  resolveAutomationRootForCwd,
} from './AutomationSettingsFolder';
import {
  AGENT_DIR_NAME,
  AGENTS_DIR_NAME,
  MANAGED_SETTINGS_REMOTE_TIMEOUT_MS,
  ORG_SETTINGS_COLD_WAIT_MS,
  ORG_SETTINGS_FAILED_LOAD_RETRY_MS,
  REQUIRED_RUNTIME_SETTINGS_OVERLAY_ERROR,
  SETTINGS_FILE_NAME,
  LEGACY_SESSION_FIELDS,
  SETTINGS_LOCAL_FILE_NAME,
} from './constants';
import { OrgPolicyAuthority, OrgPolicyStanding, SettingsOrigin } from './enums';
import { FolderSettingsSource } from './FolderSettingsSource';
import { getManagedSettings } from './getManagedSettings';
import { mergeCommands } from './mergeCommands';
import {
  materializeModelProviders,
  withConnectedModelProviders,
} from './ModelProviders';
import {
  fetchOrgPolicy,
  getOrgPolicyOwner,
  resetSharedOrgPolicyOwner,
} from './OrgPolicyOwner';
import {
  loadOrgSettingsDiskCache,
  resolveOrgSettingsIdentity,
  writeOrgSettingsDiskCache,
} from './orgSettingsDiskCache';
import {
  buildPluginEnablement,
  PluginSettingsLoader,
  readPluginPolicyFlags,
  resolveConfiguredMarketplaces,
  resolveEnabledPluginIdsByScope,
} from './PluginSettingsLoader';
import {
  getRuntimeSettingsPathFromEnv,
  hasTrustedRuntimeSettingsSource,
  loadRuntimeSettingsOverlay,
} from './RuntimeSettingsOverlay';
import { resolveSandboxPath } from './sandbox-paths';
import {
  migrateLegacyRoutedModelVisibility,
  normalizeGeneralSettings,
  parseGeneralSettingsSection,
} from './SettingsParsing';
import { SettingsPaths } from './SettingsPaths';
import {
  defaultSettings,
  mergeSkills,
  mergeUpdates,
  resolveSettingsSnapshot,
  transformManagedSettingsToSettings,
} from './SettingsResolver';
import { resolveOrgSettingsSource } from './startupTelemetry';
import { resolveSettingsFileLockPath } from './userSettingsFiles';
import { getCachedEnterpriseStatus } from '../../auth/src/auth/common/cache';
import { hasPersistedCredentialsSync } from '../../auth/src/credentials/presence';
import { withFileLock } from '../../auth/src/storage/common/fileLock';
import {
  getProcessEnvironment,
  getProcessEnvironmentVariable,
  setProcessEnvironmentVariable,
} from '../../environment/src';
import {
  fetchDynamicConfigs,
  getDynamicConfig,
  getFeatureFlagsGeneration,
  getFlag,
  subscribeFeatureFlagChanges,
} from '../../feature-flags/src';
import { isMissingFileError } from '../../json-store/src';
import { getSystemManagedSettingsPath } from '../../managed-settings/src';

import type {
  ConnectedModelProviderEntry,
  RawAuthoredSettingsPatch,
  RuntimeSettingsOverlayOptions,
  LegacyModelUpgradeLayerProvider,
  LoadedSettingsFolder,
  MarketplacePolicyState,
  OrgAuthoritySnapshot,
  OrgPolicyLoadResult,
  OrgPolicyRequestContext,
  OrgPolicySource,
  OrgSettingsDiskCachePayload,
  OrgSettingsIdentity,
  PluginSettingsLocalMetadata,
  RawSettingsMutationCommitCheck,
  RawSettingsMutationOptions,
  RawSettingsMutationResult,
  ResolvedSettingsSnapshot,
  SettingsAttributionLevel,
  SettingsChangedEvent,
  SettingsFolderFactory,
  SettingsHierarchyLevel,
  SettingsRefreshOptions,
  SettingsHierarchyStartupOptions,
  SettingsUpdater,
  SettingsFileCommit,
  SkillSettingsHierarchyLevel,
  WorkspaceTrustResolution,
} from './types';

// =============================================================================
// Helpers
// =============================================================================

// The raw Factory defaults a dynamic config level was built from, and the
// flags generation current when their fetch started.
type DynamicConfigSource = { raw: unknown; generation: number };

function readSettingsFeatureFlags() {
  return {
    byokProviders: getFlag(FactoryFeatureFlags.ByokProviders),
    connectedModelProviders: CONNECTED_MODEL_PROVIDERS.map((provider) =>
      getFlag(provider.featureFlag)
    ),
    customModelEnvAllowlist: getFlag(
      FactoryFeatureFlags.EnforceCustomModelEnvBaseUrlAllowlist
    ),
    pluginPolicy: readPluginPolicyFlags(),
    tuiDefaults: {
      streamAssistantResponses: true,
      showThinkingInMainView: true,
    },
  };
}

function dynamicConfigLevelFrom(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object') return {};
  const parsed = ManagedSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    logWarn('[SettingsManager] Failed to parse dynamic config', {
      cause: parsed.error.format(),
    });
    return {};
  }
  if (Object.keys(parsed.data).length === 0) return {};
  const settings = transformManagedSettingsToSettings(parsed.data);
  // Dynamic config is a defaults channel, not a delivery channel for
  // executable hook config; org-managed settings are the only remote source
  // of hooks. The schema accepts hooks because it is shared with the
  // org-managed sources, so strip them here.
  delete settings.hooks;
  // Same discipline for strictEnabledPlugins: policy resolution already
  // ignores this level (it has no canonical settings origin), so this strip
  // only keeps a Factory-authored value out of merged settings output, where
  // it would read as org/project/user-authored policy.
  delete settings.general?.strictEnabledPlugins;
  return settings;
}

/**
 * True when `error` is the sandbox required-overlay failure raised by
 * {@link SettingsManager}. Startup code rethrows this to abort (exit non-zero)
 * rather than continuing with default settings.
 */
export function isRequiredRuntimeSettingsOverlayError(
  error: unknown
): error is MetaError {
  return (
    error instanceof MetaError &&
    error.message === REQUIRED_RUNTIME_SETTINGS_OVERLAY_ERROR
  );
}

/**
 * Replace `${VAR}` references in a value string with values from the given
 * environment snapshot. Unresolved references become empty strings.
 */
function interpolateEnvValue(
  value: string,
  env: Record<string, string | undefined>
): string {
  return value.replace(
    /\$\{([^}]+)\}/g,
    (_match, varName: string) => env[varName] ?? ''
  );
}

// =============================================================================
// Types
// =============================================================================

interface SettingsManagerOptions {
  workingDirectory?: string;
  runtimeSettingsPath?: string;
  runtimeSettingsOverlay?: RuntimeSettingsOverlayOptions;
  environment?: {
    getAll: typeof getProcessEnvironment;
    set: typeof setProcessEnvironmentVariable;
  };
}

// Scoped SettingsManager instances still target shared settings files. Keep
// read-modify-write serialization process-wide so concurrent agents cannot
// overwrite each other's updates.
const settingsWriteLocks = new Map<string, Promise<unknown>>();

type OrgSettingsSource = ReturnType<typeof resolveOrgSettingsSource>;

interface RawSettingsJsonMutationResult<T> extends Pick<
  RawSettingsMutationOptions,
  'beforeCommit' | 'edits'
> {
  patch: RawAuthoredSettingsPatch;
  result: T;
  /**
   * Last-moment ownership/deadline guard evaluated inside the write lock
   * immediately before the atomic settings.json commit. Returning a
   * rejection reason declines the write; the reason is carried back to the
   * caller on the rejected write result.
   */
  commitCheck?: RawSettingsMutationCommitCheck;
}

// =============================================================================
// SettingsManager Class
// =============================================================================

/**
 * SettingsManager - Singleton for hierarchical settings management
 *
 * Extends EventEmitter to emit 'settings-changed' events when file watching is enabled.
 */
/**
 * Records one settings startup region as a startup trace operation.
 * The duration lives only on the recorder record; the CLI projection layer
 * emits the corresponding frozen `cli_startup_settings_*` metric from it.
 */
async function recordSettingsStartupPhase<T>(
  phase:
    | StartupPhase.SettingsLocal
    | StartupPhase.SettingsOrg
    | StartupPhase.SettingsDynamicConfig
    | StartupPhase.SettingsReady,
  operation: () => Promise<T>,
  startupOperation?: StartupOperationScope
): Promise<T> {
  const recorder = getStartupTraceRecorder();
  const operationScope =
    startupOperation ??
    recorder.openOperation({
      name: SpanName.CLI_STARTUP_PHASE,
      phase,
    });
  try {
    const result = await operationScope.runInContext(operation);
    // The fetched settings level is the canonical state for this phase:
    // fingerprint it (hash only, never content) so TUI-vs-worker divergence
    // is measurable per session (CLI-1963 step 1). Best-effort by
    // construction; a failed digest never fails the phase.
    const stateDigest = await computeStartupStateDigest(result);
    operationScope.end({
      outcome: StartupOperationOutcome.Success,
      ...(stateDigest !== undefined
        ? {
            attributes: {
              [SpanAttribute.FACTORY_STARTUP_STATE_DIGEST]: stateDigest,
            },
          }
        : {}),
    });
    return result;
  } catch (error) {
    operationScope.end({
      outcome: StartupOperationOutcome.Error,
    });
    throw error;
  }
}

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(
    ([key, value]) => key.toLowerCase() === 'authorization' && value !== ''
  );
}

/**
 * True only when no login is stored and the API config resolves headers that
 * carry no credential. A stored login that cannot be read (an unavailable
 * keyring) also yields bare headers, and must not be treated as signed out:
 * its credential availability decides whether policy is requested.
 */
async function isSignedOut(timeoutMs: number): Promise<boolean> {
  if (hasPersistedCredentialsSync()) return false;
  const getHeaders = getFactoryApiConfig()?.getHeaders;
  if (!getHeaders) return false;
  const headers = await withTimeout(getHeaders(), timeoutMs).catch(
    () => undefined
  );
  return headers !== undefined && !hasAuthorizationHeader(headers);
}

/**
 * Outcome of a full org load. Deliberately side-effect-free: the tier, the
 * disk snapshot, and the sticky auth classification are DESCRIBED here and
 * APPLIED only by the identity-guarded commit (onOrgSettingsLoaded), never
 * by the load itself.
 */
interface OrgLoadResult {
  settings: Settings;
  /** Tier reported by the API, when the source consulted it. */
  orgTier?: FactoryTier | null;
  /** Server-derived CMEK verdict; never taken from managed settings or disk. */
  cmekEnabled?: boolean;
  /** SWR snapshot to persist (API success under a resolved identity). */
  persist?: OrgSettingsDiskCachePayload;
  /** The API rejected this credential with 401/403 (sticky until re-auth). */
  authFailed?: boolean;
  /** No credential, so a persisted snapshot belongs to nobody current. */
  signedOut?: boolean;
  /**
   * The remote source failed (network error, non-OK status, unparseable or
   * schema-invalid payload) and `settings` is a placeholder, not an
   * authoritative statement of empty policy. The commit must not overwrite
   * last-known-good state with it.
   */
  degraded?: boolean;
}

interface SettingsResolutionCacheEntry {
  readonly snapshot: ResolvedSettingsSnapshot;
  readonly hierarchy: readonly SettingsHierarchyLevel[];
  readonly attribution: readonly SettingsAttributionLevel[];
  readonly trustKey: string;
  /** Org authority the legacy-model upgrade layer was derived under. */
  readonly orgPolicyAuthoritative: boolean;
  /** Flag generation the layer's replacement check read model flags at. */
  readonly featureFlagsGeneration: number;
  readonly legacyModelUpgradeProviderGeneration: number;
}

let legacyModelUpgradeLayerProvider: LegacyModelUpgradeLayerProvider | null =
  null;
let legacyModelUpgradeProviderGeneration = 0;

/**
 * Install the process-wide provider of the legacy-model upgrade layer. The
 * replacement check needs the host's model catalog, which this package
 * cannot resolve itself. Every manager re-resolves on its next read.
 */
export function setLegacyModelUpgradeLayerProvider(
  provider: LegacyModelUpgradeLayerProvider | null
): void {
  if (legacyModelUpgradeLayerProvider === provider) return;
  legacyModelUpgradeLayerProvider = provider;
  legacyModelUpgradeProviderGeneration += 1;
}

function findLegacyModelUpgradeLayer(
  hierarchy: readonly SettingsHierarchyLevel[]
): Settings | undefined {
  return hierarchy.find(
    ({ origin }) => origin === SettingsOrigin.LegacyModelUpgrade
  )?.settings;
}

/**
 * The attribution view of a resolved hierarchy, built once per resolution
 * and handed to every reader as the same frozen rows. The array, each row,
 * and each row's `settings` wrapper are frozen; the family objects inside
 * are the level's own and are shared with the merged snapshot, as they
 * always were.
 */
function toAttributionView(
  hierarchy: readonly SettingsHierarchyLevel[]
): readonly SettingsAttributionLevel[] {
  // The upgrade layer restates a value some other level owns; attributing it
  // would report the setting as locked by a runtime overlay.
  return Object.freeze(
    hierarchy
      .filter(({ origin }) => origin !== SettingsOrigin.LegacyModelUpgrade)
      .map(
        ({
          level,
          origin,
          folderPath,
          label,
          modelCatalog,
          settings: { general, hooks, mcp, outputStyles },
        }): SettingsAttributionLevel =>
          Object.freeze({
            level,
            origin,
            folderPath,
            label,
            modelCatalog,
            settings: Object.freeze({ general, hooks, mcp, outputStyles }),
          })
      )
  );
}

interface SettingsResolutionInflight {
  readonly epoch: number;
  readonly trustKey: string;
  readonly promise: Promise<SettingsResolutionCacheEntry>;
}

interface LocalSettingsHierarchy {
  cwd: string;
  orgSource: OrgSettingsSource;
  localOrg: Settings | undefined;
  runtime: Settings | null;
  automation: Settings;
  user: LoadedSettingsFolder;
  userAgent: Settings;
  folders: Array<{
    path: string;
    settings: Settings;
    layers: LoadedSettingsFolder['layers'];
  }>;
  project: LoadedSettingsFolder;
  projectAgent: Settings;
  pluginMetadata: PluginSettingsLocalMetadata;
}

interface PluginSettingsLevels {
  org: Settings;
  project: Settings;
  user: Settings;
}

const EMPTY_PLUGIN_LEVELS: PluginSettingsLevels = {
  org: {},
  project: {},
  user: {},
};

function isRemoteOrgSettingsSource(source: OrgSettingsSource): boolean {
  return source === 'api' || source === 'custom-url';
}

// Module-level factories: FolderSettingsSource shares one folder (and one
// watcher) per factory and path, and a per-call closure would defeat that.
const createAgentSettingsFolder: SettingsFolderFactory = (folderPath) =>
  new AgentSettingsFolder(folderPath);

const createAutomationSettingsFolder: SettingsFolderFactory = (folderPath) =>
  new AutomationSettingsFolder(folderPath);

export class SettingsManager extends EventEmitter {
  private connectedModelProviders: readonly ConnectedModelProviderEntry[] = [];

  /** Connected providers discovered by a read-only host, never persisted. */
  setConnectedModelProviders(
    providers: readonly ConnectedModelProviderEntry[]
  ): void {
    this.connectedModelProviders = providers;
    this.invalidateResolved();
  }

  // eslint-disable-next-line no-use-before-define
  private static instance: SettingsManager | null = null;

  /**
   * Static so re-created managers (tests, resets) cannot re-emit: the
   * CLI_STARTUP_SETTINGS_* metrics measure process startup, but
   * getSettingsHierarchyWithAttribution also runs on every resolved-settings
   * cache miss/refresh (MCP, plugins, settings edits), which made these two
   * of the highest-volume product metrics before this guard (AC-758).
   */
  private static hasEmittedStartupSettingsLatency = false;

  private paths: SettingsPaths;

  private agentPaths: AgentSettingsPaths;

  // user level ~/.factory sources
  private userFolderSource: FolderSettingsSource | null = null;

  // user level ~/.agent and ~/.agents folder sources
  private userAgentFolderSources: Map<string, FolderSettingsSource> = new Map();

  // project level .factory folder sources
  private projectFolderSource: FolderSettingsSource | null = null;

  // project level .agent and .agents folder sources
  private projectAgentFolderSources: Map<string, FolderSettingsSource> =
    new Map();

  // automation-level skills source (scaffold dir owning this session, if any)
  private automationFolderSource: FolderSettingsSource | null = null;

  // Scaffold path of the automation owning the active session, pushed by the
  // session host from the session's automation run tag (null = none).
  private sessionAutomationPath: string | null = null;

  // Memoized automation scaffold path; undefined = not yet resolved,
  // null = resolved to "this session has no owning automation".
  private automationPathMemo: string | null | undefined;

  private folderSources: Map<string, FolderSettingsSource> = new Map();

  private agentFolderSources: Map<string, FolderSettingsSource> = new Map();

  private resolvedCache: SettingsResolutionCacheEntry | null = null;

  private resolvedCacheInflight: SettingsResolutionInflight | null = null;

  private workspaceTrustRoot: string | null = null;

  // Monotonic invalidation epoch for the resolved cache. Async resolutions
  // snapshot it before merging and skip the cache write when an invalidation
  // landed mid-resolution, so a stale hierarchy can never overwrite a newer
  // invalidation.
  private resolvedCacheEpoch = 0;

  // Org settings cache (loaded from server via getManagedSettings)
  private orgSettingsCache: Settings | null = null;

  // In-flight org settings load shared by concurrent settings hierarchy reads
  private orgSettingsInflight: Promise<Settings> | null = null;

  // True while the observable org value is provisional rather than committed
  // by an authoritative load: the cold-race timeout committed {} (loadOrgLevel
  // catch), or a degraded load resolved hydration waiters with {} off a null
  // cache. A degraded completion releases a provisional cache so the next
  // resolution retries the full load, and the authoritative commit uses this
  // to correct resolutions that served the provisional value even though the
  // cache is null by then. Never set by the sticky-authFailed {} pin, which
  // deliberately holds until notifyAuthRefreshed().
  private orgSettingsCacheProvisional = false;

  // Sticky flag set when the managed-settings API rejects with 401/403.
  // While set, loadOrgLevel skips the API and resolves to {} until an explicit
  // auth-success signal (notifyAuthRefreshed) clears it. Prevents the
  // org-settings 401 retry storm tracked in FAC-20543. Not cleared by
  // refresh() / invalidateCache(Org) — those reset the value cache only.
  private orgSettingsAuthFailed = false;

  // Completion time of the last degraded org load. While within the retry
  // floor, loadOrgLevel serves the degraded resolution without starting
  // another load: a degraded completion releases the cache so the *next*
  // resolution retries, and without a floor that retry cadence is owned by
  // whoever reads settings (a per-message sync loop turns it into a
  // continuous refetch storm). Explicit re-pulls (refetchOrgSettings) and
  // credential changes (notifyAuthRefreshed, refresh) bypass or clear it.
  private orgSettingsDegradedAtMs: number | null = null;

  private orgSettingsAuthGeneration = 0;

  // Advances past 'pending' once a full (uncached) org load completed for
  // the current auth generation. While 'pending', resolutions may be serving
  // the disk SWR snapshot or the bounded-race fallback; authority consumers
  // join waitForOrgSettingsHydration() instead of trusting the resolved
  // value. 'degraded' (failed load) never demotes an earlier 'authoritative'.
  private orgSettingsAuthority: OrgPolicyAuthority = OrgPolicyAuthority.Pending;

  // Monotonic count of authoritative org-load commits; refetchOrgSettings
  // compares it across a forced re-pull to report freshness, which overall
  // authority cannot (an earlier authoritative load survives a degraded
  // re-pull by design).
  private orgSettingsAuthoritativeLoads = 0;

  private sharedOrgPolicySource: OrgPolicySource | undefined;

  private forceOrgPolicyReload = false;

  private disposed = false;

  // Monotonic org-authority commit counter: advanced by every transition of
  // the authority state (value commit, authority/authFailed change, tier
  // commit, credential/refresh reset). Snapshot consumers compare it to
  // detect that a propagation pass predates the latest commit.
  private orgAuthorityVersion = 0;

  // In-flight dynamic-config load joined by every resolution until it
  // commits; nulled by refresh()/auth reset so a superseded load cannot.
  private dynamicConfigInflight: Promise<Settings> | null = null;

  // Org tier (loaded from server via getManagedSettings)
  private orgTier: FactoryTier | null | undefined;

  private orgCmekEnabled: boolean | undefined;

  // Dynamic config cache (loaded from Statsig via feature-flags API)
  private dynamicConfigCache: Settings | null = null;

  private dynamicConfigSource: DynamicConfigSource | null = null;

  // The one pending re-read the flag-commit listener owns. A trigger that
  // finds it set returns, so a commit emits at most once however many
  // times the listener runs while the re-read is in flight.
  private dynamicConfigRecovery: Promise<void> | null = null;

  // Runtime settings overlay cache (loaded from --settings path)
  private runtimeSettingsCache: Settings | null = null;

  // Keys this manager set from an org env block. Owned keys may be
  // overwritten or removed by later block applications; preexisting
  // user/system environment variables never are.
  private appliedEnvBlockKeys = new Set<string>();

  // When true, skip fetching Statsig dynamic config entirely
  dynamicConfigDisabled = false;

  // File watching
  private watchingEnabled = false;

  // The flag values the last hierarchy resolution consumed.
  // Startup may resolve against the stale-while-revalidate snapshot; the
  // refresh commit that changes any of them must re-resolve, or the session
  // retains stale policy or defaults for its lifetime.
  private settingsFeatureFlags: ReturnType<
    typeof readSettingsFeatureFlags
  > | null = null;

  private unsubscribeFeatureFlagChanges: (() => void) | null = null;

  private unsubscribeAuthChanges: (() => void) | null = null;

  private pluginSettingsLoader: PluginSettingsLoader;

  private workingDirectory?: string;

  private runtimeSettingsPath?: string;

  private readonly runtimeSettingsOverlay?: RuntimeSettingsOverlayOptions;

  private readonly environment: NonNullable<
    SettingsManagerOptions['environment']
  >;

  private readonly ownsEnvironment: boolean;

  // Folder watchers, debounce timers, and in-flight loads inherit the async
  // context of whichever caller first touched them (for a shared manager that
  // can be a short-lived in-process agent session). Emitting from the
  // construction context keeps listeners from running inside, and scheduling
  // follow-up work in, an async context that may already be disposed.
  private readonly emitContext = new AsyncResource('SettingsManager');

  constructor(options: SettingsManagerOptions = {}) {
    super();
    this.environment = options.environment ?? {
      getAll: getProcessEnvironment,
      set: setProcessEnvironmentVariable,
    };
    this.ownsEnvironment = options.environment !== undefined;
    this.workingDirectory = options.workingDirectory;
    this.runtimeSettingsPath = options.runtimeSettingsPath;
    this.runtimeSettingsOverlay = options.runtimeSettingsOverlay;
    this.paths = new SettingsPaths({
      workingDirectory: options.workingDirectory,
    });
    this.agentPaths = new AgentSettingsPaths({
      workingDirectory: options.workingDirectory,
    });
    this.pluginSettingsLoader = new PluginSettingsLoader(this.paths);
  }

  /**
   * Get the singleton instance
   */
  static getInstance(): SettingsManager {
    if (!SettingsManager.instance) {
      SettingsManager.instance = new SettingsManager();
    }
    return SettingsManager.instance;
  }

  /**
   * Create a non-singleton SettingsManager scoped to an explicit working directory.
   * Use this when resolving settings for a directory other than `process.cwd()`
   * (e.g. plugin sync for a foreign directory during a cwd change).
   */
  static createForWorkingDirectory(
    workingDirectory: string,
    runtimeSettingsPath?: string
  ): SettingsManager {
    return new SettingsManager({ workingDirectory, runtimeSettingsPath });
  }

  /**
   * Reset the singleton instance (for testing)
   */
  static resetInstance(): void {
    if (SettingsManager.instance) {
      SettingsManager.instance.dispose();
    }
    SettingsManager.instance = null;
    resetSharedOrgPolicyOwner();
  }

  /** Release subscriptions and listeners owned by this settings resolver. */
  dispose(): void {
    if (this.ownsEnvironment) this.applyEnvBlock({});
    this.disposed = true;
    this.sharedOrgPolicySource?.dispose();
    this.sharedOrgPolicySource = undefined;
    this.unsubscribeAuthChanges?.();
    this.unsubscribeAuthChanges = null;
    // A disposed loader may finish for other subscribers, but not commit
    // back into this manager, retry, or reinstall listeners.
    this.orgSettingsInflight = null;
    this.dynamicConfigInflight = null;
    this.dynamicConfigRecovery = null;
    this.disableWatching();
    this.unsubscribeFeatureFlagChanges?.();
    this.unsubscribeFeatureFlagChanges = null;
    // Outstanding authority waits must settle (they reject on a disposed
    // manager) before their listeners are dropped, or they hang forever.
    this.emit('org-authority-changed');
    this.removeAllListeners();
  }

  // ===========================================================================
  // File Watching
  // ===========================================================================

  /**
   * Enable file watching for all settings folders.
   * Emits 'settings-changed' event when files change.
   */
  enableWatching(): void {
    if (this.watchingEnabled) return;
    this.watchingEnabled = true;

    // Enable watching on existing instances
    this.userFolderSource?.startWatching();
    this.userAgentFolderSources.forEach((source) => source.startWatching());
    this.projectFolderSource?.startWatching();
    this.projectAgentFolderSources.forEach((source) => source.startWatching());
    this.folderSources.forEach((source) => source.startWatching());
    this.agentFolderSources.forEach((source) => source.startWatching());
    this.automationFolderSource?.startWatching();

    // Feature flags are the other external source a resolution depends on.
    // The subscription outlives file watching: ACP and stream-jsonrpc stop
    // the file watchers for the process lifetime, and settings must keep
    // tracking flag commits regardless. Reconcile once on subscribe: a commit
    // that landed between the startup resolution and this call would
    // otherwise go unobserved.
    this.unsubscribeFeatureFlagChanges ??= subscribeFeatureFlagChanges(() =>
      this.reconcileSettingsFeatureFlags()
    );
    this.reconcileSettingsFeatureFlags();
  }

  /**
   * Disable file watching for all settings folders. Flag reconciliation
   * stays subscribed; it is released with the instance.
   */
  disableWatching(): void {
    if (!this.watchingEnabled) return;
    this.watchingEnabled = false;

    // Disable watching on all instances
    this.userFolderSource?.stopWatching();
    this.userAgentFolderSources.forEach((source) => source.stopWatching());
    this.projectFolderSource?.stopWatching();
    this.projectAgentFolderSources.forEach((source) => source.stopWatching());
    this.folderSources.forEach((source) => source.stopWatching());
    this.agentFolderSources.forEach((source) => source.stopWatching());
    this.automationFolderSource?.stopWatching();
  }

  /**
   * Re-resolve when a flag commit changes the policy or defaults the last
   * resolution consumed. Value-identical commits (the common SWR shape) and
   * commits before a dynamic level is cached are no-ops: the next resolution
   * reads the fresh values itself. Changed policy flags apply at once;
   * changed Factory defaults are re-read through the flags service first and
   * apply when the re-read commits, so a commit that changes both emits
   * twice. Policy never waits on the re-read: a hook the new policy disallows
   * would keep running until it answered.
   */
  private reconcileSettingsFeatureFlags(): void {
    if (
      this.dynamicConfigRecovery === null &&
      this.dynamicConfigCache !== null &&
      this.isDynamicConfigStale(this.dynamicConfigSource)
    ) {
      const recovery: Promise<void> = this.recoverDynamicConfig(
        () => this.dynamicConfigRecovery === recovery,
        this.dynamicConfigCache
      );
      this.dynamicConfigRecovery = recovery;
    }
    // Policy is compared against the inputs the first resolution recorded.
    if (this.settingsFeatureFlags === null) return;
    // Emitted last: a throwing subscriber must not prevent the re-read.
    this.applySettingsInputs(false);
  }

  /**
   * Re-read until the published level is current. A commit that lands while
   * this recovery owns the slot applies its flags from the listener; its
   * defaults are drained here before ownership is released and the one
   * defaults event is emitted.
   */
  private async recoverDynamicConfig(
    isOwner: () => boolean,
    previous: Settings
  ): Promise<void> {
    try {
      let level = await this.getOrStartDynamicConfigLoad();
      while (
        isOwner() &&
        this.dynamicConfigCache === level &&
        this.isDynamicConfigStale(this.dynamicConfigSource)
      ) {
        level = await this.getOrStartDynamicConfigLoad();
      }
      if (!isOwner()) return;
      this.dynamicConfigRecovery = null;
      // Cache identity proves the load committed and nothing (refresh, auth
      // reset, dispose) superseded it meanwhile.
      if (!this.disposed && this.dynamicConfigCache === level) {
        this.applySettingsInputs(!isDeepStrictEqual(level, previous));
      }
    } catch (error) {
      // The flags service guards its synchronous listeners; this emission
      // runs after that dispatch returned, so a throwing subscriber lands
      // here instead of as an unhandled rejection.
      logWarn('[SettingsManager] Dynamic config recovery failed', {
        cause: error,
      });
    } finally {
      if (isOwner()) this.dynamicConfigRecovery = null;
    }
  }

  private applySettingsInputs(dynamicChanged: boolean): void {
    const current = readSettingsFeatureFlags();
    const flagsChanged = !isDeepStrictEqual(current, this.settingsFeatureFlags);
    if (!flagsChanged && !dynamicChanged) {
      void this.reconcileLegacyModelUpgradeLayer();
      return;
    }
    this.settingsFeatureFlags = current;
    this.invalidateResolved();
    const event: SettingsChangedEvent = { level: SettingsLevel.Dynamic };
    this.emitSettingsChanged(event);
  }

  /**
   * Check if file watching is currently enabled
   */
  isWatchingEnabled(): boolean {
    return this.watchingEnabled;
  }

  // ===========================================================================
  // Reading
  // ===========================================================================

  /**
   * Get fully resolved settings (merged from all levels).
   * Returns cached value if available, otherwise loads from disk.
   */
  async getResolvedSettings(): Promise<ResolvedSettings> {
    return (await this.getOrResolveSettingsCache()).snapshot.settings;
  }

  /**
   * Resolve normal settings and ordered permission-rule sources atomically.
   */
  async getResolvedSettingsSnapshot(): Promise<ResolvedSettingsSnapshot> {
    return (await this.getOrResolveSettingsCache()).snapshot;
  }

  /**
   * Get fully resolved settings with a resolution chain tracking how
   * session default settings were resolved from each hierarchy level.
   */
  async getResolvedSettingsWithChain(): Promise<{
    settings: ResolvedSettings;
    resolutionChain: SettingsResolutionEvent[];
  }> {
    const snapshot = await this.getResolvedSettingsSnapshot();
    return {
      settings: snapshot.settings,
      resolutionChain: [...snapshot.resolutionChain],
    };
  }

  /**
   * Apply a trusted env block to the owner's environment (process.env by default).
   * Never overwrites variables that were already present in the environment
   * before any block was applied, but keys this manager itself set are
   * owned: a later block (late org hydration, re-auth) may update them, and
   * keys that disappeared from the block are removed so a stale org value
   * does not outlive the policy that introduced it.
   * Callers must pass the env block from a trusted source (org-managed
   * settings) to prevent untrusted project/folder configs from injecting
   * arbitrary environment variables.
   */
  applyEnvBlock(envBlock: Record<string, string>): void {
    if (this.disposed) return;
    let removedCount = 0;
    for (const key of [...this.appliedEnvBlockKeys]) {
      if (!(key in envBlock)) {
        this.environment.set(key, undefined);
        this.appliedEnvBlockKeys.delete(key);
        removedCount++;
      }
    }

    // Snapshot the environment before applying so interpolation only resolves
    // against pre-existing system variables, not other env block keys
    // (including owned keys set by a previous application).
    const currentEnvironment = this.environment.getAll();
    const snapshot = { ...currentEnvironment };
    for (const key of this.appliedEnvBlockKeys) {
      delete snapshot[key];
    }

    let appliedCount = 0;
    for (const [key, value] of Object.entries(envBlock)) {
      const owned = this.appliedEnvBlockKeys.has(key);
      const current = currentEnvironment[key];
      if (!owned && current !== undefined) continue;
      const interpolated = interpolateEnvValue(value, snapshot);
      if (current !== interpolated) {
        this.environment.set(key, interpolated);
        appliedCount++;
      }
      this.appliedEnvBlockKeys.add(key);
    }

    // Counts only: org-managed env key names can encode org-internal
    // infrastructure details, which telemetry must treat as opaque.
    if (appliedCount > 0) {
      logInfo('[SettingsManager] Applied env block variables', {
        count: appliedCount,
      });
    }
    if (removedCount > 0) {
      logInfo('[SettingsManager] Removed env block variables', {
        count: removedCount,
      });
    }
  }

  /**
   * Get settings from a specific level
   */
  async getLevelSettings(
    level: SettingsLevel,
    folderPath?: string
  ): Promise<ResolvedSettings> {
    await this.discoverPaths();

    switch (level) {
      case SettingsLevel.Org:
        return resolvedSettings(await this.loadOrgLevel());
      case SettingsLevel.User:
        return resolvedSettings(await this.loadUserLevelSettings());
      case SettingsLevel.Project:
        return resolvedSettings(await this.loadProjectLevelSettings());
      case SettingsLevel.Folder:
        if (!folderPath) {
          throw new MetaError('folderPath is required for folder level');
        }
        return resolvedSettings(await this.loadFolderLevelByPath(folderPath));
      default:
        throw new MetaError('Unknown settings level');
    }
  }

  // ===========================================================================
  // Writing
  // ===========================================================================

  private async _withWriteLock<T>(
    level: SettingsLevel,
    folderPath: string | undefined,
    fn: (source: FolderSettingsSource | undefined) => Promise<T>
  ): Promise<T> {
    // Bind the source before yielding: a same-tick refresh can reset path discovery.
    const paths = this.paths.getPathsSync();
    const settingsFolderPath =
      level === SettingsLevel.User
        ? paths.userPath
        : level === SettingsLevel.Project
          ? paths.projectPath
          : level === SettingsLevel.Folder
            ? folderPath
            : undefined;
    const source =
      level === SettingsLevel.User
        ? this.getOrCreateUserSource()
        : level === SettingsLevel.Project && settingsFolderPath
          ? this.getOrCreateProjectSource()
          : level === SettingsLevel.Folder && settingsFolderPath
            ? this.getOrCreateFolderSource(settingsFolderPath)
            : undefined;
    const key = `${level}:${settingsFolderPath ?? ''}`;
    const prev = settingsWriteLocks.get(key) ?? Promise.resolve();
    const withDiskLock = async (): Promise<T> => {
      if (!settingsFolderPath) {
        // Let the operation report its existing invalid-level/path error.
        return await fn(source);
      }
      // All manager writers share this lock, including whole-file updates.
      // Acquire before the fresh read and callback; the I/O layer must not
      // reacquire it, and readers never need it.
      return await withFileLock(
        resolveSettingsFileLockPath(
          path.join(settingsFolderPath, SETTINGS_FILE_NAME)
        ),
        async () => await fn(source)
      );
    };
    const next = prev.then(withDiskLock, withDiskLock);
    settingsWriteLocks.set(key, next);
    const removeSettledLock = () => {
      if (settingsWriteLocks.get(key) === next) {
        settingsWriteLocks.delete(key);
      }
    };
    void next.then(removeSettledLock, removeSettledLock);
    return await next;
  }

  /**
   * Update settings at a specific level and persist to disk.
   * Serialized across processes by the destination folder to prevent
   * concurrent writes from clobbering each other. A functional updater can
   * return the exact current settings object to skip persistence.
   * Its first argument is a validated authored read view; its second is the
   * fresh effective level. The unnormalized write base stays private.
   * onCommitted observes the normalized shared file, never its local overlay,
   * only after persistence succeeds. Its values must be projected before logging.
   */
  async updateLevelSettings(
    level: SettingsLevel,
    updates: SettingsUpdater,
    folderPath?: string,
    onCommitted?: (commit: SettingsFileCommit) => void
  ): Promise<void> {
    assertAuthoredSettings(updates);
    return await this._withWriteLock(
      level,
      folderPath,
      async (lockedSource) => {
        let folderSource: FolderSettingsSource;
        let currentData: AuthoredSettings;

        // Re-read under the lock so a sibling process's edits are not lost.
        switch (level) {
          case SettingsLevel.Org:
            throw new MetaError(
              'Org settings cannot be updated locally - they are managed via the server'
            );
          case SettingsLevel.User:
            if (!lockedSource)
              throw new MetaError('User settings path not found');
            folderSource = lockedSource;
            folderSource.invalidate();
            currentData = await folderSource.load();
            break;
          case SettingsLevel.Project:
            if (!lockedSource) {
              throw new MetaError(
                'Cannot update project settings: no project directory found'
              );
            }
            folderSource = lockedSource;
            folderSource.invalidate();
            currentData = await folderSource.load();
            break;
          case SettingsLevel.Folder:
            if (!folderPath) {
              throw new MetaError('folderPath is required for folder level');
            }
            if (!lockedSource)
              throw new MetaError('Folder settings path not found');
            folderSource = lockedSource;
            folderSource.invalidate();
            currentData = await folderSource.load();
            break;
          default:
            throw new MetaError('Unknown settings level');
        }

        const effective = resolvedSettings(currentData);
        let raw: Record<string, unknown> = {};
        let invalidGeneral: Error | undefined;
        if (typeof updates === 'function' || updates.general !== undefined) {
          try {
            raw = await folderSource.readSettingsJsonRaw();
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            invalidGeneral = error;
            logWarn(
              'Authored general settings are unavailable to the settings updater'
            );
          }
        }
        migrateLegacyRoutedModelVisibility(raw);
        // Only settings.json is an authored base; load() also includes local
        // overrides and expands values that must not be copied back to disk.
        const rawWriteBase: AuthoredSettings = {
          ...currentData,
          general: Object.keys(raw).length
            ? (raw as GeneralSettings)
            : undefined,
        };
        let authoredGeneral: GeneralSettings | undefined;
        if (!invalidGeneral && Object.keys(raw).length) {
          try {
            const sharedLayer = (
              await folderSource.loadWithLayers()
            ).layers.find((layer) => layer.kind === 'settings');
            // Custom-model admission has historical compatibility rules owned
            // by the file reader, not the stricter general-settings schema.
            authoredGeneral = {
              ...parseGeneralSettingsSection(
                { ...structuredClone(raw), customModels: undefined },
                path.join(folderSource.getFolderPath(), SETTINGS_FILE_NAME),
                'authored settings'
              ),
              customModels:
                sharedLayer && 'settings' in sharedLayer
                  ? sharedLayer.settings.general?.customModels
                  : undefined,
            };
          } catch (error) {
            if (!(error instanceof MetaError)) throw error;
            invalidGeneral = error;
            logWarn(
              'Invalid authored general settings are unavailable to the settings updater'
            );
          }
        }
        currentData = { ...currentData, general: authoredGeneral };
        try {
          const resolvedUpdates =
            typeof updates === 'function'
              ? updates(currentData, effective)
              : updates;
          assertAuthoredSettings(resolvedUpdates);
          if (resolvedUpdates === currentData) {
            return;
          }
          if (resolvedUpdates.general !== undefined && invalidGeneral) {
            throw invalidGeneral;
          }
          const unsupportedFields = (['skills', 'commands'] as const).filter(
            (field) => resolvedUpdates[field] !== undefined
          );

          if (unsupportedFields.length > 0) {
            throw new MetaError(
              'Persistence not yet supported for: skills, commands'
            );
          }

          const merged = mergeUpdates(rawWriteBase, resolvedUpdates);
          if (resolvedUpdates.general === undefined) {
            merged.general = undefined;
          }
          for (const key of LEGACY_SESSION_FIELDS) {
            if (
              Object.hasOwn(
                resolvedUpdates.general?.sessionDefaultSettings ?? {},
                key
              )
            ) {
              Reflect.set(merged.general!, key, undefined);
            }
          }
          const shared = onCommitted
            ? (await folderSource.loadWithLayers()).layers.find(
                (layer) => layer.kind === 'settings'
              )
            : undefined;
          const commit = onCommitted
            ? {
                before:
                  shared && 'settings' in shared
                    ? shared.settings.general
                    : undefined,
                after:
                  merged.general &&
                  (normalizeGeneralSettings({
                    ...merged.general,
                    sessionDefaultSettings: merged.general
                      .sessionDefaultSettings
                      ? { ...merged.general.sessionDefaultSettings }
                      : undefined,
                  }) as GeneralSettings),
              }
            : undefined;
          await folderSource.persistUnderSettingsLock(merged);
          if (commit) onCommitted?.(commit);
        } finally {
          this.invalidateCache(level, folderPath);
        }
      }
    );
  }

  /**
   * Read the raw (unparsed) user-level settings.json contents.
   * Unlike getLevelSettings, this preserves the file exactly as written
   * (no normalization, no custom-model env var expansion).
   */
  async readUserSettingsJsonRaw(): Promise<Record<string, unknown>> {
    await this.discoverPaths();
    return this.getOrCreateUserSource().readSettingsJsonRaw();
  }

  /**
   * Shallow-merge top-level keys into the raw user-level settings.json,
   * preserving all other file content byte-for-byte semantics (no parsed
   * round trip). Use this for sections like `customModels` where the parsed
   * representation is lossy (env var references in API keys get expanded).
   */
  async patchUserSettingsJsonRaw(
    patch: RawAuthoredSettingsPatch
  ): Promise<void> {
    assertAuthoredSettings(patch);
    await this.discoverPaths();
    await this.getOrCreateUserSource().patchSettingsJsonRaw(patch);
    this.invalidateCache(SettingsLevel.User);
  }

  /**
   * Atomically read and patch the raw user-level settings.json under the same
   * user write lock. Use this when the patch depends on current raw file state.
   * Unguarded convenience wrapper: callers that pass a `commitCheck` and need
   * the write outcome use `mutateLevelSettingsJsonRaw` directly.
   */
  async mutateUserSettingsJsonRaw<T>(
    mutate: (
      raw: Record<string, unknown>
    ) =>
      | RawSettingsJsonMutationResult<T>
      | Promise<RawSettingsJsonMutationResult<T>>
  ): Promise<T> {
    const { result } = await this.mutateLevelSettingsJsonRaw(
      SettingsLevel.User,
      mutate
    );
    return result;
  }

  /**
   * Atomically read and patch the raw user- or project-level settings.json
   * under that level's cross-process write lock. Like `patchSettingsJsonRaw`,
   * edits are surgical jsonc modifications: comments, formatting, and unrelated
   * keys are preserved byte-for-byte, and the fresh on-disk read means the
   * patch cannot be computed from a stale watcher-debounced cache.
   *
   * Returns the mutation callback's own result alongside the write outcome,
   * so a guarded caller reads why its commit was declined directly instead
   * of reconstructing the guard's decision from side state.
   */
  async mutateLevelSettingsJsonRaw<T>(
    level: SettingsLevel.User | SettingsLevel.Project,
    mutate: (
      raw: Record<string, unknown>
    ) =>
      | RawSettingsJsonMutationResult<T>
      | Promise<RawSettingsJsonMutationResult<T>>
  ): Promise<{ result: T; write: RawSettingsMutationResult }> {
    return await this._withWriteLock(level, undefined, async (source) => {
      if (!source) throw new MetaError('Settings path not found');
      const raw = await source.readSettingsJsonRaw();
      const { patch, result, commitCheck, beforeCommit, edits } =
        await mutate(raw);
      assertAuthoredSettings(patch);
      let write: RawSettingsMutationResult = { kind: 'unchanged' };
      if (Object.keys(patch).length > 0 || (edits?.length ?? 0) > 0) {
        write = await source.patchSettingsJsonRawUnderSettingsLock(patch, {
          commitCheck,
          beforeCommit,
          edits,
          expectedRaw: commitCheck ? raw : undefined,
        });
      }
      if (write.kind !== 'rejected') {
        this.invalidateCache(level);
      }
      return { result, write };
    });
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================

  /**
   * Invalidate all caches, forcing re-load on next access.
   * Emits 'settings-changed' event to notify consumers (e.g., after plugin install/uninstall).
   *
   * Pass `scope: 'paths'` when only the cwd-anchored hierarchy changed (a
   * `process.chdir()` rescope), or `scope: 'local'` after a local settings
   * mutation such as plugin installation. Both preserve principal-scoped
   * remote levels (org managed settings and dynamic config) and any load
   * already in flight for them. A path refresh still invalidates a relative
   * local org-policy path because its resolution is CWD-dependent.
   */
  refresh(options?: SettingsRefreshOptions): void {
    const preserveRemoteLevels =
      options?.scope === 'local' || options?.scope === 'paths';
    const localOrgPath = getProcessEnvironmentVariable(
      EnvironmentVariable.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH
    );
    const orgPolicyDependsOnCwd = localOrgPath
      ? !path.isAbsolute(localOrgPath)
      : false;
    // Stop watching on all instances
    this.userFolderSource?.reset();
    this.userAgentFolderSources.forEach((source) => source.reset());
    this.projectFolderSource?.reset();
    this.projectAgentFolderSources.forEach((source) => source.reset());
    this.folderSources.forEach((source) => source.reset());
    this.agentFolderSources.forEach((source) => source.reset());
    this.automationFolderSource?.reset();

    // Clear instances
    this.userFolderSource = null;
    this.userAgentFolderSources.clear();
    this.projectFolderSource = null;
    this.projectAgentFolderSources.clear();
    this.folderSources.clear();
    this.agentFolderSources.clear();
    this.automationFolderSource = null;
    this.automationPathMemo = undefined;

    // Clear caches. Nulling the inflight handles also supersedes any live
    // load: its commit is identity-guarded, so a stale response can no
    // longer overwrite the fresher load started after this refresh. The
    // generation bump extends the same supersession to the detached tier
    // probe, whose only guard is generation equality.
    if (
      !preserveRemoteLevels ||
      (options?.scope === 'paths' && orgPolicyDependsOnCwd)
    ) {
      this.invalidateSharedOrgPolicy();
      this.sharedOrgPolicySource?.dispose();
      this.sharedOrgPolicySource = undefined;
      this.orgSettingsAuthGeneration += 1;
      this.orgSettingsCache = null;
      this.orgSettingsCacheProvisional = false;
      this.orgSettingsInflight = null;
      this.orgSettingsDegradedAtMs = null;
      this.orgSettingsAuthority = OrgPolicyAuthority.Pending;
      this.orgTier = undefined;
      this.orgCmekEnabled = undefined;
      this.bumpOrgAuthorityVersion();
    }
    if (!preserveRemoteLevels) {
      this.dynamicConfigCache = null;
      this.dynamicConfigSource = null;
      this.dynamicConfigInflight = null;
      this.dynamicConfigRecovery = null;
    }
    this.invalidateResolved();
    this.runtimeSettingsCache = null;

    // Reset path discovery
    this.paths.reset();
    this.agentPaths.reset();
    this.workspaceTrustRoot = null;

    // Note: watchingEnabled remains unchanged - watching will resume on next access

    // Emit settings-changed event to notify consumers that all caches were cleared.
    // This is critical after plugin install/uninstall - without it, the CLI's
    // SettingsService won't know to reload hooks and other plugin-provided settings.
    // Uses User level as a general signal that settings have changed.
    const event: SettingsChangedEvent = { level: SettingsLevel.User };
    this.emitSettingsChanged(event);
  }

  /**
   * Re-read local settings contents, including nested folders and the runtime
   * overlay, on the next resolution. Preserve org authority and sources while
   * rediscovering local paths at the original anchor, without emitting changes.
   */
  invalidateResolvedCache(): void {
    const anchor = this.paths.getAnchorDirectory();
    this.paths.reset();
    this.paths.getPathsSync(anchor);
    this.invalidateCache(SettingsLevel.User);
    this.invalidateCache(SettingsLevel.Project);
    this.folderSources.forEach((source) => source.invalidate());
    this.runtimeSettingsCache = null;
  }

  /**
   * Signal that authentication state has changed (e.g. user re-authenticated)
   * and the org-managed-settings endpoint should be retried. Clears the sticky
   * 401/403 flag set by loadOrgLevel and invalidates the org cache so the
   * next resolution re-fetches. See FAC-20543.
   */
  notifyAuthRefreshed(): void {
    getOrgPolicyOwner().invalidateAll();
    this.resetOrgSettingsAfterAuthChange();
    writeOrgSettingsDiskCache({ op: 'clear' });
  }

  private resetOrgSettingsAfterAuthChange(): void {
    this.connectedModelProviders = [];
    this.unsubscribeAuthChanges?.();
    this.unsubscribeAuthChanges = null;
    this.orgSettingsAuthGeneration += 1;
    this.orgSettingsAuthFailed = false;
    this.orgSettingsCache = null;
    this.orgSettingsCacheProvisional = false;
    this.orgSettingsInflight = null;
    this.orgSettingsDegradedAtMs = null;
    this.orgTier = undefined;
    this.orgCmekEnabled = undefined;
    this.invalidateResolved();
    // Dynamic config is credential-scoped too: supersede any in-flight load
    // (its commit is identity-guarded) and refetch under the new principal.
    this.dynamicConfigCache = null;
    this.dynamicConfigSource = null;
    this.dynamicConfigInflight = null;
    this.dynamicConfigRecovery = null;
    // The credential changed: the SWR snapshot belongs to the old one, and a
    // fresh full load must complete before org policy is authoritative again.
    this.orgSettingsAuthority = OrgPolicyAuthority.Pending;
    this.bumpOrgAuthorityVersion();
  }

  /**
   * Re-pull org-managed settings for the current credential: org
   * settings are otherwise cached for the process lifetime, so a long-running
   * droid keeps enforcing a policy snapshot that can drift from what admins
   * have since saved. The previous snapshot keeps serving while the re-pull
   * is in flight, and a degraded load never overwrites it (the commit point
   * keeps last-known-good and only downgrades authority from Pending), so a
   * transient network failure cannot weaken org model-policy enforcement to
   * allow-all. Returns true only when this re-pull adopted a fresh
   * authoritative snapshot.
   */
  async refetchOrgSettings(): Promise<boolean> {
    // Sticky 401/403: the endpoint is known-unreachable for this credential;
    // keep the existing snapshot until notifyAuthRefreshed clears the flag.
    if (this.orgSettingsAuthFailed) return false;

    // Supersede any completed or stale in-flight load so this join starts a
    // fresh full pull; the commit point's identity guard retires the old
    // promise without a trace.
    const commitsBefore = this.orgSettingsAuthoritativeLoads;
    this.orgSettingsAuthGeneration += 1;
    this.forceOrgPolicyReload = true;
    this.orgSettingsInflight = null;
    await this.getOrStartOrgLoad();
    return this.orgSettingsAuthoritativeLoads > commitsBefore;
  }

  // ===========================================================================
  // Path Accessors
  // ===========================================================================

  /**
   * Get the user settings path (~/.factory/)
   */
  getUserPath(): string {
    return this.paths.getPathsSync().userPath;
  }

  /**
   * Get the project settings path (<git-root>/.factory/) or null
   */
  getProjectPath(): string | null {
    return this.paths.getPathsSync().projectPath;
  }

  /** Canonical user-level skill discovery roots, including .agents and .agent. */
  userSkillDirectories(): string[] {
    return [
      this.getUserPath(),
      ...this.agentPaths.getAllPathsSync().userPaths,
    ].map((root) => path.join(root, 'skills'));
  }

  /** Local general-settings inputs to plugin enablement, independent of watcher debounce. */
  pluginSettingsInputPaths(): string[] {
    const { userPath, projectPath, folderPaths } = this.paths.getPathsSync();
    const roots = new Set([
      userPath,
      ...folderPaths,
      ...(projectPath ? [projectPath] : []),
    ]);
    const files = [...roots].flatMap((root) =>
      [SETTINGS_FILE_NAME, SETTINGS_LOCAL_FILE_NAME].map((name) =>
        path.join(root, name)
      )
    );
    const runtimePath =
      this.runtimeSettingsPath ??
      (this.runtimeSettingsOverlay === undefined
        ? getRuntimeSettingsPathFromEnv()
        : undefined);
    if (runtimePath) files.push(runtimePath);
    const systemPath = getSystemManagedSettingsPath();
    if (systemPath) files.push(systemPath);
    const localOrgPath = getProcessEnvironmentVariable(
      EnvironmentVariable.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH
    );
    if (localOrgPath) files.push(path.resolve(localOrgPath));
    return files;
  }

  /**
   * Get the organization's Factory tier (e.g., 'team', 'enterprise').
   * Returns null if org settings haven't been loaded yet or tier is unknown.
   */
  getOrgTier(): FactoryTier | null {
    return this.orgTier ?? null;
  }

  /**
   * Only a successful tier read plus a resolved non-enterprise identity proves
   * no Factory entitlement. A cold/failed/local-only read is unknown, not Free;
   * customer deployments and airgap do not use hosted subscription admission.
   */
  hasNoFactoryModelEntitlement(): boolean {
    const apiConfig = getFactoryApiConfig();
    return (
      Boolean(apiConfig?.baseUrl) &&
      this.orgTier === null &&
      this.isOrgPolicyAuthoritative() &&
      this.orgSettingsDegradedAtMs === null &&
      getCachedEnterpriseStatus() === false &&
      !apiConfig?.requestPolicy &&
      !apiConfig?.airgapEnabled?.()
    );
  }

  // ===========================================================================
  // Private: Path Discovery
  // ===========================================================================

  private async discoverPaths(): Promise<void> {
    await Promise.all([this.paths.getPaths(), this.agentPaths.getAllPaths()]);
  }

  private async loadRuntimeSettingsLevel(): Promise<Settings | null> {
    const runtimeSettingsPath =
      this.runtimeSettingsPath ??
      (this.runtimeSettingsOverlay === undefined
        ? getRuntimeSettingsPathFromEnv()
        : undefined);
    if (!runtimeSettingsPath) {
      this.runtimeSettingsCache = null;
      return null;
    }

    if (this.runtimeSettingsCache) {
      return this.runtimeSettingsCache;
    }

    const epoch = this.resolvedCacheEpoch;
    try {
      const settings = await loadRuntimeSettingsOverlay(
        runtimeSettingsPath,
        this.runtimeSettingsOverlay
      );
      if (epoch === this.resolvedCacheEpoch) {
        this.runtimeSettingsCache = settings;
      }
      return settings;
    } catch (error) {
      if (epoch === this.resolvedCacheEpoch) {
        this.runtimeSettingsCache = null;
      }
      if (
        getProcessEnvironmentVariable(EnvironmentVariable.DROID_SANDBOXED) ===
        '1'
      ) {
        throw new MetaError(REQUIRED_RUNTIME_SETTINGS_OVERLAY_ERROR, {
          path: runtimeSettingsPath,
          cause: error,
        });
      }
      logWarn('[SettingsManager] Failed to load runtime settings overlay', {
        path: runtimeSettingsPath,
        cause: error,
      });
      return null;
    }
  }

  // ===========================================================================
  // Private: Folder Instance Management
  // ===========================================================================

  private getOrCreateUserSource(): FolderSettingsSource {
    if (!this.userFolderSource) {
      const { userPath } = this.paths.getPathsSync();
      this.userFolderSource = new FolderSettingsSource(
        userPath,
        this.watchingEnabled
      );
      this.setupFolderListener(this.userFolderSource, SettingsLevel.User);
    }
    return this.userFolderSource;
  }

  private getOrCreateAgentSources(
    paths: string[],
    cache: Map<string, FolderSettingsSource>,
    level: SettingsLevel
  ): FolderSettingsSource[] {
    return paths.map((folderPath) => {
      let source = cache.get(folderPath);
      if (!source) {
        source = new FolderSettingsSource(
          folderPath,
          this.watchingEnabled,
          createAgentSettingsFolder
        );
        cache.set(folderPath, source);
        this.setupFolderListener(
          source,
          level,
          level === SettingsLevel.Folder ? folderPath : undefined
        );
      }
      return source;
    });
  }

  private getOrCreateProjectSource(): FolderSettingsSource {
    if (!this.projectFolderSource) {
      const { projectPath } = this.paths.getPathsSync();
      if (!projectPath) {
        throw new MetaError('Project settings path not found');
      }
      this.projectFolderSource = new FolderSettingsSource(
        projectPath,
        this.watchingEnabled
      );
      this.setupFolderListener(this.projectFolderSource, SettingsLevel.Project);
    }
    return this.projectFolderSource;
  }

  private getOrCreateFolderSource(folderPath: string): FolderSettingsSource {
    let source = this.folderSources.get(folderPath);
    if (!source) {
      source = new FolderSettingsSource(folderPath, this.watchingEnabled);
      this.folderSources.set(folderPath, source);
      this.setupFolderListener(source, SettingsLevel.Folder, folderPath);
    }
    return source;
  }

  /**
   * Point the automation skills source at the scaffold directory owning the
   * active session, or clear it with `undefined`. Set by the session host
   * whenever the active session carries an `automation`/`type: 'run'` tag
   * (the host resolves the tag's automation id to a local scaffold path), so
   * run sessions keep their automation skills across process boundaries:
   * scheduled dispatch, run-now from any surface, resumes and re-opens.
   *
   * No-op when the path is unchanged; otherwise resets the automation source
   * and emits 'settings-changed' so consumers re-resolve.
   */
  setSessionAutomationPath(automationPath: string | undefined): void {
    const resolved = automationPath ? path.resolve(automationPath) : null;
    if (resolved === this.sessionAutomationPath) return;
    this.sessionAutomationPath = resolved;

    this.automationFolderSource?.reset();
    this.automationFolderSource = null;
    this.automationPathMemo = undefined;
    this.invalidateResolved();

    const event: SettingsChangedEvent = { level: SettingsLevel.Folder };
    this.emitSettingsChanged(event);
  }

  /**
   * Resolve the automation scaffold directory owning this session, or null
   * when there is none. Two triggers, in priority order:
   * 1. Session automation path: resolved from the active session's
   *    `automation`/`type: 'run'` tag by the session host, so runs with a
   *    configured `workingDirectory` (cwd = the target repo, not the
   *    scaffold) still load their automation skills.
   * 2. cwd heuristic: sessions whose cwd is inside an automation directory
   *    (user-level or project-level) load that automation's skills for the
   *    authoring/debug loop.
   */
  private resolveAutomationPath(): string | null {
    if (this.automationPathMemo !== undefined) return this.automationPathMemo;

    if (this.sessionAutomationPath) {
      this.automationPathMemo = this.sessionAutomationPath;
      return this.automationPathMemo;
    }

    const { userPath } = this.paths.getPathsSync();
    this.automationPathMemo = resolveAutomationRootForCwd(
      this.workingDirectory ?? process.cwd(),
      path.join(userPath, AUTOMATIONS_DIR_NAME)
    );
    return this.automationPathMemo;
  }

  private getOrCreateAutomationSource(): FolderSettingsSource | null {
    const automationPath = this.resolveAutomationPath();
    if (!automationPath) return null;
    if (!this.automationFolderSource) {
      this.automationFolderSource = new FolderSettingsSource(
        automationPath,
        this.watchingEnabled,
        createAutomationSettingsFolder
      );
      this.setupFolderListener(
        this.automationFolderSource,
        SettingsLevel.Folder,
        automationPath
      );
    }
    return this.automationFolderSource;
  }

  private async loadAutomationLevel(): Promise<Settings> {
    const source = this.getOrCreateAutomationSource();
    if (!source) return {};
    return source.load();
  }

  private async loadAgentSettingsForPaths(
    paths: string[],
    cache: Map<string, FolderSettingsSource>,
    level: SettingsLevel
  ): Promise<Settings> {
    if (paths.length === 0) return {};

    const sources = this.getOrCreateAgentSources(paths, cache, level);
    const settingsList = await Promise.all(
      sources.map((source) => source.load())
    );

    return SettingsManager.mergeAgentSettings(settingsList);
  }

  private setupFolderListener(
    source: FolderSettingsSource,
    level: SettingsLevel,
    folderPath?: string
  ): void {
    source.on('change', () => {
      this.handleFolderChange(level, folderPath);
    });
  }

  private handleFolderChange(level: SettingsLevel, folderPath?: string): void {
    // Invalidate appropriate cache
    this.invalidateCache(level, folderPath);

    // Emit event for consumers
    const event: SettingsChangedEvent = { level, folderPath };
    this.emitSettingsChanged(event);
  }

  private emitSettingsChanged(event: SettingsChangedEvent): void {
    this.emitContext.runInAsyncScope(() => {
      this.emit('settings-changed', event);
    });
  }

  // ===========================================================================
  // Private: Loading
  // ===========================================================================

  /**
   * Load org settings from server via getManagedSettings().
   * On failure, logs a warning and returns empty settings (to avoid blocking
   * users when network is unavailable).
   */
  private async loadOrgLevel(
    source?: OrgSettingsSource,
    initial?: InitialLoad<ManagedSettingsResponse>
  ): Promise<Settings> {
    if (this.orgSettingsCache !== null) {
      initial?.finish();
      return this.orgSettingsCache;
    }

    // If the managed-settings endpoint already rejected with 401/403 for
    // this credential, skip the network call entirely. The flag is cleared
    // only by notifyAuthRefreshed() (e.g. after re-authentication).
    if (this.orgSettingsAuthFailed) {
      this.orgSettingsCache = {};
      this.bumpOrgAuthorityVersion();
      initial?.finish();
      return this.orgSettingsCache;
    }

    // Retry floor after a degraded load: serve the degraded resolution
    // without a new remote load so reader cadence cannot drive refetches.
    if (
      this.orgSettingsDegradedAtMs !== null &&
      Date.now() - this.orgSettingsDegradedAtMs <
        ORG_SETTINGS_FAILED_LOAD_RETRY_MS
    ) {
      initial?.finish();
      return {};
    }

    const resolvedSource = source ?? (await this.resolveOrgSource());
    const hydration = this.getOrStartOrgLoad(resolvedSource, initial);

    // Local-authoritative sources resolve without SWR or a bounded race:
    // join them directly.
    if (!isRemoteOrgSettingsSource(resolvedSource)) {
      return await hydration;
    }

    // Captured before the identity await: the disk-cache commit below must
    // skip when a notifyAuthRefreshed()/refresh() supersedes this resolution
    // mid-flight, same supersession rule as the API-load commits.
    const authGeneration = this.orgSettingsAuthGeneration;
    const startupResolution = async () => {
      if (resolvedSource === 'api') {
        // Stale-while-revalidate: serve the snapshot of the last successful
        // API result immediately; the in-flight refresh corrects the
        // resolution via settings-changed when it lands. Identity-gated so
        // another principal's snapshot is never served.
        const identity = await resolveOrgSettingsIdentity();
        const diskCached = identity ? loadOrgSettingsDiskCache(identity) : null;
        if (diskCached) {
          return { kind: 'disk-cache' as const, diskCached };
        }
      }

      return {
        kind: 'hydration' as const,
        settings: await hydration,
      };
    };

    // Cold cache (and every custom-URL load): bounded wait so a slow or
    // black-holed identity provider or connection cannot hold startup. The
    // cap bounds the async legs — identity resolution and the cold hydration
    // wait. The disk-snapshot read itself is sync (loadJsonFileWithBackup,
    // the same property as every settings.json read; json-store has no async
    // loader), so it sits inside the capped window but cannot consume it.
    // On expiry, resolve with empty org settings; hydration completion
    // corrects the resolution when it lands.
    try {
      const resolution = await withTimeout(
        startupResolution(),
        ORG_SETTINGS_COLD_WAIT_MS
      );
      if (resolution.kind === 'disk-cache') {
        if (authGeneration !== this.orgSettingsAuthGeneration) {
          // Superseded while resolving identity: the snapshot belongs to the
          // previous credential. Serve without committing; the load started
          // under the new generation owns the correction.
          return this.orgSettingsCache ?? {};
        }
        // Commit only while the bounded serve is still active. If identity
        // resolution outlives the cap, hydration owns the eventual correction.
        const saved = resolution.diskCached.managedSettings
          ? transformManagedSettingsToSettings(
              resolution.diskCached.managedSettings
            )
          : {};
        this.orgTier = resolution.diskCached.factoryTier;
        this.commitOrgSettings(saved);
        return saved;
      }
      return resolution.settings;
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
      logWarn(
        '[SettingsManager] Org settings cold load exceeded its startup wait; serving provisional settings',
        { timeout: ORG_SETTINGS_COLD_WAIT_MS }
      );
    }
    if (this.orgSettingsCache === null) {
      // Provisional: the commit point releases it if the load lands degraded,
      // so the next resolution retries instead of pinning {} forever.
      this.orgSettingsCache = {};
      this.orgSettingsCacheProvisional = true;
      this.bumpOrgAuthorityVersion();
    }
    return this.orgSettingsCache;
  }

  /**
   * Single precedence decision for where org settings come from, consumed by
   * both the serve path (SWR / bounded-race eligibility) and the load path
   * so the two can never drift. 'api' and 'custom-url' are remote (bounded
   * race); only 'api' results are snapshotted to disk (credential-scoped).
   * Public so consumers that act on one source's policy select it here too.
   */
  async resolveOrgSource(): Promise<OrgSettingsSource> {
    const systemPath = getSystemManagedSettingsPath();
    if (systemPath) {
      // Fail closed: only a confirmed-absent file falls through. An
      // unreadable-but-present system policy must not be bypassed via the
      // API path (loadSystemManagedLevel treats the same read failure as
      // "system-provisioned but broken" and returns {}).
      const exists = await fs.promises
        .access(systemPath)
        .then(() => true)
        .catch((error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
      if (exists) return 'system-managed';
    }
    return resolveOrgSettingsSource(false);
  }

  private getOrStartOrgLoad(
    source?: OrgSettingsSource,
    initial?: InitialLoad<ManagedSettingsResponse>
  ): Promise<Settings> {
    if (this.orgSettingsInflight) {
      // The load already in flight owns this hydration; an offered answer
      // has no load to enter.
      initial?.finish();
      return this.orgSettingsInflight;
    }
    const loadPromise: Promise<Settings> = this.loadOrgLevelUncached(
      source,
      initial
    )
      .then((result) => {
        this.onOrgSettingsLoaded(result, loadPromise);
        return result.settings;
      })
      .finally(() => {
        initial?.finish();
        if (this.orgSettingsInflight === loadPromise) {
          this.orgSettingsInflight = null;
        }
      });
    this.orgSettingsInflight = loadPromise;
    return loadPromise;
  }

  /**
   * Single commit point for a completed full org load. Every side effect
   * (tier, disk snapshot, sticky auth classification, value commit) sits
   * behind one identity guard so a load superseded by refresh()/
   * notifyAuthRefreshed() leaves no trace; a result differing from an
   * already-served provisional value emits settings-changed.
   */
  private onOrgSettingsLoaded(
    result: OrgLoadResult,
    loadPromise: Promise<Settings>
  ): void {
    if (this.orgSettingsInflight !== loadPromise) {
      return;
    }
    // Every branch below is an authority transition (a no-op degraded
    // completion at worst wastes one snapshot-consumer re-join), so each
    // notifies once its writes are in place.
    if (result.authFailed) {
      // Sticky until re-auth.
      this.orgSettingsAuthFailed = true;
    }
    if (result.authFailed || result.signedOut) {
      // The sandbox bootstrap seals from this snapshot without an identity
      // check, and only a commit can rewrite it, so a stale one would keep
      // every later launch on the previous credential's policy.
      writeOrgSettingsDiskCache({ op: 'clear' });
    }
    if (result.degraded || result.authFailed) {
      // Existing model policy may remain last-known-good; direct transcript
      // egress cannot reuse a CMEK verdict after a failed verification.
      this.orgCmekEnabled = undefined;
      // A failed remote load — including an auth rejection — is not an
      // authoritative statement of empty policy: keep the last-known-good
      // value (SWR snapshot or a prior load) in memory and leave a cold
      // cache cold so the next resolution retries. Hydration still completes
      // (waiters must not spin offline), but only as 'degraded' — never
      // demoting an earlier authoritative load, never committing {}, never
      // counting as an authoritative load or emitting settings-changed.
      this.orgSettingsDegradedAtMs = Date.now();
      if (this.orgSettingsAuthority === OrgPolicyAuthority.Pending) {
        this.orgSettingsAuthority = OrgPolicyAuthority.Degraded;
      }
      if (this.orgSettingsCacheProvisional) {
        // Release a timeout-committed provisional {} so the next ordinary
        // resolution starts a fresh load instead of pinning it forever.
        this.orgSettingsCache = null;
      }
      if (this.orgSettingsCache === null) {
        this.orgSettingsCacheProvisional = true;
      }
      this.bumpOrgAuthorityVersion();
      return;
    }
    if (result.orgTier !== undefined) {
      this.orgTier = result.orgTier;
    }
    this.orgCmekEnabled = result.cmekEnabled;
    if (result.persist) {
      writeOrgSettingsDiskCache({ op: 'persist', cache: result.persist });
    }
    this.orgSettingsDegradedAtMs = null;
    this.orgSettingsAuthority = OrgPolicyAuthority.Authoritative;
    this.orgSettingsAuthoritativeLoads += 1;
    this.commitOrgSettings(result.settings);
  }

  /**
   * The final write of an org value transition: callers set every other
   * authority field first. A provisional serve counts as a served value even
   * though the cache is null by now, so recovery from a degraded cold start
   * still corrects the resolved cache. A clean cold join (null cache, no
   * provisional serve) stays emission-free: nothing observed the pre-commit
   * state. Snapshot consumers read the version inside the settings-changed
   * listener to detect a commit racing their propagation pass, so the
   * version advances before that emit.
   */
  private commitOrgSettings(settings: Settings): void {
    const servedStaleValue =
      (this.orgSettingsCache !== null || this.orgSettingsCacheProvisional) &&
      !isDeepStrictEqual(this.orgSettingsCache ?? {}, settings);
    this.orgSettingsCacheProvisional = false;
    this.orgSettingsCache = settings;
    if (servedStaleValue) this.invalidateResolved();
    this.bumpOrgAuthorityVersion();
    if (servedStaleValue) {
      const event: SettingsChangedEvent = { level: SettingsLevel.Org };
      this.emitSettingsChanged(event);
    }
  }

  /**
   * Join-at-consumption handle for org-managed policy. Resolves
   * once a full org load has completed for the current credential (or is
   * known to be impossible: sticky 401/403). Startup renders from the
   * bounded/SWR value; consumers that need authoritative org state (update
   * policy, first model submission) await this before acting.
   */
  async waitForOrgSettingsHydration(): Promise<void> {
    while (
      !this.disposed &&
      this.orgSettingsAuthority === OrgPolicyAuthority.Pending &&
      !this.orgSettingsAuthFailed
    ) {
      await this.getOrStartOrgLoad();
    }
  }

  /**
   * Resolves once org policy is authoritative for the current credential,
   * across re-authentication and degraded-load retries. Rejects with
   * `signal.reason` when aborted and with a MetaError when the manager is
   * disposed. Starts no loads: retry cadence stays with the retry floor
   * and the callers that already drive refreshes.
   */
  waitForAuthoritativeOrgPolicy(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const settle = (): void => {
        const authoritative = this.isOrgPolicyAuthoritative();
        if (!signal.aborted && !this.disposed && !authoritative) return;
        this.off('org-authority-changed', settle);
        signal.removeEventListener('abort', settle);
        if (signal.aborted) {
          reject(signal.reason);
        } else if (this.disposed) {
          reject(new MetaError('Settings manager disposed'));
        } else {
          resolve();
        }
      };
      // The state check and both registrations share one synchronous turn,
      // so no transition between them can be missed.
      this.on('org-authority-changed', settle);
      signal.addEventListener('abort', settle);
      settle();
    });
  }

  /**
   * Call only after a transition's final state write: the emit synchronously
   * runs authority waiters that read the state at once, so an earlier call
   * can leave a waiter pending until the next transition.
   */
  private bumpOrgAuthorityVersion(): void {
    this.orgAuthorityVersion += 1;
    this.emit('org-authority-changed');
  }

  /**
   * Joins one more full org load after a failed one, once the failed-load
   * retry floor has passed. A retained snapshot keeps serving resolutions,
   * so they never reach the load again; consumers that need authority call
   * this to recover after the server does.
   */
  async retryDegradedOrgLoad(): Promise<void> {
    if (
      this.disposed ||
      this.orgSettingsAuthority !== OrgPolicyAuthority.Degraded ||
      this.orgSettingsAuthFailed ||
      (this.orgSettingsDegradedAtMs !== null &&
        Date.now() - this.orgSettingsDegradedAtMs <
          ORG_SETTINGS_FAILED_LOAD_RETRY_MS)
    ) {
      return;
    }
    await this.getOrStartOrgLoad();
  }

  /**
   * Whether the completed org load is an authoritative server statement for
   * the current credential. False while pending, after a failed (degraded)
   * load, and under a sticky 401/403. Security-sensitive consumers — update
   * authorization is the canonical one — must skip or defer rather than act
   * on a non-authoritative resolution, which may be last-known-good or empty.
   */
  isOrgPolicyAuthoritative(): boolean {
    return (
      this.orgSettingsAuthority === OrgPolicyAuthority.Authoritative &&
      !this.orgSettingsAuthFailed
    );
  }

  /**
   * Single owner read for org authority: one versioned snapshot of the
   * manager-owned state. Consumers apply the snapshot through their own
   * single propagation path and use the version to detect staleness with an
   * integer compare instead of duplicating lifecycle bookkeeping.
   */
  getOrgAuthoritySnapshot(): OrgAuthoritySnapshot {
    return {
      version: this.orgAuthorityVersion,
      authority: this.orgSettingsAuthority,
      authFailed: this.orgSettingsAuthFailed,
      orgSettings: this.orgSettingsCacheProvisional
        ? null
        : this.orgSettingsCache,
      orgTier: this.orgTier ?? null,
      cmekEnabled: this.orgCmekEnabled,
    };
  }

  /**
   * Try to load org settings from the system-managed file deployed by IT/MDM
   * at a hardcoded platform path (see `@factory/runtime/managed-settings`).
   *
   * Returns:
   * - `null` if the platform is unsupported or the file is not present
   *   (caller should fall through to env-var / API sources).
   * - A populated result on success.
   * - `{ settings: {}, degraded: true }` if the file exists but cannot be
   *   read/parsed/validated. The org still counts as system-provisioned (no
   *   fallthrough that would bypass a broken admin deployment), but a broken
   *   file is not an authoritative statement of empty policy — committing it
   *   authoritative would fail the whole org control plane open.
   */
  private async loadSystemManagedLevel(): Promise<OrgLoadResult | null> {
    const systemPath = getSystemManagedSettingsPath();
    if (!systemPath) return null;

    let content: string;
    try {
      content = await fs.promises.readFile(systemPath, 'utf-8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return null;
      }
      logException(
        error,
        '[SettingsManager] Failed to read system-managed settings file'
      );
      return { settings: {}, degraded: true };
    }

    const parseErrors: ParseError[] = [];
    const parsed = parseJsonc(content, parseErrors);
    if (parseErrors.length > 0) {
      logWarn('[SettingsManager] Malformed system-managed settings file', {
        path: systemPath,
      });
      return { settings: {}, degraded: true };
    }

    const validated = ManagedSettingsSchema.safeParse(parsed);
    if (!validated.success) {
      logWarn('[SettingsManager] Invalid system-managed settings file', {
        path: systemPath,
      });
      return { settings: {}, degraded: true };
    }

    logInfo('[SettingsManager] Loaded org settings from system-managed file', {
      path: systemPath,
    });
    return { settings: transformManagedSettingsToSettings(validated.data) };
  }

  /**
   * Best-effort tier fetch used when the system-managed file is authoritative
   * for org settings. Populates `this.orgTier` so enterprise-gated behaviors
   * keep working for IT/MDM deployments. Failures (offline, no API config,
   * auth errors) are non-fatal — the tier simply stays `null`. The credential
   * check and the request share one remote deadline, so a credential that
   * never answers cannot leave the probe pending.
   */
  private async refreshOrgTierFromApi(): Promise<void> {
    if (getProcessEnvironmentVariable('E2E_MOCK_LLM') === 'true') return;
    const apiConfig = getFactoryApiConfig();
    if (!apiConfig?.baseUrl) return;
    // Airgap Mode: the tier endpoint is unreachable by policy; the tier
    // stays null rather than logging a blocked-fetch exception per refresh.
    if (apiConfig.airgapEnabled?.()) return;
    if (this.orgSettingsAuthFailed) return;

    this.followAuthChanges();
    const authGeneration = this.orgSettingsAuthGeneration;
    const deadline = performance.now() + MANAGED_SETTINGS_REMOTE_TIMEOUT_MS;
    const remaining = () => Math.max(0, deadline - performance.now());
    try {
      const availability =
        apiConfig.getCredentialAvailability &&
        (await withTimeout(apiConfig.getCredentialAvailability(), remaining()));
      if (authGeneration !== this.orgSettingsAuthGeneration) return;
      if (
        availability !== undefined &&
        availability !== CredentialAvailability.Present
      ) {
        return;
      }
      const response = await getManagedSettings(undefined, undefined, {
        timeoutMs: remaining(),
      });
      if (authGeneration !== this.orgSettingsAuthGeneration) return;
      if (response.success) {
        this.orgTier = response.factoryTier ?? null;
        this.bumpOrgAuthorityVersion();
      }
    } catch (error) {
      if (authGeneration !== this.orgSettingsAuthGeneration) return;
      // Best-effort probe: a failure (including 401/403) leaves the tier
      // null and nothing else. The endpoint's view of the credential must
      // not demote a local-authoritative system-managed policy to sticky
      // auth-failed or clear the org disk snapshot.
      logException(
        error,
        '[SettingsManager] Failed to fetch org tier for system-managed deployment'
      );
    }
  }

  /**
   * Full org load across all sources, in authority order. Never writes
   * `orgSettingsCache` itself: the commit (and change notification) is owned
   * by onOrgSettingsLoaded so bounded resolutions that already served a
   * provisional value are corrected exactly once.
   */
  private async loadOrgLevelUncached(
    source?: OrgSettingsSource,
    initial?: InitialLoad<ManagedSettingsResponse>
  ): Promise<OrgLoadResult> {
    const generation = this.orgSettingsAuthGeneration;
    const resolvedSource = source ?? (await this.resolveOrgSource());
    if (this.disposed || generation !== this.orgSettingsAuthGeneration) {
      return { settings: {}, degraded: true };
    }
    if (resolvedSource !== 'api') {
      this.sharedOrgPolicySource?.dispose();
      this.sharedOrgPolicySource = undefined;
      this.forceOrgPolicyReload = false;
    }
    switch (resolvedSource) {
      case 'system-managed': {
        // Authoritative source deployed by IT/MDM. The API is still consulted
        // for the org tier — detached, because awaiting it would let a
        // black-holed API hold this local-authoritative load. A file that
        // vanished between resolution and read still counts as
        // system-provisioned (fail closed), not a fallthrough to the API —
        // but only as a degraded statement, never authoritative-empty.
        const systemManaged = await this.loadSystemManagedLevel();
        void this.refreshOrgTierFromApi();
        return systemManaged ?? { settings: {}, degraded: true };
      }
      case 'local-path':
        return await this.loadOrgLevelFromLocalPath();
      case 'custom-url':
        return await this.loadOrgLevelFromCustomUrl();
      case 'e2e':
        logInfo('[SettingsManager] Skipping org settings in e2e test mode');
        return { settings: {} };
      case 'airgap':
        // The managed-settings endpoint is unreachable by policy, so resolve
        // deliberately to "no org settings" instead of letting the request
        // die in the airgap fetch gate, which would log an error stack on
        // every settings refresh. Authoritative (not degraded) because
        // airgap cannot flip mid-process: there is nothing to retry.
        logInfo(
          '[SettingsManager] Airgap Mode is enabled; skipping org settings fetch'
        );
        return { settings: {} };
      case 'unconfigured':
        // A missing API base URL is a broken configuration, not an
        // authoritative statement that the org has no policy.
        logWarn(
          'Failed to load organization settings, apiConfig.baseUrl not set'
        );
        return { settings: {}, degraded: true };
      case 'api':
        return await this.loadSharedOrgLevelFromApi(initial);
      default:
        return { settings: {}, degraded: true };
    }
  }

  private async loadOrgLevelFromLocalPath(): Promise<OrgLoadResult> {
    const localPath = getProcessEnvironmentVariable(
      EnvironmentVariable.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH
    );
    if (!localPath) return { settings: {}, degraded: true };
    try {
      const content = await fs.promises.readFile(localPath, 'utf-8');
      const parseErrors: ParseError[] = [];
      const parsed = parseJsonc(content, parseErrors);
      if (parseErrors.length > 0) {
        logWarn('[SettingsManager] Malformed org settings local file');
        return { settings: {}, degraded: true };
      }
      const validated = ManagedSettingsSchema.safeParse(parsed);
      if (validated.success) {
        logInfo('[SettingsManager] Loaded org settings from local file');
        return { settings: transformManagedSettingsToSettings(validated.data) };
      }
      logWarn('[SettingsManager] Invalid org settings local file');
    } catch (error) {
      if (isMissingFileError(error, localPath)) {
        return { settings: {}, degraded: true };
      }
      logException(
        error,
        '[SettingsManager] Failed to load org settings from local file'
      );
    }
    return { settings: {}, degraded: true };
  }

  private async loadOrgLevelFromCustomUrl(): Promise<OrgLoadResult> {
    const customUrl = getProcessEnvironmentVariable(
      'FACTORY_ORG_MANAGED_SETTINGS_URL'
    );
    if (!customUrl) return { settings: {} };
    try {
      // Same deadline as the managed-settings API: a self-hosted org
      // settings endpoint must not hold startup unboundedly either.
      const response = await fetch(customUrl, {
        signal: AbortSignal.timeout(MANAGED_SETTINGS_REMOTE_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new MetaError('HTTP request failed', {
          statusCode: response.status,
        });
      }
      const parsed = await response.json();
      const validated = ManagedSettingsSchema.safeParse(parsed);
      if (validated.success) {
        logInfo('[SettingsManager] Loaded org settings from custom URL');
        return { settings: transformManagedSettingsToSettings(validated.data) };
      }
      logWarn('[SettingsManager] Invalid org settings from custom URL');
    } catch (error) {
      logException(
        error,
        '[SettingsManager] Failed to load org settings from custom URL'
      );
    }
    return { settings: {}, degraded: true };
  }

  /**
   * Direct API load. Pure with respect to manager state: every side effect
   * (tier, disk snapshot, sticky auth) is described on the returned
   * OrgLoadResult and applied only by the identity-guarded commit in
   * onOrgSettingsLoaded, so a superseded load leaves no trace. The request
   * is sent only when the credential is present or the config cannot say:
   * an absent credential is the auth rejection the request would have
   * earned, and an unavailable one degrades without a request so the load
   * stays retryable. The credential check and the request share the load's
   * deadline, so a credential that resolves after it starts nothing.
   */
  private async loadOrgLevelFromApi(
    identity: OrgSettingsIdentity | undefined,
    deadline: number
  ): Promise<OrgLoadResult> {
    const remaining = () => Math.max(0, deadline - performance.now());
    const config = getFactoryApiConfig();
    const availability =
      config?.getCredentialAvailability &&
      (await withTimeout(config.getCredentialAvailability(), remaining()));
    switch (availability) {
      case CredentialAvailability.Absent:
        return this.materializeOrgPolicyResult({
          result: { status: 'auth-failed' },
          identity,
        });
      case CredentialAvailability.Unavailable:
        logWarn(
          '[SettingsManager] Organization policy request skipped: the credential could not be resolved'
        );
        return this.materializeOrgPolicyResult({
          result: { status: 'degraded' },
          identity,
        });
      case CredentialAvailability.Present:
      case undefined:
        return this.materializeOrgPolicyResult({
          result: await fetchOrgPolicy(() =>
            getManagedSettings(undefined, undefined, {
              timeoutMs: remaining(),
            })
          ),
          identity,
        });
      default:
        return assertNever(availability);
    }
  }

  private invalidateSharedOrgPolicy(): void {
    this.sharedOrgPolicySource?.invalidate();
  }

  /**
   * The load for a caller that could not compose a shared-policy scope. A
   * worker whose parent vouches for it has no policy path of its own, so the
   * missing scope degrades instead of turning into a direct request; once
   * that parent is gone the missing scope is the end of its authority.
   */
  private async loadUnsharedOrgLevel(
    identity: OrgSettingsIdentity | undefined,
    deadline: number
  ): Promise<OrgLoadResult> {
    this.sharedOrgPolicySource?.dispose();
    this.sharedOrgPolicySource = undefined;
    this.forceOrgPolicyReload = false;
    const { standing } = getOrgPolicyOwner();
    switch (standing) {
      case OrgPolicyStanding.Revoked:
        logWarn(
          '[SettingsManager] Parent authority revoked; org policy is no longer available to this worker'
        );
        return { settings: {}, authFailed: true };
      case OrgPolicyStanding.Exclusive:
        logWarn(
          '[SettingsManager] Parent-vouched worker cannot compose an org policy scope; degrading'
        );
        return { settings: {}, degraded: true };
      case OrgPolicyStanding.Open: {
        const remaining = () => Math.max(0, deadline - performance.now());
        // Signed out means no organization, so no org policy applies; the
        // request would earn a 401 that reads as a rejected credential.
        if (!identity && (await isSignedOut(remaining()))) {
          return { settings: {}, signedOut: true };
        }
        return await this.loadOrgLevelFromApi(identity, deadline);
      }
      default:
        return assertNever(standing);
    }
  }

  /**
   * invalidateAll() means this process's own authentication changed, so every
   * manager resets, including one with no shared scope to hear it through
   * (not yet subscribed, unidentified, signed out, or system-managed).
   * Listening must start before a load's or tier probe's first await: an
   * auth change that lands mid-flight then retires it (the reset bumps the
   * generation and nulls the inflight handle) instead of letting it
   * subscribe or commit under the old credential.
   */
  private followAuthChanges(): void {
    if (this.disposed) return;
    this.unsubscribeAuthChanges ??= getOrgPolicyOwner().onAuthChanged(() => {
      if (this.disposed) return;
      this.resetOrgSettingsAfterAuthChange();
      this.emitSettingsChanged({ level: SettingsLevel.Org });
    });
  }

  private materializeOrgPolicyResult({
    result,
    identity,
    authenticatedScope = false,
  }: {
    result: OrgPolicyLoadResult;
    identity?: OrgSettingsIdentity;
    authenticatedScope?: boolean;
  }): OrgLoadResult {
    if (result.status === 'auth-failed') {
      return { settings: {}, authFailed: true };
    }
    if (result.status === 'degraded') {
      return { settings: {}, degraded: true };
    }

    const response = result.response;
    const orgTier = response.factoryTier ?? null;
    const settings = response.settings
      ? transformManagedSettingsToSettings(response.settings)
      : {};
    if (!response.settings) {
      logInfo('[SettingsManager] No org settings configured');
    }
    return {
      settings,
      orgTier,
      // Independent fallback requests can succeed without a verified active
      // principal. Only the shared owner validates the request's identity and
      // authorization scope before adopting this direct-egress verdict.
      cmekEnabled: authenticatedScope ? response.cmekEnabled : undefined,
      persist: identity
        ? {
            ...identity,
            managedSettings: response.settings ?? null,
            factoryTier: orgTier,
            revision: response.revision ?? null,
            cachedAt: Date.now(),
          }
        : undefined,
    };
  }

  private subscribeToSharedOrgPolicy(
    context: OrgPolicyRequestContext,
    managerGeneration: number
  ): OrgPolicySource | undefined {
    this.sharedOrgPolicySource?.dispose();
    const listener = AsyncResource.bind(
      (result: OrgPolicyLoadResult | undefined, authChanged: boolean) => {
        if (this.disposed) return;
        if (authChanged) {
          this.sharedOrgPolicySource?.dispose();
          this.sharedOrgPolicySource = undefined;
          this.resetOrgSettingsAfterAuthChange();
          this.emitSettingsChanged({ level: SettingsLevel.Org });
          return;
        }
        // Pending readers adopt the same result through their own promise.
        if (!result || this.orgSettingsInflight) return;
        const materialized = this.materializeOrgPolicyResult({
          result,
          authenticatedScope: true,
        });
        const promise = Promise.resolve(materialized.settings);
        this.orgSettingsInflight = promise;
        this.onOrgSettingsLoaded(materialized, promise);
        if (this.orgSettingsInflight === promise)
          this.orgSettingsInflight = null;
      }
    );
    const source = getOrgPolicyOwner().subscribe(context, listener);
    this.sharedOrgPolicySource = source;
    if (source && managerGeneration !== this.orgSettingsAuthGeneration) {
      source.dispose();
      this.sharedOrgPolicySource = undefined;
      return undefined;
    }
    return source;
  }

  private async loadSharedOrgLevelFromApi(
    initial?: InitialLoad<ManagedSettingsResponse>,
    deadline = performance.now() + MANAGED_SETTINGS_REMOTE_TIMEOUT_MS
  ): Promise<OrgLoadResult> {
    this.followAuthChanges();
    const managerGeneration = this.orgSettingsAuthGeneration;
    const remaining = () => Math.max(0, deadline - performance.now());
    const superseded = () =>
      managerGeneration !== this.orgSettingsAuthGeneration || this.disposed;
    const config = getFactoryApiConfig();
    // Unidentified/unauthenticated callers never share policy, and a caller
    // whose credential is absent or unavailable never requests it at all
    // (loadOrgLevelFromApi resolves that first). In particular, the
    // identity-gated disk snapshot alone is not authoritative.
    try {
      const identity = await withTimeout(
        resolveOrgSettingsIdentity(),
        remaining()
      );
      if (superseded()) return { settings: {}, degraded: true };
      if (!identity || !config?.getHeaders) {
        return await this.loadUnsharedOrgLevel(identity, deadline);
      }
      const [resolvedHeaders, baseUrl] = await withTimeout(
        Promise.all([
          config.getHeaders(),
          config.getBaseUrl?.() ?? config.baseUrl,
        ]),
        remaining()
      );
      if (superseded()) return { settings: {}, degraded: true };
      const headers = { ...resolvedHeaders };
      if (!baseUrl || !hasAuthorizationHeader(headers)) {
        return await this.loadUnsharedOrgLevel(identity, deadline);
      }
      const currentIdentity = await withTimeout(
        resolveOrgSettingsIdentity(),
        remaining()
      );
      if (superseded() || !isDeepStrictEqual(identity, currentIdentity)) {
        return { settings: {}, degraded: true };
      }
      const source = this.subscribeToSharedOrgPolicy(
        {
          identity,
          headers,
          baseUrl,
          airgapEnabled: config.airgapEnabled,
        },
        managerGeneration
      );
      if (!source) {
        return await this.loadUnsharedOrgLevel(identity, deadline);
      }
      if (this.forceOrgPolicyReload) {
        this.forceOrgPolicyReload = false;
        source.invalidate();
      }
      const sourceGeneration = source.generation;
      const result = await source.load({
        deadline,
        validateContext: async () =>
          isDeepStrictEqual(identity, await resolveOrgSettingsIdentity()),
        ...(initial ? { initial } : {}),
      });
      if (!this.disposed) {
        // A refresh of this manager owns the next load and its commit guard
        // drops this result, so another request here would be wasted.
        if (managerGeneration !== this.orgSettingsAuthGeneration) {
          return { settings: {}, degraded: true };
        }
        // A peer invalidated the shared scope mid-flight. With budget left,
        // ask again under this load's deadline and its already-selected API
        // source; with none, the invalidated answer is not adopted.
        if (sourceGeneration !== source.generation) {
          if (remaining() === 0) return { settings: {}, degraded: true };
          return await this.loadSharedOrgLevelFromApi(undefined, deadline);
        }
      }
      return this.materializeOrgPolicyResult({
        result,
        authenticatedScope: true,
      });
    } catch (error) {
      logException(
        error,
        '[SettingsManager] Failed to resolve shared org policy'
      );
      return { settings: {}, degraded: true };
    }
  }

  private async loadUserFolder(): Promise<Settings> {
    const source = this.getOrCreateUserSource();
    return source.load();
  }

  private async loadUserFolderWithLayers(): Promise<LoadedSettingsFolder> {
    return this.getOrCreateUserSource().loadWithLayers();
  }

  private async loadUserAgentFolder(): Promise<Settings> {
    const { userPaths } = this.agentPaths.getAllPathsSync();
    return this.loadAgentSettingsForPaths(
      userPaths,
      this.userAgentFolderSources,
      SettingsLevel.User
    );
  }

  private async loadUserLevelSettings(): Promise<Settings> {
    const [factorySettings, agentSettings] = await Promise.all([
      this.loadUserFolder(),
      this.loadUserAgentFolder(),
    ]);

    return {
      ...factorySettings,
      // Priority at the same level: .factory > .agents > .agent
      skills: mergeSkills(factorySettings.skills, agentSettings.skills),
      commands: mergeCommands(factorySettings.commands, agentSettings.commands),
    };
  }

  private async loadProjectFolder(): Promise<Settings> {
    const { projectPath } = this.paths.getPathsSync();
    if (!projectPath) return {};
    const source = this.getOrCreateProjectSource();
    return source.load();
  }

  private async loadProjectFolderWithLayers(): Promise<LoadedSettingsFolder> {
    const { projectPath } = this.paths.getPathsSync();
    if (!projectPath) return { effective: {}, layers: [] };
    return this.getOrCreateProjectSource().loadWithLayers();
  }

  private async loadProjectAgentFolder(): Promise<Settings> {
    const { projectPaths } = this.agentPaths.getAllPathsSync();
    return this.loadAgentSettingsForPaths(
      projectPaths,
      this.projectAgentFolderSources,
      SettingsLevel.Project
    );
  }

  private static mergeAgentSettings(settingsList: Settings[]): Settings {
    let mergedSkills: Settings['skills'];
    let mergedCommands: Settings['commands'];

    for (const settings of settingsList) {
      // Order matters: earlier entries win, so .agents (primary) beats .agent (legacy).
      mergedSkills = mergeSkills(mergedSkills, settings.skills);
      mergedCommands = mergeCommands(mergedCommands, settings.commands);
    }

    const result: Settings = {};
    if (mergedSkills) result.skills = mergedSkills;
    if (mergedCommands) result.commands = mergedCommands;
    return result;
  }

  private async loadProjectLevelSettings(): Promise<Settings> {
    const [factorySettings, agentSettings] = await Promise.all([
      this.loadProjectFolder(),
      this.loadProjectAgentFolder(),
    ]);

    return {
      ...factorySettings,
      // Priority at the same level: .factory > .agents > .agent
      skills: mergeSkills(factorySettings.skills, agentSettings.skills),
      commands: mergeCommands(factorySettings.commands, agentSettings.commands),
    };
  }

  private async loadFolderLevel(folderPath: string): Promise<Settings> {
    const source = this.getOrCreateFolderSource(folderPath);
    return source.load();
  }

  private async loadAgentFolderLevel(folderPath: string): Promise<Settings> {
    return this.loadAgentSettingsForPaths(
      [folderPath],
      this.agentFolderSources,
      SettingsLevel.Folder
    );
  }

  private async loadFolderLevelByPath(folderPath: string): Promise<Settings> {
    const baseName = path.basename(folderPath);
    if (baseName === AGENT_DIR_NAME || baseName === AGENTS_DIR_NAME) {
      return this.loadAgentFolderLevel(folderPath);
    }
    return this.loadFolderLevel(folderPath);
  }

  /**
   * Load dynamic config settings from Statsig.
   * These are fetched via the feature-flags API and cached.
   */
  private async loadDynamicConfigLevel(): Promise<Settings> {
    if (this.dynamicConfigCache !== null) return this.dynamicConfigCache;

    // Skip dynamic config fetch in e2e test mode to avoid network calls
    if (
      this.dynamicConfigDisabled ||
      getProcessEnvironmentVariable('E2E_MOCK_LLM') === 'true'
    ) {
      this.dynamicConfigCache = {};
      return this.dynamicConfigCache;
    }

    // The flags service owns the network budget (it fails open with
    // defaults), so every read waits for the committed level rather than
    // serving a provisional one.
    return this.getOrStartDynamicConfigLoad();
  }

  private getOrStartDynamicConfigLoad(): Promise<Settings> {
    if (!this.dynamicConfigInflight) {
      const load: Promise<Settings> = this.loadCurrentDynamicConfig(
        () => this.dynamicConfigInflight === load
      );
      this.dynamicConfigInflight = load;
    }
    return this.dynamicConfigInflight;
  }

  /**
   * Fetch until the answer is current: a commit with different defaults that
   * lands during an attempt starts another, so joiners never receive an
   * answer a newer commit has already superseded. The freshness check,
   * publication, and release of the in-flight slot are one synchronous step,
   * so no commit can land between them. A superseded load (refresh, auth
   * reset, dispose) returns its level to its joiners without publishing.
   */
  private async loadCurrentDynamicConfig(
    isCurrent: () => boolean
  ): Promise<Settings> {
    while (true) {
      const generation = getFeatureFlagsGeneration();
      const { raw, level } = await this.fetchDynamicConfigSource();
      if (!isCurrent()) return level;
      const source = { raw, generation };
      if (!this.isDynamicConfigStale(source)) {
        this.dynamicConfigSource = source;
        this.dynamicConfigCache = level;
        this.dynamicConfigInflight = null;
        return level;
      }
    }
  }

  /**
   * True when a flags commit newer than `source` carries different Factory
   * defaults. The committed value is only the trigger for another
   * fetchDynamicConfigs() call and is never served: it belongs to whichever
   * principal last committed, not necessarily the caller's.
   */
  private isDynamicConfigStale(source: DynamicConfigSource | null): boolean {
    return (
      source !== null &&
      getFeatureFlagsGeneration() !== source.generation &&
      !isDeepStrictEqual(getDynamicConfig(CLI_DEFAULT_SETTINGS), source.raw)
    );
  }

  /**
   * Never rejects: a failed fetch or a payload the builder cannot handle is
   * the empty level, so the load and recovery slots always settle.
   */
  private async fetchDynamicConfigSource(): Promise<{
    raw: unknown;
    level: Settings;
  }> {
    let raw: unknown;
    try {
      raw = (await fetchDynamicConfigs())[CLI_DEFAULT_SETTINGS];
      return { raw, level: dynamicConfigLevelFrom(raw) };
    } catch (error) {
      logWarn('[SettingsManager] Failed to load dynamic config', {
        cause: error,
      });
      return { raw, level: {} };
    }
  }

  async getSettingsHierarchyWithAttribution(
    startupOptions?: SettingsHierarchyStartupOptions
  ): Promise<SettingsHierarchyLevel[]> {
    const cache = await this.getOrResolveSettingsCache(startupOptions);
    const hierarchy = structuredClone([...cache.hierarchy]);
    cache.hierarchy.forEach((level, i) => {
      const copyLevel = hierarchy[i];
      if (copyLevel && level.modelCatalog)
        copyLevel.modelCatalog = level.modelCatalog;
      level.settings.general?.customModels?.forEach((model, j) => {
        const copy = hierarchy[i]?.settings.general?.customModels?.[j];
        if (!copy) return;
        // Restore Symbol metadata only; keep cloned JSON fields isolated.
        const symbols = Object.getOwnPropertyDescriptors(model);
        for (const key of Object.keys(symbols)) delete symbols[key];
        Object.defineProperties(copy, symbols);
      });
    });
    return hierarchy;
  }

  /**
   * The skill fields of the same cached hierarchy `getSettingsHierarchyWithAttribution`
   * returns, in the same row order, without copying the other settings
   * families or file layers. Still a deep copy: the rows alias folder-source
   * caches, so handing them out uncloned would let a consumer corrupt them.
   * The one exception is `systemPrompt`: an immutable string that is most of
   * a skill's bytes, so it is shared rather than serialized through
   * `structuredClone` on every call.
   */
  async getSkillSettingsHierarchy(): Promise<SkillSettingsHierarchyLevel[]> {
    const cache = await this.getOrResolveSettingsCache();
    return cache.hierarchy.map((row) => ({
      level: row.level,
      origin: row.origin,
      folderPath: row.folderPath,
      skills: (row.settings.skills ?? []).map(({ systemPrompt, ...rest }) => ({
        ...structuredClone(rest),
        systemPrompt,
      })),
      disabledSkills: [...(row.settings.general?.disabledSkills ?? [])],
    }));
  }

  /**
   * The resolved snapshot together with the attribution view of the hierarchy
   * it was merged from, both from one cache entry so settings, per-level
   * attribution, rule sources, and revision never straddle a commit. Both are
   * the entry's own objects: the same snapshot and the same frozen rows come
   * back for every call within a revision, so a caller can compare them by
   * identity. Skill, command, and droid catalogs and file layers stay with
   * `getSettingsHierarchyWithAttribution`.
   */
  async getResolvedSettingsSnapshotWithHierarchy(
    startupOptions?: SettingsHierarchyStartupOptions
  ): Promise<{
    snapshot: ResolvedSettingsSnapshot;
    hierarchy: readonly SettingsAttributionLevel[];
  }> {
    const cache = await this.getOrResolveSettingsCache(startupOptions);
    return { snapshot: cache.snapshot, hierarchy: cache.attribution };
  }

  /**
   * The revision the next resolved snapshot will carry. A snapshot's
   * `revision` equals this value exactly while nothing has invalidated the
   * resolution it came from, so a consumer holding derived state can test
   * that state's currency with one integer compare instead of re-resolving.
   */
  getSettingsRevision(): number {
    return this.resolvedCacheEpoch;
  }

  private getWorkspaceTrustResolution(): WorkspaceTrustResolution {
    const cwd = this.workingDirectory ?? process.cwd();
    const { projectPath } = this.paths.getPathsSync();
    const rawRoot = projectPath ? path.dirname(projectPath) : cwd;
    this.workspaceTrustRoot ??= resolveSandboxPath({ rawPath: rawRoot, cwd });
    return {
      mode: 'enforce',
      trustRoot: this.workspaceTrustRoot,
    };
  }

  /**
   * One resolution per trust key and invalidation epoch. Startup passes its
   * request prerequisites on the first call; concurrent callers join that
   * in-flight resolution instead of starting one without them, so no consumer
   * reads a hierarchy before the policy join publishes.
   */
  private async getOrResolveSettingsCache(
    startupOptions?: SettingsHierarchyStartupOptions
  ): Promise<SettingsResolutionCacheEntry> {
    await this.discoverPaths();
    const workspaceTrust = this.getWorkspaceTrustResolution();
    const trustKey = `${workspaceTrust.mode}:${workspaceTrust.trustRoot}`;
    if (
      this.resolvedCache &&
      this.isLegacyModelUpgradeLayerStale(this.resolvedCache)
    ) {
      this.invalidateResolved();
    }
    if (this.resolvedCache?.trustKey === trustKey) {
      return this.resolvedCache;
    }
    if (
      (this.resolvedCache && this.resolvedCache.trustKey !== trustKey) ||
      (this.resolvedCacheInflight &&
        this.resolvedCacheInflight.trustKey !== trustKey)
    ) {
      this.invalidateResolved();
    }

    const epoch = this.resolvedCacheEpoch;
    if (
      this.resolvedCacheInflight?.epoch === epoch &&
      this.resolvedCacheInflight.trustKey === trustKey
    ) {
      return this.resolvedCacheInflight.promise;
    }

    const promise = this.loadSettingsHierarchyWithAttribution(
      startupOptions
    ).then((loadedHierarchy): SettingsResolutionCacheEntry => {
      const orgPolicyAuthoritative = this.isOrgPolicyAuthoritative();
      const featureFlagsGeneration = getFeatureFlagsGeneration();
      const providerGeneration = legacyModelUpgradeProviderGeneration;
      const resolve = (levels: SettingsHierarchyLevel[]) =>
        resolveSettingsSnapshot(levels, { workspaceTrust, revision: epoch });
      let hierarchy = loadedHierarchy;
      let snapshot = resolve(hierarchy);
      const upgradeLayer = this.resolveLegacyModelUpgradeLayer(
        hierarchy,
        snapshot.settings,
        orgPolicyAuthoritative
      );
      if (upgradeLayer) {
        const before = snapshot;
        hierarchy = [upgradeLayer, ...hierarchy];
        snapshot = resolve(hierarchy);
        snapshot = {
          ...snapshot,
          resolutionChain: [
            ...before.resolutionChain,
            ...modelUpgradeFacts(
              before.settings.general?.sessionDefaultSettings,
              snapshot.settings.general?.sessionDefaultSettings
            ).map((fact) =>
              createResolutionEvent('legacy-model-upgrade-layer', {
                keys: [fact.setting],
                action: 'override',
                // Preserve the debug chain's existing Runtime source vocabulary.
                source: {
                  type: 'builtin-default',
                  key: SettingsProvenanceSource.Runtime,
                },
                value: { [fact.setting]: fact.value },
                reason: fact.reason?.[0],
              })
            ),
          ],
        };
      }
      const entry = {
        snapshot,
        hierarchy,
        attribution: toAttributionView(hierarchy),
        trustKey,
        orgPolicyAuthoritative,
        featureFlagsGeneration,
        legacyModelUpgradeProviderGeneration: providerGeneration,
      };
      if (epoch === this.resolvedCacheEpoch) {
        this.resolvedCache = entry;
      }
      return entry;
    });
    this.resolvedCacheInflight = { epoch, trustKey, promise };
    try {
      return await promise;
    } finally {
      if (this.resolvedCacheInflight?.promise === promise) {
        this.resolvedCacheInflight = null;
      }
    }
  }

  /**
   * Neither an org load that turns authoritative without changing the policy
   * nor a model-flag commit invalidates the cache on its own, but both change
   * which legacy models the layer may upgrade.
   */
  private isLegacyModelUpgradeLayerStale(
    entry: SettingsResolutionCacheEntry
  ): boolean {
    if (
      entry.legacyModelUpgradeProviderGeneration !==
      legacyModelUpgradeProviderGeneration
    ) {
      return true;
    }
    if (!legacyModelUpgradeLayerProvider) return false;
    const authoritative = this.isOrgPolicyAuthoritative();
    if (entry.orgPolicyAuthoritative !== authoritative) return true;
    return (
      authoritative &&
      entry.featureFlagsGeneration !== getFeatureFlagsGeneration()
    );
  }

  /**
   * Model-availability flags decide which replacements the upgrade layer may
   * select. Readers re-resolve on their own, but subscribers that cache
   * resolved values only learn of a changed layer through an event.
   */
  private async reconcileLegacyModelUpgradeLayer(): Promise<void> {
    const entry = this.resolvedCache;
    if (!entry || !this.isLegacyModelUpgradeLayerStale(entry)) return;
    try {
      const next = await this.getOrResolveSettingsCache();
      if (
        isDeepStrictEqual(
          findLegacyModelUpgradeLayer(entry.hierarchy),
          findLegacyModelUpgradeLayer(next.hierarchy)
        )
      ) {
        return;
      }
    } catch (error) {
      logWarn('[SettingsManager] Failed to re-resolve legacy model upgrades', {
        cause: error,
      });
      return;
    }
    if (this.disposed) return;
    this.emitSettingsChanged({ level: SettingsLevel.Runtime });
  }

  /**
   * The top hierarchy row: it sits above org and the `--settings` overlay
   * and wins every precedence rule, so only CLI flags override it.
   */
  private resolveLegacyModelUpgradeLayer(
    hierarchy: readonly SettingsHierarchyLevel[],
    settings: Settings,
    isOrgPolicyAuthoritative: boolean
  ): SettingsHierarchyLevel | undefined {
    const provider = legacyModelUpgradeLayerProvider;
    if (!provider) return undefined;
    try {
      const layer = provider({ hierarchy, settings, isOrgPolicyAuthoritative });
      return layer
        ? {
            level: SettingsLevel.Runtime,
            origin: SettingsOrigin.LegacyModelUpgrade,
            settings: layer,
            label: 'legacy model upgrades',
          }
        : undefined;
    } catch (error) {
      logWarn('[SettingsManager] Failed to resolve legacy model upgrades', {
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Load all settings levels with attribution for source tracking.
   * Order: org -> org plugins -> runtime -> folders -> project(.factory) -> project(.agent skills) -> project plugins -> user(.factory) -> user(.agent skills) -> user plugins -> dynamicConfig -> defaults
   */
  private async loadSettingsHierarchyWithAttribution(
    startupOptions: SettingsHierarchyStartupOptions = {
      remoteReady: Promise.resolve(),
    }
  ): Promise<SettingsHierarchyLevel[]> {
    const {
      remoteReady,
      readinessGate = Promise.resolve(),
      localStartupOperation,
      onLocalHydrated,
      orgPolicy,
      flagsReady = Promise.resolve(),
    } = startupOptions;
    const recordStartupPhases =
      !SettingsManager.hasEmittedStartupSettingsLatency;
    SettingsManager.hasEmittedStartupSettingsLatency = true;
    let featureFlagsGeneration = getFeatureFlagsGeneration();

    const orgSourcePromise = this.resolveOrgSource();
    const loadLocal = recordStartupPhases
      ? recordSettingsStartupPhase(
          StartupPhase.SettingsLocal,
          () => this.loadLocalSettingsHierarchy(orgSourcePromise),
          localStartupOperation
        )
      : this.loadLocalSettingsHierarchy(orgSourcePromise);
    const localPromise = onLocalHydrated
      ? loadLocal.then((local) => {
          onLocalHydrated(this.buildLocalSettingsHierarchy(local));
          return local;
        })
      : loadLocal;
    // The offer is finished on every path that never enters `loadOrgLevel`,
    // which finishes or claims it itself; otherwise the root would carry the
    // part until it arrives or its validity ends.
    const orgPromise = orgSourcePromise.then(async (source) => {
      if (!isRemoteOrgSettingsSource(source)) {
        orgPolicy?.finish();
        return (await localPromise).localOrg ?? {};
      }
      try {
        await remoteReady;
      } catch (error) {
        orgPolicy?.finish();
        throw error;
      }
      return recordStartupPhases
        ? recordSettingsStartupPhase(StartupPhase.SettingsOrg, () =>
            this.loadOrgLevel(source, orgPolicy)
          )
        : this.loadOrgLevel(source, orgPolicy);
    });
    const gates = [() => remoteReady, () => flagsReady];
    const dynamicConfigPromise = promisePool(gates, gates.length, {
      throwErrors: false,
    }).then(({ errors }) => {
      const failure = getFirstTaskError(errors);
      if (failure) {
        throw failure;
      }
      return recordStartupPhases
        ? recordSettingsStartupPhase(StartupPhase.SettingsDynamicConfig, () =>
            this.loadDynamicConfigLevel()
          )
        : this.loadDynamicConfigLevel();
    });
    const [local, org, dynamicConfig] = await Promise.all([
      localPromise,
      orgPromise,
      dynamicConfigPromise,
    ]);

    const resolveReadyHierarchy = async () => {
      let hierarchy = await this.resolveReadySettingsHierarchy(
        local,
        org,
        dynamicConfig
      );
      await readinessGate;
      while (true) {
        const committedFeatureFlagsGeneration = getFeatureFlagsGeneration();
        if (committedFeatureFlagsGeneration === featureFlagsGeneration) {
          return hierarchy;
        }

        featureFlagsGeneration = committedFeatureFlagsGeneration;
        hierarchy = await this.resolveReadySettingsHierarchy(
          local,
          org,
          dynamicConfig
        );
      }
    };
    return recordStartupPhases
      ? recordSettingsStartupPhase(
          StartupPhase.SettingsReady,
          resolveReadyHierarchy
        )
      : resolveReadyHierarchy();
  }

  /**
   * The hierarchy assembled from local sources alone: the runtime overlay,
   * folder, project, and user levels, plus org settings only when the org
   * source is a local file. This is the preview `onLocalHydrated` publishes
   * during startup, for callers that need settings without joining remote
   * sources (and so without waiting on auth or the network). It never
   * carries org policy authority.
   */
  async getLocalSettingsHierarchy(): Promise<SettingsHierarchyLevel[]> {
    return this.buildLocalSettingsHierarchy(
      await this.loadLocalSettingsHierarchy(this.resolveOrgSource())
    );
  }

  private buildLocalSettingsHierarchy(
    local: LocalSettingsHierarchy
  ): SettingsHierarchyLevel[] {
    return this.buildSettingsHierarchyLevels(
      local,
      local.localOrg ?? {},
      {},
      EMPTY_PLUGIN_LEVELS
    );
  }

  private async loadLocalSettingsHierarchy(
    orgSourcePromise: Promise<OrgSettingsSource>
  ): Promise<LocalSettingsHierarchy> {
    await this.discoverPaths();

    const cwd = this.workingDirectory ?? process.cwd();

    const { folderPaths: factoryFolderPaths } = this.paths.getPathsSync();
    const { folderPaths: agentFolderPaths } = this.agentPaths.getAllPathsSync();

    const ancestorDepthFromCwd = (dotFolderPath: string): number => {
      const ancestor = path.dirname(dotFolderPath);
      const rel = path.relative(cwd, ancestor);
      if (!rel || rel === '.') return 0;
      return rel.split(path.sep).filter((p) => p === '..').length;
    };

    const agentPriorityForPath = (folderPath: string): number => {
      const baseName = path.basename(folderPath);
      if (baseName === AGENTS_DIR_NAME) return 1;
      if (baseName === AGENT_DIR_NAME) return 2;
      logWarn('[SettingsManager] Unexpected agent folder name', {
        path: folderPath,
        name: baseName,
      });
      return 3;
    };

    const folderEntries = [
      ...factoryFolderPaths.map((p) => ({
        type: 'factory' as const,
        path: p,
        depth: ancestorDepthFromCwd(p),
        priority: 0,
      })),
      ...agentFolderPaths.map((p) => ({
        type: 'agent' as const,
        path: p,
        depth: ancestorDepthFromCwd(p),
        priority: agentPriorityForPath(p),
      })),
    ].sort((a, b) => a.depth - b.depth || a.priority - b.priority);

    // Load folder levels with attribution
    const foldersPromise = Promise.all(
      folderEntries.map(async (entry) => {
        if (entry.type === 'factory') {
          const loaded = await this.getOrCreateFolderSource(
            entry.path
          ).loadWithLayers();
          return {
            path: entry.path,
            settings: loaded.effective,
            layers: loaded.layers,
          };
        }
        return {
          path: entry.path,
          settings: await this.loadAgentFolderLevel(entry.path),
          layers: [],
        };
      })
    );

    const [
      orgSource,
      localOrg,
      runtime,
      automation,
      user,
      userAgent,
      folders,
      project,
      projectAgent,
      pluginMetadata,
    ] = await Promise.all([
      orgSourcePromise,
      orgSourcePromise.then((source) =>
        isRemoteOrgSettingsSource(source)
          ? undefined
          : this.loadOrgLevel(source)
      ),
      this.loadRuntimeSettingsLevel(),
      this.loadAutomationLevel(),
      this.loadUserFolderWithLayers(),
      this.loadUserAgentFolder(),
      foldersPromise,
      this.loadProjectFolderWithLayers(),
      this.loadProjectAgentFolder(),
      this.pluginSettingsLoader.loadLocalMetadata(),
    ]);

    return {
      cwd,
      orgSource,
      localOrg,
      runtime,
      automation,
      user,
      userAgent,
      folders,
      project,
      projectAgent,
      pluginMetadata,
    };
  }

  private async resolveReadySettingsHierarchy(
    local: LocalSettingsHierarchy,
    org: Settings,
    dynamicConfig: Settings
  ): Promise<SettingsHierarchyLevel[]> {
    const { cwd, user, project, pluginMetadata } = local;
    const { userPath, projectPath } = this.paths.getPathsSync();
    const installableLevels = [
      {
        level: SettingsLevel.Org,
        origin: SettingsOrigin.OrgRemote,
        settings: org,
      },
      {
        level: SettingsLevel.Project,
        origin: SettingsOrigin.ProjectSettings,
        settings: project.effective,
        folderPath: projectPath ?? undefined,
      },
      {
        level: SettingsLevel.User,
        origin: SettingsOrigin.UserSettings,
        settings: user.effective,
        folderPath: userPath,
      },
    ];
    const enabledPluginIdsByScope = resolveEnabledPluginIdsByScope(
      buildPluginEnablement(installableLevels)
    );
    // Snapshot what this resolution reads so a later flag commit can tell
    // whether it changed the policy or defaults.
    const settingsFeatureFlags = readSettingsFeatureFlags();
    this.settingsFeatureFlags = settingsFeatureFlags;
    const {
      sources: configuredMarketplaces,
      strictPolicyEnabled,
      strictPolicyUnresolvable,
    } = resolveConfiguredMarketplaces(installableLevels, cwd);
    if (strictPolicyUnresolvable) {
      // Counted rather than repaired: managed settings also reach clients by
      // MDM, so no server-side backfill can see every org in this state.
      Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
        operation: 'resolve-marketplaces',
        status: 'failure',
        reason: 'strict-allowlist-unmatchable',
      });
      logWarn('Strict marketplace allowlist kept no usable entries', {
        reason: 'strict-allowlist-unmatchable',
      });
    }
    const policy: MarketplacePolicyState = {
      configuredMarketplaces,
      strictPolicyEnabled,
      strictPolicyUnresolvable,
    };
    const [orgPlugin, userPlugin, projectPlugin] = await Promise.all([
      this.loadPluginSettings(
        SettingsLevel.Org,
        enabledPluginIdsByScope,
        policy,
        pluginMetadata
      ),
      this.loadPluginSettings(
        SettingsLevel.User,
        enabledPluginIdsByScope,
        policy,
        pluginMetadata
      ),
      this.loadPluginSettings(
        SettingsLevel.Project,
        enabledPluginIdsByScope,
        policy,
        pluginMetadata
      ),
    ]);

    return this.buildSettingsHierarchyLevels(
      local,
      org,
      {
        ...dynamicConfig,
        general: {
          ...settingsFeatureFlags.tuiDefaults,
          ...dynamicConfig.general,
        },
      },
      {
        org: orgPlugin,
        project: projectPlugin,
        user: userPlugin,
      }
    );
  }

  /**
   * The one place that fixes level order and attribution. Both the published
   * hierarchy and the local-only preview go through it so they can never
   * disagree on precedence.
   */
  private buildSettingsHierarchyLevels(
    local: LocalSettingsHierarchy,
    org: Settings,
    dynamicConfig: Settings,
    plugins: PluginSettingsLevels
  ): SettingsHierarchyLevel[] {
    const {
      runtime,
      automation,
      user,
      userAgent,
      folders,
      project,
      projectAgent,
    } = local;
    const { userPath, projectPath } = this.paths.getPathsSync();
    const automationPath = this.resolveAutomationPath();
    const userSettings = withConnectedModelProviders(
      user.effective,
      this.connectedModelProviders
    );

    return materializeModelProviders<SettingsHierarchyLevel>([
      {
        level: SettingsLevel.Org,
        origin: SettingsOrigin.OrgRemote,
        settings: org,
        label: 'org settings (remote)',
      },
      {
        level: SettingsLevel.Org,
        origin: SettingsOrigin.OrgPlugin,
        settings: plugins.org,
        label: 'org plugins (remote)',
      },
      ...(runtime
        ? [
            {
              level: SettingsLevel.Runtime as const,
              origin: hasTrustedRuntimeSettingsSource(
                this.runtimeSettingsOverlay
              )
                ? SettingsOrigin.RuntimeGenerated
                : SettingsOrigin.Runtime,
              settings: runtime,
              label: 'runtime --settings overlay',
            },
          ]
        : []),
      // Automation-level skills sit above folder/project/user sources so an
      // automation's own skills shadow same-name repo/plugin/builtin skills,
      // while org-managed settings stay supreme.
      ...(automationPath && automation.skills
        ? [
            {
              level: SettingsLevel.Folder as const,
              origin: SettingsOrigin.Automation,
              settings: automation,
              folderPath: automationPath,
              label: `automation ${automationPath}/skills`,
            },
          ]
        : []),
      ...folders.map((f) => ({
        level: SettingsLevel.Folder as const,
        origin: SettingsOrigin.Folder,
        settings: f.settings,
        layers: f.layers,
        folderPath: f.path,
        label: `folder ${f.path}/settings.json`,
      })),
      {
        level: SettingsLevel.Project,
        origin: SettingsOrigin.ProjectSettings,
        settings: project.effective,
        layers: project.layers,
        folderPath: projectPath ?? undefined,
        label: `project ${projectPath ?? '<none>'}/settings.json`,
      },
      {
        level: SettingsLevel.Project,
        origin: SettingsOrigin.ProjectAgentDir,
        settings: projectAgent,
        label: `project ${projectPath ? path.dirname(projectPath) : '<none>'}/.agent/`,
      },
      {
        level: SettingsLevel.Project,
        origin: SettingsOrigin.ProjectPlugin,
        settings: plugins.project,
        label: 'project plugins',
      },
      {
        level: SettingsLevel.User,
        origin: SettingsOrigin.UserSettings,
        settings: userSettings,
        layers: user.layers,
        folderPath: userPath,
        label: `user ${userPath}/settings.json`,
      },
      {
        level: SettingsLevel.User,
        origin: SettingsOrigin.UserAgentDir,
        settings: userAgent,
        label: `user ${path.dirname(userPath)}/.agent/`,
      },
      {
        level: SettingsLevel.User,
        origin: SettingsOrigin.UserPlugin,
        settings: plugins.user,
        label: 'user plugins',
      },
      {
        level: SettingsLevel.Dynamic,
        origin: SettingsOrigin.Dynamic,
        settings: dynamicConfig,
        label: 'dynamic config (remote)',
      },
      {
        level: SettingsLevel.BuiltIn,
        origin: SettingsOrigin.Builtin,
        settings: defaultSettings(),
        label: 'builtin defaults (hardcoded)',
      },
    ]);
  }

  private async loadPluginSettings(
    scope: SettingsLevel,
    enabledPluginIdsByScope: ReadonlyMap<SettingsLevel, ReadonlySet<string>>,
    policy: MarketplacePolicyState,
    localMetadata: PluginSettingsLocalMetadata
  ): Promise<Settings> {
    try {
      const result = await this.pluginSettingsLoader.load({
        scope,
        enabledPluginIds: enabledPluginIdsByScope.get(scope) ?? new Set(),
        localMetadata,
        ...policy,
      });
      return result.settings;
    } catch (error) {
      logException(error, 'Failed to load plugin settings (settings manager)', {
        name: scope,
      });
      return {};
    }
  }

  // ===========================================================================
  // Private: Cache Management
  // ===========================================================================

  /**
   * Null the resolved cache and advance the invalidation epoch so any
   * in-flight resolution skips its cache write-back.
   */
  private invalidateResolved(): void {
    this.resolvedCache = null;
    this.resolvedCacheInflight = null;
    this.resolvedCacheEpoch += 1;
  }

  private invalidateCache(level: SettingsLevel, folderPath?: string): void {
    this.invalidateResolved();

    switch (level) {
      case SettingsLevel.Org:
        this.orgSettingsCache = null;
        break;
      case SettingsLevel.User:
        this.userFolderSource?.invalidate();
        this.userAgentFolderSources.forEach((source) => source.invalidate());
        break;
      case SettingsLevel.Project:
        this.projectFolderSource?.invalidate();
        this.projectAgentFolderSources.forEach((source) => source.invalidate());
        break;
      case SettingsLevel.Folder:
        if (folderPath) {
          this.folderSources.get(folderPath)?.invalidate();
          this.agentFolderSources.get(folderPath)?.invalidate();
          if (this.automationFolderSource?.getFolderPath() === folderPath) {
            this.automationFolderSource.invalidate();
          }
        }
        break;
      default:
        break;
    }
  }
}
