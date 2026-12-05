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
import { createHash } from 'node:crypto';
// The `node:` scheme keeps this the builtin under jsdom-environment consumers,
// where a bare `util` resolves to the browser polyfill, which lacks it.
import { isDeepStrictEqual } from 'node:util';
import * as path from 'path';

import { AUTOMATIONS_DIR_NAME } from '@factory/common/automations';
import {
  CLI_DEFAULT_SETTINGS,
  FactoryFeatureFlags,
} from '@factory/common/feature-flags';
import { FactoryTier } from '@factory/common/organization';
import {
  ManagedSettingsSchema,
  QuarantinedMarketplaceEntriesSchema,
  type ManagedSettings,
  type ManagedSettingsResponse,
  type Settings,
  type AuthoredSettings,
  type ResolvedSettings,
  type GeneralSettings,
  type HookSettings,
  type SettingsResolutionEvent,
} from '@factory/common/settings';
import {
  DroidHookEventSchema,
  type DroidHookEvent,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  FACTORY_REQUEST_SURFACE_HEADER,
  FACTORY_EXEC_OUTPUT_FORMAT_HEADER,
  FACTORY_EXEC_INPUT_FORMAT_HEADER,
} from '@factory/droid-sdk-core/protocol/droid/schemas/constants';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { EnvironmentVariable } from '@factory/environment';
import {
  logException,
  logInfo,
  logWarn,
  logWarnOnce,
  Metrics,
} from '@factory/logging';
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
import { assertNever, getErrorCode } from '@factory/utils/errors';
import {
  getRefusedRedirectReason,
  isAbortTimeoutError,
  isTimeoutError,
  isTransientFetchError,
  withTimeout,
} from '@factory/utils/function';
import { countQuarantinedStrictMarketplaces } from '@factory/utils/managedSettings';
import { CONNECTED_MODEL_PROVIDERS } from '@factory/utils/models';
import { getFirstTaskError, promisePool } from '@factory/utils/promise';
import {
  assertAuthoredSettings,
  createResolutionEvent,
  modelUpgradeFacts,
  resolvedSettings,
  SettingsProvenanceSource,
} from '@factory/utils/settings';

import { getCachedEnterpriseStatus } from '../../auth/src/auth/common/cache';
import { IdentityAvailability } from '../../auth/src/auth/common/enums';
import { hasPersistedCredentialsSync } from '../../auth/src/credentials/presence';
import {
  getProcessEnvironment,
  getProcessEnvironmentVariable,
  getRuntimeSettingsPathFromEnv,
  setProcessEnvironmentVariable,
} from '../../environment/src';
import {
  fetchDynamicConfigs,
  getDynamicConfig,
  getFeatureFlagsGeneration,
  getFlag,
  subscribeFeatureFlagChanges,
} from '../../feature-flags/src';
import { withFileLock } from '../../file-lock/src';
import { isMissingFileError } from '../../json-store/src';
import { getSystemManagedSettingsPath } from '../../managed-settings/src';
import { AgentSettingsFolder } from './AgentSettingsFolder';
import { AgentSettingsPaths } from './AgentSettingsPaths';
import {
  AutomationSettingsFolder,
  resolveAutomationRootForCwd,
} from './AutomationSettingsFolder';
import {
  AGENT_DIR_NAME,
  AGENTS_DIR_NAME,
  INVALID_SETTINGS_FILE_REASON,
  MANAGED_SETTINGS_REMOTE_TIMEOUT_MS,
  ORG_SETTINGS_COLD_WAIT_MS,
  ORG_SETTINGS_FAILED_LOAD_RETRY_MS,
  ORG_SETTINGS_SHARED_CACHE_TTL_MS,
  REQUIRED_RUNTIME_SETTINGS_OVERLAY_ERROR,
  SETTINGS_FILE_NAME,
  LEGACY_SESSION_FIELDS,
  SETTINGS_LOCAL_FILE_NAME,
} from './constants';
import {
  CustomUrlLoadFailure,
  OrgLoadOutcome,
  OrgPolicyAuthority,
  OrgPolicyJoin,
  OrgPolicyStanding,
  OrgValueKind,
  PrincipalMatch,
  SettingsFileLayerErrorCode,
  SettingsHookFileKind,
  SettingsOrigin,
} from './enums';
import {
  FactorySettingsFolder,
  isInvalidSettingsFileError,
} from './FactorySettingsFolder';
import { FolderSettingsSource } from './FolderSettingsSource';
import { getManagedSettings } from './getManagedSettings';
import { parseManagedSettingsBytes } from './jsonc';
import { mergeCommands } from './mergeCommands';
import {
  keptHookCopies,
  settingsHookCopies,
  splitLocalHookPreferences,
} from './mergeHooks';
import {
  isAzureFoundryByokEnabled,
  materializeModelProviders,
  withConnectedModelProviders,
} from './ModelProviders';
import {
  fetchOrgPolicy,
  getOrgPolicyOwner,
  resetSharedOrgPolicyOwner,
  withinOrgPolicyStaleWindow,
} from './OrgPolicyOwner';
import {
  loadOrgSettingsDiskCache,
  matchPrincipal,
  resolveOrgSettingsIdentity,
  writeOrgSettingsDiskCache,
} from './orgSettingsDiskCache';
import { discoverSettingsPathsSync, isRootedWithoutDrive } from './paths';
import {
  buildPluginEnablement,
  PluginSettingsLoader,
  readPluginPolicyFlags,
  resolveConfiguredMarketplaces,
  resolveEnabledPluginIdsByScope,
} from './PluginSettingsLoader';
import {
  hasTrustedRuntimeSettingsSource,
  loadRuntimeSettingsOverlay,
} from './RuntimeSettingsOverlay';
import { resolveSandboxPath } from './sandbox-paths';
import { withoutFactorySeededDroids } from './seededDroids';
import {
  assertValidGeneralSettingsUpdate,
  isObjectRecord,
  keepInvalidGeneralValues,
  migrateLegacyRoutedModelVisibility,
  normalizeGeneralSettings,
  parseAuthoredGeneralSettings,
} from './SettingsParsing';
import { SettingsPaths } from './SettingsPaths';
import {
  composeGeneralUpdates,
  defaultSettings,
  dropMcpServersShadowedByOrg,
  isAgentMachine,
  mergeSkills,
  mergeUpdates,
  readReasoningEffortPolicyEnabled,
  resolveSettingsSnapshot,
  transformManagedSettingsToSettings,
  withoutWrittenGeneralSettings,
} from './SettingsResolver';
import { resolveOrgSettingsSource } from './startupTelemetry';
import { userCloudMcpServers } from './UserCloudMcpServers';
import { resolveSettingsFileLockPath } from './userSettingsFiles';

