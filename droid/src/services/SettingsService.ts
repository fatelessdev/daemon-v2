import { AsyncResource } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import * as path from 'path';

import {
  DiffMode,
  HookConfig,
  HooksSettings,
  LogoAnimationMode,
  OutputStyle,
  TodoDisplayMode,
  ToolResultDisplay,
  type StatusLineConfig,
  type TuiModelConfig,
} from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { FactoryTier } from '@factory/common/organization';
import {
  MODEL_POLICY_VIOLATION_ERROR,
  type ModelPolicy,
} from '@factory/common/policy';
import {
  CURRENT_COMPACTION_MODEL,
  BuiltInSound,
  DEFAULT_GENERAL_SETTINGS,
  DEFAULT_SOUND_VOLUME,
  type CustomModel,
  type DroidModel,
  type FactoryRouterCandidates,
  type FactoryRouterRule,
  type GeneralSettings,
  type ManagedSettings,
  type McpSettings,
  type MissionModelSettings,
  type OutputStyleId,
  type SandboxSettings,
  type SessionDefaultSettings,
  type Settings,
  type AuthoredSettings,
  type ResolvedSettings,
  SettingsResolutionEvent,
  type SubagentModelSettings,
  type TelemetrySettings,
  type TrustedFolderEntry,
  type TrustedFolders,
} from '@factory/common/settings';
import {
  ReadinessReportUploadMode,
  SoundFocusMode,
  SubagentAutonomyLevel,
  SubagentSoundMode,
} from '@factory/common/settings';
import {
  createLegacyModelUpgradeLayerProvider,
  type LegacyModelUpgradeCatalog,
} from '@factory/daemon-core/legacy-model-upgrades';
import { DaemonUserPreferencesSyncStatus } from '@factory/droid-sdk-core/protocol/daemon';
import { ModelID, ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyLevel,
  AutonomyMode,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { StartupPhase } from '@factory/logging/tracing/startup';
import { getCachedInferenceRegion } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import {
  buildOutputStyleCatalog,
  dropUnrecognizedModelIds,
  getImageModelCatalog,
  getImageGenerationModels,
  getEmbeddingModelCatalog,
  getModelCredential,
  isCloudConfigSyncEnabled,
  OrgPolicyAuthority,
  resolveChatGptPlanDefaultModel,
  startUserPreferencesSync,
  syncConnectedModelProviders,
  waitForCloudOperation,
  resetCloudUserPreferencesAuthState,
  SettingsManager,
  assertAuthoredSettings,
  resolvedSettings,
  SettingsOrigin,
  setLegacyModelUpgradeLayerProvider,
  type AttributedOutputStyle,
  type OrgAuthoritySnapshot,
  type SettingsAttributionLevel,
  type SettingsPermissionRuleSourceSet,
  type SettingsHierarchyStartupOptions,
  type SettingsRefreshOptions,
  type UserPreferencesSyncHandle,
  type UserPreferencesSyncReport,
  type UserPreferencesComputerContext,
} from '@factory/runtime/settings';
import {
  isPathUnderEntry,
  resolveSandboxPath,
} from '@factory/runtime/settings';
import { getDefaultSpecSaveDir } from '@factory/runtime/spec-paths';
import { deriveAutonomyMode, parseAutonomyMode } from '@factory/utils/autonomy';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import {
  CLI_MODELS,
  getLatestModelAliasCandidates,
  dedupeModelIds,
  isAvailableInCLI,
  isCustomModelID,
  isDroidCoreModel,
  isLatestModelAlias,
  isRouterModel,
  resolveDefaultFactoryModel,
  resolveLegacyModelSelection as resolveLegacyModelSelectionCore,
  resolveModelId,
  resolveModelInputWindow,
} from '@factory/utils/llm';
import {
  AIRGAP_MODEL_BLOCKED_ERROR,
  findCustomModel,
  findChatGptPlanModel,
  isReservedCustomModelId,
  isDerivedCustomModel,
  parseCustomModelId,
} from '@factory/utils/models';
import {
  isByokOnlyPolicy,
  validateModelAccess as validateModelAccessShared,
} from '@factory/utils/models/policy';
import {
  SettingsProvenanceSource,
  SettingsProvenanceIntent,
  SettingsProvenanceReason as Reason,
  settingsProvenance,
  modelFacts,
  modelChange as change,
  effortChanges,
  modelPreferenceChanges,
} from '@factory/utils/settings';
import {
  type SettingsProvenanceFact,
  domainMatchesPattern,
  mergeSandboxSettings,
  normalizeFactoryRouterRules,
  type ResolvedRoutedModelVisibility,
  resolveRoutedModelVisibility,
  SUBAGENT_INHERIT_MODEL,
  subagentModelKey,
  subagentReasoningKey,
  type SubagentSettingKey,
} from '@factory/utils/settings';

import {
  areAutomaticSettingsWritesDisabled,
  areSettingsWritesProhibited,
  getEnv,
  getRuntimeAuthConfig,
} from '@/environment';
import { getAvailableModels } from '@/models/availabilityCore';
import {
  calculateNextReasoningEffortForConfig,
  clampReasoningEffortForConfig,
  resolveTuiModelConfig,
} from '@/models/tuiModelConfig';
import {
  getAgentProcessHost,
  getAgentScopedService,
  getAgentRuntimeScope,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { SandboxDenyListKind } from '@/sandbox/enums';
import {
  DEFAULT_COMMAND_ALLOWLIST,
  DEFAULT_COMMAND_BLOCKLIST,
  DEFAULT_COMMAND_DENYLIST,
  DEFAULT_COMPACTION_TOKEN_LIMIT,
  MIN_SUBAGENT_INACTIVITY_TIMEOUT_MS,
} from '@/services/constants';
import { CloudSessionDefaultsSettlement } from '@/services/enums';
import { getMissionOrchestratorCompactionTokenLimit } from '@/services/mission-v2/compaction';
import type {
  CommandPolicySettings,
  LegacyModelSelectionResult,
  ResolveLegacyModelSelectionParams,
  SettingManagementInfo,
} from '@/services/types';
import {
  refreshFactoryTelemetryConsent,
  suspendFactoryTelemetryConsent,
} from '@/telemetry/consent';
import { MODEL_SLOT_EFFORT_KEYS } from '@/utils/constants';
import {
  SettingsModelChangeOrigin,
  CloudPreferencesStartup,
} from '@/utils/enums';
import { validateModelAccess } from '@/utils/modelValidation';
import { startBackgroundStartupOperation } from '@/utils/startupLatency';
import type {
  ModelValidationResult,
  SoundOption,
  SettingsModelChangeOptions,
  ModelDefaultWriteProvenance,
  ModelSlotLabel,
} from '@/utils/types';

import type { InferenceRegion } from '@factory/common/shared';
import type { SettingsLike } from '@factory/droid-core/llms/client/types';
import type { ComplexityTier } from '@factory/droid-core/tools/enums';
import type { ModelInputWindow } from '@factory/utils/llm';

const NO_MACHINE_FAVORITES: readonly string[] = [];

// Composed over the flag/region-filtered availability primitives shared with
// `@/models/availability` via `@/models/availabilityCore`: the models layer
// reads org policy and custom models back out of this service, so importing
// it here would close an import cycle.
const getDefaultModelIdOrFallback = (): ModelID =>
  resolveDefaultFactoryModel(new Set(getAvailableModels())) ??
  resolveDefaultFactoryModel(new Set(CLI_MODELS));

function getSettingsFilePath(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'settings.json');
}

type ModelCycleCandidateSource = 'favorites' | 'all';

type SettingsInitializationOptions =
  Partial<SettingsHierarchyStartupOptions> & {
    /** Settles only after remote registration and relay configuration succeed. */
    computerContext?: Promise<UserPreferencesComputerContext>;
    /**
     * False loads settings without ever starting cloud preference sync, which
     * can rewrite user settings. For read-only callers such as `droid doctor`.
     */
    startPreferenceSync?: boolean;
  };

/**
 * The join's verdict on a pull. `final` means the server answered a sync
 * attempt's pull, so a later attempt failing does not change it: defaults
 * already in force are not unapplied. A verdict from an attempt that never
 * got that answer (unavailable, unauthenticated, the gate or sync disabled,
 * or the operation threw) is provisional and is replaced by the owner's next
 * finished attempt.
 */
interface CloudSessionDefaultsVerdict {
  result: CloudSessionDefaultsSettlement;
  final: boolean;
}

/**
 * One cloud user-preferences pull, the single record both the turn-boundary
 * join and the readiness snapshot read. `generation` ties it to the pull
 * counter so a superseded or never-started pull reads as not started.
 */
interface CloudSessionDefaultsPull {
  generation: number;
  /** Resolves on the owner's first terminal status or when the operation throws; never rejects. */
  settled: Promise<CloudSessionDefaultsVerdict>;
  /** End of the join budget on the monotonic clock (`performance.now()`), so a wall-clock correction cannot stretch or shorten it. */
  deadline: number;
  /** The latest completed attempt's verdict; a final verdict is never replaced. */
  verdict?: CloudSessionDefaultsVerdict;
  /** The operation itself threw before an owner reported, as opposed to the owner reporting a failure. */
  threw?: boolean;
}

// Process-wide rather than per instance: the generation names a pull in
// once-keys, and agent-scoped services are rebuilt per working directory.
let cloudSessionDefaultsPullGenerations = 0;
function nextCloudSessionDefaultsPullGeneration(): number {
  cloudSessionDefaultsPullGenerations += 1;
  return cloudSessionDefaultsPullGenerations;
}

const SETTLED_FINAL: CloudSessionDefaultsVerdict = {
  result: CloudSessionDefaultsSettlement.Settled,
  final: true,
};

const FAILED_PROVISIONAL: CloudSessionDefaultsVerdict = {
  result: CloudSessionDefaultsSettlement.Failed,
  final: false,
};

/** Cloud sync is off or has never started: no defaults are owed. */
const NO_PULL: CloudSessionDefaultsPull = {
  generation: -1,
  settled: Promise.resolve(SETTLED_FINAL),
  deadline: 0,
  verdict: SETTLED_FINAL,
};

/**
 * The verdict for one finished sync attempt, as the owner reports it through
 * `onSyncSettled`. A pull the server answered settles finally whatever the
 * attempt did afterwards, including a push that failed; the statuses an
 * attempt can end with before that answer are provisional.
 */
function settlementForSyncReport(
  report: UserPreferencesSyncReport
): CloudSessionDefaultsVerdict {
  if (report.pulled) return SETTLED_FINAL;
  switch (report.status) {
    case DaemonUserPreferencesSyncStatus.Unavailable:
    case DaemonUserPreferencesSyncStatus.Unauthenticated:
    case DaemonUserPreferencesSyncStatus.InvalidSettings:
      return FAILED_PROVISIONAL;
    case DaemonUserPreferencesSyncStatus.Disabled:
      return { result: CloudSessionDefaultsSettlement.Settled, final: false };
    default:
      return assertNever(report);
  }
}

interface ModelCycleCandidates {
  modelIds: string[];
  source: ModelCycleCandidateSource;
}

function arraysEqual(
  left: readonly string[],
  right: readonly string[]
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/**
 * Get ModelPolicy from resolved settings.
 */
/**
 * User-level trusted folders from a hierarchy. Read from the user level
 * only, never the merge: project-level settings.json is attacker-controlled
 * in the folder-trust threat model (see FolderTrustService).
 */
export function getUserTrustedFoldersFromHierarchy(
  hierarchy: readonly SettingsAttributionLevel[]
): TrustedFolders | undefined {
  return hierarchy.find((level) => level.level === SettingsLevel.User)?.settings
    .general?.trustedFolders;
}

export function resolveLogoAnimation(settings: Settings): LogoAnimationMode {
  return settings.general?.logoAnimation ?? LogoAnimationMode.Once;
}

export function resolveOverrideTerminalColors(settings: Settings): boolean {
  return settings.general?.overrideTerminalColors ?? false;
}

function getModelPolicyFromSettings(settings: Settings): ModelPolicy {
  return {
    allowedModelIds: settings.general?.modelPolicy?.allowedModelIds ?? [],
    blockedModelIds: settings.general?.modelPolicy?.blockedModelIds ?? [],
    allowCustomModels: settings.general?.modelPolicy?.allowCustomModels ?? true,
    allowedBaseUrls: settings.general?.modelPolicy?.allowedBaseUrls,
    allowAllFactoryModels:
      settings.general?.modelPolicy?.allowAllFactoryModels ?? true,
    requireExplicitOptInModelIds:
      settings.general?.modelPolicy?.requireExplicitOptInModelIds,
    allowFactoryRouterByok:
      settings.general?.modelPolicy?.allowFactoryRouterByok,
    factoryRouterByokOnly: settings.general?.modelPolicy?.factoryRouterByokOnly,
  };
}

/**
 * The enterprise-filtered view the automatic legacy-model upgrade checks a
 * replacement against: the same feature-flag, region, airgap, and org
 * model-policy checks the model picker applies to its rows.
 */
function getLegacyModelUpgradeCatalogForSettings(
  settings: Settings
): LegacyModelUpgradeCatalog {
  const customModels = settings.general?.customModels ?? [];
  const modelPolicy = getModelPolicyFromSettings(settings);
  const availableBuiltIns = getAvailableModels();
  return {
    isSelectable: (modelId) => {
      const customModel = findCustomModel(modelId, customModels);
      return (
        (isCustomModelID(modelId)
          ? customModel !== null
          : availableBuiltIns.includes(modelId)) &&
        validateModelAccess(
          modelId,
          modelPolicy,
          customModel,
          getAgentProcessHost().env()
        ).allowed
      );
    },
    clampReasoningEffort: (modelId, effort) =>
      clampReasoningEffortForConfig(
        resolveTuiModelConfig(modelId, {
          getCustomModels: () => customModels,
          getDefaultModelId: getDefaultModelIdOrFallback,
        }),
        effort
      ),
  };
}

const legacyModelUpgradeLayerProvider = createLegacyModelUpgradeLayerProvider(
  getLegacyModelUpgradeCatalogForSettings
);

/** Set from the settings; reads as the consent in effect. */
interface CloudSessionSyncConsent {
  enabled: boolean;
}

const disposedAgentCloudSessionSyncConsents = new WeakSet<object>();

/**
 * False for a consent while the Missions 2.0 orchestrator of the agent it
 * belongs to does not sync session contents: its agents follow it, and off
 * wins over their own setting. Kept beside the consent, whose shape queued
 * uploads already hold.
 */
const missionCloudSyncAllowed = new WeakMap<object, boolean>();

/**
 * A Cloud Sync consent. An agent's uploads can outlive the agent, whose
 * settings stop updating once it is disposed; from then on the process's
 * consent (`revokedBy`) can still revoke them, though never re-grant one the
 * agent revoked.
 */
function createCloudSessionSyncConsent(
  revokedBy?: Readonly<{ enabled: boolean }>
): CloudSessionSyncConsent {
  let settingsEnabled = DEFAULT_GENERAL_SETTINGS.cloudSessionSync !== false;
  const consent = {
    get enabled(): boolean {
      return (
        settingsEnabled &&
        missionCloudSyncAllowed.get(consent) !== false &&
        (!revokedBy ||
          !disposedAgentCloudSessionSyncConsents.has(consent) ||
          revokedBy.enabled)
      );
    },
    set enabled(enabled: boolean) {
      settingsEnabled = enabled;
    },
  };
  return consent;
}

const processCloudSessionSyncConsent = createCloudSessionSyncConsent();

function createAgentCloudSessionSyncConsent(): CloudSessionSyncConsent {
  return createCloudSessionSyncConsent(processCloudSessionSyncConsent);
}

/**
 * One Cloud Sync consent per agent, shared by each cwd-scoped SettingsService
 * the agent creates: uploads queued under one directory must see a
 * revocation made after the agent moves to another.
 */
const cloudSessionSyncConsentDescriptor = createAgentServiceDescriptor({
  name: 'CloudSessionSyncConsent',
  lifecycle: 'agent',
  create: createAgentCloudSessionSyncConsent,
  dispose: (consent: CloudSessionSyncConsent) => {
    disposedAgentCloudSessionSyncConsents.add(consent);
  },
});

export class SettingsService implements SettingsLike {
  private readonly scopedSettingsManager: SettingsManager | undefined;

  private disposed = false;

  private readonly isCurrentDirectory =
    getAgentRuntimeScope()?.captureWorkingDirectoryGeneration();

  private unsubscribeSettingsChanges: (() => void) | undefined;

  private isCurrent(): boolean {
    return !this.disposed && (this.isCurrentDirectory?.() ?? true);
  }

  constructor(scopedSettingsManager?: SettingsManager) {
    this.scopedSettingsManager = scopedSettingsManager;
    setLegacyModelUpgradeLayerProvider(legacyModelUpgradeLayerProvider);
  }

  private get settingsManager(): SettingsManager {
    return this.scopedSettingsManager ?? SettingsManager.getInstance();
  }

  public getManager(): SettingsManager {
    return this.settingsManager;
  }

  private readonly cloudSessionSyncConsent =
    getAgentScopedService(cloudSessionSyncConsentDescriptor) ??
    processCloudSessionSyncConsent;

  private currentSettings: Settings = {
    general: { ...DEFAULT_GENERAL_SETTINGS },
  };

  private get settings(): Settings {
    return this.currentSettings;
  }

  private set settings(settings: Settings) {
    this.currentSettings = settings;
    // A replaced scope must not overwrite the consent its successor owns.
    if (this.isCurrent()) {
      this.cloudSessionSyncConsent.enabled =
        settings.general?.cloudSessionSync !== false;
    }
  }

  private initialized = false;

  private effectiveSettingsListeners: Set<() => void> = new Set();

  // Cached model policy from settings
  private cachedModelPolicy: ModelPolicy = {
    allowedModelIds: [],
    blockedModelIds: [],
    allowCustomModels: true,
  };

  /**
   * Minimum spacing between forced org-policy re-pulls triggered by model
   * rejections, so repeated failing selections cannot hammer the
   * managed-settings endpoint.
   */
  private static readonly ORG_POLICY_REFRESH_MIN_INTERVAL_MS = 30_000;

  /**
   * Cap on the settings-propagation leg of the turn-boundary join. Hydration
   * legs carry their own deadlines; this bounds the local propagation pass
   * (hierarchy apply, hooks/models refresh, sandbox reinitialization) so a
   * hung leg degrades the join instead of pending every subsequent turn.
   */
  private static readonly ORG_PROPAGATION_JOIN_TIMEOUT_MS = 15_000;

  private static readonly CLOUD_PREFERENCES_FLAGS_READY_TIMEOUT_MS = 2_000;

  private lastOrgPolicyRefreshAttemptAt = 0;

  private pendingSettingsWrite: Promise<void> = Promise.resolve();

  private lastOrgPolicyRefreshSucceeded = false;

  private orgPolicyRefreshInflight: Promise<boolean> | null = null;

  // Cached custom models from hierarchical settings
  private customModels: CustomModel[] = [];

  // Cached org-level settings for checking which settings are org-managed
  private orgSettings: Settings = {};

  // Cached hierarchy levels for per-setting source attribution. The manager
  // hands out frozen rows shared by every reader, so local writes replace
  // the array instead of editing it.
  private settingsHierarchy: readonly SettingsAttributionLevel[] = [];

  private recognizedModelHierarchy?: {
    source: readonly SettingsAttributionLevel[];
    levels: readonly SettingsAttributionLevel[];
  };

  private permissionRuleSources: SettingsPermissionRuleSourceSet = {
    ordered: [],
    diagnostics: [],
  };

  private settingsRevision = -1;

  /**
   * Org-authority version the cached hierarchy was resolved under; null when
   * an org commit landed mid-resolve, so the hierarchy may predate it.
   */
  private resolvedOrgAuthorityVersion: number | null = null;

  // Frozen resolution chain from initial settings load (used by /settings-debug)
  private debugResolutionChain: SettingsResolutionEvent[] = [];

  // A settings-changed event arrived while initialize() was still resolving;
  // the refresh is deferred until the initial assignment completes.
  private settingsChangedDuringInit = false;

  // Memoized authority join: org hydration plus one propagation pass into
  // this service. `settledVersion` is null while the join is in flight
  // (concurrent callers coalesce); once settled, the memo is honored only
  // while it matches the manager's org-authority version, so any commit
  // transition (credential change, late correction, tier commit) makes the
  // next join re-propagate instead of trusting stale policy. A degraded or
  // failed pass clears the memo so the next join retries the load itself.
  private orgSettingsApplied: {
    join: Promise<boolean>;
    settledVersion: number | null;
  } | null = null;

  // Single-flight initialization: concurrent callers join one pass; cleared
  // on settlement so a failed pass can be retried cleanly.
  private initializeInFlight: Promise<void> | null = null;

  // Single-flight refresh state: concurrent settings-changed events coalesce
  // onto one pass plus at most one queued follow-up.
  private refreshInFlight: Promise<void> | null = null;

  private refreshQueued = false;

  private cloudSessionDefaultsPullGeneration =
    nextCloudSessionDefaultsPullGeneration();

  // Latest cloud user-preferences pull, retained so turn boundaries can join
  // its settlement instead of racing the arrival and the readiness snapshot
  // can report it without joining IO. `settled` never rejects; `verdict`
  // holds the latest finished attempt's verdict.
  private cloudSessionDefaultsPull: CloudSessionDefaultsPull = NO_PULL;

  private userPreferencesSync: UserPreferencesSyncHandle | undefined;

  private computerContext:
    | Promise<PromiseSettledResult<UserPreferencesComputerContext>>
    | undefined;

  private preferenceStartup = new AbortController();

  private preferenceSyncDisabled = false;

  private async resolveSettingsHierarchy(
    manager: SettingsManager,
    options: SettingsInitializationOptions = {}
  ): Promise<{
    hierarchy: readonly SettingsAttributionLevel[];
    settings: Settings;
    resolutionChain: SettingsResolutionEvent[];
    permissionRuleSources: SettingsPermissionRuleSourceSet;
    revision: number;
    orgAuthorityVersion: number | null;
  }> {
    const startupOptions: SettingsHierarchyStartupOptions | undefined =
      options.remoteReady
        ? { ...options, remoteReady: options.remoteReady }
        : undefined;
    const versionBefore = manager.getOrgAuthoritySnapshot().version;
    const { hierarchy, snapshot } =
      await manager.getResolvedSettingsSnapshotWithHierarchy(startupOptions);
    const versionAfter = manager.getOrgAuthoritySnapshot().version;
    return {
      hierarchy,
      settings: snapshot.settings,
      resolutionChain: [...snapshot.resolutionChain],
      permissionRuleSources: snapshot.permissionRuleSources,
      revision: snapshot.revision,
      orgAuthorityVersion: versionBefore === versionAfter ? versionAfter : null,
    };
  }

  private startCloudSessionDefaultsPull(manager: SettingsManager): void {
    if (!this.isCurrent() || this.preferenceSyncDisabled) return;
    const generation = this.cloudSessionDefaultsPullGeneration;
    const isCurrent = () =>
      this.isCurrent() &&
      generation === this.cloudSessionDefaultsPullGeneration;
    this.preferenceStartup.abort();
    const startup = new AbortController();
    this.preferenceStartup = startup;
    this.userPreferencesSync?.stop();
    this.userPreferencesSync = undefined;
    // One budget covers flag hydration and synchronization together. The
    // background owner is not cancelled when the startup join expires.
    const first = Promise.withResolvers<CloudSessionDefaultsVerdict>();
    const pull: CloudSessionDefaultsPull = {
      generation,
      settled: first.promise,
      deadline: performance.now() + 2_000,
    };
    // Closes over this pull's record, so a superseded owner's late attempts
    // can only ever write the record of the pull that started it.
    const record = (verdict: CloudSessionDefaultsVerdict) => {
      if (!pull.verdict?.final) pull.verdict = verdict;
      first.resolve(pull.verdict);
    };
    this.cloudSessionDefaultsPull = pull;
    void startBackgroundStartupOperation(
      StartupPhase.CloudSessionDefaults,
      async (): Promise<void> => {
        let getComputerIdentity: UserPreferencesComputerContext | undefined;
        if (this.computerContext) {
          const context = await waitForCloudOperation(
            this.computerContext,
            startup.signal
          );
          if (context.status === 'rejected') throw context.reason;
          getComputerIdentity = context.value;
        }
        try {
          // The sync gate is a flag. This pull can start right after a flags
          // reset (login) or before a cold load commits, so join the shared
          // fetch here, within this operation's own budget, rather than on
          // the settings-initialization path.
          // Like every other wait in this operation, let a supersession end
          // it at once rather than at its own timeout, which can outlive the
          // join budget when registration landed late.
          // Expiry is not a failure: the owner proceeds with the committed
          // gate and re-gates on the flag subscription, and a turn that waits
          // past the deadline is reported by the join.
          await waitForCloudOperation(
            withTimeout(
              fetchFeatureFlags(),
              SettingsService.CLOUD_PREFERENCES_FLAGS_READY_TIMEOUT_MS
            ),
            startup.signal
          );
        } catch (error) {
          if (!startup.signal.aborted && !isTimeoutError(error))
            logWarn(
              '[SettingsService] Feature flags unavailable for cloud user preferences pull',
              { errorName: error instanceof Error ? error.name : 'unknown' }
            );
        }
        if (!isCurrent() || startup.signal.aborted) return;
        const sync = startUserPreferencesSync({
          settingsManager: manager,
          getAuthConfig: getRuntimeAuthConfig,
          areWritesDisabled: areAutomaticSettingsWritesDisabled,
          ...(getComputerIdentity && {
            getComputerIdentity,
          }),
          isCurrent,
          onPullSettled: async () => {
            if (isCurrent()) {
              await this.refreshHooksAndModels();
            }
          },
          onSyncSettled: (report) => record(settlementForSyncReport(report)),
        });
        this.userPreferencesSync = sync;
        await sync.waitForSettled();
      }
    ).then(
      () => {
        // No owner reported: the pull was never current, or its owner was
        // superseded before its first attempt finished. Nothing is owed.
        if (pull.verdict === undefined)
          record(
            settlementForSyncReport({
              pulled: false,
              status: DaemonUserPreferencesSyncStatus.Disabled,
            })
          );
      },
      (error: unknown) => {
        logException(
          error,
          'Failed to resolve settings for cloud user preferences pull'
        );
        pull.threw = true;
        record(FAILED_PROVISIONAL);
      }
    );
  }

  /**
   * Settlement join for the latest cloud user-preferences pull: resolves once
   * that pull has applied, skipped, or failed, or when its startup budget
   * expires while it is still outstanding (never rejects, never stays pending
   * past the budget). `TimedOut` describes only that outstanding window; a
   * later join reads the terminal result once the owner reports it. Lets turn
   * boundaries consume post-pull defaults deterministically instead of racing
   * the detached arrival, and tells them which of those happened.
   */
  public waitForCloudSessionDefaultsSettled(): Promise<CloudSessionDefaultsSettlement> {
    const pull = this.cloudSessionDefaultsPull;
    // A provisional verdict pulled nothing. While the owner is mid-attempt
    // (its own retry, the one waitForOrgSettingsApplied requests, or the real
    // pull once the gate hydrates), that attempt's result is not in force
    // for a turn that does not wait for it.
    const settle = (verdict: CloudSessionDefaultsVerdict) =>
      !verdict.final &&
      this.userPreferencesSync?.getStatus() ===
        DaemonUserPreferencesSyncStatus.Syncing
        ? CloudSessionDefaultsSettlement.Failed
        : verdict.result;
    if (pull.verdict) return Promise.resolve(settle(pull.verdict));
    return withTimeout(
      pull.settled,
      Math.max(0, pull.deadline - performance.now())
    )
      .then((verdict) =>
        // Cloud sync flipped or the pull restarted while this join waited:
        // the verdict is the retired operation's, and the record that
        // replaced it (NO_PULL, or a new pull with its own budget) holds the
        // one in force.
        this.cloudSessionDefaultsPull.generation === pull.generation
          ? settle(verdict)
          : this.waitForCloudSessionDefaultsSettled()
      )
      .catch((error: unknown) => {
        if (!isTimeoutError(error)) throw error;
        // Every turn that joins the same outstanding pull shares one warning;
        // a restarted pull is a new operation and warns anew.
        logWarnOnce(
          `cloud-session-defaults-join-deadline:${pull.generation}`,
          'Preference sync continues after the startup join deadline'
        );
        return CloudSessionDefaultsSettlement.TimedOut;
      });
  }

  /** Snapshot already-known state without joining IO; settled is not sync success, which cloudSync reports separately. */
  public getModelPreferenceReadiness() {
    const pull = this.cloudSessionDefaultsPull;
    const cloudStartup =
      pull.generation !== this.cloudSessionDefaultsPullGeneration
        ? CloudPreferencesStartup.NotStarted
        : pull.verdict === undefined
          ? performance.now() < pull.deadline
            ? CloudPreferencesStartup.Pending
            : CloudPreferencesStartup.DeadlineExceeded
          : pull.threw
            ? CloudPreferencesStartup.Failed
            : CloudPreferencesStartup.Settled;
    return {
      cloudStartup,
      cloudSync: this.userPreferencesSync?.getStatus() ?? 'disabled',
      orgPolicyAuthoritative: this.isOrgPolicyAuthoritative(),
    };
  }

  /**
   * Initialize settings from hierarchical settings resolver.
   * Resolves settings across org -> folder -> project -> user -> system defaults levels.
   * Must be called at app startup before any settings access.
   * Concurrent callers coalesce onto one in-flight pass; a failed pass leaves
   * no listener behind, so a retry starts clean.
   */
  public initialize(
    options: SettingsInitializationOptions = {}
  ): Promise<void> {
    if (!this.isCurrent()) return Promise.resolve();
    if (this.initialized) return Promise.resolve();
    if (this.initializeInFlight) return this.initializeInFlight;

    if (options.startPreferenceSync === false) {
      this.preferenceSyncDisabled = true;
    }
    const contextGeneration = this.cloudSessionDefaultsPullGeneration;
    this.computerContext = options.computerContext?.then(
      (value): PromiseSettledResult<UserPreferencesComputerContext> =>
        this.isCurrent() &&
        contextGeneration === this.cloudSessionDefaultsPullGeneration
          ? { status: 'fulfilled', value }
          : {
              status: 'rejected',
              reason: new MetaError(
                'Computer preference startup was superseded'
              ),
            },
      (reason: unknown) => ({ status: 'rejected', reason })
    );
    const manager = this.settingsManager;
    manager.dynamicConfigDisabled = getEnv().extras.disableDynamicConfig;

    // Subscribe BEFORE the first resolution: the bounded startup resolve may
    // serve provisional org state whose correction arrives as a
    // settings-changed event, which would be lost if emitted pre-subscription.
    // Events firing mid-initialize are deferred until the initial assignment
    // below so the older resolution cannot overwrite the refresh.
    const onSettingsChanged = AsyncResource.bind(() => {
      if (!this.isCurrent()) return;
      this.refreshTelemetryConsent();
      // A refresh can leave the org load pending, and the authoritative
      // commit that follows may emit no further event.
      if (!manager.isOrgPolicyAuthoritative()) {
        this.settleTelemetryConsentAfterOrgLoad(manager);
      }
      if (!this.initialized) {
        this.settingsChangedDuringInit = true;
        return;
      }
      this.refreshHooksAndModels().catch((error: unknown) => {
        logException(
          error,
          'Failed to refresh hooks and custom models on settings change'
        );
      });
    });
    manager.on('settings-changed', onSettingsChanged);
    this.unsubscribeSettingsChanges = () =>
      manager.off('settings-changed', onSettingsChanged);
    // Callers get the raw run promise (no wrapper hops); bookkeeping settles
    // detached. A failed initialization must not leave the singleton listener
    // installed — a later retry would double-subscribe and fan out duplicate
    // refreshes per settings-changed event.
    const run = this.initializeWithManager(manager, options);
    this.initializeInFlight = run;
    void run.then(
      () => {
        this.initializeInFlight = null;
        this.settleTelemetryConsentAfterOrgLoad(manager);
      },
      () => {
        this.initializeInFlight = null;
        manager.off('settings-changed', onSettingsChanged);
      }
    );
    return run;
  }

  private async initializeWithManager(
    manager: SettingsManager,
    options: SettingsInitializationOptions
  ): Promise<void> {
    // Single call: load all hierarchy levels with attribution, then derive
    // merged settings, resolution chain, and org settings locally. This avoids
    // calling loadAllLevelsWithAttribution() twice.
    // Runtime settings overlays (--settings) are included in the hierarchy
    // automatically by SettingsManager.
    const {
      hierarchy,
      settings: resolved,
      resolutionChain,
      permissionRuleSources,
      revision,
      orgAuthorityVersion,
    } = await this.resolveSettingsHierarchy(manager, options);
    if (!this.isCurrent()) return;
    this.settings = resolved;
    this.permissionRuleSources = permissionRuleSources;
    this.settingsRevision = revision;
    this.resolvedOrgAuthorityVersion = orgAuthorityVersion;

    // Propagate org authority (org settings + trusted env block) through the
    // single snapshot path.
    this.applyOrgAuthoritySnapshot();

    // Store frozen resolution chain for debug access
    this.debugResolutionChain = resolutionChain;

    // Cache model policy from resolved settings
    this.cachedModelPolicy = getModelPolicyFromSettings(resolved);

    // Cache custom models from resolved settings
    this.customModels = resolved.general?.customModels ?? [];

    // Store hierarchy for per-setting source attribution
    this.settingsHierarchy = hierarchy;

    // Enable file watching for settings changes
    manager.enableWatching();

    logInfo('[SettingsService] Initialized with hierarchical settings');
    this.initialized = true;
    if (this.settingsChangedDuringInit) {
      this.settingsChangedDuringInit = false;
      this.refreshHooksAndModels().catch((error: unknown) => {
        logException(
          error,
          'Failed to refresh hooks and custom models after init window'
        );
      });
    }
    this.startCloudSessionDefaultsPull(manager);
  }

  /**
   * Get cached custom models loaded during initialization
   */
  public getCustomModels(): CustomModel[] {
    return this.customModels;
  }

  /** Executor credential view, not a selectable chat-model list. */
  public getModelCredentials(): CustomModel[] {
    return [
      ...this.customModels,
      ...this.getAvailableImageGenerationModels().flatMap((row) => {
        const binding = getModelCredential(row);
        return binding ? [binding] : [];
      }),
    ];
  }

  public getEmbeddingModels() {
    return getEmbeddingModelCatalog(
      this.settingsHierarchy,
      this.settings.general ?? {}
    );
  }

  public getAuxiliaryModelEntries() {
    return this.settingsHierarchy.flatMap((level) => [
      ...(level.modelCatalog?.image ?? []),
      ...(level.modelCatalog?.embedding ?? []),
    ]);
  }

  /**
   * Return the settings origin that contributed the effective model.
   * Custom-model precedence follows the hierarchy's first matching ID.
   */
  public getModelSource(modelId: string): SettingsOrigin | undefined {
    const customModel = findCustomModel(modelId, this.customModels);
    const source = this.settingsHierarchy.find((level) =>
      level.modelCatalog?.embedding.some((row) => row.id === modelId)
    );
    if (source && customModel?.id !== modelId) return source.origin;
    if (!customModel) {
      return isCustomModelID(modelId) ? undefined : SettingsOrigin.Builtin;
    }

    return this.settingsHierarchy.find((level) =>
      level.settings.general?.customModels?.some(
        (candidate) => candidate.id === customModel.id
      )
    )?.origin;
  }

  /**
   * Get the frozen settings resolution chain from initial load.
   * Used by /settings-debug to show how each setting was resolved.
   */
  public getDebugResolutionChain(): SettingsResolutionEvent[] {
    return this.debugResolutionChain;
  }

  /**
   * Refresh settings from SettingsManager.
   * Called when settings-changed event fires (e.g., file watching, plugin install/uninstall).
   * After plugin operations, caches are cleared so we need to reload.
   * Also refreshes model settings so that changes to custom models, mission
   * worker models, and subagent models are picked up without restarting.
   *
   * Single-flight: concurrent callers join the in-flight pass, and a call
   * arriving mid-pass queues exactly one follow-up pass (the in-flight read
   * may predate the state change that triggered the call). Failures
   * propagate to every joiner; event-handler callers log them.
   */
  private refreshHooksAndModels(): Promise<void> {
    if (!this.isCurrent()) return Promise.resolve();
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return this.refreshInFlight;
    }
    const run = (async () => {
      try {
        do {
          this.refreshQueued = false;
          await this.applyRefreshedHierarchy();
        } while (this.refreshQueued && this.isCurrent());
      } finally {
        this.refreshInFlight = null;
      }
    })();
    this.refreshInFlight = run;
    return run;
  }

  private async applyRefreshedHierarchy(): Promise<void> {
    const manager = this.settingsManager;
    const {
      hierarchy,
      settings: resolved,
      resolutionChain,
      permissionRuleSources,
      revision,
      orgAuthorityVersion,
    } = await this.resolveSettingsHierarchy(manager);
    if (!this.isCurrent()) return;
    this.settingsHierarchy = hierarchy;
    this.debugResolutionChain = resolutionChain;

    const previousSettings = this.settings;
    const previousSandboxSettings = previousSettings.general?.sandbox;
    this.settings = resolved;
    this.permissionRuleSources = permissionRuleSources;
    this.settingsRevision = revision;
    this.resolvedOrgAuthorityVersion = orgAuthorityVersion;

    // Late org hydration (bounded startup resolve corrected by the full
    // fetch) must propagate org-scoped state, not just models: org-only
    // controls and the env block otherwise stay provisional forever.
    this.applyOrgAuthoritySnapshot();

    // Update custom models after settings changes.
    this.customModels = resolved.general?.customModels ?? [];

    // Update model policy (important when org settings change). Every policy
    // cache above must commit before the awaited sandbox leg below: the
    // propagation join cap in waitForOrgSettingsApplied can release a
    // degraded turn while that leg hangs, and its revalidation must still
    // read the hydrated policy.
    this.cachedModelPolicy = getModelPolicyFromSettings(resolved);
    // Merged settings are committed; observers must not wait on the sandbox
    // leg below, which can hang.
    this.notifyEffectiveSettingsListeners(previousSettings);
    if (
      isCloudConfigSyncEnabled(previousSettings.general?.cloudConfigSync) !==
      isCloudConfigSyncEnabled(this.settings.general?.cloudConfigSync)
    ) {
      this.cloudSessionDefaultsPullGeneration =
        nextCloudSessionDefaultsPullGeneration();
      this.preferenceStartup.abort();
      this.userPreferencesSync?.stop();
      this.userPreferencesSync = undefined;
      if (isCloudConfigSyncEnabled(this.settings.general?.cloudConfigSync)) {
        this.startCloudSessionDefaultsPull(manager);
      } else {
        this.cloudSessionDefaultsPull = NO_PULL;
      }
    }

    if (
      !isDeepStrictEqual(previousSandboxSettings, resolved.general?.sandbox)
    ) {
      // Same fail-closed semantics as reloadOrgSettings: a late org policy
      // requiring a stricter sandbox marks enforcement unavailable rather
      // than staying silently unsandboxed.
      try {
        const { getSandboxService } = await import('@/services/SandboxService');
        if (!this.isCurrent()) return;
        await getSandboxService().reinitialize(resolved.general?.sandbox);
      } catch (error) {
        logWarn(
          '[SettingsService] Failed to reinitialize sandbox after settings change',
          { cause: error instanceof Error ? error.message : String(error) }
        );
      }
    }

    logInfo('[SettingsService] Hooks and custom models refreshed');
  }

  /**
   * Hydration join for org-policy consumers (first agent turn, exec turn):
   * resolves once org hydration completed AND propagated into this service's
   * caches, returning whether that load was authoritative. A degraded load
   * still resolves so offline users are not blocked forever; callers can then
   * enforce their own fail-closed policy or proceed on last-known settings.
   */
  public waitForOrgSettingsApplied(): Promise<boolean> {
    const manager = this.settingsManager;
    const memo = this.orgSettingsApplied;
    if (
      memo &&
      (memo.settledVersion === null ||
        memo.settledVersion === manager.getOrgAuthoritySnapshot().version)
    ) {
      return memo.join;
    }
    const record: { join: Promise<boolean>; settledVersion: number | null } = {
      join: Promise.resolve().then(async () => {
        await manager.waitForOrgSettingsHydration();
        if (!this.isCurrent()) return false;
        // The propagation pass (hooks/models refresh, hierarchy apply,
        // sandbox reinitialization) carries no deadline of its own, and every
        // turn owner awaits this join — so cap it here. On timeout the pass
        // keeps running detached (refreshInFlight dedupes), the committed
        // snapshot still applies below, and the join resolves degraded
        // without memoizing so the next turn re-joins with a fresh cap.
        let propagated = true;
        try {
          await withTimeout(
            this.refreshInFlight ?? this.refreshHooksAndModels(),
            SettingsService.ORG_PROPAGATION_JOIN_TIMEOUT_MS
          );
        } catch (error) {
          if (!isTimeoutError(error)) throw error;
          propagated = false;
          logWarn(
            '[SettingsService] Org settings propagation did not complete within the join cap; proceeding degraded'
          );
        }
        if (!this.isCurrent()) return false;
        const snapshot = this.applyOrgAuthoritySnapshot();
        record.settledVersion = snapshot.version;
        const authoritative =
          propagated &&
          snapshot.authority === OrgPolicyAuthority.Authoritative &&
          !snapshot.authFailed;
        if (
          authoritative &&
          this.userPreferencesSync?.getStatus() === 'unavailable'
        ) {
          this.userPreferencesSync.requestSync();
        }
        if (!authoritative && this.orgSettingsApplied === record) {
          // Do not memoize degraded policy as permanently applied: the
          // degraded commit released a provisional value, so only a fresh
          // join (not a version compare against the same commit) makes the
          // next turn retry the load itself.
          this.orgSettingsApplied = null;
        }
        return authoritative;
      }),
      settledVersion: null,
    };
    record.join = record.join.catch((error: unknown) => {
      // A failed propagation must not stay memoized as "applied": clear
      // the memo (unless a re-auth already replaced it) so the next join
      // retries, and surface the failure to this joiner.
      if (this.orgSettingsApplied === record) {
        this.orgSettingsApplied = null;
      }
      throw error;
    });
    this.orgSettingsApplied = record;
    return record.join;
  }

  /**
   * Single propagation path for manager-owned org authority state into this
   * service: every write of `this.orgSettings` (and the org env block that
   * travels with it) goes through here, so no consumer can observe an org
   * value that bypassed the manager's commit points.
   */
  private applyOrgAuthoritySnapshot(): OrgAuthoritySnapshot {
    const manager = this.settingsManager;
    const snapshot = manager.getOrgAuthoritySnapshot();
    if (!this.isCurrent()) return snapshot;
    // Org-managed settings are the only trusted env source; project/folder
    // settings must not inject env vars. A null snapshot value (nothing
    // committed) propagates as {} — applyEnvBlock then removes org-owned keys.
    this.orgSettings = snapshot.orgSettings ?? {};
    manager.applyEnvBlock(this.orgSettings.general?.env ?? {});
    return snapshot;
  }

  public async refreshFromSettingsManager(
    options?: SettingsRefreshOptions
  ): Promise<void> {
    if (!this.isCurrent()) return;
    const passBeforeRefresh = this.refreshInFlight;
    this.settingsManager.refresh(options);
    // refresh() emits settings-changed synchronously, and the listener's pass
    // (User level, so it also refreshes legacy provenance) already reads the
    // post-refresh state. Joining it is the whole propagation; asking for
    // another pass would queue an identical second one. A pass that predates
    // the refresh may have read stale state, so that case still queues.
    const passForThisRefresh =
      this.refreshInFlight !== passBeforeRefresh ? this.refreshInFlight : null;
    await (passForThisRefresh ?? this.refreshHooksAndModels());
  }

  /**
   * Re-fetch org-managed settings and re-resolve the full settings hierarchy.
   * Called after login/re-authentication to ensure org policies are applied,
   * preventing users from bypassing org-managed settings by starting the CLI
   * without credentials and then logging in.
   */
  public async reloadOrgSettings(): Promise<void> {
    if (!this.isCurrent()) return;
    const manager = this.settingsManager;
    this.cloudSessionDefaultsPullGeneration =
      nextCloudSessionDefaultsPullGeneration();
    this.preferenceStartup.abort();
    this.userPreferencesSync?.stop();
    this.userPreferencesSync = undefined;
    // Before the previous org's authority is dropped, so no telemetry leaves
    // under its permission while the new org policy loads.
    suspendFactoryTelemetryConsent();
    manager.notifyAuthRefreshed();
    // The credential changed, so a sticky 401/403 on the cloud
    // user-preferences pull no longer applies. The memoized authority join
    // re-runs on its own: notifyAuthRefreshed advanced the org-authority
    // version, so the memo is stale by version compare.
    resetCloudUserPreferencesAuthState();

    // Invalidate all caches (including org settings) so they are re-fetched
    manager.refresh();

    // Re-resolve the full hierarchy
    const {
      hierarchy,
      settings: resolved,
      resolutionChain,
      permissionRuleSources,
      revision,
      orgAuthorityVersion,
    } = await this.resolveSettingsHierarchy(manager);
    if (!this.isCurrent()) return;
    const previousSettings = this.settings;
    this.settings = resolved;
    this.permissionRuleSources = permissionRuleSources;
    this.settingsRevision = revision;
    this.resolvedOrgAuthorityVersion = orgAuthorityVersion;

    // Update resolution chain
    this.debugResolutionChain = resolutionChain;

    // Re-cache model policy
    this.cachedModelPolicy = getModelPolicyFromSettings(resolved);

    // Re-cache custom models
    this.customModels = resolved.general?.customModels ?? [];

    // The new credential's org state replaces the previous org's: the
    // snapshot path re-applies the env block (applyEnvBlock removes owned
    // keys absent from the new block).
    this.applyOrgAuthoritySnapshot();

    // Update hierarchy for per-setting source attribution
    this.settingsHierarchy = hierarchy;

    this.startCloudSessionDefaultsPull(manager);

    // Notify subscribers so UI reflects the new org-managed values
    this.notifyEffectiveSettingsListeners(previousSettings);

    // The new credential's org load can also commit without a
    // settings-changed event.
    this.settleTelemetryConsentAfterOrgLoad(manager);

    // Reinitialize sandbox to apply new org sandbox policies
    try {
      const { getSandboxService } = await import('@/services/SandboxService');
      if (!this.isCurrent()) return;
      await getSandboxService().reinitialize(resolved.general?.sandbox);
    } catch (error) {
      logWarn(
        '[SettingsService] Failed to reinitialize sandbox after org reload',
        {
          cause: error instanceof Error ? error.message : String(error),
        }
      );
    }

    logInfo('[SettingsService] Org settings reloaded after authentication');

    // The new account may have a different ChatGPT connection. Not awaited so
    // login is not held on a backend round-trip; the sync logs its own
    // failures and never rejects.
    void syncConnectedModelProviders(manager);
  }

  /**
   * Persist settings updates to the user settings file (~/.factory/settings.json).
   * Only writes the specified properties, preserving existing user settings.
   */
  private async persistSettings(
    updates: Partial<AuthoredSettings>,
    provenance?: ModelDefaultWriteProvenance
  ): Promise<void> {
    if (areAutomaticSettingsWritesDisabled()) {
      logInfo('[SettingsService] Persistence disabled. Not saving settings');
      return;
    }
    try {
      let committedFacts: SettingsProvenanceFact[] = [];
      const write = provenance
        ? this.settingsManager.updateLevelSettings(
            SettingsLevel.User,
            updates,
            undefined,
            ({ before, after }) => {
              committedFacts = modelPreferenceChanges(
                before?.sessionDefaultSettings,
                after?.sessionDefaultSettings,
                'user'
              );
            }
          )
        : this.settingsManager.updateLevelSettings(SettingsLevel.User, updates);
      this.pendingSettingsWrite = Promise.allSettled([
        this.pendingSettingsWrite,
        write,
      ]).then(() => undefined);
      await write;
      if (provenance && committedFacts.length) {
        logInfo('[SettingsService] Model defaults persisted', {
          operation: provenance.origin,
          source: provenance.origin,
          ...settingsProvenance([...provenance.facts, ...committedFacts]),
        });
      }
    } catch (error) {
      logException(error, 'Failed to persist settings');
    }
  }

  public getSettings(): ResolvedSettings {
    return resolvedSettings(this.settings);
  }

  /** Live consent for deferred uploads, without retaining this service or scope. */
  public getCloudSessionSyncConsent(): Readonly<{ enabled: boolean }> {
    return this.cloudSessionSyncConsent;
  }

  /**
   * Whether this agent's Missions 2.0 orchestrator syncs session contents.
   * Always true outside an agent; see `setMissionCloudSyncAllowed`.
   */
  public isMissionCloudSyncAllowed(): boolean {
    return missionCloudSyncAllowed.get(this.cloudSessionSyncConsent) !== false;
  }

  /**
   * Has a Missions 2.0 agent's Cloud Sync follow its orchestrator's: while
   * that is off, so is the agent's consent, whatever its own setting says.
   */
  public setMissionCloudSyncAllowed(allowed: boolean): void {
    if (this.isCurrent()) {
      missionCloudSyncAllowed.set(this.cloudSessionSyncConsent, allowed);
    }
  }

  private getUserGeneralSettings(): GeneralSettings | undefined {
    return this.settingsHierarchy.find(
      (level) => level.level === SettingsLevel.User
    )?.settings.general;
  }

  public getUserAllowSubagentsInScripts(): boolean | undefined {
    return this.getUserGeneralSettings()?.allowSubagentsInScripts;
  }

  /** Never take upload consent from project, folder, or org settings. */
  public getSessionEmbeddingChoice(): GeneralSettings['sessionEmbeddingChoice'] {
    return this.getUserGeneralSettings()?.sessionEmbeddingChoice;
  }

  /**
   * User-only, durable opt-in. Do not expose the choice in memory before the
   * write succeeds; automatic-write-disabled runs cannot grant consent.
   * Resolves only once the choice is the effective one: the write lands in
   * settings.json, and a settings.local.json value would otherwise keep
   * overriding it (a revocation that leaves uploads on).
   */
  public async setSessionEmbeddingChoice(
    choice: NonNullable<GeneralSettings['sessionEmbeddingChoice']>
  ): Promise<void> {
    if (areAutomaticSettingsWritesDisabled()) {
      throw new MetaError('Session embedding consent cannot be persisted');
    }
    await this.settingsManager.updateLevelSettings(SettingsLevel.User, {
      general: { sessionEmbeddingChoice: choice },
    });
    await this.refreshHooksAndModels();
    if (!isDeepStrictEqual(this.getSessionEmbeddingChoice(), choice)) {
      throw new MetaError(
        'Session embedding consent is overridden by settings.local.json'
      );
    }
  }

  /** Only an authoritative org snapshot can permit transcript egress. */
  public getSessionEmbeddingOrgPermission(
    provider: 'hosted' | 'openai-byok'
  ): boolean {
    const snapshot = this.settingsManager.getOrgAuthoritySnapshot();
    if (
      !this.settingsManager.isOrgPolicyAuthoritative() ||
      snapshot.orgSettings === null
    ) {
      return false;
    }
    return provider === 'hosted'
      ? snapshot.orgSettings.general?.hostedSessionEmbeddingsEnabled === true
      : snapshot.cmekEnabled === false &&
          snapshot.orgSettings.general?.sessionIndexByokEmbeddingsEnabled ===
            true &&
          snapshot.orgSettings.general?.modelPolicy?.allowCustomModels !==
            false;
  }

  /**
   * Whether sync-off session metadata may carry the session title. Only an
   * authoritative org snapshot that turns contents sync off and explicitly
   * opts in grants it; a user's own settings cannot.
   */
  public isSessionTitleInMetadataAllowed(): boolean {
    const snapshot = this.settingsManager.getOrgAuthoritySnapshot();
    const orgGeneral = snapshot.orgSettings?.general;
    return (
      this.settingsManager.isOrgPolicyAuthoritative() &&
      orgGeneral?.cloudSessionSync === false &&
      orgGeneral.allowSessionTitleInMetadata === true
    );
  }

  /** Organizations whose local sessions stay visible alongside the active one. */
  public async getSessionVisibleOrganizationIds(): Promise<readonly string[]> {
    if (!getFlag(FactoryFeatureFlags.ShowCrossOrgSessions)) return [];
    const userSettings = await this.settingsManager.getLevelSettings(
      SettingsLevel.User
    );
    return userSettings.general?.sessionVisibleOrganizationIds ?? [];
  }

  /**
   * Reflect a user-level write in the cached attribution rows so per-setting
   * source lookups see it before the watcher's refresh replaces the rows.
   */
  private overlayUserLevelGeneral(updates: Partial<GeneralSettings>): void {
    const rows = [...this.settingsHierarchy];
    const index = rows.findIndex((level) => level.level === SettingsLevel.User);
    const userLevel: SettingsAttributionLevel =
      index === -1
        ? {
            level: SettingsLevel.User,
            origin: SettingsOrigin.UserSettings,
            settings: {},
          }
        : rows[index];
    const overlaid: SettingsAttributionLevel = {
      ...userLevel,
      settings: {
        ...userLevel.settings,
        general: { ...userLevel.settings.general, ...updates },
      },
    };
    if (index === -1) {
      rows.push(overlaid);
    } else {
      rows[index] = overlaid;
    }
    this.settingsHierarchy = rows;
  }

  private updateUserGeneralSettings(updates: Partial<GeneralSettings>): void {
    this.overlayUserLevelGeneral(updates);
    this.updateSettings({ general: updates });
  }

  // ---------------------------------------------------------------------------
  // Model Policy Management
  // ---------------------------------------------------------------------------

  /**
   * Get effective model policy from cached settings.
   */
  public getModelPolicy(): ModelPolicy {
    return this.cachedModelPolicy;
  }

  /**
   * Resolve a TUI model config against this service's own settings state.
   * `@/models/config`'s getTuiModelConfig reads custom models back out of
   * this service, so importing it here would close an import cycle; the
   * shared pure resolver lives in `@/models/tuiModelConfig`.
   */
  private getTuiModelConfig(model: string): TuiModelConfig {
    return resolveTuiModelConfig(model, {
      getCustomModels: () => this.customModels,
      getDefaultModelId: getDefaultModelIdOrFallback,
    });
  }

  private resolveCanonicalCustomModelId(modelId: string): string {
    if (!isCustomModelID(modelId)) return modelId;
    return findCustomModel(modelId, this.customModels)?.id ?? modelId;
  }

  /**
   * Check if a model is allowed by organization model policy.
   */
  public validateModelAccess(modelId: string): ModelValidationResult {
    return validateModelAccess(
      modelId,
      this.getModelPolicy(),
      findCustomModel(modelId, this.customModels),
      getAgentProcessHost().env()
    );
  }

  /**
   * validateModelAccess for a session another machine runs. Its custom models
   * are that machine's, so this machine cannot resolve their base URLs; that
   * machine's droid checks them against the org's allowed base URLs when it
   * applies the switch. The org-wide custom-model gate still applies here.
   */
  public validateRemoteSessionModelAccess(
    modelId: string
  ): ModelValidationResult {
    return validateModelAccessShared({
      model: { id: modelId },
      policy: this.getModelPolicy(),
      environment: getAgentProcessHost().env(),
      airgapEnabled: getRuntimeAuthConfig().airgapEnabled,
      managedModelBlockedReason: MODEL_POLICY_VIOLATION_ERROR,
      deferUnresolvedEndpoint: true,
    });
  }

  /**
   * validateModelAccess with one self-heal attempt on rejection: org-managed
   * settings are cached for the process lifetime, so a policy edit made after
   * startup (e.g. an admin allowlisting a newly launched model) is invisible
   * to a running droid, which would keep rejecting a model the rest of the
   * product already offers (AC-847). On rejection, re-pull org settings
   * (rate-limited, single-flight) and re-validate against the fresh policy.
   */
  public async validateModelAccessWithOrgRefresh(
    modelId: string
  ): Promise<ModelValidationResult> {
    const initial = this.validateModelAccess(modelId);
    if (initial.allowed) return initial;

    // An airgap rejection is environment-derived; an org settings re-pull
    // cannot change it.
    if (initial.reason === AIRGAP_MODEL_BLOCKED_ERROR) return initial;

    const refreshed = await this.refreshOrgSettings();
    if (!refreshed) return initial;

    const revalidated = this.validateModelAccess(modelId);
    if (revalidated.allowed) {
      logInfo('[SettingsService] Model allowed after org policy refresh', {
        modelId,
      });
    }
    return revalidated;
  }

  /**
   * Re-pull org-managed settings and re-derive the cached model policy.
   * Returns true only when a fresh authoritative org snapshot was adopted;
   * rate-limited so rejection-triggered refreshes cannot loop.
   */
  public async refreshOrgSettings(): Promise<boolean> {
    if (!this.isCurrent()) return false;
    if (this.orgPolicyRefreshInflight) {
      return this.orgPolicyRefreshInflight;
    }
    const now = Date.now();
    if (
      now - this.lastOrgPolicyRefreshAttemptAt <
      SettingsService.ORG_POLICY_REFRESH_MIN_INTERVAL_MS
    ) {
      // A policy pulled this recently is as fresh as another pull would be;
      // only a recent failure still refuses.
      return this.lastOrgPolicyRefreshSucceeded;
    }
    this.lastOrgPolicyRefreshAttemptAt = now;
    this.lastOrgPolicyRefreshSucceeded = false;

    const inflight = (async (): Promise<boolean> => {
      try {
        const manager = this.settingsManager;
        if (!(await manager.refetchOrgSettings())) {
          return false;
        }
        await this.refreshHooksAndModels();
        if (!this.isCurrent()) return false;
        // The joined refresh pass may predate the re-pull's commit; the
        // snapshot path reads the manager's committed state directly.
        this.applyOrgAuthoritySnapshot();
        this.lastOrgPolicyRefreshSucceeded = true;
        return true;
      } catch (error) {
        logWarn('[SettingsService] Failed to refresh org model policy', {
          cause: error,
        });
        return false;
      } finally {
        this.orgPolicyRefreshInflight = null;
      }
    })();
    this.orgPolicyRefreshInflight = inflight;
    return inflight;
  }

  /**
   * Return the first model that is allowed by the current org model policy,
   * intended as a replacement when a persisted model has been blocked by the
   * policy.
   *
   * Fallback order is designed so that when an org admin blocks a model, the
   * user ends up on the admin's intended replacement rather than a personal
   * BYOK custom model they happened to register:
   *   1. The org-managed default model (if any), if allowed.
   *   2. The built-in default model, if allowed.
   *   3. The first allowed built-in CLI model.
   *   4. The first allowed custom model.
   *   5. null if every candidate is blocked.
   *
   * A candidate must also resolve on this machine: an org default that names
   * a `custom:*` model this user never configured would otherwise be handed
   * out as a "fix" and fail at send time.
   *
   * An optional `filter` predicate is applied on top of policy validation.
   * Callers can use this to constrain the search to a subset of models
   * (e.g. models belonging to a specific provider) without SettingsService
   * needing to know about provider semantics.
   */
  public getFirstAllowedModel(
    filter?: (modelId: string) => boolean
  ): string | null {
    // Run the (typically cheap) caller-supplied filter first so we
    // short-circuit before invoking the heavier policy check.
    const pass = (modelId: string): boolean =>
      (!filter || filter(modelId)) &&
      (!isCustomModelID(modelId) ||
        findCustomModel(modelId, this.customModels) !== null) &&
      this.validateModelAccess(modelId).allowed;

    const orgDefault = this.orgSettings.general?.sessionDefaultSettings?.model;
    if (orgDefault && pass(orgDefault)) return orgDefault;

    const builtInDefault = getDefaultModelIdOrFallback();
    if (builtInDefault && pass(builtInDefault)) return builtInDefault;

    const builtInFallback = CLI_MODELS.find(pass);
    if (builtInFallback) return builtInFallback;

    const customFallback = this.customModels.find((m) => pass(m.id));
    if (customFallback) return customFallback.id;

    return null;
  }

  /**
   * Return the given model when the org model policy allows it, otherwise the
   * first policy-allowed replacement (or the original model when nothing is
   * allowed, leaving downstream validation to reject it). Never persists the
   * substitution: org policy can change at runtime and may be briefly stale
   * right after login, so silently rewriting the stored selection would
   * permanently lose the user's choice — mirrors getModel()'s read-time
   * policy handling.
   *
   * The mission getters that call this are read on every TUI render via
   * useSyncExternalStore, so the substitution is reported once per distinct
   * slot/model/fallback per process rather than on every read.
   */
  public coerceModelToOrgPolicy(modelId: string, slotLabel: string): string {
    if (this.validateModelAccess(modelId).allowed) {
      return modelId;
    }
    const fallback = this.getFirstAllowedModel();
    if (!fallback) {
      return modelId;
    }
    logWarnOnce(
      `org-policy-substitution:${slotLabel}:${modelId}:${fallback}`,
      '[Settings] Model blocked by org policy, substituting first allowed model',
      {
        slot: slotLabel,
        modelId,
        fallbackModelId: fallback,
      }
    );
    return fallback;
  }

  /**
   * Async variant of coerceModelToOrgPolicy for spawn-time checks: validates
   * with a rate-limited org settings re-pull first (validateModelAccessWithOrgRefresh)
   * so a policy edit made after startup is honored, and reports the blocked
   * model it replaced so callers can surface the substitution to the user.
   */
  public async coerceModelToOrgPolicyWithRefresh(
    modelId: string,
    slotLabel: string
  ): Promise<{ modelId: string; substitutedFrom?: string }> {
    const validation = await this.validateModelAccessWithOrgRefresh(modelId);
    if (validation.allowed) {
      return { modelId };
    }
    const fallback = this.getFirstAllowedModel();
    if (!fallback) {
      return { modelId };
    }
    logWarn(
      '[Settings] Model still blocked after org policy refresh, substituting first allowed model',
      {
        slot: slotLabel,
        modelId,
        fallbackModelId: fallback,
      }
    );
    return { modelId: fallback, substitutedFrom: modelId };
  }

  /**
   * Check if at least one model is available for use (not blocked by policy).
   * Takes the feature-flag-filtered built-in model list and checks policy on each.
   * Also considers custom models if allowed and configured.
   */
  public hasAnyAvailableModel(availableBuiltInModels: string[]): boolean {
    const policy = this.getModelPolicy();
    const hasBuiltIn = availableBuiltInModels.some(
      (id) => this.validateModelAccess(id).allowed
    );
    if (hasBuiltIn) return true;
    if (
      policy.allowCustomModels &&
      this.customModels.some(
        (model) => this.validateModelAccess(model.id).allowed
      )
    ) {
      return true;
    }
    return false;
  }

  public getModelFavorites(): string[] {
    const storedFavorites = dedupeModelIds(
      this.settings.general?.modelFavorites ?? []
    );
    const canonicalFavorites = dedupeModelIds(
      storedFavorites.map((id) => this.resolveCanonicalCustomModelId(id))
    );

    if (!arraysEqual(storedFavorites, canonicalFavorites)) {
      this.updateSettings({ general: { modelFavorites: canonicalFavorites } });
    }

    return canonicalFavorites;
  }

  public setModelFavorites(modelIds: readonly string[]): string[] {
    const modelFavorites = dedupeModelIds(modelIds);
    this.updateSettings({ general: { modelFavorites } });
    return modelFavorites;
  }

  public toggleModelFavorite(modelId: string): string[] {
    const favorites = this.getModelFavorites();
    const next = favorites.includes(modelId)
      ? favorites.filter((id) => id !== modelId)
      : [...favorites, modelId];
    return this.setModelFavorites(next);
  }

  /** The stored list itself, so it can be a `useSyncExternalStore` snapshot. */
  public getMachineFavorites(): readonly string[] {
    return this.settings.general?.machineFavorites ?? NO_MACHINE_FAVORITES;
  }

  public toggleMachineFavorite(targetKey: string): void {
    const favorite = !this.getMachineFavorites().includes(targetKey);
    const toggle = (favorites: readonly string[] = []): string[] => [
      ...favorites.filter((key) => key !== targetKey),
      ...(favorite ? [targetKey] : []),
    ];
    const previousSettings = this.settings;
    this.settings = {
      ...this.settings,
      general: {
        ...this.settings.general,
        machineFavorites: toggle(this.getMachineFavorites()),
      },
    };
    this.notifyEffectiveSettingsListeners(previousSettings);
    if (areAutomaticSettingsWritesDisabled()) return;
    // Applied to the file under the write lock, so a favorite another CLI
    // saved since this process last read settings is kept.
    void this.settingsManager
      .updateLevelSettings(SettingsLevel.User, (current) => ({
        general: {
          machineFavorites: toggle(current.general?.machineFavorites),
        },
      }))
      .catch((error: unknown) =>
        logException(error, 'Failed to persist machine favorites')
      );
  }

  public getDismissedNewModels(): string[] {
    return dedupeModelIds(this.settings.general?.dismissedNewModels ?? []);
  }

  public dismissNewModel(modelId: string): string[] {
    const current = this.getDismissedNewModels();
    if (current.includes(modelId)) return current;
    const next = [...current, modelId];
    this.updateSettings({ general: { dismissedNewModels: next } });
    return next;
  }

  private getAllowedCycleModelIds(
    modelIds: readonly string[],
    validate: (modelId: string) => ModelValidationResult
  ): string[] {
    return dedupeModelIds(modelIds).filter(
      (modelId) => validate(modelId).allowed
    );
  }

  /**
   * `sessionCustomModelIds` replaces this machine's custom models for a
   * session another machine runs, whose custom models are that machine's.
   */
  public getModelCycleCandidates(
    availableBuiltInModels: string[],
    sessionCustomModelIds?: readonly string[]
  ): ModelCycleCandidates {
    const customModelIds =
      sessionCustomModelIds ?? this.customModels.map((model) => model.id);
    const validate = (modelId: string): ModelValidationResult =>
      sessionCustomModelIds
        ? this.validateRemoteSessionModelAccess(modelId)
        : this.validateModelAccess(modelId);
    const availableModelIds = new Set([
      ...availableBuiltInModels,
      ...customModelIds,
    ]);
    const allowedFavorites = this.getAllowedCycleModelIds(
      this.getModelFavorites().filter((modelId) =>
        availableModelIds.has(modelId)
      ),
      validate
    );

    if (allowedFavorites.length > 0) {
      return { modelIds: allowedFavorites, source: 'favorites' };
    }

    const cycleModelIds = [...availableBuiltInModels, ...customModelIds];

    return {
      modelIds: this.getAllowedCycleModelIds(cycleModelIds, validate),
      source: 'all',
    };
  }

  public updateSettings(
    updates: Partial<AuthoredSettings>,
    provenance?: ModelDefaultWriteProvenance
  ): void {
    assertAuthoredSettings(updates);
    const previousSettings = this.settings;
    // Deep merge for nested structures
    this.settings = {
      ...this.settings,
      general: {
        ...this.settings.general,
        ...updates.general,
        sessionDefaultSettings: {
          ...this.settings.general?.sessionDefaultSettings,
          ...updates.general?.sessionDefaultSettings,
        },
        missionModelSettings: {
          ...this.settings.general?.missionModelSettings,
          ...updates.general?.missionModelSettings,
        },
        subagentModelSettings: {
          ...this.settings.general?.subagentModelSettings,
          ...updates.general?.subagentModelSettings,
        },
      },
      hooks: {
        ...this.settings.hooks,
        ...updates.hooks,
      },
    };
    void this.persistSettings(updates, provenance);
    this.notifyEffectiveSettingsListeners(previousSettings);
  }

  private updateModelDefaults(
    updates: Partial<SessionDefaultSettings>,
    origin: SettingsModelChangeOrigin,
    requested: object = updates
  ): void {
    const facts = [
      ...modelFacts(requested, {
        source: SettingsProvenanceSource.Explicit,
        intent: SettingsProvenanceIntent.NamedModel,
      }),
      ...effortChanges(
        { ...this.settings.general?.sessionDefaultSettings, ...requested },
        updates
      ).filter((fact) => fact.value !== undefined),
    ];
    this.updateSettings(
      { general: { sessionDefaultSettings: updates } },
      { origin, facts }
    );
  }

  /** Setters already queued explicit patches; never save the effective view. */
  public async persistSessionDefaultSettings(): Promise<void> {
    await this.pendingSettingsWrite;
  }

  private writeSubagentSetting<K extends SubagentSettingKey>(
    key: K,
    value: SubagentModelSettings[K]
  ): void {
    this.updateSettings({
      general: {
        subagentModelSettings: { [key]: value },
      },
    });
  }

  private resolveSubagentModel(
    complexity: ComplexityTier,
    storedModel: string
  ): string {
    const settingKey = subagentModelKey(complexity);
    let resolvedModel = storedModel;

    if (isCustomModelID(resolvedModel)) {
      const parsed = parseCustomModelId(resolvedModel, this.customModels);
      if (parsed && !parsed.isNewFormat) {
        const foundModel =
          !isReservedCustomModelId(resolvedModel, this.customModels) &&
          this.customModels.find(
            (m) => !isDerivedCustomModel(m) && m.model === parsed.displayName
          );

        if (foundModel && foundModel.id !== resolvedModel) {
          logInfo(
            '[Settings] Migrating subagent custom model ID to new format',
            {
              complexity,
              oldId: resolvedModel,
              newId: foundModel.id,
            }
          );

          resolvedModel = foundModel.id;
          this.writeSubagentSetting(settingKey, resolvedModel);
        }
      }
    }

    const isBuiltIn = isAvailableInCLI(resolvedModel);
    const customModel = findCustomModel(resolvedModel, this.customModels);
    const modelExists = isBuiltIn || customModel !== null;

    if (!modelExists) {
      const fallbackModel = this.getModel();

      logException(
        new Error('Model not found'),
        '[Settings] Subagent model not found, falling back to current model',
        {
          complexity,
          selectedModel: resolvedModel,
          fallbackModelId: fallbackModel,
        }
      );

      return fallbackModel;
    }

    const validation = this.validateModelAccess(resolvedModel);
    if (!validation.allowed) {
      const fallbackModel = this.getModel();

      logWarn('[Settings] Subagent model blocked by org policy', {
        complexity,
        selectedModel: resolvedModel,
        fallbackModelId: fallbackModel,
      });

      this.writeSubagentSetting(settingKey, fallbackModel);

      return fallbackModel;
    }

    return resolvedModel;
  }

  /**
   * Resolves a latest-model alias (tier alias or version wildcard) for one
   * read. Getters must never write the result back: the alias usually comes
   * from org-managed settings, and persisting today's model at user level
   * would shadow it and stop it following new releases.
   */
  private resolveLatestModelAliasForRead(model: string): string {
    if (!isLatestModelAlias(model)) return model;
    return this.pinLatestModelAlias(model) ?? getDefaultModelIdOrFallback();
  }

  /**
   * The available, policy-allowed model a latest-model alias names right now;
   * undefined for any other id or when it names none. Callers with their own
   * model list (exec) pass it as `available`.
   */
  public pinLatestModelAlias(
    model: string,
    available: readonly string[] = getAvailableModels()
  ): string | undefined {
    for (const candidate of getLatestModelAliasCandidates(model) ?? []) {
      if (
        !this.settingsManager.hasNoFactoryModelEntitlement() &&
        available.includes(candidate) &&
        this.validateModelAccess(candidate).allowed
      )
        return candidate;
      const plan = findChatGptPlanModel(
        candidate,
        this.customModels,
        (id) => this.validateModelAccess(id).allowed
      );
      if (plan) return plan.id;
    }
    return undefined;
  }

  /**
   * pinLatestModelAlias with one org settings re-pull when nothing matches,
   * so a model an admin allowed after startup is found, as
   * validateModelAccessWithOrgRefresh does for concrete ids.
   */
  public async pinLatestModelAliasWithOrgRefresh(
    model: string
  ): Promise<string | undefined> {
    const pinned = this.pinLatestModelAlias(model);
    if (pinned !== undefined) return pinned;
    const refreshed = await this.refreshOrgSettings();
    return refreshed ? this.pinLatestModelAlias(model) : undefined;
  }

  // ---------------------------------------------------------------------------
  // Subagent complexity model settings
  // ---------------------------------------------------------------------------

  public getSubagentModelForComplexity(complexity: ComplexityTier): string {
    const settingKey = subagentModelKey(complexity);
    const storedModel =
      this.settings.general?.subagentModelSettings?.[settingKey];

    // `undefined` and the explicit inherit sentinel both mean "use the
    // spawning session's model". Short-circuit before resolveSubagentModel so
    // the sentinel is never validated as a real model id (which would fall
    // back and pin a concrete model, clobbering an org-locked inherit).
    if (storedModel === undefined || storedModel === SUBAGENT_INHERIT_MODEL) {
      return this.getModel();
    }

    // Kept out of resolveSubagentModel, whose fallbacks persist: replacing a
    // stored alias would stop it returning once policy allows its line again.
    if (isLatestModelAlias(storedModel)) {
      return this.pinLatestModelAlias(storedModel) ?? this.getModel();
    }

    return this.resolveSubagentModel(complexity, storedModel);
  }

  public setSubagentModelForComplexity(
    complexity: ComplexityTier,
    model: string
  ): void {
    const validation = this.validateModelAccess(model);
    if (!validation.allowed) {
      logWarn('[Settings] Cannot set subagent model - blocked by org policy', {
        complexity,
        modelId: model,
      });
      throw new MetaError('Model not allowed by organization policy', {
        modelId: model,
      });
    }

    this.writeSubagentSetting(subagentModelKey(complexity), model);
  }

  public getSubagentReasoningEffortForComplexity(
    complexity: ComplexityTier
  ): ReasoningEffort {
    const model = this.getSubagentModelForComplexity(complexity);
    const settingKey = subagentReasoningKey(complexity);
    const storedEffort =
      this.settings.general?.subagentModelSettings?.[settingKey];

    if (storedEffort !== undefined) {
      return clampReasoningEffortForConfig(
        this.getTuiModelConfig(model),
        storedEffort
      );
    }

    return this.getTuiModelConfig(model).defaultReasoningEffort;
  }

  public hasExplicitSubagentModelForComplexity(
    complexity: ComplexityTier
  ): boolean {
    const settingKey = subagentModelKey(complexity);
    const storedModel =
      this.settings.general?.subagentModelSettings?.[settingKey];
    // The inherit sentinel resolves to the spawning session's model, so it is
    // not an explicit pinned model for reasoning-override purposes.
    return storedModel !== undefined && storedModel !== SUBAGENT_INHERIT_MODEL;
  }

  public hasSubagentReasoningEffortOverrideForComplexity(
    complexity: ComplexityTier
  ): boolean {
    const settingKey = subagentReasoningKey(complexity);
    return (
      this.settings.general?.subagentModelSettings?.[settingKey] !== undefined
    );
  }

  public setSubagentReasoningEffortForComplexity(
    complexity: ComplexityTier,
    effort: ReasoningEffort
  ): void {
    const model = this.getSubagentModelForComplexity(complexity);
    const clamped = clampReasoningEffortForConfig(
      this.getTuiModelConfig(model),
      effort
    );

    this.writeSubagentSetting(subagentReasoningKey(complexity), clamped);
  }

  /**
   * Clear any pinned model/reasoning override for a complexity tier so the tier
   * inherits the spawning session's model (the default "Inherit" state).
   */
  public clearSubagentModelForComplexity(complexity: ComplexityTier): void {
    this.updateSettings({
      general: {
        subagentModelSettings: {
          [subagentModelKey(complexity)]: undefined,
          [subagentReasoningKey(complexity)]: undefined,
        },
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Mission orchestrator model setting
  // ---------------------------------------------------------------------------

  public getMissionOrchestratorModel(): string {
    const storedModel =
      this.settings.general?.missionOrchestratorModel ??
      getDefaultModelIdOrFallback();

    let orchestratorModel = this.resolveLatestModelAliasForRead(storedModel);

    if (isCustomModelID(orchestratorModel)) {
      const models = this.customModels;
      const parsed = parseCustomModelId(orchestratorModel, models);
      if (parsed && !parsed.isNewFormat) {
        const foundModel =
          !isReservedCustomModelId(orchestratorModel, models) &&
          models.find(
            (m) => !isDerivedCustomModel(m) && m.model === parsed.displayName
          );
        if (foundModel && foundModel.id !== orchestratorModel) {
          logInfo(
            '[Settings] Migrating mission orchestrator custom model ID to new format',
            {
              oldId: orchestratorModel,
              newId: foundModel.id,
            }
          );

          orchestratorModel = foundModel.id;
          this.updateSettings({
            general: {
              missionOrchestratorModel: orchestratorModel,
            },
          });
        }
      }
    }

    const isBuiltIn = isAvailableInCLI(orchestratorModel);
    const customModel = isCustomModelID(orchestratorModel)
      ? findCustomModel(orchestratorModel, this.customModels)
      : null;
    const modelExists = isBuiltIn || customModel !== null;

    if (!modelExists) {
      const fallbackModel = getDefaultModelIdOrFallback();

      logException(
        new Error('Model not found'),
        'Mission orchestrator model not found, falling back to default',
        {
          selectedModel: orchestratorModel,
          fallbackModelId: fallbackModel,
        }
      );

      return this.coerceModelToOrgPolicy(
        fallbackModel,
        'missionOrchestratorModel'
      );
    }

    // Org model policy: entering mission mode switches the session onto this
    // model via setModel, which throws on a blocked model and aborts the
    // mode transition entirely — so reads substitute an allowed replacement,
    // matching the worker/validation getters.
    return this.coerceModelToOrgPolicy(
      orchestratorModel,
      'missionOrchestratorModel'
    );
  }

  public setMissionOrchestratorModel(model: string): void {
    const validation = this.validateModelAccess(model);
    if (!validation.allowed) {
      logWarn(
        '[Settings] Cannot set mission orchestrator model - blocked by org'
      );
      throw new MetaError('Model not allowed by organization policy', {
        modelId: model,
      });
    }

    const currentEffort = this.getMissionOrchestratorReasoningEffort();
    const clampedEffort = clampReasoningEffortForConfig(
      this.getTuiModelConfig(model),
      currentEffort
    );

    this.updateSettings({
      general: {
        missionOrchestratorModel: model,
        missionOrchestratorReasoningEffort: clampedEffort,
      },
    });
  }

  public getMissionOrchestratorReasoningEffort(): ReasoningEffort {
    const storedEffort =
      this.settings.general?.missionOrchestratorReasoningEffort;

    if (storedEffort !== undefined) {
      return storedEffort;
    }

    const orchestratorModel = this.getMissionOrchestratorModel();
    return this.getTuiModelConfig(orchestratorModel).defaultReasoningEffort;
  }

  public setMissionOrchestratorReasoningEffort(effort: ReasoningEffort): void {
    const orchestratorModel = this.getMissionOrchestratorModel();
    const clamped = clampReasoningEffortForConfig(
      this.getTuiModelConfig(orchestratorModel),
      effort
    );
    this.updateSettings({
      general: {
        missionOrchestratorReasoningEffort: clamped,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Droid Core model setting
  // ---------------------------------------------------------------------------

  /**
   * The configured Droid Core model, without availability or policy checks.
   * Callers resolve it against the allowed models, falling back to the
   * ranked Droid Core defaults.
   */
  public getDroidCoreModelPreference(): string | undefined {
    return this.settings.general?.droidCoreModel;
  }

  public setDroidCoreModel(model: string): void {
    if (!isDroidCoreModel(model)) {
      throw new MetaError('Model is not a Droid Core model', {
        modelId: model,
      });
    }
    if (!this.validateModelAccess(model).allowed) {
      throw new MetaError('Model not allowed by organization policy', {
        modelId: model,
      });
    }
    this.updateUserGeneralSettings({ droidCoreModel: model });
  }

  public clearDroidCoreModel(): void {
    this.updateUserGeneralSettings({ droidCoreModel: undefined });
  }

  // ---------------------------------------------------------------------------
  // Mission worker model settings
  // ---------------------------------------------------------------------------

  public getMissionModelSettings(): Required<MissionModelSettings> {
    // The model getters below substitute a policy-allowed replacement when
    // the stored model is blocked, so each stored effort is re-clamped
    // against the model actually returned rather than the stored one.
    const workerModel = this.getMissionWorkerModel();
    const validationWorkerModel = this.getMissionValidationWorkerModel();
    return {
      workerModel,
      workerReasoningEffort: clampReasoningEffortForConfig(
        this.getTuiModelConfig(workerModel),
        this.getMissionWorkerReasoningEffort()
      ),
      validationWorkerModel,
      validationWorkerReasoningEffort: clampReasoningEffortForConfig(
        this.getTuiModelConfig(validationWorkerModel),
        this.getMissionValidationWorkerReasoningEffort()
      ),
      skipScrutiny: this.getMissionSkipScrutiny(),
      skipUserTesting: this.getMissionSkipUserTesting(),
    };
  }

  public getMissionWorkerModel(): string {
    const storedModel =
      this.settings.general?.missionModelSettings?.workerModel ??
      // Daemon (factory-deviations row 199, session 39): unsaved, the
      // orchestrator's model, as the validator's.
      this.getMissionOrchestratorModel();

    let workerModel = this.resolveLatestModelAliasForRead(storedModel);

    // Migration: Convert old format custom model IDs to new format
    if (isCustomModelID(workerModel)) {
      const models = this.customModels;
      const parsed = parseCustomModelId(workerModel, models);
      if (parsed && !parsed.isNewFormat) {
        const foundModel =
          !isReservedCustomModelId(workerModel, models) &&
          models.find(
            (m) => !isDerivedCustomModel(m) && m.model === parsed.displayName
          );
        if (foundModel && foundModel.id !== workerModel) {
          logInfo(
            '[Settings] Migrating mission worker custom model ID to new format',
            {
              oldId: workerModel,
              newId: foundModel.id,
            }
          );

          workerModel = foundModel.id;
          this.updateSettings({
            general: {
              missionModelSettings: {
                workerModel,
              },
            },
          });
        }
      }
    }

    // Validate that the model actually exists (built-in or in custom models list)
    const isBuiltIn = isAvailableInCLI(workerModel);
    const customModel = isCustomModelID(workerModel)
      ? findCustomModel(workerModel, this.customModels)
      : null;
    const modelExists = isBuiltIn || customModel !== null;

    if (!modelExists) {
      // Daemon (row 199): the orchestrator's model, as the validator's.
      const fallbackModel = this.getMissionOrchestratorModel();

      logException(
        new Error('Model not found'),
        'Mission worker model not found, falling back to the orchestrator model',
        {
          selectedModel: workerModel,
          fallbackModelId: fallbackModel,
        }
      );

      return this.coerceModelToOrgPolicy(fallbackModel, 'missionWorkerModel');
    }

    // Org model policy: missions must never launch (or snapshot) a blocked
    // worker model — every spawn with it would fail until the attempt budget
    // pauses the mission — so reads substitute an allowed replacement.
    return this.coerceModelToOrgPolicy(workerModel, 'missionWorkerModel');
  }

  public setMissionWorkerModel(model: string): void {
    const validation = this.validateModelAccess(model);
    if (!validation.allowed) {
      logWarn('[Settings] Cannot set mission worker model - blocked by org');
      throw new MetaError('Model not allowed by organization policy', {
        modelId: model,
      });
    }

    this.updateSettings({
      general: {
        missionModelSettings: {
          workerModel: model,
        },
      },
    });
  }

  public getMissionValidationWorkerModel(): string {
    const storedModel =
      this.settings.general?.missionModelSettings?.validationWorkerModel ??
      // Daemon (factory-deviations row 199, the user's Q4): unsaved, the
      // orchestrator's model, not MISSION_VALIDATION_WORKER_MODEL.
      this.getMissionOrchestratorModel();

    let validationWorkerModel =
      this.resolveLatestModelAliasForRead(storedModel);

    // Migration: Convert old format custom model IDs to new format
    if (isCustomModelID(validationWorkerModel)) {
      const models = this.customModels;
      const parsed = parseCustomModelId(validationWorkerModel, models);
      if (parsed && !parsed.isNewFormat) {
        const foundModel =
          !isReservedCustomModelId(validationWorkerModel, models) &&
          models.find(
            (m) => !isDerivedCustomModel(m) && m.model === parsed.displayName
          );
        if (foundModel && foundModel.id !== validationWorkerModel) {
          logInfo(
            '[Settings] Migrating mission validation worker custom model ID to new format',
            {
              oldId: validationWorkerModel,
              newId: foundModel.id,
            }
          );

          validationWorkerModel = foundModel.id;
          this.updateSettings({
            general: {
              missionModelSettings: {
                validationWorkerModel,
              },
            },
          });
        }
      }
    }

    // Validate that the model actually exists (built-in or in custom models list)
    const isBuiltIn = isAvailableInCLI(validationWorkerModel);
    const customModel = isCustomModelID(validationWorkerModel)
      ? findCustomModel(validationWorkerModel, this.customModels)
      : null;
    const modelExists = isBuiltIn || customModel !== null;

    if (!modelExists) {
      // Daemon (row 199): the orchestrator's model here too.
      const fallbackModel = this.getMissionOrchestratorModel();

      logException(
        new Error('Model not found'),
        'Mission validation worker model not found, falling back to default',
        {
          selectedModel: validationWorkerModel,
          fallbackModelId: fallbackModel,
        }
      );

      return this.coerceModelToOrgPolicy(
        fallbackModel,
        'missionValidationWorkerModel'
      );
    }

    // Org model policy: see getMissionWorkerModel — blocked validation
    // models are substituted at read time so missions never snapshot or
    // spawn with a model the org forbids.
    return this.coerceModelToOrgPolicy(
      validationWorkerModel,
      'missionValidationWorkerModel'
    );
  }

  public setMissionValidationWorkerModel(model: string): void {
    const validation = this.validateModelAccess(model);
    if (!validation.allowed) {
      logWarn(
        '[Settings] Cannot set mission validation worker model - blocked by org'
      );
      throw new MetaError('Model not allowed by organization policy', {
        modelId: model,
      });
    }

    this.updateSettings({
      general: {
        missionModelSettings: {
          validationWorkerModel: model,
        },
      },
    });
  }

  public getMissionWorkerReasoningEffort(): ReasoningEffort {
    const storedEffort =
      this.settings.general?.missionModelSettings?.workerReasoningEffort;

    if (storedEffort !== undefined) {
      return storedEffort;
    }

    // Fall back to model's default reasoning effort
    const workerModel = this.getMissionWorkerModel();
    return this.getTuiModelConfig(workerModel).defaultReasoningEffort;
  }

  public setMissionWorkerReasoningEffort(effort: ReasoningEffort): void {
    const workerModel = this.getMissionWorkerModel();
    const clamped = clampReasoningEffortForConfig(
      this.getTuiModelConfig(workerModel),
      effort
    );
    this.updateSettings({
      general: {
        missionModelSettings: {
          workerReasoningEffort: clamped,
        },
      },
    });
  }

  public getMissionValidationWorkerReasoningEffort(): ReasoningEffort {
    const storedEffort =
      this.settings.general?.missionModelSettings
        ?.validationWorkerReasoningEffort;

    if (storedEffort !== undefined) {
      return storedEffort;
    }

    // Fall back to model's default reasoning effort
    const validationModel = this.getMissionValidationWorkerModel();
    return this.getTuiModelConfig(validationModel).defaultReasoningEffort;
  }

  public setMissionValidationWorkerReasoningEffort(
    effort: ReasoningEffort
  ): void {
    const validationModel = this.getMissionValidationWorkerModel();
    const clamped = clampReasoningEffortForConfig(
      this.getTuiModelConfig(validationModel),
      effort
    );
    this.updateSettings({
      general: {
        missionModelSettings: {
          validationWorkerReasoningEffort: clamped,
        },
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Mission validation skip toggles (experimental)
  // ---------------------------------------------------------------------------
  public getMissionSkipScrutiny(): boolean {
    return this.settings.general?.missionModelSettings?.skipScrutiny ?? false;
  }

  public setMissionSkipScrutiny(skip: boolean): void {
    this.updateSettings({
      general: {
        missionModelSettings: {
          skipScrutiny: skip,
        },
      },
    });
  }

  public getMissionSkipUserTesting(): boolean {
    return (
      this.settings.general?.missionModelSettings?.skipUserTesting ?? false
    );
  }

  public setMissionSkipUserTesting(skip: boolean): void {
    this.updateSettings({
      general: {
        missionModelSettings: {
          skipUserTesting: skip,
        },
      },
    });
  }

  private modelDefaultFact(
    setting: keyof SessionDefaultSettings,
    value: unknown
  ): SettingsProvenanceFact {
    const resolved = this.debugResolutionChain.findLast(
      (event) => event.action !== 'skip' && event.keys.includes(setting)
    );
    return {
      setting,
      value,
      source:
        resolved && resolved.value?.[setting] === value
          ? resolved.source.key === SettingsProvenanceSource.Runtime
            ? SettingsProvenanceSource.Runtime
            : resolved.source.type
          : this.settings.general?.sessionDefaultSettings?.[setting] ===
              undefined
            ? 'builtin-default'
            : SettingsProvenanceSource.Runtime,
      intent: setting.endsWith('Effort')
        ? undefined
        : SettingsProvenanceIntent.TargetDefaults,
    };
  }

  public getModel(
    fallbackModel?: ModelID,
    record?: (fact: SettingsProvenanceFact) => void
  ): string {
    // Airgap sessions can only run BYOK models (directly or through Auto).
    // A concrete built-in default (common when settings.json is shared with non-airgap
    // environments) would land the session on a refused model, so pick the
    // first allowed custom model instead. Custom and Auto defaults are kept; with
    // no custom models configured we fall through to the regular resolution
    // and the allModelsBlockedAirgap hint.
    if (getRuntimeAuthConfig().airgapEnabled) {
      const configured = this.settings.general?.sessionDefaultSettings?.model;
      if (
        !configured ||
        (!isCustomModelID(configured) && !isRouterModel(configured))
      ) {
        const customDefault = this.customModels.find(
          (m) => this.validateModelAccess(m.id).allowed
        );
        if (customDefault) {
          record?.(
            change('model', configured, customDefault.id, Reason.Unavailable)
          );
          return customDefault.id;
        }
      }
    }

    const defaultModelId = getDefaultModelIdOrFallback();

    // Explicitly type as string to accommodate custom model IDs (which are strings)
    let currentModel: string =
      this.settings.general?.sessionDefaultSettings?.model ??
      (fallbackModel && getAvailableModels().includes(fallbackModel)
        ? fallbackModel
        : (this.getChatGptPlanDefaultModel() ?? defaultModelId));

    if (this.settings.general?.sessionDefaultSettings?.model !== undefined)
      record?.(this.modelDefaultFact('model', currentModel));
    else
      record?.({
        setting: 'model',
        value: currentModel,
        source:
          fallbackModel === currentModel
            ? SettingsProvenanceSource.Runtime
            : 'builtin-default',
        intent: SettingsProvenanceIntent.TargetDefaults,
      });

    // Migration: Convert old format custom model IDs to new format
    if (isCustomModelID(currentModel)) {
      const canonicalModel = this.resolveCanonicalCustomModelId(currentModel);
      if (canonicalModel !== currentModel) {
        logInfo('[Settings] Migrating custom model ID to canonical format', {
          oldId: currentModel,
          newId: canonicalModel,
        });

        record?.(change('model', currentModel, canonicalModel, Reason.Alias));
        currentModel = canonicalModel;
        this.updateSettings({
          general: { sessionDefaultSettings: { model: currentModel } },
        });
      }
    }

    const latestModel = this.resolveLatestModelAliasForRead(currentModel);
    if (latestModel !== currentModel)
      record?.(change('model', currentModel, latestModel, Reason.Alias));
    currentModel = latestModel;

    const canonicalModelId = resolveModelId(currentModel);
    if (
      canonicalModelId &&
      canonicalModelId !== currentModel &&
      isAvailableInCLI(canonicalModelId)
    ) {
      logWarn('[Settings] Migrating default model alias to canonical ModelID', {
        previousModelId: currentModel,
        modelId: canonicalModelId,
      });
      record?.(change('model', currentModel, canonicalModelId, Reason.Alias));
      currentModel = canonicalModelId;
      this.updateSettings({
        general: { sessionDefaultSettings: { model: currentModel } },
      });
    }

    // Validate that the model exists
    const modelConfig = this.getTuiModelConfig(currentModel);

    // Check if we fell back to the default model (getTuiModelConfig now returns default instead of throwing)
    // If the current model is not a built-in model and not a custom model, we've fallen back
    const isBuiltIn = isAvailableInCLI(currentModel);
    const isCustom = isCustomModelID(currentModel);
    const fellBackToDefault =
      !isBuiltIn && !isCustom && modelConfig.id === defaultModelId;

    if (fellBackToDefault) {
      // Model is not recognized by this CLI's registry. Try to canonicalize
      // it via resolveModelId, which resolves MODEL_ALIASES entries and
      // ModelID enum key/value lookups (e.g.
      // `claude-opus-4-20250514` → `ModelID.CLAUDE_OPUS_4` =
      // `claude-opus-4-1-20250805`). We deliberately do NOT use the
      // broader `findClosestModelId` here — its substring / matchPatterns
      // fuzzy paths are aggressive enough to migrate users to the wrong
      // model (e.g. `sonnet-4-6` pattern-matches the longest `Sonnet 4`
      // ModelID first, silently downgrading the user). Alias-only migration
      // is deterministic: if resolveModelId returns a different string, it
      // is the same logical model spelled canonically. Truly ambiguous or
      // unknown strings fall through to the preserve branch below.
      const canonical = resolveModelId(currentModel);
      if (canonical && canonical !== currentModel) {
        // Log at warn level so successful in-field migrations show up in
        // Axiom and we can confirm the fix is working per-org / per-version.
        logWarn(
          '[Settings] Migrating persisted model id to canonical ModelID',
          { previousModelId: currentModel, modelId: canonical }
        );
        this.updateSettings({
          general: { sessionDefaultSettings: { model: canonical } },
        });
        record?.(change('model', currentModel, canonical, Reason.Alias));
        const available = isAvailableInCLI(canonical);
        if (!available)
          record?.(
            change('model', canonical, defaultModelId, Reason.Unavailable)
          );
        // If the canonical id is in CLI_MODEL_ORDER, use it for this call.
        // Otherwise (deprecated / hidden model) fall back to the dynamic
        // default for the session; the on-disk value has still been
        // corrected so future CLI versions that re-enable the model will
        // pick it up transparently.
        return available ? canonical : defaultModelId;
      }

      // Truly unknown string (no alias, no enum value match) OR a
      // canonical ModelID that's already in its canonical form but not
      // currently in CLI_MODEL_ORDER. Either way: preserve disk (FAC-19043)
      // and return the default for this call. Log at most once per unique
      // id per process to avoid Axiom log-spam on repeated getModel() calls.
      logWarnOnce(
        `unknown-persisted-model:${currentModel}`,
        '[Settings] Persisted model not recognized by local registry, returning default for this call',
        { selectedModel: currentModel, fallbackModelId: defaultModelId }
      );

      record?.(
        change('model', currentModel, defaultModelId, Reason.UnknownModel)
      );
      return defaultModelId;
    }

    // Check if the resolved model is allowed by org policy. If not, return
    // an allowed model for THIS call (so new sessions land on the admin's
    // intended replacement rather than hitting a 403) but do NOT rewrite
    // the user's persisted sessionDefaultSettings.model. Org policies
    // change at runtime and can be refreshed mid-session via
    // reloadOrgSettings; silently overwriting the user's saved default
    // means they permanently lose their choice if the policy cache is
    // briefly out of sync (e.g. right after login, before Statsig /
    // managed-settings finish fetching). Session-scoped enforcement still
    // happens in SessionService.enforceOrgModelPolicyOnLoad.
    const access = this.validateModelAccess(currentModel);
    if (!access.allowed) {
      // Auto is preserved when configured, not chosen as an implicit airgap default.
      const fallback = this.getFirstAllowedModel(
        getRuntimeAuthConfig().airgapEnabled
          ? (id) => !isRouterModel(id)
          : undefined
      );
      if (fallback) {
        record?.(change('model', currentModel, fallback, Reason.PolicyDenied));
        return fallback;
      }
    }

    return currentModel;
  }

  /**
   * The connected ChatGPT plan's default for a user with no model choice and
   * no usable Factory default. Read-only, like every default getModel()
   * substitutes: the plan connection and org policy it depends on can change.
   */
  private getChatGptPlanDefaultModel(): string | undefined {
    // Read only when a plan row exists, so other users skip the catalog read.
    let available: readonly string[] | undefined;
    const isAvailable = (modelId: string): boolean => {
      available ??= getAvailableModels();
      return available.includes(modelId);
    };
    return resolveChatGptPlanDefaultModel(
      this.customModels,
      (modelId) =>
        (isCustomModelID(modelId) || isAvailable(modelId)) &&
        this.validateModelAccess(modelId).allowed,
      !this.settingsManager.hasNoFactoryModelEntitlement()
    )?.modelId;
  }

  private setDefaultModel(
    slot: ModelSlotLabel,
    model: string,
    { reasoningEffort, origin }: SettingsModelChangeOptions
  ): void {
    if (!this.validateModelAccess(model).allowed) {
      if (slot === 'model')
        logWarn('[Settings] Cannot set model - blocked by org policy');
      throw new MetaError('Model not allowed by organization policy', {
        modelId: model,
      });
    }
    const effortKey = MODEL_SLOT_EFFORT_KEYS[slot];
    const config = this.getTuiModelConfig(model);
    const currentEffort =
      this.settings.general?.sessionDefaultSettings?.[effortKey];
    const updates: Partial<SessionDefaultSettings> = { [slot]: model };
    if (reasoningEffort !== undefined)
      updates[effortKey] = clampReasoningEffortForConfig(
        config,
        reasoningEffort
      );
    else if (
      !currentEffort ||
      !(config.supportedReasoningEfforts || []).includes(currentEffort)
    )
      updates[effortKey] = config.defaultReasoningEffort;
    this.updateModelDefaults(updates, origin, {
      [slot]: model,
      ...(reasoningEffort !== undefined
        ? { [effortKey]: reasoningEffort }
        : {}),
    });
  }

  public setModel(model: string, options: SettingsModelChangeOptions): void {
    this.setDefaultModel('model', model, options);
  }

  public getReasoningEffort(
    record?: (fact: SettingsProvenanceFact) => void
  ): ReasoningEffort {
    const effort =
      this.settings.general?.sessionDefaultSettings?.reasoningEffort ??
      ReasoningEffort.High;
    record?.(this.modelDefaultFact('reasoningEffort', effort));
    return effort;
  }

  public setReasoningEffort(
    reasoningEffort: ReasoningEffort,
    { origin }: SettingsModelChangeOptions
  ): void {
    const currentModel = this.getModel();
    const clamped = clampReasoningEffortForConfig(
      this.getTuiModelConfig(currentModel),
      reasoningEffort
    );
    this.updateModelDefaults({ reasoningEffort: clamped }, origin, {
      reasoningEffort,
    });
  }

  public cycleReasoningEffort(): ReasoningEffort {
    const currentModel = this.getModel();
    const currentEffort = this.getReasoningEffort();
    const nextEffort = calculateNextReasoningEffortForConfig(
      this.getTuiModelConfig(currentModel),
      currentEffort
    );

    this.setReasoningEffort(nextEffort, {
      origin: SettingsModelChangeOrigin.EffortCycle,
    });
    return nextEffort;
  }

  /**
   * Determine the next model in the cycle without applying it.
   * Used by Ctrl+N to compute the target before triggering compaction.
   * Skips models that are disabled by admin policy.
   * @param availableModels - List of available model IDs to cycle through
   * @returns The next model ID and its default reasoning effort, or null if no change
   */
  public peekNextCycleModel(
    availableModels: string[],
    currentModel?: string
  ): { modelId: string; effort: ReasoningEffort } | null {
    if (availableModels.length === 0) {
      return null;
    }

    const model = currentModel ?? this.getModel();
    const currentIndex = availableModels.indexOf(model);
    const startIndex = currentIndex === -1 ? 0 : currentIndex;

    for (let i = 1; i <= availableModels.length; i++) {
      const nextIndex = (startIndex + i) % availableModels.length;
      const nextModel = availableModels[nextIndex];

      const validation = this.validateModelAccess(nextModel);
      if (!validation.allowed) {
        continue;
      }

      try {
        const defaultEffort =
          this.getTuiModelConfig(nextModel).defaultReasoningEffort;
        return { modelId: nextModel, effort: defaultEffort };
      } catch {
        continue;
      }
    }

    return null;
  }

  /**
   * Cycle through available models (for Ctrl+N shortcut).
   * Returns the new model ID.
   * Resets reasoning effort to the model's default (first supported option).
   * Skips models that are disabled by admin policy.
   * @param availableModels - List of available model IDs to cycle through
   */
  public cycleModel(availableModels: string[], currentModel?: string): string {
    const next = this.peekNextCycleModel(availableModels, currentModel);
    if (!next) {
      return currentModel ?? this.getModel();
    }
    this.setModel(next.modelId, {
      reasoningEffort: next.effort,
      origin: SettingsModelChangeOrigin.ModelCycle,
    });
    return next.modelId;
  }

  /**
   * Determine the next spec mode model in the cycle without applying it.
   * Used by Ctrl+N to compute the target before triggering compaction.
   * Skips models that are disabled by admin policy.
   */
  public peekNextCycleSpecModeModel(
    availableModels: string[],
    currentSpecModel?: string
  ): { modelId: string; effort: ReasoningEffort } | null {
    if (availableModels.length === 0) {
      return null;
    }

    const specModel = currentSpecModel ?? this.getSpecModeModel();
    const currentIndex = availableModels.indexOf(specModel);
    const startIndex = currentIndex === -1 ? 0 : currentIndex;

    for (let i = 1; i <= availableModels.length; i++) {
      const nextIndex = (startIndex + i) % availableModels.length;
      const nextModel = availableModels[nextIndex];

      const validation = this.validateModelAccess(nextModel);
      if (!validation.allowed) {
        continue;
      }

      try {
        const defaultEffort =
          this.getTuiModelConfig(nextModel).defaultReasoningEffort;
        return { modelId: nextModel, effort: defaultEffort };
      } catch {
        continue;
      }
    }

    return null;
  }

  /**
   * Cycle through available models for Spec Mode (for Ctrl+N shortcut while in Spec mode).
   * Returns the new spec mode model ID.
   * Resets spec reasoning effort to the model's default (first supported option).
   * Skips models that are disabled by admin policy.
   * @param availableModels - List of available model IDs to cycle through
   */
  public cycleSpecModeModel(availableModels: string[]): string {
    if (availableModels.length === 0) {
      return this.getSpecModeModel();
    }

    const currentSpecModel = this.getSpecModeModel();
    const currentIndex = availableModels.indexOf(currentSpecModel);
    const startIndex = currentIndex === -1 ? 0 : currentIndex;

    for (let i = 1; i <= availableModels.length; i++) {
      const nextIndex = (startIndex + i) % availableModels.length;
      const nextModel = availableModels[nextIndex];

      const validation = this.validateModelAccess(nextModel);
      if (!validation.allowed) {
        continue;
      }

      try {
        const defaultEffort =
          this.getTuiModelConfig(nextModel).defaultReasoningEffort;
        this.setSpecModeModel(nextModel, {
          reasoningEffort: defaultEffort,
          origin: SettingsModelChangeOrigin.ModelCycle,
        });
        return nextModel;
      } catch {
        continue;
      }
    }

    return currentSpecModel;
  }

  /**
   * Subscribe to replacement of the effective (fully merged) settings, from a
   * local write, a watched settings file edit, or an org reload. Fires when
   * the merged settings object changes identity: every local write builds a
   * new one, and a refresh commits the manager's snapshot, which is one
   * object per settings revision. A refresh that resolves to the revision
   * already applied is silent; a new revision notifies even when its content
   * matches, so pair this with `useSyncExternalStore` and a selector over any
   * {@link getSettings} derived read; React dedupes on the selected value.
   * Prefer this over adding a per-setting listener set.
   */
  public subscribeToEffectiveSettings(listener: () => void): () => void {
    this.effectiveSettingsListeners.add(listener);
    return () => {
      this.effectiveSettingsListeners.delete(listener);
    };
  }

  private notifyEffectiveSettingsListeners(previous: Settings): void {
    if (previous === this.settings) return;
    this.effectiveSettingsListeners.forEach((listener) => listener());
  }

  public setCloudSessionSync(cloudSessionSync: boolean): void {
    this.updateSettings({ general: { cloudSessionSync } });
  }

  public setRoutedModelVisibilityEnabled(showRoutedModel: boolean): void {
    this.updateSettings({ general: { showRoutedModel } });
  }

  /**
   * Whether display surfaces may name the concrete pick behind Auto Model,
   * and whether the user's own toggle is the deciding setting. A display
   * preference, not session state: the routed pick itself always travels
   * with the session, and each presenter applies this gate. The org policy
   * decides first and defaults to off.
   */
  public getRoutedModelVisibility(): ResolvedRoutedModelVisibility {
    if (!getFlag(FactoryFeatureFlags.FactoryRouterPickVisibility)) {
      return { enabled: false, usersChoose: false };
    }
    return resolveRoutedModelVisibility({
      organization: this.orgSettings.general?.routedModelVisibilityPolicy,
      userEnabled: this.settings.general?.showRoutedModel,
    });
  }

  public isRoutedModelVisibilityEnabled(): boolean {
    return this.getRoutedModelVisibility().enabled;
  }

  // ---------------------------------------------------------------------------
  // Image generation model (generate_image tool)
  // ---------------------------------------------------------------------------

  /**
   * Org allowlist of image-generation models. `undefined` allows every
   * registry image model; an empty list allows none. Org-authoritative: the
   * merge never lets a lower level broaden it.
   */
  public getImageGenerationAllowedModelIds(): readonly string[] | undefined {
    return this.settings.general?.imageGenerationAllowedModelIds;
  }

  /**
   * Image models the user may pick, in picker order: the registry narrowed by
   * the org model policy and the legacy image allowlist.
   */
  public getAvailableImageGenerationModels() {
    return getImageModelCatalog(this.settingsHierarchy, {
      ...this.settings.general,
      modelPolicy: this.getModelPolicy(),
    });
  }

  public getAvailableImageGenerationModelIds(): string[] {
    return this.getAvailableImageGenerationModels().map((row) => row.id);
  }

  /**
   * The resolved `imageGenerationModel` (user override, else org default)
   * when it names an available image model. `undefined` means Factory's
   * registry preference order applies, including when the configured value
   * has since been disallowed or removed.
   */
  public getImageGenerationModel(): string | undefined {
    const configured = this.settings.general?.imageGenerationModel;
    if (configured === undefined) return undefined;
    return this.getAvailableImageGenerationModelIds().find(
      (modelId) => modelId === configured
    );
  }

  /**
   * The user's own `imageGenerationModel` override when it names an available
   * image model. Ignores the org default so the picker cycles from what the
   * user actually selected; otherwise an org default equal to the last option
   * would make every pick wrap straight back to "clear".
   */
  public getUserImageGenerationModel(): string | undefined {
    const configured = this.getUserGeneralSettings()?.imageGenerationModel;
    if (configured === undefined) return undefined;
    return this.getAvailableImageGenerationModelIds().find(
      (modelId) => modelId === configured
    );
  }

  /**
   * The models the `generate_image` tool drives, primary first and the other
   * allowed models after it as content-policy fallbacks.
   */
  public getImageGenerationModels() {
    return getImageGenerationModels(this.settingsHierarchy, {
      ...this.settings.general,
      modelPolicy: this.getModelPolicy(),
    });
  }

  public getImageGenerationModelIds(): string[] {
    return this.getImageGenerationModels().map((row) => row.id);
  }

  public setImageGenerationModel(modelId: string): void {
    if (
      !this.getAvailableImageGenerationModelIds().some((id) => id === modelId)
    ) {
      throw new MetaError(
        'Image-generation model not allowed by organization policy',
        { modelId }
      );
    }
    this.updateUserGeneralSettings({ imageGenerationModel: modelId });
  }

  /** Drop the user override so the org default (or Factory order) applies. */
  public clearImageGenerationModel(): void {
    this.updateUserGeneralSettings({ imageGenerationModel: undefined });
    // updateSettings spread the cleared key over the merged view; put back the
    // value the resolver would pick without the user level until the next
    // hierarchy refresh.
    const nextDefault =
      this.getImageGenerationModelWinningEntry()?.settings.general
        ?.imageGenerationModel;
    if (nextDefault !== undefined) {
      this.settings.general = {
        ...this.settings.general,
        imageGenerationModel: nextDefault,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Diff mode
  // ---------------------------------------------------------------------------
  public getDiffMode(): DiffMode {
    return (this.settings.general?.diffMode ?? 'github') as DiffMode;
  }

  /**
   * `never` from any level wins, so a repository can only tighten the upload
   * policy. Otherwise the highest-priority level that a repository cannot
   * write decides, so an organization's explicit `ask` cannot be bypassed by
   * a user or runtime `always`.
   */
  public getReadinessReportUploadMode(): ReadinessReportUploadMode {
    const valuesByLevel = this.settingsHierarchy.flatMap((entry) => {
      const value = entry.settings.general?.readinessReportUpload;
      return value === undefined ? [] : [{ level: entry.level, value }];
    });
    if (
      valuesByLevel.some(
        ({ value }) => value === ReadinessReportUploadMode.Never
      )
    ) {
      return ReadinessReportUploadMode.Never;
    }
    const trustedPrecedence: SettingsLevel[] = [
      SettingsLevel.Org,
      SettingsLevel.Runtime,
      SettingsLevel.User,
    ];
    const highestTrusted = trustedPrecedence
      .map((level) => valuesByLevel.find((entry) => entry.level === level))
      .find((entry) => entry !== undefined);
    return highestTrusted?.value === ReadinessReportUploadMode.Always
      ? ReadinessReportUploadMode.Always
      : ReadinessReportUploadMode.Ask;
  }

  public setDiffMode(diffMode: DiffMode): void {
    this.updateSettings({ general: { diffMode } });
  }

  // ---------------------------------------------------------------------------
  // IDE extension
  // ---------------------------------------------------------------------------
  public getIdeExtensionPromptedAt(ideType: string): number | null {
    const promptedAt = this.settings.general?.ideExtensionPromptedAt?.[ideType];
    return promptedAt ?? null;
  }

  public setIdeExtensionPromptedAt(ideType: string, timestamp?: number): void {
    const ideExtensionPromptedAt =
      this.settings.general?.ideExtensionPromptedAt || {};
    ideExtensionPromptedAt[ideType] = timestamp ?? Date.now();

    this.updateSettings({
      general: { ideExtensionPromptedAt },
    });
  }

  public clearIdeExtensionPrompted(ideType: string): void {
    if (this.settings.general?.ideExtensionPromptedAt) {
      const ideExtensionPromptedAt = {
        ...this.settings.general.ideExtensionPromptedAt,
      };
      delete ideExtensionPromptedAt[ideType];

      this.updateSettings({
        general: { ideExtensionPromptedAt },
      });
    }
  }

  public hasBeenPromptedForIdeExtension(ideType: string): boolean {
    return !!this.settings.general?.ideExtensionPromptedAt?.[ideType];
  }

  // ---------------------------------------------------------------------------
  // Autonomy / Interaction Settings
  // ---------------------------------------------------------------------------

  /**
   * Get the stored interaction mode (decoupled field).
   * Returns undefined if not set (caller should fall back to legacy).
   */
  public getInteractionMode(): DroidInteractionMode | undefined {
    return this.settings.general?.sessionDefaultSettings?.interactionMode as
      | DroidInteractionMode
      | undefined;
  }

  /**
   * Get the stored autonomy level (decoupled field).
   * Returns undefined if not set (caller should fall back to legacy).
   */
  public getAutonomyLevel(): AutonomyLevel | undefined {
    return this.settings.general?.sessionDefaultSettings?.autonomyLevel as
      | AutonomyLevel
      | undefined;
  }

  /**
   * @deprecated Use getInteractionMode() and getAutonomyLevel() instead.
   * Returns the legacy combined autonomyMode field.
   */
  public getAutonomyMode(): AutonomyMode {
    return (
      (this.settings.general?.sessionDefaultSettings
        ?.autonomyMode as AutonomyMode) ?? AutonomyMode.Normal
    );
  }

  public getMaxAutonomyLevel(): AutonomyLevel | undefined {
    return this.settings.general?.maxAutonomyLevel as AutonomyLevel | undefined;
  }

  public getChatWarningDescription(): string | undefined {
    const value = this.settings.general?.chatWarningDescription;
    if (typeof value !== 'string') return undefined;
    return value.trim() || undefined;
  }

  /**
   * Get the autonomy level applied to subagents spawned by the Task tool
   * (Subagents V2). Returns the configured value or `Inherit` when unset.
   * Mission workers do not use this setting.
   */
  public getSubagentAutonomyLevel(): SubagentAutonomyLevel {
    return (
      (this.settings.general?.subagentAutonomyLevel as
        | SubagentAutonomyLevel
        | undefined) ?? SubagentAutonomyLevel.Inherit
    );
  }

  public setSubagentAutonomyLevel(level: SubagentAutonomyLevel): void {
    this.updateSettings({
      general: { subagentAutonomyLevel: level },
    });
  }

  public getSubagentAutonomyLevelManagementInfo(): SettingManagementInfo {
    return this.getSettingManagementInfo('subagentAutonomyLevel');
  }

  public getMcpAutonomyOverrides(): ManagedSettings['mcpAutonomyOverrides'] {
    return this.settings.general?.mcpAutonomyOverrides;
  }

  public setMcpAutonomyOverrides(
    overrides: ManagedSettings['mcpAutonomyOverrides']
  ): void {
    this.updateSettings({ general: { mcpAutonomyOverrides: overrides } });
  }

  public getMcpAutonomyUrlOverrides(): ManagedSettings['mcpAutonomyUrlOverrides'] {
    return this.settings.general?.mcpAutonomyUrlOverrides;
  }

  /** Read from the trusted org slice so lower settings levels cannot weaken policy. */
  public getBuiltInToolAutonomyOverrides(): ManagedSettings['builtInToolAutonomyOverrides'] {
    return this.orgSettings.general?.builtInToolAutonomyOverrides;
  }

  /** Read only the trusted org snapshot; local settings cannot override this control. */
  public getHideDisabledModels(): boolean | undefined {
    const general = this.orgSettings.general;
    // A BYOK-only org has no Factory model to enable, so unset hides them.
    return (
      general?.hideDisabledModels ??
      (isByokOnlyPolicy(general?.modelPolicy) || undefined)
    );
  }

  /**
   * Whether the org has removed the `WebSearch` tool. Read from the trusted
   * org slice, not the merged view, so a user/project/folder settings file
   * cannot re-enable a tool the org disabled.
   */
  public isWebSearchDisabled(): boolean {
    return this.orgSettings.general?.webSearchDisabled ?? false;
  }

  /**
   * Persist decoupled interaction settings (canonical storage format).
   * Also derives and stores legacy autonomyMode for backward compatibility.
   */
  public setInteractionSettings(
    interactionMode: DroidInteractionMode,
    autonomyLevel: AutonomyLevel
  ): void {
    const autonomyMode = deriveAutonomyMode(interactionMode, autonomyLevel);
    this.updateSettings({
      general: {
        sessionDefaultSettings: {
          interactionMode,
          autonomyLevel,
          autonomyMode,
        },
      },
    });
  }

  /**
   * @deprecated Use setInteractionSettings() instead.
   * This derives decoupled values from legacy mode which loses information.
   */
  public setAutonomyMode(autonomyMode: AutonomyMode): void {
    const { mode, level } = parseAutonomyMode(autonomyMode);
    this.setInteractionSettings(mode, level);
  }

  public reset(): void {
    const defaults: Settings = { general: { ...DEFAULT_GENERAL_SETTINGS } };
    const previousSettings = this.settings;
    this.settings = defaults;
    void this.persistSettings(defaults);
    this.notifyEffectiveSettingsListeners(previousSettings);
  }

  // Test helper - only exposed for testing
  public resetForTesting(): void {
    this.disposed = false;
    this.unsubscribeSettingsChanges?.();
    this.unsubscribeSettingsChanges = undefined;
    this.userPreferencesSync?.stop();
    this.userPreferencesSync = undefined;
    this.preferenceStartup.abort();
    this.computerContext = undefined;
    this.settings = { general: { ...DEFAULT_GENERAL_SETTINGS } };
    this.initialized = false;
    this.cachedModelPolicy = {
      allowedModelIds: [],
      blockedModelIds: [],
      allowCustomModels: true,
    };
    this.customModels = [];
    this.orgSettings = {};
    this.settingsHierarchy = [];
    this.permissionRuleSources = { ordered: [], diagnostics: [] };
    this.settingsRevision = -1;
    this.resolvedOrgAuthorityVersion = null;
    this.settingsChangedDuringInit = false;
    this.orgSettingsApplied = null;
    this.refreshInFlight = null;
    this.refreshQueued = false;
    this.cloudSessionDefaultsPullGeneration =
      nextCloudSessionDefaultsPullGeneration();
    this.lastOrgPolicyRefreshAttemptAt = 0;
    this.lastOrgPolicyRefreshSucceeded = false;
    this.orgPolicyRefreshInflight = null;
    this.preferenceSyncDisabled = false;
    this.settingsManager.disableWatching();
    if (!this.scopedSettingsManager) {
      SettingsManager.resetInstance();
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.cloudSessionDefaultsPullGeneration =
      nextCloudSessionDefaultsPullGeneration();
    this.userPreferencesSync?.stop();
    this.userPreferencesSync = undefined;
    this.preferenceStartup.abort();
    this.computerContext = undefined;
    this.refreshQueued = false;
    this.unsubscribeSettingsChanges?.();
    this.unsubscribeSettingsChanges = undefined;
    this.settingsManager.disableWatching();
  }

  /**
   * @deprecated Use getCompletionSound() instead
   */
  public getEnableCompletionBell(): boolean {
    return this.settings.general?.enableCompletionBell ?? false;
  }

  /**
   * @deprecated Use setCompletionSound() instead
   */
  public setEnableCompletionBell(enableCompletionBell: boolean): void {
    this.updateSettings({ general: { enableCompletionBell } });
  }

  /**
   * Gets the completion sound setting with backward compatibility
   * If the new completionSound setting is not set, migrates from enableCompletionBell
   */
  public getCompletionSound(): SoundOption {
    // If new setting exists, use it
    if (this.settings.general?.completionSound !== undefined) {
      return this.settings.general.completionSound;
    }

    // Migrate from old setting
    if (this.settings.general?.enableCompletionBell) {
      return 'bell';
    }

    return 'off';
  }

  /**
   * Sets the completion sound option
   */
  public setCompletionSound(completionSound: SoundOption): void {
    this.updateSettings({ general: { completionSound } });
  }

  public getSoundVolume(): number {
    return this.settings.general?.soundVolume ?? DEFAULT_SOUND_VOLUME;
  }

  public setSoundVolume(soundVolume: number): void {
    this.updateSettings({ general: { soundVolume } });
  }

  public getSoundFocusMode(): SoundFocusMode {
    // Prefer the unified setting
    if (this.settings.general?.soundFocusMode !== undefined) {
      return this.settings.general.soundFocusMode as SoundFocusMode;
    }

    if (this.settings.general?.completionSoundFocusMode !== undefined) {
      return this.settings.general.completionSoundFocusMode as SoundFocusMode;
    }

    return SoundFocusMode.Always;
  }

  public setSoundFocusMode(soundFocusMode: SoundFocusMode): void {
    this.updateSettings({ general: { soundFocusMode } });
  }

  public getAwaitingInputSound(): SoundOption {
    return this.settings.general?.awaitingInputSound ?? BuiltInSound.FX_ACK01;
  }

  public setAwaitingInputSound(awaitingInputSound: SoundOption): void {
    this.updateSettings({ general: { awaitingInputSound } });
  }

  public getSubagentSoundMode(): SubagentSoundMode {
    return this.settings.general?.subagentSounds ?? SubagentSoundMode.Off;
  }

  public setSubagentSoundMode(subagentSounds: SubagentSoundMode): void {
    this.updateSettings({ general: { subagentSounds } });
  }

  /**
   * User-level opt-in for gating agent turns on MCP readiness. Deliberately
   * not surfaced in the /settings UI; set via settings.json only. Per-session
   * initialize_session `blockOnMcpLoad` takes precedence.
   */
  public getBlockOnMcpLoad(): boolean {
    return this.settings.general?.blockOnMcpLoad ?? false;
  }

  // Off unless set: commits are the user's, not Factory's bot's.
  public getIncludeCoAuthoredByDroid(): boolean {
    return this.settings.general?.includeCoAuthoredByDroid ?? false;
  }

  public setIncludeCoAuthoredByDroid(includeCoAuthoredByDroid: boolean): void {
    this.updateSettings({ general: { includeCoAuthoredByDroid } });
  }

  public getKeepSystemAwakeDuringMissions(): boolean {
    return this.settings.general?.keepSystemAwakeDuringMissions ?? true;
  }

  /** Preferred cloud computer name for remote subagent execution (Task machine_name). */
  public getPreferredComputer(): string | undefined {
    return this.settings.general?.preferredComputer;
  }

  public setPreferredComputer(preferredComputer: string): void {
    this.updateSettings({ general: { preferredComputer } });
  }

  // ---------------------------------------------------------------------------
  // Spec Save Settings
  // ---------------------------------------------------------------------------
  public getSpecSaveEnabled(): boolean {
    // Always return true - spec saving is now mandatory
    return true;
  }

  public setSpecSaveEnabled(_specSaveEnabled: boolean): void {
    // Deprecated - spec saving is always enabled
    // Keep for backward compatibility but don't actually change the setting
    logWarn(
      '[Settings] specSaveEnabled is deprecated - spec saving is now always enabled'
    );
  }

  public getSpecSaveDir(): string {
    return this.settings.general?.specSaveDir ?? getDefaultSpecSaveDir();
  }

  /** Undefined removes the setting, so specs go to the default folder. */
  public setSpecSaveDir(specSaveDir: string | undefined): void {
    this.updateSettings({ general: { specSaveDir } });
  }

  public getWorktreeDirectory(): string | undefined {
    return this.settings.general?.worktreeDirectory;
  }

  // ---------------------------------------------------------------------------
  // Spec Mode Model Settings
  // ---------------------------------------------------------------------------
  public getSpecModeModel(
    record?: (fact: SettingsProvenanceFact) => void
  ): string {
    // If no spec mode model is configured, fall back to the main model
    const specModeModel =
      this.settings.general?.sessionDefaultSettings?.specModeModel;
    if (!specModeModel) {
      return this.getModel();
    }

    record?.(this.modelDefaultFact('specModeModel', specModeModel));
    let specModel = this.resolveLatestModelAliasForRead(specModeModel);
    if (specModel !== specModeModel)
      record?.(change('specModeModel', specModeModel, specModel, Reason.Alias));

    // Migration: Convert old format custom model IDs to new format
    if (isCustomModelID(specModel)) {
      const canonicalModel = this.resolveCanonicalCustomModelId(specModel);
      if (canonicalModel !== specModel) {
        logInfo(
          '[Settings] Migrating spec mode custom model ID to canonical format',
          {
            oldId: specModel,
            newId: canonicalModel,
          }
        );

        record?.(
          change('specModeModel', specModel, canonicalModel, Reason.Alias)
        );
        specModel = canonicalModel;
        this.updateSettings({
          general: { sessionDefaultSettings: { specModeModel: specModel } },
        });
      }
    }

    const access = this.validateModelAccess(specModel);
    if (!access.allowed) {
      const fallback = this.getFirstAllowedModel();
      if (fallback) {
        record?.(
          change('specModeModel', specModel, fallback, Reason.PolicyDenied)
        );
        return fallback;
      }
    }

    return specModel;
  }

  public setSpecModeModel(
    model: string,
    options: SettingsModelChangeOptions
  ): void {
    this.setDefaultModel('specModeModel', model, options);
  }

  public getSpecModeReasoningEffort(
    record?: (fact: SettingsProvenanceFact) => void
  ): ReasoningEffort {
    const effort =
      this.settings.general?.sessionDefaultSettings?.specModeReasoningEffort ||
      (this.hasSpecModeModel()
        ? this.getTuiModelConfig(this.getSpecModeModel()).defaultReasoningEffort
        : this.getReasoningEffort());
    record?.(this.modelDefaultFact('specModeReasoningEffort', effort));
    return effort;
  }

  public setSpecModeReasoningEffort(
    effort: ReasoningEffort,
    { origin }: SettingsModelChangeOptions
  ): void {
    const specModel = this.getSpecModeModel();
    const clamped = clampReasoningEffortForConfig(
      this.getTuiModelConfig(specModel),
      effort
    );
    this.updateModelDefaults({ specModeReasoningEffort: clamped }, origin, {
      specModeReasoningEffort: effort,
    });
  }

  public clearSpecModeModel({
    origin,
  }: {
    origin: SettingsModelChangeOrigin;
  }): void {
    this.updateModelDefaults(
      { specModeModel: undefined, specModeReasoningEffort: undefined },
      origin,
      { specModeModel: null, specModeReasoningEffort: null }
    );
  }

  public hasSpecModeModel(): boolean {
    return (
      this.settings.general?.sessionDefaultSettings?.specModeModel !== undefined
    );
  }

  public cycleSpecModeReasoningEffort(): ReasoningEffort {
    const specModel = this.getSpecModeModel();
    const currentEffort = this.getSpecModeReasoningEffort();
    const nextEffort = calculateNextReasoningEffortForConfig(
      this.getTuiModelConfig(specModel),
      currentEffort
    );

    this.updateModelDefaults(
      { specModeReasoningEffort: nextEffort },
      SettingsModelChangeOrigin.EffortCycle
    );
    return nextEffort;
  }

  // ---------------------------------------------------------------------------
  // Command Allowlist/Denylist
  // ---------------------------------------------------------------------------
  public getCommandAllowlist(): string[] {
    return this.settings.general?.commandAllowlist || DEFAULT_COMMAND_ALLOWLIST;
  }

  public getCommandDenylist(): string[] {
    return this.settings.general?.commandDenylist || DEFAULT_COMMAND_DENYLIST;
  }

  /**
   * Blocked commands can never run and can never be approved (a hard denylist),
   * unlike denylisted commands which can still be approved manually.
   */
  public getCommandBlocklist(): string[] {
    return this.settings.general?.commandBlocklist || DEFAULT_COMMAND_BLOCKLIST;
  }

  public setCommandAllowlist(allowlist: string[]): void {
    this.updateSettings({ general: { commandAllowlist: allowlist } });
  }

  public setCommandDenylist(denylist: string[]): void {
    this.updateSettings({ general: { commandDenylist: denylist } });
  }

  /** Persist the hard-denylist of commands that can never run or be approved. */
  public setCommandBlocklist(blocklist: string[]): void {
    this.updateSettings({ general: { commandBlocklist: blocklist } });
  }

  public getCommandPolicySettings(): CommandPolicySettings {
    return {
      revision: this.settingsRevision,
      permissionRuleSources: this.permissionRuleSources,
      legacyLists: {
        allowlist: this.getCommandAllowlist(),
        denylist: this.getCommandDenylist(),
        blocklist: this.getCommandBlocklist(),
      },
    };
  }

  // Get the path to the settings file for external opening
  public getSettingsFilePath(): string {
    return path.normalize(getSettingsFilePath());
  }

  // ---------------------------------------------------------------------------
  // Droid Shield
  // ---------------------------------------------------------------------------
  public getEnableDroidShield(): boolean {
    return this.settings.general?.enableDroidShield ?? true;
  }

  public setEnableDroidShield(enableDroidShield: boolean): void {
    this.updateSettings({ general: { enableDroidShield } });
  }

  // ---------------------------------------------------------------------------
  // Auto Model guidance (org-only managed setting)
  // ---------------------------------------------------------------------------
  // Sourced from this.orgSettings, not the merged this.settings, so
  // user/project/folder configs can't silently shadow what the admin set in
  // Enterprise Controls.
  public getFactoryRouterGuidance(): string | undefined {
    const orgValue = this.orgSettings.general?.factoryRouterGuidance;
    const mergedValue = this.settings.general?.factoryRouterGuidance;
    if (
      typeof mergedValue === 'string' &&
      mergedValue.trim().length > 0 &&
      mergedValue !== orgValue
    ) {
      logWarnOnce(
        'factory-router-guidance-non-org',
        '[SettingsService] factoryRouterGuidance set at a non-org settings level is ignored; only org-managed values flow into Auto Model decisions.'
      );
    }
    if (typeof orgValue !== 'string') return undefined;
    const trimmed = orgValue.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  public getFactoryRouterRules(): FactoryRouterRule[] | undefined {
    const orgValue = this.orgSettings.general?.factoryRouterRules;
    const mergedValue = this.settings.general?.factoryRouterRules;
    const mergedRules = Array.isArray(mergedValue)
      ? normalizeFactoryRouterRules(mergedValue)
      : undefined;
    if (
      mergedRules &&
      JSON.stringify(mergedValue) !== JSON.stringify(orgValue)
    ) {
      logWarnOnce(
        'factory-router-rules-non-org',
        '[SettingsService] factoryRouterRules set at a non-org settings level is ignored; only org-managed values flow into Auto Model decisions.'
      );
    }
    if (!Array.isArray(orgValue)) return undefined;
    return normalizeFactoryRouterRules(orgValue);
  }

  /**
   * The organization's Auto Model candidate overrides, for
   * `resolveAutoModelCandidates`. `undefined` before rollout, so routing
   * keeps Factory's pool even for an organization that already saved entries.
   */
  public getAutoModelCandidateOverrides(): FactoryRouterCandidates | undefined {
    if (!getFlag(FactoryFeatureFlags.FactoryRouterPickVisibility)) {
      return undefined;
    }
    const orgValue = this.orgSettings.general?.factoryRouterCandidates;
    const mergedValue = this.settings.general?.factoryRouterCandidates;
    if (
      mergedValue !== undefined &&
      JSON.stringify(mergedValue) !== JSON.stringify(orgValue)
    ) {
      logWarnOnce(
        'factory-router-candidates-non-org',
        '[SettingsService] factoryRouterCandidates set at a non-org settings level is ignored; only org-managed values flow into Auto Model decisions.'
      );
    }
    return orgValue;
  }

  // ---------------------------------------------------------------------------
  // Hooks Management
  // ---------------------------------------------------------------------------
  public getHooksDisabled(): boolean {
    return this.settings.hooks?.hooksDisabled ?? false;
  }

  public setHooksDisabled(hooksDisabled: boolean): void {
    this.updateSettings({ hooks: { hooksDisabled } });
  }

  public addHook(
    hookType: keyof HooksSettings,
    matcher: string,
    command: string,
    timeout?: number,
    commandRegex?: string,
    replaceWhere?: (existingCommand: string) => boolean
  ): void {
    const currentHooks = this.settings.hooks ?? {};
    const hookConfigs = [...(currentHooks[hookType] || [])];
    const newHook = {
      type: 'command' as const,
      command,
      ...(timeout && { timeout }),
    };

    // Find existing config with this matcher AND commandRegex
    // Both matcher and commandRegex must match to be considered the same config
    const existingConfigIndex = hookConfigs.findIndex(
      (config: HookConfig) =>
        config.matcher === matcher && config.commandRegex === commandRegex
    );

    if (existingConfigIndex >= 0) {
      const existingHooks = hookConfigs[existingConfigIndex].hooks;
      const filteredHooks = replaceWhere
        ? existingHooks.filter((h) => !replaceWhere(h.command))
        : existingHooks;
      hookConfigs[existingConfigIndex] = {
        ...hookConfigs[existingConfigIndex],
        hooks: [...filteredHooks, newHook],
      };
    } else {
      hookConfigs.push({
        matcher,
        ...(commandRegex && { commandRegex }),
        hooks: [newHook],
      });
    }

    this.updateSettings({ hooks: { [hookType]: hookConfigs } });
  }

  public removeHook(
    hookType: keyof HooksSettings,
    matcher: string,
    commandIndex: number
  ): void {
    const currentHooks = this.settings.hooks ?? {};
    const hookConfigs = [...(currentHooks[hookType] || [])];

    const configIndex = hookConfigs.findIndex(
      (config: HookConfig) => config.matcher === matcher
    );

    if (configIndex >= 0) {
      const updatedHooks = [...hookConfigs[configIndex].hooks];
      updatedHooks.splice(commandIndex, 1);

      // Remove the config if no hooks left
      if (updatedHooks.length === 0) {
        hookConfigs.splice(configIndex, 1);
      } else {
        hookConfigs[configIndex] = {
          ...hookConfigs[configIndex],
          hooks: updatedHooks,
        };
      }

      this.updateSettings({ hooks: { [hookType]: hookConfigs } });
    }
  }

  public getHooksForType(hookType: keyof HooksSettings): HookConfig[] {
    return (this.settings.hooks?.[hookType] as HookConfig[] | undefined) || [];
  }

  // ---------------------------------------------------------------------------
  // Show Hook Output
  // ---------------------------------------------------------------------------
  public getShowHookOutput(): boolean {
    return this.settings.hooks?.showHookOutput ?? true;
  }

  public setShowHookOutput(showHookOutput: boolean): void {
    this.updateSettings({ hooks: { showHookOutput } });
  }

  // ---------------------------------------------------------------------------
  // Todo Display Mode
  // ---------------------------------------------------------------------------
  public getTodoDisplayMode(): TodoDisplayMode {
    return TodoDisplayMode.Pinned;
  }

  public setTodoDisplayMode(_todoDisplayMode: TodoDisplayMode): void {}

  // ---------------------------------------------------------------------------
  // Tool Result Display
  // ---------------------------------------------------------------------------
  public getToolResultDisplay(): ToolResultDisplay {
    return (
      (this.settings.general?.toolResultDisplay as ToolResultDisplay) ??
      ToolResultDisplay.Expanded
    );
  }

  public setToolResultDisplay(toolResultDisplay: ToolResultDisplay): void {
    this.updateSettings({ general: { toolResultDisplay } });
  }

  // ---------------------------------------------------------------------------
  // Output Style
  // ---------------------------------------------------------------------------
  public getOutputStyle(): OutputStyleId {
    return this.settings.general?.outputStyle ?? OutputStyle.Default;
  }

  public async setOutputStyle(outputStyle: OutputStyleId): Promise<void> {
    this.overlayUserLevelGeneral({ outputStyle });
    const previousSettings = this.settings;
    this.settings = {
      ...previousSettings,
      general: { ...previousSettings.general, outputStyle },
    };
    this.notifyEffectiveSettingsListeners(previousSettings);
    await this.persistSettings({ general: { outputStyle } });
  }

  public getOutputStyleCatalog(): AttributedOutputStyle[] {
    return buildOutputStyleCatalog(this.settingsHierarchy);
  }

  // ---------------------------------------------------------------------------
  // Logo Animation Settings
  // ---------------------------------------------------------------------------
  public getLogoAnimation(): LogoAnimationMode {
    return resolveLogoAnimation(this.settings);
  }

  public setLogoAnimation(mode: LogoAnimationMode): void {
    this.updateSettings({ general: { logoAnimation: mode } });
  }

  public shouldShowLogoAnimation(): boolean {
    const mode = this.getLogoAnimation();
    return mode === LogoAnimationMode.Once || mode === LogoAnimationMode.Always;
  }

  public markLogoAnimationShown(): void {
    const mode = this.getLogoAnimation();
    // Auto-toggle from ONCE to OFF after animation is shown
    if (mode === LogoAnimationMode.Once) {
      this.setLogoAnimation(LogoAnimationMode.Off);
    }
  }

  // ---------------------------------------------------------------------------
  // Hide Changelog
  // ---------------------------------------------------------------------------
  public getHideChangelog(): boolean {
    return this.settings.general?.hideChangelog ?? true;
  }

  public setHideChangelog(hideChangelog: boolean): void {
    this.updateSettings({ general: { hideChangelog } });
  }

  // ---------------------------------------------------------------------------
  // Nerd Font
  // ---------------------------------------------------------------------------
  public getNerdFont(): boolean {
    return this.settings.general?.nerdFont ?? false;
  }

  public setNerdFont(nerdFont: boolean): void {
    this.updateSettings({ general: { nerdFont } });
  }

  // ---------------------------------------------------------------------------
  // Vim Mode
  // ---------------------------------------------------------------------------
  public getVimMode(): boolean {
    return this.settings.general?.vimMode ?? false;
  }

  public setVimMode(vimMode: boolean): void {
    this.updateSettings({ general: { vimMode } });
  }

  // ---------------------------------------------------------------------------
  // Show Thinking in Main View
  // ---------------------------------------------------------------------------
  public getShowThinkingInMainView(): boolean {
    return this.settings.general?.showThinkingInMainView ?? false;
  }

  public setShowThinkingInMainView(showThinking: boolean): void {
    this.updateSettings({ general: { showThinkingInMainView: showThinking } });
  }

  // ---------------------------------------------------------------------------
  // Stream assistant responses (progressive text/thinking rendering)
  // ---------------------------------------------------------------------------
  public getStreamAssistantResponses(): boolean {
    return (
      (this.settings.general?.streamAssistantResponses ??
        DEFAULT_GENERAL_SETTINGS.streamAssistantResponses) === true
    );
  }

  public setStreamAssistantResponses(enabled: boolean): void {
    this.updateSettings({ general: { streamAssistantResponses: enabled } });
  }

  // ---------------------------------------------------------------------------
  // One-hour Anthropic caching
  // ---------------------------------------------------------------------------
  public getEnableOneHourAnthropicCaching(): boolean {
    return this.settings.general?.enableOneHourAnthropicCaching ?? false;
  }

  public setEnableOneHourAnthropicCaching(enabled: boolean): void {
    this.updateSettings({
      general: { enableOneHourAnthropicCaching: enabled },
    });
  }

  // ---------------------------------------------------------------------------
  // IDE Auto-Connect
  // ---------------------------------------------------------------------------
  public getIdeAutoConnect(): boolean {
    return this.settings.general?.ideAutoConnect ?? false;
  }

  public setIdeAutoConnect(ideAutoConnect: boolean): void {
    this.updateSettings({ general: { ideAutoConnect } });
  }

  // ---------------------------------------------------------------------------
  // Token Usage Indicator
  // ---------------------------------------------------------------------------
  public getShowTokenUsageIndicator(): boolean {
    return this.settings.general?.showTokenUsageIndicator ?? false;
  }

  public setShowTokenUsageIndicator(showTokenUsageIndicator: boolean): void {
    this.updateSettings({ general: { showTokenUsageIndicator } });
  }

  // ---------------------------------------------------------------------------
  // Status Line
  // ---------------------------------------------------------------------------
  public getStatusLine(): StatusLineConfig | undefined {
    return this.settings.general?.statusLine;
  }

  public setStatusLine(statusLine: StatusLineConfig | undefined): void {
    this.updateSettings({ general: { statusLine } });
  }

  // ---------------------------------------------------------------------------
  // Override Terminal Colors
  // ---------------------------------------------------------------------------
  public getOverrideTerminalColors(): boolean {
    return resolveOverrideTerminalColors(this.settings);
  }

  public setOverrideTerminalColors(overrideTerminalColors: boolean): void {
    this.updateSettings({ general: { overrideTerminalColors } });
  }

  // ---------------------------------------------------------------------------
  // Org Managed Settings
  // ---------------------------------------------------------------------------

  /**
   * Get the cached org-level settings.
   * Used to check org-level deny lists and other org-managed values.
   */
  public getOrgSettings(): Settings {
    return this.orgSettings;
  }

  /**
   * Get the org-managed customer telemetry sink configuration.
   *
   * Sourced from this.orgSettings, not the merged this.settings: a
   * user/project/folder config that set `telemetry` could otherwise redirect
   * the organization's telemetry stream to an endpoint of its choosing.
   */
  public getOrgTelemetrySettings(): TelemetrySettings | undefined {
    // Checked against the hierarchy, not the merged view: org wins the merge,
    // so a lower level shadowing the same keys would be invisible there.
    const hasNonOrgTelemetry = this.settingsHierarchy.some((entry) => {
      const telemetry = entry.settings.general?.telemetry;
      if (entry.level === SettingsLevel.Org || telemetry === undefined) {
        return false;
      }
      // A user-level `enabled` is honored: it opts out of Factory telemetry.
      return (
        entry.level !== SettingsLevel.User ||
        Object.keys(telemetry).some((key) => key !== 'enabled')
      );
    });
    if (hasNonOrgTelemetry) {
      logWarnOnce(
        'telemetry-settings-non-org',
        '[SettingsService] telemetry settings below the org level are ignored, except a user-level telemetry.enabled; only org-managed values configure the telemetry sink.'
      );
    }
    return this.orgSettings.general?.telemetry;
  }

  /**
   * A clean cold org load commits without a settings-changed event, so
   * telemetry consent held for a missing org snapshot settles here.
   */
  private settleTelemetryConsentAfterOrgLoad(manager: SettingsManager): void {
    manager.waitForOrgSettingsHydration().then(
      () => {
        if (this.isCurrent()) this.refreshTelemetryConsent();
      },
      (error: unknown) => {
        logException(error, 'Failed to settle telemetry consent');
      }
    );
  }

  /**
   * Once the org policy has loaded authoritatively, its `telemetry` block
   * (`{}` when it sets none) replaces the startup read of the org level.
   * Read from the manager's authority snapshot rather than this service's
   * cached org level, which can lag a late authoritative load.
   */
  private refreshTelemetryConsent(): void {
    const manager = this.settingsManager;
    refreshFactoryTelemetryConsent(
      manager.isOrgPolicyAuthoritative()
        ? (manager.getOrgAuthoritySnapshot().orgSettings?.general?.telemetry ??
            {})
        : undefined
    );
  }

  /**
   * Get the organization's Factory tier (e.g., 'team', 'enterprise').
   * Returns null if org settings haven't been loaded yet or tier is unknown.
   */
  public getOrgTier(): FactoryTier | null {
    return this.settingsManager.getOrgTier();
  }

  /**
   * Get sandbox settings from levels above user (org, runtime, folder, project).
   * Returns the union-merged sandbox settings from all higher-priority levels.
   */
  private getHigherLevelSandboxSettings(): SandboxSettings | undefined {
    let merged: SandboxSettings | undefined;
    for (const entry of this.settingsHierarchy) {
      if (
        entry.level === SettingsLevel.User ||
        entry.level === SettingsLevel.Dynamic ||
        entry.level === SettingsLevel.BuiltIn
      ) {
        continue;
      }
      const levelSandbox = entry.settings.general?.sandbox;
      if (levelSandbox) {
        merged = merged
          ? mergeSandboxSettings(merged, levelSandbox)
          : levelSandbox;
      }
    }
    return merged;
  }

  /**
   * Get sandbox settings from user level only.
   * Used by persistAllowAlways to avoid copying higher-level entries.
   */
  public getUserSandboxSettings(): SandboxSettings | undefined {
    const userEntry = this.settingsHierarchy.find(
      (l) => l.level === SettingsLevel.User
    );
    return userEntry?.settings.general?.sandbox;
  }

  /**
   * Update user-level sandbox settings and refresh the resolved hierarchy.
   * Uses SettingsManager's serialized write path so concurrent calls are safe.
   *
   * The updater receives the fresh on-disk user sandbox settings
   * under the write lock, so entries persisted by other processes since this
   * process's snapshot are not lost. Arrays in the returned patch replace the
   * current value at that leaf.
   */
  public async updateUserSandboxSettings(
    update: (current: SandboxSettings | undefined) => SandboxSettings
  ): Promise<void> {
    const manager = this.settingsManager;
    await manager.updateLevelSettings(SettingsLevel.User, (current) => ({
      general: {
        sandbox: update(current.general?.sandbox),
      },
    }));
    // Re-read one manager commit so settings, hierarchy, policy sources, and
    // revision stay in sync.
    await this.applyRefreshedHierarchy();
  }

  /**
   * Check if a specific deny path is owned at the user level (can be removed).
   */
  public hasUserLevelMatchingDeny(
    filePath: string,
    kind: SandboxDenyListKind
  ): boolean {
    const userSandbox = this.getUserSandboxSettings();
    const entries = userSandbox?.filesystem?.[kind] ?? [];
    const resolvedFilePath = resolveSandboxPath({
      rawPath: filePath,
      cwd: getAgentWorkingDirectory(),
    });
    return entries.some((entry) =>
      isPathUnderEntry(
        resolvedFilePath,
        resolveSandboxPath({
          rawPath: entry,
          cwd: getAgentWorkingDirectory(),
        })
      )
    );
  }

  // ===========================================================================
  // MCP Settings (User Level)
  // ===========================================================================

  /**
   * Get MCP settings from user level only.
   * Used by McpPermissionService to manage persistent permissions.
   */
  public getUserMcpSettings(): McpSettings | undefined {
    const userEntry = this.settingsHierarchy.find(
      (l) => l.level === SettingsLevel.User
    );
    return userEntry?.settings.mcp;
  }

  /**
   * Update user-level MCP settings and refresh the resolved hierarchy.
   * Uses SettingsManager's serialized write path so concurrent calls are safe.
   *
   * The updater receives the fresh on-disk user MCP settings under the write
   * lock, so entries persisted by other processes since this process's
   * snapshot are not lost. Returning the exact current object skips
   * persistence.
   *
   * @param update - Produces partial MCP settings to merge with existing settings
   */
  public async updateUserMcpSettings(
    update: (
      current: McpSettings | undefined
    ) => Partial<McpSettings> | undefined
  ): Promise<void> {
    const manager = this.settingsManager;
    await manager.updateLevelSettings(SettingsLevel.User, (current) => {
      const updatedMcp = update(current.mcp);
      return updatedMcp === current.mcp ? current : { mcp: updatedMcp };
    });
    await this.applyRefreshedHierarchy();
  }

  // ===========================================================================
  // Folder Trust (User Level)
  // ===========================================================================

  /**
   * Get the trusted-folders map from user level only.
   *
   * SECURITY: intentionally NOT read from resolved settings. Project-level
   * settings.json is attacker-controlled for the folder-trust threat model,
   * and the hierarchy merge would let a repository inject its own path into
   * the resolved `general.trustedFolders`.
   */
  public getUserTrustedFolders(): TrustedFolders | undefined {
    return getUserTrustedFoldersFromHierarchy(this.settingsHierarchy);
  }

  /**
   * Merge trusted-folder entries into the user-level map and refresh the
   * hierarchy. Entries are patched per key (never replace-the-map), so a
   * stale in-memory snapshot cannot clobber entries persisted by concurrent
   * CLI processes.
   */
  public async patchUserTrustedFolders(
    patch: Record<string, TrustedFolderEntry | undefined>
  ): Promise<void> {
    const manager = this.settingsManager;
    await manager.updateLevelSettings(SettingsLevel.User, {
      general: { trustedFolders: patch },
    });
    await this.applyRefreshedHierarchy();
  }

  /**
   * Return the merged higher-level sandbox settings only if the higher level
   * participates in policy (enabled: true). Returns undefined otherwise.
   */
  private getParticipatingHigherSandbox(): SandboxSettings | undefined {
    const higher = this.getHigherLevelSandboxSettings();
    if (!higher || higher.enabled !== true) return undefined;
    return higher;
  }

  /**
   * Check if a participating higher level imposes a capability ceiling that
   * excludes the given filesystem write path.
   *
   * A participating level that omits `allowWrite` has an implicit empty ceiling.
   */
  public isWriteBlockedByHigherCeiling(targetPath: string): boolean {
    const higher = this.getParticipatingHigherSandbox();
    if (!higher) return false;
    const ceiling = higher.filesystem?.allowWrite;
    if (ceiling === undefined) return true;
    const resolvedTargetPath = resolveSandboxPath({
      rawPath: targetPath,
      cwd: getAgentWorkingDirectory(),
    });
    return !ceiling.some((entry) =>
      isPathUnderEntry(
        resolvedTargetPath,
        resolveSandboxPath({
          rawPath: entry,
          cwd: getAgentWorkingDirectory(),
        })
      )
    );
  }

  /**
   * Check if a participating higher level imposes a capability ceiling that
   * excludes the given network domain.
   *
   * A participating level that omits `allowedDomains` has an implicit empty ceiling.
   */
  public isDomainBlockedByHigherCeiling(domain: string): boolean {
    const higher = this.getParticipatingHigherSandbox();
    if (!higher) return false;
    if (
      higher.network?.deniedDomains?.some((pattern) =>
        domainMatchesPattern(domain, pattern)
      )
    ) {
      return true;
    }
    const ceiling = higher.network?.allowedDomains;
    if (ceiling === undefined) return true;
    return !ceiling.some((pattern) => domainMatchesPattern(domain, pattern));
  }

  /**
   * Check if a participating higher level imposes a capability ceiling that
   * excludes the given read path from its allowRead carve-outs.
   *
   * Returns true when the higher level participates, has a denyRead covering
   * the path, and its allowRead ceiling does not include the target path.
   * This means user-level "Allow always" would be ineffective.
   */
  public isReadBlockedByHigherCeiling(targetPath: string): boolean {
    const higher = this.getParticipatingHigherSandbox();
    if (!higher) return false;
    const resolvedTargetPath = resolveSandboxPath({
      rawPath: targetPath,
      cwd: getAgentWorkingDirectory(),
    });

    // Only relevant if the higher level actually denies this path
    const denyEntries = higher.filesystem?.denyRead ?? [];
    const isDenied = denyEntries.some((entry) =>
      isPathUnderEntry(
        resolvedTargetPath,
        resolveSandboxPath({
          rawPath: entry,
          cwd: getAgentWorkingDirectory(),
        })
      )
    );
    if (!isDenied) return false;

    // Check if the higher level's allowRead ceiling includes this path
    const ceiling = higher.filesystem?.allowRead;
    if (ceiling === undefined) return true; // omitted = empty ceiling
    return !ceiling.some((entry) =>
      isPathUnderEntry(
        resolvedTargetPath,
        resolveSandboxPath({
          rawPath: entry,
          cwd: getAgentWorkingDirectory(),
        })
      )
    );
  }

  /**
   * Check if a deny entry for the given path originates from a participating
   * higher level. Non-participating levels' deny entries do not count as
   * higher-level policy under Section 9.4.
   */
  public isDenyFromParticipatingHigherLevel(
    filePath: string,
    kind: SandboxDenyListKind
  ): boolean {
    const higher = this.getParticipatingHigherSandbox();
    if (!higher) return false;
    const entries = higher.filesystem?.[kind] ?? [];
    const resolvedFilePath = resolveSandboxPath({
      rawPath: filePath,
      cwd: getAgentWorkingDirectory(),
    });
    return entries.some((entry) =>
      isPathUnderEntry(
        resolvedFilePath,
        resolveSandboxPath({
          rawPath: entry,
          cwd: getAgentWorkingDirectory(),
        })
      )
    );
  }

  /**
   * Check if a general setting is managed by the organization.
   * When a setting is org-managed, it should be displayed as disabled in the UI.
   *
   * @param settingKey - The key of the setting in general settings (e.g., 'cloudSessionSync')
   * @returns true if the setting is set at the org level
   */
  public isSettingOrgManaged(settingKey: string): boolean {
    const orgGeneral = this.orgSettings.general;
    if (!orgGeneral) return false;
    return (orgGeneral as Record<string, unknown>)[settingKey] !== undefined;
  }

  /**
   * Get all org-managed setting keys.
   * @returns Array of setting keys that are managed by the organization
   */
  public getOrgManagedSettingKeys(): string[] {
    const orgGeneral = this.orgSettings.general;
    if (!orgGeneral) return [];
    return Object.keys(orgGeneral);
  }

  /**
   * Determine which hierarchy level provides the effective value for a general setting key.
   * Walks the cached hierarchy in precedence order; the first level that defines the key wins.
   * If the winning level is org/folder/project (above user), the setting is disabled in the UI.
   */
  public getSettingManagementInfo(settingKey: string): SettingManagementInfo {
    for (const entry of this.getRecognizedModelHierarchy()) {
      if (
        entry.level === SettingsLevel.Dynamic ||
        entry.level === SettingsLevel.BuiltIn
      ) {
        continue;
      }

      const general = entry.settings.general;
      if (!general) continue;
      const value = (general as Record<string, unknown>)[settingKey];
      if (value === undefined) continue;

      switch (entry.level) {
        case SettingsLevel.Org:
          return { disabled: true, reason: 'org' };
        case SettingsLevel.Runtime:
          return { disabled: true, reason: 'runtime' };
        case SettingsLevel.Folder:
          return {
            disabled: true,
            reason: 'folder',
            folderPath: entry.folderPath,
          };
        case SettingsLevel.Project:
          return { disabled: true, reason: 'project' };
        default:
          return { disabled: false, reason: null };
      }
    }
    return { disabled: false, reason: null };
  }

  /**
   * The cached hierarchy with unrecognized model ids removed, as the settings
   * resolver sees it, so attribution names the level whose model runs.
   */
  private getRecognizedModelHierarchy(): readonly SettingsAttributionLevel[] {
    if (this.recognizedModelHierarchy?.source !== this.settingsHierarchy) {
      this.recognizedModelHierarchy = {
        source: this.settingsHierarchy,
        levels: dropUnrecognizedModelIds(this.settingsHierarchy),
      };
    }
    return this.recognizedModelHierarchy.levels;
  }

  private getSessionDefaultSettingWinningEntry(
    settingKey: keyof SessionDefaultSettings
  ): SettingsAttributionLevel | null {
    return this.getSoftDefaultWinningEntry(
      (general) => general.sessionDefaultSettings?.[settingKey]
    );
  }

  /**
   * Winning level for a soft-default setting, where the org value is a
   * default rather than a lock: Runtime > Folder > Project > User > Org.
   */
  private getSoftDefaultWinningEntry(
    getValue: (general: GeneralSettings) => unknown
  ): SettingsAttributionLevel | null {
    const getPrecedence = (level: SettingsLevel): number => {
      switch (level) {
        case SettingsLevel.Runtime:
          return 0;
        case SettingsLevel.Folder:
          return 1;
        case SettingsLevel.Project:
          return 2;
        case SettingsLevel.User:
          return 3;
        case SettingsLevel.Org:
          return 4;
        case SettingsLevel.Dynamic:
          return 5;
        case SettingsLevel.BuiltIn:
          return 6;
        default:
          return Number.MAX_SAFE_INTEGER;
      }
    };

    let winningEntry: SettingsAttributionLevel | null = null;
    let winningPrecedence = Number.MAX_SAFE_INTEGER;

    for (const entry of this.getRecognizedModelHierarchy()) {
      const general = entry.settings.general;
      if (!general) continue;

      if (getValue(general) === undefined) continue;

      const precedence = getPrecedence(entry.level);
      if (precedence < winningPrecedence) {
        winningEntry = entry;
        winningPrecedence = precedence;
      }
    }

    return winningEntry;
  }

  /**
   * Determine which hierarchy level provides the effective value for a session default setting key.
   * Similar to getSettingManagementInfo but looks inside general.sessionDefaultSettings.
   */
  public getSessionDefaultSettingManagementInfo(
    settingKey: keyof SessionDefaultSettings
  ): SettingManagementInfo {
    return this.toSoftDefaultManagementInfo(
      this.getSessionDefaultSettingWinningEntry(settingKey)
    );
  }

  /**
   * Management info for the `generate_image` model pick. The org value is a
   * default the user may override, so it annotates the row without locking
   * it; project/folder/runtime values lock it like any other setting.
   */
  public getImageGenerationModelManagementInfo(): SettingManagementInfo {
    return this.toSoftDefaultManagementInfo(
      this.getImageGenerationModelWinningEntry()
    );
  }

  /**
   * Values the org policy no longer admits are skipped, matching the
   * settings resolver, so attribution names the level whose model runs.
   */
  private getImageGenerationModelWinningEntry(): SettingsAttributionLevel | null {
    const availableIds = this.getAvailableImageGenerationModelIds();
    return this.getSoftDefaultWinningEntry((general) =>
      availableIds.find((modelId) => modelId === general.imageGenerationModel)
    );
  }

  private toSoftDefaultManagementInfo(
    winningEntry: SettingsAttributionLevel | null
  ): SettingManagementInfo {
    if (!winningEntry) {
      return { disabled: false, reason: null };
    }

    switch (winningEntry.level) {
      case SettingsLevel.Org:
        return { disabled: false, reason: 'org' };
      case SettingsLevel.Runtime:
        return { disabled: true, reason: 'runtime' };
      case SettingsLevel.Folder:
        return {
          disabled: true,
          reason: 'folder',
          folderPath: winningEntry.folderPath,
        };
      case SettingsLevel.Project:
        return { disabled: true, reason: 'project' };
      default:
        return { disabled: false, reason: null };
    }
  }

  /**
   * Determine which hierarchy level provides the effective value for a subagent Task setting key.
   * Similar to getSessionDefaultSettingManagementInfo but looks inside general.subagentModelSettings.
   */
  public getSubagentModelSettingManagementInfo(
    settingKey: SubagentSettingKey
  ): SettingManagementInfo {
    for (const entry of this.getRecognizedModelHierarchy()) {
      if (
        entry.level === SettingsLevel.Dynamic ||
        entry.level === SettingsLevel.BuiltIn
      ) {
        continue;
      }

      const subagentModelSettings =
        entry.settings.general?.subagentModelSettings;
      if (!subagentModelSettings) continue;
      const value = (subagentModelSettings as Record<string, unknown>)[
        settingKey
      ];
      if (value === undefined) continue;

      switch (entry.level) {
        case SettingsLevel.Org:
          return { disabled: true, reason: 'org' };
        case SettingsLevel.Runtime:
          return { disabled: true, reason: 'runtime' };
        case SettingsLevel.Folder:
          return {
            disabled: true,
            reason: 'folder',
            folderPath: entry.folderPath,
          };
        case SettingsLevel.Project:
          return { disabled: true, reason: 'project' };
        default:
          return { disabled: false, reason: null };
      }
    }

    return { disabled: false, reason: null };
  }

  // ---------------------------------------------------------------------------
  // Mission Onboarding
  // ---------------------------------------------------------------------------
  public getHasSeenMissionOnboarding(): boolean {
    return this.settings.general?.hasSeenMissionOnboarding ?? false;
  }

  public setHasSeenMissionOnboarding(seen: boolean): void {
    this.updateSettings({ general: { hasSeenMissionOnboarding: seen } });
  }

  public getReauthBannerShownTui(): boolean {
    return this.settings.general?.reauthBannerShownTui ?? false;
  }

  public setReauthBannerShownTui(shown: boolean): void {
    this.updateSettings({ general: { reauthBannerShownTui: shown } });
  }

  // ---------------------------------------------------------------------------
  // Compaction Token Limit
  // ---------------------------------------------------------------------------
  public getDefaultCompactionTokenLimit(): number {
    return (
      this.settings.general?.compactionTokenLimit ??
      DEFAULT_COMPACTION_TOKEN_LIMIT
    );
  }

  public setDefaultCompactionTokenLimit(limit: number): void {
    this.updateSettings({ general: { compactionTokenLimit: limit } });
  }

  public getDefaultCompactionThresholdCheckEnabled(): boolean {
    return this.settings.general?.compactionThresholdCheckEnabled ?? true;
  }

  public setDefaultCompactionThresholdCheckEnabled(enabled: boolean): void {
    this.updateSettings({
      general: { compactionThresholdCheckEnabled: enabled },
    });
  }

  private resolveModelInputWindow(
    modelId: string,
    inferenceRegion: InferenceRegion,
    reasoningEffort?: ReasoningEffort
  ): ModelInputWindow | undefined {
    return resolveModelInputWindow({
      modelId,
      customModel:
        findCustomModel(modelId, this.getCustomModels()) ?? undefined,
      reasoningEffort:
        reasoningEffort ?? this.getReasoningEffort() ?? ReasoningEffort.Off,
      inferenceRegion,
    });
  }

  /**
   * The window to size a request that must succeed in one shot (the
   * compaction summarizer). Unlike the compaction limit this ignores the
   * user's threshold. Unknown models retain the historical 250K assumed
   * window, or a larger user threshold, so a deliberately low soft threshold
   * is not mistaken for a hard provider ceiling.
   */
  public getModelInputWindow({
    modelId,
    inferenceRegion = getCachedInferenceRegion(),
    reasoningEffort,
  }: {
    modelId: string;
    inferenceRegion?: InferenceRegion;
    reasoningEffort?: ReasoningEffort;
  }): ModelInputWindow {
    return (
      this.resolveModelInputWindow(
        modelId,
        inferenceRegion,
        reasoningEffort
      ) ?? {
        maxInputTokens: Math.max(
          250_000,
          this.getCompactionTokenLimitForModel(modelId, inferenceRegion)
        ),
      }
    );
  }

  public getCompactionTokenLimitForModel(
    modelId: string,
    inferenceRegion: InferenceRegion = getCachedInferenceRegion()
  ): number {
    const resolved = resolveModelId(modelId);
    // Routers fall through to the global default; pass session.getModel() for the routed concrete.
    const window = this.resolveModelInputWindow(modelId, inferenceRegion);
    const modelMax = window?.maxInputTokens ?? Infinity;
    const modelDefault = window?.defaultCompactionLimit;

    // A Missions 2.0 orchestrator runs on the budget in the user's mission
    // defaults, whatever its model; the limits below are for other sessions.
    const orchestratorLimit = getMissionOrchestratorCompactionTokenLimit(
      this.settings.general?.orchestratorCompactionTokenLimit
    );
    if (orchestratorLimit !== undefined) {
      return Math.min(orchestratorLimit, modelMax);
    }

    // Per-model override wins over everything (capped at the provider's
    // absolute max input tokens). Match the stored key robustly:
    //   1. direct match against the requested modelId
    //   2. direct match against the resolved canonical ModelID
    //   3. scan all stored keys and match any whose resolved ModelID equals ours
    // Step (3) handles cases where the override was written under a model
    // alias (e.g. "gemini-3-pro-preview" ↔ "gemini-3.1-pro-preview") or where
    // the caller passes a non-canonical id.
    const perModel = this.settings.general?.compactionTokenLimitPerModel;
    let perModelOverride: number | undefined;
    if (perModel) {
      if (perModel[modelId] !== undefined) {
        perModelOverride = perModel[modelId];
      } else if (resolved !== undefined && perModel[resolved] !== undefined) {
        perModelOverride = perModel[resolved];
      } else if (resolved !== undefined) {
        for (const [key, value] of Object.entries(perModel)) {
          if (resolveModelId(key) === resolved) {
            perModelOverride = value;
            break;
          }
        }
      }
    }
    if (perModelOverride !== undefined) {
      return Math.min(perModelOverride, modelMax);
    }

    // User's explicit global default takes precedence over the model's
    // baked-in defaultCompactionLimit. Only fall back to the model default
    // (or the hardcoded fallback) when the user hasn't configured one.
    const userExplicit = this.settings.general?.compactionTokenLimit;
    const effectiveDefault =
      userExplicit ?? modelDefault ?? DEFAULT_COMPACTION_TOKEN_LIMIT;
    return Math.min(effectiveDefault, modelMax);
  }

  public getCompactionTokenLimitPerModel(): Record<string, number> | undefined {
    return this.settings.general?.compactionTokenLimitPerModel;
  }

  public setCompactionTokenLimitForModel(modelId: string, limit: number): void {
    // Normalize the key to the canonical ModelID so reads via aliases find
    // the override. If the caller passed an id we can't resolve (e.g. a
    // custom model id) just store it verbatim.
    const key = resolveModelId(modelId) ?? modelId;
    const existing = this.getCompactionTokenLimitPerModel() ?? {};

    // If an entry already exists under a non-canonical alias for the same
    // model, drop it so we don't end up with duplicates.
    const cleaned: Record<string, number> = {};
    for (const [k, v] of Object.entries(existing)) {
      if (resolveModelId(k) === key && k !== key) continue;
      cleaned[k] = v;
    }

    this.updateSettings({
      general: {
        compactionTokenLimitPerModel: { ...cleaned, [key]: limit },
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Compaction Model
  // ---------------------------------------------------------------------------
  public resolveCompactionModelForUse(model: string): {
    model: string;
    valid: boolean;
    reason?: string;
  } {
    if (model === CURRENT_COMPACTION_MODEL) {
      return { model, valid: true };
    }

    if (isLatestModelAlias(model)) {
      const pinned = this.pinLatestModelAlias(model);
      return pinned
        ? { model: pinned, valid: true }
        : {
            model: CURRENT_COMPACTION_MODEL,
            valid: false,
            reason: 'Compaction model alias matches no available model',
          };
    }

    const resolvedModel = this.resolveCanonicalCustomModelId(model);

    if (isRouterModel(resolvedModel)) {
      return {
        model: CURRENT_COMPACTION_MODEL,
        valid: false,
        reason: 'Auto Model must be selected via current-model',
      };
    }

    if (isCustomModelID(resolvedModel)) {
      const customModel = findCustomModel(resolvedModel, this.customModels);
      if (!customModel) {
        return {
          model: CURRENT_COMPACTION_MODEL,
          valid: false,
          reason: 'Custom compaction model is not configured',
        };
      }
    } else if (this.getTuiModelConfig(resolvedModel).isUnknownFallback) {
      return {
        model: CURRENT_COMPACTION_MODEL,
        valid: false,
        reason: 'Compaction model is not in the model registry',
      };
    }

    const validation = this.validateModelAccess(resolvedModel);
    if (!validation.allowed) {
      return {
        model: CURRENT_COMPACTION_MODEL,
        valid: false,
        reason: validation.reason ?? 'Model not allowed by organization policy',
      };
    }

    return { model: resolvedModel, valid: true };
  }

  public getCompactionModel(): string {
    const storedModel =
      this.settings.general?.compactionModel ?? CURRENT_COMPACTION_MODEL;
    const resolved = this.resolveCompactionModelForUse(storedModel);
    if (resolved.valid) {
      // A latest alias is resolved per read and never rewritten, so it keeps
      // following new releases.
      if (resolved.model !== storedModel && !isLatestModelAlias(storedModel)) {
        this.updateSettings({ general: { compactionModel: resolved.model } });
      }
      return resolved.model;
    }
    // Not persisted: the stored value may come from org settings, and
    // policy can allow it again later.
    logWarn('[Settings] Compaction model unavailable, using current-model', {
      previousModelId: storedModel,
      reason: resolved.reason,
    });
    return CURRENT_COMPACTION_MODEL;
  }

  public setCompactionModel(model: string): void {
    const resolved = this.resolveCompactionModelForUse(model);
    if (!resolved.valid) {
      throw new MetaError(
        resolved.reason ?? 'Model not allowed by organization policy',
        {
          modelId: model,
        }
      );
    }

    this.updateSettings({
      general: {
        compactionModel: isLatestModelAlias(model) ? model : resolved.model,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Model Fallbacks
  // ---------------------------------------------------------------------------

  /**
   * Map of a droid's configured model ID to the fallback model ID. Used when
   * an org blocks (or serves via a different ID) the model a droid is tied to.
   */
  public getModelFallbacks(): Record<string, string> {
    return this.settings.general?.modelFallbacks ?? {};
  }

  /**
   * Resolve the effective model for a droid. A configured fallback is returned
   * when `model` is not currently allowed (e.g. blocked by org policy or
   * otherwise unavailable); an allowed model — and `inherit`/undefined — is
   * returned unchanged. When no fallback is configured the original model is
   * returned so the caller can decide how to handle it.
   * `isAllowed` is injected so this stays decoupled from the model-availability
   * layer (which itself reads settings).
   */
  public resolveModelWithFallback(
    model: DroidModel | undefined,
    isAllowed: (modelId: DroidModel) => boolean
  ): DroidModel | undefined {
    if (!model || model === 'inherit') return model;
    if (isAllowed(model)) return model;
    const fallback = this.getModelFallbacks()[model] as DroidModel | undefined;
    return fallback ?? model;
  }

  /**
   * Persist a fallback model for invalid models (ex unknown or blocked by org settings)
   */
  public async setModelFallback(
    fromModelId: string,
    toModelId: string,
    scope: SettingsLevel = SettingsLevel.User
  ): Promise<void> {
    const manager = this.settingsManager;
    const levelSettings = await manager.getLevelSettings(scope);
    const existing = levelSettings.general?.modelFallbacks ?? {};
    const next = { ...existing, [fromModelId]: toModelId };
    await manager.updateLevelSettings(scope, {
      general: { modelFallbacks: next },
    });
    // Reflect the new entry in the in-memory merged view so immediate
    // reads via getModelFallbacks() / resolveModelWithFallback() are consistent.
    const previousSettings = this.settings;
    const previousGeneral = previousSettings.general;
    if (previousGeneral) {
      this.settings = {
        ...previousSettings,
        general: {
          ...previousGeneral,
          modelFallbacks: {
            ...previousGeneral.modelFallbacks,
            [fromModelId]: toModelId,
          },
        },
      };
      this.notifyEffectiveSettingsListeners(previousSettings);
    }
  }

  // ---------------------------------------------------------------------------
  // Legacy Model Overrides
  // ---------------------------------------------------------------------------

  /**
   * Model IDs the user has explicitly chosen to keep using after seeing the
   * legacy-model warning. Suppresses that warning for exactly these models.
   *
   * User-level only (like getUserSandboxSettings/getUserMcpSettings): this.settings
   * merges folder/project settings ahead of user settings and union-merges
   * arrays, so reading it here would let a repo's settings.json silently
   * suppress the warning for everyone who opens it, without any explicit
   * choice from the user at the keyboard.
   */
  public getLegacyModelOverrides(): string[] {
    return dedupeModelIds(
      this.getUserGeneralSettings()?.legacyModelOverrides ?? []
    );
  }

  public hasLegacyModelOverride(modelId: string): boolean {
    return this.getLegacyModelOverrides().includes(modelId);
  }

  public getLegacyModelUpgradeCatalog(): LegacyModelUpgradeCatalog {
    return getLegacyModelUpgradeCatalogForSettings(this.settings);
  }

  /**
   * Whether the org policy behind the cached settings is authoritative. The
   * automatic legacy-model upgrade only runs then, so a provisional policy
   * cannot move anyone onto a replacement the enterprise blocks. The manager
   * turns authoritative before a late policy reaches this service's cached
   * hierarchy and model policy, so the cache must also have been resolved
   * under the manager's current org-authority version.
   */
  public isOrgPolicyAuthoritative(): boolean {
    return (
      this.settingsManager.isOrgPolicyAuthoritative() &&
      this.resolvedOrgAuthorityVersion ===
        this.settingsManager.getOrgAuthoritySnapshot().version
    );
  }

  /**
   * Decides whether selecting `modelId` needs the legacy-model warning
   * before committing, so callers (the model-selector UI) don't read
   * `.legacy`/`hasLegacyModelOverride` inline themselves. Delegates the
   * actual branching to the shared `resolveLegacyModelSelection` core in
   * `@factory/utils/llm`, reused as-is by the desktop daemon's
   * session-defaults settings RPC so both surfaces warn identically for the
   * same model under the same override/current-model conditions.
   *
   * `isModelAvailable` is injected because that availability depends on
   * the caller's render context (feature flags, `modelPolicy`, mission-tab
   * exclusions).
   */
  public resolveLegacyModelSelection({
    modelId,
    currentModelId,
    isModelAvailable,
  }: ResolveLegacyModelSelectionParams): LegacyModelSelectionResult {
    return resolveLegacyModelSelectionCore({
      modelId,
      currentModelId,
      legacyModelOverrides: this.getLegacyModelOverrides(),
      isModelAvailable,
    });
  }

  /**
   * Record that the user chose "Keep using legacy" for `modelId`. Idempotent.
   *
   * Updates the in-memory user-level cache synchronously so
   * getLegacyModelOverrides()/hasLegacyModelOverride() reflect the choice
   * immediately, then persists through the settings manager's serialized
   * write path with a functional update: the updater receives the fresh
   * on-disk user-level array under the write lock, so a concurrent
   * acknowledgement from another CLI/daemon process (which this process's
   * cached snapshot wouldn't know about) is appended to, not dropped.
   *
   * This is an explicit user-intent write, so it honors only the inherited
   * settings-write prohibition, not the automatic-write suppression. When
   * writes are prohibited the choice still applies for this process.
   */
  public acknowledgeLegacyModel(modelId: string): void {
    const current = this.getLegacyModelOverrides();
    if (current.includes(modelId)) return;
    const next = dedupeModelIds([...current, modelId]);

    const userLevel = this.settingsHierarchy.find(
      (level) => level.level === SettingsLevel.User
    );
    const nextUserLevel = {
      ...(userLevel ?? {
        level: SettingsLevel.User,
        origin: SettingsOrigin.UserSettings,
        settings: {},
      }),
      settings: {
        ...userLevel?.settings,
        general: {
          ...userLevel?.settings.general,
          legacyModelOverrides: next,
        },
      },
    };
    this.settingsHierarchy = userLevel
      ? this.settingsHierarchy.map((level) =>
          level === userLevel ? nextUserLevel : level
        )
      : [...this.settingsHierarchy, nextUserLevel];
    const previousSettings = this.settings;
    this.settings = {
      ...this.settings,
      general: { ...this.settings.general, legacyModelOverrides: next },
    };
    this.notifyEffectiveSettingsListeners(previousSettings);

    if (areSettingsWritesProhibited()) {
      logInfo(
        '[SettingsService] Persistence disabled. Not saving legacy model override'
      );
      return;
    }

    void this.settingsManager
      .updateLevelSettings(SettingsLevel.User, (currentLevel) => ({
        general: {
          legacyModelOverrides: dedupeModelIds([
            ...(currentLevel.general?.legacyModelOverrides ?? []),
            modelId,
          ]),
        },
      }))
      .catch((error: unknown) =>
        logException(error, 'Failed to persist legacy model override')
      );
  }

  // ---------------------------------------------------------------------------
  // Language Preference (i18n)
  // ---------------------------------------------------------------------------

  /**
   * Get the persisted language preference.
   * Returns undefined if no preference has been set (use env var detection).
   */
  public getLlmRequestTimeout(): number {
    return this.settings.general?.llmRequestTimeout ?? 10 * 60 * 1000;
  }

  /**
   * How long a working subagent may go without a progress notification
   * before it counts as stalled. Never below
   * MIN_SUBAGENT_INACTIVITY_TIMEOUT_MS, so a shorter setting cannot give up
   * on a child that is only quiet between heartbeats.
   */
  public getSubagentInactivityTimeout(): number {
    return Math.max(
      this.settings.general?.subagentInactivityTimeout ?? 15 * 60 * 1000,
      MIN_SUBAGENT_INACTIVITY_TIMEOUT_MS
    );
  }

  public getLanguagePreference(): string | undefined {
    return this.settings.general?.locale;
  }

  /**
   * Set the language preference. Persisted to settings so it survives restarts.
   * Pass undefined to clear the preference and revert to env var detection.
   */
  public setLanguagePreference(locale: string | undefined): void {
    this.updateSettings({ general: { locale } });
  }
}

export const settingsService = new SettingsService();
const settingsServiceDescriptor = createAgentServiceDescriptor({
  name: 'SettingsService',
  lifecycle: 'cwd',
  create: () => new SettingsService(getAgentSettingsManager()),
  dispose: (service: SettingsService) => {
    service.dispose();
  },
});
export function getSettingsService(): SettingsService {
  return getAgentScopedService(settingsServiceDescriptor) ?? settingsService;
}

export function isOneHourAnthropicCachingEnabled(): boolean {
  return (
    getFlag(FactoryFeatureFlags.OneHourAnthropicCaching) &&
    getSettingsService().getEnableOneHourAnthropicCaching()
  );
}