import type { IdentityResolution } from '../../auth/src';
import type {
  ConnectedModelProviderAvailableModels,
  ConnectedModelProviderEntry,
  RawAuthoredSettingsPatch,
  RuntimeSettingsOverlayOptions,
  InvalidGeneralValue,
  LegacyModelUpgradeLayerProvider,
  LoadedSettingsFolder,
  MarketplacePolicyState,
  OrgAccessSettings,
  OrgAuthoritySnapshot,
  OrgPolicyFetchResult,
  OrgPolicyLoadResult,
  OrgPolicyRequestContext,
  OrgPolicyScopeEnd,
  OrgPolicySource,
  OrgSettingsDiskCachePayload,
  OrgSettingsIdentity,
  OrgSettingsSourceRef,
  PluginSettingsLocalMetadata,
  RawSettingsMutationCommitCheck,
  RawSettingsMutationOptions,
  RawSettingsMutationResult,
  ResolvedSettingsSnapshot,
  SettingsAttributionLevel,
  SettingsChangedEvent,
  SettingsFolderFactory,
  SettingsHierarchyLevel,
  SettingsJsonRead,
  SettingsRefreshOptions,
  SettingsHierarchyStartupOptions,
  SettingsUpdate,
  SettingsUpdater,
  LevelSettingsUpdateOptions,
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
    azureFoundryByok: isAzureFoundryByokEnabled(),
    byokProviders: getFlag(FactoryFeatureFlags.ByokProviders),
    connectedModelProviders: CONNECTED_MODEL_PROVIDERS.map((provider) =>
      getFlag(provider.featureFlag)
    ),
    customModelEnvAllowlist: getFlag(
      FactoryFeatureFlags.EnforceCustomModelEnvBaseUrlAllowlist
    ),
    pluginPolicy: readPluginPolicyFlags(),
    reasoningEffortPolicy: readReasoningEffortPolicyEnabled(),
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
  // Dynamic config is a defaults channel, not a delivery channel for
  // executable hook config or MCP servers; org-managed settings are the only
  // remote source of both. The schema accepts them because it is shared with
  // the org-managed sources, so they are dropped before admission, which
  // would otherwise report hook issues to the user.
  const {
    hooks: _hooks,
    orgMcpServers: _orgMcpServers,
    ...managed
  } = parsed.data;
  if (Object.keys(managed).length === 0) return {};
  const settings = transformManagedSettingsToSettings(managed);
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

type GeneralSettingsUpdate = NonNullable<SettingsUpdate['general']>;

interface PendingUserWrite {
  readonly optimistic: SettingsUpdate | undefined;
  /**
   * Unsaved settings changed after this write was queued: newer than the
   * write, so it neither hides nor supersedes them.
   */
  later: SettingsUpdate['general'];
}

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

/** What a successful managed-settings answer says, as the manager adopts it. */
interface OrgApiAnswer {
  settings: Settings;
  orgTier: FactoryTier | null;
  /**
   * The server's CMEK verdict as the response stated it; never taken from
   * managed settings or disk.
   */
  cmekEnabled: boolean | undefined;
  /**
   * When the response arrived: a shared-cache hit can be adopted well after
   * it was fetched, so staleness is measured from here, not adoption.
   */
  receivedAt: number;
  /**
   * The principal the shared owner scoped the request to. Null for a request
   * it did not scope: that one reads the credential again as it is sent, so
   * its answer is verified for no principal.
   */
  source: OrgSettingsSourceRef | null;
}

/** What a full org load is started with. */
interface OrgLoadStart {
  source?: OrgSettingsSource;
  /** An answer a startup root requested, for the shared load to claim. */
  initial?: InitialLoad<ManagedSettingsResponse>;
  /** An explicit re-pull: the shared scope's cached answer is dropped first. */
  forced?: boolean;
}

/**
 * The manager's subscription to a shared scope: the owner's handle, and
 * what the manager tracks of the successes the scope numbers (see
 * `OrgPolicyLoadResult`).
 */
interface OrgPolicySubscription {
  /** The owner's handle for the subscription. */
  source: OrgPolicySource;
  /** The principal the scope is keyed on. */
  identity: OrgSettingsIdentity;
  /**
   * The number of the last owner success the manager committed from this
   * subscription; 0 before one, which is below every published number.
   */
  applied: number;
  /**
   * The scope's last publication while a load of the manager was pending,
   * when that was a success, until the pending state ends.
   */
  kept: Extract<OrgPolicyLoadResult, { status: 'success' }> | undefined;
}

/**
 * Outcome of a full org load, one member per way it ends (see
 * `OrgLoadOutcome`), each carrying only what its commit adopts. The tier,
 * the CMEK verdict, the disk snapshot, and the sticky auth classification
 * are DESCRIBED here and APPLIED only by the identity-guarded commit
 * (onOrgSettingsLoaded), never by the load itself. A principal end the
 * direct loader finds after its answer is not a result: that loader applies
 * it at once, behind its supersession check (`loadOrgLevelFromApi`).
 * `quarantinedStrictMarketplaceCount` counts the org strict marketplace
 * entries dropped as malformed.
 */
type OrgLoadResult =
  | (OrgApiAnswer & {
      outcome: OrgLoadOutcome.VerifiedApi;
      quarantinedStrictMarketplaceCount: number;
      /** The number the shared owner gave the answer. */
      sequence: number;
    })
  | (OrgApiAnswer & { outcome: OrgLoadOutcome.BorrowedApi })
  | (OrgApiAnswer & {
      outcome: OrgLoadOutcome.UnscopedApi;
      quarantinedStrictMarketplaceCount: number;
      /** SWR snapshot to persist, when the load resolved an identity. */
      persist: OrgSettingsDiskCachePayload | undefined;
    })
  | {
      outcome: OrgLoadOutcome.ConfiguredPolicy;
      settings: Settings;
      quarantinedStrictMarketplaceCount: number;
      /** The document it was read from; null for an empty policy no document states. */
      source: OrgSettingsSourceRef | null;
    }
  | {
      outcome:
        | OrgLoadOutcome.Degraded
        | OrgLoadOutcome.AuthFailed
        | OrgLoadOutcome.SignedOut;
    };

/**
 * The settings a load hands its hydration waiters. One without content hands
 * them `{}`: the empty policy a signed-out load commits, or a placeholder
 * for a failed one, which the commit never adopts.
 */
function orgLoadSettings(result: OrgLoadResult): Settings {
  return 'settings' in result ? result.settings : {};
}

/**
 * The org level's value; see `OrgValueKind`. Content carries the source it
 * came from, null when nothing names it.
 */
type OrgValue =
  | {
      kind:
        | OrgValueKind.Cold
        | OrgValueKind.Provisional
        | OrgValueKind.Released;
    }
  | {
      kind: OrgValueKind.Held;
      settings: Settings;
      source: OrgSettingsSourceRef | null;
      /** The empty policy of a load that found the process signed out. */
      signedOut: boolean;
    }
  | {
      kind: OrgValueKind.Borrowed;
      settings: Settings;
      source: OrgSettingsSourceRef | null;
      receivedAt: number;
    };

/** A value a commit assigns: content, with its receipt when borrowed. */
type CommittedOrgValue = Extract<OrgValue, { settings: Settings }>;

/** The user servers (cloud) level: remote, so only a full resolution has it. */
function userCloudMcpServersSettings(): Settings {
  const servers = userCloudMcpServers.servers;
  return Object.keys(servers).length > 0
    ? { mcp: { mcpServers: { ...servers } } }
    : {};
}

/**
 * The settings the org level serves: its content, `{}` while provisional,
 * and none while cold or released.
 */
function servedOrgSettings(value: OrgValue): Settings | null {
  switch (value.kind) {
    case OrgValueKind.Held:
    case OrgValueKind.Borrowed:
      return value.settings;
    case OrgValueKind.Provisional:
      return {};
    case OrgValueKind.Cold:
    case OrgValueKind.Released:
      return null;
    default:
      return assertNever(value);
  }
}

/** The deliberate empty policy of a source that has none to state. */
const EMPTY_CONFIGURED_ORG_POLICY: OrgLoadResult = {
  outcome: OrgLoadOutcome.ConfiguredPolicy,
  settings: {},
  quarantinedStrictMarketplaceCount: 0,
  source: null,
};

/**
 * A load of a raw managed-settings document that no server pre-filtered,
 * read from `source`, null when nothing names where it was read from.
 */
function orgLoadFromManagedSettings(
  raw: unknown,
  settings: ManagedSettings,
  source: OrgSettingsSourceRef | null
): OrgLoadResult {
  return {
    outcome: OrgLoadOutcome.ConfiguredPolicy,
    settings: transformManagedSettingsToSettings(settings),
    quarantinedStrictMarketplaceCount: countQuarantinedStrictMarketplaces(
      QuarantinedMarketplaceEntriesSchema.safeParse(raw ?? {}).data ?? []
    ),
    source,
  };
}

/**
 * The outcome of a managed-settings answer. `scopedTo` is the principal the
 * shared owner scoped the request to, and its result is the owner's, whose
 * number a success keeps. `unshared` marks an answer to a request it did
 * not scope, with the identity the load resolved, under which its snapshot
 * is persisted; the shared owner persists its own answers.
 */
function orgLoadFromPolicyResult(
  request:
    | { result: OrgPolicyLoadResult; scopedTo: OrgSettingsIdentity }
    | {
        result: OrgPolicyFetchResult;
        unshared: { identity: OrgSettingsIdentity | undefined };
      }
): OrgLoadResult {
  switch (request.result.status) {
    case 'auth-failed':
      return { outcome: OrgLoadOutcome.AuthFailed };
    case 'degraded':
      return { outcome: OrgLoadOutcome.Degraded };
    case 'success':
    case 'stale':
      break;
    default:
      return assertNever(request.result);
  }
  const { response, receivedAt } = request.result;
  if (!response.settings) {
    logInfo('[SettingsManager] No org settings configured');
  }
  const orgTier = response.factoryTier ?? null;
  const answer: OrgApiAnswer = {
    settings: response.settings
      ? transformManagedSettingsToSettings(response.settings)
      : {},
    orgTier,
    cmekEnabled: response.cmekEnabled,
    receivedAt,
    source:
      'scopedTo' in request
        ? { kind: 'api', identity: request.scopedTo }
        : null,
  };
  if (request.result.status === 'stale') {
    return { outcome: OrgLoadOutcome.BorrowedApi, ...answer };
  }
  const quarantinedStrictMarketplaceCount =
    response.quarantinedStrictMarketplaceCount ?? 0;
  if ('scopedTo' in request) {
    return {
      outcome: OrgLoadOutcome.VerifiedApi,
      ...answer,
      quarantinedStrictMarketplaceCount,
      sequence: request.result.sequence,
    };
  }
  const { unshared } = request;
  return {
    outcome: OrgLoadOutcome.UnscopedApi,
    ...answer,
    quarantinedStrictMarketplaceCount,
    persist: unshared.identity && {
      ...unshared.identity,
      managedSettings: response.settings ?? null,
      factoryTier: orgTier,
      revision: response.revision ?? null,
      cachedAt: receivedAt,
      cmekEnabled: response.cmekEnabled,
      quarantinedStrictMarketplaceCount,
    },
  };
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
 * always were, except the `mcp` of each level below the organization MCP
 * servers, which is a copy without the entries those servers hide: a row
 * lists the MCP entries the resolver merged.
 */
function toAttributionView(
  hierarchy: readonly SettingsHierarchyLevel[]
): readonly SettingsAttributionLevel[] {
  // The upgrade layer restates a value some other level owns; attributing it
  // would report the setting as locked by a runtime overlay.
  return Object.freeze(
    dropMcpServersShadowedByOrg(
      hierarchy.filter(
        ({ origin }) => origin !== SettingsOrigin.LegacyModelUpgrade
      )
    ).map(
      ({
        level,
        origin,
        folderPath,
        label,
        modelCatalog,
        settings: { general, hooks, hookIssues, mcp, outputStyles },
      }): SettingsAttributionLevel =>
        Object.freeze({
          level,
          origin,
          folderPath,
          label,
          modelCatalog,
          settings: Object.freeze({
            general,
            hooks,
            hookIssues,
            mcp,
            outputStyles,
          }),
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

/**
 * Whether the member's user servers (cloud) are asked for under `source`.
 * Airgap cannot reach Prem, e2e runs must not depend on it, and without an
 * API base URL there is nothing to ask.
 */
function loadsUserCloudMcpServers(source: OrgSettingsSource): boolean {
  return source !== 'airgap' && source !== 'e2e' && source !== 'unconfigured';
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

  private connectedModelProviderAvailableModels: ConnectedModelProviderAvailableModels =
    new Map();

  /**
   * The models each connected provider's account can use, from the latest
   * connection sync; never persisted. Notifies settings listeners only when
   * the models change, so model lists refresh without a settings.json edit.
   * Returns whether they changed.
   */
  setConnectedModelProviderAvailableModels(
    availableModels: ConnectedModelProviderAvailableModels
  ): boolean {
    const current = this.connectedModelProviderAvailableModels;
    const unchanged =
      current.size === availableModels.size &&
      [...availableModels].every(([type, models]) => {
        const previous = current.get(type);
        return (
          previous?.length === models.length &&
          models.every((model, index) => previous[index] === model)
        );
      });
    if (unchanged) return false;
    this.connectedModelProviderAvailableModels = availableModels;
    this.invalidateResolved();
    this.emitSettingsChanged({ level: SettingsLevel.User });
    return true;
  }

  private principalEpoch = 0;

  private unsubscribeUserCloudMcpServers: (() => void) | null = null;

  private orgLoadSettled = false;

  /** Set while this manager retires a principal, which it announces itself. */
  private retiringPrincipal = false;

  private followUserCloudMcpServers(): void {
    if (this.unsubscribeUserCloudMcpServers || this.disposed) return;
    this.unsubscribeUserCloudMcpServers = userCloudMcpServers.subscribe(() => {
      this.invalidateResolved();
      if (this.retiringPrincipal) return;
      this.emitSettingsChanged({
        level: SettingsLevel.User,
        fromFactoryAccount: true,
      });
    });
  }

  /**
   * Asks the Factory account for the member's user servers (cloud) again,
   * unless the org source rules them out. Never rejects.
   */
  async refreshUserCloudMcpServers(): Promise<void> {
    if (this.disposed || !userCloudMcpServers.hasSource()) return;
    if (!loadsUserCloudMcpServers(await this.resolveOrgSource())) return;
    this.followUserCloudMcpServers();
    await userCloudMcpServers.refresh();
  }

  /**
   * Joins the first answer for the member's user servers (cloud) under the
   * current principal, so a turn that starts now has them in its settings.
   * It joins the request the first resolution sends, or sends that one
   * request itself. It resolves at once when an answer came since the last
   * principal change or when the org source rules the list out. Bounded by
   * the same budget as the org settings join; false when the budget ended
   * the wait. Never rejects.
   */
  async waitForUserCloudMcpServers(): Promise<boolean> {
    try {
      await withTimeout(
        this.startUserCloudMcpServersLoad(this.resolveOrgSource()),
        MANAGED_SETTINGS_REMOTE_TIMEOUT_MS
      );
      return true;
    } catch (error) {
      // The load itself never rejects, so only the budget ends the wait.
      logWarn(
        '[SettingsManager] User servers (cloud) list outlived the turn join budget; the turn starts without it',
        { timeout: MANAGED_SETTINGS_REMOTE_TIMEOUT_MS, cause: error }
      );
      return false;
    }
  }

  /**
   * How many times this manager has retired what it derived from a
   * principal. A connection result fetched under an earlier count may belong
   * to an account the process no longer holds, so its sync must not apply it.
   */
  getPrincipalEpoch(): number {
    return this.principalEpoch;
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

  // User-level writes in queue order, each until it lands or fails.
  private readonly pendingUserWrites = new Map<
    PendingUserWrite,
    Promise<unknown>
  >();

  // Never saved: see updateUnsavedUserSettings.
  private unsavedUserSettings: SettingsUpdate['general'];

  // The org level's value (see OrgValueKind). Commits and resets assign it
  // whole, so its content, a borrowed answer's receipt and whether consumers
  // were served a placeholder cannot disagree.
  private orgValue: OrgValue = { kind: OrgValueKind.Cold };

  // The source the latest org load read, so a refresh of local policy also
  // covers a source that stopped being local.
  private loadedOrgSource: OrgSettingsSource | undefined;

  // In-flight org settings load shared by concurrent settings hierarchy reads
  private orgSettingsInflight: Promise<Settings> | null = null;

  // The load the last end of the principal left in flight: the reload that
  // end started, or the load whose own identity read found it. While it is
  // the one in flight, a check after its answer that does not find the
  // principal (a shared scope's check or the direct loader's) fails it.
  private principalEndReload: Promise<Settings> | null = null;

  // Sticky flag set when the managed-settings API rejects with 401/403.
  // While set, loadOrgLevel skips the API and resolves to {} until an explicit
  // auth-success signal (notifyAuthRefreshed) clears it. Prevents the
  // org-settings 401 retry storm tracked in FAC-20543. Not cleared by
  // refresh(), which resets the org value only.
  private orgSettingsAuthFailed = false;

  // When the retry floor began: the completion of the last failed load, or
  // of the last stale answer, whose revalidation belongs to the shared owner.
  // Within ORG_SETTINGS_FAILED_LOAD_RETRY_MS of it (withinOrgRetryFloor),
  // reads start no load of their own: without a floor, the retry cadence
  // after a failure is owned by whoever reads settings (a per-message sync
  // loop or per-request daemon reads turn it into a continuous refetch
  // storm). ensureFreshOrgSettings honors it at any authority; loadOrgLevel
  // honors it behind a value without authority, which a degraded completion
  // leaves retry-eligible. Cleared by an authoritative commit, a reset, and
  // the release of the borrowed answer it paced; explicit re-pulls
  // (refetchOrgSettings) and a session start's one ask
  // (askOrgPolicyForSessionStart) bypass it.
  private orgRetryFloorStartedAtMs: number | null = null;

  private orgSettingsAuthGeneration = 0;

  // Advances past 'pending' once a full (uncached) org load completed for
  // the current auth generation. While 'pending', resolutions may be serving
  // the disk SWR snapshot or the bounded-race fallback; authority consumers
  // join waitForOrgSettingsHydration() instead of trusting the resolved
  // value. 'degraded' (failed load) never demotes an earlier 'authoritative';
  // only an identity read that does not find the principal does
  // (retireOrgPolicyPrincipal).
  private orgSettingsAuthority: OrgPolicyAuthority = OrgPolicyAuthority.Pending;

  // Monotonic count of authoritative org-load commits; refetchOrgSettings
  // compares it across a forced re-pull to report freshness, which overall
  // authority cannot (an earlier authoritative load survives a degraded
  // re-pull by design).
  private orgSettingsAuthoritativeLoads = 0;

  private lastOrgLoadWasAuthoritative = false;

  private lastAuthoritativeOrgLoadAtMs = 0;

  private sharedOrgPolicySubscription: OrgPolicySubscription | undefined;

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

  private orgQuarantinedStrictMarketplaceCount: number | undefined;

  // Dynamic config cache (loaded from Statsig via feature-flags API). A later
  // flags commit may carry other Factory defaults (a background refresh
  // landed, the principal moved); the flag-commit listener re-reads a stale
  // level, and a manager that never subscribed re-reads it on its next read.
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
  // retains stale policy for its lifetime.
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

  /** The singleton if it already exists; never creates one. */
  static peekInstance(): SettingsManager | undefined {
    return SettingsManager.instance ?? undefined;
  }

  /**
   * Create a non-singleton SettingsManager scoped to an explicit working directory.
   * Use this when resolving settings for a directory other than `process.cwd()`
   * (e.g. plugin sync for a foreign directory during a cwd change). With
   * `runtimeSettingsOverlay`, the Runtime level is that overlay's and not
   * the host process's own, even when the path is the same.
   */
  static createForWorkingDirectory(
    workingDirectory: string,
    runtimeSettingsPath?: string,
    runtimeSettingsOverlay?: RuntimeSettingsOverlayOptions
  ): SettingsManager {
    return new SettingsManager({
      workingDirectory,
      runtimeSettingsPath,
      runtimeSettingsOverlay,
    });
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
    this.sharedOrgPolicySubscription?.source.dispose();
    this.sharedOrgPolicySubscription = undefined;
    this.unsubscribeAuthChanges?.();
    this.unsubscribeAuthChanges = null;
    this.unsubscribeUserCloudMcpServers?.();
    this.unsubscribeUserCloudMcpServers = null;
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
    // The subscription is released only with the instance, so settings keep
    // tracking flag commits while file watching is off, as it is during a
    // targeted MCP server operation. Reconcile once on subscribe: a commit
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
   * A level's settings files as they are on disk now, read without the level
   * cache and without invalidating it: `general` is settings.json with
   * settings.local.json over it; `settingsJson` is settings.json's own, empty
   * when there is no such file and undefined when the file cannot be loaded.
   */
  readSettingsFiles(level: SettingsLevel.User | SettingsLevel.Project): {
    general: GeneralSettings | undefined;
    settingsJson: GeneralSettings | undefined;
  } {
    const { userPath, projectPath } = this.paths.getPathsSync();
    const folderPath = level === SettingsLevel.User ? userPath : projectPath;
    if (!folderPath) return { general: undefined, settingsJson: {} };
    const { general, layers } =
      FactorySettingsFolder.loadGeneralWithLayers(folderPath);
    const file = layers.find(({ kind }) => kind === 'settings');
    if (file && !('settings' in file)) {
      return { general, settingsJson: undefined };
    }
    return { general, settingsJson: file?.settings.general ?? {} };
  }

  /** Fresh user files with pending and unsaved edits, without invalidating caches. */
  readUserGeneralSettings(): GeneralSettings | undefined {
    const { userPath } = this.paths.getPathsSync();
    const { general, layers } =
      FactorySettingsFolder.loadGeneralWithLayers(userPath);
    return this.withUserEdits({ general }, layers).general;
  }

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

  /** The files a user or project settings folder reads hooks from. */
  async getLevelHookFiles(
    level: SettingsLevel.User | SettingsLevel.Project
  ): Promise<LoadedSettingsFolder['hookFiles']> {
    await this.discoverPaths();
    const loaded =
      level === SettingsLevel.User
        ? await this.loadUserFolderWithLayers()
        : await this.loadProjectFolderWithLayers();
    return loaded.hookFiles;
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
   */
  async updateLevelSettings(
    level: SettingsLevel,
    updates: SettingsUpdater,
    options: LevelSettingsUpdateOptions = {}
  ): Promise<void> {
    await this.updateLevel(level, updates, options);
  }

  /**
   * Updates a level as updateLevelSettings does, and resolves with the
   * settings.json hook entries the written hooks file holds.
   */
  async updateLevelHooks(
    level: SettingsLevel,
    updates: SettingsUpdater
  ): Promise<HookSettings> {
    return await this.updateLevel(level, updates);
  }

  /**
   * Changes general settings this process shows but cannot save. Every read
   * of the user level shows the change above the rest of that level until a
   * write queued after it saves the same settings.
   */
  updateUnsavedUserSettings(general: GeneralSettingsUpdate): void {
    assertAuthoredSettings(general);
    this.unsavedUserSettings = composeGeneralUpdates(
      this.unsavedUserSettings,
      general
    );
    for (const pending of this.pendingUserWrites.keys()) {
      pending.later = composeGeneralUpdates(pending.later, general);
    }
    this.invalidateResolved();
  }

  /** Settles once every optimistic write queued so far lands or fails. */
  async waitForOptimisticWrites(): Promise<void> {
    await Promise.allSettled(
      [...this.pendingUserWrites]
        .filter(([{ optimistic }]) => optimistic)
        .map(([, written]) => written)
    );
  }

  private async updateLevel(
    level: SettingsLevel,
    updates: SettingsUpdater,
    { folderPath, onCommitted, optimistic }: LevelSettingsUpdateOptions = {}
  ): Promise<HookSettings> {
    assertAuthoredSettings(updates);
    const shown = optimistic && updates;
    if (
      typeof shown === 'function' ||
      (shown && level !== SettingsLevel.User)
    ) {
      throw new MetaError(
        'Only a plain user settings update can be written optimistically'
      );
    }
    const pending: PendingUserWrite = { optimistic: shown, later: undefined };
    const write = this._withWriteLock(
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

        const loaded = await folderSource.loadWithLayers();
        // The hooks file as read once: the update edits its hooks, and their
        // write commits only while the file still holds these bytes.
        const hooksFile = await folderSource.readHooksFile();
        // One strict read of settings.json: the general settings are written
        // over it, and the hook events it lists are copied from it.
        let settingsJson: SettingsJsonRead | undefined;
        let invalidSettingsJson: Error | undefined;
        try {
          settingsJson = await folderSource.readSettingsJson();
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          invalidSettingsJson = error;
          logWarn(
            'Authored settings.json is unavailable to the settings updater'
          );
        }
        const writesGeneral =
          typeof updates === 'function' || updates.general !== undefined;
        // A copy: the edit is computed against the read as it is on disk.
        const raw: Record<string, unknown> =
          writesGeneral && settingsJson
            ? structuredClone(settingsJson.parsed)
            : {};
        let invalidGeneral = writesGeneral ? invalidSettingsJson : undefined;
        migrateLegacyRoutedModelVisibility(raw);
        const copies = settingsHookCopies(settingsJson?.hooks, hooksFile.hooks);
        const editableHooks: HookSettings = { ...copies, ...hooksFile.hooks };
        // Only settings.json is an authored base; load() also includes local
        // overrides and expands values that must not be copied back to disk.
        const rawWriteBase: AuthoredSettings = {
          ...currentData,
          general: Object.keys(raw).length
            ? (raw as GeneralSettings)
            : undefined,
          hooks: hooksFile.hooks,
        };
        const settingsPath =
          settingsJson?.filePath ??
          path.join(folderSource.getFolderPath(), SETTINGS_FILE_NAME);
        // What the level resolves to under its local overrides. An updater
        // copies from it into its update, so it holds no value the schema
        // rejects either.
        let effectiveGeneral = currentData.general;
        if (typeof updates === 'function' && effectiveGeneral) {
          try {
            effectiveGeneral = parseAuthoredGeneralSettings({
              settings: { ...effectiveGeneral },
              customModels: effectiveGeneral.customModels,
              settingsPath,
            }).general;
          } catch (error) {
            if (!(error instanceof MetaError)) throw error;
            logWarn(
              'Resolved general settings are given to the settings updater unchecked'
            );
          }
        }
        const effective = resolvedSettings({
          ...currentData,
          general: effectiveGeneral,
        });
        let authoredGeneral: GeneralSettings | undefined;
        let invalidValues: InvalidGeneralValue[] = [];
        if (!invalidGeneral && Object.keys(raw).length) {
          try {
            const sharedLayer = loaded.layers.find(
              (layer) => layer.kind === 'settings'
            );
            const authored = parseAuthoredGeneralSettings({
              settings: raw,
              customModels:
                sharedLayer && 'settings' in sharedLayer
                  ? sharedLayer.settings.general?.customModels
                  : undefined,
              settingsPath,
            });
            if (authored.invalidKeys.length > 0) {
              // Every save beside the same value finds it again.
              logWarnOnce(
                'settings-invalid-general-kept',
                '[SettingsManager] settings.json holds invalid general settings, which a save leaves as written',
                { keys: authored.invalidKeys }
              );
            }
            ({ general: authoredGeneral, invalidValues } = authored);
          } catch (error) {
            if (!(error instanceof MetaError)) throw error;
            invalidGeneral = error;
            logWarn(
              'Invalid authored general settings are unavailable to the settings updater'
            );
          }
        }
        currentData = {
          ...currentData,
          general: authoredGeneral,
          hooks: editableHooks,
        };
        try {
          const resolvedUpdates =
            typeof updates === 'function'
              ? updates(currentData, effective)
              : updates;
          assertAuthoredSettings(resolvedUpdates);
          if (resolvedUpdates === currentData) {
            return {};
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

          if (
            invalidSettingsJson &&
            DroidHookEventSchema.options.some(
              (event) => resolvedUpdates.hooks?.[event] !== undefined
            )
          ) {
            // General writes keep the read's own error, which callers classify
            // by its code; a refused hooks save names the file it could not read.
            throw isInvalidSettingsFileError(invalidSettingsJson)
              ? invalidSettingsJson
              : new MetaError('settings.json cannot be read', {
                  path: settingsPath,
                  reason: INVALID_SETTINGS_FILE_REASON,
                  code: SettingsFileLayerErrorCode.Unreadable,
                  cause: invalidSettingsJson,
                });
          }
          // An event left as settings.json lists it is not written, so it is
          // not copied.
          const writtenHooks =
            resolvedUpdates.hooks &&
            Object.fromEntries(
              Object.entries(resolvedUpdates.hooks).filter(
                ([key, value]) =>
                  !isDeepStrictEqual(value, copies[key as DroidHookEvent])
              )
            );
          const { updates: fileUpdates, localPreferences } =
            splitLocalHookPreferences(
              {
                ...resolvedUpdates,
                hooks:
                  writtenHooks && Object.keys(writtenHooks).length > 0
                    ? writtenHooks
                    : undefined,
              },
              loaded.hookFiles.find(
                (file) => file.kind === SettingsHookFileKind.SettingsLocal
              )?.hooks
            );
          const replacedKeys: string[] = [];
          const merged = mergeUpdates(rawWriteBase, fileUpdates, (setting) =>
            replacedKeys.push(setting)
          );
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
          if (merged.general && resolvedUpdates.general) {
            if (typeof updates === 'function') {
              merged.general = keepInvalidGeneralValues({
                general: merged.general,
                update: resolvedUpdates.general,
                raw,
                invalidValues,
              });
            }
            // Checked as it is about to be written, where only what this
            // update brings can fail: an invalid value already in the file
            // does not block a save of its neighbors.
            assertValidGeneralSettingsUpdate({
              updated: { ...merged.general, customModels: undefined },
              invalidValues,
              settingsPath,
            });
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
                    // Copied because normalizing writes legacy fields into it.
                    sessionDefaultSettings: isObjectRecord(
                      merged.general.sessionDefaultSettings
                    )
                      ? { ...merged.general.sessionDefaultSettings }
                      : merged.general.sessionDefaultSettings,
                  }) as GeneralSettings),
              }
            : undefined;
          await folderSource.persistUnderSettingsLock(
            merged,
            hooksFile,
            localPreferences
          );
          // An update merges into a map or a group of settings. Where the file
          // held a value of another shape there, the update took its place.
          if (replacedKeys.length > 0) {
            logWarn(
              '[SettingsManager] A save replaced general settings of a shape it could not merge into',
              { keys: replacedKeys }
            );
          }
          if (level === SettingsLevel.User) {
            this.unsavedUserSettings = withoutWrittenGeneralSettings(
              this.unsavedUserSettings,
              withoutWrittenGeneralSettings(
                resolvedUpdates.general,
                pending.later
              )
            );
          }
          if (commit) onCommitted?.(commit);
          return keptHookCopies(copies, merged.hooks);
        } finally {
          this.invalidateCache(level, folderPath);
        }
      }
    );
    if (level !== SettingsLevel.User) return await write;
    const written = write.finally(() => {
      this.pendingUserWrites.delete(pending);
      if (optimistic) this.invalidateResolved();
    });
    this.pendingUserWrites.set(pending, written);
    if (optimistic) this.invalidateResolved();
    return await written;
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
    // probe, whose only guard beside disposal is generation equality.
    if (
      !preserveRemoteLevels ||
      (options?.scope === 'paths' && orgPolicyDependsOnCwd)
    ) {
      this.invalidateSharedOrgPolicy();
      this.sharedOrgPolicySubscription?.source.dispose();
      this.sharedOrgPolicySubscription = undefined;
      this.orgSettingsAuthGeneration += 1;
      this.orgValue = { kind: OrgValueKind.Cold };
      this.orgSettingsInflight = null;
      this.orgRetryFloorStartedAtMs = null;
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
   * rediscovering local paths (.factory and .agents/.agent) at the original
   * anchor, without emitting changes.
   */
  invalidateResolvedCache(): void {
    const anchor = this.paths.getAnchorDirectory();
    const { projectPath: previousProjectPath } =
      this.paths.getPathsSync(anchor);
    this.paths.reset();
    const { projectPath } = this.paths.getPathsSync(anchor);
    // A repository root that appeared or vanished under the anchor moves the
    // project level and the workspace trust root; the owners bound to the
    // previous root would otherwise keep serving its settings and trust.
    if (projectPath !== previousProjectPath) {
      this.projectFolderSource?.reset();
      this.projectFolderSource = null;
    }
    // The trust root is canonical: an unchanged lexical root can resolve to
    // another repository once a symlink in it is repointed.
    this.workspaceTrustRoot = null;
    this.agentPaths.reset();
    this.agentPaths.getAllPathsSync(anchor);
    this.invalidateCache(SettingsLevel.User);
    this.invalidateCache(SettingsLevel.Project);
    this.folderSources.forEach((source) => source.invalidate());
    this.agentFolderSources.forEach((source) => source.invalidate());
    this.runtimeSettingsCache = null;
  }

  /**
   * Signal that authentication state has changed (e.g. user re-authenticated
   * or signed out) and the org-managed-settings endpoint should be retried.
   * Clears the sticky 401/403 flag set by loadOrgLevel and invalidates the
   * org cache so the next resolution re-fetches. See FAC-20543.
   *
   * Attempts to clear the org snapshot, then invalidates the shared scopes
   * before delivering their retirement. A live announcing manager
   * subscribes to auth changes before the invalidation. Each manager emits
   * after its own reset.
   */
  notifyAuthRefreshed(): void {
    writeOrgSettingsDiskCache({ op: 'clear' });
    this.followAuthChanges();
    getOrgPolicyOwner().invalidateAll();
  }

  private resetOrgSettingsAfterAuthChange(): void {
    this.retirePrincipalDerivedState();
    this.unsubscribeAuthChanges?.();
    this.unsubscribeAuthChanges = null;
    this.orgSettingsAuthGeneration += 1;
    this.orgSettingsAuthFailed = false;
    this.orgValue = { kind: OrgValueKind.Cold };
    this.orgSettingsInflight = null;
    this.orgRetryFloorStartedAtMs = null;
    this.orgTier = undefined;
    this.orgCmekEnabled = undefined;
    this.orgQuarantinedStrictMarketplaceCount = undefined;
    // The credential changed: the SWR snapshot belongs to the old one, and a
    // fresh full load must complete before org policy is authoritative again.
    this.orgSettingsAuthority = OrgPolicyAuthority.Pending;
    this.bumpOrgAuthorityVersion();
  }

  /**
   * Drops what was derived from a principal besides its org policy. Dynamic
   * config is credential-scoped too: any in-flight load is superseded (its
   * commit is identity-guarded) and the next resolution refetches.
   */
  private retirePrincipalDerivedState(): void {
    this.connectedModelProviders = [];
    this.connectedModelProviderAvailableModels = new Map();
    this.dynamicConfigCache = null;
    this.dynamicConfigSource = null;
    this.dynamicConfigInflight = null;
    this.dynamicConfigRecovery = null;
    this.principalEpoch += 1;
    // The caller announces the end once its last write is done.
    this.retiringPrincipal = true;
    try {
      userCloudMcpServers.retire();
    } finally {
      this.retiringPrincipal = false;
    }
    this.invalidateResolved();
    void this.refreshUserCloudMcpServers();
  }

  /**
   * Retires what the manager holds for a principal an identity read did not
   * find (see `OrgPolicyScopeEnd`): its shared scope, the credential's
   * rejection, and what the principal left besides its policy
   * (`retirePrincipalDerivedState`), which no later commit replaces.
   * - `Ended`: the read named another principal, or none. The policy, tier,
   *   CMEK verdict and authority are not the process's own, and neither is
   *   the pacing of that principal's failed loads. The level is released,
   *   not cold: a load in flight hands its waiters `{}`, and the next commit
   *   corrects what they were served.
   * - `Unknown`: the read could not say. The committed policy may still be
   *   the process's own, so it stays in force: dropping it would run every
   *   consumer on defaults until a load answers, and for good if none does.
   *   Nothing confirms it any longer, so what only a confirmed answer grants
   *   goes: authority and a `false` CMEK verdict.
   */
  private retireOrgPolicyPrincipal(
    principal: OrgPolicyScopeEnd['principal']
  ): void {
    this.sharedOrgPolicySubscription?.source.dispose();
    this.sharedOrgPolicySubscription = undefined;
    this.retirePrincipalDerivedState();
    this.orgSettingsAuthFailed = false;
    switch (principal) {
      case PrincipalMatch.Ended:
        this.orgValue = { kind: OrgValueKind.Released };
        this.orgTier = undefined;
        this.orgCmekEnabled = undefined;
        this.orgQuarantinedStrictMarketplaceCount = undefined;
        this.orgSettingsAuthority = OrgPolicyAuthority.Pending;
        this.orgRetryFloorStartedAtMs = null;
        return;
      case PrincipalMatch.Unknown:
        this.adoptOrgCmekVerdict(undefined, { live: false });
        if (this.orgSettingsAuthority === OrgPolicyAuthority.Authoritative) {
          this.orgSettingsAuthority = OrgPolicyAuthority.Degraded;
        }
        if (this.orgValue.kind === OrgValueKind.Cold) {
          this.orgValue = { kind: OrgValueKind.Released };
        }
        return;
      default:
        assertNever(principal);
    }
  }

  /**
   * The end of the principal, found by a check after an answer: a shared
   * scope's, or the direct loader's. The load under the identity the process
   * reads now starts here, in place of any in flight, which read the
   * identity before the check. That reload's commit can emit nothing, so
   * `settings-changed` announces the end now.
   * The reload's own check can fail to find the principal the same way. That
   * end starts nothing. The reload is dropped first, with its generation, so
   * whatever it returns afterwards is not in flight and commits nothing.
   * Then it is recorded as the failed load it is, and the retry floor paces
   * the next load. An identity no check finds therefore costs one reload for
   * each load it ends, not a request loop.
   * Either end is announced once, after its last write, so a listener that
   * starts a load or throws inside the event finds the end complete. The
   * manager keeps following auth changes: the reset of an announced change
   * still runs after this, and clears that floor.
   */
  private endOrgPolicyPrincipal(
    principal: OrgPolicyScopeEnd['principal']
  ): void {
    this.retireOrgPolicyPrincipal(principal);
    const inflight = this.orgSettingsInflight;
    if (inflight !== null && inflight === this.principalEndReload) {
      this.orgSettingsAuthGeneration += 1;
      this.orgSettingsInflight = null;
      this.recordFailedOrgLoad();
    } else {
      this.principalEndReload = this.restartOrgLoad();
    }
    this.bumpOrgAuthorityVersion();
    this.emitSettingsChanged({ level: SettingsLevel.Org });
  }

  /**
   * The end of the principal, found by a shared load's own identity read
   * before its request: the read names a principal other than its
   * subscription's, or none. No request was spent, so no reload starts: the
   * reading load goes on as whoever the process reads now, and is the load
   * this end left in flight. Returns the generation it goes on under, taken
   * before the events: a listener that restarts or refreshes inside them
   * advances it again, and the load must then find itself superseded.
   */
  private endSubscribedPrincipal(
    resolved: IdentityResolution<OrgSettingsIdentity>
  ): number | undefined {
    const subscription = this.sharedOrgPolicySubscription;
    if (
      !subscription ||
      matchPrincipal(subscription.identity, resolved) !== PrincipalMatch.Ended
    ) {
      return undefined;
    }
    this.retireOrgPolicyPrincipal(PrincipalMatch.Ended);
    this.principalEndReload = this.orgSettingsInflight;
    this.orgSettingsAuthGeneration += 1;
    const generation = this.orgSettingsAuthGeneration;
    this.bumpOrgAuthorityVersion();
    this.emitSettingsChanged({ level: SettingsLevel.Org });
    return generation;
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
   * authoritative snapshot: its own answer, or a success its shared scope
   * published while it was pending, which its end delivers.
   */
  async refetchOrgSettings(): Promise<boolean> {
    // Sticky 401/403: the endpoint is known-unreachable for this credential;
    // keep the existing snapshot until notifyAuthRefreshed clears the flag.
    if (this.orgSettingsAuthFailed) return false;

    const commitsBefore = this.orgSettingsAuthoritativeLoads;
    await this.restartOrgLoad({ forced: true });
    return this.orgSettingsAuthoritativeLoads > commitsBefore;
  }

  /**
   * Starts a full load in place of any in flight: the commit point's identity
   * guard retires the old promise without a trace.
   */
  private restartOrgLoad(start?: OrgLoadStart): Promise<Settings> {
    this.orgSettingsAuthGeneration += 1;
    this.orgSettingsInflight = null;
    return this.getOrStartOrgLoad(start);
  }

  /**
   * Re-reads org policy that local files decide (the system-managed file or
   * `FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH`), as a fresh manager would read
   * it now, since nothing watches either file; that includes a source that
   * became or stopped being local. A remote source keeps its snapshot.
   *
   * Resolves whether the policy now held is the one the files state: false
   * when the re-read failed, since a failed load keeps the earlier snapshot,
   * which a fresh manager reading the same files would not have. A refresh
   * another caller starts meanwhile retires this one's load, so the answer
   * waits for the load that replaced it, and is false when the last load to
   * settle failed, even after a success that replaced this one's.
   */
  async refreshLocalOrgPolicy(): Promise<boolean> {
    const source = await this.resolveOrgSource();
    if (
      isRemoteOrgSettingsSource(source) &&
      (this.loadedOrgSource === undefined ||
        isRemoteOrgSettingsSource(this.loadedOrgSource))
    ) {
      return true;
    }
    let adopted = await this.refetchOrgSettings();
    while (this.orgSettingsInflight) {
      const commitsBefore = this.orgSettingsAuthoritativeLoads;
      await this.orgSettingsInflight;
      adopted = this.orgSettingsAuthoritativeLoads > commitsBefore;
    }
    return adopted && this.lastOrgLoadWasAuthoritative;
  }

  /**
   * Bound how stale org-managed settings can get in a long-lived process
   * that otherwise keeps its first snapshot: re-pull once the last
   * authoritative load is older than the shared org-policy cache TTL, so
   * every process sees an admin edit on the same bound. Joins the first load,
   * a load already in flight, or the shared scope's running revalidation
   * instead of starting another, and honors the failed-load retry floor so
   * frequent callers cannot turn an outage into a refetch storm. Resolves
   * once the re-pull has published.
   */
  async ensureFreshOrgSettings(): Promise<void> {
    if (this.disposed || this.orgSettingsAuthFailed) return;
    if (this.orgSettingsAuthority === OrgPolicyAuthority.Pending) {
      // Resolve through loadOrgLevel first so a cold start commits the disk
      // snapshot it would serve; joining the bare load lets a fast failure
      // arm the retry floor with nothing cached, and later reads serve {}.
      await this.loadOrgLevel();
      await this.waitForOrgSettingsHydration();
      return;
    }
    const inflight =
      this.orgSettingsInflight ??
      this.sharedOrgPolicySubscription?.source.revalidation();
    if (inflight) {
      await inflight;
      return;
    }
    if (this.withinOrgRetryFloor()) return;
    if (
      this.orgSettingsAuthority === OrgPolicyAuthority.Authoritative &&
      Date.now() - this.lastAuthoritativeOrgLoadAtMs <
        ORG_SETTINGS_SHARED_CACHE_TTL_MS
    ) {
      return;
    }
    if (await this.isOrgSnapshotConfirmedByAnotherProcess()) return;
    // Unforced: a forced reload would drop the scope's cached answer and
    // supersede its running revalidation, a second request that every peer's
    // pending load then waits on. An answer the owner serves stale here
    // grants no authority; the revalidation behind it does when it publishes.
    await this.getOrStartOrgLoad();
    await this.sharedOrgPolicySubscription?.source.revalidation();
  }

  /**
   * Asks for org policy once for a session about to start, when a failed
   * load left the manager without authority (degraded): past the retry
   * floor, which paces reads, not session starts. A one-shot process makes
   * one session, so a startup failure would otherwise leave that session
   * degraded for its whole run. Waits for the load up to
   * ORG_SETTINGS_COLD_WAIT_MS even while a saved policy is served, since the
   * session records the policy it starts under; an answer after that still
   * commits. A borrowed answer the shared owner serves stale is no answer:
   * the wait covers the revalidation behind it, as ensureFreshOrgSettings
   * joins it. A failure starts the floor again. A sticky 401/403 asks
   * nothing until re-auth, and an answer that lands after a credential
   * change is dropped like any load that change superseded. Resolves whether
   * it ran a load: a request, or what stands in for one (a matching answer
   * another process saved, a credential that could not be read).
   */
  async askOrgPolicyForSessionStart(): Promise<boolean> {
    if (
      this.disposed ||
      this.orgSettingsAuthFailed ||
      this.orgSettingsAuthority !== OrgPolicyAuthority.Degraded
    ) {
      return false;
    }
    try {
      await withTimeout(
        this.getOrStartOrgLoad().then(() =>
          this.sharedOrgPolicySubscription?.source.revalidation()
        ),
        ORG_SETTINGS_COLD_WAIT_MS
      );
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
      logWarn(
        '[SettingsManager] Org policy ask for a session start exceeded its wait; the session starts on the policy held',
        { timeout: ORG_SETTINGS_COLD_WAIT_MS }
      );
    }
    return true;
  }

  /**
   * Every process signed in as this principal persists its successful org
   * loads to the shared disk snapshot. When another process did so within
   * the cache TTL and its answer matches the one held here (policy, tier,
   * CMEK verdict, and quarantined marketplace count), the held
   * snapshot is current as of that load, so the request is skipped: many
   * long-lived processes then re-pull about once per TTL between them, not
   * once each. The disk content is never adopted, because the disk snapshot
   * alone is not authoritative; a mismatch re-pulls from the server, so a
   * forged snapshot can at most delay a re-pull, as an outage would.
   */
  private async isOrgSnapshotConfirmedByAnotherProcess(): Promise<boolean> {
    const held = this.committedOrgSettings();
    if (
      this.orgSettingsAuthority !== OrgPolicyAuthority.Authoritative ||
      held === null
    ) {
      return false;
    }
    const authGeneration = this.orgSettingsAuthGeneration;
    if ((await this.resolveOrgSource()) !== 'api') return false;
    const identity = await resolveOrgSettingsIdentity();
    const snapshot =
      identity.availability === CredentialAvailability.Present
        ? loadOrgSettingsDiskCache(identity.user)
        : null;
    if (
      !snapshot ||
      authGeneration !== this.orgSettingsAuthGeneration ||
      held !== this.committedOrgSettings()
    ) {
      return false;
    }
    const now = Date.now();
    const confirmed =
      snapshot.cachedAt > this.lastAuthoritativeOrgLoadAtMs &&
      snapshot.cachedAt <= now &&
      now - snapshot.cachedAt < ORG_SETTINGS_SHARED_CACHE_TTL_MS &&
      snapshot.factoryTier === (this.orgTier ?? null) &&
      snapshot.cmekEnabled === this.orgCmekEnabled &&
      snapshot.quarantinedStrictMarketplaceCount ===
        this.orgQuarantinedStrictMarketplaceCount &&
      isDeepStrictEqual(
        snapshot.managedSettings
          ? transformManagedSettingsToSettings(snapshot.managedSettings)
          : {},
        held
      );
    if (confirmed) this.lastAuthoritativeOrgLoadAtMs = snapshot.cachedAt;
    return confirmed;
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

  /** General-settings inputs, including newly created folder overrides, independent of watchers. */
  localSettingsInputPaths(): string[] {
    const anchor = this.paths.getAnchorDirectory();
    const { projectPath, folderPaths } = discoverSettingsPathsSync(anchor);
    const roots = new Set([
      this.getUserPath(),
      ...folderPaths,
      ...(projectPath ? [projectPath] : []),
    ]);
    // The canonical project boundary is the git root (or cwd without git).
    // A null project is the user-home boundary. Include missing intermediate
    // folders so an access can pin this inventory and still notice new overrides.
    const boundary = path.dirname(projectPath ?? this.getUserPath());
    for (
      let directory = anchor;
      directory !== boundary && directory !== path.dirname(directory);
      directory = path.dirname(directory)
    )
      roots.add(path.join(directory, '.factory'));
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
   * no Factory entitlement, and the verdict lasts as long as the org authority
   * that read earned, through revalidations and outages. Before the first
   * successful read, after an auth reset, and under local-only policy it is
   * unknown, not Free. Customer deployments and airgap do not use hosted
   * subscription admission.
   */
  hasNoFactoryModelEntitlement(): boolean {
    const apiConfig = getFactoryApiConfig();
    return (
      Boolean(apiConfig?.baseUrl) &&
      this.orgTier === null &&
      this.isOrgPolicyAuthoritative() &&
      getCachedEnterpriseStatus() === false &&
      !apiConfig?.requestPolicy &&
      !apiConfig?.airgapEnabled?.()
    );
  }

  /**
   * The org's CMEK verdict, as {@link OrgAuthoritySnapshot.cmekEnabled}
   * defines it.
   */
  isOrgCmekEnabled(): boolean | undefined {
    return this.orgCmekEnabled;
  }

  /**
   * The only writer that adopts a CMEK verdict. Only `true` may come from an
   * answer not verified live: the logger redacts CMEK-only content keys on
   * `true`, and BYOK transcript egress reads `false` as its permission.
   */
  private adoptOrgCmekVerdict(
    verdict: boolean | undefined,
    { live }: { live: boolean }
  ): void {
    if (live) {
      this.orgCmekEnabled = verdict;
      return;
    }
    this.orgCmekEnabled =
      verdict === true || this.orgCmekEnabled === true ? true : undefined;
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
    // The automation folder sits under a Factory folder, whose watcher alone
    // reports that folder renamed away; the automation watcher moves with it.
    this.automationFolderSource?.rewatchIfReplaced();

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
    if (!this.orgLoadDue()) {
      // If the managed-settings endpoint already rejected with 401/403 for
      // this credential, pin {} instead of calling it. The flag is cleared
      // only by notifyAuthRefreshed() (e.g. after re-authentication). A
      // cold level holds the {}; a released placeholder stays a
      // placeholder, so the next commit still corrects what it served.
      if (
        this.orgSettingsAuthFailed &&
        servedOrgSettings(this.orgValue) === null
      ) {
        this.orgValue =
          this.orgValue.kind === OrgValueKind.Released
            ? { kind: OrgValueKind.Provisional }
            : {
                kind: OrgValueKind.Held,
                settings: {},
                source: null,
                signedOut: false,
              };
        this.bumpOrgAuthorityVersion();
      }
      initial?.finish();
      return servedOrgSettings(this.orgValue) ?? {};
    }

    if (this.orgStaleAnswerExpired()) {
      // The owner no longer serves this answer: past its window every load
      // waits on the request. The manager stops serving it the same way, so
      // the load below runs as a fresh manager's does (the disk snapshot if
      // one exists, otherwise the bounded wait and a provisional value) and
      // nothing merged over the answer outlives it. The answer was served,
      // so the reload's commit still propagates its correction. The floor
      // paced retries behind that answer and goes with it: a read that
      // arrives while this load is being started or is running is due, so
      // it joins the load instead of resolving to empty policy under a
      // floor that no longer has content behind it.
      this.orgValue = { kind: OrgValueKind.Released };
      this.orgRetryFloorStartedAtMs = null;
      this.invalidateResolved();
      this.bumpOrgAuthorityVersion();
    }

    const resolvedSource = source ?? (await this.resolveOrgSource());
    const hydration = this.getOrStartOrgLoad({
      source: resolvedSource,
      initial,
    });

    // Local-authoritative sources resolve without SWR or a bounded race:
    // join them directly.
    if (!isRemoteOrgSettingsSource(resolvedSource)) {
      return await hydration;
    }

    // Warm retry behind degraded content: nothing to wait for, the commit
    // corrects the resolution through settings-changed when the load lands.
    const warm = servedOrgSettings(this.orgValue);
    if (warm !== null) return warm;

    // Captured before the identity await: the disk-cache commit below must
    // skip when a notifyAuthRefreshed()/refresh() supersedes this resolution
    // mid-flight, same supersession rule as the API-load commits. The level
    // is cold here; a value committed by the time the snapshot resolves
    // supersedes it the same way.
    const authGeneration = this.orgSettingsAuthGeneration;
    const waitBeganOn = this.orgValue;
    const startupResolution = async () => {
      if (resolvedSource === 'api') {
        // Stale-while-revalidate: serve the snapshot of the last successful
        // API result immediately; the in-flight refresh corrects the
        // resolution via settings-changed when it lands. Identity-gated so
        // another principal's snapshot is never served.
        const identity = await resolveOrgSettingsIdentity();
        if (identity.availability === CredentialAvailability.Present) {
          const diskCached = loadOrgSettingsDiskCache(identity.user);
          if (diskCached) {
            return {
              kind: 'disk-cache' as const,
              diskCached,
              identity: identity.user,
            };
          }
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
        if (
          authGeneration !== this.orgSettingsAuthGeneration ||
          this.orgSettingsAuthFailed ||
          this.committedOrgSettings() !== null
        ) {
          // Superseded while resolving identity: by a credential change,
          // after which the snapshot belongs to the previous credential; by
          // a 401/403 meanwhile, whose requested clear may not have reached
          // the file yet; or by a load that committed meanwhile, which the
          // older snapshot must not replace. Serve what the level holds
          // without committing; the load that owns the correction has
          // started or landed. A provisional value is not a commit: another
          // reader's expired cold wait leaves the snapshot to fill the level.
          return servedOrgSettings(this.orgValue) ?? {};
        }
        // Commit only while the bounded serve is still active. If identity
        // resolution outlives the cap, hydration owns the eventual correction.
        // A committed snapshot is a served value, not a provisional one: a
        // failed load keeps it, and the success commit corrects it in place.
        return this.commitSavedOrgSettings(
          resolution.diskCached,
          resolution.identity
        );
      }
      return resolution.settings;
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
      logWarn(
        '[SettingsManager] Org settings cold load exceeded its startup wait; serving provisional settings',
        { timeout: ORG_SETTINGS_COLD_WAIT_MS }
      );
    }
    const served = servedOrgSettings(this.orgValue);
    if (served !== null) return served;
    // The placeholder goes only onto the value this wait began on. A reset
    // (notifyAuthRefreshed(), refresh()) replaces that value and announces
    // itself: the cold level it leaves belongs to the readers that join its
    // own load. A failed load or an ended principal replaces it with a
    // released one, which the next commit corrects as it stands. The
    // generation cannot carry this rule: a load restarted in place
    // (refetchOrgSettings()) advances it too but keeps the value, still
    // cold, and a commit from cold is silent unless the placeholder marks
    // the {} returned here.
    if (this.orgValue !== waitBeganOn) return {};
    // Provisional: the commit point releases it if the load lands degraded,
    // so the next resolution retries instead of pinning {} forever.
    this.orgValue = { kind: OrgValueKind.Provisional };
    this.bumpOrgAuthorityVersion();
    return {};
  }

  /**
   * Whether an ordinary resolution starts a fresh org load now. A settled
   * value (an authoritative load, or the sticky {} of a 401/403) never does.
   * Degraded content (a disk snapshot, or the shared owner's stale answer
   * whose revalidation then failed) and a released provisional value keep
   * serving but are not settled: they load again once the retry floor has
   * elapsed. The floor keeps reader cadence from driving refetches, so a
   * per-message sync loop cannot turn one failure into a refetch storm. It
   * paces retries behind content that may still be run on; the owner's
   * answer past its stale window may not, so that is due at once. Both apply
   * to a manager whose authority rests on that answer. One authoritative
   * before the answer was served holds it as its own settled value, not a
   * borrowed one, and is due through neither.
   */
  private orgLoadDue(): boolean {
    if (this.orgSettingsAuthFailed) return false;
    if (
      servedOrgSettings(this.orgValue) !== null &&
      this.orgSettingsAuthority !== OrgPolicyAuthority.Degraded
    ) {
      return false;
    }
    return this.orgStaleAnswerExpired() || !this.withinOrgRetryFloor();
  }

  /** Whether the retry floor (see `orgRetryFloorStartedAtMs`) still runs. */
  private withinOrgRetryFloor(): boolean {
    return (
      this.orgRetryFloorStartedAtMs !== null &&
      Date.now() - this.orgRetryFloorStartedAtMs <
        ORG_SETTINGS_FAILED_LOAD_RETRY_MS
    );
  }

  /** The level holds a borrowed answer whose stale window has closed. */
  private orgStaleAnswerExpired(): boolean {
    return (
      this.orgValue.kind === OrgValueKind.Borrowed &&
      !withinOrgPolicyStaleWindow(this.orgValue.receivedAt)
    );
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
      // "system-provisioned but broken"). lstat, not access: a link whose
      // target is missing is a provisioned entry, not an absent one.
      const exists = await fs.promises
        .lstat(systemPath)
        .then(() => true)
        .catch((error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
      if (exists) return 'system-managed';
    }
    return resolveOrgSettingsSource(false);
  }

  private getOrStartOrgLoad(start: OrgLoadStart = {}): Promise<Settings> {
    if (this.orgSettingsInflight) {
      // The load already in flight owns this hydration; an offered answer
      // has no load to enter.
      start.initial?.finish();
      return this.orgSettingsInflight;
    }
    const loadPromise: Promise<Settings> = this.loadOrgLevelUncached(start)
      .then((result) => {
        // A reload can follow an organization policy change, such as user
        // servers (cloud) turned off, that the account list reflects too.
        // The first load needs none: the first resolution asks already.
        if (this.orgSettingsInflight === loadPromise) {
          if (this.orgLoadSettled) void this.refreshUserCloudMcpServers();
          this.orgLoadSettled = true;
        }
        this.onOrgSettingsLoaded(result, loadPromise);
        return orgLoadSettings(result);
      })
      .finally(() => {
        start.initial?.finish();
        if (this.orgSettingsInflight === loadPromise) {
          this.orgSettingsInflight = null;
          this.deliverKeptOrgPolicy();
        }
      });
    this.orgSettingsInflight = loadPromise;
    return loadPromise;
  }

  /**
   * Single commit point for a completed full org load. Every effect its
   * result carries (tier, CMEK verdict, disk snapshot, sticky auth
   * classification, value commit) sits behind one identity guard so a load
   * superseded by refresh()/notifyAuthRefreshed() leaves no trace, and each
   * outcome applies only what it carries. A principal end the direct loader
   * finds after its answer is not a result: that loader applies it at once,
   * behind its supersession check (`loadOrgLevelFromApi`). A result
   * differing from an already-served value emits settings-changed, as does
   * a promotion from Degraded to Authoritative even for unchanged content:
   * consumers cache the authority version with the value. A success of the
   * shared owner leaves its number on the subscription, where the end of a
   * pending state reads it (`deliverKeptOrgPolicy`).
   */
  private onOrgSettingsLoaded(
    result: OrgLoadResult,
    loadPromise: Promise<Settings>
  ): void {
    if (this.orgSettingsInflight !== loadPromise) {
      return;
    }
    switch (result.outcome) {
      case OrgLoadOutcome.VerifiedApi:
      case OrgLoadOutcome.UnscopedApi:
        if (
          result.outcome === OrgLoadOutcome.VerifiedApi &&
          this.sharedOrgPolicySubscription
        ) {
          this.sharedOrgPolicySubscription.applied = result.sequence;
        }
        this.orgTier = result.orgTier;
        this.adoptOrgCmekVerdict(result.cmekEnabled, {
          live: result.outcome === OrgLoadOutcome.VerifiedApi,
        });
        if (result.outcome === OrgLoadOutcome.UnscopedApi && result.persist) {
          writeOrgSettingsDiskCache({ op: 'persist', cache: result.persist });
        }
        this.commitAuthoritativeOrgLoad({ ...result, signedOut: false });
        return;
      case OrgLoadOutcome.ConfiguredPolicy:
        // A policy document states no CMEK verdict, and none is inferred
        // from its settings.
        this.adoptOrgCmekVerdict(undefined, { live: true });
        this.commitAuthoritativeOrgLoad({
          ...result,
          receivedAt: Date.now(),
          signedOut: false,
        });
        return;
      case OrgLoadOutcome.SignedOut:
        // The sandbox bootstrap seals from the disk snapshot without an
        // identity check, and only a commit can rewrite it, so a stale one
        // would keep every later launch on the previous credential's policy.
        writeOrgSettingsDiskCache({ op: 'clear' });
        this.adoptOrgCmekVerdict(undefined, { live: true });
        this.commitAuthoritativeOrgLoad({
          settings: {},
          source: null,
          receivedAt: Date.now(),
          quarantinedStrictMarketplaceCount: undefined,
          signedOut: true,
        });
        return;
      case OrgLoadOutcome.BorrowedApi:
        // A cached answer past the fresh TTL is no verification of this
        // credential's policy. Its content is applied so the turn runs on
        // it; a manager without authority completes hydration as degraded,
        // and its gated consumers defer until the revalidation listener
        // delivers a fresh answer. An earlier authoritative load is not
        // demoted and holds the answer as its own value; only a manager
        // without authority borrows it. Every stale completion starts the
        // retry floor, whatever the authority: a revalidation that fails
        // inside the stale window republishes this answer as stale, not
        // degraded, so for an authoritative manager this is where the floor
        // ensureFreshOrgSettings waits out begins. The quarantine count, like
        // a degraded load's, keeps its previous value: it reports only what
        // an authoritative load committed.
        this.orgTier = result.orgTier;
        this.adoptOrgCmekVerdict(result.cmekEnabled, { live: false });
        this.lastOrgLoadWasAuthoritative = false;
        this.orgRetryFloorStartedAtMs = Date.now();
        if (this.orgSettingsAuthority === OrgPolicyAuthority.Authoritative) {
          this.commitOrgSettings(
            {
              kind: OrgValueKind.Held,
              settings: result.settings,
              source: result.source,
              signedOut: false,
            },
            false
          );
          return;
        }
        this.orgSettingsAuthority = OrgPolicyAuthority.Degraded;
        this.commitOrgSettings(
          {
            kind: OrgValueKind.Borrowed,
            settings: result.settings,
            source: result.source,
            receivedAt: result.receivedAt,
          },
          false
        );
        return;
      case OrgLoadOutcome.AuthFailed:
        // Sticky until re-auth. The disk snapshot goes for the reason a
        // signed-out load clears it.
        this.orgSettingsAuthFailed = true;
        writeOrgSettingsDiskCache({ op: 'clear' });
      // falls through: a rejected credential is a failed load as well.
      case OrgLoadOutcome.Degraded:
        // Never counted as an authoritative load, and emits no
        // settings-changed. It is still an authority transition (a no-op one
        // at worst wastes one snapshot-consumer re-join), so it notifies once
        // its writes are in place.
        this.recordFailedOrgLoad();
        this.bumpOrgAuthorityVersion();
        return;
      default:
        assertNever(result);
    }
  }

  /**
   * What a failed load leaves, without announcing it. A failed load is not
   * an authoritative statement of empty policy: the last-known-good value
   * (SWR snapshot or a prior load) stays in memory, an earlier authoritative
   * load is not demoted, and {} is never committed. Hydration still
   * completes (waiters must not spin offline), but only as 'degraded', and
   * the retry floor starts.
   */
  private recordFailedOrgLoad(): void {
    this.adoptOrgCmekVerdict(undefined, { live: false });
    this.lastOrgLoadWasAuthoritative = false;
    this.orgRetryFloorStartedAtMs = Date.now();
    if (this.orgSettingsAuthority === OrgPolicyAuthority.Pending) {
      this.orgSettingsAuthority = OrgPolicyAuthority.Degraded;
    }
    if (this.committedOrgSettings() === null) {
      // A provisional {} is released so the next ordinary resolution starts
      // a fresh load instead of pinning it forever; a cold level is released
      // too, as the failed load hands its waiters {}.
      this.orgValue = { kind: OrgValueKind.Released };
    }
  }

  /**
   * The commit of an outcome that states the org's policy for this
   * credential. A served value whose authority is only now granted (the
   * revalidated answer behind a stale serve, a successful retry behind a
   * degraded one, including one released as provisional since) propagates
   * even unchanged: consumers cache the authority version with the value and
   * would otherwise defer until an unrelated refresh. A disk snapshot
   * confirmed by the first load stays emission-free.
   */
  private commitAuthoritativeOrgLoad({
    settings,
    source,
    receivedAt,
    quarantinedStrictMarketplaceCount,
    signedOut,
  }: {
    settings: Settings;
    source: OrgSettingsSourceRef | null;
    receivedAt: number;
    quarantinedStrictMarketplaceCount: number | undefined;
    signedOut: boolean;
  }): void {
    const promoted =
      this.orgSettingsAuthority === OrgPolicyAuthority.Degraded &&
      this.orgValue.kind !== OrgValueKind.Cold;
    this.orgRetryFloorStartedAtMs = null;
    this.orgSettingsAuthority = OrgPolicyAuthority.Authoritative;
    this.orgSettingsAuthoritativeLoads += 1;
    this.lastOrgLoadWasAuthoritative = true;
    this.lastAuthoritativeOrgLoadAtMs = receivedAt;
    this.orgQuarantinedStrictMarketplaceCount =
      quarantinedStrictMarketplaceCount;
    this.commitOrgSettings(
      { kind: OrgValueKind.Held, settings, source, signedOut },
      promoted
    );
  }

  /**
   * The final write of an org value transition: callers set every other
   * authority field first. A released value counts as served even though it
   * holds nothing by now, so recovery from a degraded cold start still
   * corrects the resolved cache. A clean cold join (nothing served) stays
   * emission-free: nothing observed the pre-commit state. `promoted`
   * propagates a served value whose authority was just granted, even
   * unchanged. Snapshot consumers read the version inside the
   * settings-changed listener to detect a commit racing their propagation
   * pass, so the version advances before that emit.
   */
  private commitOrgSettings(value: CommittedOrgValue, promoted: boolean): void {
    const previous = this.orgValue;
    const servedStaleValue =
      previous.kind !== OrgValueKind.Cold &&
      !isDeepStrictEqual(servedOrgSettings(previous) ?? {}, value.settings);
    this.orgValue = value;
    const propagate = servedStaleValue || promoted;
    if (propagate) this.invalidateResolved();
    this.bumpOrgAuthorityVersion();
    if (propagate) {
      const event: SettingsChangedEvent = { level: SettingsLevel.Org };
      this.emitSettingsChanged(event);
    }
  }

  /**
   * Join-at-consumption handle for org-managed policy. Resolves once a full
   * org load has completed for the current credential (or is known to be
   * impossible: sticky 401/403). An `Authority` join also waits, while the
   * manager is not authoritative, on whatever is working toward an
   * authoritative answer: a load of the manager's own (a forced reload, a
   * retry, the reload after an ended authentication) or the shared owner's
   * revalidation behind an answer served past the fresh TTL. Every wait
   * races one budget taken at the start (the remote request lifetime) and
   * the manager's authority transitions, so disposal, an authentication
   * reset, and a promotion through another load each re-decide the join at
   * once; a spent budget returns with authority still withheld. Startup
   * renders from the bounded/SWR value; consumers that need authoritative
   * org state (update policy, sandbox admission, cloud sync) await this
   * before acting, and the turn path joins for content only.
   */
  async waitForOrgSettingsHydration(
    join = OrgPolicyJoin.Authority
  ): Promise<void> {
    const deadline = performance.now() + MANAGED_SETTINGS_REMOTE_TIMEOUT_MS;
    for (;;) {
      const pending = this.pendingOrgLoad(join);
      if (!pending) return;
      const budget = deadline - performance.now();
      if (budget <= 0) {
        logWarn(
          '[SettingsManager] Org policy load outlived the hydration budget; authority stays withheld',
          { timeout: MANAGED_SETTINGS_REMOTE_TIMEOUT_MS }
        );
        return;
      }
      let onAuthorityChanged = (): void => {};
      const changed = new Promise<void>((resolve) => {
        onAuthorityChanged = resolve;
      });
      this.on('org-authority-changed', onAuthorityChanged);
      try {
        await withTimeout(Promise.race([pending, changed]), budget);
      } catch (error) {
        // The next pass finds the budget spent and reports it.
        if (isTimeoutError(error)) continue;
        throw error;
      } finally {
        this.off('org-authority-changed', onAuthorityChanged);
      }
    }
  }

  /**
   * The org's own settings for an access decision (Mission Access, Workstream
   * Access, local computers), never merged ones: merging would let a member's own settings fill
   * in a field the org left out, such as an allowlist. Waits for org settings
   * to load, retries a failed load once its retry floor has passed, and falls
   * back to the saved copy of the last successful load. A credential the
   * managed-settings endpoint rejected stays unverified until
   * re-authentication, even once a later resolution pins empty org policy
   * for it without fetching.
   */
  async readOrgAccessSettings(): Promise<OrgAccessSettings> {
    // In Airgap, policy that local files decide has nothing watching it, so
    // an admin's replacement is read again before each access decision; a
    // remote policy source keeps its own refresh. A re-read that fails is
    // unverified, as it is for a fresh process: the snapshot it could not
    // replace is not what the files state now.
    if (
      getFactoryApiConfig()?.airgapEnabled?.() &&
      !(await this.refreshLocalOrgPolicy())
    ) {
      return { verified: false };
    }
    await this.waitForOrgSettingsHydration();
    await this.retryDegradedOrgLoad();
    if (this.getOrgAuthoritySnapshot().orgSettings === null) {
      await this.adoptSavedOrgSettings();
    }
    const { orgSettings, authFailed } = this.getOrgAuthoritySnapshot();
    return authFailed || orgSettings === null
      ? { verified: false }
      : {
          verified: true,
          missionPolicy: orgSettings.general?.missionPolicy,
          workstreamPolicy: orgSettings.general?.workstreamPolicy,
          localComputersEnabled: orgSettings.general?.localComputersEnabled,
        };
  }

  /**
   * A load can fail before any resolution has served the saved copy, which
   * leaves no committed org value although that copy exists on disk.
   */
  private async adoptSavedOrgSettings(): Promise<void> {
    if ((await this.resolveOrgSource()) !== 'api') return;
    const authGeneration = this.orgSettingsAuthGeneration;
    let identity: Awaited<ReturnType<typeof resolveOrgSettingsIdentity>>;
    try {
      // Bounded like the startup serve, so a stalled identity provider cannot
      // hold an access check.
      identity = await withTimeout(
        resolveOrgSettingsIdentity(),
        ORG_SETTINGS_COLD_WAIT_MS
      );
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
      logWarn(
        '[SettingsManager] Org settings identity lookup exceeded its wait; not adopting the saved copy',
        { timeout: ORG_SETTINGS_COLD_WAIT_MS }
      );
      return;
    }
    if (identity.availability !== CredentialAvailability.Present) return;
    const diskCached = loadOrgSettingsDiskCache(identity.user);
    // A 401/403 meanwhile may not have cleared the file yet, so its copy is
    // not the credential's answer.
    if (
      diskCached &&
      authGeneration === this.orgSettingsAuthGeneration &&
      !this.orgSettingsAuthFailed &&
      this.getOrgAuthoritySnapshot().orgSettings === null
    ) {
      this.commitSavedOrgSettings(diskCached, identity.user);
    }
  }

  private commitSavedOrgSettings(
    diskCached: NonNullable<ReturnType<typeof loadOrgSettingsDiskCache>>,
    identity: OrgSettingsIdentity
  ): Settings {
    const saved = diskCached.managedSettings
      ? transformManagedSettingsToSettings(diskCached.managedSettings)
      : {};
    this.orgTier = diskCached.factoryTier;
    this.commitOrgSettings(
      {
        kind: OrgValueKind.Held,
        settings: saved,
        source: { kind: 'api', identity },
        signedOut: false,
      },
      false
    );
    return saved;
  }

  /**
   * The load a hydration join waits on next; undefined once it has nothing
   * left to join. A load of the manager's own comes before the shared
   * revalidation: the listener commits nothing that lands under it and
   * keeps a success for the load's end (`deliverKeptOrgPolicy`). The shared
   * request is joined only behind an answer it revalidates: a manager whose
   * own load failed stands on that failure, whatever a peer's request may
   * later answer.
   */
  private pendingOrgLoad(join: OrgPolicyJoin): Promise<unknown> | undefined {
    if (this.disposed || this.orgSettingsAuthFailed) return undefined;
    if (this.orgSettingsAuthority === OrgPolicyAuthority.Pending) {
      return this.getOrStartOrgLoad();
    }
    if (join === OrgPolicyJoin.Content || this.isOrgPolicyAuthoritative()) {
      return undefined;
    }
    if (this.orgSettingsInflight) return this.orgSettingsInflight;
    return this.orgValue.kind === OrgValueKind.Borrowed
      ? this.sharedOrgPolicySubscription?.source.revalidation()
      : undefined;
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
   * Joins the load an ordinary resolution starts behind degraded content once
   * it is due (see `orgLoadDue`). A resolution returns the content at once;
   * consumers that need authority before acting await the load here.
   */
  async retryDegradedOrgLoad(): Promise<void> {
    if (
      this.disposed ||
      this.orgSettingsAuthority !== OrgPolicyAuthority.Degraded ||
      !this.orgLoadDue()
    ) {
      return;
    }
    await this.getOrStartOrgLoad();
  }

  /**
   * Whether the completed org load is an authoritative server statement for
   * the current credential. False while pending, after a failed (degraded)
   * load, while running on the shared owner's cached answer past its fresh
   * TTL, and under a sticky 401/403. A manager authoritative before that
   * cached answer was served stays authoritative through it: a stale
   * completion never demotes an earned authority. Security-sensitive
   * consumers — update authorization is the canonical one — must skip or
   * defer rather than act on a non-authoritative resolution, which may be
   * last-known-good or empty.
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
      orgSettings: this.committedOrgSettings(),
      orgSettingsSource:
        'settings' in this.orgValue ? this.orgValue.source : null,
      signedOut:
        this.orgValue.kind === OrgValueKind.Held && this.orgValue.signedOut,
      orgTier: this.orgTier ?? null,
      cmekEnabled: this.orgCmekEnabled,
    };
  }

  /**
   * The org value a load or a disk snapshot committed; null while the level
   * is cold, provisional or released.
   */
  private committedOrgSettings(): Settings | null {
    return 'settings' in this.orgValue ? this.orgValue.settings : null;
  }

  /**
   * Strict marketplace entries the committed org policy dropped as malformed.
   * Non-zero means the allowlist is narrower than the admin configured it.
   * Undefined until an authoritative load commits under the current
   * credential; a degraded load or a stale serve keeps the previous value.
   */
  getQuarantinedStrictMarketplaceCount(): number | undefined {
    return this.orgQuarantinedStrictMarketplaceCount;
  }

  /**
   * Try to load org settings from the system-managed file deployed by IT/MDM
   * at a hardcoded platform path (see `@factory/runtime/managed-settings`).
   *
   * Returns:
   * - `null` if the platform is unsupported or the file is not present
   *   (caller should fall through to env-var / API sources).
   * - A populated result on success.
   * - a `Degraded` outcome if the file exists but cannot be
   *   read/parsed/validated. The org still counts as system-provisioned (no
   *   fallthrough that would bypass a broken admin deployment), but a broken
   *   file is not an authoritative statement of empty policy — committing it
   *   authoritative would fail the whole org control plane open.
   */
  private async loadSystemManagedLevel(): Promise<OrgLoadResult | null> {
    const systemPath = getSystemManagedSettingsPath();
    if (!systemPath) return null;

    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(systemPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return null;
      }
      logException(
        error,
        '[SettingsManager] Failed to read system-managed settings file'
      );
      return { outcome: OrgLoadOutcome.Degraded };
    }

    const parsed = parseManagedSettingsBytes(bytes);
    if (parsed.error !== undefined) {
      logWarn('[SettingsManager] Malformed system-managed settings file', {
        path: systemPath,
      });
      return { outcome: OrgLoadOutcome.Degraded };
    }

    const validated = ManagedSettingsSchema.safeParse(parsed.value);
    if (!validated.success) {
      logWarn('[SettingsManager] Invalid system-managed settings file', {
        path: systemPath,
      });
      return { outcome: OrgLoadOutcome.Degraded };
    }

    logInfo('[SettingsManager] Loaded org settings from system-managed file', {
      path: systemPath,
    });
    return orgLoadFromManagedSettings(parsed.value, validated.data, {
      kind: 'system-managed',
    });
  }

  /**
   * Best-effort tier fetch used when the system-managed file is authoritative
   * for org settings. Populates `this.orgTier` so enterprise-gated behaviors
   * keep working for IT/MDM deployments. Failures (offline, no API config,
   * auth errors) are non-fatal — the tier simply stays `null`. The credential
   * check and the request share one remote deadline, so a credential that
   * never answers cannot leave the probe pending.
   */
  private async refreshOrgTierFromApi(generation: number): Promise<void> {
    if (this.disposed || generation !== this.orgSettingsAuthGeneration) return;
    if (getProcessEnvironmentVariable('E2E_MOCK_LLM') === 'true') return;
    const apiConfig = getFactoryApiConfig();
    if (!apiConfig?.baseUrl) return;
    // Airgap Mode: the tier endpoint is unreachable by policy; the tier
    // stays null rather than logging a blocked-fetch exception per refresh.
    if (apiConfig.airgapEnabled?.()) return;
    if (this.orgSettingsAuthFailed) return;

    this.followAuthChanges();
    const deadline = performance.now() + MANAGED_SETTINGS_REMOTE_TIMEOUT_MS;
    const remaining = () => Math.max(0, deadline - performance.now());
    try {
      const availability =
        apiConfig.getCredentialAvailability &&
        (await withTimeout(apiConfig.getCredentialAvailability(), remaining()));
      if (this.disposed || generation !== this.orgSettingsAuthGeneration) {
        return;
      }
      if (
        availability !== undefined &&
        availability !== CredentialAvailability.Present
      ) {
        return;
      }
      const response = await getManagedSettings(undefined, undefined, {
        timeoutMs: remaining(),
      });
      if (this.disposed || generation !== this.orgSettingsAuthGeneration) {
        return;
      }
      if (response.success) {
        this.orgTier = response.factoryTier ?? null;
        this.bumpOrgAuthorityVersion();
      }
    } catch (error) {
      if (this.disposed || generation !== this.orgSettingsAuthGeneration) {
        return;
      }
      // Best-effort probe: a failure (including 401/403) leaves the tier
      // null and nothing else. The endpoint's view of the credential must
      // not demote a local-authoritative system-managed policy to sticky
      // auth-failed or clear the org disk snapshot.
      if (isTimeoutError(error) || isTransientFetchError(error)) {
        logWarn(
          '[SettingsManager] Org tier request failed in transport or timed out',
          { errorMessage: error.message, code: getErrorCode(error) }
        );
        return;
      }
      const refusedRedirect = getRefusedRedirectReason(error);
      if (refusedRedirect !== undefined) {
        logWarn('[SettingsManager] Org tier request refused a redirect', {
          reason: refusedRedirect,
        });
        return;
      }
      logException(
        error,
        '[SettingsManager] Failed to fetch org tier for system-managed deployment'
      );
    }
  }

  /**
   * Full org load across all sources, in authority order. Its result is
   * never applied here: the commit (and change notification) is owned by
   * onOrgSettingsLoaded so bounded resolutions that already served a
   * provisional value are corrected exactly once. A principal end the
   * direct loader finds after its answer is not a result: that loader
   * applies it at once, behind its supersession check
   * (`loadOrgLevelFromApi`).
   */
  private async loadOrgLevelUncached(
    start: OrgLoadStart
  ): Promise<OrgLoadResult> {
    const generation = this.orgSettingsAuthGeneration;
    const resolvedSource = start.source ?? (await this.resolveOrgSource());
    if (this.disposed || generation !== this.orgSettingsAuthGeneration) {
      return { outcome: OrgLoadOutcome.Degraded };
    }
    this.loadedOrgSource = resolvedSource;
    if (resolvedSource !== 'api') {
      this.sharedOrgPolicySubscription?.source.dispose();
      this.sharedOrgPolicySubscription = undefined;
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
        void this.refreshOrgTierFromApi(generation);
        return systemManaged ?? { outcome: OrgLoadOutcome.Degraded };
      }
      case 'local-path':
        return await this.loadOrgLevelFromLocalPath();
      case 'custom-url':
        return await this.loadOrgLevelFromCustomUrl();
      case 'e2e':
        logInfo('[SettingsManager] Skipping org settings in e2e test mode');
        return EMPTY_CONFIGURED_ORG_POLICY;
      case 'airgap':
        // The managed-settings endpoint is unreachable by policy, so resolve
        // deliberately to "no org settings" instead of letting the request
        // die in the airgap fetch gate, which would log an error stack on
        // every settings refresh. Authoritative (not degraded) because
        // airgap cannot flip mid-process: there is nothing to retry.
        logInfo(
          '[SettingsManager] Airgap Mode is enabled; skipping org settings fetch'
        );
        return EMPTY_CONFIGURED_ORG_POLICY;
      case 'unconfigured':
        // A missing API base URL is a broken configuration, not an
        // authoritative statement that the org has no policy.
        logWarn(
          'Failed to load organization settings, apiConfig.baseUrl not set'
        );
        return { outcome: OrgLoadOutcome.Degraded };
      case 'api':
        return await this.loadSharedOrgLevelFromApi(start);
      default:
        return { outcome: OrgLoadOutcome.Degraded };
    }
  }

  private async loadOrgLevelFromLocalPath(): Promise<OrgLoadResult> {
    const localPath = getProcessEnvironmentVariable(
      EnvironmentVariable.FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH
    );
    if (!localPath) return { outcome: OrgLoadOutcome.Degraded };
    try {
      const parsed = parseManagedSettingsBytes(
        await fs.promises.readFile(localPath)
      );
      if (parsed.error !== undefined) {
        logWarn('[SettingsManager] Malformed org settings local file');
        return { outcome: OrgLoadOutcome.Degraded };
      }
      const validated = ManagedSettingsSchema.safeParse(parsed.value);
      if (validated.success) {
        logInfo('[SettingsManager] Loaded org settings from local file');
        // Only a path that is one file from every directory and drive is a
        // name two processes share: a relative one is another file from
        // another directory, and on Windows a root with no drive is another
        // file from another drive. Neither names a source.
        return orgLoadFromManagedSettings(
          parsed.value,
          validated.data,
          path.isAbsolute(localPath) && !isRootedWithoutDrive(localPath)
            ? { kind: 'local-path', path: localPath }
            : null
        );
      }
      logWarn('[SettingsManager] Invalid org settings local file');
    } catch (error) {
      if (isMissingFileError(error, localPath)) {
        return { outcome: OrgLoadOutcome.Degraded };
      }
      logException(
        error,
        '[SettingsManager] Failed to load org settings from local file'
      );
    }
    return { outcome: OrgLoadOutcome.Degraded };
  }

  private async loadOrgLevelFromCustomUrl(): Promise<OrgLoadResult> {
    const customUrl = getProcessEnvironmentVariable(
      'FACTORY_ORG_MANAGED_SETTINGS_URL'
    );
    if (!customUrl) return EMPTY_CONFIGURED_ORG_POLICY;
    let failure: { reason: CustomUrlLoadFailure; statusCode?: number };
    try {
      // Same deadline as the managed-settings API: a self-hosted org
      // settings endpoint must not hold startup unboundedly either.
      const response = await fetch(customUrl, {
        signal: AbortSignal.timeout(MANAGED_SETTINGS_REMOTE_TIMEOUT_MS),
      });
      if (response.ok) {
        const parsed = await response.json();
        const validated = ManagedSettingsSchema.safeParse(parsed);
        if (validated.success) {
          logInfo('[SettingsManager] Loaded org settings from custom URL');
          return {
            outcome: OrgLoadOutcome.ConfiguredPolicy,
            settings: transformManagedSettingsToSettings(validated.data),
            quarantinedStrictMarketplaceCount: 0,
            source: {
              kind: 'custom-url',
              urlSha256: createHash('sha256').update(customUrl).digest('hex'),
            },
          };
        }
        logWarn('[SettingsManager] Invalid org settings from custom URL');
        return { outcome: OrgLoadOutcome.Degraded };
      }
      failure = {
        reason: CustomUrlLoadFailure.HttpStatus,
        statusCode: response.status,
      };
    } catch (error) {
      // Nothing read from the caught value is logged: a runtime builds its
      // fetch error's text from the URL it was given, and this URL can carry
      // a credential.
      if (isTransientFetchError(error)) {
        logWarn(
          '[SettingsManager] Org settings request to custom URL failed in transport or timed out',
          {
            reason: isAbortTimeoutError(error)
              ? CustomUrlLoadFailure.Timeout
              : CustomUrlLoadFailure.Transport,
          }
        );
        return { outcome: OrgLoadOutcome.Degraded };
      }
      failure = {
        reason:
          error instanceof SyntaxError
            ? CustomUrlLoadFailure.NotJson
            : CustomUrlLoadFailure.Other,
      };
    }
    logException(
      new MetaError('Org settings load from custom URL failed'),
      '[SettingsManager] Failed to load org settings from custom URL',
      failure
    );
    return { outcome: OrgLoadOutcome.Degraded };
  }

  /**
   * Direct API load. Every effect of its result (tier, disk snapshot, sticky
   * auth) is described on the returned OrgLoadResult and applied only by the
   * identity-guarded commit in onOrgSettingsLoaded, so a superseded load
   * leaves no trace of it. A principal end it finds after its answer is not
   * a result: it applies that at once, behind its supersession check, as a
   * shared scope's end does. The request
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
    const generation = this.orgSettingsAuthGeneration;
    const config = getFactoryApiConfig();
    const availability =
      config?.getCredentialAvailability &&
      (await withTimeout(config.getCredentialAvailability(), remaining()));
    switch (availability) {
      case CredentialAvailability.Absent:
        return { outcome: OrgLoadOutcome.AuthFailed };
      case CredentialAvailability.Unavailable:
        logWarn(
          '[SettingsManager] Organization policy request skipped: the credential could not be resolved'
        );
        return { outcome: OrgLoadOutcome.Degraded };
      case CredentialAvailability.Present:
      case undefined: {
        const result = await fetchOrgPolicy(() =>
          getManagedSettings(undefined, undefined, { timeoutMs: remaining() })
        );
        // The request reads the credential when it is sent, so only an
        // identity that still reads as the load's says whose answer this is.
        // A match is necessary, not sufficient: A, then B, then A inside one
        // request goes undetected. A degraded result has nothing to commit,
        // so it is not checked; a 401 or 403 is.
        const match =
          identity && result.status !== 'degraded'
            ? matchPrincipal(
                identity,
                await withTimeout(resolveOrgSettingsIdentity(), remaining())
              )
            : undefined;
        if (match === undefined || match === PrincipalMatch.Same) {
          return orgLoadFromPolicyResult({ result, unshared: { identity } });
        }
        if (generation === this.orgSettingsAuthGeneration && !this.disposed) {
          this.endOrgPolicyPrincipal(match);
        }
        return { outcome: OrgLoadOutcome.Degraded };
      }
      default:
        return assertNever(availability);
    }
  }

  private invalidateSharedOrgPolicy(): void {
    this.sharedOrgPolicySubscription?.source.invalidate();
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
    this.sharedOrgPolicySubscription?.source.dispose();
    this.sharedOrgPolicySubscription = undefined;
    const { standing } = getOrgPolicyOwner();
    switch (standing) {
      case OrgPolicyStanding.Revoked:
        logWarn(
          '[SettingsManager] Parent authority revoked; org policy is no longer available to this worker'
        );
        return { outcome: OrgLoadOutcome.AuthFailed };
      case OrgPolicyStanding.Exclusive:
        logWarn(
          '[SettingsManager] Parent-vouched worker cannot compose an org policy scope; degrading'
        );
        return { outcome: OrgLoadOutcome.Degraded };
      case OrgPolicyStanding.Open: {
        const remaining = () => Math.max(0, deadline - performance.now());
        // Signed out means no organization, so no org policy applies; the
        // request would earn a 401 that reads as a rejected credential.
        if (!identity && (await isSignedOut(remaining()))) {
          return { outcome: OrgLoadOutcome.SignedOut };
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

  private subscribeToSharedOrgPolicy(
    context: OrgPolicyRequestContext,
    managerGeneration: number
  ): OrgPolicySource | undefined {
    this.sharedOrgPolicySubscription?.source.dispose();
    const tracked: Omit<OrgPolicySubscription, 'source'> = {
      identity: context.identity,
      applied: 0,
      kept: undefined,
    };
    const listener = AsyncResource.bind(
      (publication: OrgPolicyLoadResult | OrgPolicyScopeEnd) => {
        if (this.disposed) return;
        if (publication.status === 'ended') {
          this.endOrgPolicyPrincipal(publication.principal);
          return;
        }
        if (!this.orgSettingsInflight) {
          this.deliverOrgPolicy(publication, context.identity);
          return;
        }
        // A load of the manager is pending, so nothing is committed here.
        // The scope's last word in that pending state is kept for its end
        // when it is a success; any other outcome leaves nothing to deliver.
        tracked.kept =
          publication.status === 'success' ? publication : undefined;
      }
    );
    const source = getOrgPolicyOwner().subscribe(context, listener);
    this.sharedOrgPolicySubscription =
      source && Object.assign(tracked, { source });
    if (source && managerGeneration !== this.orgSettingsAuthGeneration) {
      source.dispose();
      this.sharedOrgPolicySubscription = undefined;
      return undefined;
    }
    return source;
  }

  /**
   * Commits what a shared scope published as a load commits its result:
   * under a handle of its own, which the commit guard requires. The handle
   * goes on every way out of the commit, an observer's throw included.
   */
  private deliverOrgPolicy(
    publication: OrgPolicyLoadResult,
    identity: OrgSettingsIdentity
  ): void {
    const materialized = orgLoadFromPolicyResult({
      result: publication,
      scopedTo: identity,
    });
    const previous = this.orgValue;
    const promise = Promise.resolve(orgLoadSettings(materialized));
    this.orgSettingsInflight = promise;
    try {
      this.onOrgSettingsLoaded(materialized, promise);
    } finally {
      if (this.orgSettingsInflight === promise) {
        this.orgSettingsInflight = null;
      }
    }
    // A published policy change can admit a server the list hid for the old
    // policy, and no load of this manager follows it to ask again.
    if (
      previous.kind !== OrgValueKind.Cold &&
      !isDeepStrictEqual(
        servedOrgSettings(previous) ?? {},
        servedOrgSettings(this.orgValue) ?? {}
      )
    ) {
      void this.refreshUserCloudMcpServers();
    }
  }

  /**
   * The end of a load of the manager, once its handle is cleared. The
   * success the current subscription kept is delivered, unless the manager
   * has committed that success or a later one from the subscription.
   */
  private deliverKeptOrgPolicy(): void {
    const subscription = this.sharedOrgPolicySubscription;
    const kept = subscription?.kept;
    if (!subscription || !kept) return;
    subscription.kept = undefined;
    if (kept.sequence > subscription.applied) {
      this.deliverOrgPolicy(kept, subscription.identity);
    }
  }

  private async loadSharedOrgLevelFromApi(
    start: OrgLoadStart = {},
    deadline = performance.now() + MANAGED_SETTINGS_REMOTE_TIMEOUT_MS,
    managerGeneration = this.orgSettingsAuthGeneration
  ): Promise<OrgLoadResult> {
    this.followAuthChanges();
    const { initial, forced } = start;
    const remaining = () => Math.max(0, deadline - performance.now());
    const superseded = () =>
      managerGeneration !== this.orgSettingsAuthGeneration || this.disposed;
    const config = getFactoryApiConfig();
    // Unidentified/unauthenticated callers never share policy, and a caller
    // whose credential is absent or unavailable never requests it at all.
    // An identity whose credential read failed is decided here, on the read
    // that produced it: a later read of the credential can succeed, and its
    // request would be sent for a principal this load never resolved. Every
    // other such caller is decided on the unshared path, by its sign-out
    // check and by the credential read in loadOrgLevelFromApi. In
    // particular, the identity-gated disk snapshot alone is not
    // authoritative.
    try {
      const resolved = await withTimeout(
        resolveOrgSettingsIdentity(),
        remaining()
      );
      if (superseded()) return { outcome: OrgLoadOutcome.Degraded };
      const movedAtStart = this.endSubscribedPrincipal(resolved);
      if (movedAtStart !== undefined) {
        // Nothing of this load's start is spent yet: it starts over as the
        // principal the process reads now, inside the same deadline.
        return await this.loadSharedOrgLevelFromApi(
          start,
          deadline,
          movedAtStart
        );
      }
      switch (resolved.availability) {
        case IdentityAvailability.Unreadable:
          logWarn(
            '[SettingsManager] Organization policy request skipped: the credential could not be read'
          );
          return { outcome: OrgLoadOutcome.Degraded };
        case CredentialAvailability.Absent:
        case CredentialAvailability.Unavailable:
          return await this.loadUnsharedOrgLevel(undefined, deadline);
        case CredentialAvailability.Present:
          break;
        default:
          return assertNever(resolved);
      }
      const identity = resolved.user;
      if (!config?.getHeaders) {
        return await this.loadUnsharedOrgLevel(identity, deadline);
      }
      const [resolvedHeaders, baseUrl] = await withTimeout(
        Promise.all([
          config.getHeaders(),
          config.getBaseUrl?.() ?? config.baseUrl,
        ]),
        remaining()
      );
      if (superseded()) return { outcome: OrgLoadOutcome.Degraded };
      // Policy is shared across turns/sessions, not billed to their initiator.
      // Project only fine attribution out at this nonbilling boundary; retain
      // every security, tenant, deployment and coarse client header verbatim.
      const headers = Object.fromEntries(
        Object.entries(resolvedHeaders).filter(([name]) => {
          const lower = name.toLowerCase();
          return (
            lower !== FACTORY_REQUEST_SURFACE_HEADER.toLowerCase() &&
            lower !== FACTORY_EXEC_OUTPUT_FORMAT_HEADER.toLowerCase() &&
            lower !== FACTORY_EXEC_INPUT_FORMAT_HEADER.toLowerCase()
          );
        })
      );
      const current = await withTimeout(
        resolveOrgSettingsIdentity(),
        remaining()
      );
      if (superseded()) return { outcome: OrgLoadOutcome.Degraded };
      const movedBeforeRequest = this.endSubscribedPrincipal(current);
      if (movedBeforeRequest !== undefined) {
        // The headers were read for the principal this load no longer runs
        // as, so it reads them again.
        return await this.loadSharedOrgLevelFromApi(
          start,
          deadline,
          movedBeforeRequest
        );
      }
      if (matchPrincipal(identity, current) !== PrincipalMatch.Same) {
        return { outcome: OrgLoadOutcome.Degraded };
      }
      if (!baseUrl || !hasAuthorizationHeader(headers)) {
        return await this.loadUnsharedOrgLevel(identity, deadline);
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
      if (forced) source.invalidate();
      const sourceGeneration = source.generation;
      const result = await source.load({
        deadline,
        validateContext: async () =>
          matchPrincipal(identity, await resolveOrgSettingsIdentity()),
        ...(initial ? { initial } : {}),
      });
      if (!this.disposed) {
        // A refresh of this manager owns the next load and its commit guard
        // drops this result, so another request here would be wasted.
        if (managerGeneration !== this.orgSettingsAuthGeneration) {
          return { outcome: OrgLoadOutcome.Degraded };
        }
        // A peer invalidated the shared scope mid-flight. With budget left,
        // ask again under this load's deadline and its already-selected API
        // source; with none, the invalidated answer is not adopted. A scope
        // that ended under this load took the subscription with it: that
        // load has failed, and asks nothing more.
        if (
          sourceGeneration !== source.generation &&
          this.sharedOrgPolicySubscription?.source === source
        ) {
          if (remaining() === 0) return { outcome: OrgLoadOutcome.Degraded };
          return await this.loadSharedOrgLevelFromApi({}, deadline);
        }
      }
      return orgLoadFromPolicyResult({ result, scopedTo: identity });
    } catch (error) {
      const refusedRedirect = getRefusedRedirectReason(error);
      if (isTimeoutError(error) || isTransientFetchError(error)) {
        logWarn(
          '[SettingsManager] Shared org policy resolution failed in transport or timed out',
          { errorMessage: error.message, code: getErrorCode(error) }
        );
      } else if (refusedRedirect !== undefined) {
        logWarn(
          '[SettingsManager] Shared org policy resolution refused a redirect',
          { reason: refusedRedirect }
        );
      } else {
        logException(
          error,
          '[SettingsManager] Failed to resolve shared org policy'
        );
      }
      return { outcome: OrgLoadOutcome.Degraded };
    }
  }

  private async loadUserFolder(): Promise<Settings> {
    const source = this.getOrCreateUserSource();
    return source.load();
  }

  /**
   * The only producer of the user level the resolved hierarchy sees; raw
   * level reads and locked updates go through `loadUserFolder` and keep every
   * droid file.
   */
  private async loadUserFolderWithLayers(): Promise<LoadedSettingsFolder> {
    const loaded = await this.getOrCreateUserSource().loadWithLayers();
    return {
      ...loaded,
      effective: this.withUserEdits(
        withoutFactorySeededDroids(loaded.effective),
        loaded.layers
      ),
    };
  }

  /**
   * The user level with every optimistic write shown in queue order as its
   * write will apply it, beneath settings.local.json, which still overrides
   * what settings.json says; then the unsaved settings above all of it, but
   * for those a write queued after them saves.
   */
  private withUserEdits(
    effective: Settings,
    layers: LoadedSettingsFolder['layers']
  ): Settings {
    const local = layers.find((layer) => layer.kind === 'settings-local');
    const localGeneral =
      local && 'settings' in local ? local.settings.general : undefined;
    const apply = (
      level: Settings,
      update: SettingsUpdate,
      above?: GeneralSettings
    ): Settings => {
      const { general, ...families } = mergeUpdates(level, update);
      return {
        ...level,
        ...Object.fromEntries(
          Object.entries(families).filter(([, value]) => value !== undefined)
        ),
        ...(general && { general: { ...general, ...above } }),
      };
    };
    let level = effective;
    let unsaved = this.unsavedUserSettings;
    for (const { optimistic, later } of this.pendingUserWrites.keys()) {
      if (!optimistic) continue;
      level = apply(level, optimistic, localGeneral);
      unsaved = withoutWrittenGeneralSettings(
        unsaved,
        withoutWrittenGeneralSettings(optimistic.general, later)
      );
    }
    return unsaved ? apply(level, { general: unsaved }) : level;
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
    if (!projectPath) return { effective: {}, layers: [], hookFiles: [] };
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
    if (
      this.dynamicConfigCache !== null &&
      !this.isUnheardDynamicConfigStale()
    ) {
      return this.dynamicConfigCache;
    }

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
   * A stale level this manager will not re-read on its own: it never
   * subscribed to flag commits (it never watched), so the commit that made the
   * level stale started no recovery, and its next read re-derives the level.
   * A subscribed manager's recovery owns the re-read and its one event, and
   * its reads keep serving the published level meanwhile. A disposed manager
   * is unsubscribed too, but it loads nothing more.
   */
  private isUnheardDynamicConfigStale(): boolean {
    return (
      !this.disposed &&
      this.unsubscribeFeatureFlagChanges === null &&
      this.isDynamicConfigStale(this.dynamicConfigSource)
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
      mode: isAgentMachine(this.environment.getAll()) ? 'bypass' : 'enforce',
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
    // A hierarchy merged over unsettled org content outlives the retry floor
    // only until the next read: re-resolving routes through loadOrgLevel,
    // which starts the load behind the served content. While a load is
    // already running, its commit owns the correction, except for the
    // owner's answer past its stale window: that may not be run on while
    // the load finishes, so the read re-resolves, releases it in
    // loadOrgLevel, and joins the running load there.
    if (
      this.resolvedCache &&
      (this.isLegacyModelUpgradeLayerStale(this.resolvedCache) ||
        this.isUnheardDynamicConfigStale() ||
        ((!this.orgSettingsInflight || this.orgStaleAnswerExpired()) &&
          this.orgLoadDue()))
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
    void this.startUserCloudMcpServersLoad(orgSourcePromise, remoteReady);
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

  /**
   * Each full resolution asks for the user servers (cloud) once per
   * principal, without waiting for them: they reach the settings with a
   * change event, never holding startup on Prem. A turn joins them with
   * `waitForUserCloudMcpServers` instead. The host installs the source as
   * its sign-in becomes ready, which can be after a resolution starts, so
   * the source is read only once `remoteReady` settles.
   */
  private async startUserCloudMcpServersLoad(
    orgSourcePromise: Promise<OrgSettingsSource>,
    remoteReady: Promise<unknown> = Promise.resolve()
  ): Promise<void> {
    const source = await orgSourcePromise.catch(() => undefined);
    if (this.disposed || !source || !loadsUserCloudMcpServers(source)) return;
    await remoteReady.catch(() => undefined);
    if (this.disposed || !userCloudMcpServers.hasSource()) return;
    this.followUserCloudMcpServers();
    await userCloudMcpServers.ensure();
  }

  private buildLocalSettingsHierarchy(
    local: LocalSettingsHierarchy
  ): SettingsHierarchyLevel[] {
    return this.buildSettingsHierarchyLevels(
      local,
      local.localOrg ?? {},
      {},
      EMPTY_PLUGIN_LEVELS,
      {}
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
    // Snapshot the flags this resolution reads so a later flag commit can tell
    // whether it changed any of them.
    this.settingsFeatureFlags = readSettingsFeatureFlags();
    const {
      sources: configuredMarketplaces,
      strictPolicyEnabled,
      strictPolicyUnresolvable,
      allowedSources,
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
      allowedSources,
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
      dynamicConfig,
      { org: orgPlugin, project: projectPlugin, user: userPlugin },
      userCloudMcpServersSettings()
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
    plugins: PluginSettingsLevels,
    userCloud: Settings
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

    return materializeModelProviders<SettingsHierarchyLevel>(
      [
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
          level: SettingsLevel.User,
          origin: SettingsOrigin.UserCloud,
          settings: userCloud,
          label: 'user servers (cloud, remote)',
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
      ],
      this.connectedModelProviderAvailableModels
    );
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
