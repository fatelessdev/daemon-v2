import fs from 'fs';
import { randomUUID } from 'node:crypto';
import os from 'os';
import path from 'path';

import { BackendRoute } from '@factory/common/api/backend';
import { CloudSyncPinnedSessionsResponseSchema } from '@factory/common/api/prem';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ROOT_MESSAGE_ID,
  convertMessageEventToFactoryDroidMessage,
  MachineConnectionType,
  DroidExecutionStatus,
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_CODE_REVIEW,
  CODE_REVIEW_SOURCE_BUILTIN_SKILL,
  MISSION_SESSION_TAG,
  MissionV2SessionKind,
  SessionPrivacyLevel,
  MissionAgentAttentionKind,
  type AgentTurnOutcomeEvent,
  type MissionAgentAttention,
  type MissionV2SessionTagMetadata,
} from '@factory/common/session';
import {
  EffectiveFactoryRouterModel,
  SessionSettings,
  SessionWorktreeMetadata,
  StandardModelsToRestore,
  TokenUsage,
} from '@factory/common/session/settings';
import {
  SessionSummaryEventSchema,
  SessionTitleAutoStage,
  type SessionSummaryEvent,
} from '@factory/common/session/summary';
import {
  DEFAULT_ALLOW_SUBAGENTS_IN_SCRIPTS,
  type GeneralSettings,
  type MissionModelSettings,
} from '@factory/common/settings';
import {
  applyLegacyModelUpgradesToGeneral,
  hasLegacyModelCandidate,
  LegacyModelUpgradePhase,
  LegacyModelUpgradeSlot,
  readLegacyModelSlotValues,
  reportLegacyModelUpgrades,
  resolveLegacyModelUpgradesForGeneral,
  type LegacyModelUpgrade,
} from '@factory/daemon-core/legacy-model-upgrades';
import { discoverAllAutomations } from '@factory/droid-core/automations';
import { resolveFactoryRouterModelForMessage } from '@factory/droid-core/llms/client/factory-router-routing';
import { OpenAIResponsesWsSession } from '@factory/droid-core/llms/client/responsesWebSocket';
import { LLMError } from '@factory/droid-core/llms/errors';
import {
  FactoryRouterUnavailableError,
  RoutingReason,
} from '@factory/droid-core/model-router';
import { MAX_PDF_SIZE_BYTES } from '@factory/droid-core/tools/definitions/cli/constants';
import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DecompSessionType,
  DroidWorkingState,
  SessionNotificationType,
  WorktreeLifecycle,
  type AgentTurnCompletionReason,
  type LoadSessionResult,
  type SettingsUpdatedNotification,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ApiProvider,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  SessionLocation,
  SessionOrigin,
  SessionArtifactAction,
  SessionArtifactKind,
  SessionArtifactProvider,
  type SessionArtifact,
  SessionPlatform,
  SessionSource,
  SessionTag,
  SESSION_TAG_REWIND,
  type SystemPromptConfig,
} from '@factory/droid-sdk-core/protocol/session';
import {
  DocumentSource,
  DocumentSourceType,
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  withEffectiveSeq,
  type Base64PDFSource,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyLevel,
  AutonomyMode,
  DroidInteractionMode,
  ToolExecutionMode,
  escapeJsonLineSeparators,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  logError,
  logException,
  logInfo,
  logWarn,
  logWarnOnce,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getActiveOrganizationId,
  getAuthedUser,
  getCachedInferenceRegion,
  getCachedPrincipalKind,
  getRegion,
  resolveActiveOrgVisibility,
  withFileLockSync,
} from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import { normalizeWorktreePath } from '@factory/runtime/git';
import { getHostIdentityService } from '@factory/runtime/host';
import {
  listMissionSessionsFromIndex,
  listSessionsFromIndex,
  readFavoriteSessionIds,
} from '@factory/runtime/session-index';
import { sanitizePathToDirectoryName } from '@factory/runtime/session-paths';
import { rewriteSessionSummaryLine } from '@factory/runtime/session-paths/summary';
import {
  applyChildUsageToSessionSettings,
  mutateSessionSettingsAtomic,
  mutateSessionSettingsAtomicSync,
  readSessionSettings,
  reconcileSessionSettingsForSave,
} from '@factory/runtime/session-settings';
import { expandTilde } from '@factory/runtime/shell';
import {
  clampAutonomyLevelToMax,
  deriveAutonomyMode,
  getAllowedAutonomyLevels,
  parseAutonomyMode,
  resolveInteractionSettingsWithLegacyFallback,
} from '@factory/utils';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever, getErrorKind } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import {
  isDroidCoreModel,
  isLatestModelAlias,
  isRouterModel,
  isModelRuntimeAvailable,
  loggableModelRef,
  resolveDefaultAnthropicModel,
  resolveDefaultOpenAIModel,
  resolveModelId,
  SOFTWARE_FACTORY_MODEL,
  supportsProviderResponsesWebSocket,
} from '@factory/utils/llm';
import {
  deriveSessionListingFallbackTitle,
  isPersistedHookMessage,
  projectSessionListingMessage,
} from '@factory/utils/messages';
import {
  getByokOnlyRefusalReason,
  isByokOnlyPolicy,
  resolveByokSessionModel,
} from '@factory/utils/models/policy';
import { hasOnboardingResponseText } from '@factory/utils/organization/onboarding';
import {
  computeSessionChildTokenUsage,
  computeSessionInclusiveTokenUsage,
  createEmptyTokenUsage,
  isMissionV2AgentSession,
  isAutomationRunSession,
  enableMissionV2Ledger,
  isMissionV2LedgerOn,
  isSessionCloudSyncExcluded,
  isSessionVisibleForActiveOrg,
  hasMissionV2SessionTag,
  getMissionV2CloudSync,
  getMissionV2SessionTagMetadata,
  getMissionV2SessionTagPointer,
  isSessionPlaceholderTitle,
  normalizeSessionTokenUsage as normalizeTokenUsage,
  parseSessionJsonlLine,
  sanitizeSessionTitle,
  upsertMissionV2SessionTag,
} from '@factory/utils/session';
import {
  findSessionArtifactMentions,
  mergeSessionArtifacts,
} from '@factory/utils/sessionArtifacts';
import {
  SettingsProvenanceSource,
  SettingsProvenanceIntent,
  SettingsProvenanceReason as Reason,
} from '@factory/utils/settings';
import {
  settingsProvenance,
  modelFacts,
  modelChange,
  effortChanges,
  modelUpgradeFacts,
  settingsProvenanceFromChain,
  type SettingsProvenanceFact,
} from '@factory/utils/settings';
import { calculateFactoryTokenUsage } from '@factory/utils/usage';

import { BackendClient } from '@/api/BackendClient';
import { readBackendSession } from '@/api/sessions';
import { getEnv, getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import type { RetainedLists } from '@/hooks/compaction/types';
import type { HbSandbox } from '@/sandbox/hackbotAirgapPolicy';
import {
  HookEventName,
  HookExecutionStatus,
  PermissionMode,
} from '@/hooks/enums';
import {
  HookExecutionResult,
  HookInput,
  type SessionEndInput,
} from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getDefaultModelId } from '@/models/availability';
import {
  getModelDefaultReasoningEffort,
  getReasoningEffortDisplayName,
  getTuiModelConfig,
} from '@/models/config';
import {
  isFactoryRouterSelectable,
  resolveIfFactoryRouterOrFallback,
  resolveUnprimedFactoryRouterModel,
} from '@/models/factoryRouterAvailability';
import {
  isFactoryRouterCandidateAllowed,
  resolveFactoryRouterGenerationModel,
} from '@/models/factoryRouterByok';
import { resolveToolExecutionMode } from '@/repl/toolExecutionMode';
import { prewarmReplWorker } from '@/repl/worker/processClient';
import {
  getAgentProcessHost,
  getAgentRuntimeScope,
  getAgentScopedService,
  getAgentWorkingDirectory,
  setAgentEnvironmentVariable,
} from '@/runtime/agent/AgentRuntimeScope';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import type {
  CloudSyncConsent,
  SessionMetadataRegistrationParams,
  SyncSessionCreateParams,
} from '@/services/cloud-sync/types';
import {
  getCloudSyncService,
  isCloudSessionSyncEnabled,
} from '@/services/CloudSyncService';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import {
  CloudSessionDefaultsSettlement,
  SessionAppendDropReason,
} from '@/services/enums';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import {
  convertAutonomyModeToPermissionMode,
  executeHooksWithDisplay,
  getHookAdditionalContext,
  toPersistedHookStatus,
} from '@/services/hook-utils';
import { getHookService } from '@/services/HookService';
import {
  convertFactoryDroidMessageToLocallyPersistedMessage,
  populateMessagesWithPdfContent,
} from '@/services/message-converters';
import { getActiveMigrationRecord } from '@/services/migration/store';
import { MIGRATE_ACTIVE_MISSION_ENTRY_ERROR } from '@/services/mission/constants';
import { getMissionExecutionWakeLockService } from '@/services/mission/MissionExecutionWakeLockService';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import {
  getDecompSessionTypeFromTags,
  getMissionSessionTagMetadata,
  removeMissionSessionTag,
  upsertMissionSessionTag,
} from '@/services/mission/sessionTags';
import { MissionAgentChildStatus } from '@/services/mission-v2/agentChildStatus';
import { setMissionSessionTagsSource } from '@/services/mission-v2/compaction';
import {
  DaemonIdleReleaseReason,
  DaemonWorkingStateAction,
  MissionAgentChildStatusAction,
  MissionStorageMode,
  MissionV2StartTrigger,
} from '@/services/mission-v2/enums';
import { getMissionLocalComputerId } from '@/services/mission-v2/machines';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import {
  MissionSessionRegistration,
  nextMissionAgentAttention,
  readMissionSessionPrivacyLevel,
  resolveMissionV2Identity,
} from '@/services/mission-v2/session';
import { reportMissionV2Started } from '@/services/mission-v2/telemetry';
import {
  releasePromptCacheKey,
  takePromptCacheKey,
} from '@/services/promptCacheKeyHandoff';
import { cancelAllPromptCachePromotions } from '@/services/promptCachePromotion';
import {
  getRemoteDelegationService,
  getRemoteDelegationLifecycleTag,
} from '@/services/RemoteDelegationService';
import {
  PersistedCliCompactionStateEventSchema,
  ForkSourceSessionSettingsSchema,
  SystemInfoSchema,
  type PersistedCliCompactionStateEvent,
} from '@/services/schemas';
import { SessionDiscoveryIndex } from '@/services/SessionDiscoveryIndex';
import {
  readLfDelimitedLines,
  readSessionStart,
  readSessionSummaryAndMessagesFromJsonl,
  readSessionWithCompactionTruncation,
} from '@/services/sessionJsonl';
import {
  appendAgentTurnOutcomesToTranscript,
  appendMessageEventToTranscriptSync,
  claimSessionOrganization,
  hasAgentTurnOutcomeInTranscriptSync,
  readAgentTurnOutcomeFromTranscript,
  hasTranscriptMessageSync,
  readFirstTranscriptRecordSync,
  readLastTranscriptRecord,
  readLastTranscriptRecordSync,
} from '@/services/sessionTranscriptEvents';
import { getSettingsService } from '@/services/SettingsService';
import {
  TranscriptSyncReason,
  TranscriptSyncState,
} from '@/services/space-sync/enums';
import { createTranscriptSyncRecord } from '@/services/space-sync/transcripts';
import type { BackgroundChildActivity } from '@/services/task-invocations/types';
import {
  DroidSession,
  DroidSessionEvent,
  DroidMessageEvent,
  CompactionStateEvent,
  ForkCopyBoundary,
  ForkModelOverrides,
  ForkSessionOptions,
  SessionMetadata,
  TodoStateEvent,
} from '@/services/types';
import { SESSION_SELECTOR_MAX_OTHER_SESSIONS } from '@/session-selector/constants';
import { REVIEW_SKILL_NAMES } from '@/skills/review/constants';
import { PreTurnStepOutcome } from '@/telemetry/agent/enums';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { setCustomerTelemetrySessionId } from '@/telemetry/customer/CustomerTelemetryContext';
import { MetricName } from '@/telemetry/customer/enums';
import { setConnectorAmbientSessionId } from '@/tools/executors/client/connectors/connector-session';
import { prewarmConnectorToolsCache } from '@/tools/executors/client/connectors/reminder';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  MODEL_SLOT_EFFORT_KEYS,
  SESSION_END_LISTENER_TIMEOUT_MS,
  SHUTDOWN_HOOK_PRIORITY,
} from '@/utils/constants';
import { SessionNotFoundError } from '@/utils/errors';
import { stripUserMessageSystemBlocks } from '@/utils/escapeUserMessageSystemTags';
import {
  setSecureDirectoryPermissionsSync,
  setSecureFilePermissionsSync,
} from '@/utils/filePermissions';
import {
  clampReasoningEffortForModel,
  isLastMessageText,
  resolveHardDeprecatedModelFallback,
} from '@/utils/modelUtils';
import {
  classifyOnboardingPrompt,
  getOnboardingResponseEndOutcome,
} from '@/utils/onboarding';
import { ProviderRoutingFailoverState } from '@/utils/providerLocking';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import {
  formatSystemReminder,
  getSystemInfo,
  restartSystemInfoPrefetch,
  serializeSessionTagsForLog,
} from '@/utils/systemInfo';
import { setTerminalTabTitle } from '@/utils/terminalTitle';
import type {
  ModelValidationResult,
  ModelSlotLabel,
  ShutdownContext,
  SessionSelectionRecorder,
  SystemInfo,
} from '@/utils/types';
import { deriveUiRenderCutoffMessageId } from '@/utils/uiRenderCutoff';
import { generateUUID } from '@/utils/uuid';

import type {
  CodeChannelDiffConfig,
  RemoteDelegationLifecycleTagMetadata,
} from '@factory/common/api/remote-delegations';
import type {
  AppliedModelFallback,
  ModelRoutingDeps,
  PromptCacheTurn,
  SessionLike,
  SessionResponsesWsRequest,
} from '@factory/droid-core/llms/client/types';
import type { TodoWriteToolParams } from '@factory/droid-core/tools/definitions/todo';
import type { IndexedListingRequest } from '@factory/runtime/session-index';

// SessionStart hooks run while initialize_session/load_session responses are
// pending, and daemon clients abandon those requests after 120s
// (SESSION_INIT_TIMEOUT in @factory/droid-sdk). Cap the synchronous wait well
// below that so a slow or hung hook cannot wedge session creation; over-budget
// hook results are applied in the background once the hooks eventually settle.
const DEFAULT_SESSION_START_HOOKS_WAIT_BUDGET_MS = 60_000;
let sessionStartHooksWaitBudgetMs = DEFAULT_SESSION_START_HOOKS_WAIT_BUDGET_MS;

// Budget for joining the startup feature-flag warmup before flag-derived
// session settings are snapshotted. Instant on warm/SWR paths; bounds only
// the cold first-ever-startup fetch so session creation never hangs on the
// network. On expiry the snapshot uses the cached flag values.
const SESSION_FLAG_SNAPSHOT_JOIN_BUDGET_MS = 2_000;

// Total budget for the backend pinned-sessions sync, shared by the GET and
// any migration POSTs. The sync only refreshes the local favorites cache that
// listing already falls back to, but interactive flows await it (archive
// confirm, /sessions open) — and BackendClient requests carry no timeout of
// their own, so a connection that never answers (VPN/NAT drop, half-open
// keep-alive) would otherwise hang the sync, and the UI with it, forever.
const DEFAULT_PINNED_SYNC_BUDGET_MS = 5_000;
/** How long an agent reuses the orchestrator Cloud Sync it last read. */
const ORCHESTRATOR_CLOUD_SYNC_TTL_MS = 5_000;
/** How long an agent's request waits to read its orchestrator's Cloud Sync. */
const ORCHESTRATOR_CLOUD_SYNC_READ_BUDGET_MS = 2_000;
let pinnedSyncBudgetMs = DEFAULT_PINNED_SYNC_BUDGET_MS;

/** What a parent with no direct background Task children, or none of its concern, sees them doing. */
const NO_BACKGROUND_CHILD_ACTIVITY: BackgroundChildActivity = {
  running: false,
  waitingForPermission: false,
  completionOwed: false,
  scriptOwed: false,
};

/**
 * Origins with no model picker to show that a fork's source model moved to
 * its replacement: SDK/API clients and `droid exec`.
 * Sessions with no origin are told too: every interactive surface identifies
 * itself, so an unattributed caller is a programmatic one. Interactive
 * surfaces (including ACP editors, whose model picker already shows the
 * replacement), integrations, delegated and child sessions upgrade silently.
 */
const LEGACY_MODEL_UPGRADE_NOTICE_ORIGINS: ReadonlySet<SessionOrigin> = new Set(
  [
    SessionOrigin.CliExec,
    SessionOrigin.Sdk,
    SessionOrigin.Api,
    SessionOrigin.SessionsApi,
  ]
);

function withoutClientPath(file: DocumentSource): DocumentSource {
  if (file.mediaType !== 'application/pdf' || file.path === undefined) {
    return file;
  }
  const { path: _clientPath, ...rest } = file;
  return rest;
}

function shouldNotifyLegacyModelUpgrade({
  origin,
  isChildSession,
  isDelegated,
}: {
  origin: SessionOrigin | undefined;
  isChildSession: boolean;
  isDelegated: boolean;
}): boolean {
  return (
    (origin === undefined || LEGACY_MODEL_UPGRADE_NOTICE_ORIGINS.has(origin)) &&
    !isChildSession &&
    !isDelegated
  );
}

/**
 * Surfaces whose model picker already shows the replacement, so a legacy
 * model picked there is upgraded like a saved default. Anywhere else (exec,
 * SDK/API, integrations, unattributed callers) a script or integration that
 * names a model gets exactly that model; only its saved defaults upgrade.
 */
const LEGACY_MODEL_PICK_UPGRADE_ORIGINS: ReadonlySet<SessionOrigin> = new Set([
  SessionOrigin.Desktop,
  SessionOrigin.Web,
  SessionOrigin.CliTui,
  SessionOrigin.CliAcp,
]);

/**
 * Child sessions (subagents, custom droids) take their models from saved
 * configuration, so they upgrade wherever they run. A mission worker runs
 * the model its mission picked: the orchestrator already applied the upgrade
 * its own surface calls for (`upgradeLegacyMissionModelSettings`).
 */
function upgradesPickedLegacyModels({
  origin,
  isChildSession,
  isMissionWorker,
}: {
  origin: SessionOrigin | undefined;
  isChildSession: boolean;
  isMissionWorker: boolean;
}): boolean {
  if (isMissionWorker) return false;
  return (
    isChildSession ||
    (origin !== undefined && LEGACY_MODEL_PICK_UPGRADE_ORIGINS.has(origin))
  );
}

function legacyModelUpgradeNotice(
  upgrade: LegacyModelUpgrade,
  settings: Pick<SessionSettings, 'reasoningEffort' | 'specModeReasoningEffort'>
): string {
  const reasoningEffort =
    (upgrade.slot === LegacyModelUpgradeSlot.SpecMode
      ? settings.specModeReasoningEffort
      : settings.reasoningEffort) ??
    getModelDefaultReasoningEffort(upgrade.toModelId);
  return getI18n().t('common:appMessages.legacyModelAutoUpgraded', {
    model: upgrade.fromModelId,
    replacementModel: upgrade.toModelId,
    reasoningEffort: getReasoningEffortDisplayName(reasoningEffort),
  });
}

/**
 * Drops slots from a Droid Core restore record, returning `undefined` once no
 * slot is left to restore.
 */
function withoutStandardRestoreSlots(
  record: StandardModelsToRestore | undefined,
  slots: { main: boolean; spec: boolean }
): StandardModelsToRestore | undefined {
  if (!record) return undefined;
  const { model, reasoningEffort, specModeModel, specModeReasoningEffort } =
    record.restore;
  const restore: StandardModelsToRestore['restore'] = {
    ...(!slots.main && { model, reasoningEffort }),
    ...(!slots.spec && { specModeModel, specModeReasoningEffort }),
  };
  return restore.model !== undefined || restore.specModeModel !== undefined
    ? { restore }
    : undefined;
}

/** A fork's model override replaces that slot's restore, like a pick would. */
function resolveForkStandardModelsToRestore(
  record: StandardModelsToRestore | undefined,
  overrides: ForkModelOverrides | undefined
): StandardModelsToRestore | undefined {
  return withoutStandardRestoreSlots(record, {
    main: overrides?.model !== undefined && !isDroidCoreModel(overrides.model),
    spec:
      overrides?.specModeModel !== undefined &&
      !isDroidCoreModel(overrides.specModeModel),
  });
}

function resolveForkModelSettings(
  source: SessionSettings | null,
  overrides: ForkModelOverrides | undefined
): ForkModelOverrides {
  const model = overrides?.model ?? source?.model;
  const reasoningEffort = overrides?.reasoningEffort ?? source?.reasoningEffort;
  const specModeModel = overrides?.specModeModel ?? source?.specModeModel;
  const specModeReasoningEffort =
    overrides?.specModeReasoningEffort ?? source?.specModeReasoningEffort;
  return {
    model,
    // Overridden values are clamped to what the model supports, as a
    // mid-session model or effort switch would be.
    reasoningEffort:
      (overrides?.model ?? overrides?.reasoningEffort) !== undefined &&
      model &&
      reasoningEffort
        ? clampReasoningEffortForModel(model, reasoningEffort)
        : reasoningEffort,
    specModeModel,
    specModeReasoningEffort:
      (overrides?.specModeModel ?? overrides?.specModeReasoningEffort) !==
        undefined &&
      specModeModel &&
      specModeReasoningEffort
        ? clampReasoningEffortForModel(specModeModel, specModeReasoningEffort)
        : specModeReasoningEffort,
  };
}

function getManagedMaxAutonomyLevel(): AutonomyLevel | undefined {
  const settingsService = getSettingsService() as {
    getMaxAutonomyLevel?: () => AutonomyLevel | undefined;
  };
  if (typeof settingsService.getMaxAutonomyLevel !== 'function') {
    return undefined;
  }
  return settingsService.getMaxAutonomyLevel();
}

function applyMaxAutonomyLevel(requestedLevel: AutonomyLevel): AutonomyLevel {
  const maxLevel = getManagedMaxAutonomyLevel();
  const clampedLevel = clampAutonomyLevelToMax(requestedLevel, maxLevel);
  if (clampedLevel === requestedLevel) {
    return requestedLevel;
  }
  logInfo('[SessionService] Clamped autonomy level to organization maximum', {
    before: requestedLevel,
    after: clampedLevel,
  });
  return clampedLevel;
}

async function normalizeCompactionStateEvent({
  persisted,
  sessionId,
}: {
  persisted: PersistedCliCompactionStateEvent;
  sessionId: string;
}): Promise<CompactionStateEvent> {
  let systemInfo: SystemInfo | undefined;
  if (persisted.systemInfo !== undefined) {
    const parsedSystemInfo = SystemInfoSchema.safeParse(persisted.systemInfo);
    if (parsedSystemInfo.success) {
      systemInfo = parsedSystemInfo.data;
    } else {
      logInfo('[Session] Incompatible compaction systemInfo, regenerating', {
        sessionId,
      });
      try {
        systemInfo = await getSystemInfo();
      } catch (error) {
        logException(
          error,
          '[Session] Failed to regenerate compaction systemInfo'
        );
      }
    }
  }

  return {
    ...persisted,
    systemInfo,
  };
}

function getAutonomyCycleLevels(): AutonomyLevel[] {
  return getAllowedAutonomyLevels(getManagedMaxAutonomyLevel());
}

type SessionStartSource = 'startup' | 'resume' | 'clear' | 'compact';

type SessionSettingsWithPendingStart = SessionSettings & {
  pendingSessionStartSource?: SessionStartSource;
};
type SessionEndReason = SessionEndInput['reason'];
type SessionEndListener = (event: {
  sessionId: string;
  transcriptPath: string;
}) => Promise<void> | void;
type SessionEndOwner = 'client' | 'agent';
type SessionMetadataRegistration = Omit<
  SessionMetadataRegistrationParams,
  'createdAt' | 'updatedAt' | 'title'
> & {
  createdAt?: number;
  /** Organization of the transcript the session comes from, if any. */
  organizationId?: string;
  /** Only a title `syncOffMetadataTitle` admits. */
  title: string | null;
};

function isSessionStartSource(value: unknown): value is SessionStartSource {
  return (
    value === 'startup' ||
    value === 'resume' ||
    value === 'clear' ||
    value === 'compact'
  );
}

function getSessionSummaryRuntimeCwd(
  session: Pick<SessionSummaryEvent, 'cwd' | 'lastCwd'>
): string | undefined {
  return session.lastCwd ?? session.cwd;
}

/**
 * A session counts as non-empty for history listings only when it has at least
 * one message the user would actually see. Sessions that hold only
 * LLM-only/system messages (e.g. an MCP auth-required notice persisted to an
 * otherwise-untouched session on startup) are excluded so they don't pollute
 * the session list. `hasUserVisibleMessages === undefined` (entries indexed
 * before the field existed) is treated as visible to avoid hiding real work.
 */
function sessionHasVisibleContent(session: SessionMetadata): boolean {
  return session.messageCount > 0 && session.hasUserVisibleMessages !== false;
}

function limitAndFilterListedSessions(
  sessions: SessionMetadata[],
  maxOtherSessions?: number
): SessionMetadata[] {
  const currentProjectSessions = sessions.filter(
    (session) => session.isCurrentProject
  );
  const otherSessions = sessions.filter((session) => !session.isCurrentProject);

  // Limit only applies to other sessions - current project sessions are always included
  const limitedOther =
    maxOtherSessions !== undefined
      ? otherSessions
          .sort((a, b) => b.modifiedTime.getTime() - a.modifiedTime.getTime())
          .slice(0, maxOtherSessions)
      : otherSessions;

  // A lookup through an automount or network path (a Linux `/home/...` cwd
  // resolved through macOS's `/home` automount) holds the thread for tens of
  // milliseconds, and thousands of sessions can share one such directory, so
  // each distinct directory is looked up once per listing.
  const cwdExists = new Map<string, boolean>();
  const hasExistingCwd = (cwd: string): boolean => {
    let exists = cwdExists.get(cwd);
    if (exists === undefined) {
      exists = fs.existsSync(cwd);
      cwdExists.set(cwd, exists);
    }
    return exists;
  };

  // Filter out worker sessions (they should only appear in mission view)
  // and btw-fork sessions (hidden internal side-session for /btw command)
  const filteredSessions = [...currentProjectSessions, ...limitedOther].filter(
    (session) =>
      session.decompSessionType !== DecompSessionType.Worker &&
      !session.isBtwFork &&
      (!session.cwd || hasExistingCwd(session.cwd))
  );

  return filteredSessions.sort(
    (a, b) => b.modifiedTime.getTime() - a.modifiedTime.getTime()
  );
}

function decodeSessionListOffset(cursor?: string): number {
  if (!cursor) {
    return 0;
  }

  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString()) as {
      offset?: unknown;
    };
    return typeof decoded.offset === 'number' && Number.isFinite(decoded.offset)
      ? Math.max(0, Math.floor(decoded.offset))
      : 0;
  } catch {
    return 0;
  }
}

function encodeSessionListOffset(offset: number): string {
  return Buffer.from(JSON.stringify({ offset })).toString('base64');
}

/**
 * Override settings applied during session creation, baked into the initial
 * synchronous settings write so they are never lost to an async race.
 */
interface CreateSessionInitialSettings {
  model?: string;
  reasoningEffort?: ReasoningEffort;
  interactionMode?: DroidInteractionMode;
  autonomyLevel?: AutonomyLevel;
  specModeModel?: string | null;
  specModeReasoningEffort?: ReasoningEffort | null;
  compactionThresholdCheckEnabled?: boolean;
  toolExecutionMode?: ToolExecutionMode;
  /** `toolExecutionMode` is a legacy session's compatibility pin. */
  toolExecutionModeLegacyPin?: boolean;
  allowSubagentsInScripts?: boolean;
  systemPrompt?: SystemPromptConfig;
  standardModelsToRestoreWhenUsageIsAvailable?: StandardModelsToRestore;
  /** Daemon (Hackbot ADR-0003): the session's skill allowlist. */
  allowedSkills?: string[];
  /** Daemon (Hackbot ADR-0003): the session's Droid Shield override. */
  droidShieldEnabled?: boolean;
  /** Daemon (Hackbot ADR-0003): the session's sandbox profile. */
  sandboxProfile?: 'hackbot-airgap';
  /** Daemon (Hackbot ADR-0003): the airgap run's capability token. */
  hbCapToken?: string;
  /** Daemon (Hackbot ADR-0011): the run's sandbox. */
  hbSandbox?: HbSandbox;
  /** Daemon (Hackbot v7): a Stop hook of this session alone, run on the host. */
  hbStopHook?: { command: string; timeout?: number };
  /** Daemon (Hackbot v8): a PreCompact hook of this session alone, run on the host. */
  hbPreCompactHook?: { command: string; timeout?: number };
  /** Daemon (Hackbot v8): optional per-session orchestrator compaction token limit. */
  orchestratorCompactionTokenLimit?: number;
  /** Daemon (Hackbot HQ): the session's workstream profile. */
  workstreamProfile?: 'hackbot-hq';
}

interface CreateSessionWithIdParams {
  sessionId: string;
  firstUserMessage?: string;
  parentSessionId?: string;
  callingSessionId?: string;
  callingToolUseId?: string;
  skipRemoteCreation?: boolean;
  source?: SessionStartSource;
  cwd?: string; // Working directory where session is created
  selectedWorkspaceId?: string;
  workspaceSandboxId?: string;
  /** Durable execution-store identity for host-backed sessions. */
  hostId?: string;
  /**
   * Legacy remote-access Computer capability identifier.
   *
   * @deprecated Resolve the active Computer by `hostId` at access time for
   * host-backed sessions.
   */
  computerId?: string;
  /**
   * Legacy/display connection classification retained for compatibility.
   *
   * @deprecated Do not use for session identity, merge keys, or resume routing.
   */
  machineConnectionType?: MachineConnectionType;
  decompSessionType?: DecompSessionType;
  decompMissionId?: string; // Mission ID for worker sessions
  inheritTokenUsage?: TokenUsage; // Token usage to inherit from parent session (e.g., during compaction)
  sessionLocation?: SessionLocation; // Session location for delegations (e.g., LinearAgentDelegation)
  sessionSource?: SessionSource; // Session source metadata for delegations
  tags?: SessionTag[];
  privacyLevel?: SessionPrivacyLevel | 'private' | 'organization';
  /** Organization that owns this local session. */
  organizationId?: string;
  title?: string; // Explicit session title override (e.g., for Task tool subagents)
  enabledToolIds?: string[]; // Additional tool IDs to enable (e.g., Slack tools for delegations)
  disabledToolIds?: string[]; // Tool IDs explicitly disabled for the session
  restrictToolIds?: string[]; // Restrictive allowlist: agent may only use these tools
  /** Settings overrides included in the initial synchronous write. */
  initialSettings?: CreateSessionInitialSettings;
  /**
   * When true, permission requests in this session are auto-rejected instead of
   * being forwarded to a user/approver. Defaults to false (forwarded).
   */
  autoRejectPermissionRequests?: boolean;
  /** When true, Factory-provided builtin skills are unavailable. */
  disableBuiltinSkills?: boolean;
}

interface CreateInactiveSessionWithIdParams {
  sessionId: string;
  parentSessionId?: string;
  source?: SessionStartSource;
  cwd?: string;
  inheritTokenUsage?: TokenUsage;
  initialSettings?: CreateSessionInitialSettings;
  tags?: SessionTag[];
}

interface CreateNewSessionParams {
  firstUserMessage?: string;
  parentSessionId?: string;
  callingSessionId?: string;
  callingToolUseId?: string;
  cwd?: string; // Working directory (defaults to process.cwd(), pass empty string '' for base directory)
  tags?: SessionTag[];
  title?: string; // Explicit session title override (e.g., for Task tool subagents)
  organizationId?: string;
  enabledToolIds?: string[]; // Additional tool IDs to enable (e.g., Slack tools for delegations)
  disabledToolIds?: string[]; // Tool IDs explicitly disabled for the session
  restrictToolIds?: string[]; // Restrictive allowlist: agent may only use these tools
  /** Settings overrides included in the initial synchronous write. */
  initialSettings?: CreateSessionInitialSettings;
  /**
   * When true, permission requests in this session are auto-rejected instead of
   * being forwarded to a user/approver. Defaults to false (forwarded).
   */
  autoRejectPermissionRequests?: boolean;
  /** When true, Factory-provided builtin skills are unavailable. */
  disableBuiltinSkills?: boolean;
}

type LastCallTokenUsage = Pick<
  TokenUsage,
  'inputTokens' | 'outputTokens' | 'cacheReadTokens'
>;

function createEmptyLastCallTokenUsage(): LastCallTokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
  };
}

function normalizeLastCallTokenUsage(
  usage: Partial<LastCallTokenUsage> | undefined
): LastCallTokenUsage {
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadTokens: usage?.cacheReadTokens ?? 0,
  };
}

function getInclusiveTokenUsageState(settings: SessionSettings): string {
  return JSON.stringify({
    childInclusiveTokenUsageBySessionId:
      settings.childInclusiveTokenUsageBySessionId,
    inclusiveTokenUsage: settings.inclusiveTokenUsage,
  });
}

/**
 * A message copied into a fork, with the metadata needed to trim the transcript
 * to a clean turn boundary without re-parsing the copied lines.
 */
interface ForkCopiedMessage {
  /** Position of this message's line within the copied events array. */
  index: number;
  id: string;
  role: MessageRole;
  /**
   * Assistant message whose persisted content still contains a tool_use block
   * is awaiting a tool result: it is mid-turn, not the end of a completed turn.
   */
  awaitingToolResult: boolean;
  /** Ids of tool_use blocks this message issues. */
  toolUseIds?: readonly string[];
  /** Ids of tool_use blocks this message answers with a tool_result. */
  toolResultIds?: readonly string[];
  /** Transcript-only hook or receipt that must not become fork ancestry. */
  isSideband?: boolean;
}

interface ForkCopiedTurnCompletion {
  index: number;
  turnId: string;
}

type AppendMessageToSessionOptions = {
  sessionId: string;
  sessionPath: string;
  id: string;
  organizationIdToClaim?: string;
  additionalOrganizationIds?: readonly string[];
  airgapEnabled?: boolean;
  fsync?: boolean;
  timestamp?: string;
  publish?: boolean;
  /**
   * Chain link for a session that is not the current one, which has no
   * tracked last message to chain onto.
   */
  parentId?: string;
  meta?: {
    tokens?: number;
    compactionSummaryId?: string;
    requestId?: string;
    isUserSubmission?: boolean;
  };
};

type AppendMessageToSessionResult =
  | { id: string; appended: false; reason: SessionAppendDropReason }
  | {
      id: string;
      appended: true;
      committedMessage: FactoryDroidMessage;
    };

/**
 * An assistant message whose persisted content still contains a tool_use block
 * is awaiting a tool result, so it is mid-turn rather than the end of a
 * completed turn. String content (plain text) never awaits a tool result.
 */
function assistantMessageAwaitsToolResult(
  message: DroidMessageEvent['message']
): boolean {
  if (message.role !== MessageRole.Assistant) return false;
  const { content } = message;
  return (
    Array.isArray(content) && content.some((block) => block.type === 'tool_use')
  );
}

function getForkToolIds(message: DroidMessageEvent['message']): {
  toolUseIds: string[];
  toolResultIds: string[];
} {
  const toolUseIds: string[] = [];
  const toolResultIds: string[] = [];
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block.type === 'tool_use') toolUseIds.push(block.id);
      else if (block.type === 'tool_result')
        toolResultIds.push(block.tool_use_id);
    }
  }
  return { toolUseIds, toolResultIds };
}

/**
 * Event index of the last message after which every tool_use in the copied
 * transcript has its tool_result, so the history can end there without a
 * dangling call. Only an assistant message or a tool_result message can end
 * the retained history; a trailing plain user prompt is unanswered and is
 * dropped. A durable turn-completion marker also settles everything before it,
 * so a completed turn keeps its trailing reminders. Returns -1 when no such
 * point exists.
 */
function findLastSettledEventIndex(params: {
  messages: readonly ForkCopiedMessage[];
  turnCompletions: readonly ForkCopiedTurnCompletion[];
  copiedMessageIds: ReadonlySet<string>;
}): number {
  const { messages, copiedMessageIds } = params;
  const turnCompletions = params.turnCompletions.filter((completion) =>
    copiedMessageIds.has(completion.turnId)
  );
  const pendingToolUseIds = new Set<string>();
  let lastSettledEventIndex = -1;
  let nextCompletion = 0;
  const settleCompletionsBefore = (eventIndex: number) => {
    while (
      nextCompletion < turnCompletions.length &&
      turnCompletions[nextCompletion].index < eventIndex
    ) {
      // A completed turn has no live tool calls. Calls still unanswered here
      // are orphans from a crash or non-resumable interrupt (their placeholder
      // results are never persisted); request-time pairing repair fills them,
      // so they must not pin the settled point for the rest of the session.
      pendingToolUseIds.clear();
      lastSettledEventIndex = turnCompletions[nextCompletion].index;
      nextCompletion++;
    }
  };
  for (const message of messages) {
    settleCompletionsBefore(message.index);
    if (message.isSideband) continue;
    const toolResultIds = message.toolResultIds ?? [];
    for (const id of message.toolUseIds ?? []) pendingToolUseIds.add(id);
    for (const id of toolResultIds) pendingToolUseIds.delete(id);
    const canEndHistory =
      message.role === MessageRole.Assistant || toolResultIds.length > 0;
    if (canEndHistory && pendingToolUseIds.size === 0) {
      lastSettledEventIndex = message.index;
    }
  }
  settleCompletionsBefore(Number.POSITIVE_INFINITY);
  return lastSettledEventIndex;
}

function isForkSidebandMessage(message: DroidMessageEvent['message']): boolean {
  return (
    message.hookEventName !== undefined ||
    (message.visibility === MessageVisibility.UserOnly &&
      (!Array.isArray(message.content) ||
        !message.content.some((block) => block.type === 'tool_result')))
  );
}

/** A prompt from the user, not a tool result or a transcript-only record. */
function startsForkTurn(message: DroidMessageEvent['message']): boolean {
  return (
    message.role === MessageRole.User &&
    !isForkSidebandMessage(message) &&
    !(
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'tool_result')
    )
  );
}

/**
 * Pure transcript transformation for a fork: given the already-copied event
 * lines plus their message metadata, apply the copy boundary and return the
 * retained lines and the id of the last retained message. Keeps forkSession
 * itself on I/O and orchestration.
 *
 * The `beforeMessage` and `throughTurn` cutoffs are applied while reading (the
 * caller stops copying at the cut), so here only `lastCompletedTurn` and
 * `lastSettledPoint` trim the tail. Index 0 (session_start) is always retained.
 */
function computeForkedTranscript(params: {
  events: readonly string[];
  messages: readonly ForkCopiedMessage[];
  copiedMessageIds: ReadonlySet<string>;
  turnCompletions?: readonly ForkCopiedTurnCompletion[];
  boundary: ForkCopyBoundary;
}): { events: string[]; lastMessageId: string | null } {
  const { messages, turnCompletions = [], boundary } = params;
  let events = [...params.events];
  let retainedMessages: readonly ForkCopiedMessage[] = messages;

  if (boundary.kind === 'lastSettledPoint') {
    const lastSettledEventIndex = findLastSettledEventIndex({
      messages,
      turnCompletions,
      copiedMessageIds: params.copiedMessageIds,
    });
    const firstTrailingMessagePos = messages.findIndex(
      (message) => message.index > lastSettledEventIndex
    );
    if (firstTrailingMessagePos !== -1) {
      events = events.slice(
        0,
        Math.max(messages[firstTrailingMessagePos].index, 1)
      );
      retainedMessages = messages.slice(0, firstTrailingMessagePos);
    }
  }

  if (boundary.kind === 'lastCompletedTurn') {
    // A completed turn ends at its durable completion marker. Historical
    // transcripts fall back to an assistant message that is not awaiting a
    // tool result. Any message after the boundary (a trailing user prompt, or
    // an in-flight assistant tool_use plus its tool_result) is unanswered:
    // dropping only trailing user messages would leave a dangling tool_use that
    // providers reject, so trim from the first message of that in-flight turn.
    let lastCompletedEventIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (
        message.role === MessageRole.Assistant &&
        !message.awaitingToolResult
      ) {
        lastCompletedEventIndex = message.index;
        break;
      }
    }
    for (const completion of turnCompletions) {
      if (
        params.copiedMessageIds.has(completion.turnId) &&
        completion.index > lastCompletedEventIndex
      ) {
        lastCompletedEventIndex = completion.index;
      }
    }
    const firstTrailingMessagePos = messages.findIndex(
      (message) => message.index > lastCompletedEventIndex
    );
    const trailingMessages =
      firstTrailingMessagePos === -1
        ? []
        : messages.slice(firstTrailingMessagePos);
    if (trailingMessages.length > 0) {
      events = events.slice(0, Math.max(trailingMessages[0].index, 1));
      retainedMessages = messages.slice(0, firstTrailingMessagePos);
    }
  }

  const lastMessageId =
    retainedMessages.findLast((message) => !message.isSideband)?.id ?? null;

  return { events, lastMessageId };
}

/**
 * SessionService manages conversation sessions for the Factory CLI.
 *
 * This service handles:
 * - Creating new conversation sessions
 * - Persisting messages to JSONL files
 * - Loading and reconstructing past sessions
 * - Managing session metadata
 *
 * Sessions are stored in `~/.factory/sessions/` (legacy) or `~/.factory/sessions/-<dir_path>/` as JSONL files where:
 * - First line: SessionSummaryEvent with metadata (id, title, owner)
 * - Subsequent lines: DroidMessageEvent entries containing Anthropic messages
 *
 * The service maintains a singleton instance to ensure consistent session state
 * across the application lifecycle.
 *
 */
interface OutputStyleSessionSnapshot {
  sessionId: string;
  trustRoot: string;
  selectedId: string;
  promptSection?: string;
}

/**
 * The title a sync-off metadata record may carry. Until the title generator
 * or a manual rename sets one, the title is the user's first prompt, which
 * must not leave the machine.
 */
function syncOffMetadataTitle(
  summary: SessionSummaryEvent | null
): string | null {
  if (!summary) return null;
  return summary.isSessionTitleManuallySet ||
    summary.sessionTitleAutoStage !== undefined
    ? summary.title
    : null;
}

/**
 * Transcript messages as the cloud stores them, in order, for a replay: the
 * transcript root has no local parent, but the live send path anchors it at
 * ROOT_MESSAGE_ID before it reaches the backend.
 */
function toCloudReplayMessages(
  events: readonly DroidMessageEvent[]
): FactoryDroidMessage[] {
  return withEffectiveSeq(
    events.map((event) => {
      const message = convertMessageEventToFactoryDroidMessage(event);
      return { ...message, parentId: message.parentId ?? ROOT_MESSAGE_ID };
    })
  );
}

/** Reads the session_start record a transcript begins with. */
function readSessionSummaryAt(sessionPath: string): SessionSummaryEvent | null {
  if (!fs.existsSync(sessionPath)) return null;
  try {
    const firstLine = readFirstTranscriptRecordSync(sessionPath);
    if (!firstLine) return null;
    const parsed = SessionSummaryEventSchema.safeParse(JSON.parse(firstLine));
    if (!parsed.success) return null;
    return parsed.data as SessionSummaryEvent;
  } catch {
    return null;
  }
}

/**
 * What a held create reads its title and tags from when it is sent. The
 * service that registered it answers while it lives; on dispose it pins the
 * session's file paths and lets go, so a create Cloud Sync still holds never
 * keeps a closed session's service, and everything it references, alive.
 */
interface HeldCreateSource {
  resolveHosted:
    | ((params: SyncSessionCreateParams) => SyncSessionCreateParams)
    | undefined;
  transcriptPath?: string;
  settingsPath?: string;
}

function withHeldCreateTitleAndTags(
  params: SyncSessionCreateParams,
  title: string | null | undefined,
  tags: SessionTag[] | undefined
): SyncSessionCreateParams {
  const resolvedTitle = title || params.title;
  return {
    ...params,
    ...(resolvedTitle && { title: sanitizeSessionTitle(resolvedTitle) }),
    tags,
  };
}

export class SessionService implements SessionLike {
  private providerRoutingTurnId: string | undefined;

  private providerRoutingTurnActive = false;

  private providerRoutingSessionId: string | null = null;

  private providerRoutingFailoverState = new ProviderRoutingFailoverState();

  private currentSessionId: string | null = null;

  private responsesWs:
    | { scope: string; transport: OpenAIResponsesWsSession }
    | undefined;

  private responsesWsGeneration = 0;

  // Autonomy trio as startup derivation left it; null once a loaded/forked
  // session or divergence disarms the cloud-defaults re-derive.
  private autonomyDefaultsSnapshot: {
    autonomyLevel: AutonomyLevel;
    interactionMode: DroidInteractionMode;
    autonomyMode: AutonomyMode;
  } | null = null;

  private ensureCurrentSessionPromise: Promise<string> | null = null;

  private currentSessionHostId: string | undefined = undefined;

  private lastMessageId: string | null = null;

  private persistedMessageIds = new Set<string>();

  private transcriptFrozen = false;

  private activeUserMessageSource: SessionOrigin | undefined = undefined;

  private onboardingTurn:
    | {
        sessionId: string;
        messageId: string;
        source: SessionOrigin | undefined;
        responseRecorded: boolean;
      }
    | undefined;

  private readonly sessionsDir: string;

  /**
   * Returns whether cloud session sync is enabled.
   * Reads from SettingsService on every access so toggling the setting
   * mid-session takes effect immediately, and worker sessions that inherit
   * the singleton always see the latest value.
   */
  private get cloudSessionSync(): boolean {
    return isCloudSessionSyncEnabled();
  }

  /**
   * Live consent for queued cloud writes, droid status aside. The same for
   * every session, mission sessions on Prem included.
   */
  private getCloudSyncConsent(): CloudSyncConsent {
    return getSettingsService().getCloudSessionSyncConsent();
  }

  private readonly missionV2Registration = new MissionSessionRegistration();

  private missionBackfillRunning = false;

  private transcriptSyncSubscription:
    | { sessionId: string; unsubscribe: () => void }
    | undefined;

  /**
   * An agent's last read of its orchestrator's Cloud Sync, and where the
   * orchestrator's saved settings are when it runs on this machine (null
   * when it does not), found once.
   */
  private orchestratorCloudSync:
    | {
        missionId: string;
        settingsPath: string | null;
        value: boolean;
        readAt: number;
      }
    | undefined;

  /** The organization's own setting was seen refusing contents for this session. */
  private orgContentSyncSeenOff = false;

  /**
   * Droid-status posts for a session go out one at a time; the server applies
   * whichever arrives last, so concurrent posts could leave it with a stale one.
   * Keyed by session so a switch away and back keeps the first session's
   * queued posts ahead of its later ones.
   */
  private readonly droidStatusLanes = new Map<
    string,
    {
      inFlight: number;
      tail: Promise<void>;
      /**
       * A post from this lane passed registration and reached cloud sync,
       * which may have retained it to replay once the session is reachable.
       */
      registered: boolean;
    }
  >();

  private sessionAttention?: {
    sessionId: string;
    /** What the server last accepted. */
    published: MissionAgentAttention | null;
    /** What the pending prompts say now; posted once earlier posts settle. */
    desired: MissionAgentAttention | null;
    /** A prompt change since the last post started, including a repeat. */
    requested: boolean;
    /** Post Running even when the attention is unchanged. */
    repost: boolean;
    posting: boolean;
  };

  private readonly missionAgentChildStatus = new MissionAgentChildStatus();

  /** Reads what a parent's direct Task children are doing, from their tracker. */
  private backgroundChildActivitySource?: (
    parentSessionId: string
  ) => BackgroundChildActivity;

  private static readonly MISSION_AGENT_RELEASE_TIMEOUT_MS = 5_000;

  /**
   * The last status posted to the current session's lifecycle stream, with
   * the enrollment it was posted under, so the stream follows the status its
   * children decide and the Idle owed to it after they kept the session
   * Running names the right delegation even once the current settings belong
   * to the next session.
   */
  private lifecycleStatus?: {
    sessionId: string;
    tag: RemoteDelegationLifecycleTagMetadata;
    status: DroidExecutionStatus;
  };

  /**
   * Tells the daemon a working state for the current session on behalf of its
   * Task children; the protocol adapter registers it.
   */
  private daemonWorkingStatePublisher?: (
    sessionId: string,
    state: DroidWorkingState
  ) => void;

  /**
   * Returns true when the current session is a hidden /btw fork.
   * Cloud sync and auto-title generation should be skipped for such sessions.
   */
  public get isCurrentSessionBtwFork(): boolean {
    return (this.sessionSettings.tags ?? []).some(
      (t) => t.name === SESSION_TAG_BTW_FORK
    );
  }

  /** Whether the current session is excluded from session sync and Local Signals. */
  private get isCurrentSessionCloudSyncExcluded(): boolean {
    return isSessionCloudSyncExcluded(this.sessionSettings.tags);
  }

  /** Whether cloud session sync is permitted for the current session. */
  public get isCurrentSessionCloudSyncEligible(): boolean {
    return this.cloudSessionSync && !this.isCurrentSessionCloudSyncExcluded;
  }

  /**
   * The exclusion of a session that may no longer be current, from its
   * in-memory tags while current and otherwise from the settings saved next to
   * its transcript.
   */
  public isSessionCloudSyncExcludedAt(
    sessionId: string,
    sessionPath: string
  ): boolean {
    if (sessionId === this.currentSessionId) {
      return this.isCurrentSessionCloudSyncExcluded;
    }
    return isSessionCloudSyncExcluded(
      this.readSavedSessionTags(sessionId, sessionPath)
    );
  }

  private readSavedSessionTags(
    sessionId: string,
    sessionPath: string
  ): SessionTag[] | undefined {
    return readSessionSettings(
      path.join(path.dirname(sessionPath), `${sessionId}.settings.json`)
    )?.tags;
  }

  /** Whether cloud session sync is permitted for a session addressed by id. */
  public isSessionCloudSyncEligible(
    sessionId: string,
    sessionPath: string
  ): boolean {
    if (sessionId === this.currentSessionId) {
      return this.isCurrentSessionCloudSyncEligible;
    }
    const tags = this.readSavedSessionTags(sessionId, sessionPath);
    return isCloudSessionSyncEnabled() && !isSessionCloudSyncExcluded(tags);
  }

  // Current session's runtime working directory
  private currentSessionCwd: string | undefined = undefined;

  // Directory holding the current session's transcript and settings. It is
  // fixed when the session becomes active; lastCwd changes never move it.
  private currentSessionStorageDir: string | undefined = undefined;

  // When true, the current session's file lives in the btw directory and all
  // reads/writes should target that directory instead of a project-dir path.
  private currentSessionInBtwDir = false;

  // Mission ID for decomposition worker sessions (links worker to its mission)
  private currentDecompMissionId: string | undefined = undefined;

  // Canonical mission id (state.json `mis_…`) for the active mission session,
  // resolved from the mission state file and surfaced to telemetry as the
  // ambient `missionId` tag. Tracked alongside the baseSessionId it belongs to
  // so a stale value is never attributed to a different active session.
  private currentMissionStateId: string | null = null;

  private currentMissionStateIdBaseSession: string | null = null;

  // Session type for decomposition sessions (orchestrator or worker)
  private currentDecompSessionType: DecompSessionType | undefined = undefined;

  // Client surface the current session belongs to (TUI, desktop, web, ...).
  // Set on create/load so prompting can be tailored per surface.
  private currentSessionOrigin: SessionOrigin | undefined = undefined;

  // When true, permission requests in this session are auto-rejected instead of
  // being forwarded to a user/approver (headless: workers, automations,
  // `droid exec`, and subagents under such a parent). Set on
  // create/load and inherited by spawned children via their initialize/load
  // params. Defaults to false (forwarded) so a session is treated as having an
  // approver unless a headless entry point opts in. Read by the
  // delegated-session permission gate to decide whether a subagent forwards its
  // prompts or auto-rejects them.
  private currentSessionAutoRejectPermissionRequests = false;

  // Runtime-only session policy. Internal reloads and spawned continuations
  // preserve it without persisting it to the session transcript.
  private currentSessionDisableBuiltinSkills = false;

  // Process-level floor used by interactive CLI startup flags. Unlike the
  // per-session value, this remains active when the TUI switches sessions.
  private processDisableBuiltinSkills = false;

  // Platform source / location metadata for delegated sessions. Held in
  // memory (set on create/load) so subagent spawns can inherit the parent's
  // origin attribution.
  private currentSessionSource: SessionSource | undefined = undefined;

  private currentSessionLocation: SessionLocation | undefined = undefined;

  // Session settings for the current session
  private sessionSettings: SessionSettings = {};

  private missionV2IdentityCache:
    | {
        tags: SessionTag[] | undefined;
        identity: MissionV2SessionTagMetadata | undefined;
      }
    | undefined;

  // A droid on another machine shown in this TUI. Its files live on that
  // machine, so while it is current nothing local is read or written for it.
  private remoteSessionView: DroidSession | undefined;

  private readonly pendingSessionSettingsWrites = new Map<
    string,
    Promise<void>
  >();

  getCodeChannelDiffConfig(
    sessionId: string
  ): CodeChannelDiffConfig | undefined {
    return this.currentSessionId === sessionId
      ? this.sessionSettings.codeChannelDiff
      : undefined;
  }

  setCodeChannelDiffConfig(
    sessionId: string,
    config: CodeChannelDiffConfig
  ): void {
    if (this.currentSessionId !== sessionId) return;
    this.sessionSettings.codeChannelDiff = config;
    this.saveSessionSettings({
      async: false,
      shouldSyncToCloud: false,
      throwOnSyncError: true,
    });
    this.emitSessionSettingsChanged();
  }

  // Sessions that surfaced a Factory-displayable credit/usage-limit 402 whose
  // limit has not yet cleared. A fresh AgentLoop is constructed for every user
  // turn, so this latch must live on the singleton (not the loop) for the next
  // successful turn to post a recovery note. In-memory only: a daemon restart
  // simply forgets the latch, which self-heals on the next successful turn.
  private readonly creditLimit402SessionIds = new Set<string>();

  // Effective mission settings for the current session/mission.
  private currentMissionSettings: MissionModelSettings | undefined = undefined;

  private currentMissionSettingsMissionId: string | undefined = undefined;

  private missionStandardRestorePendingSessionId: string | undefined =
    undefined;

  private daemonStandardRestorePending:
    | { sessionId: string; pending: boolean }
    | undefined = undefined;

  // Token usage tracking for the current session
  private sessionTokenUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    thinkingTokens: 0,
    factoryCredits: 0,
  };

  // Latest provider-reported usage used by threshold compaction (not accumulated).
  private lastCallTokenUsage: LastCallTokenUsage =
    createEmptyLastCallTokenUsage();

  // Running per-request time-to-first-token accumulator (ms) for the current
  // run. Kept in memory only and surfaced as a mean for exec/eval metrics; a
  // running (sum, count) avoids retaining every sample for the process lifetime.
  private ttftSumMs = 0;

  private ttftCount = 0;

  private sessionTokenUsageTimer: NodeJS.Timeout | null = null;

  private disposed = false;

  private readonly heldCreateSources = new Map<string, HeldCreateSource>();

  private readonly sessionStartHookExecutions = new Set<{
    abortController: AbortController;
    settled: Promise<void>;
  }>();

  private lastSessionTokenUsageJson = '';

  // Latest cumulative usage reported by remote-computer child sessions via
  // AGENT_TURN_COMPLETED notifications. Remote children have no local
  // session-settings file, so this is the only local source of their usage.
  private readonly remoteChildInclusiveTokenUsage = new Map<
    string,
    TokenUsage
  >();

  // Track whether the current session was resumed (loaded from disk)
  // Used to determine if we need to inject fresh system info on the first message
  private wasSessionResumed: boolean = false;

  // A compaction-truncated load hydrates only the transcript after the
  // compaction anchor, which can hold no visible user message even though the
  // user has taken turns. Remembered so first-turn detection does not have to
  // trust the in-memory history alone.
  private historyTruncatedAtCompaction: boolean = false;

  /**
   * The current session's prompt cache key as this process holds it, from
   * its first main-agent request until the session ends here.
   */
  private promptCacheKeyLease:
    | {
        sessionId: string;
        turn: PromptCacheTurn;
        usedAt: number;
        held: Promise<{ key: string; owner: string } | undefined>;
      }
    | undefined;

  private outputStyleSessionSnapshot: OutputStyleSessionSnapshot | undefined;

  // Set on entering Spec mode so the next request re-asserts the reminder even if
  // an earlier copy still lingers in history.
  private pendingSpecModeReminder: boolean = false;

  // Set on a manual exit from Spec mode; tool exits use setAutonomyMode and
  // announce themselves, so they leave this unset.
  private pendingSpecModeExitReminder: boolean = false;

  // Preserve the model's starting mode while multiple toggles await delivery.
  private specModeBeforePendingReminder: boolean | undefined;

  // Track whether a full system info refresh is needed on the next LLM turn
  // after the session working directory changes mid-session.
  private needsSystemInfoRefresh: boolean = false;

  // Pending SessionStart hook context for the next user-submitted turn.
  private pendingSessionStartContext: string | null = null;

  // Guard to prevent SessionEnd hooks from firing twice (e.g. /quit direct call + shutdown coordinator)
  private sessionEndHooksExecuted: boolean = false;

  private sessionEndListenersNotified = false;

  private readonly sessionEndListeners = new Set<SessionEndListener>();

  private readonly sessionDiscoveryIndex: SessionDiscoveryIndex;

  constructor() {
    this.sessionsDir = path.join(
      getFactoryHome(),
      getFactoryDirName(),
      'sessions'
    );
    this.ensureSessionsDirectory();
    this.sessionDiscoveryIndex = new SessionDiscoveryIndex(this.sessionsDir);
    setMissionSessionTagsSource(() => this.sessionSettings.tags);
    const scope = getAgentRuntimeScope();
    if (scope) {
      // Register an existing owner, never construct services on the telemetry hot path.
      scope.telemetryContext.missionIdProvider = () =>
        this.getActiveMissionStateId() ?? undefined;
      scope.telemetryContext.missionV2IdentityProvider = () =>
        this.getMissionV2Identity();
    }
  }

  /**
   * Load the saved autonomy/interaction mode from global settings.
   * Should be called once during startup (after SettingsService is ready).
   */
  public initializeAutonomyFromGlobalDefaults(): void {
    try {
      const svc = getSettingsService();
      const resolved = resolveInteractionSettingsWithLegacyFallback({
        interactionMode: svc.getInteractionMode(),
        autonomyLevel: svc.getAutonomyLevel(),
        autonomyMode: svc.getAutonomyMode(),
      });
      const mode = resolved.interactionMode ?? DroidInteractionMode.Auto;
      const level = resolved.autonomyLevel ?? AutonomyLevel.Off;
      const cappedLevel = applyMaxAutonomyLevel(level);

      this.sessionSettings.autonomyLevel = cappedLevel;
      this.sessionSettings.interactionMode = mode;
      this.sessionSettings.autonomyMode = deriveAutonomyMode(mode, cappedLevel);
      // Snapshot what startup derived so a later cloud session-defaults
      // arrival can tell "still on startup defaults" from "user or loaded
      // session changed autonomy" and only re-derive the former.
      this.autonomyDefaultsSnapshot = {
        autonomyLevel: cappedLevel,
        interactionMode: mode,
        autonomyMode: this.sessionSettings.autonomyMode,
      };

      if (cappedLevel !== level) {
        const clampedMode = deriveAutonomyMode(mode, cappedLevel);
        getSettingsService().setAutonomyMode(clampedMode);
      }
    } catch (_error) {
      // Keep defaults if settings can't be loaded
    }
  }

  /**
   * Re-derives autonomy from global defaults when the session still sits on
   * the exact values startup derived — the detached cloud session-defaults
   * pull may rewrite those defaults after autonomy initialization. Any
   * divergence (user change, loaded session) makes this a no-op; loading a
   * session clears the snapshot so persisted autonomy is never overwritten.
   */
  private reapplyGlobalAutonomyDefaultsIfUntouched(): void {
    const snapshot = this.autonomyDefaultsSnapshot;
    if (!snapshot) return;
    if (
      this.sessionSettings.autonomyLevel !== snapshot.autonomyLevel ||
      this.sessionSettings.interactionMode !== snapshot.interactionMode ||
      this.sessionSettings.autonomyMode !== snapshot.autonomyMode
    ) {
      return;
    }
    this.initializeAutonomyFromGlobalDefaults();
  }

  /**
   * Single transition point for the SessionService's active session.
   *
   * All callers that change which session is currently "active" in the TUI
   * (`createSessionWithId`, `forkSession` non-preserve branch, `loadSession`)
   * must route through this helper so the terminal tab title stays in sync
   * with `currentSessionId`. Other per-session bookkeeping (lastMessageId,
   * decomp metadata, etc.) is handled by the individual callers because their
   * inputs differ.
   *
   * Title is optional: callers pass `undefined` when no title is available
   * (e.g. corrupted-then-recreated session), and the tab shows the default
   * title instead of keeping the previous session's.
   */
  private setActiveSession(params: {
    sessionId: string;
    cwd: string | undefined;
    storageDir?: string;
    hostId?: string;
    title: string | null | undefined;
    historyTruncatedAtCompaction: boolean;
  }): void {
    this.setCurrentSessionId(params.sessionId);
    this.currentSessionCwd = params.cwd;
    this.currentSessionStorageDir =
      params.storageDir ?? this.getSessionsDirectory(params.cwd);
    this.currentSessionHostId = params.hostId;
    this.historyTruncatedAtCompaction = params.historyTruncatedAtCompaction;
    this.outputStyleSessionSnapshot = undefined;
    setTerminalTabTitle(params.title);
  }

  private setCurrentSessionId(sessionId: string | null): void {
    if (this.remoteSessionView?.id !== sessionId) {
      this.remoteSessionView = undefined;
    }
    if (this.currentSessionId !== sessionId) {
      this.closeResponsesWsSession();
      if (this.currentSessionId) {
        this.releaseHeldDaemonIdle(
          this.currentSessionId,
          DaemonIdleReleaseReason.SessionSwitch
        );
      }
      this.missionAgentChildStatus.currentSessionChanged();
    }
    const previousSessionId = this.currentSessionId;
    if (previousSessionId && previousSessionId !== sessionId) {
      void this.releaseMissionAgentChildren(previousSessionId);
      getRemoteDelegationService().clearSession(previousSessionId);
    }
    this.currentSessionId = sessionId;
    if (previousSessionId) this.pruneDroidStatusLane(previousSessionId);
    setCustomerTelemetrySessionId(sessionId);
    setConnectorAmbientSessionId(sessionId);
  }

  private refreshProviderRouting({
    refreshRouting,
  }: {
    refreshRouting: boolean;
  }): void {
    if (!refreshRouting || getFlag(FactoryFeatureFlags.AutoProviderRouting)) {
      void fetchFeatureFlags({ refreshRouting }).catch((error) => {
        logWarn(
          '[Session] Failed to refresh provider routing during activation',
          {
            reason: 'routing-refresh-failed',
            errorName: getErrorKind(error),
          }
        );
      });
    }
  }

  /**
   * Whether a model switch crosses an API provider boundary. Only provider
   * switches re-snapshot the environment block: they already break the prompt
   * cache, while a same-provider switch would spend a full prefix
   * invalidation just to update the block's `Model:` line.
   */
  private isProviderChangingModelSwitch(
    previousModel: string | undefined,
    nextModel: string | undefined
  ): boolean {
    // Unknown baseline: refresh conservatively rather than risk a stale block.
    if (!previousModel || !nextModel) return true;
    return (
      getTuiModelConfig(previousModel).modelProvider !==
      getTuiModelConfig(nextModel).modelProvider
    );
  }

  /**
   * Drop the cached routed pick when the set of router ids configured across
   * the two model slots changes: a slot leaving the routers, moving between
   * router ids (auto <-> auto-fast, whose candidate sets differ), or a second
   * router id joining via the other slot all make the cached decision
   * unsound for at least one slot — the next turn re-routes against the
   * right candidate set. The pick survives only slot changes that leave the
   * configured router ids exactly as they were.
   */
  private invalidateFactoryRouterPickOnModelChange(args: {
    previousConfigured: string | undefined;
    nextConfigured: string;
    otherSlotConfigured: string | undefined;
  }): void {
    const routerIds = (...ids: Array<string | undefined>): Set<string> =>
      new Set(
        ids.filter((id): id is string => id !== undefined && isRouterModel(id))
      );
    const before = routerIds(args.previousConfigured, args.otherSlotConfigured);
    const after = routerIds(args.nextConfigured, args.otherSlotConfigured);
    const sameRouters =
      before.size === after.size && [...before].every((id) => after.has(id));
    if (sameRouters && after.size > 0) return;
    this.sessionSettings.effectiveFactoryRouterModel = undefined;
  }

  public setModel(model: string, reasoningEffort?: ReasoningEffort): void {
    const previousModel = this.getModel();
    const previousConfigured = this.sessionSettings.model;
    const effectiveModel = resolveIfFactoryRouterOrFallback(model, {
      slotLabel: 'model',
      sessionId: this.currentSessionId ?? undefined,
    });
    const validation = this.validateSelectedModelAccess(effectiveModel);
    if (!validation.allowed) {
      throw new MetaError('Model not allowed by organization policy', {
        modelId: effectiveModel,
      });
    }
    this.sessionSettings.model = effectiveModel;
    this.sessionSettings.refusalPin = undefined;
    this.releaseStandardModelToRestoreUnlessDroidCore('main', effectiveModel);
    this.invalidateFactoryRouterPickOnModelChange({
      previousConfigured,
      nextConfigured: effectiveModel,
      otherSlotConfigured: this.sessionSettings.specModeModel,
    });
    if (reasoningEffort) {
      this.sessionSettings.reasoningEffort = clampReasoningEffortForModel(
        effectiveModel,
        reasoningEffort
      );
    } else if (this.sessionSettings.reasoningEffort !== undefined) {
      // No explicit effort was passed, but the session already has one.
      // Re-clamp it against the new model so callers that switch the model
      // without supplying an effort (e.g. enforceOrgModelPolicyOnLoad and
      // enforceProviderLockOnLoad) cannot leave the session with an effort
      // value that is invalid for the newly-selected model.
      this.sessionSettings.reasoningEffort = clampReasoningEffortForModel(
        effectiveModel,
        this.sessionSettings.reasoningEffort
      );
    }
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
      if (this.isProviderChangingModelSwitch(previousModel, effectiveModel)) {
        this.markSystemInfoRefreshNeeded();
      }
    }
    cancelAllPromptCachePromotions();
    this.emitSessionSettingsChanged();
  }

  private validateSelectedModelAccess(modelId: string): ModelValidationResult {
    const settingsService = getSettingsService();
    return this.isViewingRemoteSession()
      ? settingsService.validateRemoteSessionModelAccess(modelId)
      : settingsService.validateModelAccess(modelId);
  }

  public setReasoningEffort(effort: ReasoningEffort): void {
    const model = this.getModel();
    this.sessionSettings.reasoningEffort = clampReasoningEffortForModel(
      model,
      effort
    );
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    cancelAllPromptCachePromotions();
    this.emitSessionSettingsChanged();
  }

  /**
   * Keep SettingsManager's automation skills source pointed at the scaffold
   * directory of the automation owning the active session. Run sessions carry
   * an `automation`/`type: 'run'` tag; its automation id resolves to a local
   * scaffold path, so the session loads `<automation>/skills` regardless of
   * how it is hosted (run-now, scheduled child, resume, re-open) or where its
   * cwd points (a configured `workingDirectory` moves cwd off the scaffold).
   * Sessions without the tag clear the source; sessions whose automation is
   * not hosted on this machine get no automation source.
   */
  private syncAutomationSkillSource(): void {
    const runTag = this.sessionSettings.tags?.find(
      (tag) =>
        tag.name === 'automation' &&
        String(tag.metadata?.type ?? '') === 'run' &&
        tag.metadata?.automationId !== undefined
    );
    const automationId = runTag
      ? String(runTag.metadata?.automationId)
      : undefined;

    void (async () => {
      let automationPath: string | undefined;
      if (automationId) {
        const { automations } = await discoverAllAutomations(
          getAgentWorkingDirectory()
        );
        automationPath = automations.find(
          (automation) =>
            automation.isValid &&
            (automation.config.id === automationId ||
              automation.id === automationId)
        )?.path;
      }
      getAgentSettingsManager().setSessionAutomationPath(automationPath);
    })().catch((error: unknown) => {
      logWarn('[Session] Failed to sync automation skill source', {
        sessionId: this.currentSessionId ?? undefined,
        cause: error,
      });
    });
  }

  /**
   * Appends artifacts the session created (see `SessionArtifact`) to the
   * current session, deduping by id. Persists to the session's settings file
   * and syncs the cumulative list to the session's cloud record.
   */
  public recordSessionArtifacts(
    sessionId: string,
    artifacts: readonly SessionArtifact[]
  ): void {
    if (!this.currentSessionId || this.currentSessionId !== sessionId) return;
    if (artifacts.length === 0) return;
    const previousArtifacts = this.sessionSettings.artifacts;
    const merged = mergeSessionArtifacts(previousArtifacts, artifacts);
    if (!merged.changed) return;
    this.sessionSettings.artifacts = merged.artifacts;
    logInfo('[SessionService] Recorded session artifacts', {
      sessionId,
      count: merged.artifacts.length,
    });
    // The settings save already syncs settings, but artifacts are omitted from
    // that projection and travel through their own lane.
    this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    if (this.isCurrentSessionCloudSyncEligible) {
      void getCloudSyncService().syncSessionArtifacts(
        sessionId,
        merged.artifacts,
        { consent: this.getCloudSyncConsent() }
      );
      this.subscribeCreatedPullRequestsToAutofix(
        sessionId,
        previousArtifacts,
        merged.artifacts
      );
    }
    // Clients hold artifacts as session state, so ship the cumulative list
    // rather than making them reload the session or parse tool results.
    agentEventBus.emit(AgentEvent.SettingsUpdated, {
      settings: { artifacts: [...merged.artifacts] },
      sessionId,
    });
  }

  /**
   * Subscribes GitHub PRs and GitLab MRs this mission agent just created.
   * Diffing against the previously recorded list (which is persisted and
   * reloaded on resume) makes this fire once per PR, including when a PR first
   * recorded as viewed is later upgraded to created.
   */
  private subscribeCreatedPullRequestsToAutofix(
    sessionId: string,
    previous: readonly SessionArtifact[] | undefined,
    current: readonly SessionArtifact[]
  ): void {
    const isCreatedPullRequest = (artifact: SessionArtifact): boolean =>
      artifact.action === SessionArtifactAction.Create &&
      (artifact.provider === SessionArtifactProvider.GitHub ||
        artifact.provider === SessionArtifactProvider.GitLab) &&
      artifact.kind === SessionArtifactKind.PullRequest;
    const alreadyCreated = new Set(
      (previous ?? [])
        .filter(isCreatedPullRequest)
        .map((artifact) => artifact.id)
    );
    const created = current.filter(
      (artifact) =>
        isCreatedPullRequest(artifact) && !alreadyCreated.has(artifact.id)
    );
    if (
      created.length === 0 ||
      !getFlag(FactoryFeatureFlags.PrAutofix) ||
      !isMissionV2AgentSession(this.sessionSettings.tags)
    ) {
      return;
    }
    for (const artifact of created) {
      void getCloudSyncService().subscribePrAutofix(sessionId, artifact.url, {
        consent: this.getCloudSyncConsent(),
      });
    }
  }

  public getSessionArtifacts(): readonly SessionArtifact[] {
    return this.sessionSettings.artifacts ?? [];
  }

  /**
   * Records artifacts the user linked in a message they typed. Reminder and
   * notification blocks (injected context, skill and command bodies) travel
   * in the same message but are not what the user typed, so their links are
   * not mentions.
   */
  private recordMentionedSessionArtifacts(
    sessionId: string,
    message: FactoryDroidMessage
  ): void {
    try {
      const typedText = message.content
        .flatMap((block) =>
          block.type === MessageContentBlockType.Text
            ? [stripUserMessageSystemBlocks(block.text)]
            : []
        )
        .join('\n');
      this.recordSessionArtifacts(
        sessionId,
        findSessionArtifactMentions(typedText)
      );
    } catch (error) {
      // The message is already persisted; tracking must not fail its append.
      logWarn('[SessionService] Failed to record mentioned artifacts', {
        cause: error,
        sessionId,
      });
    }
  }

  public setTags(incomingTags: SessionTag[] | undefined): void {
    const tags = this.keepMissionV2LedgerOn(incomingTags);
    logInfo('[SessionService] setTags called', {
      sessionId: this.currentSessionId ?? undefined,
      sessionTags: serializeSessionTagsForLog(tags),
      previousTags: serializeSessionTagsForLog(this.sessionSettings.tags),
    });
    this.sessionSettings.tags = tags;
    // Update derived decomp session type based on tags
    const missionTagMetadata = getMissionSessionTagMetadata(tags);
    if (missionTagMetadata) {
      this.currentDecompSessionType = missionTagMetadata.role;
      this.currentDecompMissionId = missionTagMetadata.missionId;
      logInfo('[SessionService] Updated decomp session type from tags', {
        sessionId: this.currentSessionId ?? undefined,
        type: this.currentDecompSessionType,
      });
      // Resolve the canonical mission id for the ambient telemetry tag (worker
      // sessions learn their mission only via this tag).
      this.currentMissionStateId = null;
      this.currentMissionStateIdBaseSession = null;
      void this.refreshMissionStateId();
    } else {
      this.currentDecompSessionType = undefined;
      this.currentDecompMissionId = undefined;
      this.currentMissionStateId = null;
      this.currentMissionStateIdBaseSession = null;
    }
    if (this.currentSessionId) {
      // Tags include worker outcomes. A settings RPC must not acknowledge
      // them before they are durable: its owner may immediately close us.
      this.saveSessionSettings({
        async: false,
        shouldSyncToCloud: true,
        throwOnSyncError: true,
      });
      // The daemon lists sessions from the index, whose row carries the tags,
      // and a settings write does not reach the index on its own.
      const sessionPath = this.isViewingRemoteSession()
        ? null
        : this.resolveSessionEventPath(this.currentSessionId);
      if (sessionPath) {
        this.sessionDiscoveryIndex.noteSessionSettingsMutation({
          sessionId: this.currentSessionId,
          sessionPath,
        });
      }
    }
    this.emitSessionSettingsChanged();
    this.syncAutomationSkillSource();
  }

  /**
   * Ledger never turns off. A client that rebuilds the tags from a copy taken
   * before Ledger was turned on elsewhere would otherwise drop it.
   */
  private keepMissionV2LedgerOn(
    tags: SessionTag[] | undefined
  ): SessionTag[] | undefined {
    const previous = getMissionV2SessionTagMetadata(this.sessionSettings.tags);
    const next = getMissionV2SessionTagMetadata(tags);
    if (
      !isMissionV2LedgerOn(previous) ||
      isMissionV2LedgerOn(next) ||
      next?.missionId !== previous?.missionId
    ) {
      return tags;
    }
    return enableMissionV2Ledger(tags);
  }

  /**
   * Marks the current session for a skill whose runs are attributed to it:
   * the first builtin review skill adds the `code-review` tag. A session
   * droid-action started already carries the tag with the pass it runs,
   * which is kept. Best effort: the skill runs whether or not its session
   * could be marked.
   */
  public tagSkillInvocation(
    skillName: string,
    location: SkillLocation | undefined
  ): void {
    if (
      location !== SkillLocation.Builtin ||
      !REVIEW_SKILL_NAMES.has(skillName)
    ) {
      return;
    }
    if (!this.currentSessionId || this.isViewingRemoteSession()) return;
    const tags = this.sessionSettings.tags ?? [];
    if (tags.some((tag) => tag.name === SESSION_TAG_CODE_REVIEW)) return;
    try {
      this.setTags([
        ...tags,
        {
          name: SESSION_TAG_CODE_REVIEW,
          metadata: {
            source: CODE_REVIEW_SOURCE_BUILTIN_SKILL,
            skill: skillName,
          },
        },
      ]);
    } catch (error) {
      logWarn('[SessionService] Failed to tag the review skill invocation', {
        cause: error,
        sessionId: this.currentSessionId,
      });
    }
  }

  /**
   * Syncs droid execution status to the cloud.
   * Called when the agent starts/stops processing in TUI mode.
   */
  public syncDroidStatusToCloud(
    status: DroidExecutionStatus,
    pid: number | null = null
  ): void {
    const sessionId = this.currentSessionId;
    const missionWakeLockService = getMissionExecutionWakeLockService();

    if (status === DroidExecutionStatus.Idle && sessionId) {
      missionWakeLockService.release({ sessionId });
    } else if (
      status === DroidExecutionStatus.Running &&
      getSettingsService().getKeepSystemAwakeDuringMissions() &&
      sessionId
    ) {
      const missionId = this.getDecompMissionId();
      if (missionId) {
        missionWakeLockService.acquire({ sessionId, missionId });
      }
    }

    if (!sessionId || this.isCurrentSessionCloudSyncExcluded) {
      return;
    }

    if (status === DroidExecutionStatus.Running) {
      this.missionAgentChildStatus.ownTurnStarted(sessionId);
    } else if (status === DroidExecutionStatus.Idle) {
      if (
        this.missionAgentChildStatus.ownTurnEnded({
          sessionId,
          activity: this.readBackgroundChildActivity(sessionId),
          now: Date.now(),
        }) === MissionAgentChildStatusAction.PublishRunning
      ) {
        this.publishRunningForChildren(sessionId);
        return;
      }
      // The server drops a session's attention with the Idle status.
      this.sessionAttention = undefined;
    }
    this.postLifecycleDroidStatus(sessionId, status);
    void this.publishDroidStatus({ sessionId, status, pid });
  }

  /**
   * Lifecycle-enrolled delegations report status through the lifecycle
   * endpoint regardless of the cloud-session-sync setting; for sync-off orgs
   * it is the backend's only view of the run (e.g. Jira's idle handshake),
   * and a persistent worker's slot is freed on its Idle, so it carries the
   * status the session's children decide, never the bare turn's.
   */
  private postLifecycleDroidStatus(
    sessionId: string,
    status: DroidExecutionStatus,
    tag = getRemoteDelegationLifecycleTag(this.sessionSettings.tags)
  ): void {
    if (!tag) {
      return;
    }
    this.lifecycleStatus = { sessionId, tag, status };
    void getRemoteDelegationService().postDroidStatus(
      { sessionId, tag },
      status
    );
  }

  /**
   * Posts the Idle owed to a lifecycle stream that reads the session as
   * Running, under the enrollment that Running was posted with.
   */
  private postLifecycleIdleIfRunning(sessionId: string): void {
    const lifecycle = this.lifecycleStatus;
    if (
      lifecycle?.sessionId === sessionId &&
      lifecycle.status === DroidExecutionStatus.Running
    ) {
      this.postLifecycleDroidStatus(
        sessionId,
        DroidExecutionStatus.Idle,
        lifecycle.tag
      );
    }
  }

  /**
   * Missions 2.0 agents publish what they work on for the orchestrator's
   * roster; a single-machine orchestrator reads the daemon instead.
   */
  private publishesMissionAgentStatus(): boolean {
    if (this.isCurrentSessionCloudSyncExcluded) {
      return false;
    }
    const identity = getMissionV2SessionTagMetadata(this.sessionSettings.tags);
    return (
      identity?.kind === MissionV2SessionKind.Agent &&
      getMissionStorageMode(identity) !==
        MissionStorageMode.SyncOffSingleMachine
    );
  }

  /**
   * Cloud Sync sessions publish what they wait on for other clients' Droids
   * views, and multi-machine mission agents for the orchestrator's roster.
   * Only mission agents roll up a Task child's permission wait and stay
   * Running while children run (see {@link publishesChildKeptStatus});
   * other sessions publish their own prompts only.
   */
  private publishesSessionAttention(): boolean {
    return (
      this.isCurrentSessionCloudSyncEligible ||
      this.publishesMissionAgentStatus()
    );
  }

  private getSessionAttentionState(
    sessionId: string
  ): NonNullable<SessionService['sessionAttention']> {
    const state =
      this.sessionAttention?.sessionId === sessionId
        ? this.sessionAttention
        : {
            sessionId,
            published: null,
            desired: null,
            requested: false,
            repost: false,
            posting: false,
          };
    this.sessionAttention = state;
    return state;
  }

  /** A child's permission wait outranks the agent's own question. */
  private resolveSessionAttention(
    state: NonNullable<SessionService['sessionAttention']>
  ): MissionAgentAttention | null {
    const childPermission = this.missionAgentChildStatus.childPermission(
      state.sessionId
    );
    return childPermission &&
      state.desired?.kind !== MissionAgentAttentionKind.Permission
      ? childPermission
      : state.desired;
  }

  /** Keeps an agent whose own turn is idle Running while a direct child runs. */
  private publishRunningForChildren(sessionId: string): void {
    // The lifecycle stream still reads the turn's Running unless the turn's
    // Idle went out before the children started.
    if (
      this.lifecycleStatus?.sessionId !== sessionId ||
      this.lifecycleStatus.status !== DroidExecutionStatus.Running
    ) {
      this.postLifecycleDroidStatus(sessionId, DroidExecutionStatus.Running);
    }
    if (!this.publishesMissionAgentStatus()) {
      // Attention belongs to the orchestrator's roster; an automation run
      // posts the bare status the backend's run lifecycle reads.
      void this.publishDroidStatus({
        sessionId,
        status: DroidExecutionStatus.Running,
        pid: process.pid,
      }).then((accepted) => {
        if (!accepted) {
          this.missionAgentChildStatus.runningRejected(sessionId);
        }
      });
      return;
    }
    const state = this.getSessionAttentionState(sessionId);
    // The agent's own prompts end with its turn.
    state.desired = null;
    state.repost = true;
    state.requested = true;
    void this.publishSessionAttention(state);
  }

  /**
   * The tracker of this agent's Task children registers how to read their
   * activity; the returned function unregisters it.
   */
  public registerBackgroundChildActivitySource(
    source: (parentSessionId: string) => BackgroundChildActivity
  ): () => void {
    this.backgroundChildActivitySource = source;
    return () => {
      if (this.backgroundChildActivitySource === source) {
        this.backgroundChildActivitySource = undefined;
      }
    };
  }

  /**
   * Whether this process reports its direct Task children's work as its own
   * status: a Missions 2.0 agent does for the orchestrator's roster, and an
   * automation run does because the backend finalizes the run, and starts
   * what chains onto it, on the session's first Idle. A TUI observes
   * daemon-hosted children too, but only the process running the agent's
   * turns knows whether its own turn is idle.
   */
  private publishesChildKeptStatus(): boolean {
    return (
      getDroidRuntimeService().isAgentProcess() &&
      (this.publishesMissionAgentStatus() ||
        this.publishesAutomationRunStatus())
    );
  }

  /**
   * An automation run publishes the bare status the backend's run lifecycle
   * reads; a run excluded from cloud sync (a hidden fork, a local-only run)
   * publishes nothing, as its own turns do not.
   */
  private publishesAutomationRunStatus(): boolean {
    return (
      !this.isCurrentSessionCloudSyncExcluded &&
      isAutomationRunSession(this.sessionSettings.tags)
    );
  }

  /**
   * An automation run reports its direct Task children's work to the daemon
   * as its own, through the daemon lane of {@link MissionAgentChildStatus}.
   * Unlike the hosted status, a run excluded from cloud sync reports too: the
   * daemon finalizes it all the same.
   */
  private reportsChildrenToDaemon(): boolean {
    return (
      getDroidRuntimeService().isAgentProcess() &&
      isAutomationRunSession(this.sessionSettings.tags)
    );
  }

  /**
   * The protocol adapter registers how to tell the daemon a working state on
   * the session's behalf; the returned function unregisters it.
   */
  public registerDaemonWorkingStatePublisher(
    publish: (sessionId: string, state: DroidWorkingState) => void
  ): () => void {
    this.daemonWorkingStatePublisher = publish;
    return () => {
      if (this.daemonWorkingStatePublisher === publish) {
        this.daemonWorkingStatePublisher = undefined;
      }
    };
  }

  /**
   * The children the session reports to the daemon as its own work: none for
   * a session other than the current one, or where no protocol adapter
   * publishes on its behalf.
   */
  private daemonChildActivity(sessionId: string): BackgroundChildActivity {
    return sessionId === this.currentSessionId &&
      this.daemonWorkingStatePublisher !== undefined &&
      this.reportsChildrenToDaemon()
      ? this.readBackgroundChildActivity(sessionId)
      : NO_BACKGROUND_CHILD_ACTIVITY;
  }

  /**
   * The daemon is about to be told the session's Idle: whether to tell it
   * ExecutingTool instead, holding the Idle until the children settle
   * ({@link syncBackgroundChildActivity}), the daemon is told a working state
   * meanwhile ({@link turnReportedToDaemon}), the host closes
   * ({@link closeBackgroundChildStatus}), or another session becomes current.
   */
  public holdIdleForChildren(sessionId: string): boolean {
    const action = this.missionAgentChildStatus.daemonTurnEnded({
      sessionId,
      activity: this.daemonChildActivity(sessionId),
    });
    if (action === DaemonWorkingStateAction.None) {
      return false;
    }
    logInfo(
      "[SessionService] Holding the automation run's Idle from the daemon while its subagents work",
      { sessionId }
    );
    return true;
  }

  /** Whether the daemon was told ExecutingTool in place of the session's Idle. */
  public isDaemonIdleHeld(sessionId: string): boolean {
    return this.missionAgentChildStatus.isDaemonIdleHeld(sessionId);
  }

  /** The daemon is told a working state of the session's own turn. */
  public turnReportedToDaemon(sessionId: string): void {
    if (this.missionAgentChildStatus.daemonTurnStarted(sessionId)) {
      logInfo(
        "[SessionService] Dropped the automation run's held Idle: the daemon is told a working state",
        { sessionId }
      );
    }
  }

  /**
   * The session's children changed: tells the daemon what that changes about
   * the working state it follows.
   */
  private syncDaemonWorkingState(sessionId: string): void {
    const action = this.missionAgentChildStatus.daemonChildrenChanged({
      sessionId,
      activity: this.daemonChildActivity(sessionId),
    });
    switch (action) {
      case DaemonWorkingStateAction.None:
        return;
      case DaemonWorkingStateAction.ReportExecutingTool:
        logInfo(
          "[SessionService] Holding the automation run's Idle from the daemon for a subagent that started while it was idle",
          { sessionId }
        );
        this.daemonWorkingStatePublisher?.(
          sessionId,
          DroidWorkingState.ExecutingTool
        );
        return;
      case DaemonWorkingStateAction.ReportIdle:
        this.reportHeldDaemonIdle(
          sessionId,
          DaemonIdleReleaseReason.SubagentsSettled
        );
        return;
      default:
        assertNever(action);
    }
  }

  private reportHeldDaemonIdle(
    sessionId: string,
    reason: DaemonIdleReleaseReason
  ): void {
    logInfo(
      "[SessionService] Reported the automation run's held Idle to the daemon",
      {
        sessionId,
        reason,
      }
    );
    this.daemonWorkingStatePublisher?.(sessionId, DroidWorkingState.Idle);
  }

  /**
   * The Idle held from the daemon for the session's children goes out now,
   * whatever they still do: the host is closing, or another session becomes
   * current and this one's state is dropped.
   */
  private releaseHeldDaemonIdle(
    sessionId: string,
    reason: Exclude<
      DaemonIdleReleaseReason,
      DaemonIdleReleaseReason.SubagentsSettled
    >
  ): void {
    if (this.missionAgentChildStatus.releaseDaemonIdle(sessionId)) {
      this.reportHeldDaemonIdle(sessionId, reason);
    }
  }

  private readBackgroundChildActivity(
    sessionId: string
  ): BackgroundChildActivity {
    if (
      !this.backgroundChildActivitySource ||
      !(this.publishesChildKeptStatus() || this.reportsChildrenToDaemon())
    ) {
      return NO_BACKGROUND_CHILD_ACTIVITY;
    }
    const activity = this.backgroundChildActivitySource(sessionId);
    if (!isAutomationRunSession(this.sessionSettings.tags)) {
      return activity;
    }
    return {
      // A run's Idle is terminal, so it also waits for a finished child's
      // completion turn, and for the result of a background Script that
      // called Task, which would otherwise start after the run was closed.
      running:
        activity.running || activity.completionOwed || activity.scriptOwed,
      // Attention belongs to a mission orchestrator's roster; a run that is
      // not a mission agent has none, so a child's permission wait is only
      // work to it.
      waitingForPermission:
        activity.waitingForPermission && this.publishesMissionAgentStatus(),
      completionOwed: activity.completionOwed,
      scriptOwed: activity.scriptOwed,
    };
  }

  /**
   * A mission agent's direct Task children may have changed; reads their
   * activity and publishes whatever that changes about the agent's status.
   * Their tracker keeps no record of what was reported, so repeats are normal.
   */
  public syncBackgroundChildActivity(parentSessionId: string): void {
    if (parentSessionId !== this.currentSessionId) {
      return;
    }
    this.syncDaemonWorkingState(parentSessionId);
    if (!this.publishesChildKeptStatus()) {
      return;
    }
    const action = this.missionAgentChildStatus.childrenChanged({
      sessionId: parentSessionId,
      activity: this.readBackgroundChildActivity(parentSessionId),
      now: Date.now(),
    });
    switch (action) {
      case MissionAgentChildStatusAction.None:
        return;
      case MissionAgentChildStatusAction.PublishRunning:
        this.publishRunningForChildren(parentSessionId);
        return;
      case MissionAgentChildStatusAction.PublishIdle:
        this.sessionAttention = undefined;
        this.postLifecycleIdleIfRunning(parentSessionId);
        void this.publishDroidStatus({
          sessionId: parentSessionId,
          status: DroidExecutionStatus.Idle,
          pid: null,
        });
        return;
      case MissionAgentChildStatusAction.RepostAttention: {
        const state = this.getSessionAttentionState(parentSessionId);
        state.requested = true;
        void this.publishSessionAttention(state);
        return;
      }
      default:
        assertNever(action);
    }
  }

  /**
   * Posts Idle once for a session its children kept Running, before that
   * session's state is dropped. The current settings may belong to the next
   * session, so it posts only after an earlier status for this session passed
   * registration. Cloud sync may still hold that earlier Running for replay,
   * so the Idle goes out even when it was not yet accepted, superseding it.
   */
  private async releaseMissionAgentChildren(sessionId: string): Promise<void> {
    if (!this.missionAgentChildStatus.release(sessionId)) {
      return;
    }
    if (this.sessionAttention?.sessionId === sessionId) {
      this.sessionAttention = undefined;
    }
    this.postLifecycleIdleIfRunning(sessionId);
    await this.publishDroidStatus({
      sessionId,
      status: DroidExecutionStatus.Idle,
      pid: null,
      afterRegisteredPost: true,
    });
  }

  /**
   * The host is closing or exiting: the Idle held from the daemon for the
   * session's children goes out now, whatever they still do, and later child
   * changes decide nothing. The hosted Idle owed for them follows through
   * {@link releaseBackgroundChildStatus}.
   */
  public closeBackgroundChildStatus(): void {
    const sessionId = this.currentSessionId;
    if (!sessionId) {
      return;
    }
    this.missionAgentChildStatus.closeSession(sessionId);
    this.releaseHeldDaemonIdle(sessionId, DaemonIdleReleaseReason.HostClosing);
  }

  /**
   * Posts the Idle owed for children that kept this agent Running before its
   * host closes or exits; process hosts never dispose the service.
   */
  public async releaseBackgroundChildStatus(): Promise<void> {
    const sessionId = this.currentSessionId;
    if (!sessionId) {
      return;
    }
    this.closeBackgroundChildStatus();
    try {
      await withTimeout(
        this.releaseMissionAgentChildren(sessionId),
        SessionService.MISSION_AGENT_RELEASE_TIMEOUT_MS
      );
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
      logWarn(
        '[SessionService] Timed out posting Idle for background children',
        {
          sessionId,
        }
      );
    }
  }

  /**
   * Tells other clients' Droids views and the orchestrator's roster what this
   * session waits on: a permission when one is pending, otherwise a question.
   * A single-machine mission's orchestrator reads the daemon instead, so its
   * sync-off agents publish nothing.
   */
  public syncSessionAttention(kind: MissionAgentAttentionKind | null): void {
    const sessionId = this.currentSessionId;
    if (!sessionId || !this.publishesSessionAttention()) {
      return;
    }
    const state = this.getSessionAttentionState(sessionId);
    const next = nextMissionAgentAttention({
      current: state.desired,
      kind,
      now: Date.now(),
    });
    if (next !== undefined) {
      state.desired = next;
    }
    state.requested = true;
    void this.publishSessionAttention(state);
  }

  /**
   * Posts the latest wanted attention until the server has it. Only an
   * accepted post is recorded, so after a rejected one the next prompt
   * change posts again even when it names the same kind; a change made while
   * a post is in flight is posted after it, and only the latest of several is.
   */
  private async publishSessionAttention(
    state: NonNullable<SessionService['sessionAttention']>
  ): Promise<void> {
    if (state.posting) {
      return;
    }
    state.posting = true;
    try {
      while (this.sessionAttention === state && state.requested) {
        state.requested = false;
        const target = this.resolveSessionAttention(state);
        if (target === state.published && !state.repost) {
          return;
        }
        state.repost = false;
        const accepted = await this.publishDroidStatus({
          sessionId: state.sessionId,
          status: DroidExecutionStatus.Running,
          pid: process.pid,
          attention: target,
        });
        if (accepted) {
          state.published = target;
        } else {
          this.missionAgentChildStatus.runningRejected(state.sessionId);
        }
      }
    } finally {
      state.posting = false;
    }
  }

  /**
   * Resolves true once the server has the status. Sync-off orgs publish only
   * multi-machine mission sessions, after registering them.
   */
  private publishDroidStatus({
    sessionId,
    status,
    pid,
    attention,
    afterRegisteredPost = false,
  }: {
    sessionId: string;
    status: DroidExecutionStatus;
    pid: number | null;
    attention?: MissionAgentAttention | null;
    /**
     * Post only after an earlier post for this session passed registration,
     * instead of registering it from the current settings.
     */
    afterRegisteredPost?: boolean;
  }): Promise<boolean> {
    const needsRegistration = !afterRegisteredPost && !this.cloudSessionSync;
    if (needsRegistration) {
      const identity = getMissionV2SessionTagMetadata(
        this.sessionSettings.tags
      );
      if (
        !identity ||
        getMissionStorageMode(identity) !==
          MissionStorageMode.SyncOffMultiMachine
      ) {
        return Promise.resolve(false);
      }
    }
    let lane = this.droidStatusLanes.get(sessionId);
    if (!lane) {
      lane = { inFlight: 0, tail: Promise.resolve(), registered: false };
      this.droidStatusLanes.set(sessionId, lane);
    }
    const post = async (): Promise<boolean> => {
      if (afterRegisteredPost && !lane.registered) {
        return false;
      }
      try {
        if (needsRegistration) {
          await this.registerMissionV2SessionMetadata();
        }
        lane.registered = true;
        return await getCloudSyncService().syncDroidStatus({
          sessionId,
          status,
          processId: pid,
          attention,
        });
      } catch (error) {
        logWarn('Failed to publish session status', {
          sessionId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return false;
      }
    };
    lane.inFlight += 1;
    // An idle lane posts at once; only a post behind another one waits.
    const run = lane.inFlight === 1 ? post() : lane.tail.then(post);
    const settle = () => {
      lane.inFlight -= 1;
      this.pruneDroidStatusLane(sessionId);
    };
    lane.tail = run.then(settle, settle);
    return run;
  }

  /** Drops a drained lane once its session is no longer current. */
  private pruneDroidStatusLane(sessionId: string): void {
    if (
      sessionId !== this.currentSessionId &&
      this.droidStatusLanes.get(sessionId)?.inFlight === 0
    ) {
      this.droidStatusLanes.delete(sessionId);
    }
  }

  /**
   * Reports a delegated turn's outcome so the originating surface can say
   * the turn failed; otherwise an errored turn just goes idle with no reply.
   */
  public reportRemoteDelegationTurnOutcome(
    sessionId: string,
    reason: AgentTurnCompletionReason
  ): void {
    if (
      sessionId !== this.currentSessionId ||
      this.isCurrentSessionCloudSyncExcluded
    ) {
      return;
    }
    const lifecycleTag = getRemoteDelegationLifecycleTag(
      this.sessionSettings.tags
    );
    if (!lifecycleTag) {
      return;
    }
    void getRemoteDelegationService().postTurnOutcome(
      { sessionId, tag: lifecycleTag },
      reason,
      this.activeUserMessageSource
    );
  }

  /**
   * A mission session uploads what it wrote while its contents did not sync
   * once they do again, so its cloud transcript is whole. Called at each
   * request boundary. While contents do not sync the session is marked; once
   * they do, the whole local transcript is queued again (the server keeps one
   * copy of each message) and the mark cleared. A refusal from the
   * organization is lifted only once its setting is seen to turn back on, so
   * a refusal it does not explain (a Factory restriction) is not retried.
   */
  public async reconcileMissionCloudSync(): Promise<void> {
    const sessionId = this.currentSessionId;
    const tags = this.sessionSettings.tags;
    const identity = getMissionV2SessionTagMetadata(tags);
    // Only an agent follows another session's Cloud Sync.
    if (identity?.kind !== MissionV2SessionKind.Agent) {
      getSettingsService().setMissionCloudSyncAllowed(true);
    }
    if (
      !sessionId ||
      isAirgapEnabled() ||
      !hasMissionV2SessionTag(tags) ||
      isSessionCloudSyncExcluded(tags)
    ) {
      return;
    }
    if (identity?.kind === MissionV2SessionKind.Agent) {
      const orchestratorSyncs = await this.readOrchestratorCloudSync(
        identity.missionId
      );
      if (this.currentSessionId !== sessionId) return;
      getSettingsService().setMissionCloudSyncAllowed(orchestratorSyncs);
      if (
        getMissionV2CloudSync(this.sessionSettings.tags) !== orchestratorSyncs
      ) {
        // Where a resumed agent starts from, before it reads the record again.
        this.sessionSettings.tags = upsertMissionV2SessionTag(
          this.sessionSettings.tags,
          { cloudSync: orchestratorSyncs }
        );
        this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
      }
    }
    this.followMissionCloudSync();
    if (this.transcriptSyncSubscription?.sessionId !== sessionId) {
      this.transcriptSyncSubscription?.unsubscribe();
      this.transcriptSyncSubscription = {
        sessionId,
        unsubscribe: getSettingsService().subscribeToEffectiveSettings(() =>
          this.followMissionCloudSync()
        ),
      };
    }
    if (this.missionBackfillRunning) return;
    const cloudSync = getCloudSyncService();
    if (cloudSync.isContentSyncForbidden(sessionId)) {
      const settings = getSettingsService();
      const orgContentSync = settings.isOrgPolicyAuthoritative()
        ? settings.getOrgSettings().general?.cloudSessionSync
        : undefined;
      if (orgContentSync === false) {
        this.orgContentSyncSeenOff = true;
      } else if (orgContentSync !== undefined && this.orgContentSyncSeenOff) {
        this.orgContentSyncSeenOff = false;
        cloudSync.allowContentSync(sessionId);
      }
    }
    const syncing =
      this.cloudSessionSync && !cloudSync.isContentSyncForbidden(sessionId);
    const pending = this.sessionSettings.cloudSyncBackfillPending === true;
    if (syncing === !pending) return;
    if (!syncing) {
      this.sessionSettings.cloudSyncBackfillPending = true;
      this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
      return;
    }
    this.missionBackfillRunning = true;
    try {
      const events = await this.getAllMessageEvents();
      // Sync may have gone off again while the transcript was read.
      if (
        this.currentSessionId !== sessionId ||
        !this.getCloudSyncConsent().enabled
      ) {
        return;
      }
      void cloudSync.syncMessages(sessionId, toCloudReplayMessages(events), {
        consent: this.getCloudSyncConsent(),
      });
      this.sessionSettings.cloudSyncBackfillPending = undefined;
      this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
    } finally {
      this.missionBackfillRunning = false;
    }
  }

  /**
   * Starts a loaded session's consent from its own tag before anything
   * uploads: an agent follows the orchestrator Cloud Sync that spawn copied,
   * or that it last read, until its next request reads the orchestrator's
   * record. No other session follows another's.
   */
  private followTaggedMissionCloudSync(): void {
    const tags = this.sessionSettings.tags;
    getSettingsService().setMissionCloudSyncAllowed(
      getMissionV2SessionTagMetadata(tags)?.kind !==
        MissionV2SessionKind.Agent || getMissionV2CloudSync(tags) !== false
    );
  }

  /** Acts on a mission session's Cloud Sync as soon as it is known to change. */
  private followMissionCloudSync(): void {
    this.recordOrchestratorCloudSync();
    this.markTranscriptSync();
  }

  /**
   * Records an orchestrator's Cloud Sync on its tag when it changes, for its
   * agents to follow: an agent on this machine reads the orchestrator's saved
   * settings, one elsewhere its backend record, which takes the tag as
   * metadata while contents do not sync.
   */
  private recordOrchestratorCloudSync(): void {
    const sessionId = this.currentSessionId;
    const tags = this.sessionSettings.tags;
    if (
      !sessionId ||
      this.disposed ||
      getMissionV2SessionTagMetadata(tags)?.kind !==
        MissionV2SessionKind.Orchestrator
    ) {
      return;
    }
    const enabled = this.getCloudSyncConsent().enabled;
    if (getMissionV2CloudSync(tags) === enabled) return;
    this.sessionSettings.tags = upsertMissionV2SessionTag(tags, {
      cloudSync: enabled,
    });
    this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    if (!this.isCurrentSessionCloudSyncEligible) {
      this.refreshSessionMetadata(sessionId);
    }
    this.emitSessionSettingsChanged();
  }

  /**
   * Whether an agent's orchestrator syncs session contents: from its saved
   * settings when it runs on this machine, otherwise from its backend
   * record, read again at most every ORCHESTRATOR_CLOUD_SYNC_TTL_MS. A failed
   * or slow read keeps the last value, then the one spawn copied to the
   * agent's tag; an orchestrator that records none counts as on.
   */
  private async readOrchestratorCloudSync(missionId: string): Promise<boolean> {
    const previous =
      this.orchestratorCloudSync?.missionId === missionId
        ? this.orchestratorCloudSync
        : undefined;
    if (
      previous &&
      Date.now() - previous.readAt < ORCHESTRATOR_CLOUD_SYNC_TTL_MS
    ) {
      return previous.value;
    }
    const settingsPath = previous
      ? previous.settingsPath
      : this.findSessionSettingsPath(missionId, true);
    let recorded: boolean | undefined;
    try {
      recorded = settingsPath
        ? getMissionV2CloudSync(readSessionSettings(settingsPath)?.tags)
        : getMissionV2CloudSync(
            (
              await withTimeout(
                readBackendSession(missionId),
                ORCHESTRATOR_CLOUD_SYNC_READ_BUDGET_MS
              )
            )?.tags ?? undefined
          );
    } catch (error) {
      logWarn("[Session] Could not read the orchestrator's Cloud Sync", {
        cause: error,
      });
    }
    const value =
      recorded ??
      previous?.value ??
      getMissionV2CloudSync(this.sessionSettings.tags) ??
      true;
    this.orchestratorCloudSync = {
      missionId,
      settingsPath,
      value,
      readAt: Date.now(),
    };
    return value;
  }

  /**
   * Appends a paused or resumed line to a mission session's transcript when
   * its Cloud Sync changes, so readers of its shared folder copy see why it
   * stopped or caught up. Runs as soon as the setting changes, so the lines
   * before a paused line were all written while sync was on and the folder
   * still publishes them. A session first seen with sync off gets no paused
   * line: nothing before it was written with sync on.
   */
  private markTranscriptSync(): void {
    const sessionId = this.currentSessionId;
    if (
      !sessionId ||
      this.disposed ||
      this.transcriptFrozen ||
      !hasMissionV2SessionTag(this.sessionSettings.tags)
    ) {
      return;
    }
    const paused = !this.getCloudSyncConsent().enabled;
    const wasPaused = this.sessionSettings.transcriptSyncPaused;
    if (wasPaused === paused) return;
    if (wasPaused !== undefined) {
      try {
        const sessionPath = this.getSessionMessagesPath(
          sessionId,
          this.currentSessionStorageDir
        );
        const record = createTranscriptSyncRecord(
          paused ? TranscriptSyncState.Paused : TranscriptSyncState.Resumed,
          TranscriptSyncReason.CloudSyncOff
        );
        withFileLockSync(`${sessionPath}.events.lock`, () => {
          fs.appendFileSync(
            sessionPath,
            `${escapeJsonLineSeparators(record)}\n`
          );
        });
      } catch (error) {
        logException(error, 'Failed to mark the transcript sync change');
        return;
      }
    }
    this.sessionSettings.transcriptSyncPaused = paused;
    this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
  }

  /** Registers consented metadata before init acknowledges or status publishes. */
  public async registerMissionV2SessionMetadata(): Promise<void> {
    const sessionId = this.currentSessionId;
    const identity = getMissionV2SessionTagMetadata(this.sessionSettings.tags);
    if (
      !sessionId ||
      !identity ||
      this.isCurrentSessionCloudSyncExcluded ||
      getMissionStorageMode(identity) !== MissionStorageMode.SyncOffMultiMachine
    ) {
      return;
    }
    const transcriptPath = this.getSessionTranscriptPath(sessionId);
    const stats = transcriptPath
      ? this.getSessionFileStats(transcriptPath)
      : undefined;
    const privacyLevel = await readMissionSessionPrivacyLevel(transcriptPath);
    const now = Date.now();
    await this.missionV2Registration.register({
      identity,
      metadata: {
        id: sessionId,
        privacyLevel,
        createdAt: Math.floor(stats?.birthtimeMs ?? now),
        updatedAt: Math.floor(stats?.mtimeMs ?? now),
      },
    });
  }

  /**
   * The full create of a session registered while cloud sync is off, sent
   * only if sync is turned on later, with the session's title and tags by
   * then: the create replaces the whole record, tags included.
   */
  private createOnSync(
    params: SyncSessionCreateParams
  ): Required<
    Pick<SessionMetadataRegistration, 'createOnSync' | 'isCreateOnSyncHosted'>
  > {
    let source = this.heldCreateSources.get(params.sessionId);
    if (!source) {
      source = {
        resolveHosted: (createParams) =>
          this.resolveHostedCreateOnSync(createParams),
      };
      if (this.disposed) {
        this.detachHeldCreateSource(params.sessionId, source);
      } else {
        this.heldCreateSources.set(params.sessionId, source);
      }
    }
    return SessionService.heldCreate(source, params);
  }

  // Static so the returned closures can never capture the service itself.
  private static heldCreate(
    source: HeldCreateSource,
    params: SyncSessionCreateParams
  ): Required<
    Pick<SessionMetadataRegistration, 'createOnSync' | 'isCreateOnSyncHosted'>
  > {
    return {
      createOnSync: () => {
        if (source.resolveHosted) {
          return source.resolveHosted(params);
        }
        const savedSettings = source.settingsPath
          ? readSessionSettings(source.settingsPath)
          : undefined;
        return withHeldCreateTitleAndTags(
          params,
          source.transcriptPath
            ? readSessionSummaryAt(source.transcriptPath)?.title
            : undefined,
          savedSettings ? savedSettings.tags : params.tags
        );
      },
      isCreateOnSyncHosted: () => source.resolveHosted !== undefined,
    };
  }

  private resolveHostedCreateOnSync(
    params: SyncSessionCreateParams
  ): SyncSessionCreateParams {
    const isCurrent = params.sessionId === this.currentSessionId;
    const settingsPath = isCurrent
      ? null
      : this.findSessionSettingsPath(params.sessionId);
    const savedSettings = settingsPath
      ? readSessionSettings(settingsPath)
      : undefined;
    return withHeldCreateTitleAndTags(
      params,
      this.getSessionSummary(isCurrent ? undefined : params.sessionId)?.title,
      isCurrent
        ? this.sessionSettings.tags
        : savedSettings
          ? savedSettings.tags
          : params.tags
    );
  }

  /** Pins where a held create reads from, as the hosted lookup would find it. */
  private detachHeldCreateSource(
    sessionId: string,
    source: HeldCreateSource
  ): void {
    const isCurrent = sessionId === this.currentSessionId;
    const transcriptPath = isCurrent
      ? this.getSessionMessagesPath(sessionId, this.currentSessionStorageDir)
      : this.findSessionFile({ sessionId, searchAllProjects: true });
    const settingsPath = isCurrent
      ? this.getSessionSettingsPath(sessionId, this.currentSessionStorageDir)
      : this.findSessionSettingsPath(sessionId);
    if (transcriptPath) source.transcriptPath = transcriptPath;
    if (settingsPath) source.settingsPath = settingsPath;
    source.resolveHosted = undefined;
  }

  /**
   * Records the content-free metadata of a session whose content is not
   * synced, so its owner's other surfaces still know it exists. /btw forks
   * and local-only sessions never leave the machine. The title rides along
   * only when the org allows it; a registration without one clears any title
   * stored earlier.
   *
   * A Missions creation without a computer names this machine's, as the
   * Missions metadata route does: whichever of the two registrations lands
   * first keeps its computer, so both must carry the same one. A refresh
   * opts out because the creation registration already stored it.
   */
  private registerSessionMetadata(
    { organizationId, title, ...params }: SessionMetadataRegistration,
    { fillMissionComputerId = true } = {}
  ): void {
    if (isSessionCloudSyncExcluded(params.tags)) return;
    const send = (computerId = params.computerId, currentTitle = title) => {
      // Prem stores registrations in PostgreSQL, which rejects NUL, so the
      // record would fail on every retry.
      const metadataTitle =
        currentTitle && getSettingsService().isSessionTitleInMetadataAllowed()
          ? sanitizeSessionTitle(currentTitle).replaceAll('\u0000', '')
          : '';
      const now = Date.now();
      void getCloudSyncService().registerSessionMetadata({
        ...params,
        ...(computerId && { computerId }),
        ...(metadataTitle.trim() &&
          !isSessionPlaceholderTitle(metadataTitle) && {
            title: metadataTitle,
          }),
        createdAt: Math.min(params.createdAt ?? now, now),
        updatedAt: now,
      });
    };
    // Sync-off loads admit transcripts of the user's additional
    // organizations, but a registration is stored under the active
    // organization's credentials, so only its own sessions are registered.
    // Checked as the registration is queued, since credentials can switch
    // while a computer lookup is pending.
    const sendForOrganization = (computerId?: string, currentTitle = title) => {
      if (organizationId === undefined) {
        send(computerId, currentTitle);
        return;
      }
      void resolveActiveOrgVisibility(getRuntimeAuthConfig()).then(
        (visibility) => {
          if (
            isSessionVisibleForActiveOrg({
              sessionOrganizationId: organizationId,
              activeOrganizationId: visibility.activeOrganizationId,
              airgapEnabled: visibility.airgapEnabled,
            })
          ) {
            send(computerId, currentTitle);
          }
        }
      );
    };
    const register = () => {
      if (
        !fillMissionComputerId ||
        params.computerId ||
        !hasMissionV2SessionTag(params.tags)
      ) {
        sendForOrganization();
        return;
      }
      // A refresh queued while the lookup is pending carries a newer title,
      // and the last queued registration's title wins, so this one rereads it.
      const sendCurrent = (computerId?: string) => {
        sendForOrganization(
          computerId,
          this.currentSyncOffMetadataTitle(params.sessionId, title)
        );
      };
      void getMissionLocalComputerId().then(sendCurrent, (error: unknown) => {
        logWarn('[Session] Mission computer lookup failed for registration', {
          cause: error,
        });
        sendCurrent();
      });
    };
    register();
  }

  /**
   * The title a sync-off record of the session may carry now, or `fallback`
   * when its transcript cannot be read.
   */
  private currentSyncOffMetadataTitle(
    sessionId: string,
    fallback: string | null
  ): string | null {
    const summary = this.getSessionSummary(
      sessionId === this.currentSessionId ? undefined : sessionId
    );
    return summary ? syncOffMetadataTitle(summary) : fallback;
  }

  /**
   * The tags a session carries now: the in-memory settings for the current
   * session, the stored settings for another. `undefined` when the session
   * has no stored settings.
   */
  private currentSessionTags(sessionId: string): SessionTag[] | undefined {
    if (sessionId === this.currentSessionId) return this.sessionSettings.tags;
    const settingsPath = this.findSessionSettingsPath(sessionId, true);
    return settingsPath ? readSessionSettings(settingsPath)?.tags : undefined;
  }

  /**
   * Registers a session's metadata once the backend refuses its full create
   * because the organization disables session sync, which the cached managed
   * settings that left sync on did not yet reflect. The create's promise
   * settles on its first failed request, but a retry can still be refused.
   */
  private registerIfContentRefused(
    createSent: Promise<void>,
    registration: SessionMetadataRegistration
  ): void {
    const cloudSync = getCloudSyncService();
    void createSent
      .then(() => cloudSync.whenCreateConcludes(registration.sessionId))
      .then(() => {
        if (cloudSync.isContentSyncForbidden(registration.sessionId)) {
          // The refusal can arrive after retries, by which time the title and
          // tags captured at creation may be older than what a rename or a
          // turn already set.
          this.registerSessionMetadata({
            ...registration,
            title: this.currentSyncOffMetadataTitle(
              registration.sessionId,
              registration.title
            ),
            tags:
              this.currentSessionTags(registration.sessionId) ??
              registration.tags,
          });
        }
      });
  }

  /**
   * Advances the activity time of a session whose content is not synced
   * and resends its current title when the org allows one. A session
   * created before registration existed gets a record of its own, so the
   * transcript's placement, lineage and privacy are sent too; other fields
   * left out keep what the creation registration stored, and the backend
   * applies privacy only to a record it creates. A session other than the
   * current one is described by its own stored settings, never the current
   * session's.
   */
  private refreshSessionMetadata(sessionId: string): void {
    const tags = this.currentSessionTags(sessionId);
    // A synced session's content writes keep its activity time, unless its
    // organization refuses them.
    if (
      isCloudSessionSyncEnabled() &&
      !getCloudSyncService().isContentSyncForbidden(sessionId)
    ) {
      return;
    }
    const summary = this.getSessionSummary(
      sessionId === this.currentSessionId ? undefined : sessionId
    );
    if (!summary) return;
    const transcriptPath = this.getSessionTranscriptPath(sessionId);
    const stats = transcriptPath
      ? this.getSessionFileStats(transcriptPath)
      : undefined;
    // Filesystems without birth times report 0 for it.
    const createdAt = stats
      ? Math.floor(stats.birthtimeMs || stats.ctimeMs || stats.mtimeMs)
      : 0;
    this.registerSessionMetadata(
      {
        sessionId,
        title: syncOffMetadataTitle(summary),
        organizationId: summary.organizationId,
        hostId: summary.hostId,
        parentSessionId: summary.parent || undefined,
        callingSessionId: summary.callingSessionId || undefined,
        callingToolUseId: summary.callingToolUseId || undefined,
        tags,
        ...(summary.privacyLevel === SessionPrivacyLevel.Organization && {
          privacyLevel: SessionPrivacyLevel.Organization,
        }),
        ...(createdAt > 0 && { createdAt }),
      },
      { fillMissionComputerId: false }
    );
  }

  // For Auto Model sessions, returns the cached candidate's effort so the
  // engine sees a coherent model and reasoning pair instead of mixing the
  // cached model with the [None] UI effort.
  public getReasoningEffort(): ReasoningEffort {
    const configured = this.sessionSettings.model;
    if (configured !== undefined && isRouterModel(configured)) {
      const cached = this.sessionSettings.effectiveFactoryRouterModel;
      if (cached) return cached.reasoningEffort;
    }
    return this.getDisplayReasoningEffort();
  }

  /** Display companion to {@link getReasoningEffort}; skips the Auto Model → cache translation. */
  public getDisplayReasoningEffort(): ReasoningEffort {
    return (
      this.sessionSettings.reasoningEffort ??
      getSettingsService().getReasoningEffort()
    );
  }

  /**
   * Configured model/interaction settings to carry into a fresh session on a
   * compaction handoff (`/compact`). Deliberately reads the *configured*
   * slots, not the execution getters, which resolve Auto Model to the
   * concrete routed model/effort and would silently pin an Auto session on
   * every `/compact`.
   */
  public getCompactionHandoffSettings(): CreateSessionInitialSettings {
    return {
      model: this.sessionSettings.model ?? getSettingsService().getModel(),
      reasoningEffort: this.getDisplayReasoningEffort(),
      interactionMode: this.getInteractionMode(),
      autonomyLevel: this.getAutonomyLevel(),
      specModeModel: this.sessionSettings.specModeModel ?? undefined,
      specModeReasoningEffort:
        this.sessionSettings.specModeReasoningEffort ?? undefined,
      compactionThresholdCheckEnabled:
        this.getCompactionThresholdCheckEnabled(),
      // Carry only a pinned mode; a model-resolved mode is re-resolved by the
      // successor so it keeps following the active model. A legacy pin is
      // carried with its marker because the successor continues the same
      // conversation.
      toolExecutionMode: this.sessionSettings.toolExecutionModeOverride,
      ...(this.sessionSettings.toolExecutionModeLegacyPin && {
        toolExecutionModeLegacyPin: true,
      }),
      allowSubagentsInScripts: this.sessionSettings.allowSubagentsInScripts,
      systemPrompt: this.sessionSettings.systemPrompt,
      // The successor runs the same models, so it switches back to Standard
      // when usage resets, as this session would have.
      standardModelsToRestoreWhenUsageIsAvailable:
        this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable,
      // The successor is the same conversation, so it keeps the same skill
      // allowlist and Droid Shield choice.
      ...(this.sessionSettings.allowedSkills !== undefined && {
        allowedSkills: this.sessionSettings.allowedSkills,
      }),
      ...(this.sessionSettings.droidShieldEnabled !== undefined && {
        droidShieldEnabled: this.sessionSettings.droidShieldEnabled,
      }),
      // An airgapped run stays airgapped across the handoff.
      ...(this.sessionSettings.sandboxProfile !== undefined && {
        sandboxProfile: this.sessionSettings.sandboxProfile,
        hbCapToken: this.sessionSettings.hbCapToken,
        hbSandbox: this.sessionSettings.hbSandbox,
        hbStopHook: this.sessionSettings.hbStopHook,
        hbPreCompactHook: this.sessionSettings.hbPreCompactHook,
      }),
      ...(this.sessionSettings.orchestratorCompactionTokenLimit !== undefined && {
        orchestratorCompactionTokenLimit:
          this.sessionSettings.orchestratorCompactionTokenLimit,
      }),
      ...(this.sessionSettings.workstreamProfile !== undefined && {
        workstreamProfile: this.sessionSettings.workstreamProfile,
      }),
    };
  }

  public getMissionSettings(): MissionModelSettings | undefined {
    return this.currentMissionSettings;
  }

  /**
   * The worker/validator models a mission's workers run on: its pinned models,
   * upgraded when the mission runs on a surface that upgrades picked legacy
   * models (desktop, web, TUI, ACP). A mission started by exec, an SDK/API
   * caller, or an integration runs them as named; saved defaults are
   * upgraded before they are pinned. The mission file is left untouched.
   */
  public async upgradeLegacyMissionModelSettings(
    missionSettings: MissionModelSettings | undefined
  ): Promise<MissionModelSettings | undefined> {
    if (
      !missionSettings ||
      !upgradesPickedLegacyModels({
        origin: this.currentSessionOrigin,
        isChildSession: false,
        isMissionWorker: false,
      })
    ) {
      return missionSettings;
    }
    const upgrades = await this.resolveLegacyModelUpgrades({
      missionModelSettings: missionSettings,
    });
    if (upgrades.length === 0) return missionSettings;
    return {
      ...missionSettings,
      ...applyLegacyModelUpgradesToGeneral(
        { missionModelSettings: missionSettings },
        upgrades
      )?.missionModelSettings,
    };
  }

  /**
   * Saved-default model settings with the automatic legacy-model upgrade
   * applied, for a caller that passes a saved default on as a session's
   * requested model.
   */
  public async upgradeLegacyModelDefaults(
    general: GeneralSettings
  ): Promise<GeneralSettings> {
    const upgrades = await this.resolveLegacyModelUpgrades(general);
    return applyLegacyModelUpgradesToGeneral(general, upgrades) ?? general;
  }

  public setMissionSettings(
    missionSettings: MissionModelSettings | undefined,
    missionSessionId: string | undefined = this.currentDecompMissionId ??
      this.currentSessionId ??
      undefined
  ): void {
    this.currentMissionSettings = missionSettings;
    this.currentMissionSettingsMissionId =
      missionSettings !== undefined
        ? (missionSessionId ?? undefined)
        : undefined;
  }

  /**
   * Sync in-memory session settings from daemon notifications.
   *
   * The daemon is the source of truth after a session is running, so this
   * intentionally avoids persisting or emitting local SettingsUpdated events.
   * Spec mode fields mirror SessionStateManager semantics: omission means clear.
   */
  public syncSettingsFromDaemon(
    settings: SettingsUpdatedNotification['settings']
  ): void {
    if (settings.modelId !== undefined) {
      this.sessionSettings.model = settings.modelId;
    }

    if (settings.reasoningEffort !== undefined) {
      const modelId =
        settings.modelId ??
        this.sessionSettings.model ??
        getSettingsService().getModel();
      this.sessionSettings.reasoningEffort = clampReasoningEffortForModel(
        modelId,
        settings.reasoningEffort
      );
    }

    if (
      settings.interactionMode !== undefined ||
      settings.autonomyLevel !== undefined
    ) {
      const interactionMode =
        settings.interactionMode ?? this.getInteractionMode();
      const autonomyLevel = applyMaxAutonomyLevel(
        settings.autonomyLevel ?? this.getAutonomyLevel()
      );
      this.sessionSettings.interactionMode = interactionMode;
      this.sessionSettings.autonomyLevel = autonomyLevel;
      this.sessionSettings.autonomyMode = deriveAutonomyMode(
        interactionMode,
        autonomyLevel
      );
    } else if (settings.autonomyMode !== undefined) {
      const { mode, level } = parseAutonomyMode(settings.autonomyMode);
      const autonomyLevel = applyMaxAutonomyLevel(level);
      this.sessionSettings.interactionMode = mode;
      this.sessionSettings.autonomyLevel = autonomyLevel;
      this.sessionSettings.autonomyMode = deriveAutonomyMode(
        mode,
        autonomyLevel
      );
    }

    if (settings.specModeModelId !== undefined) {
      this.sessionSettings.specModeModel = settings.specModeModelId;
    } else {
      delete this.sessionSettings.specModeModel;
    }

    if (settings.specModeReasoningEffort !== undefined) {
      const specModeModelId =
        settings.specModeModelId ??
        this.sessionSettings.specModeModel ??
        getSettingsService().getSpecModeModel() ??
        this.getModel();
      this.sessionSettings.specModeReasoningEffort =
        clampReasoningEffortForModel(
          specModeModelId,
          settings.specModeReasoningEffort
        );
    } else {
      delete this.sessionSettings.specModeReasoningEffort;
    }

    this.setMissionSettings(settings.missionSettings ?? undefined);

    if (
      settings.hasPendingStandardRestore !== undefined &&
      this.currentSessionId
    ) {
      this.daemonStandardRestorePending = {
        sessionId: this.currentSessionId,
        pending: settings.hasPendingStandardRestore,
      };
    }

    if (settings.compactionThresholdCheckEnabled !== undefined) {
      this.sessionSettings.compactionThresholdCheckEnabled =
        settings.compactionThresholdCheckEnabled;
    }

    // The worker adds tags of its own (a review skill run, a mission
    // outcome). A later save from this mirror writes its tags back over the
    // worker's, so the mirror must carry them.
    if (settings.tags !== undefined) {
      this.sessionSettings.tags = settings.tags;
    }
  }

  /**
   * Makes a droid that another machine's daemon runs the current session,
   * from that daemon's load snapshot. Memory only: the session's files, hooks
   * and migrations all belong to the other machine.
   */
  public adoptRemoteSession(
    sessionId: string,
    snapshot: LoadSessionResult
  ): DroidSession {
    const { settings } = snapshot;
    const tokenUsage = snapshot.tokenUsage
      ? normalizeTokenUsage(snapshot.tokenUsage)
      : createEmptyTokenUsage();
    this.sessionSettings = {
      model: settings.modelId,
      reasoningEffort: settings.reasoningEffort,
      interactionMode: settings.interactionMode,
      autonomyLevel: settings.autonomyLevel,
      specModeModel: settings.specModeModelId,
      specModeReasoningEffort: settings.specModeReasoningEffort,
      tags: settings.tags,
      compactionThresholdCheckEnabled: settings.compactionThresholdCheckEnabled,
      toolExecutionMode: settings.toolExecutionMode,
      allowSubagentsInScripts: settings.allowSubagentsInScripts,
      systemPrompt: settings.systemPrompt,
      tokenUsage: { ...tokenUsage },
    };
    this.sessionTokenUsage = tokenUsage;
    this.lastCallTokenUsage = normalizeLastCallTokenUsage(
      snapshot.lastCallTokenUsage
    );
    this.setActiveSession({
      sessionId,
      cwd: snapshot.cwd,
      hostId: snapshot.hostId,
      title: snapshot.session.title,
      historyTruncatedAtCompaction: snapshot.hasOlderMessages ?? false,
    });
    this.currentDecompSessionType =
      getDecompSessionTypeFromTags(settings.tags) ?? snapshot.decompSessionType;
    this.currentDecompMissionId = getMissionSessionTagMetadata(
      settings.tags
    )?.missionId;
    this.setMissionSettings(settings.missionSettings);
    this.remoteSessionView = {
      id: sessionId,
      title: snapshot.session.title ?? '',
      owner: '',
      messages: snapshot.session.messages,
      cwd: snapshot.cwd,
      hostId: snapshot.hostId,
      updatedAt: snapshot.updatedAt,
      callingSessionId: snapshot.callingSessionId,
      callingToolUseId: snapshot.callingToolUseId,
      tokenUsage: snapshot.tokenUsage,
      decompSessionType: this.currentDecompSessionType,
      decompMissionId: this.currentDecompMissionId,
      wasTruncatedAtCompaction: snapshot.hasOlderMessages,
    };
    this.emitSessionSettingsChanged();
    return this.remoteSessionView;
  }

  /** Whether the current session is a droid another machine runs. */
  public isViewingRemoteSession(): boolean {
    return (
      this.remoteSessionView !== undefined &&
      this.remoteSessionView.id === this.currentSessionId
    );
  }

  public async updateMissionSettings(
    missionSessionId: string | undefined,
    missionOverrides: MissionModelSettings
  ): Promise<void> {
    const settingsService = getSettingsService();
    const globalMissionSettings = settingsService.getMissionModelSettings();
    const missionFileService = missionSessionId
      ? getMissionFileService(missionSessionId)
      : null;
    const exists = missionFileService
      ? await missionFileService.missionExists()
      : false;
    const cachedMissionSettings =
      missionSessionId &&
      this.currentMissionSettingsMissionId === missionSessionId
        ? this.currentMissionSettings
        : undefined;
    const currentSettings = exists
      ? await missionFileService!.readEffectiveModelSettings()
      : (cachedMissionSettings ?? globalMissionSettings);
    const normalizedOverrides: MissionModelSettings = {
      ...missionOverrides,
    };
    // Pin version wildcards and tier aliases before validation so the
    // mission file stores a concrete model and workers never move mid-mission.
    // One that matches no allowed model fails closed like a blocked concrete
    // model below, rather than landing on a model the caller never named.
    const aliasRejections = {
      workerModel: 'Mission worker model not allowed by organization policy',
      validationWorkerModel:
        'Mission validation worker model not allowed by organization policy',
    } as const;
    for (const slot of ['workerModel', 'validationWorkerModel'] as const) {
      const requested = normalizedOverrides[slot];
      if (requested === undefined || !isLatestModelAlias(requested)) continue;
      const pinned =
        await settingsService.pinLatestModelAliasWithOrgRefresh(requested);
      if (pinned === undefined) {
        throw new MetaError(aliasRejections[slot], {
          modelId: loggableModelRef(requested),
        });
      }
      normalizedOverrides[slot] = pinned;
    }
    const currentWorkerModel =
      currentSettings.workerModel ?? globalMissionSettings.workerModel;
    const currentWorkerReasoningEffort =
      currentSettings.workerReasoningEffort ??
      globalMissionSettings.workerReasoningEffort;
    const currentValidationWorkerModel =
      currentSettings.validationWorkerModel ??
      globalMissionSettings.validationWorkerModel;
    const currentValidationWorkerReasoningEffort =
      currentSettings.validationWorkerReasoningEffort ??
      globalMissionSettings.validationWorkerReasoningEffort;

    if (normalizedOverrides.workerModel !== undefined) {
      normalizedOverrides.workerModel = resolveIfFactoryRouterOrFallback(
        normalizedOverrides.workerModel,
        {
          slotLabel: 'missionWorkerModel',
          sessionId: this.currentSessionId ?? undefined,
        }
      );
      const validation =
        await settingsService.validateModelAccessWithOrgRefresh(
          normalizedOverrides.workerModel
        );
      if (!validation.allowed) {
        throw new MetaError(
          'Mission worker model not allowed by organization policy',
          {
            modelId: normalizedOverrides.workerModel,
          }
        );
      }
      normalizedOverrides.workerReasoningEffort = clampReasoningEffortForModel(
        normalizedOverrides.workerModel,
        normalizedOverrides.workerReasoningEffort ??
          currentWorkerReasoningEffort
      );
    } else if (normalizedOverrides.workerReasoningEffort !== undefined) {
      normalizedOverrides.workerReasoningEffort = clampReasoningEffortForModel(
        currentWorkerModel,
        normalizedOverrides.workerReasoningEffort
      );
    }

    if (normalizedOverrides.validationWorkerModel !== undefined) {
      normalizedOverrides.validationWorkerModel =
        resolveIfFactoryRouterOrFallback(
          normalizedOverrides.validationWorkerModel,
          {
            slotLabel: 'missionValidationWorkerModel',
            sessionId: this.currentSessionId ?? undefined,
          }
        );
      const validation =
        await settingsService.validateModelAccessWithOrgRefresh(
          normalizedOverrides.validationWorkerModel
        );
      if (!validation.allowed) {
        throw new MetaError(
          'Mission validation worker model not allowed by organization policy',
          {
            modelId: normalizedOverrides.validationWorkerModel,
          }
        );
      }
      normalizedOverrides.validationWorkerReasoningEffort =
        clampReasoningEffortForModel(
          normalizedOverrides.validationWorkerModel,
          normalizedOverrides.validationWorkerReasoningEffort ??
            currentValidationWorkerReasoningEffort
        );
    } else if (
      normalizedOverrides.validationWorkerReasoningEffort !== undefined
    ) {
      normalizedOverrides.validationWorkerReasoningEffort =
        clampReasoningEffortForModel(
          currentValidationWorkerModel,
          normalizedOverrides.validationWorkerReasoningEffort
        );
    }

    if (exists) {
      await missionFileService!.writeModelSettings(normalizedOverrides);
      const releasedSlots = (
        [
          ['worker', normalizedOverrides.workerModel],
          ['validator', normalizedOverrides.validationWorkerModel],
        ] as const
      ).flatMap(([slot, modelId]) =>
        modelId !== undefined && !isDroidCoreModel(modelId) ? [slot] : []
      );
      if (releasedSlots.length > 0) {
        await missionFileService!.releaseStandardModelsToRestore(releasedSlots);
        this.setMissionStandardRestorePending(
          (await missionFileService!.readStandardModelsToRestore()) !==
            undefined
        );
      }
    }

    this.setMissionSettings(
      {
        ...globalMissionSettings,
        ...currentSettings,
        ...normalizedOverrides,
      },
      missionSessionId
    );
    this.emitMissionSettingsChanged();
  }

  private emitMissionSettingsChanged(): void {
    agentEventBus.emit(AgentEvent.SettingsUpdated, {
      settings: {
        missionSettings: this.currentMissionSettings,
      },
      sessionId: this.currentSessionId ?? '',
    });
  }

  // ---------------------------------------------------------------------------
  // Autonomy / interaction mode — single source of truth
  // ---------------------------------------------------------------------------

  /**
   * Set the combined autonomy mode (legacy, for backward compatibility).
   * @deprecated Use setInteractionMode() and setAutonomyLevel() instead
   */
  public setAutonomyMode(mode: AutonomyMode): void {
    const { mode: newInteractionMode, level: newAutonomyLevel } =
      parseAutonomyMode(mode);
    const cappedLevel = applyMaxAutonomyLevel(newAutonomyLevel);
    const effectiveMode = deriveAutonomyMode(newInteractionMode, cappedLevel);

    this.sessionSettings.autonomyLevel = cappedLevel;
    this.sessionSettings.autonomyMode = effectiveMode;
    this.sessionSettings.interactionMode = newInteractionMode;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }

    this.emitSessionSettingsChanged();
  }

  /**
   * Set the interaction mode (Auto, Spec, or Mission).
   * When no explicit spec model is configured, reasoning effort is
   * carried between Auto and Spec modes automatically.
   */
  public setInteractionMode(mode: DroidInteractionMode): void {
    const previousMode = this.getInteractionMode();

    if (
      previousMode !== DroidInteractionMode.Spec &&
      mode === DroidInteractionMode.Spec
    ) {
      this.specModeBeforePendingReminder ??= false;
      this.pendingSpecModeReminder = true;
      this.pendingSpecModeExitReminder = false;
    } else if (
      previousMode === DroidInteractionMode.Spec &&
      mode !== DroidInteractionMode.Spec
    ) {
      this.specModeBeforePendingReminder ??= true;
      // Intermediate re-entries must not erase an exit the model still needs.
      this.pendingSpecModeExitReminder = this.specModeBeforePendingReminder;
      this.pendingSpecModeReminder = false;
      if (!this.pendingSpecModeExitReminder) {
        this.specModeBeforePendingReminder = undefined;
      }
    }

    // Sync reasoning effort between Auto and Spec when no explicit spec model
    if (!this.hasSpecModeModel()) {
      if (
        previousMode === DroidInteractionMode.Auto &&
        mode === DroidInteractionMode.Spec
      ) {
        this.sessionSettings.specModeReasoningEffort =
          this.getReasoningEffort();
      } else if (
        previousMode === DroidInteractionMode.Spec &&
        mode === DroidInteractionMode.Auto
      ) {
        this.sessionSettings.reasoningEffort =
          this.getSpecModeReasoningEffort();
      }
    }

    const currentLevel = this.getAutonomyLevel();
    const derivedMode = deriveAutonomyMode(mode, currentLevel);

    this.sessionSettings.interactionMode = mode;
    this.sessionSettings.autonomyLevel = currentLevel;
    this.sessionSettings.autonomyMode = derivedMode;

    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }

    this.emitSessionSettingsChanged();
  }

  /**
   * Set the autonomy level (Off, Low, Medium, High).
   */
  public setAutonomyLevel(level: AutonomyLevel): void {
    const cappedLevel = applyMaxAutonomyLevel(level);
    const currentMode = this.getInteractionMode();
    const derivedMode = deriveAutonomyMode(currentMode, cappedLevel);

    this.sessionSettings.autonomyLevel = cappedLevel;
    this.sessionSettings.interactionMode = currentMode;
    this.sessionSettings.autonomyMode = derivedMode;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }

    this.emitSessionSettingsChanged();
  }

  // ---------------------------------------------------------------------------
  // Autonomy / interaction mode — getters & derived helpers
  // ---------------------------------------------------------------------------

  public getInteractionMode(): DroidInteractionMode {
    return this.sessionSettings.interactionMode ?? DroidInteractionMode.Auto;
  }

  public getAutonomyLevel(): AutonomyLevel {
    if (this.sessionSettings.autonomyLevel !== undefined) {
      return this.sessionSettings.autonomyLevel;
    }
    if (this.sessionSettings.autonomyMode) {
      return parseAutonomyMode(this.sessionSettings.autonomyMode).level;
    }
    return AutonomyLevel.Off;
  }

  public getCurrentAutonomyMode(): AutonomyMode {
    return deriveAutonomyMode(
      this.getInteractionMode(),
      this.getAutonomyLevel()
    );
  }

  public isSpecMode(): boolean {
    return this.getInteractionMode() === DroidInteractionMode.Spec;
  }

  public isMissionMode(): boolean {
    return this.getInteractionMode() === DroidInteractionMode.Mission;
  }

  /**
   * Missions 1.0 orchestrators approve every tool as if at High regardless of
   * the stored level; Missions 2.0 orchestrators follow the stored level.
   */
  public isLegacyMissionMode(): boolean {
    return (
      this.isMissionMode() && !hasMissionV2SessionTag(this.sessionSettings.tags)
    );
  }

  public isAutoRunMode(): boolean {
    const interactionMode = this.getInteractionMode();
    return (
      (interactionMode === DroidInteractionMode.Auto ||
        interactionMode === DroidInteractionMode.Mission) &&
      this.getAutonomyLevel() !== AutonomyLevel.Off
    );
  }

  public shouldAutoApproveFileEdits(): boolean {
    if (this.isLegacyMissionMode()) {
      return true;
    }
    return this.isAutoRunMode();
  }

  public getEffectiveAutonomyModeForPermissions(): AutonomyMode {
    if (this.isLegacyMissionMode()) {
      return AutonomyMode.AutoHigh;
    }
    return this.getCurrentAutonomyMode();
  }

  public ensureOrchestratorModeInvariant(
    decompSessionType: DecompSessionType | undefined
  ): boolean {
    if (decompSessionType === DecompSessionType.Orchestrator) {
      if (this.getInteractionMode() !== DroidInteractionMode.Mission) {
        logInfo(
          '[SessionService] Auto-enabling Mission mode for Orchestrator session',
          { previousMode: this.getInteractionMode() }
        );
        this.setInteractionMode(DroidInteractionMode.Mission);
        return true;
      }
    }
    return false;
  }

  public getNextInteractionMode(): DroidInteractionMode {
    switch (this.getInteractionMode()) {
      case DroidInteractionMode.Auto:
        return DroidInteractionMode.Spec;
      case DroidInteractionMode.Spec:
      case DroidInteractionMode.Mission:
      default:
        return DroidInteractionMode.Auto;
    }
  }

  public cycleInteractionMode(): DroidInteractionMode {
    const newMode = this.getNextInteractionMode();
    this.setInteractionMode(newMode);
    return newMode;
  }

  public getNextAutonomyLevel(): AutonomyLevel {
    const cycleLevels = getAutonomyCycleLevels();
    const currentLevel = applyMaxAutonomyLevel(this.getAutonomyLevel());
    const currentIndex = cycleLevels.indexOf(currentLevel);
    if (currentIndex === -1 || cycleLevels.length === 0) {
      return AutonomyLevel.Off;
    }
    return cycleLevels[(currentIndex + 1) % cycleLevels.length];
  }

  public cycleAutonomyLevel(): AutonomyLevel {
    const newLevel = this.getNextAutonomyLevel();
    this.setAutonomyLevel(newLevel);
    return newLevel;
  }

  /**
   * @deprecated Use getNextInteractionMode() or getNextAutonomyLevel() instead
   */
  public getNextAutonomyMode(): AutonomyMode {
    const currentMode = this.getCurrentAutonomyMode();
    switch (currentMode) {
      case AutonomyMode.Normal:
        return AutonomyMode.Spec;
      case AutonomyMode.Spec:
        return AutonomyMode.AutoLow;
      case AutonomyMode.AutoLow:
        return AutonomyMode.AutoMedium;
      case AutonomyMode.AutoMedium:
        return AutonomyMode.AutoHigh;
      case AutonomyMode.AutoHigh:
        return AutonomyMode.Normal;
      default:
        return AutonomyMode.Normal;
    }
  }

  public setSpecModeModel(
    model: string,
    reasoningEffort?: ReasoningEffort
  ): void {
    const previousModel =
      this.sessionSettings.specModeModel ??
      getSettingsService().getSpecModeModel();
    const effectiveModel = resolveIfFactoryRouterOrFallback(model, {
      slotLabel: 'specModeModel',
      sessionId: this.currentSessionId ?? undefined,
    });
    const validation = this.validateSelectedModelAccess(effectiveModel);
    if (!validation.allowed) {
      throw new MetaError(
        'Spec mode model not allowed by organization policy',
        {
          modelId: effectiveModel,
        }
      );
    }
    this.sessionSettings.specModeModel = effectiveModel;
    this.sessionSettings.refusalPin = undefined;
    this.releaseStandardModelToRestoreUnlessDroidCore('spec', effectiveModel);
    this.invalidateFactoryRouterPickOnModelChange({
      previousConfigured: previousModel,
      nextConfigured: effectiveModel,
      otherSlotConfigured: this.sessionSettings.model,
    });
    if (reasoningEffort) {
      this.sessionSettings.specModeReasoningEffort =
        clampReasoningEffortForModel(effectiveModel, reasoningEffort);
    } else if (this.sessionSettings.specModeReasoningEffort !== undefined) {
      this.sessionSettings.specModeReasoningEffort =
        clampReasoningEffortForModel(
          effectiveModel,
          this.sessionSettings.specModeReasoningEffort
        );
    }
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
      if (this.isProviderChangingModelSwitch(previousModel, effectiveModel)) {
        this.markSystemInfoRefreshNeeded();
      }
    }
    cancelAllPromptCachePromotions();
    this.emitSessionSettingsChanged();
  }

  public setSpecModeReasoningEffort(effort: ReasoningEffort): void {
    const model = this.getSpecModeModel();
    this.sessionSettings.specModeReasoningEffort = clampReasoningEffortForModel(
      model,
      effort
    );
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    cancelAllPromptCachePromotions();
    this.emitSessionSettingsChanged();
  }

  // See `getReasoningEffort`; same Auto Model → cache translation.
  public getSpecModeReasoningEffort(): ReasoningEffort {
    const configuredSpecModel =
      this.sessionSettings.specModeModel ??
      getSettingsService().getSpecModeModel();
    if (isRouterModel(configuredSpecModel)) {
      const cached = this.sessionSettings.effectiveFactoryRouterModel;
      if (cached) return cached.reasoningEffort;
    }
    return this.getDisplaySpecModeReasoningEffort();
  }

  /** Display companion to {@link getSpecModeReasoningEffort}; skips the Auto Model → cache translation. */
  public getDisplaySpecModeReasoningEffort(): ReasoningEffort {
    return (
      this.sessionSettings.specModeReasoningEffort ??
      getSettingsService().getSpecModeReasoningEffort()
    );
  }

  public clearSpecModeModel(): void {
    const previousSpecModeModel = this.sessionSettings.specModeModel;
    delete this.sessionSettings.specModeModel;
    delete this.sessionSettings.specModeReasoningEffort;
    this.sessionSettings.refusalPin = undefined;
    this.releaseStandardModelToRestore('spec');

    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
      if (
        previousSpecModeModel !== undefined &&
        this.isProviderChangingModelSwitch(
          previousSpecModeModel,
          this.getSpecModeModel()
        )
      ) {
        this.markSystemInfoRefreshNeeded();
      }
    }
    cancelAllPromptCachePromotions();
    this.emitSessionSettingsChanged();
  }

  /**
   * Engine-dispatchable model id for the engine to run.
   * For Auto Model sessions: cached pick from `primeForMessage`, with a
   * default fallback + telemetry warn if the engine hits this
   * unprimed. UI / status-line / picker / protocol-forwarder callers
   * should use {@link getDisplayModel} instead, which preserves
   * `auto` so clients render "Auto Model".
   */
  public getModel(): string {
    const configured =
      this.sessionSettings.model ?? getSettingsService().getModel();
    if (!isRouterModel(configured)) return configured;
    const resolved = this.resolveRouterDispatchModel();
    if (resolved.unprimedTelemetrySource !== undefined) {
      logWarn(
        '[Session] getModel() on Auto Model session before priming; falling back to default',
        {
          sessionId: this.currentSessionId ?? undefined,
          fallbackModelId: resolved.unprimedTelemetrySource,
        }
      );
    }
    return resolved.modelId;
  }

  /**
   * Router cache → concrete dispatch id (BYOK-swapped), or the unprimed
   * fallback. `unprimedTelemetrySource` is set on the fallback branch so
   * engine callers can warn; display callers must not.
   */
  private resolveRouterDispatchModel(): {
    modelId: string;
    reasoningEffort?: ReasoningEffort;
    unprimedTelemetrySource?: string;
  } {
    const cached = this.sessionSettings.effectiveFactoryRouterModel;
    if (cached) {
      return {
        modelId: resolveFactoryRouterGenerationModel(cached.modelId),
        reasoningEffort: cached.reasoningEffort,
      };
    }
    const fallback = resolveUnprimedFactoryRouterModel();
    return {
      modelId: fallback.modelId,
      ...(fallback.reasoningEffort !== undefined && {
        reasoningEffort: fallback.reasoningEffort,
      }),
      unprimedTelemetrySource: fallback.telemetrySource,
    };
  }

  /**
   * Literal user choice (may be FACTORY_ROUTER_MODEL_ID). Use for status-line,
   * model picker, and protocol forwarders that show "Auto Model" to clients.
   * NOT for engine / send-message reads — those need the resolved
   * concrete pick from {@link getModel}.
   */
  public getDisplayModel(): string {
    return this.sessionSettings.model ?? getSettingsService().getModel();
  }

  /** Spec model when spec mode is active+explicit, else main. */
  public getDisplayActiveModel(): string {
    if (this.isSpecMode() && this.hasSpecModeModel()) {
      return this.getDisplaySpecModeModel();
    }
    return this.getDisplayModel();
  }

  /**
   * Engine read of the model a turn is actually sent to: the spec model when
   * spec mode is active + explicit, else main. Both branches resolve Auto Model
   * to its concrete pick (via {@link getSpecModeModel} / {@link getModel}), so
   * this mirrors the request's `resolveActiveModel`. Use for provider-dependent
   * engine decisions (e.g. tool gating) so spec-mode sessions gate on the model
   * the request targets, not the idle main model.
   */
  public getActiveModel(): string {
    return this.isSpecMode() && this.hasSpecModeModel()
      ? this.getSpecModeModel()
      : this.getModel();
  }

  /**
   * Concrete pick behind a router-configured session, for display surfaces:
   * what a send would use right now, minus {@link getModel}'s unprimed
   * telemetry warn. `undefined` when the active slot is not a router. This is
   * session state only: whether a surface shows it is a display preference
   * (`showRoutedModel`, see {@link isRoutedModelVisibilityEnabled})
   * decided by the presenter, so a preference change never has to travel the
   * session-settings wire.
   */
  public getRoutedModelSelection():
    | { modelId: string; reasoningEffort?: ReasoningEffort }
    | undefined {
    const spec = this.isSpecMode() && this.hasSpecModeModel();
    const configured = spec
      ? this.getDisplaySpecModeModel()
      : this.getDisplayModel();
    if (!isRouterModel(configured)) return undefined;
    const resolved = this.resolveRouterDispatchModel();
    return {
      modelId: resolved.modelId,
      ...(resolved.reasoningEffort !== undefined && {
        reasoningEffort: resolved.reasoningEffort,
      }),
    };
  }

  public getInheritableActiveModelSelection(): {
    modelId: string;
    reasoningEffort: ReasoningEffort;
  } {
    if (this.isSpecMode() && this.hasSpecModeModel()) {
      return {
        modelId: this.getDisplaySpecModeModel(),
        reasoningEffort: this.getDisplaySpecModeReasoningEffort(),
      };
    }

    return {
      modelId: this.getDisplayModel(),
      reasoningEffort: this.getDisplayReasoningEffort(),
    };
  }

  public getEffectiveFactoryRouterModel():
    | EffectiveFactoryRouterModel
    | undefined {
    return this.sessionSettings.effectiveFactoryRouterModel;
  }

  public setEffectiveFactoryRouterModel(
    decision: EffectiveFactoryRouterModel
  ): void {
    this.sessionSettings.effectiveFactoryRouterModel = decision;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    this.emitSessionSettingsChanged();
  }

  public getRefusalPin(): SessionSettings['refusalPin'] {
    return this.sessionSettings.refusalPin;
  }

  /** Records a refusal pin; call after moving the slots, since that clears it. */
  public setRefusalPin(pin: SessionSettings['refusalPin']): void {
    this.sessionSettings.refusalPin = pin;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
  }

  public getStandardModelsToRestore(): StandardModelsToRestore | undefined {
    return this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable;
  }

  public setStandardModelsToRestore(
    record: StandardModelsToRestore | undefined
  ): void {
    this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable = record;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    // A slot release can clear the record without a model change, and clients
    // gate the picker's usage warnings on this flag.
    this.emitStandardRestorePending();
  }

  /**
   * Whether the Droid Core swap left a Standard model to restore for this
   * session: its own slots, or (for a mission orchestrator) the mission's
   * worker and validator slots, whose record lives in the mission directory.
   */
  public hasPendingStandardRestoreRecord(): boolean {
    return (
      this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable !==
        undefined ||
      (this.currentSessionId !== null &&
        this.missionStandardRestorePendingSessionId === this.currentSessionId)
    );
  }

  /** Mirrors whether the current mission has a restore record on disk. */
  public setMissionStandardRestorePending(pending: boolean): void {
    const next = pending ? (this.currentSessionId ?? undefined) : undefined;
    if (this.missionStandardRestorePendingSessionId === next) return;
    this.missionStandardRestorePendingSessionId = next;
    this.emitStandardRestorePending();
  }

  /**
   * The pending-restore flag the daemon last reported for the current
   * session. A TUI mirror never holds the record the worker's swap writes, so
   * it reads the worker's answer; `undefined` until the daemon reports one.
   */
  public getDaemonReportedStandardRestorePending(): boolean | undefined {
    const reported = this.daemonStandardRestorePending;
    return reported && reported.sessionId === this.currentSessionId
      ? reported.pending
      : undefined;
  }

  private emitStandardRestorePending(): void {
    agentEventBus.emit(AgentEvent.SettingsUpdated, {
      settings: {
        hasPendingStandardRestore: this.hasPendingStandardRestoreRecord(),
      },
      sessionId: this.currentSessionId ?? '',
    });
  }

  /**
   * Drops one slot from the Droid Core restore record, removing the record
   * once no slot is left to restore.
   */
  public releaseStandardModelToRestore(slot: 'main' | 'spec'): void {
    const record =
      this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable;
    if (!record) return;
    this.setStandardModelsToRestore(
      withoutStandardRestoreSlots(record, {
        main: slot === 'main',
        spec: slot === 'spec',
      })
    );
  }

  /**
   * A pick of a Standard or custom model replaces the Standard model the
   * Droid Core swap would restore to that slot; another Droid Core model
   * keeps it, so the slot still returns to Standard once usage is available.
   * The swap itself only sets Droid Core models, so it releases nothing
   * here; the restore releases each slot once its Standard model is set.
   */
  private releaseStandardModelToRestoreUnlessDroidCore(
    slot: 'main' | 'spec',
    modelId: string
  ): void {
    if (isDroidCoreModel(modelId)) return;
    this.releaseStandardModelToRestore(slot);
  }

  public getStuckNudgeSeedMessageId(): string | undefined {
    return this.sessionSettings.stuckNudgeSeedMessageId;
  }

  public setStuckNudgeSeedMessageId(messageId: string): void {
    if (this.sessionSettings.stuckNudgeSeedMessageId === messageId) return;
    this.sessionSettings.stuckNudgeSeedMessageId = messageId;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    this.emitSessionSettingsChanged();
  }

  /** Clear the cached effective model (e.g. when the user switches off auto). */
  public clearEffectiveFactoryRouterModel(): void {
    if (this.sessionSettings.effectiveFactoryRouterModel === undefined) return;
    this.sessionSettings.effectiveFactoryRouterModel = undefined;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    this.emitSessionSettingsChanged();
  }

  public promoteFactoryRouterFallback(
    errorCategory: string
  ): { previousModelId: string; modelId: string } | undefined {
    if (!isRouterModel(this.getDisplayActiveModel())) {
      return undefined;
    }
    const cached = this.sessionSettings.effectiveFactoryRouterModel;
    const fallbacks = cached?.fallbacks ?? [];
    // Later entries are re-validated on the next promotion, so only the
    // promoted pick needs to be allowed here.
    const index = fallbacks.findIndex(
      (fallback) =>
        fallback.modelId !== cached?.modelId &&
        isFactoryRouterCandidateAllowed(fallback.modelId)
    );
    const next = index >= 0 ? fallbacks[index] : undefined;
    if (!cached || !next) return undefined;
    this.setEffectiveFactoryRouterModel({
      ...next,
      reason: RoutingReason.ModelUnavailable,
      fallbacks: fallbacks.slice(index + 1),
    });
    if (
      this.currentSessionId &&
      this.isProviderChangingModelSwitch(cached.modelId, next.modelId)
    ) {
      this.markSystemInfoRefreshNeeded();
    }
    logInfo('[Session] Promoted Auto Model fallback after model error', {
      sessionId: this.currentSessionId ?? undefined,
      previousModelId: loggableModelRef(cached.modelId),
      modelId: loggableModelRef(next.modelId),
      type: errorCategory,
    });
    return { previousModelId: cached.modelId, modelId: next.modelId };
  }

  public isSubAgentSession(): boolean {
    return this.currentDecompSessionType === DecompSessionType.Worker;
  }

  /**
   * Awaited before every LLM call by AgentLoop. Classification is cached, so
   * repeat calls are cheap. No-op for non-Auto Model sessions.
   */
  public async primeForMessage({
    conversationHistory,
    sessionId,
    routing,
    conversationSummary,
    summarySuffixStart,
  }: {
    conversationHistory: readonly FactoryDroidMessage[];
    sessionId: string;
    routing: ModelRoutingDeps;
    /** Compaction boundary; see `resolveFactoryRouterModelForMessage`. */
    conversationSummary?: string;
    summarySuffixStart?: number;
  }): Promise<void> {
    const routerModelId = this.getDisplayActiveModel();
    if (!isRouterModel(routerModelId)) return;
    // A cached pick must not keep an airgap session on Auto after policy or
    // BYOK candidate changes made Auto unavailable.
    if (
      getRuntimeAuthConfig().airgapEnabled &&
      !isFactoryRouterSelectable(routerModelId)
    ) {
      throw new FactoryRouterUnavailableError(
        'Auto Model is not allowed by organization policy or has no eligible BYOK model'
      );
    }
    try {
      await resolveFactoryRouterModelForMessage({
        routing,
        conversationHistory,
        sessionId,
        routerModelId,
        conversationSummary,
        summarySuffixStart,
      });
    } catch (error) {
      if (error instanceof FactoryRouterUnavailableError) throw error;
      logWarn(
        '[Session] primeForMessage failed; turn will use the un-primed fallback path',
        { sessionId, cause: error }
      );
    }
  }

  /** See {@link getModel}; same Auto Model → cache translation. */
  public getSpecModeModel(): string {
    const configured =
      this.sessionSettings.specModeModel ??
      getSettingsService().getSpecModeModel();
    if (!isRouterModel(configured)) return configured;
    const resolved = this.resolveRouterDispatchModel();
    if (resolved.unprimedTelemetrySource !== undefined) {
      logWarn(
        '[Session] getSpecModeModel() on Auto Model session before priming; falling back to default',
        {
          sessionId: this.currentSessionId ?? undefined,
          fallbackModelId: resolved.unprimedTelemetrySource,
        }
      );
    }
    return resolved.modelId;
  }

  /** Display companion to {@link getSpecModeModel}; skips the Auto Model → cache translation. */
  public getDisplaySpecModeModel(): string {
    return (
      this.sessionSettings.specModeModel ??
      getSettingsService().getSpecModeModel()
    );
  }

  /**
   * Check if a spec mode model is configured for the current session.
   * No fallback to global settings — the global spec model is eagerly
   * copied into session settings at creation and load time.
   */
  public hasSpecModeModel(): boolean {
    return this.sessionSettings.specModeModel !== undefined;
  }

  private async appendUserOnlySystemMessageIfNotLast(
    text: string,
    messages: FactoryDroidMessage[]
  ): Promise<FactoryDroidMessage | undefined> {
    if (isLastMessageText(messages, text)) {
      return undefined;
    }

    return this.appendUserOnlySystemMessage(text, { messages });
  }

  /**
   * Get the enabled tool IDs for the current session.
   * These are additional tools enabled beyond defaults.
   */
  public getEnabledToolIds(): string[] {
    return this.sessionSettings.enabledToolIds || [];
  }

  /**
   * Set additional tool IDs to enable for the current session.
   * Used by CLI commands like --only-tools or /readiness-report.
   */
  public setEnabledToolIds(ids: string[]): void {
    this.setToolSelectionOverrides({ enabledToolIds: ids });
  }

  /**
   * Get the disabled tool IDs for the current session.
   */
  public getDisabledToolIds(): string[] {
    return this.sessionSettings.disabledToolIds || [];
  }

  /**
   * Set tool IDs to disable for the current session.
   */
  public setDisabledToolIds(ids: string[]): void {
    this.setToolSelectionOverrides({ disabledToolIds: ids });
  }

  /**
   * Get the restrictive allowlist tool IDs for the current session.
   */
  public getRestrictToolIds(): string[] {
    return this.sessionSettings.restrictToolIds || [];
  }

  /**
   * Set the restrictive allowlist tool IDs for the current session.
   */
  public setRestrictToolIds(ids: string[]): void {
    this.setToolSelectionOverrides({ restrictToolIds: ids });
  }

  /**
   * Update enabled/disabled/restrict tool overrides for the current session in a single write.
   */
  public setToolSelectionOverrides(params: {
    enabledToolIds?: string[];
    disabledToolIds?: string[];
    restrictToolIds?: string[];
  }): void {
    let changed = false;

    if (params.enabledToolIds !== undefined) {
      this.sessionSettings.enabledToolIds = params.enabledToolIds;
      changed = true;
    }

    if (params.disabledToolIds !== undefined) {
      this.sessionSettings.disabledToolIds = params.disabledToolIds;
      changed = true;
    }

    if (params.restrictToolIds !== undefined) {
      this.sessionSettings.restrictToolIds = params.restrictToolIds;
      changed = true;
    }

    if (changed && this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
    }
  }

  public getToolExecutionMode(): ToolExecutionMode {
    return (
      this.sessionSettings.toolExecutionMode ?? ToolExecutionMode.DirectOnly
    );
  }

  /**
   * The mode this session was explicitly given, if any. Unlike
   * `getToolExecutionMode`, this never reports a model-resolved mode, so it
   * is what a new subagent inherits: an explicit choice carries over, a
   * model-derived one is resolved again. A legacy pin is not a choice, so it
   * is not reported either.
   */
  public getToolExecutionModeOverride(): ToolExecutionMode | undefined {
    if (this.sessionSettings.toolExecutionModeLegacyPin) return undefined;
    return this.sessionSettings.toolExecutionModeOverride;
  }

  /**
   * Choose the tool surface explicitly (undefined: the model's default). It
   * applies at the next turn boundary, like a model switch; the pending mark
   * is saved, so a respawn before that turn still applies it.
   */
  public setToolExecutionModeOverride(mode: ToolExecutionMode | undefined): void {
    if (
      mode === this.sessionSettings.toolExecutionModeOverride &&
      !this.sessionSettings.toolExecutionModeLegacyPin
    ) {
      return;
    }
    this.sessionSettings.toolExecutionModeOverride = mode;
    this.sessionSettings.toolExecutionModeLegacyPin = undefined;
    this.sessionSettings.toolExecutionModeRefreshPending = true;
    this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
  }

  /**
   * Model id matched against `script_tool_models`: the active slot's choice,
   * or for Auto Model the model the router dispatches to, after any BYOK
   * swap, so a BYOK model gets the same mode whether picked by hand or by the
   * router. Unprimed router sessions report the router id and resolve again
   * after priming.
   */
  private getToolExecutionModeModelId(): string {
    const configured = this.getDisplayActiveModel();
    if (!isRouterModel(configured)) return configured;
    const routed = this.sessionSettings.effectiveFactoryRouterModel?.modelId;
    return routed === undefined
      ? configured
      : resolveFactoryRouterGenerationModel(routed);
  }

  /** The mode this session would resolve for `modelId`, without applying it. */
  public resolveToolExecutionModeForModel(modelId: string): ToolExecutionMode {
    return resolveToolExecutionMode({
      modelId,
      override: this.sessionSettings.toolExecutionModeOverride,
    });
  }

  private resolveToolExecutionModeForActiveModel(): void {
    const modelId = this.getToolExecutionModeModelId();
    this.sessionSettings.toolExecutionMode =
      this.resolveToolExecutionModeForModel(modelId);
    this.sessionSettings.toolExecutionModeModelId = modelId;
  }

  /**
   * Resume keeps the mode a session last ran with, so an existing
   * conversation never changes tool surface because `script_tool_models`
   * changed since it was saved. The mode is resolved again only at a turn
   * boundary after the active model changes.
   *
   * Sessions written before model-based mode selection have no
   * `toolExecutionModeModelId`. Pin them to the mode they last persisted
   * (direct tools when none was stored). The marker keeps the pin from
   * reaching new subagents, which have no history to stay consistent with.
   * The pin can be removed once such sessions are no longer resumable.
   */
  private pinToolExecutionModeOnLoad(): void {
    if (this.sessionSettings.toolExecutionModeModelId !== undefined) return;
    const mode =
      this.sessionSettings.toolExecutionMode ??
      this.sessionSettings.toolExecutionModeOverride ??
      ToolExecutionMode.DirectOnly;
    this.sessionSettings.toolExecutionMode = mode;
    if (this.sessionSettings.toolExecutionModeOverride === undefined) {
      this.sessionSettings.toolExecutionModeOverride = mode;
      this.sessionSettings.toolExecutionModeLegacyPin = true;
    }
    this.sessionSettings.toolExecutionModeModelId =
      this.getToolExecutionModeModelId();
  }

  /**
   * Re-resolve the tool execution mode when the active model or the explicit
   * mode changed since the last resolution. Call only at a turn boundary: the
   * mode must stay fixed while a turn's requests and Script runs are in
   * flight. Returns the new mode when it changed.
   */
  public refreshToolExecutionModeForActiveModel():
    | { previous: ToolExecutionMode; next: ToolExecutionMode }
    | undefined {
    if (!this.currentSessionId) return undefined;
    const { toolExecutionModeModelId, toolExecutionModeRefreshPending } =
      this.sessionSettings;
    if (
      !toolExecutionModeRefreshPending &&
      toolExecutionModeModelId !== undefined &&
      this.getToolExecutionModeModelId() === toolExecutionModeModelId
    ) {
      return undefined;
    }
    const previous = this.getToolExecutionMode();
    this.sessionSettings.toolExecutionModeRefreshPending = undefined;
    this.resolveToolExecutionModeForActiveModel();
    const next = this.getToolExecutionMode();
    this.saveSessionSettings({
      async: true,
      shouldSyncToCloud: next !== previous,
    });
    if (next === previous) return undefined;
    if (next !== ToolExecutionMode.DirectOnly) {
      void prewarmReplWorker({ cwd: getAgentWorkingDirectory() });
    }
    this.emitSessionSettingsChanged();
    return { previous, next };
  }

  public getAllowSubagentsInScripts(): boolean {
    return (
      this.sessionSettings.allowSubagentsInScripts ??
      DEFAULT_ALLOW_SUBAGENTS_IN_SCRIPTS
    );
  }

  public getCompactionThresholdCheckEnabled(): boolean {
    return this.sessionSettings.compactionThresholdCheckEnabled ?? true;
  }

  public setCompactionThresholdCheckEnabled(enabled: boolean): void {
    this.sessionSettings.compactionThresholdCheckEnabled = enabled;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    this.emitSessionSettingsChanged();
  }

  /**
   * Get the sessions directory for a given working directory.
   * If no cwd is provided, returns the default sessions directory.
   */
  private getSessionsDirectory(cwd?: string): string {
    if (!cwd) {
      return this.sessionsDir; // Default ~/.factory/sessions/
    }
    const dirName = sanitizePathToDirectoryName(cwd);
    return path.join(this.sessionsDir, dirName);
  }

  /**
   * Ensure a project-specific sessions directory exists with proper permissions.
   */
  private ensureProjectSessionsDirectory(cwd: string): void {
    const projectDir = this.getSessionsDirectory(cwd);
    if (!fs.existsSync(projectDir)) {
      fs.mkdirSync(projectDir, { recursive: true });
      setSecureDirectoryPermissionsSync(projectDir);
    }
  }

  public getSystemPrompt(): SystemPromptConfig | undefined {
    return this.sessionSettings.systemPrompt;
  }

  /**
   * Get the attachments directory for a session.
   */
  private getAttachmentsDirectory(sessionId: string): string {
    return path.join(this.sessionsDir, sessionId, 'attachments');
  }

  /**
   * Processes file attachments: saves PDFs to disk and adds path reference.
   * Text files are kept in-memory and not saved to disk.
   * Returns processed files with path set for PDFs.
   */
  public async processFileAttachments(
    sessionId: string,
    files: DocumentSource[] | undefined
  ): Promise<DocumentSource[] | undefined> {
    if (!files || files.length === 0) {
      return files;
    }

    const attachmentsDir = this.getAttachmentsDirectory(sessionId);
    await fs.promises.mkdir(attachmentsDir, { recursive: true });
    setSecureDirectoryPermissionsSync(attachmentsDir);

    const processedFiles: DocumentSource[] = [];

    for (const incoming of files) {
      // Only this method may set a PDF's path; a client-supplied one would
      // make populatePdfDataFromDisk read an arbitrary local file.
      const file = withoutClientPath(incoming);
      if (!file.data) {
        processedFiles.push(file);
        continue;
      }

      // Only save PDFs to disk - text files keep their data in-memory
      if (file.mediaType === 'application/pdf') {
        // Check PDF size — oversized PDFs fall back to text extraction
        const rawSize = Math.ceil((file.data.length * 3) / 4); // Approximate decoded size from base64
        if (rawSize > MAX_PDF_SIZE_BYTES) {
          const maxMB = MAX_PDF_SIZE_BYTES / (1024 * 1024);
          const fileMB = (rawSize / (1024 * 1024)).toFixed(1);
          logWarn(
            '[Session] PDF attachment exceeds native size limit, falling back to text extraction',
            {
              name: file.name,
              size: Number(fileMB),
              limit: maxMB,
            }
          );

          // Try to extract text from the oversized PDF
          let parsedData = 'parsedData' in file ? file.parsedData : undefined;
          if (!parsedData) {
            try {
              const { getDocumentProxy, extractText } = await import('unpdf');
              const buffer = Buffer.from(file.data, 'base64');
              const pdf = await getDocumentProxy(new Uint8Array(buffer));
              const result = await extractText(pdf, { mergePages: true });
              parsedData = result.text.trim() || undefined;
            } catch {
              logWarn(
                '[Session] PDF text extraction failed for oversized attachment',
                { name: file.name }
              );
            }
          }

          const name = file.name ?? 'document.pdf';
          const pdfSource: Base64PDFSource = {
            type: DocumentSourceType.Base64,
            mediaType: 'application/pdf',
            data: '',
            parsedData:
              parsedData ??
              `[PDF: ${name} — too large for native support, text extraction failed]`,
            name,
          };
          processedFiles.push(pdfSource);
          continue;
        }

        // The client's name is display-only; never let it shape the path.
        const filename = `${Date.now()}-${randomUUID()}.pdf`;
        const filePath = path.resolve(attachmentsDir, filename);
        if (!filePath.startsWith(path.resolve(attachmentsDir) + path.sep)) {
          throw new MetaError('PDF attachment path escapes its directory', {
            sessionId,
          });
        }

        // Decode and save PDF file
        const buffer = Buffer.from(file.data, 'base64');
        await fs.promises.writeFile(filePath, buffer);

        logInfo('[Session] Saved PDF attachment', {
          sessionId,
          name: filename,
          path: filePath,
          type: file.mediaType,
        });

        // PDF: keep data for immediate use, set path for disk storage
        const pdfSource: Base64PDFSource = {
          type: DocumentSourceType.Base64,
          mediaType: 'application/pdf',
          data: file.data,
          parsedData: 'parsedData' in file ? file.parsedData : undefined,
          name: file.name,
          path: filePath,
        };
        processedFiles.push(pdfSource);
      } else {
        // Text files: keep data as-is, no disk storage needed
        processedFiles.push(file);
      }
    }

    return processedFiles;
  }

  /**
   * Get all project directories (subdirectories starting with hyphen).
   */
  private getAllProjectDirectories(): string[] {
    if (!fs.existsSync(this.sessionsDir)) {
      return [];
    }

    const entries = fs.readdirSync(this.sessionsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('-'))
      .map((entry) => path.join(this.sessionsDir, entry.name));
  }

  /**
   * Find a session file across different directories.
   * Searches in: 1) Current project directory, 2) Global directory, 3) All project directories (if allowed)
   *
   * @param params.sessionId - The session ID to find
   * @param params.searchAllProjects - Whether to search all project directories if not found in current project or global
   */
  private findSessionFile(params: {
    sessionId: string;
    searchAllProjects?: boolean;
  }): string | null {
    const { sessionId, searchAllProjects = false } = params;
    const currentCwd = getAgentWorkingDirectory();

    // 1. Try current working directory first
    const projectPath = this.getSessionMessagesPath(
      sessionId,
      this.getSessionsDirectory(currentCwd)
    );
    if (fs.existsSync(projectPath)) {
      return projectPath;
    }

    // 2. Try global sessions directory (backward compatibility)
    const globalPath = this.getSessionMessagesPath(sessionId);
    if (fs.existsSync(globalPath)) {
      return globalPath;
    }

    // 3. Check the dedicated btw fork directory before scanning project
    // directories. btw forks are also loaded by the parent CLI process
    // which may create a stale project-dir copy; the btw copy is
    // the authoritative source.
    const btwPath = path.join(
      this.getBtwSessionsDirectory(),
      `${sessionId}.jsonl`
    );
    if (fs.existsSync(btwPath)) {
      return btwPath;
    }

    // 4. Search all session directories (only if flag is set)
    if (searchAllProjects) {
      const sessionDirs = this.getAllProjectDirectories();
      for (const dir of sessionDirs) {
        const dirSessionPath = path.join(dir, `${sessionId}.jsonl`);
        if (fs.existsSync(dirSessionPath)) {
          return dirSessionPath;
        }
      }
    }

    return null;
  }

  private findSessionSettingsPath(
    sessionId: string,
    searchAllProjects: boolean = false
  ): string | null {
    const sessionPath = this.findSessionFile({
      sessionId,
      searchAllProjects,
    });
    return sessionPath
      ? path.join(path.dirname(sessionPath), `${sessionId}.settings.json`)
      : null;
  }

  private ensureSessionsDirectory(): void {
    const factoryDir = path.join(getFactoryHome(), getFactoryDirName());
    if (!fs.existsSync(factoryDir)) {
      fs.mkdirSync(factoryDir, { recursive: true });
      setSecureDirectoryPermissionsSync(factoryDir);
    }
    if (!fs.existsSync(this.sessionsDir)) {
      fs.mkdirSync(this.sessionsDir, { recursive: true });
      setSecureDirectoryPermissionsSync(this.sessionsDir);
    }
  }

  private getBtwSessionsDirectory(): string {
    return path.join(this.sessionsDir, 'btw');
  }

  private ensureBtwSessionsDirectory(): void {
    const dir = this.getBtwSessionsDirectory();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      setSecureDirectoryPermissionsSync(dir);
    }
  }

  /**
   * Creates a new session and sets it as the current active session.
   * @param params - Session creation parameters
   * @param params.firstUserMessage - Optional first user message for title generation
   * @param params.parentSessionId - Optional parent session ID for linked sessions
   * @param params.cwd - Working directory (defaults to process.cwd())
   */
  public async createNewSession(
    params?: CreateNewSessionParams
  ): Promise<string> {
    const sessionId = generateUUID();
    return this.createSessionWithId({
      sessionId,
      firstUserMessage: params?.firstUserMessage,
      parentSessionId: params?.parentSessionId,
      callingSessionId: params?.callingSessionId,
      callingToolUseId: params?.callingToolUseId,
      cwd: params?.cwd,
      tags: params?.tags,
      title: params?.title,
      organizationId: params?.organizationId,
      enabledToolIds: params?.enabledToolIds,
      disabledToolIds: params?.disabledToolIds,
      restrictToolIds: params?.restrictToolIds,
      initialSettings: params?.initialSettings,
      autoRejectPermissionRequests: params?.autoRejectPermissionRequests,
      disableBuiltinSkills: params?.disableBuiltinSkills,
    });
  }

  public async ensureCurrentSession(
    params?: CreateNewSessionParams
  ): Promise<string> {
    if (this.currentSessionId) {
      return this.currentSessionId;
    }

    if (!this.ensureCurrentSessionPromise) {
      this.ensureCurrentSessionPromise = this.createNewSession(params).finally(
        () => {
          this.ensureCurrentSessionPromise = null;
        }
      );
    }

    return this.ensureCurrentSessionPromise;
  }

  /**
   * Session creation/load/fork snapshot flag-derived settings
   * (`script_tool_models`, `AutoProviderRouting`) into persisted session state,
   * so they must not race the detached startup flag warmup: join the
   * single-flight fetch first. Stale-while-revalidate makes the join instant
   * on any machine that has started once; the budget exists so the cold path
   * (first-ever startup, org switch) can never hang session creation on the
   * network. On timeout or failure the snapshot falls back to the cached
   * values exactly like every other flag consumer.
   */
  private async ensureFeatureFlagsSettled(): Promise<void> {
    let budgetTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        fetchFeatureFlags(),
        new Promise<void>((resolve) => {
          budgetTimer = setTimeout(
            resolve,
            SESSION_FLAG_SNAPSHOT_JOIN_BUDGET_MS
          );
          budgetTimer.unref();
        }),
      ]);
    } catch (error) {
      logWarn(
        '[Session] Feature-flag warmup failed before session settings snapshot',
        { cause: error }
      );
    } finally {
      clearTimeout(budgetTimer);
    }
  }

  /**
   * Creates a session with a specific ID and sets it as the current active session.
   * This is used when syncing with a pre-created session from backend.
   *
   * @param params - Session creation parameters
   * @param params.sessionId - The specific session ID to use
   * @param params.firstUserMessage - Optional first user message for title generation
   * @param params.parentSessionId - Optional parent session ID (for linking sessions, e.g., after compaction)
   * @param params.skipRemoteCreation - If true, skip remote session creation (session already exists remotely)
   * @param params.cwd - Working directory where the session is created
   * @returns The session ID
   * @throws {MetaError} If a transcript for this ID is stored elsewhere with
   *   a saved folder other than `cwd`. An existing transcript is loaded
   *   instead; only one at this creation's own path is replaced when it
   *   fails to load.
   */
  public async createSessionWithId(
    params: CreateSessionWithIdParams
  ): Promise<string> {
    const facts: SettingsProvenanceFact[] = [];
    let readiness: Record<string, unknown> | undefined;
    let outcome: 'success' | 'failure' = 'failure';
    try {
      const sessionId = await this.createSessionWithIdInternal(params, {
        record: (...observed) => facts.push(...observed),
        captureReadiness: (value) => {
          readiness = value;
        },
      });
      outcome = 'success';
      return sessionId;
    } finally {
      if (facts.length)
        logInfo('[Session] Settings provenance', {
          sessionId: params.sessionId,
          operation: 'create',
          outcome,
          data: JSON.stringify(readiness),
          origin: this.currentSessionOrigin,
          ...(outcome === 'success'
            ? { modelId: loggableModelRef(this.sessionSettings.model) }
            : {}),
          ...settingsProvenance(facts),
        });
    }
  }

  private async createSessionWithIdInternal(
    params: CreateSessionWithIdParams,
    { record, captureReadiness }: SessionSelectionRecorder
  ): Promise<string> {
    await this.ensureFeatureFlagsSettled();
    const {
      sessionId,
      firstUserMessage,
      parentSessionId,
      callingSessionId,
      callingToolUseId,
      skipRemoteCreation = false,
      source = 'startup',
      cwd = getAgentWorkingDirectory(),
      hostId: requestedHostId,
      computerId,
      machineConnectionType,
      selectedWorkspaceId,
      workspaceSandboxId,
      decompSessionType,
      decompMissionId,
      inheritTokenUsage,
      sessionLocation,
      sessionSource,
      tags: requestedTags,
      privacyLevel,
      organizationId: requestedOrganizationId,
      title: explicitSessionTitle,
      enabledToolIds,
      disabledToolIds,
      restrictToolIds,
      initialSettings,
      autoRejectPermissionRequests = false,
      disableBuiltinSkills = false,
    } = params;
    this.currentSessionAutoRejectPermissionRequests =
      autoRejectPermissionRequests;
    this.currentSessionDisableBuiltinSkills = disableBuiltinSkills;
    // Set before the existing-file early-return so the loadSession delegation
    // still inherits source/location.
    this.currentSessionSource = sessionSource;
    this.currentSessionLocation = sessionLocation;
    const effectiveCwd = cwd || getAgentWorkingDirectory();
    const resolvedMachineConnectionType =
      machineConnectionType ?? MachineConnectionType.TUI;
    const hostId =
      requestedHostId ??
      (await getHostIdentityService().getHostIdentity()).hostId;

    const missionTagMetadata = getMissionSessionTagMetadata(requestedTags);
    const resolvedDecompSessionType =
      getDecompSessionTypeFromTags(requestedTags) ?? decompSessionType;
    const resolvedDecompMissionId =
      missionTagMetadata?.missionId ??
      decompMissionId ??
      (resolvedDecompSessionType === DecompSessionType.Orchestrator
        ? sessionId
        : undefined);
    if (
      resolvedDecompSessionType === DecompSessionType.Worker &&
      !resolvedDecompMissionId
    ) {
      throw new MetaError('Worker sessions require an orchestrator session ID');
    }
    const resolvedMissionTagMetadata =
      resolvedDecompSessionType && resolvedDecompMissionId
        ? {
            role: resolvedDecompSessionType,
            missionId: resolvedDecompMissionId,
          }
        : undefined;
    const tags = this.withMissionV2Identity(
      resolvedMissionTagMetadata
        ? upsertMissionSessionTag(requestedTags, resolvedMissionTagMetadata)
        : requestedTags,
      sessionId
    );

    // A mission's members link to it through callingSessionId: that is how the
    // backend lists a mission's children. Workers and Missions 2.0 agents get
    // it from their tag when the client that started them did not send it,
    // as a client launching an agent (rather than a daemon spawning one)
    // cannot.
    const missionV2Pointer = getMissionV2SessionTagPointer(tags);
    const resolvedCallingSessionId =
      callingSessionId ??
      (resolvedDecompSessionType === DecompSessionType.Worker
        ? resolvedDecompMissionId
        : missionV2Pointer?.kind === MissionV2SessionKind.Agent
          ? missionV2Pointer.missionId
          : undefined);

    // Ensure project directory exists if cwd provided
    this.ensureProjectSessionsDirectory(effectiveCwd);

    const sessionPath = this.getSessionMessagesPath(
      sessionId,
      this.getSessionsDirectory(effectiveCwd)
    );

    // A transcript stored under another key is opened, never shadowed by a
    // second file here, but only when its saved folder is the one entered:
    // a TUI resume enters that folder and then initializes its daemon session
    // with the same id. Any other folder (or a relative one saved before
    // request folders were resolved) would run it somewhere it never ran.
    const existingSessionPath = this.findSessionFile({
      sessionId,
      searchAllProjects: true,
    });
    const storedElsewhere =
      existingSessionPath !== null && existingSessionPath !== sessionPath;
    if (storedElsewhere) {
      const savedCwd = await this.getSessionWorkingDirectory(sessionId);
      const savedFolder = savedCwd === undefined ? '' : expandTilde(savedCwd);
      let entersSavedFolder = false;
      if (path.isAbsolute(savedFolder)) {
        try {
          entersSavedFolder =
            fs.realpathSync(savedFolder) === fs.realpathSync(effectiveCwd);
        } catch {
          // A saved folder that no longer exists is not the one entered.
        }
      }
      if (!entersSavedFolder) {
        throw new MetaError(
          'Session already exists in another folder; use load_session',
          { sessionId }
        );
      }
    }
    if (existingSessionPath) {
      try {
        logInfo('[Session] Session already exists locally, loading instead', {
          sessionId,
        });
        await this.loadSession(sessionId, {
          sessionStartSource: source,
          autoRejectPermissionRequests,
          disableBuiltinSkills,
          sessionSource,
          sessionLocation,
        });
        return sessionId;
      } catch (error) {
        if (error instanceof SessionNotFoundError || storedElsewhere) {
          throw error;
        }
        // Session file exists but is corrupted - delete and recreate
        logException(
          error,
          '[Session] Failed to load existing session, recreating file',
          {
            sessionId,
          }
        );
        fs.rmSync(sessionPath, { force: true });
        // Continue to create new session with same ID
      }
    }

    // Resolve source/location for a genuinely new session with the same
    // precedence used on load: an explicit source (e.g. a delegated session)
    // wins, otherwise attribute to the creating client's surface
    // (TUI/desktop/ACP/web). This ensures a fresh interactive session records its
    // surface and propagates that attribution to subagent spawns instead of
    // resolving to Unknown on a later load.
    const resolvedSessionSource =
      sessionSource ?? this.surfaceSessionSource(sessionId);
    this.currentSessionSource = resolvedSessionSource;
    this.currentSessionLocation = sessionLocation;

    const title = explicitSessionTitle
      ? sanitizeSessionTitle(explicitSessionTitle)
      : SessionService.generateTitle(firstUserMessage);
    const owner = SessionService.getCurrentUser();
    const organizationId =
      requestedOrganizationId ??
      (await getActiveOrganizationId(getRuntimeAuthConfig())) ??
      undefined;

    const sessionSummary: SessionSummaryEvent = {
      type: 'session_start',
      id: sessionId,
      title,
      ...(explicitSessionTitle ? { isSessionTitleManuallySet: true } : {}),
      owner,
      ...(organizationId ? { organizationId } : {}),
      ...(parentSessionId ? { parent: parentSessionId } : {}),
      ...(resolvedCallingSessionId
        ? { callingSessionId: resolvedCallingSessionId }
        : {}),
      ...(callingToolUseId ? { callingToolUseId } : {}),
      version: 2,
      cwd: effectiveCwd,
      ...(hostId ? { hostId } : {}),
      ...(hasMissionV2SessionTag(tags)
        ? { privacyLevel: privacyLevel ?? SessionPrivacyLevel.Private }
        : {}),
    };

    fs.writeFileSync(
      sessionPath,
      `${escapeJsonLineSeparators(JSON.stringify(sessionSummary))}\n`
    );
    setSecureFilePermissionsSync(sessionPath);

    // Counted here rather than in createNewSession so caller-supplied ids
    // (SessionController) count too, and only after the summary write so a
    // failed creation cannot count. Clean resumes hit the load-existing early
    // return above; a corrupt or missing file falls through, recreates, and
    // counts as a creation. Deliberately NOT counted: compaction successors
    // (createInactiveSessionWithId) and /fork copies, which are bookkeeping
    // copies of work already counted once — the metric means sessions a user
    // or automation started. Identity and session stamping happen at export
    // time, so the counter carries no attributes of its own.
    CustomerMetrics.addToCounter(MetricName.SESSION_COUNT, 1);

    // Capture any pending settings that were set before the session existed
    // (e.g., user pressed Ctrl+N before the async session creation completed).
    const pendingSettings = !this.currentSessionId
      ? { ...this.sessionSettings }
      : {};

    this.setActiveSession({
      sessionId,
      cwd: effectiveCwd,
      hostId,
      title,
      historyTruncatedAtCompaction: false,
    });
    void prewarmConnectorToolsCache().catch((error) => {
      logWarn('[Session] Failed to prewarm new session connector tools', {
        cause: error,
      });
    });
    this.currentDecompMissionId = resolvedDecompMissionId;
    this.currentDecompSessionType = resolvedDecompSessionType;
    this.currentMissionStateId = null;
    this.currentMissionStateIdBaseSession = null;
    await this.refreshMissionStateId();
    this.currentMissionSettings = undefined;
    this.currentMissionSettingsMissionId = undefined;
    this.lastMessageId = null;
    this.persistedMessageIds = new Set();
    this.activeUserMessageSource = undefined;
    this.onboardingTurn = undefined;
    this.wasSessionResumed = false; // New session, not resumed
    this.sessionEndHooksExecuted = false;
    this.sessionEndListenersNotified = false;
    this.promptCacheKeyLease = undefined;
    this.resetSessionTokenUsageEmitter();

    // Initialize session settings from global defaults, applying any
    // pending values that were set before the session existed.
    const settingsService = getSettingsService();

    const hasGlobalSpecModel = settingsService.hasSpecModeModel();

    const resolvedDefaults = resolveInteractionSettingsWithLegacyFallback({
      interactionMode: settingsService.getInteractionMode(),
      autonomyLevel: settingsService.getAutonomyLevel(),
      autonomyMode: settingsService.getAutonomyMode(),
    });
    const defaultInteractionMode =
      resolvedDefaults.interactionMode ?? DroidInteractionMode.Auto;
    const defaultAutonomyLevel =
      resolvedDefaults.autonomyLevel ?? AutonomyLevel.Off;

    const isSoftwareFactory = tags?.some((tag) =>
      tag.name.startsWith('software-factory-')
    );
    if (isSoftwareFactory) {
      await getRegion(getRuntimeAuthConfig());
    }
    // initialSettings (from caller) take priority over pendingSettings (from
    // pre-session UI interactions) which take priority over global defaults.
    captureReadiness(settingsService.getModelPreferenceReadiness());
    record(
      ...settingsProvenanceFromChain(settingsService.getDebugResolutionChain())
    );
    record(
      ...modelFacts(pendingSettings, {
        source: SettingsProvenanceSource.Pending,
        intent: SettingsProvenanceIntent.NamedModel,
      }),
      ...modelFacts(initialSettings ?? {}, {
        source: SettingsProvenanceSource.Explicit,
        intent: SettingsProvenanceIntent.NamedModel,
      })
    );
    const requestedSessionDefaults = {
      model:
        initialSettings?.model ??
        pendingSettings.model ??
        settingsService.getModel(
          isSoftwareFactory ? SOFTWARE_FACTORY_MODEL : undefined,
          record
        ),
      reasoningEffort:
        initialSettings?.reasoningEffort ??
        pendingSettings.reasoningEffort ??
        settingsService.getReasoningEffort(record),
      // When initialSettings explicitly provides specModeModel (even as null
      // to clear), treat it as a hard override with no fallback to
      // pending/global.
      specModeModel:
        initialSettings?.specModeModel !== undefined
          ? (initialSettings.specModeModel ?? undefined)
          : (pendingSettings.specModeModel ??
            (hasGlobalSpecModel
              ? settingsService.getSpecModeModel(record)
              : undefined)),
      specModeReasoningEffort:
        initialSettings?.specModeReasoningEffort !== undefined
          ? (initialSettings.specModeReasoningEffort ?? undefined)
          : (pendingSettings.specModeReasoningEffort ??
            (hasGlobalSpecModel
              ? settingsService.getSpecModeReasoningEffort(record)
              : undefined)),
    };
    // An unset spec effort resolves to the spec model's own default. When
    // that model is upgraded, the replacement's default applies instead of
    // carrying the legacy model's default forward.
    const explicitSpecModeReasoningEffort =
      initialSettings?.specModeReasoningEffort !== undefined
        ? (initialSettings.specModeReasoningEffort ?? undefined)
        : (pendingSettings.specModeReasoningEffort ??
          (hasGlobalSpecModel
            ? settingsService.getSettings().general?.sessionDefaultSettings
                ?.specModeReasoningEffort
            : undefined));
    // Models the caller named for this session rather than saved defaults.
    const callerPickedModel =
      initialSettings?.model !== undefined ||
      pendingSettings.model !== undefined;
    const callerPickedSpecModel =
      initialSettings?.specModeModel !== undefined ||
      pendingSettings.specModeModel !== undefined;
    const keepPickedLegacyModels = !upgradesPickedLegacyModels({
      origin: this.currentSessionOrigin,
      isChildSession: Boolean(resolvedCallingSessionId),
      isMissionWorker: resolvedDecompSessionType === DecompSessionType.Worker,
    });
    // New sessions start on the current model line unless the user kept the
    // legacy model, the enterprise does not allow its replacement, or a
    // programmatic caller named the legacy model itself.
    const legacyModelUpgrades = (
      await this.resolveLegacyModelUpgrades({
        sessionDefaultSettings: {
          ...requestedSessionDefaults,
          ...(keepPickedLegacyModels && callerPickedModel
            ? { model: undefined }
            : {}),
          ...(keepPickedLegacyModels && callerPickedSpecModel
            ? { specModeModel: undefined }
            : {}),
          specModeReasoningEffort: explicitSpecModeReasoningEffort,
        },
      })
    ).map((upgrade) =>
      upgrade.slot === LegacyModelUpgradeSlot.SpecMode &&
      upgrade.reasoningEffort === undefined
        ? {
            ...upgrade,
            reasoningEffort: getModelDefaultReasoningEffort(upgrade.toModelId),
          }
        : upgrade
    );
    const upgradedSessionDefaults =
      applyLegacyModelUpgradesToGeneral(
        { sessionDefaultSettings: requestedSessionDefaults },
        legacyModelUpgrades
      )?.sessionDefaultSettings ?? requestedSessionDefaults;
    record(
      ...modelUpgradeFacts(
        {
          ...requestedSessionDefaults,
          specModeReasoningEffort: explicitSpecModeReasoningEffort,
        },
        upgradedSessionDefaults
      )
    );
    const sessionModel =
      upgradedSessionDefaults.model ?? requestedSessionDefaults.model;
    const sessionEffort =
      upgradedSessionDefaults.reasoningEffort ??
      requestedSessionDefaults.reasoningEffort;
    const sessionSpecModel = upgradedSessionDefaults.specModeModel;
    const sessionSpecEffort = upgradedSessionDefaults.specModeReasoningEffort;
    // Orchestrator sessions must use Mission mode so the mission UI (green border)
    // renders correctly. Without this, /new in mission mode would reset the
    // interactionMode to the global default (Auto) and the green box would vanish.
    const sessionInteractionMode =
      resolvedDecompSessionType === DecompSessionType.Orchestrator
        ? DroidInteractionMode.Mission
        : (initialSettings?.interactionMode ??
          pendingSettings.interactionMode ??
          defaultInteractionMode);
    // Callers (mission workers, daemon dispatchers, backend delegation) can
    // request High directly, so clamp to the managed org maximum here rather
    // than trusting the requested level.
    const sessionAutonomyLevel = applyMaxAutonomyLevel(
      initialSettings?.autonomyLevel ??
        pendingSettings.autonomyLevel ??
        defaultAutonomyLevel
    );
    const sessionAutonomyMode = deriveAutonomyMode(
      sessionInteractionMode,
      sessionAutonomyLevel
    );
    const sessionCompactionThresholdCheckEnabled =
      initialSettings?.compactionThresholdCheckEnabled ??
      pendingSettings.compactionThresholdCheckEnabled ??
      settingsService.getDefaultCompactionThresholdCheckEnabled();
    const toolExecutionModeOverride =
      initialSettings?.toolExecutionMode ??
      pendingSettings.toolExecutionModeOverride;
    const sessionAllowSubagentsInScripts =
      initialSettings?.allowSubagentsInScripts ??
      pendingSettings.allowSubagentsInScripts ??
      settingsService.getUserAllowSubagentsInScripts() ??
      DEFAULT_ALLOW_SUBAGENTS_IN_SCRIPTS;
    const sessionSystemPrompt =
      initialSettings?.systemPrompt ?? pendingSettings.systemPrompt;

    // A worktree this process created for this run (`droid --worktree` /
    // `droid exec --worktree`). Recording a freshly created checkout as
    // persistent keeps it outside the daemon's auto-delete budget and groups
    // the session under its parent project.
    const processWorktree = getExecRuntimeConfig().getWorktreeInfo();
    const worktreeMetadata: SessionWorktreeMetadata | undefined =
      processWorktree &&
      normalizeWorktreePath(effectiveCwd) ===
        normalizeWorktreePath(processWorktree.path)
        ? {
            ...(processWorktree.branch
              ? { branch: processWorktree.branch }
              : {}),
            ...(processWorktree.isNewlyCreated
              ? { lifecycle: WorktreeLifecycle.Persistent }
              : {}),
            path: processWorktree.path,
            ...(processWorktree.parentWorktreePath
              ? { parentWorktreePath: processWorktree.parentWorktreePath }
              : {}),
            repoRoot: processWorktree.repoRoot,
          }
        : undefined;

    this.sessionSettings = {
      assistantActiveTimeMs: 0,
      model: sessionModel,
      reasoningEffort: clampReasoningEffortForModel(
        sessionModel,
        sessionEffort
      ),
      interactionMode: sessionInteractionMode,
      autonomyLevel: sessionAutonomyLevel,
      autonomyMode: sessionAutonomyMode,
      specModeModel: sessionSpecModel,
      specModeReasoningEffort:
        sessionSpecModel && sessionSpecEffort
          ? clampReasoningEffortForModel(sessionSpecModel, sessionSpecEffort)
          : sessionSpecEffort,
      compactionThresholdCheckEnabled: sessionCompactionThresholdCheckEnabled,
      ...(toolExecutionModeOverride !== undefined && {
        toolExecutionModeOverride,
      }),
      allowSubagentsInScripts: sessionAllowSubagentsInScripts,
      ...(worktreeMetadata ? { worktree: worktreeMetadata } : {}),
      ...(sessionSystemPrompt !== undefined && {
        systemPrompt: sessionSystemPrompt,
      }),
      ...(initialSettings?.standardModelsToRestoreWhenUsageIsAvailable && {
        standardModelsToRestoreWhenUsageIsAvailable:
          initialSettings.standardModelsToRestoreWhenUsageIsAvailable,
      }),
      // Daemon (Hackbot ADR-0003): kept in the session's own settings file,
      // never in the user's settings, so a load restores them.
      ...(initialSettings?.allowedSkills !== undefined && {
        allowedSkills: [...initialSettings.allowedSkills],
      }),
      ...(initialSettings?.droidShieldEnabled !== undefined && {
        droidShieldEnabled: initialSettings.droidShieldEnabled,
      }),
      ...(initialSettings?.sandboxProfile !== undefined && {
        sandboxProfile: initialSettings.sandboxProfile,
        ...(initialSettings.hbCapToken !== undefined && {
          hbCapToken: initialSettings.hbCapToken,
        }),
        ...(initialSettings.hbSandbox !== undefined && {
          hbSandbox: initialSettings.hbSandbox,
        }),
        ...(initialSettings.hbStopHook !== undefined && {
          hbStopHook: initialSettings.hbStopHook,
        }),
        ...(initialSettings.hbPreCompactHook !== undefined && {
          hbPreCompactHook: initialSettings.hbPreCompactHook,
        }),
      }),
      ...(initialSettings?.orchestratorCompactionTokenLimit !== undefined && {
        orchestratorCompactionTokenLimit:
          initialSettings.orchestratorCompactionTokenLimit,
      }),
      ...(initialSettings?.workstreamProfile !== undefined && {
        workstreamProfile: initialSettings.workstreamProfile,
      }),
      ...(tags ? { tags } : {}),
      // Preserve enabledToolIds from params or pending settings (set before session created)
      ...((enabledToolIds?.length ||
        pendingSettings.enabledToolIds?.length) && {
        enabledToolIds: enabledToolIds ?? pendingSettings.enabledToolIds,
      }),
      ...((disabledToolIds?.length ||
        pendingSettings.disabledToolIds?.length) && {
        disabledToolIds: disabledToolIds ?? pendingSettings.disabledToolIds,
      }),
      ...((restrictToolIds?.length ||
        pendingSettings.restrictToolIds?.length) && {
        restrictToolIds: restrictToolIds ?? pendingSettings.restrictToolIds,
      }),
    };
    this.followTaggedMissionCloudSync();
    record(
      ...effortChanges(
        {
          reasoningEffort: sessionEffort,
          specModeReasoningEffort: sessionSpecEffort,
        },
        this.sessionSettings
      )
    );
    this.refreshProviderRouting({ refreshRouting: true });
    const modelFallback = this.migrateSessionModels({
      enforceProviderLock: false,
      record,
      // Preserve the strict setter semantics removed from SessionController:
      // an explicitly requested model may migrate to an allowed fallback,
      // but creation still fails if policy leaves no usable model.
      requireAllowedInitialModels: {
        model: initialSettings?.model !== undefined,
        specModeModel: initialSettings?.specModeModel !== undefined,
      },
    });
    // Resolve after model migration so the mode matches the model this
    // session will actually send to.
    this.resolveToolExecutionModeForActiveModel();
    if (this.getToolExecutionMode() !== ToolExecutionMode.DirectOnly) {
      void prewarmReplWorker({ cwd: effectiveCwd });
    }
    // A session precreated from bounded/provisional org state pins model and
    // autonomy before hydration lands; re-clamp once policy arrives.
    this.scheduleOrgPolicyRevalidation();
    this.syncAutomationSkillSource();

    // Inherit token usage from parent session (e.g., during compaction) or reset to zero
    if (inheritTokenUsage) {
      this.sessionTokenUsage = normalizeTokenUsage(inheritTokenUsage);
      this.sessionSettings.tokenUsage = { ...this.sessionTokenUsage };
      logInfo('[Session] Inheriting token usage from parent session', {
        sessionId,
        inputTokens: inheritTokenUsage.inputTokens,
        outputTokens: inheritTokenUsage.outputTokens,
        cachedTokensWritten: inheritTokenUsage.cacheCreationTokens,
        cachedTokensRead: inheritTokenUsage.cacheReadTokens,
        reasoningTokens: inheritTokenUsage.thinkingTokens,
      });
    } else {
      this.resetTokenUsage();
    }
    this.recomputeInclusiveTokenUsage();
    // Inform telemetry client of the new active session
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.setSessionId(sessionId);
    } else {
      CliTelemetryClient.getInstance().setSessionId(sessionId);
    }

    // Register the remote create before any follow-up cloud syncs (including
    // the initial settings save below) so CloudSyncService can queue them
    // behind /api/sessions/create instead of racing update-settings first.
    const shouldSkipRemoteCreation = skipRemoteCreation;
    if (shouldSkipRemoteCreation) {
      logInfo('[SessionService] Skipping remote session creation', {
        skipRemoteCreation,
      });
    }
    const createParams: SyncSessionCreateParams = {
      sessionId,
      title,
      machineConnectionType: resolvedMachineConnectionType,
      parentSessionId,
      callingSessionId: resolvedCallingSessionId,
      callingToolUseId,
      hostId,
      computerId,
      sessionLocation,
      sessionSource: resolvedSessionSource,
      tags,
      ...(privacyLevel ? { privacyLevel } : {}),
      selectedWorkspaceId,
      workspaceSandboxId,
      cwd: effectiveCwd,
    };
    if (!shouldSkipRemoteCreation && !isSessionCloudSyncExcluded(tags)) {
      const registration: SessionMetadataRegistration = {
        sessionId,
        title: explicitSessionTitle ? title : null,
        organizationId,
        machineConnectionType: resolvedMachineConnectionType,
        parentSessionId,
        callingSessionId: resolvedCallingSessionId,
        callingToolUseId,
        hostId,
        computerId,
        sessionSource: resolvedSessionSource,
        tags,
        ...(privacyLevel ? { privacyLevel } : {}),
      };
      if (this.cloudSessionSync) {
        this.registerIfContentRefused(
          getCloudSyncService().syncSessionCreate(createParams, {
            consent: this.getCloudSyncConsent(),
          }),
          registration
        );
      } else {
        this.registerSessionMetadata({
          ...registration,
          ...this.createOnSync(createParams),
        });
      }
    }

    // Lifecycle-enrolled delegations confirm the session to the backend
    // through the lifecycle endpoint regardless of the cloud-session-sync
    // setting; the first event also recovers the delegationState session
    // stamp if the spine's create timed out.
    const lifecycleTag = getRemoteDelegationLifecycleTag(tags);
    if (lifecycleTag && !isSessionCloudSyncExcluded(tags)) {
      void getRemoteDelegationService().postSessionStarted({
        sessionId,
        tag: lifecycleTag,
      });
    }

    this.saveSessionSettings({ async: false, shouldSyncToCloud: true });
    reportMissionV2Started({
      identity: this.getMissionV2Identity(),
      surface: resolvedSessionSource?.platform,
      trigger: MissionV2StartTrigger.NewSession,
    });

    // Notify UI hooks that session settings have been initialized
    this.emitSessionSettingsChanged();

    // The requested model came from the client (or persisted defaults); if
    // the pipeline moved the session elsewhere, say so in the transcript so
    // the user is not surprised by the model they end up talking to. The
    // notice is informational and must never fail the create.
    if (modelFallback) {
      try {
        await this.appendUserOnlySystemMessage(modelFallback.message);
      } catch (error) {
        logException(
          error,
          '[Session] Failed to post model fallback notice on session create',
          { sessionId }
        );
      }
    }

    // No notice: on the origins that would be told, a model the caller names
    // is kept, so every create-time upgrade there is of a saved default, and
    // saved defaults upgrade silently whether or not the settings layer had
    // already applied them.
    if (legacyModelUpgrades.length > 0) {
      reportLegacyModelUpgrades({
        upgrades: legacyModelUpgrades,
        phase: LegacyModelUpgradePhase.SessionCreate,
        surface:
          this.currentSessionOrigin ??
          (resolvedCallingSessionId ? 'child' : 'unattributed'),
      });
    }

    // Execute SessionStart hooks for new session
    await this.executeSessionStartHooks(
      source,
      parentSessionId,
      resolvedCallingSessionId
    );

    // Run after the settings write above, so the SQLite row sees the session's
    // archived/subagent/mission fields rather than an empty settings file. One
    // call, not two: `noteSessionMutation` reads that settings file itself and
    // derives the same fields `noteSessionSettingsMutation` would. The count
    // includes the notices and hook output appended above: their appends
    // reached the index before this row existed, and the index drops a held
    // append in favor of this total.
    this.sessionDiscoveryIndex.noteSessionMutation({
      sessionId,
      sessionPath,
      sessionSummary,
      messageCount: this.persistedMessageIds.size,
    });

    void restartSystemInfoPrefetch().catch((err) => {
      logWarn('[Session] Failed to restart system info prefetch', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    return sessionId;
  }

  /**
   * Persists a successor session without changing this process's active
   * session. The successor becomes active only after a later loadSession call.
   */
  public async createInactiveSessionWithId(
    params: CreateInactiveSessionWithIdParams
  ): Promise<string> {
    const {
      sessionId,
      parentSessionId,
      source = 'startup',
      cwd = getAgentWorkingDirectory(),
      inheritTokenUsage,
      initialSettings,
      tags,
    } = params;
    const effectiveCwd = cwd || getAgentWorkingDirectory();
    this.ensureProjectSessionsDirectory(effectiveCwd);

    const sessionPath = this.getSessionMessagesPath(
      sessionId,
      this.getSessionsDirectory(effectiveCwd)
    );
    if (fs.existsSync(sessionPath)) {
      throw new MetaError('Session already exists locally', { sessionId });
    }

    const hostId = (await getHostIdentityService().getHostIdentity()).hostId;
    const title = SessionService.generateTitle();
    const organizationId =
      (await getActiveOrganizationId(getRuntimeAuthConfig())) ?? undefined;
    const sessionSummary: SessionSummaryEvent = {
      type: 'session_start',
      id: sessionId,
      title,
      owner: SessionService.getCurrentUser(),
      ...(organizationId ? { organizationId } : {}),
      ...(parentSessionId ? { parent: parentSessionId } : {}),
      version: 2,
      cwd: effectiveCwd,
      ...(hostId ? { hostId } : {}),
    };
    fs.writeFileSync(
      sessionPath,
      `${escapeJsonLineSeparators(JSON.stringify(sessionSummary))}\n`
    );
    setSecureFilePermissionsSync(sessionPath);

    const settingsService = getSettingsService();
    const model = initialSettings?.model ?? settingsService.getModel();
    const reasoningEffort = clampReasoningEffortForModel(
      model,
      initialSettings?.reasoningEffort ?? settingsService.getReasoningEffort()
    );
    const resolvedDefaults = resolveInteractionSettingsWithLegacyFallback({
      interactionMode: settingsService.getInteractionMode(),
      autonomyLevel: settingsService.getAutonomyLevel(),
      autonomyMode: settingsService.getAutonomyMode(),
    });
    const interactionMode =
      initialSettings?.interactionMode ??
      resolvedDefaults.interactionMode ??
      DroidInteractionMode.Auto;
    const autonomyLevel = applyMaxAutonomyLevel(
      initialSettings?.autonomyLevel ??
        resolvedDefaults.autonomyLevel ??
        AutonomyLevel.Off
    );
    const tokenUsage = inheritTokenUsage
      ? normalizeTokenUsage(inheritTokenUsage)
      : createEmptyTokenUsage();
    const toolExecutionModeOverride = initialSettings?.toolExecutionMode;
    const sessionSettings: SessionSettings = {
      assistantActiveTimeMs: 0,
      model,
      reasoningEffort,
      interactionMode,
      autonomyLevel,
      autonomyMode: deriveAutonomyMode(interactionMode, autonomyLevel),
      specModeModel: initialSettings?.specModeModel ?? undefined,
      specModeReasoningEffort:
        initialSettings?.specModeReasoningEffort ?? undefined,
      compactionThresholdCheckEnabled:
        initialSettings?.compactionThresholdCheckEnabled ??
        settingsService.getDefaultCompactionThresholdCheckEnabled(),
      ...(toolExecutionModeOverride !== undefined && {
        toolExecutionModeOverride,
      }),
      ...(initialSettings?.toolExecutionMode !== undefined &&
        initialSettings.toolExecutionModeLegacyPin && {
          toolExecutionModeLegacyPin: true,
        }),
      // Auto Model stores the router id here and resolves again once the
      // first turn primes a routed pick.
      toolExecutionMode: resolveToolExecutionMode({
        modelId: model,
        override: toolExecutionModeOverride,
      }),
      toolExecutionModeModelId: model,
      ...(initialSettings?.allowSubagentsInScripts !== undefined && {
        allowSubagentsInScripts: initialSettings.allowSubagentsInScripts,
      }),
      ...(initialSettings?.systemPrompt !== undefined && {
        systemPrompt: initialSettings.systemPrompt,
      }),
      ...(initialSettings?.standardModelsToRestoreWhenUsageIsAvailable && {
        standardModelsToRestoreWhenUsageIsAvailable:
          initialSettings.standardModelsToRestoreWhenUsageIsAvailable,
      }),
      ...(tags !== undefined && { tags }),
      tokenUsage,
      inclusiveTokenUsage: computeSessionInclusiveTokenUsage({ tokenUsage }),
    };
    const persistedSessionSettings: SessionSettingsWithPendingStart = {
      ...sessionSettings,
      pendingSessionStartSource: source,
    };
    const settingsPath = this.getSessionSettingsPath(
      sessionId,
      this.getSessionsDirectory(effectiveCwd)
    );
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(persistedSessionSettings, null, 2)
    );
    setSecureFilePermissionsSync(settingsPath);

    const createParams: SyncSessionCreateParams = {
      sessionId,
      title,
      machineConnectionType: MachineConnectionType.TUI,
      parentSessionId,
      hostId,
      sessionSource: this.surfaceSessionSource(sessionId),
      tags,
      cwd: effectiveCwd,
    };
    const registration: SessionMetadataRegistration = {
      sessionId,
      title: null,
      organizationId,
      machineConnectionType: MachineConnectionType.TUI,
      parentSessionId,
      hostId,
      sessionSource: createParams.sessionSource,
      tags,
    };
    if (this.cloudSessionSync && !isSessionCloudSyncExcluded(tags)) {
      this.registerIfContentRefused(
        getCloudSyncService().syncSessionCreate(createParams, {
          consent: this.getCloudSyncConsent(),
        }),
        registration
      );
      void getCloudSyncService().syncSessionSettings(
        sessionId,
        sessionSettings,
        { consent: this.getCloudSyncConsent() }
      );
    } else {
      this.registerSessionMetadata({
        ...registration,
        ...this.createOnSync(createParams),
      });
    }

    // Single, for the reason given at the other creation site.
    this.sessionDiscoveryIndex.noteSessionMutation({
      sessionId,
      sessionPath,
      sessionSummary,
      messageCount: 0,
    });
    logInfo('[Session] Inactive successor created', {
      sessionId,
      source,
    });
    return sessionId;
  }

  public async generateSessionTitle(
    firstUserMessage: string,
    options?: { formatTitle?: (title: string) => string }
  ): Promise<string | null> {
    const sessionId = this.currentSessionId;
    if (!sessionId) {
      throw new MetaError('Session must exist before generating title');
    }

    const sessionPath = this.getSessionMessagesPath(
      sessionId,
      this.currentSessionStorageDir
    );
    if (!fs.existsSync(sessionPath)) {
      throw new SessionNotFoundError({ sessionId });
    }

    try {
      const generatedTitle = SessionService.generateTitle(firstUserMessage);
      const title = options?.formatTitle
        ? options.formatTitle(generatedTitle)
        : generatedTitle;
      const updated = await this.updateSessionTitle(sessionId, title, {
        manual: false,
      });
      if (!updated) {
        return null;
      }

      logInfo('[Session] Session title updated locally', {
        sessionId,
        length: title.length,
      });

      return title;
    } catch (error) {
      logException(error, 'Failed to update session title during generation');
      return null;
    }
  }

  /**
   * Forks an existing session by copying its transcript up to a copy boundary.
   * This is much faster than repeatedly calling appendMessage.
   *
   * @param sourceSessionId - The session to fork from
   * @param copyBoundary - Where to stop copying: the whole transcript, up to a
   *   specific message, or the last completed turn (see ForkCopyBoundary)
   * @param newTitle - Title for the forked session
   * @param parentSessionId - Optional parent session ID for linking
   * @param source - Optional source identifier for metrics (e.g., 'create-skill', 'rewind')
   * @param options - Optional fork options (see ForkSessionOptions)
   * @returns The new session ID
   */
  public async forkSession(
    sourceSessionId: string,
    copyBoundary: ForkCopyBoundary,
    newTitle: string,
    parentSessionId?: string,
    source?: string,
    options?: ForkSessionOptions
  ): Promise<string> {
    await this.ensureFeatureFlagsSettled();
    const forkStartTime = Date.now();
    const metricsLabels = source ? { source } : {};
    Metrics.addToCounter(Metric.SESSION_FORK_COUNT, 1, metricsLabels);

    // The `beforeMessage` and `throughTurn` cutoffs are applied while reading
    // (stop copying at the cut); `lastCompletedTurn` and `lastSettledPoint`
    // trim the copied tail afterward. Derive the read-loop targets once here so
    // the loop stays boundary-agnostic.
    const targetMessageId =
      copyBoundary.kind === 'beforeMessage' ? copyBoundary.messageId : null;
    const turnMessageId =
      copyBoundary.kind === 'throughTurn' ? copyBoundary.messageId : null;
    let foundTurnMessage = false;
    let stoppedAtNextTurn = false;
    let invalidForkTargetReason: string | null = null;

    // Find the source session file
    const sourceSessionPath = this.findSessionFile({
      sessionId: sourceSessionId,
      searchAllProjects: true,
    });
    if (!sourceSessionPath || !fs.existsSync(sourceSessionPath)) {
      Metrics.addToCounter(Metric.SESSION_FORK_FAILURE_COUNT, 1, metricsLabels);
      throw new SessionNotFoundError({ sessionId: sourceSessionId });
    }

    const newSessionId = generateUUID();
    let cwd: string | undefined;
    let newSessionPath: string | undefined;

    logInfo('[Session] Forking session', {
      sessionId: newSessionId,
    });

    const sourceSettingsPath = path.join(
      path.dirname(sourceSessionPath),
      `${sourceSessionId}.settings.json`
    );
    let sourceSessionSettings: SessionSettings | null =
      sourceSessionId === this.currentSessionId ? this.sessionSettings : null;
    let persistedSettings: SessionSettings | undefined;
    if (fs.existsSync(sourceSettingsPath)) {
      try {
        persistedSettings = ForkSourceSessionSettingsSchema.parse(
          JSON.parse(fs.readFileSync(sourceSettingsPath, 'utf-8'))
        );
      } catch (error) {
        logWarn(
          '[Session] Failed to read source session settings during fork',
          {
            sessionId: sourceSessionId,
            errorName: getErrorKind(error),
          }
        );
      }
    }
    if (persistedSettings) {
      sourceSessionSettings =
        sourceSessionSettings === null
          ? persistedSettings
          : {
              ...sourceSessionSettings,
              apiProviderLock: persistedSettings.apiProviderLock,
            };
    }
    const sourceTags: SessionTag[] | undefined = sourceSessionSettings?.tags;
    let forkedMissionTagMetadata = getMissionSessionTagMetadata(sourceTags);

    // Read source session line by line and copy events up to target message
    const fileStream = fs.createReadStream(sourceSessionPath);

    const eventsToWrite: string[] = [];
    // Collected while copying so the clean-boundary trim and last-message
    // lookup below don't re-parse the copied lines.
    const copiedMessages: ForkCopiedMessage[] = [];
    const copiedMessageIds = new Set<string>();
    const copiedTurnCompletions: ForkCopiedTurnCompletion[] = [];
    let foundTargetMessage = false;
    let isFirstLine = true;

    try {
      for await (const line of readLfDelimitedLines(fileStream)) {
        if (!line.trim()) continue;

        try {
          const event: DroidSessionEvent = JSON.parse(line);

          // Handle first line (session summary)
          if (isFirstLine) {
            isFirstLine = false;
            if (event.type === 'session_start') {
              const summaryEvent = event as SessionSummaryEvent;
              const orgVisibility = await resolveActiveOrgVisibility(
                getRuntimeAuthConfig()
              );
              if (
                !isSessionVisibleForActiveOrg({
                  sessionOrganizationId: summaryEvent.organizationId,
                  activeOrganizationId: orgVisibility.activeOrganizationId,
                  additionalOrganizationIds:
                    orgVisibility.additionalOrganizationIds,
                  airgapEnabled: orgVisibility.airgapEnabled,
                })
              ) {
                throw new SessionNotFoundError({
                  sessionId: sourceSessionId,
                });
              }
              const effectiveSourceCwd =
                options?.cwdOverride ??
                summaryEvent.lastCwd ??
                summaryEvent.cwd ??
                this.currentSessionCwd ??
                getAgentWorkingDirectory();
              cwd = effectiveSourceCwd;
              if (options?.useBtwDirectory) {
                this.ensureBtwSessionsDirectory();
                newSessionPath = path.join(
                  this.getBtwSessionsDirectory(),
                  `${newSessionId}.jsonl`
                );
              } else {
                this.ensureProjectSessionsDirectory(cwd);
                newSessionPath = this.getSessionMessagesPath(
                  newSessionId,
                  this.getSessionsDirectory(cwd)
                );
              }
              if (fs.existsSync(newSessionPath)) {
                Metrics.addToCounter(
                  Metric.SESSION_FORK_FAILURE_COUNT,
                  1,
                  metricsLabels
                );
                throw new MetaError('New session ID already exists', {
                  newSessionId,
                });
              }
              const summaryMissionId =
                summaryEvent.decompSessionType ===
                DecompSessionType.Orchestrator
                  ? (summaryEvent.decompMissionId ?? sourceSessionId)
                  : summaryEvent.decompMissionId;
              const summaryMissionTagMetadata =
                summaryEvent.decompSessionType && summaryMissionId
                  ? {
                      role: summaryEvent.decompSessionType,
                      missionId: summaryMissionId,
                    }
                  : null;
              const sourceMissionTagMetadata =
                forkedMissionTagMetadata ?? summaryMissionTagMetadata;
              forkedMissionTagMetadata = sourceMissionTagMetadata;
              const summaryBase = {
                ...summaryEvent,
                cwd: effectiveSourceCwd,
              };
              const hostId =
                summaryEvent.hostId ??
                (await getHostIdentityService().getHostIdentity()).hostId;
              delete summaryBase.decompSessionType;
              delete summaryBase.decompMissionId;
              delete summaryBase.lastCwd;
              delete (
                summaryBase as SessionSummaryEvent & { sessionTitle?: unknown }
              ).sessionTitle;

              // Update session metadata for the fork
              const newSummaryEvent: SessionSummaryEvent = {
                ...summaryBase,
                id: newSessionId,
                title: newTitle,
                isSessionTitleManuallySet: options?.isTitleManuallySet === true,
                sessionTitleAutoStage: undefined,
                parent: parentSessionId || summaryEvent.parent,
                // Propagate callingSessionId only for btw forks so the
                // daemon registry can link them back to their parent
                // (used by restoreEntries). Regular /fork sessions should
                // appear as top-level entries in the sidebar.
                callingSessionId: options?.useBtwDirectory
                  ? parentSessionId || summaryEvent.callingSessionId
                  : summaryEvent.callingSessionId,
                hostId,
              };
              eventsToWrite.push(JSON.stringify(newSummaryEvent));
              continue;
            } else {
              throw new MetaError(
                'Invalid session file: first line is not session_start event'
              );
            }
          }

          if (turnMessageId !== null && event.type === 'message') {
            if (foundTurnMessage && startsForkTurn(event.message)) {
              stoppedAtNextTurn = true;
              break;
            }
            if (event.id === turnMessageId) foundTurnMessage = true;
          }

          // Check if this is the target message (only if targetMessageId is specified)
          if (
            targetMessageId !== null &&
            event.type === 'message' &&
            event.id === targetMessageId
          ) {
            const isSideband = isForkSidebandMessage(event.message);
            if (isSideband) {
              foundTargetMessage = true;
              invalidForkTargetReason =
                'Cannot fork before a transcript-only message';
              break;
            }
            foundTargetMessage = true;
            break; // Stop copying at this message
          }

          // Copy all events before the target message (or all events if targetMessageId is null)
          // This includes:
          // - message events (user, assistant, tool messages)
          // - compaction_state events (conversation summaries)
          // - todo_state events (pinned todos)
          if (event.type === 'message') {
            const isSideband = isForkSidebandMessage(event.message);
            copiedMessages.push({
              index: eventsToWrite.length,
              id: event.id,
              role: event.message.role,
              isSideband,
              awaitingToolResult: assistantMessageAwaitsToolResult(
                event.message
              ),
              ...getForkToolIds(event.message),
            });
            copiedMessageIds.add(event.id);
          } else if (event.type === 'agent_turn_outcome') {
            copiedTurnCompletions.push({
              index: eventsToWrite.length,
              turnId: event.turnId,
            });
          }
          eventsToWrite.push(line);
        } catch (parseError) {
          if (parseError instanceof SessionNotFoundError) {
            throw parseError;
          }
          logWarn('[Session] Skipping malformed line during fork', {
            error: parseError,
          });
          continue;
        }
      }
    } finally {
      fileStream.destroy();
    }

    // Only check for target message if one was specified
    if (invalidForkTargetReason) {
      Metrics.addToCounter(Metric.SESSION_FORK_FAILURE_COUNT, 1, metricsLabels);
      throw new MetaError(invalidForkTargetReason);
    }
    if (
      (targetMessageId !== null && !foundTargetMessage) ||
      (turnMessageId !== null && !foundTurnMessage)
    ) {
      Metrics.addToCounter(Metric.SESSION_FORK_FAILURE_COUNT, 1, metricsLabels);
      throw new MetaError('Target message not found in source session');
    }

    if (!newSessionPath) {
      Metrics.addToCounter(Metric.SESSION_FORK_FAILURE_COUNT, 1, metricsLabels);
      throw new MetaError(
        'Invalid session file: first line is not session_start event'
      );
    }

    // Apply the copy boundary (for /btw, trim the tail to the last settled
    // tool round).
    // Extracted into a pure helper so the index-aligned tail trim can be
    // unit-tested in isolation, leaving forkSession on I/O and orchestration.
    const { events: forkedEvents, lastMessageId: lastMsgId } =
      computeForkedTranscript({
        events: eventsToWrite,
        messages: copiedMessages,
        copiedMessageIds,
        turnCompletions: copiedTurnCompletions,
        // With no later prompt, the copied turn can still be in flight.
        boundary:
          copyBoundary.kind === 'throughTurn' && !stoppedAtNextTurn
            ? { kind: 'lastSettledPoint' }
            : copyBoundary,
      });

    const forkSummary: SessionSummaryEvent = JSON.parse(forkedEvents[0]);
    forkSummary.forkedAtMessageId = lastMsgId;
    forkedEvents[0] = JSON.stringify(forkSummary);

    // Write all events to the new session file. Its message rows are an
    // unchanged prefix of the source's, so stamped rows keep the source's seq
    // order and never repeat an id; the desktop optimistic read
    // (apps/desktop/src/main/readSessionFile.ts) depends on that, and later
    // rows go through appendMessageEventToTranscriptSync.
    const newSessionContent = `${forkedEvents.map(escapeJsonLineSeparators).join('\n')}\n`;
    fs.writeFileSync(newSessionPath, newSessionContent);
    setSecureFilePermissionsSync(newSessionPath);

    Metrics.addToCounter(Metric.SESSION_FORK_SUCCESS_COUNT, 1, metricsLabels);
    Metrics.recordHistogram(
      Metric.SESSION_FORK_LATENCY,
      (Date.now() - forkStartTime) / 1000,
      metricsLabels
    );

    // Compute the merged settings for the new fork (preserving source model,
    // reasoning effort, etc. and adding any extra tags).
    const inheritableSourceTags = sourceTags?.filter(
      (tag) => tag.name !== SESSION_TAG_REWIND
    );
    const baseTags = forkedMissionTagMetadata
      ? upsertMissionSessionTag(inheritableSourceTags, forkedMissionTagMetadata)
      : inheritableSourceTags;
    const extraTags = options?.extraTags ?? [];
    const mergedTags =
      extraTags.length === 0
        ? baseTags
        : [
            ...(baseTags ?? []),
            ...extraTags.filter(
              (tag) => !(baseTags ?? []).some((t) => t.name === tag.name)
            ),
          ];
    // A fork is a new session, so it gets the same automatic legacy-model
    // upgrade as one created from scratch, including keeping a model a
    // programmatic caller names as an override; the source session keeps its
    // models.
    const forkReadiness = getSettingsService().getModelPreferenceReadiness();
    const sourceModelSettings = resolveForkModelSettings(
      sourceSessionSettings,
      options?.modelOverrides
    );
    const forkSessionOrigin =
      options?.sessionOrigin ?? this.currentSessionOrigin;
    const keepPickedForkLegacyModels = !upgradesPickedLegacyModels({
      origin: forkSessionOrigin,
      isChildSession: Boolean(forkSummary.callingSessionId),
      isMissionWorker: false,
    });
    const forkLegacyModelUpgrades = await this.resolveLegacyModelUpgrades({
      sessionDefaultSettings: {
        ...sourceModelSettings,
        ...(keepPickedForkLegacyModels &&
        options?.modelOverrides?.model !== undefined
          ? { model: undefined }
          : {}),
        ...(keepPickedForkLegacyModels &&
        options?.modelOverrides?.specModeModel !== undefined
          ? { specModeModel: undefined }
          : {}),
      },
    });
    reportLegacyModelUpgrades({
      upgrades: forkLegacyModelUpgrades,
      phase: LegacyModelUpgradePhase.Fork,
      surface:
        forkSessionOrigin ??
        (forkSummary.callingSessionId ? 'child' : 'unattributed'),
    });
    // A fork that continues its source's conversation shares the source's
    // key, so its first request reads the history the source cached. The
    // settings file wins because the source's agent process may have taken
    // over a key after this process loaded the source.
    const forkPromptCacheKey: SessionSettings['promptCacheKey'] =
      options?.keepPromptCacheKey
        ? {
            key:
              (persistedSettings ?? sourceSessionSettings)?.promptCacheKey
                ?.key ?? sourceSessionId,
            source: 'fork',
          }
        : undefined;
    const forkedSessionSettings = {
      ...(sourceSessionSettings ?? {}),
      ...sourceModelSettings,
      ...(forkLegacyModelUpgrades.length > 0
        ? applyLegacyModelUpgradesToGeneral(
            { sessionDefaultSettings: sourceModelSettings },
            forkLegacyModelUpgrades
          )?.sessionDefaultSettings
        : {}),
      assistantActiveTimeMs: 0,
      tokenUsage: undefined,
      archivedAt: undefined,
      tags: mergedTags,
      // Other forks start their own key.
      promptCacheKey: forkPromptCacheKey,
      standardModelsToRestoreWhenUsageIsAvailable:
        resolveForkStandardModelsToRestore(
          sourceSessionSettings?.standardModelsToRestoreWhenUsageIsAvailable,
          options?.modelOverrides
        ),
    };
    logInfo('[Session] Session forked successfully', {
      sessionId: newSessionId,
      baseSessionId: sourceSessionId,
      operation: 'fork',
      data: JSON.stringify(forkReadiness),
      ...settingsProvenance([
        ...modelFacts(sourceSessionSettings ?? {}, {
          source: SettingsProvenanceSource.Inherited,
        }),
        ...modelFacts(options?.modelOverrides ?? {}, {
          source: SettingsProvenanceSource.Explicit,
        }),
        ...effortChanges(
          { ...sourceSessionSettings, ...options?.modelOverrides },
          sourceModelSettings
        ),
        ...modelUpgradeFacts({ ...sourceModelSettings }, forkedSessionSettings),
      ]),
    });
    const shouldSyncForkToCloud =
      this.cloudSessionSync &&
      !options?.skipRemoteCreation &&
      !isSessionCloudSyncExcluded(mergedTags);
    const forkCloudSyncConsent = this.getCloudSyncConsent();
    // A fork is attributed to the surface that created it and never inherits
    // the source session's delegation identity. The backend routes
    // assistant-message postbacks off `sessionSource.platform` and gates some
    // tools on `sessionLocation`, so an inherited Slack/Linear/Jira source
    // would mirror the fork's copied and future messages back into the
    // originating thread, issue or comment.
    const forkSessionSource = this.surfaceSessionSource(newSessionId);
    // This path only corrects host-backed Computer metadata. Workspace
    // sandbox IDs are backend-owned routing capabilities and must not be
    // inferred from the client-controlled REMOTE_MACHINE_ID environment.
    const forkMachineConnectionType =
      getEnv().extras.machineType === MachineType.Computer
        ? MachineConnectionType.Computer
        : MachineConnectionType.TUI;
    const forkCreateParams: SyncSessionCreateParams = {
      sessionId: newSessionId,
      title: forkSummary.title,
      machineConnectionType: forkMachineConnectionType,
      parentSessionId: forkSummary.parent ?? undefined,
      callingSessionId: forkSummary.callingSessionId,
      callingToolUseId: forkSummary.callingToolUseId,
      hostId: forkSummary.hostId,
      sessionSource: forkSessionSource,
      tags: forkedSessionSettings.tags,
      cwd: forkSummary.cwd ?? cwd,
    };
    const forkRegistration: SessionMetadataRegistration = {
      sessionId: newSessionId,
      title: syncOffMetadataTitle(forkSummary),
      organizationId: forkSummary.organizationId,
      machineConnectionType: forkMachineConnectionType,
      parentSessionId: forkSummary.parent ?? undefined,
      callingSessionId: forkSummary.callingSessionId,
      callingToolUseId: forkSummary.callingToolUseId,
      hostId: forkSummary.hostId,
      sessionSource: forkSessionSource,
      tags: forkedSessionSettings.tags,
    };
    if (shouldSyncForkToCloud) {
      const cloudSyncService = getCloudSyncService();
      // Register the remote create before the copied messages so
      // CloudSyncService queues them behind /api/sessions/create; it records
      // the create promise synchronously, so nothing may be awaited in between.
      const forkCreateSent = cloudSyncService.syncSessionCreate(
        {
          ...forkCreateParams,
          title: sanitizeSessionTitle(forkSummary.title),
        },
        { consent: forkCloudSyncConsent }
      );
      if (!options?.useBtwDirectory) {
        this.registerIfContentRefused(forkCreateSent, forkRegistration);
      }

      const forkedMessageEvents = forkedEvents.flatMap((forkedEventLine) => {
        const { event } = parseSessionJsonlLine(forkedEventLine);
        return event?.type === 'message' ? [event] : [];
      });
      void cloudSyncService.syncMessages(
        newSessionId,
        toCloudReplayMessages(forkedMessageEvents),
        { consent: forkCloudSyncConsent }
      );
    } else if (!options?.skipRemoteCreation && !options?.useBtwDirectory) {
      this.registerSessionMetadata({
        ...forkRegistration,
        ...this.createOnSync(forkCreateParams),
      });
    }

    if (options?.preserveCurrentSession) {
      // Write the fork's settings file directly without mutating any
      // SessionService state — the main session must stay current.
      const forkSettingsPath = options.useBtwDirectory
        ? path.join(
            this.getBtwSessionsDirectory(),
            `${newSessionId}.settings.json`
          )
        : this.getSessionSettingsPath(
            newSessionId,
            this.getSessionsDirectory(cwd)
          );
      try {
        fs.writeFileSync(
          forkSettingsPath,
          JSON.stringify(forkedSessionSettings, null, 2)
        );
        setSecureFilePermissionsSync(forkSettingsPath);
      } catch (err) {
        logError(
          '[Session] Failed to write fork settings (preserveCurrentSession)',
          {
            error: err instanceof Error ? err.message : String(err),
          }
        );
      }
      if (shouldSyncForkToCloud) {
        void getCloudSyncService().syncSessionSettings(
          newSessionId,
          forkedSessionSettings,
          { consent: forkCloudSyncConsent }
        );
      }

      // Update the session index so the next listing immediately knows about
      // this fork (including isBtwFork from the settings tags).
      if (newSessionPath) {
        this.sessionDiscoveryIndex.noteSessionMutation({
          sessionId: newSessionId,
          sessionPath: newSessionPath,
          sessionSummary: forkSummary,
          messageCount: Math.max(forkedEvents.length - 1, 0),
        });
        this.sessionDiscoveryIndex.noteSessionSettingsMutation({
          sessionId: newSessionId,
          sessionPath: newSessionPath,
        });
      }

      await this.postForkLegacyModelUpgradeNotices({
        sessionId: newSessionId,
        sessionPath: newSessionPath,
        upgrades: forkLegacyModelUpgrades,
        settings: forkedSessionSettings,
        origin: forkSessionOrigin,
        isChildSession: Boolean(forkSummary.callingSessionId),
        isDelegated: forkSessionSource !== undefined,
        syncToCloud: shouldSyncForkToCloud,
        cloudSyncConsent: forkCloudSyncConsent,
        parentId: lastMsgId ?? undefined,
      });
      return newSessionId;
    }

    // Set the new session as current
    this.currentSessionSource = forkSessionSource;
    this.currentSessionLocation = undefined;
    this.setActiveSession({
      sessionId: newSessionId,
      cwd,
      hostId: forkSummary.hostId,
      title: newTitle,
      historyTruncatedAtCompaction: false,
    });
    this.lastMessageId = lastMsgId;
    this.persistedMessageIds = new Set(
      forkedEvents.flatMap((line) => {
        try {
          const event = JSON.parse(line) as DroidSessionEvent;
          return event.type === 'message' ? [event.id] : [];
        } catch {
          return [];
        }
      })
    );
    this.activeUserMessageSource = undefined;
    this.onboardingTurn = undefined;
    this.currentDecompSessionType = forkedMissionTagMetadata?.role;
    this.currentDecompMissionId = forkedMissionTagMetadata?.missionId;

    // Preserve the source session's settings (model, reasoning effort, etc.)
    // and only reset per-session counters. Previously this read from global
    // defaults which would silently change the model on fork. Forked autonomy
    // is inherited session state, so the cloud-defaults re-derive disarms.
    this.autonomyDefaultsSnapshot = null;
    this.sessionSettings = forkedSessionSettings;
    this.sessionTokenUsage = createEmptyTokenUsage();
    this.lastCallTokenUsage = createEmptyLastCallTokenUsage();
    delete this.sessionSettings.tokenUsage;
    delete this.sessionSettings.inclusiveTokenUsage;
    delete this.sessionSettings.childInclusiveTokenUsageBySessionId;
    delete this.sessionSettings.lastCallTokenUsage;
    this.refreshProviderRouting({ refreshRouting: true });
    this.syncAutomationSkillSource();

    this.saveSessionSettings({
      async: false,
      shouldSyncToCloud: !options?.skipRemoteCreation,
    });

    await this.postForkLegacyModelUpgradeNotices({
      sessionId: newSessionId,
      sessionPath: newSessionPath,
      upgrades: forkLegacyModelUpgrades,
      settings: forkedSessionSettings,
      origin: forkSessionOrigin,
      isChildSession: Boolean(forkSummary.callingSessionId),
      isDelegated: forkSessionSource !== undefined,
      syncToCloud: shouldSyncForkToCloud,
      cloudSyncConsent: forkCloudSyncConsent,
    });
    return newSessionId;
  }

  /**
   * Same notice rule as session creation. Appended without publishing: a
   * background fork is not this process's current session, so a live
   * notification would reach the source session's client; the fork's own
   * client reads the notice from the transcript when it loads the fork.
   */
  private async postForkLegacyModelUpgradeNotices({
    sessionId,
    sessionPath,
    upgrades,
    settings,
    origin,
    isChildSession,
    isDelegated,
    syncToCloud,
    cloudSyncConsent,
    parentId,
  }: {
    sessionId: string;
    sessionPath: string;
    upgrades: readonly LegacyModelUpgrade[];
    /** The fork's model settings, after the upgrade. */
    settings: Pick<
      SessionSettings,
      'reasoningEffort' | 'specModeReasoningEffort'
    >;
    origin: SessionOrigin | undefined;
    isChildSession: boolean;
    isDelegated: boolean;
    syncToCloud: boolean;
    cloudSyncConsent: CloudSyncConsent;
    /** Last copied message, for a fork that is not the current session. */
    parentId?: string;
  }): Promise<void> {
    if (
      upgrades.length === 0 ||
      !shouldNotifyLegacyModelUpgrade({ origin, isChildSession, isDelegated })
    ) {
      return;
    }
    let lastNoticeParentId = parentId;
    for (const upgrade of upgrades) {
      const now = Date.now();
      const id = generateUUID();
      try {
        const result = await this.appendMessageToSession(
          {
            id,
            role: MessageRole.System,
            content: [
              {
                type: MessageContentBlockType.Text,
                text: legacyModelUpgradeNotice(upgrade, settings),
              },
            ],
            visibility: MessageVisibility.UserOnly,
            createdAt: now,
            updatedAt: now,
          },
          {
            sessionId,
            sessionPath,
            id,
            publish: false,
            parentId: lastNoticeParentId,
          }
        );
        if (result.appended && lastNoticeParentId !== undefined) {
          lastNoticeParentId = id;
        }
        if (syncToCloud && result.appended) {
          void getCloudSyncService().syncMessage(
            sessionId,
            result.committedMessage,
            { consent: cloudSyncConsent }
          );
        }
      } catch (error) {
        logException(
          error,
          '[Session] Failed to post legacy model upgrade notice on fork',
          { sessionId }
        );
      }
    }
  }

  /**
   * Returns the locked model provider for the current session, if any.
   */
  public getLockedModelProvider(): ModelProvider | null {
    return this.sessionSettings.providerLock ?? null;
  }

  /**
   * Locks the model provider for the current session, only if not already set.
   * Also persists the provider lock to the session settings file.
   */
  public setLockedModelProviderOnce(provider: ModelProvider): void {
    if (!this.currentSessionId) return;
    if (!this.sessionSettings.providerLock) {
      // Update in-memory settings
      this.sessionSettings.providerLock = provider;
      this.sessionSettings.providerLockTimestamp = new Date().toISOString();

      // Persist to file
      this.saveSessionSettings({ async: false, shouldSyncToCloud: true });

      logInfo('[Session] Provider locked', {
        sessionId: this.currentSessionId!,
      });
    }
  }

  /**
   * Updates the locked model provider for the current session regardless of prior value.
   * Use with care: callers must ensure conversation state is safe to switch providers.
   */
  public updateLockedModelProvider(provider: ModelProvider): void {
    if (!this.currentSessionId) return;
    this.sessionSettings.providerLock = provider;
    this.sessionSettings.providerLockTimestamp = new Date().toISOString();

    this.saveSessionSettings({ async: false, shouldSyncToCloud: true });

    logInfo('[Session] Provider lock updated', {
      sessionId: this.currentSessionId!,
    });
  }

  /**
   * Latch that the current session surfaced a Factory-displayable
   * credit/usage-limit 402. The limit is re-checked live on every request,
   * so a later successful turn should clear this and post a recovery note.
   */
  public markDisplayableCreditLimit402(): void {
    if (this.currentSessionId) {
      this.creditLimit402SessionIds.add(this.currentSessionId);
    }
  }

  /**
   * Returns true (and clears the latch) when the current session had a
   * displayable credit-limit 402 pending recovery. Callers use this on a
   * successful turn to post a one-shot "limit cleared" recovery note.
   */
  public consumeDisplayableCreditLimit402Recovery(): boolean {
    if (!this.currentSessionId) return false;
    return this.creditLimit402SessionIds.delete(this.currentSessionId);
  }

  /**
   * Migrate the session-pinned model and spec model on load so that
   * downstream routing and the request body always agree.
   *
   * Four concerns are funneled into a single pass per slot:
   *   1. Known-id check (FAC-19594 / FAC-16834 Pattern A): if
   *      `getTuiModelConfig(id)` returned a fallback config (the id is not
   *      in CLI_MODEL_ORDER, not an alias of an in-CLI id, and not a custom
   *      model), migrate to an allowed model so request routing and the
   *      body's `model` field stay in sync.
   *   2. Hard deprecation: if the current id has been retired by flag,
   *      migrate to its configured allowed replacement model.
   *   3. Org policy: if the current id is denied by the org's
   *      `modelPolicy`, migrate to the first allowed model.
   *   4. Provider lock (primary slot only, and only while it is the active
   *      slot): if the session has a `providerLock` and the current model
   *      belongs to a different provider, switch to the provider default
   *      (or first allowed in that provider).
   *
   * Custom (BYOK) `custom:`-prefixed ids skip registry, deprecation, and
   * provider-lock migration, but still pass through org policy so
   * `allowCustomModels` and the custom base-URL allowlist are enforced.
   *
   * If no fallback is available we leave the pinned model in place rather
   * than throw the session away — the user can still switch via the model
   * picker before sending a message.
   */
  private async migrateSessionModelsOnLoad(
    messages: FactoryDroidMessage[],
    record: (fact: SettingsProvenanceFact) => void
  ): Promise<void> {
    const fallback = this.migrateSessionModels({
      enforceProviderLock: true,
      record,
    });
    if (fallback)
      await this.appendUserOnlySystemMessageIfNotLast(
        fallback.message,
        messages
      );
  }

  /**
   * Automatic legacy-model upgrades for the model slots in `general`. Waits
   * for the org policy only when some slot could actually be upgraded, and
   * skips the upgrade when that policy is not authoritative, so a
   * provisional policy cannot move a session onto a blocked replacement.
   */
  private async resolveLegacyModelUpgrades(
    general: GeneralSettings
  ): Promise<LegacyModelUpgrade[]> {
    const settingsService = getSettingsService();
    const legacyModelOverrides = settingsService.getLegacyModelOverrides();
    if (
      !hasLegacyModelCandidate(
        readLegacyModelSlotValues(general),
        legacyModelOverrides
      )
    ) {
      return [];
    }
    if (
      !settingsService.isOrgPolicyAuthoritative() &&
      !(await settingsService.waitForOrgSettingsApplied())
    ) {
      logWarn(
        '[Session] Skipping legacy model upgrade without an authoritative org policy',
        { sessionId: this.currentSessionId ?? undefined }
      );
      return [];
    }
    return resolveLegacyModelUpgradesForGeneral({
      general,
      legacyModelOverrides,
      catalog: settingsService.getLegacyModelUpgradeCatalog(),
    });
  }

  /**
   * Runs the slot pipeline on both model slots and returns the user-facing
   * fallback notice for the slot the session is actually running on, if
   * that slot was migrated for a reason the user should hear about.
   */
  private migrateSessionModels(options: {
    enforceProviderLock: boolean;
    requireAllowedInitialModels?: Partial<Record<ModelSlotLabel, boolean>>;
    record: (fact: SettingsProvenanceFact) => void;
  }): AppliedModelFallback | undefined {
    const specSlotIsActive = this.isSpecMode() && this.hasSpecModeModel();

    // setModel re-clamps reasoningEffort against the new model when no
    // explicit effort is passed, so the session lands on a valid effort
    // for the migrated model.
    const mainFallback = this.migrateSessionModelSlot({
      label: 'model',
      record: options.record,
      get: () => this.sessionSettings.model,
      set: (next) => this.setModel(next),
      // While the spec slot routes turns, the lock usually comes from the spec
      // model's provider; rewriting the idle main slot would persist a provider
      // default the session never ran.
      enforceProviderLock: options.enforceProviderLock && !specSlotIsActive,
      requireAllowedModel: options.requireAllowedInitialModels?.model ?? false,
    });

    const specModeFallback = this.migrateSessionModelSlot({
      label: 'specModeModel',
      record: options.record,
      get: () => this.sessionSettings.specModeModel,
      set: (next) => this.setSpecModeModel(next),
      // Provider lock applies to the active turn's provider routing; the
      // spec-mode model is not expected to honor it.
      enforceProviderLock: false,
      requireAllowedModel:
        options.requireAllowedInitialModels?.specModeModel ?? false,
    });

    return specSlotIsActive ? specModeFallback : mainFallback;
  }

  /**
   * Re-validate the session-pinned models and autonomy level against the
   * current org policy. A session precreated from bounded/provisional org
   * state pins model and autonomy before hydration lands; turn-boundary
   * authority joins call this after `waitForOrgSettingsApplied()` so the
   * turn cannot run on a now-disallowed model or wider autonomy than the
   * hydrated policy permits. Idempotent when nothing changed.
   *
   * Enforces org policy, including BYOK-only pin recovery after hydration.
   * Outside BYOK-only enforcement, the registry-migration pipeline
   * (canonicalization, unknown-model fallback, deprecation, provider lock)
   * deliberately does not run here: joins run at every turn boundary, and
   * rewriting a model the client explicitly pinned mid-session would bypass
   * the LLM-time error contract for unknown ids and undo deliberate
   * capability-fallback switches. `migrateSessionModelsOnLoad` /
   * `migrateSessionModels` own migration at session load and creation.
   */
  public revalidateSessionAgainstOrgPolicy(): void {
    this.enforceOrgModelPolicyOnSlot({
      label: 'model',
      get: () => this.sessionSettings.model,
      set: (next) => this.setModel(next),
    });
    this.enforceOrgModelPolicyOnSlot({
      label: 'specModeModel',
      get: () => this.sessionSettings.specModeModel,
      set: (next) => this.setSpecModeModel(next),
    });
    const currentLevel = this.getAutonomyLevel();
    if (applyMaxAutonomyLevel(currentLevel) !== currentLevel) {
      // setAutonomyLevel re-clamps to the org maximum and persists/emits.
      this.setAutonomyLevel(currentLevel);
    }
  }

  /**
   * Org-policy leg of the slot pipeline, standalone for turn-boundary joins:
   * migrates an org-blocked pinned model to the first allowed one. Custom
   * (BYOK) ids go through the same validator — it enforces
   * `allowCustomModels` and the custom base-URL allowlist — so a custom pin
   * blocked by hydrated policy migrates like any other model. Router
   * pseudo-ids defer policy to the concrete pick at routing time, mirroring
   * `migrateSessionModelSlot`.
   */
  private enforceOrgModelPolicyOnSlot(slot: {
    label: ModelSlotLabel;
    get: () => string | undefined;
    set: (next: string) => void;
  }): void {
    const current = slot.get();
    if (!current) return;
    if (isRouterModel(current)) return;
    const settingsService = getSettingsService();
    if (
      isByokOnlyPolicy(settingsService.getModelPolicy()) &&
      getFlag(FactoryFeatureFlags.ByokOnlyInferenceEnforcement)
    ) {
      this.migrateSessionModelSlot({
        ...slot,
        enforceProviderLock: false,
        requireAllowedModel: false,
        record: () => {},
      });
      return;
    }
    const access = settingsService.validateModelAccess(current);
    if (access.allowed) return;
    const fallback = settingsService.getFirstAllowedModel(
      (id) => !isRouterModel(id) || isFactoryRouterSelectable(id)
    );
    if (!fallback) {
      logWarn(
        '[Session] Pinned model blocked by org policy with no allowed fallback at the turn boundary',
        {
          sessionId: this.currentSessionId ?? undefined,
          value: slot.label,
          modelId: loggableModelRef(current),
          reason: access.reason,
        }
      );
      return;
    }
    logWarn(
      '[Session] Migrating org-blocked pinned model at the turn boundary',
      {
        sessionId: this.currentSessionId ?? undefined,
        value: slot.label,
        modelId: loggableModelRef(current),
        selectedModel: loggableModelRef(fallback),
        reason: access.reason,
      }
    );
    slot.set(fallback);
  }

  /**
   * Before-turn hydration join (join-at-consumption): resolves once
   * org-managed settings have propagated into SettingsService, then
   * re-validates this session's pinned model/autonomy against the hydrated
   * policy. A failed remote load proceeds on the last-known snapshot after
   * logging; unlike auto-update authorization, user turns must remain
   * available offline.
   *
   * Awaited only by one-shot turn owners (exec runners, ACP adapter) whose
   * single turn is their sole enforcement opportunity. The interactive TUI
   * send path must NOT await this — serializing the first send behind org
   * hydration recreates the swallowed-Esc regression class the send-path
   * readiness join removal fixed; the TUI gets
   * `scheduleOrgPolicyRevalidation` at session create/load instead.
   *
   * Resolves with how the join settled so the turn owner can attribute the
   * wait: `TimedOut` when the cloud session-defaults pull outlived its
   * startup budget, `Degraded` when the org load was not authoritative or
   * the pull failed, `Released` otherwise.
   */
  public async joinOrgPolicyBeforeTurn(): Promise<PreTurnStepOutcome> {
    const settingsService = getSettingsService();
    const authoritative = await settingsService.waitForOrgSettingsApplied();
    if (!authoritative) {
      logWarn(
        '[SessionService] First turn proceeding with degraded org policy'
      );
    }
    // Cloud session defaults arrive on a detached pull; join its settlement
    // (bounded by the pull's own startup budget) so the turn consumes pulled
    // defaults instead of racing their arrival. Model/reasoning defaults are
    // read lazily from settings, so only still-default autonomy needs an
    // explicit re-derive.
    const settlement =
      await settingsService.waitForCloudSessionDefaultsSettled();
    this.reapplyGlobalAutonomyDefaultsIfUntouched();
    this.revalidateSessionAgainstOrgPolicy();
    // The budget explains the join's duration better than a degraded load.
    switch (settlement) {
      case CloudSessionDefaultsSettlement.TimedOut:
        return PreTurnStepOutcome.TimedOut;
      case CloudSessionDefaultsSettlement.Settled:
        return authoritative
          ? PreTurnStepOutcome.Released
          : PreTurnStepOutcome.Degraded;
      case CloudSessionDefaultsSettlement.Failed:
        return PreTurnStepOutcome.Degraded;
      default:
        return assertNever(settlement);
    }
  }

  /**
   * Detached org-policy revalidation for a just-created or just-loaded
   * session: once hydrated policy and cloud session defaults land, re-derive
   * still-default autonomy and re-clamp the session's pinned model and
   * autonomy. Deliberately fire-and-forget so no turn ever serializes behind
   * org hydration; the residual window before policy lands is covered by the
   * daemon-spawned worker's own pre-turn join — every external turn ingress
   * awaits `joinOrgPolicyBeforeTurn` in the process that serves the turn.
   *
   * Scope: internal continuation turns (mission handoff nudges, spec-handoff
   * recursion, queued/stop-hook continuations) run on the policy their flow's
   * head turn joined; they never re-join mid-flow.
   */
  private scheduleOrgPolicyRevalidation(): void {
    void this.joinOrgPolicyBeforeTurn().catch((error: unknown) => {
      logException(
        error,
        '[SessionService] Detached org-policy revalidation failed'
      );
    });
  }

  public async appendUserOnlySystemMessage(
    text: string,
    options?: { messages?: FactoryDroidMessage[] }
  ): Promise<FactoryDroidMessage> {
    const now = Date.now();
    const message: FactoryDroidMessage = {
      id: generateUUID(),
      role: MessageRole.System,
      content: [
        {
          type: MessageContentBlockType.Text,
          text,
        },
      ],
      visibility: MessageVisibility.UserOnly,
      createdAt: now,
      updatedAt: now,
    };
    options?.messages?.push(message);
    await this.appendMessage(message);
    return message;
  }

  private migrateByokOnlySessionModelSlot(
    slot: {
      label: ModelSlotLabel;
      requireAllowedModel: boolean;
      record: (fact: SettingsProvenanceFact) => void;
    },
    initial: string,
    resolved: string | undefined,
    migrate: (next: string, reason: Reason) => void
  ): AppliedModelFallback | undefined {
    if (!resolved) {
      slot.record({
        setting: slot.label,
        value: initial,
        reason: [Reason.PolicyDenied],
      });
      if (slot.requireAllowedModel) {
        throw LLMError.withLocalDiagnosticMessage(
          new MetaError(
            'Selected model is unavailable and no permitted fallback is configured',
            {
              sessionId: this.currentSessionId ?? undefined,
              value: slot.label,
              modelId: loggableModelRef(initial),
            }
          ),
          getI18n().t('common:appMessages.byokOnlySessionNoFallback')
        );
      }
      logWarn('[Session] No BYOK model is available for the selected model', {
        sessionId: this.currentSessionId ?? undefined,
        value: slot.label,
        modelId: loggableModelRef(initial),
      });
      return undefined;
    }
    if (resolved !== initial) migrate(resolved, Reason.PolicyDenied);
    return undefined;
  }

  private migrateSessionModelSlot(slot: {
    label: ModelSlotLabel;
    get: () => string | undefined;
    set: (next: string) => void;
    enforceProviderLock: boolean;
    requireAllowedModel: boolean;
    record: (fact: SettingsProvenanceFact) => void;
  }): AppliedModelFallback | undefined {
    const initial = slot.get();
    if (!initial) return undefined;

    const settingsService = getSettingsService();
    const isCustomModel = initial.startsWith('custom:');
    let resolved = initial;
    // The last user-visible migration (deprecation or org policy). Only
    // reported if a later stage did not move the slot again.
    let appliedFallback: AppliedModelFallback | undefined;
    // The setter may coerce a router id it cannot select, so track what the
    // slot actually holds rather than what was requested.
    const migrate = (
      next: string,
      reason: NonNullable<SettingsProvenanceFact['reason']>[number]
    ): void => {
      const previous = resolved;
      const effortKey = MODEL_SLOT_EFFORT_KEYS[slot.label];
      const previousEffort = this.sessionSettings[effortKey];
      slot.set(next);
      resolved = slot.get() ?? next;
      slot.record(modelChange(slot.label, previous, resolved, reason));
      for (const fact of effortChanges(
        { [effortKey]: previousEffort },
        { [effortKey]: this.sessionSettings[effortKey] }
      ))
        slot.record(fact);
    };
    const getCurrentFallback = () =>
      appliedFallback?.fallbackModelId === resolved
        ? appliedFallback
        : undefined;

    const canonical =
      settingsService.pinLatestModelAlias(resolved) ?? resolveModelId(resolved);
    const byokPin = canonical ?? resolved;

    // Routers resolve to a concrete model at send time, where the sender
    // check applies. While the rollout flag is off the decision is only
    // logged and the slot continues through the normal migration below.
    if (
      !isRouterModel(byokPin) &&
      isByokOnlyPolicy(settingsService.getModelPolicy())
    ) {
      const customModels = settingsService.getCustomModels();
      const byokModelId = resolveByokSessionModel({
        pin: byokPin,
        customModels,
        policy: settingsService.getModelPolicy(),
        environment: getAgentProcessHost().env(),
      });
      if (getFlag(FactoryFeatureFlags.ByokOnlyInferenceEnforcement)) {
        return this.migrateByokOnlySessionModelSlot(
          slot,
          resolved,
          byokModelId,
          migrate
        );
      }
      if (byokModelId !== initial) {
        logWarnOnce(
          `byok-only-would-move:${this.currentSessionId ?? ''}:${slot.label}:${initial}`,
          '[Session] BYOK-only policy would move the session model',
          {
            outcome: byokModelId ? 'move' : 'refuse-session',
            slot: slot.label,
            modelId: loggableModelRef(initial),
            ...(byokModelId && {
              fallbackModelId: loggableModelRef(byokModelId),
            }),
            reason: getByokOnlyRefusalReason(initial, customModels),
          }
        );
      }
    }
    if (canonical && canonical !== resolved) {
      logWarn('[Session] Migrating persisted model id to canonical ModelID', {
        sessionId: this.currentSessionId ?? undefined,
        slot: slot.label,
        previousModelId: loggableModelRef(resolved),
        modelId: loggableModelRef(canonical),
      });
      migrate(canonical, Reason.Alias);
    }
    // (0) Migrate persisted router sessions away when their router is no
    // longer selectable (flag off, every candidate org-blocked, or the fast
    // router lost access). `auto-fast` degrades to `auto` when only the
    // fast router is unavailable, mirroring resolveIfFactoryRouterOrFallback.
    if (isRouterModel(resolved)) {
      const fallback = resolveIfFactoryRouterOrFallback(resolved, {
        slotLabel: slot.label,
        sessionId: this.currentSessionId ?? undefined,
      });
      if (fallback !== resolved) {
        appliedFallback = {
          previousModelId: resolved,
          fallbackModelId: fallback,
          message: getI18n().t(
            'common:appMessages.modelBlockedByOrgPolicyFallback',
            { model: resolved, fallbackModel: fallback }
          ),
        };
        migrate(fallback, Reason.RouterUnavailable);
      }
    }

    // (1) Known-id check. `getTuiModelConfig` already canonicalizes
    // aliases (e.g. `gemini-3-pro-preview` -> `gemini-3.1-pro-preview`)
    // before flagging `isUnknownFallback`, so true-canonical ids never
    // trigger this branch.
    if (getTuiModelConfig(resolved).isUnknownFallback) {
      const fallback =
        settingsService.getFirstAllowedModel(
          (id) => !isRouterModel(id) || isFactoryRouterSelectable(id)
        ) ?? getDefaultModelId();
      logWarn(
        '[Session] Loaded session model is no longer in the registry; migrating',
        {
          sessionId: this.currentSessionId ?? undefined,
          value: slot.label,
          modelId: loggableModelRef(resolved),
          selectedModel: loggableModelRef(fallback),
        }
      );
      // The id can come from another machine, such as a mission agent's model
      // picked on the orchestrator's, so the switch must not go unannounced.
      appliedFallback = {
        previousModelId: resolved,
        fallbackModelId: fallback,
        message: getI18n().t('common:appMessages.modelUnavailableFallback', {
          model: resolved,
          fallbackModel: fallback,
        }),
      };
      migrate(fallback, Reason.UnknownModel);
    }

    // Step (0) already migrated unselectable routers. Anything still on
    // a router pseudo-id is an intentional, selectable pick — deprecation
    // and org policy run on the concrete pick at routing time.
    if (isRouterModel(resolved)) {
      return getCurrentFallback();
    }

    // (2) Hard-deprecated models.
    const hardDeprecationResolution = resolveHardDeprecatedModelFallback(
      resolved,
      {
        isCandidateAllowed: (candidate) =>
          settingsService.validateModelAccess(candidate).allowed,
      }
    );
    if (hardDeprecationResolution) {
      if (hardDeprecationResolution.fallbackModelId) {
        logWarn('[Session] Migrating hard-deprecated model on session resume', {
          sessionId: this.currentSessionId ?? undefined,
          value: slot.label,
          modelId: loggableModelRef(resolved),
          selectedModel: loggableModelRef(
            hardDeprecationResolution.fallbackModelId
          ),
        });
        appliedFallback = hardDeprecationResolution;
        migrate(
          hardDeprecationResolution.fallbackModelId,
          Reason.LegacyUpgrade
        );
      } else {
        logWarn(
          '[Session] Hard-deprecated model has no allowed fallback on session resume',
          {
            sessionId: this.currentSessionId ?? undefined,
            value: slot.label,
            modelId: loggableModelRef(resolved),
          }
        );
      }
    }

    // (3) Org policy.
    const access = settingsService.validateModelAccess(resolved);
    if (!access.allowed) {
      const fallback = settingsService.getFirstAllowedModel(
        (id) => !isRouterModel(id) || isFactoryRouterSelectable(id)
      );
      if (!fallback) {
        slot.record({
          setting: slot.label,
          value: resolved,
          reason: [Reason.PolicyDenied],
        });
        if (slot.requireAllowedModel) {
          throw new MetaError('No models allowed by organization policy', {
            sessionId: this.currentSessionId ?? undefined,
            value: slot.label,
            modelId: loggableModelRef(resolved),
            reason: access.reason,
          });
        }
        logWarn(
          '[Session] Loaded session model blocked by org policy and no allowed fallback exists',
          {
            sessionId: this.currentSessionId ?? undefined,
            value: slot.label,
            modelId: loggableModelRef(resolved),
            reason: access.reason,
          }
        );
      } else {
        logWarn('[Session] Migrating blocked model', {
          sessionId: this.currentSessionId ?? undefined,
          value: slot.label,
          modelId: loggableModelRef(resolved),
          selectedModel: loggableModelRef(fallback),
          reason: access.reason,
        });
        appliedFallback = {
          previousModelId: resolved,
          fallbackModelId: fallback,
          message: getI18n().t(
            'common:appMessages.modelBlockedByOrgPolicyFallback',
            { model: resolved, fallbackModel: fallback }
          ),
        };
        migrate(fallback, Reason.PolicyDenied);
      }
    }

    // Custom models participate only in org-policy enforcement. Their
    // registry entry owns provider routing and deprecation semantics.
    if (isCustomModel) return getCurrentFallback();

    // (4) Provider lock — primary slot only.
    if (!slot.enforceProviderLock) return getCurrentFallback();
    const providerLock = this.sessionSettings.providerLock;
    if (!providerLock) return getCurrentFallback();
    const currentProvider = getTuiModelConfig(resolved).modelProvider;
    if (currentProvider === providerLock) return getCurrentFallback();

    const isAvailableProviderModel = (modelId: string): boolean =>
      isModelRuntimeAvailable({
        modelId,
        provider: providerLock,
        inferenceRegion: getCachedInferenceRegion(),
        isFeatureFlagEnabled: getFlag,
      });

    let target: string | null =
      (providerLock === ModelProvider.ANTHROPIC
        ? resolveDefaultAnthropicModel(
            (modelId) =>
              isAvailableProviderModel(modelId) &&
              settingsService.validateModelAccess(modelId).allowed
          )
        : providerLock === ModelProvider.OPENAI
          ? resolveDefaultOpenAIModel(
              (modelId) =>
                isAvailableProviderModel(modelId) &&
                settingsService.validateModelAccess(modelId).allowed
            )
          : undefined) ?? null;
    if (!target) {
      // Provider default is unknown or blocked. Pick the first allowed
      // model within the locked provider so we don't blindly call
      // setModel(providerDefault) and throw.
      target = settingsService.getFirstAllowedModel(isAvailableProviderModel);
    }

    if (!target) {
      logWarn(
        '[Session] Provider-locked session cannot switch: no allowed model for the locked provider',
        {
          sessionId: this.currentSessionId ?? undefined,
          value: slot.label,
          modelProvider: providerLock,
          modelId: loggableModelRef(resolved),
        }
      );
      return getCurrentFallback();
    }

    migrate(target, Reason.ProviderLock);
    return getCurrentFallback();
  }

  // Provider selection is independent from Auto Model's cached model choice.
  public getLockedApiProvider(): ApiProvider | null {
    return this.sessionSettings.apiProviderLock ?? null;
  }

  public getPromptCacheSessionId(sessionId: string): string | undefined {
    return sessionId === this.currentSessionId
      ? this.sessionSettings.promptCacheKey?.key
      : undefined;
  }

  /**
   * On the session's first main-agent request in an agent process, takes the
   * session's key out of the machine's handoff pool and, for a fresh
   * session, claims a key a finished session released for the same prompt
   * prefix. A claimed key is persisted before the request is sent and kept
   * for the session's life.
   */
  public async resolvePromptCacheSessionId(
    sessionId: string,
    turn?: PromptCacheTurn
  ): Promise<string | undefined> {
    if (sessionId !== this.currentSessionId) return undefined;
    if (
      turn &&
      getDroidRuntimeService().isAgentProcess() &&
      getFlag(FactoryFeatureFlags.PromptCacheKeyHandoff)
    ) {
      let lease = this.promptCacheKeyLease;
      if (lease?.sessionId === sessionId) {
        lease.turn = turn;
        lease.usedAt = Date.now();
      } else {
        lease = {
          sessionId,
          turn,
          usedAt: Date.now(),
          held: this.acquirePromptCacheKeyLease(sessionId, turn),
        };
        this.promptCacheKeyLease = lease;
      }
      await lease.held;
    }
    return this.getPromptCacheSessionId(sessionId);
  }

  /** Resolves to the key this session may hand on when it ends. */
  private async acquirePromptCacheKeyLease(
    sessionId: string,
    turn: PromptCacheTurn
  ): Promise<{ key: string; owner: string } | undefined> {
    const user = await getAuthedUser(getRuntimeAuthConfig()).catch(() => null);
    if (!user || sessionId !== this.currentSessionId) return undefined;
    const owner = `${user.orgId ?? ''}/${user.userId}`;
    const pinned = this.sessionSettings.promptCacheKey;
    // Switching keys once the session has sent anything would lose what is
    // cached under its current key. Recorded usage covers requests whose
    // history no longer shows an assistant reply, such as after compaction.
    const usage = this.sessionTokenUsage;
    const claim =
      turn.isFirstTurn &&
      !pinned &&
      usage.inputTokens +
        usage.cacheReadTokens +
        usage.cacheCreationTokens +
        usage.outputTokens ===
        0;
    const claimed = await takePromptCacheKey({
      key: pinned?.key ?? sessionId,
      owner,
      promptPrefix: turn.promptPrefix,
      claim,
    });
    if (sessionId !== this.currentSessionId) return undefined;
    if (claim && claimed) {
      this.sessionSettings.promptCacheKey = {
        key: claimed.key,
        source: 'handoff',
      };
      this.saveSessionSettings({ async: false, shouldSyncToCloud: false });
      // `durationMs`: how long the key sat idle before this session took it.
      logInfo("[Session] Took over a finished session's prompt cache key", {
        sessionId,
        durationMs: claimed.idleMs,
      });
    }
    const held = this.sessionSettings.promptCacheKey;
    // A fork shares its source's key, and only the source hands it on.
    return held?.source === 'fork'
      ? undefined
      : { key: held?.key ?? sessionId, owner };
  }

  private async releasePromptCacheKeyLease(): Promise<void> {
    const lease = this.promptCacheKeyLease;
    this.promptCacheKeyLease = undefined;
    const held = await lease?.held;
    if (!lease || !held) return;
    await releasePromptCacheKey({
      ...held,
      promptPrefix: lease.turn.promptPrefix,
      usedAt: lease.usedAt,
    });
  }

  public beginProviderRoutingTurn(turnId: string): void {
    if (
      turnId !== this.providerRoutingTurnId ||
      this.currentSessionId !== this.providerRoutingSessionId
    ) {
      this.providerRoutingFailoverState.clear();
      this.providerRoutingTurnId = turnId;
    }
    this.providerRoutingSessionId = this.currentSessionId;
    this.providerRoutingTurnActive = true;
    this.refreshProviderRouting({ refreshRouting: false });
  }

  public endProviderRoutingTurn(
    turnId = this.providerRoutingTurnId,
    sessionId = this.providerRoutingSessionId
  ): void {
    if (
      turnId === this.providerRoutingTurnId &&
      sessionId === this.providerRoutingSessionId
    )
      this.providerRoutingTurnActive = false;
  }

  public getProviderRoutingFailover(
    modelId: string
  ): ApiProvider[] | undefined {
    return this.providerRoutingTurnActive &&
      this.currentSessionId === this.providerRoutingSessionId
      ? this.providerRoutingFailoverState.roster(modelId)
      : undefined;
  }

  public freezeProviderRoutingFailover(
    modelId: string,
    providers: readonly ApiProvider[]
  ): void {
    if (
      this.providerRoutingTurnActive &&
      this.currentSessionId === this.providerRoutingSessionId
    ) {
      this.providerRoutingFailoverState.freeze(modelId, providers);
    }
  }

  public getProviderRoutingFailoverProvider(
    modelId: string
  ): ApiProvider | undefined {
    return this.providerRoutingTurnActive &&
      this.currentSessionId === this.providerRoutingSessionId
      ? this.providerRoutingFailoverState.selectedProvider(modelId)
      : undefined;
  }

  public setProviderRoutingFailoverProvider(
    modelId: string,
    provider: ApiProvider
  ): void {
    if (
      this.providerRoutingTurnActive &&
      this.currentSessionId === this.providerRoutingSessionId
    ) {
      this.providerRoutingFailoverState.setProvider(modelId, provider);
    }
  }

  /**
   * Locks the API provider for the current session, only if not already set.
   * Also persists the API provider lock to the session settings file.
   */
  public setLockedApiProviderOnce(apiProvider: ApiProvider): void {
    if (!this.currentSessionId) return;
    if (!this.sessionSettings.apiProviderLock) {
      this.sessionSettings.apiProviderLock = apiProvider;
      this.saveSessionSettings({ async: false, shouldSyncToCloud: true });

      logInfo('[Session] API Provider locked', {
        sessionId: this.currentSessionId!,
        apiProvider,
      });
    }
  }

  /**
   * Updates the locked API provider for the current session when it changed.
   * Use when switching model provider families to ensure routing stays valid.
   */
  public updateLockedApiProvider(apiProvider: ApiProvider): void {
    if (!this.currentSessionId) return;
    if (this.sessionSettings.apiProviderLock === apiProvider) return;

    this.sessionSettings.apiProviderLock = apiProvider;
    if (!supportsProviderResponsesWebSocket(apiProvider)) {
      this.closeResponsesWsSession();
    }
    this.saveSessionSettings({ async: false, shouldSyncToCloud: true });

    logInfo('[Session] API Provider lock updated', {
      sessionId: this.currentSessionId!,
      apiProvider,
    });
  }

  /**
   * Clears the locked API provider for the current session.
   * Use when switching to custom models that route by their saved settings.
   */
  public clearLockedApiProvider(): void {
    if (!this.currentSessionId) return;
    if (!this.sessionSettings.apiProviderLock) return;

    delete this.sessionSettings.apiProviderLock;
    this.saveSessionSettings({ async: false, shouldSyncToCloud: true });

    logInfo('[Session] API Provider lock cleared', {
      sessionId: this.currentSessionId!,
    });
  }

  public getAssistantActiveTime(): number {
    return this.sessionSettings.assistantActiveTimeMs ?? 0;
  }

  public setAssistantActiveTime(totalMs: number): void {
    if (!this.currentSessionId) return;
    this.sessionSettings.assistantActiveTimeMs = Math.max(0, totalMs);
    this.saveSessionSettings({ async: false, shouldSyncToCloud: true });
    if (!this.isViewingRemoteSession()) {
      this.refreshSessionMetadata(this.currentSessionId);
    }
  }

  /**
   * Records token usage from a single streaming emission for live display.
   * Does not accumulate totals; durable accumulation happens once per
   * billed provider attempt via {@link commitTurnTokenUsage}.
   */
  public addTokenUsage(
    usage: Partial<TokenUsage>,
    isTokenStreaming: boolean
  ): void {
    if (!this.currentSessionId) return;

    // Track the latest usage components checked by threshold compaction.
    if (usage.inputTokens !== undefined) {
      // The snapshot sizes the context window and has no cache-write field;
      // prompt tokens written to the cache still occupy the context.
      this.lastCallTokenUsage.inputTokens =
        usage.inputTokens + (usage.cacheCreationTokens ?? 0);
    }
    if (usage.outputTokens !== undefined) {
      this.lastCallTokenUsage.outputTokens = usage.outputTokens;
    }
    if (usage.cacheReadTokens !== undefined) {
      this.lastCallTokenUsage.cacheReadTokens = usage.cacheReadTokens;
    }

    this.scheduleSessionTokenUsageEmit({ isTokenStreaming });
  }

  /**
   * Accumulates and persists one billed provider attempt's usage. Attempts
   * that are retried, cut, resampled or aborted after reporting prompt tokens
   * are billed by the proxy, so they count toward `/cost` totals too.
   */
  public commitTurnTokenUsage(
    usage: Partial<TokenUsage>,
    requestModelId: string
  ): void {
    if (!this.currentSessionId) return;

    const factoryCredits =
      usage.factoryCredits ??
      this.calculateFactoryCreditsForUsage(usage, requestModelId) ??
      0;

    if (usage.inputTokens !== undefined) {
      this.sessionTokenUsage.inputTokens += usage.inputTokens;
    }
    if (usage.outputTokens !== undefined) {
      this.sessionTokenUsage.outputTokens += usage.outputTokens;
    }
    if (usage.cacheCreationTokens !== undefined) {
      this.sessionTokenUsage.cacheCreationTokens += usage.cacheCreationTokens;
    }
    if (usage.cacheReadTokens !== undefined) {
      this.sessionTokenUsage.cacheReadTokens += usage.cacheReadTokens;
    }
    if (usage.thinkingTokens !== undefined) {
      this.sessionTokenUsage.thinkingTokens += usage.thinkingTokens;
    }
    this.sessionTokenUsage.factoryCredits =
      (this.sessionTokenUsage.factoryCredits ?? 0) + factoryCredits;

    // Persist to settings file (non-blocking for performance)
    this.sessionSettings.tokenUsage = { ...this.sessionTokenUsage };
    // Durably snapshot the last-call usage so the context meter can render on
    // the next resume without waiting for a fresh turn (CLI-1143).
    this.sessionSettings.lastCallTokenUsage = { ...this.lastCallTokenUsage };
    this.recomputeInclusiveTokenUsage();
    this.saveSessionSettings({
      async: true,
      shouldSyncToCloud: true,
    });
    this.scheduleSessionTokenUsageEmit({ isTokenStreaming: false });
  }

  /**
   * Records a per-request time-to-first-token sample (milliseconds) into a
   * running (sum, count) accumulator, surfaced as a mean via
   * {@link getMeanTimeToFirstTokenMs} (exec/eval metrics).
   */
  public recordTimeToFirstToken(ttftMs: number): void {
    if (!Number.isFinite(ttftMs) || ttftMs < 0) return;
    this.ttftSumMs += ttftMs;
    this.ttftCount += 1;
  }

  /**
   * Mean of the recorded time-to-first-token samples (milliseconds), or
   * `undefined` when no sample was recorded.
   */
  public getMeanTimeToFirstTokenMs(): number | undefined {
    if (this.ttftCount === 0) return undefined;
    return this.ttftSumMs / this.ttftCount;
  }

  private calculateFactoryCreditsForUsage(
    usage: Partial<TokenUsage>,
    requestModelId: string
  ): number | null {
    const modelId = resolveModelId(requestModelId);
    if (!modelId) {
      return null;
    }

    try {
      return calculateFactoryTokenUsage({
        model: modelId,
        inputTokens: usage.inputTokens ?? 0,
        cacheCreationInputTokens: usage.cacheCreationTokens ?? 0,
        cacheReadInputTokens: usage.cacheReadTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
      });
    } catch (error) {
      logWarn('[Session] Failed to calculate Factory credit usage', {
        sessionId: this.currentSessionId ?? undefined,
        modelId,
        cause: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  public applyChildInclusiveTokenUsage(
    childSessionId: string,
    childInclusiveTokenUsage: TokenUsage
  ): void {
    if (!this.currentSessionId || childSessionId === this.currentSessionId) {
      return;
    }

    this.sessionSettings.childInclusiveTokenUsageBySessionId = {
      ...(this.sessionSettings.childInclusiveTokenUsageBySessionId ?? {}),
      [childSessionId]: normalizeTokenUsage(childInclusiveTokenUsage),
    };
    this.recomputeInclusiveTokenUsage();
    this.saveSessionSettings({
      async: true,
      shouldSyncToCloud: false,
    });
    this.scheduleSessionTokenUsageEmit({ isTokenStreaming: false });
  }

  public applyChildInclusiveTokenUsageFromSession(
    childSessionId: string,
    parentSessionId?: string
  ): void {
    const childUsage = this.readSessionInclusiveTokenUsage(childSessionId);
    if (!childUsage) {
      return;
    }

    if (parentSessionId && parentSessionId !== this.currentSessionId) {
      this.applyChildInclusiveTokenUsageToSettingsFile(
        parentSessionId,
        childSessionId,
        childUsage
      );
      return;
    }

    this.applyChildInclusiveTokenUsage(childSessionId, childUsage);
  }

  /**
   * Record the cumulative usage a remote-computer child session reported in
   * its AGENT_TURN_COMPLETED notification, so parent aggregation can read it
   * where a local session-settings file will never exist.
   */
  public recordRemoteChildInclusiveTokenUsage(
    childSessionId: string,
    usage: Partial<TokenUsage>
  ): void {
    this.remoteChildInclusiveTokenUsage.set(
      childSessionId,
      normalizeTokenUsage(usage)
    );
  }

  /** A session's tags as this machine saved them; undefined when it has none here. */
  public readSavedSessionTagsById(sessionId: string): SessionTag[] | undefined {
    const settingsPath = this.findSessionSettingsPath(sessionId, true);
    return settingsPath ? readSessionSettings(settingsPath)?.tags : undefined;
  }

  public readSessionInclusiveTokenUsage(sessionId: string): TokenUsage | null {
    const settingsPath = this.findSessionSettingsPath(sessionId, true);
    if (!settingsPath || !fs.existsSync(settingsPath)) {
      return this.remoteChildInclusiveTokenUsage.get(sessionId) ?? null;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as {
        tokenUsage?: Partial<TokenUsage>;
        inclusiveTokenUsage?: Partial<TokenUsage>;
      };
      const usage = parsed.inclusiveTokenUsage ?? parsed.tokenUsage;
      return usage ? normalizeTokenUsage(usage) : null;
    } catch {
      return null;
    }
  }

  private applyChildInclusiveTokenUsageToSettingsFile(
    parentSessionId: string,
    childSessionId: string,
    childInclusiveTokenUsage: TokenUsage
  ): void {
    if (parentSessionId === childSessionId) {
      return;
    }

    const settingsPath = this.findSessionSettingsPath(parentSessionId, true);
    if (!settingsPath || !fs.existsSync(settingsPath)) {
      return;
    }

    try {
      mutateSessionSettingsAtomicSync(settingsPath, (settings) =>
        applyChildUsageToSessionSettings(
          settings,
          childSessionId,
          childInclusiveTokenUsage
        )
      );
    } catch (error) {
      logException(error, '[Session] Failed to apply child token usage');
    }
  }

  private recomputeInclusiveTokenUsage(): TokenUsage {
    const inclusiveUsage = computeSessionInclusiveTokenUsage({
      tokenUsage: this.sessionSettings.tokenUsage ?? this.sessionTokenUsage,
      childInclusiveTokenUsageBySessionId:
        this.sessionSettings.childInclusiveTokenUsageBySessionId,
    });
    this.sessionSettings.inclusiveTokenUsage = inclusiveUsage;
    return inclusiveUsage;
  }

  private scheduleSessionTokenUsageEmit(params: {
    isTokenStreaming: boolean;
  }): void {
    if (this.disposed || !this.currentSessionId) {
      return;
    }

    const { isTokenStreaming } = params;
    const sessionId = this.currentSessionId;

    if (this.sessionTokenUsageTimer) {
      if (isTokenStreaming) {
        return;
      }
      clearTimeout(this.sessionTokenUsageTimer);
    }

    const delayMs = isTokenStreaming ? 500 : 0;
    this.sessionTokenUsageTimer = setTimeout(() => {
      void this.emitSessionTokenUsage(sessionId);
    }, delayMs);
  }

  /**
   * Emit a scheduled token usage change now instead of when its timer fires.
   */
  public flushSessionTokenUsage(): void {
    if (!this.sessionTokenUsageTimer || !this.currentSessionId) return;
    clearTimeout(this.sessionTokenUsageTimer);
    void this.emitSessionTokenUsage(this.currentSessionId);
  }

  private async emitSessionTokenUsage(sessionId: string): Promise<void> {
    this.sessionTokenUsageTimer = null;

    if (!this.currentSessionId || this.currentSessionId !== sessionId) {
      return;
    }

    const tokenUsage = this.getTokenUsage();
    const inclusiveTokenUsage = this.recomputeInclusiveTokenUsage();
    const lastCallTokenUsage = { ...this.lastCallTokenUsage };
    const tokenUsageJson = JSON.stringify({
      tokenUsage,
      inclusiveTokenUsage,
      lastCallTokenUsage,
    });
    if (tokenUsageJson !== this.lastSessionTokenUsageJson) {
      this.lastSessionTokenUsageJson = tokenUsageJson;
      agentEventBus.emit(AgentEvent.ProjectNotification, {
        notification: {
          type: SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED,
          sessionId,
          tokenUsage,
          inclusiveTokenUsage,
          lastCallTokenUsage,
        },
      });
    }
  }

  /**
   * Gets the current session's token usage.
   */
  public getTokenUsage(): TokenUsage {
    return { ...this.sessionTokenUsage };
  }

  public getInclusiveTokenUsage(tokenUsage?: TokenUsage): TokenUsage {
    if (!tokenUsage) {
      return { ...this.recomputeInclusiveTokenUsage() };
    }

    return computeSessionInclusiveTokenUsage({
      tokenUsage,
      childInclusiveTokenUsageBySessionId:
        this.sessionSettings.childInclusiveTokenUsageBySessionId,
    });
  }

  /** Subagent contribution only; pairs with {@link getInclusiveTokenUsage}. */
  public getChildTokenUsage(): TokenUsage {
    return computeSessionChildTokenUsage({
      childInclusiveTokenUsageBySessionId:
        this.sessionSettings.childInclusiveTokenUsageBySessionId,
    });
  }

  public refreshChildInclusiveTokenUsageFromDisk(): boolean {
    if (!this.currentSessionId) {
      return false;
    }

    const settingsPath = this.getSessionSettingsPath(
      this.currentSessionId,
      this.currentSessionStorageDir
    );
    const onDiskSettings = readSessionSettings(settingsPath);
    if (!onDiskSettings?.childInclusiveTokenUsageBySessionId) {
      return false;
    }

    const previousUsage = getInclusiveTokenUsageState(this.sessionSettings);
    const reconciled = reconcileSessionSettingsForSave(
      this.sessionSettings,
      onDiskSettings
    );
    this.sessionSettings.childInclusiveTokenUsageBySessionId =
      reconciled.childInclusiveTokenUsageBySessionId;
    this.sessionSettings.inclusiveTokenUsage = reconciled.inclusiveTokenUsage;
    const changed =
      previousUsage !== getInclusiveTokenUsageState(this.sessionSettings);
    if (changed) {
      this.scheduleSessionTokenUsageEmit({ isTokenStreaming: false });
    }
    return true;
  }

  /**
   * Returns the latest provider-reported components used by threshold
   * compaction without accumulating usage from prior model calls.
   */
  public getLastCallTokenUsage(): Pick<
    TokenUsage,
    'inputTokens' | 'outputTokens' | 'cacheReadTokens'
  > {
    return { ...this.lastCallTokenUsage };
  }

  /**
   * Resets token usage to zero.
   */
  private resetTokenUsage(): void {
    this.sessionTokenUsage = createEmptyTokenUsage();
    this.sessionSettings.tokenUsage = { ...this.sessionTokenUsage };
    this.sessionSettings.childInclusiveTokenUsageBySessionId = {};
    this.recomputeInclusiveTokenUsage();
    this.lastCallTokenUsage = createEmptyLastCallTokenUsage();
    delete this.sessionSettings.lastCallTokenUsage;
    this.ttftSumMs = 0;
    this.ttftCount = 0;
  }

  private resetSessionTokenUsageEmitter(): void {
    if (this.sessionTokenUsageTimer) {
      clearTimeout(this.sessionTokenUsageTimer);
    }
    this.sessionTokenUsageTimer = null;
    this.lastSessionTokenUsageJson = '';
  }

  /** A resume-only run cannot claim a response to an earlier submitted prompt. */
  public resetOnboardingTurn(): void {
    this.onboardingTurn = undefined;
  }

  /** Retire notifications without discarding usage persisted by late requests. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.transcriptSyncSubscription?.unsubscribe();
    this.transcriptSyncSubscription = undefined;
    for (const [sessionId, source] of this.heldCreateSources) {
      this.detachHeldCreateSource(sessionId, source);
    }
    this.heldCreateSources.clear();
    // Clear before awaiting: a pending emit that fires while hooks settle
    // would resolve the owning agent scope after it began disposing.
    this.resetSessionTokenUsageEmitter();
    await this.cancelSessionStartHookExecutions();
    if (this.currentSessionId) {
      getMissionExecutionWakeLockService().release({
        sessionId: this.currentSessionId,
      });
      void this.releaseMissionAgentChildren(this.currentSessionId);
      getRemoteDelegationService().clearSession(this.currentSessionId);
    }
  }

  /**
   * Drop every later transcript write from this service. An agent hosted
   * without its own process calls this when its host is torn down, so the
   * transcript is left exactly as a killed process would leave it: in-flight
   * tools stay pending and are re-executed on resume instead of recording a
   * teardown cancellation.
   */
  public freezeTranscript(): void {
    this.transcriptFrozen = true;
  }

  private appendMessageToSessionUnlocked(
    message: FactoryDroidMessage,
    options: AppendMessageToSessionOptions,
    recoverClaim = false
  ): AppendMessageToSessionResult | Promise<AppendMessageToSessionResult> {
    if (!options.id.trim()) {
      throw new MetaError('Session message id is required');
    }
    if (this.transcriptFrozen) {
      const result: AppendMessageToSessionResult = {
        id: options.id,
        appended: false,
        reason: SessionAppendDropReason.TranscriptFrozen,
      };
      return recoverClaim ? Promise.resolve(result) : result;
    }

    const isCurrentSession = options.sessionId === this.currentSessionId;
    const isSidebandMessage = isPersistedHookMessage(message);
    const effectiveUserMessageSource =
      message.userMessageSource ??
      (isCurrentSession && message.role === MessageRole.Assistant
        ? this.activeUserMessageSource
        : undefined);
    const provenance =
      isCurrentSession &&
      !isSidebandMessage &&
      message.role === MessageRole.User &&
      message.visibility !== MessageVisibility.LLMOnly &&
      options.publish !== false
        ? classifyOnboardingPrompt({
            message,
            principalKind: getCachedPrincipalKind(),
            tags: this.getCurrentSessionTags(),
            callingSessionId: this.getCallingSessionId(),
            isUserSubmission: options.meta?.isUserSubmission,
            evaluationSessionsEnabled: getFlag(
              FactoryFeatureFlags.AutoEvalPipeline
            ),
          })
        : undefined;
    const append = () =>
      appendMessageEventToTranscriptSync({
        sessionPath: options.sessionPath,
        event: {
          type: 'message',
          id: options.id,
          timestamp: options.timestamp ?? new Date().toISOString(),
          message: convertFactoryDroidMessageToLocallyPersistedMessage({
            ...message,
            userMessageSource: effectiveUserMessageSource,
          }),
          ...(isCurrentSession &&
          options.sessionId === this.currentSessionId &&
          !this.persistedMessageIds.has(options.id)
            ? { parentId: this.lastMessageId ?? undefined }
            : options.parentId !== undefined
              ? { parentId: options.parentId }
              : {}),
          ...(options.meta?.tokens !== undefined
            ? { tokens: options.meta.tokens }
            : {}),
          ...(options.meta?.compactionSummaryId
            ? { compactionSummaryId: options.meta.compactionSummaryId }
            : {}),
        },
        fsync: options.fsync,
        organizationIdToClaim: options.organizationIdToClaim,
        // Sync can become enabled while recovery yields. Revoke foreign access
        // immediately before the locked ownership check, without another await.
        additionalOrganizationIds: this.cloudSessionSync
          ? undefined
          : options.additionalOrganizationIds,
        airgapEnabled: options.airgapEnabled,
      });
    const fail = (error: unknown): never => {
      if (provenance !== undefined) {
        Metrics.addToCounter(
          Metric.ONBOARDING_TURN_OBSERVATION_V1,
          1,
          {
            action: 'prompt-persistence-failed',
            outcome: provenance,
            source: message.userMessageSource ?? 'unknown',
            sessionId: options.sessionId,
            messageId: options.id,
            status: this.cloudSessionSync ? 'sync-enabled' : 'sync-disabled',
          },
          { skipDiskLogging: true }
        );
      }
      throw error;
    };

    const complete = (
      result: ReturnType<typeof appendMessageEventToTranscriptSync>
    ): AppendMessageToSessionResult => {
      const isStillCurrentSession =
        isCurrentSession && options.sessionId === this.currentSessionId;
      if (isStillCurrentSession) {
        this.persistedMessageIds.add(options.id);
      }
      if (!result.appended) {
        return {
          id: options.id,
          appended: false,
          reason: SessionAppendDropReason.AlreadyPersisted,
        };
      }

      // The index learns about appends from here and nowhere else: the row's
      // count decides whether the picker lists the session and its recency
      // orders it, and the indexed listing does not re-read the directory to
      // check either. Judged on the persisted event by
      // the same projection the refresh applies, so the row agrees with what a
      // refresh would say.
      const projected = projectSessionListingMessage(result.event);
      this.sessionDiscoveryIndex.noteSessionAppend({
        sessionId: options.sessionId,
        sessionPath: options.sessionPath,
        userVisible: projected === null || projected.isUserVisible,
      });

      // Hook receipts are sideband records, not links in the conversation chain.
      if (isStillCurrentSession && !isSidebandMessage) {
        // LLM-only reminders are injected mid-turn and carry no source; they
        // must not erase the source of the message that started the turn.
        if (
          message.role === MessageRole.User &&
          message.visibility !== MessageVisibility.LLMOnly
        ) {
          this.activeUserMessageSource = message.userMessageSource;
        }
        this.lastMessageId = options.id;
      }
      const parentId = result.event.parentId ?? ROOT_MESSAGE_ID;
      const committedMessage: FactoryDroidMessage = {
        ...message,
        id: options.id,
        parentId,
        ...(result.event.seq !== undefined ? { seq: result.event.seq } : {}),
        ...(effectiveUserMessageSource
          ? { userMessageSource: effectiveUserMessageSource }
          : {}),
      };
      if (options.publish === false) {
        return { id: options.id, appended: true, committedMessage };
      }
      if (isStillCurrentSession && !isSidebandMessage) {
        // Only a prompt a person submitted and typed counts as a mention;
        // delegations, automations, and exec prompts wrap context around it.
        if (
          provenance === 'human' &&
          getFlag(FactoryFeatureFlags.OutputsPanel)
        ) {
          this.recordMentionedSessionArtifacts(
            options.sessionId,
            committedMessage
          );
        }
        if (provenance !== undefined) {
          this.onboardingTurn = {
            sessionId: options.sessionId,
            messageId: options.id,
            source: message.userMessageSource,
            responseRecorded: false,
          };
          Metrics.addToCounter(
            Metric.ONBOARDING_TURN_OBSERVATION_V1,
            1,
            {
              action: 'prompt-accepted',
              outcome: provenance,
              source: message.userMessageSource ?? 'unknown',
              sessionId: options.sessionId,
              messageId: options.id,
              status: this.cloudSessionSync ? 'sync-enabled' : 'sync-disabled',
            },
            { skipDiskLogging: true }
          );
        } else if (
          this.onboardingTurn?.sessionId === options.sessionId &&
          !this.onboardingTurn.responseRecorded &&
          hasOnboardingResponseText(committedMessage)
        ) {
          this.onboardingTurn.responseRecorded = true;
          Metrics.addToCounter(
            Metric.ONBOARDING_TURN_OBSERVATION_V1,
            1,
            {
              action: 'response-available',
              outcome: 'observed',
              source: this.onboardingTurn.source ?? 'unknown',
              sessionId: options.sessionId,
              messageId: options.id,
              parentMessageId: this.onboardingTurn.messageId,
            },
            { skipDiskLogging: true }
          );
        }
      }

      const isCloudSyncExcluded =
        this.isSessionCloudSyncExcludedAt(
          options.sessionId,
          options.sessionPath
        ) ||
        path.dirname(path.resolve(options.sessionPath)) ===
          path.resolve(this.getBtwSessionsDirectory());
      if (this.cloudSessionSync && !isCloudSyncExcluded) {
        void getCloudSyncService().syncMessage(
          options.sessionId,
          committedMessage,
          { consent: this.getCloudSyncConsent() }
        );
      }

      // Lifecycle-enrolled delegations post delegation-visible assistant
      // output to the lifecycle endpoint regardless of the cloud-session-sync
      // setting. Only what the delegation notifiers consume is sent — user
      // messages and user-only content never leave the machine on this path.
      if (isStillCurrentSession && !isCloudSyncExcluded) {
        const lifecycleTag = getRemoteDelegationLifecycleTag(
          this.sessionSettings.tags
        );
        if (
          lifecycleTag &&
          committedMessage.role === MessageRole.Assistant &&
          committedMessage.visibility !== MessageVisibility.UserOnly
        ) {
          void getRemoteDelegationService().postDroidMessage(
            { sessionId: options.sessionId, tag: lifecycleTag },
            committedMessage
          );
        }
      }

      agentEventBus.emit(AgentEvent.MessageCreated, {
        message: committedMessage,
        sessionId: options.sessionId,
        requestId: options.meta?.requestId,
      });

      return {
        id: options.id,
        appended: true,
        committedMessage,
      };
    };

    if (recoverClaim) {
      return (async () => {
        let result: ReturnType<typeof appendMessageEventToTranscriptSync>;
        try {
          if (
            message.role === MessageRole.User &&
            options.organizationIdToClaim !== undefined
          ) {
            await claimSessionOrganization({
              sessionPath: options.sessionPath,
              organizationId: options.organizationIdToClaim,
              additionalOrganizationIds: options.additionalOrganizationIds,
              airgapEnabled: options.airgapEnabled,
              canWrite: () => !this.transcriptFrozen,
            });
          }
          if (this.transcriptFrozen) {
            return {
              id: options.id,
              appended: false,
              reason: SessionAppendDropReason.TranscriptFrozen,
            };
          }
          // The synchronous append rechecks ownership under the same lock.
          // Compute its parent after the wait so competing appends remain ordered.
          result = append();
        } catch (error) {
          return fail(error);
        }
        return complete(result);
      })();
    }
    let result: ReturnType<typeof appendMessageEventToTranscriptSync>;
    try {
      result = append();
    } catch (error) {
      return fail(error);
    }
    return complete(result);
  }

  /**
   * Idempotently appends a caller-addressed message to an existing transcript.
   * The supplied id is never regenerated: a matching persisted message is a
   * no-op, while reusing the id for different persisted content is an error.
   */
  public async appendMessageToSession(
    message: FactoryDroidMessage,
    options: {
      sessionId: string;
      sessionPath: string;
      id: string;
      fsync?: boolean;
      publish?: boolean;
      parentId?: string;
      meta?: { compactionSummaryId?: string };
    }
  ): Promise<AppendMessageToSessionResult> {
    return this.appendMessageToSessionUnlocked(
      message,
      {
        ...options,
        ...(await this.getMessageOrganizationClaim(message)),
      },
      true
    );
  }

  private async getMessageOrganizationClaim(
    message: FactoryDroidMessage
  ): Promise<
    Pick<
      AppendMessageToSessionOptions,
      'organizationIdToClaim' | 'additionalOrganizationIds' | 'airgapEnabled'
    >
  > {
    if (message.role !== MessageRole.User) return {};
    const visibility = await resolveActiveOrgVisibility(getRuntimeAuthConfig());
    return {
      organizationIdToClaim: visibility.activeOrganizationId,
      // Only admit foreign sessions when cloud sync is off: sync uses the
      // active organization's credentials, not the transcript owner's.
      additionalOrganizationIds: this.cloudSessionSync
        ? undefined
        : visibility.additionalOrganizationIds,
      airgapEnabled: visibility.airgapEnabled,
    };
  }

  /**
   * Whether the current session's transcript holds this message id. A load
   * cut at a compaction anchor knows only the ids after it, so past that cut
   * the transcript's own message index answers.
   */
  public hasPersistedMessage(messageId: string): boolean {
    if (this.persistedMessageIds.has(messageId)) return true;
    const sessionPath = this.historyTruncatedAtCompaction
      ? this.resolveSessionEventPath()
      : null;
    return (
      sessionPath !== null && hasTranscriptMessageSync(sessionPath, messageId)
    );
  }

  /** Appends a message to the current session with optional metadata. */
  public async appendMessage(
    message: FactoryDroidMessage,
    meta?: {
      tokens?: number;
      compactionSummaryId?: string;
      /** Request ID for tracking queued messages - passed through to CREATE_MESSAGE notification */
      requestId?: string;
      /** True only for the submitted user-message path, not transcript imports. */
      isUserSubmission?: boolean;
    }
  ): Promise<string> {
    if (!this.currentSessionId) {
      throw new MetaError('Session must exist before calling appendMessage');
    }

    let id = message.id || generateUUID();
    // A frozen transcript drops the write below, so its id is never a
    // collision.
    if (!this.transcriptFrozen && this.persistedMessageIds.has(id)) {
      // A duplicate record would clobber the original and cycle the
      // parent chain.
      logWarn(
        '[Session] appendMessage received an already-persisted message id; regenerating id',
        { messageId: id }
      );
      id = generateUUID();
    }

    const sessionId = this.currentSessionId;
    const sessionPath = this.getSessionMessagesPath(
      sessionId,
      this.currentSessionStorageDir
    );
    const organizationClaim = await this.getMessageOrganizationClaim(message);
    let result = await this.appendMessageToSessionUnlocked(
      message,
      {
        sessionId,
        sessionPath,
        id,
        ...organizationClaim,
        meta,
      },
      true
    );
    if (
      !result.appended &&
      result.reason === SessionAppendDropReason.AlreadyPersisted
    ) {
      logWarn(
        '[Session] appendMessage found an already-persisted message id; regenerating id',
        { messageId: id }
      );
      id = generateUUID();
      result = await this.appendMessageToSessionUnlocked(
        message,
        {
          sessionId,
          sessionPath,
          id,
          ...organizationClaim,
          meta,
        },
        true
      );
    }
    return result.id;
  }

  /**
   * Appends a pre-built message sequence in order. Existing IDs are skipped so
   * a retried daemon request can finish a partially persisted exchange without
   * duplicating its earlier messages.
   */
  public async appendMessages(
    messages: FactoryDroidMessage[],
    meta?: { requestId?: string }
  ): Promise<string[]> {
    const ids: string[] = [];
    for (const message of messages) {
      if (this.persistedMessageIds.has(message.id)) {
        ids.push(message.id);
        continue;
      }
      ids.push(await this.appendMessage(message, meta));
    }
    return ids;
  }

  public appendHookExecution(args: {
    id: string;
    sessionId?: string;
    hookEventName: HookEventName | string;
    hookMatcher?: string;
    hookCommands: Array<{ command: string; timeout?: number }>;
    hookStatus: HookExecutionStatus;
    hookResults?: Array<{
      exitCode: number;
      stdout: string;
      stderr: string;
      suppressOutput?: boolean;
    }>;
    hookToolCallId?: string;
    hookParentId?: string;
    hookOrder?: number;
    hookPreventedAction?: boolean;
    hiddenFromUserViews?: boolean;
    isParallelExecution?: boolean;
    parallelGroupId?: string;
    startTime?: number;
    endTime?: number;
  }): void {
    const sessionId = args.sessionId ?? this.currentSessionId;
    if (!sessionId) return;

    const isCurrentSession = sessionId === this.currentSessionId;
    const sessionPath = isCurrentSession
      ? this.getSessionMessagesPath(sessionId, this.currentSessionStorageDir)
      : this.resolveSessionEventPath(sessionId);
    if (!sessionPath) return;

    const timestampMs = args.endTime ?? Date.now();
    const hookMessage: FactoryDroidMessage = {
      id: args.id,
      role: MessageRole.User,
      content: [],
      visibility: MessageVisibility.UserOnly,
      hookEventName: String(args.hookEventName),
      hookMatcher: args.hookMatcher,
      hookCommands: args.hookCommands,
      hookStatus: toPersistedHookStatus(args.hookStatus),
      hookResults: args.hookResults,
      hookToolCallId: args.hookToolCallId,
      hookParentId: args.hookParentId,
      hookOrder: args.hookOrder,
      hookPreventedAction: args.hookPreventedAction,
      hiddenFromUserViews: args.hiddenFromUserViews,
      hookStartTime: args.startTime,
      hookEndTime: args.endTime,
      isParallelExecution: args.isParallelExecution,
      parallelGroupId: args.parallelGroupId,
      createdAt: timestampMs,
      updatedAt: timestampMs,
    };

    try {
      void this.appendMessageToSessionUnlocked(hookMessage, {
        sessionId,
        sessionPath,
        id: args.id,
        timestamp: new Date(timestampMs).toISOString(),
        publish: false,
      });
    } catch (error) {
      logException(error, 'Failed to persist hook execution');
    }
  }

  /**
   * Persists a compaction summary event to the requested session.
   * Returns the generated compactionSummaryId and the frozen environment
   * text, so in-process summary metas carry the exact persisted bytes
   * instead of re-rendering live values on every later send.
   */
  public saveCompactionSummary(args: {
    sessionId?: string;
    cwd?: string;
    summaryText: string;
    summaryTokens: number;
    summaryKind?: CompactionSummaryKind;
    anchorMessage?: { id?: string; index?: number };
    removedCount: number;
    timestamp?: string;
    systemInfo?: SystemInfo;
    loadedDeferredToolNames?: string[];
    retainedLists?: RetainedLists;
  }): { id: string; systemInfoText?: string } {
    const targetSessionId = args.sessionId ?? this.currentSessionId;
    if (!targetSessionId) {
      throw new MetaError(
        'Session must exist before calling saveCompactionSummary'
      );
    }
    const id = generateUUID();
    // Frozen here, at the single point every producer funnels through:
    // rendering reads live tags/origin/date and becomes message 0 of every
    // later request, so re-rendering per send would rewrite a cached prefix.
    const systemInfoText = args.systemInfo
      ? formatSystemReminder(args.systemInfo, {
          sessionTags: this.getCurrentSessionTags(),
          sessionOrigin: this.getCurrentSessionOrigin(),
        })
      : undefined;
    const loadedDeferredToolNames = args.loadedDeferredToolNames ?? [
      ...getDeferredToolsService().getLoaded(targetSessionId),
    ];
    const event: CompactionStateEvent = {
      type: 'compaction_state',
      id,
      timestamp: args.timestamp ?? new Date().toISOString(),
      summaryText: args.summaryText,
      summaryTokens: args.summaryTokens,
      summaryKind: args.summaryKind,

      ...(args.anchorMessage ? { anchorMessage: args.anchorMessage } : {}),
      removedCount: args.removedCount,
      systemInfo: args.systemInfo,
      ...(loadedDeferredToolNames.length ? { loadedDeferredToolNames } : {}),
      ...(systemInfoText !== undefined ? { systemInfoText } : {}),
      ...(args.retainedLists
        ? {
            retainedSkills: args.retainedLists.retainedSkills ?? [],
            retainedImages: args.retainedLists.retainedImages ?? [],
          }
        : {}),
    };
    if (this.transcriptFrozen) {
      return { id, systemInfoText };
    }
    const sessionPath =
      args.cwd !== undefined
        ? this.getSessionMessagesPath(
            targetSessionId,
            this.getSessionsDirectory(args.cwd)
          )
        : this.resolveSessionEventPath(args.sessionId);
    if (!sessionPath) {
      throw new SessionNotFoundError({ sessionId: targetSessionId });
    }
    withFileLockSync(`${sessionPath}.events.lock`, () => {
      fs.appendFileSync(
        sessionPath,
        `${escapeJsonLineSeparators(JSON.stringify(event))}\n`
      );
    });
    const logPayload: Record<string, unknown> = {
      summaryMessageId: id,
      tokens: args.summaryTokens,
    };
    if (args.summaryKind) {
      logPayload.summaryKind = args.summaryKind;
    }
    if (args.anchorMessage) {
      if (typeof args.anchorMessage.index === 'number') {
        logPayload.index = args.anchorMessage.index;
      }
      if (args.anchorMessage.id) {
        logPayload.anchorMessageId = args.anchorMessage.id;
      }
    }
    logInfo('[Session] Compaction summary saved', logPayload);
    // Note: No remote persistence for compaction events at this time
    return { id, systemInfoText };
  }

  /**
   * Loads the latest compaction summary event from disk for a session.
   * Returns null if none exists.
   */
  public async loadLatestCompactionSummary(
    sessionId?: string
  ): Promise<CompactionStateEvent | null> {
    const id = sessionId ?? this.currentSessionId;
    if (!id) return null;

    // Find the session file if sessionId is provided, otherwise use current session path
    const sessionPath = sessionId
      ? this.findSessionFile({ sessionId, searchAllProjects: true })
      : this.getSessionMessagesPath(
          this.currentSessionId!,
          this.currentSessionStorageDir
        );
    if (!sessionPath || !fs.existsSync(sessionPath)) return null;

    const record = await readLastTranscriptRecord({
      sessionPath,
      recordType: 'compaction_state',
      schema: PersistedCliCompactionStateEventSchema,
    });
    if (!record) return null;
    const latest = await normalizeCompactionStateEvent({
      persisted: record,
      sessionId: id,
    });

    logInfo('[Session] Loaded latest compaction summary', {
      sessionId: id,
      found: true,
    });
    return latest;
  }

  /**
   * Loads the latest LLM-generated compaction summary event from disk for a session.
   *
   * Notes:
   * - Treats missing summaryKind as 'llm_summary' for backward compatibility.
   * - Skips provider-switch serializations (which are not suitable as summarizer previousSummary).
   */
  public async loadLatestLlmCompactionSummary(
    sessionId?: string
  ): Promise<CompactionStateEvent | null> {
    const id = sessionId ?? this.currentSessionId;
    if (!id) return null;

    const sessionPath = sessionId
      ? this.findSessionFile({ sessionId, searchAllProjects: true })
      : this.getSessionMessagesPath(
          this.currentSessionId!,
          this.currentSessionStorageDir
        );
    if (!sessionPath || !fs.existsSync(sessionPath)) return null;

    const record = await readLastTranscriptRecord({
      sessionPath,
      recordType: 'compaction_state',
      schema: PersistedCliCompactionStateEventSchema,
      accept: (candidate) =>
        (candidate.summaryKind ?? CompactionSummaryKind.LlmSummary) ===
        CompactionSummaryKind.LlmSummary,
      memoKey: CompactionSummaryKind.LlmSummary,
    });
    if (!record) return null;
    const latest = await normalizeCompactionStateEvent({
      persisted: record,
      sessionId: id,
    });

    logInfo('[Session] Loaded latest LLM compaction summary', {
      sessionId: id,
      found: true,
    });
    return latest;
  }

  /**
   * Returns all message events from a session file in order.
   */
  public async getAllMessageEvents(
    sessionId?: string
  ): Promise<DroidMessageEvent[]> {
    const id = sessionId ?? this.currentSessionId;
    if (!id) return [];

    // Find the session file if sessionId is provided, otherwise use current session path
    const sessionPath = sessionId
      ? this.findSessionFile({ sessionId, searchAllProjects: true })
      : this.getSessionMessagesPath(
          this.currentSessionId!,
          this.currentSessionStorageDir
        );
    if (!sessionPath || !fs.existsSync(sessionPath)) return [];

    const events: DroidMessageEvent[] = [];
    const fileStream = fs.createReadStream(sessionPath);

    try {
      for await (const line of readLfDelimitedLines(fileStream)) {
        if (!line.trim()) continue;
        try {
          const event: DroidSessionEvent = JSON.parse(line);
          if (event.type === 'message') {
            events.push(event as DroidMessageEvent);
          }
        } catch {
          // ignore malformed lines
        }
      }
    } finally {
      // Ensure cleanup of file descriptors
      fileStream.destroy();
    }

    logInfo('[Session] getAllMessageEvents', {
      sessionId: id,
      count: events.length,
    });
    return events;
  }

  /** Find one delivered user event without loading the rest of the transcript. */
  public async getUserMessageEventById(
    sessionId: string,
    messageId: string
  ): Promise<DroidMessageEvent | null> {
    const sessionPath = this.resolveSessionEventPath(sessionId);
    if (!sessionPath || !fs.existsSync(sessionPath)) return null;

    const fileStream = fs.createReadStream(sessionPath);
    try {
      for await (const line of readLfDelimitedLines(fileStream)) {
        if (!line.trim()) continue;
        try {
          const event: DroidSessionEvent = JSON.parse(line);
          if (
            event.type === 'message' &&
            event.id === messageId &&
            event.message.role === MessageRole.User
          ) {
            return event;
          }
        } catch {
          logWarn(
            '[Session] Skipped malformed line during user-message replay',
            {
              sessionId,
            }
          );
        }
      }
    } finally {
      fileStream.destroy();
    }
    return null;
  }

  /**
   * Persists the latest TODO list state for the current session.
   *
   * @param todos - Full TODO list payload (authoritative list)
   * @param messageIndex - Index of the user message after which this list is valid
   */
  public appendTodoState(
    todos: TodoWriteToolParams,
    messageIndex: number
  ): void {
    // Only persist if a session is active – don't implicitly create sessions here.
    if (!this.currentSessionId || this.transcriptFrozen) {
      return;
    }

    const todoEvent: TodoStateEvent = {
      type: 'todo_state',
      id: generateUUID(),
      timestamp: new Date().toISOString(),
      todos,
      messageIndex,
    };

    try {
      const sessionPath = this.getSessionMessagesPath(
        this.currentSessionId,
        this.currentSessionStorageDir
      );
      withFileLockSync(`${sessionPath}.events.lock`, () => {
        fs.appendFileSync(
          sessionPath,
          `${escapeJsonLineSeparators(JSON.stringify(todoEvent))}\n`
        );
      });
      // At the moment we only persist to local JSONL. Remote DB persistence
      // can be added later if needed.
    } catch (error) {
      logException(error, 'Failed to persist TODO state');
    }
  }

  /**
   * Gets the latest TODO state from the current session.
   * Returns null if no TODO state exists.
   */
  public getLatestTodoState(): {
    todos: TodoWriteToolParams;
    messageIndex: number;
  } | null {
    if (!this.currentSessionId) {
      return null;
    }

    const sessionPath = this.getSessionMessagesPath(
      this.currentSessionId,
      this.currentSessionStorageDir
    );
    if (!fs.existsSync(sessionPath)) {
      return null;
    }

    try {
      const record = readLastTranscriptRecordSync({
        sessionPath,
        recordType: 'todo_state',
      });
      if (record) {
        const latestTodoState = JSON.parse(record) as TodoStateEvent;
        return {
          todos: latestTodoState.todos,
          messageIndex: latestTodoState.messageIndex,
        };
      }
    } catch (error) {
      logException(error, 'Failed to read TODO state from session');
    }

    return null;
  }

  /**
   * Loads a session from disk and sets it as the current active session.
   *
   * @param sessionId - The ID of the session to load
   * @returns A DroidSession containing session metadata and loaded messages
   * @throws {MetaError} If the session file doesn't exist
   * @throws {Error} If the session file is invalid (missing session_start event)
   */
  public async loadSession(
    sessionId: string,
    options: {
      /** The daemon worker still owns execution, migrations and hooks. */
      displayOnly?: boolean;
      loadAllMessages?: boolean;
      sessionStartSource?: SessionStartSource;
      autoRejectPermissionRequests?: boolean;
      disableBuiltinSkills?: boolean;
      sessionSource?: SessionSource;
      sessionLocation?: SessionLocation;
    } = {}
  ): Promise<DroidSession> {
    await this.ensureFeatureFlagsSettled();
    let pendingSessionStartSource: SessionStartSource | undefined;
    // autoRejectPermissionRequests is a one-way latch for a given session: once
    // a session auto-rejects (no approver), a later reload that omits the flag
    // (or passes false) must not silently re-enable permission forwarding. Only
    // a load of a different session establishes a fresh value.
    const requestedAutoReject = options.autoRejectPermissionRequests ?? false;
    this.currentSessionAutoRejectPermissionRequests =
      this.currentSessionId === sessionId
        ? this.currentSessionAutoRejectPermissionRequests || requestedAutoReject
        : requestedAutoReject;
    // Internal reloads must not reintroduce Factory skills after the client
    // disabled them for the active session.
    const requestedDisableBuiltinSkills = options.disableBuiltinSkills ?? false;
    this.currentSessionDisableBuiltinSkills =
      this.currentSessionId === sessionId
        ? this.currentSessionDisableBuiltinSkills ||
          requestedDisableBuiltinSkills
        : requestedDisableBuiltinSkills;

    // Find the session file across all directories (including other projects)
    const sessionMessagesPath = this.findSessionFile({
      sessionId,
      searchAllProjects: true,
    });
    if (!sessionMessagesPath) {
      throw new SessionNotFoundError({ sessionId });
    }

    let updatedAt: number | undefined;
    try {
      updatedAt = Math.floor(fs.statSync(sessionMessagesPath).mtimeMs / 1000);
    } catch (error) {
      logWarn('[Session] Failed to read loaded session mtime', {
        sessionId,
        cause: error,
      });
    }

    const messages: FactoryDroidMessage[] = [];
    let sessionMetadata: SessionSummaryEvent | null = null;

    // Determine the directory where the session file was found
    const sessionDir = path.dirname(sessionMessagesPath);
    const sessionBaseName = path.basename(sessionDir);

    // If the session is in a project directory (starts with -), reconstruct the cwd
    if (sessionBaseName.startsWith('-')) {
      // This is a project-specific session, but we'll get the actual cwd from metadata
      // The directory name is just for organization
    }

    // A loaded session's autonomy is persisted session state, not a startup
    // default: disarm the cloud-defaults re-derive so it is never overwritten.
    this.autonomyDefaultsSnapshot = null;

    // Read session settings from settings file (in same directory as session file)
    const sessionSettingsPath = path.join(
      sessionDir,
      `${sessionId}.settings.json`
    );
    let resumeFacts: SettingsProvenanceFact[] | undefined;
    const record = (fact: SettingsProvenanceFact) => resumeFacts?.push(fact);
    let resumeReadiness: object | undefined;
    logInfo('[Session] Loading session settings', {
      sessionId,
      path: sessionSettingsPath,
      found: fs.existsSync(sessionSettingsPath),
    });
    if (fs.existsSync(sessionSettingsPath)) {
      try {
        const settingsContent = fs.readFileSync(sessionSettingsPath, 'utf-8');
        const loadedSettings = JSON.parse(
          settingsContent
        ) as SessionSettingsWithPendingStart;
        if (isSessionStartSource(loadedSettings.pendingSessionStartSource)) {
          pendingSessionStartSource = loadedSettings.pendingSessionStartSource;
        }
        delete loadedSettings.pendingSessionStartSource;
        this.sessionSettings = loadedSettings;
        resumeFacts = modelFacts(this.sessionSettings, {
          source: SettingsProvenanceSource.SavedSession,
        });
      } catch (error) {
        // If settings file is invalid, start with empty settings
        this.sessionSettings = {};
        logInfo('[Session] Invalid settings file, using empty settings', {
          sessionId,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    } else {
      // No settings file exists
      this.sessionSettings = {};
      logInfo(
        '[Session] No settings file found, using empty session settings',
        {
          sessionId,
        }
      );
    }
    this.followTaggedMissionCloudSync();
    const sessionStartSource =
      options.sessionStartSource ?? pendingSessionStartSource ?? 'resume';
    this.syncAutomationSkillSource();

    // Resolve source/location in memory only (never persisted to disk) with
    // precedence: explicit options (a resuming client re-indicating them) >
    // the resuming client's surface (TUI/desktop/ACP) > unknown sentinel. The
    // resolved value lives on the instance for the lifetime of the load so it
    // can be propagated to subagent spawns, but a later resume re-derives it
    // from the surface instead of reviving a stale persisted value.
    this.currentSessionSource = options.sessionSource ??
      this.surfaceSessionSource(sessionId) ?? {
        platform: SessionPlatform.Unknown,
      };
    this.currentSessionLocation =
      options.sessionLocation ?? SessionLocation.Unknown;

    // Backfill any missing settings from global defaults (for older sessions
    // that were created before session-scoped settings existed).
    if (this.sessionSettings.assistantActiveTimeMs === undefined) {
      this.sessionSettings.assistantActiveTimeMs = 0;
    }
    {
      const settingsService = getSettingsService();
      // A runtime-scoped settings service is created per cwd on first access
      // and resolves no custom models until initialized; the backfill and the
      // reasoning-effort clamp below must not read it before then.
      await settingsService.initialize();
      resumeReadiness = settingsService.getModelPreferenceReadiness();
      if (this.sessionSettings.model === undefined) {
        this.sessionSettings.model = settingsService.getModel(
          undefined,
          record
        );
      }
      if (this.sessionSettings.reasoningEffort === undefined) {
        this.sessionSettings.reasoningEffort =
          settingsService.getReasoningEffort(record);
      }
      if (
        this.sessionSettings.interactionMode === undefined ||
        this.sessionSettings.autonomyMode === undefined
      ) {
        // First try to derive from the session's own autonomyMode (older
        // sessions stored autonomyMode but not the decoupled fields).
        // Fall back to global settings only if the session has nothing.
        const sessionAutonomyMode = this.sessionSettings.autonomyMode;
        const resolvedBackfill = sessionAutonomyMode
          ? resolveInteractionSettingsWithLegacyFallback({
              interactionMode: undefined,
              autonomyLevel: undefined,
              autonomyMode: sessionAutonomyMode,
            })
          : resolveInteractionSettingsWithLegacyFallback({
              interactionMode: settingsService.getInteractionMode(),
              autonomyLevel: settingsService.getAutonomyLevel(),
              autonomyMode: settingsService.getAutonomyMode(),
            });
        if (this.sessionSettings.interactionMode === undefined) {
          this.sessionSettings.interactionMode =
            resolvedBackfill.interactionMode ?? DroidInteractionMode.Auto;
        }
        if (this.sessionSettings.autonomyLevel === undefined) {
          this.sessionSettings.autonomyLevel =
            resolvedBackfill.autonomyLevel ?? AutonomyLevel.Off;
        }
        if (this.sessionSettings.autonomyMode === undefined) {
          this.sessionSettings.autonomyMode = deriveAutonomyMode(
            this.sessionSettings.interactionMode,
            this.sessionSettings.autonomyLevel
          );
        }
      }
      if (
        this.sessionSettings.specModeModel === undefined &&
        settingsService.hasSpecModeModel()
      ) {
        this.sessionSettings.specModeModel =
          settingsService.getSpecModeModel(record);
        this.sessionSettings.specModeReasoningEffort =
          settingsService.getSpecModeReasoningEffort(record);
      }
    }

    const hadStaleCompactionModelSnapshot =
      this.sessionSettings.compactionModel !== undefined;
    delete this.sessionSettings.compactionModel;

    const effortBeforeClamp = this.sessionSettings.reasoningEffort;
    const specEffortBeforeClamp = this.sessionSettings.specModeReasoningEffort;
    // Clamp reasoning efforts to supported values for the model.
    // Persisted settings may contain efforts that are no longer valid
    // (e.g., user had Anthropic model with "Max", then switched to OpenAI).
    if (this.sessionSettings.model && this.sessionSettings.reasoningEffort) {
      this.sessionSettings.reasoningEffort = clampReasoningEffortForModel(
        this.sessionSettings.model,
        this.sessionSettings.reasoningEffort
      );
    }
    if (
      this.sessionSettings.specModeModel &&
      this.sessionSettings.specModeReasoningEffort
    ) {
      this.sessionSettings.specModeReasoningEffort =
        clampReasoningEffortForModel(
          this.sessionSettings.specModeModel,
          this.sessionSettings.specModeReasoningEffort
        );
    }

    resumeFacts?.push(
      ...effortChanges(
        {
          reasoningEffort: effortBeforeClamp,
          specModeReasoningEffort: specEffortBeforeClamp,
        },
        this.sessionSettings
      )
    );

    // Restore token usage from settings or initialize to zero
    if (this.sessionSettings.tokenUsage) {
      this.sessionTokenUsage = normalizeTokenUsage(
        this.sessionSettings.tokenUsage
      );
      this.sessionSettings.tokenUsage = { ...this.sessionTokenUsage };
      logInfo('[Session] Token usage restored from settings', {
        sessionId,
        inputTokens: this.sessionSettings.tokenUsage?.inputTokens,
        outputTokens: this.sessionSettings.tokenUsage?.outputTokens,
        cachedTokensWritten:
          this.sessionSettings.tokenUsage?.cacheCreationTokens,
        cachedTokensRead: this.sessionSettings.tokenUsage?.cacheReadTokens,
        reasoningTokens: this.sessionSettings.tokenUsage?.thinkingTokens,
      });
    } else {
      this.resetTokenUsage();
      logInfo('[Session] No token usage in settings, initialized to zero', {
        sessionId,
        path: this.getSessionSettingsPath(
          sessionId,
          this.currentSessionStorageDir
        ),
      });
    }
    // Restore the last-call usage snapshot so the context meter reflects the
    // pre-resume state before the first new turn (CLI-1143). Normalize
    // unconditionally: SessionService is a singleton, so a legacy session with
    // no persisted snapshot must clear any value left by a previously resumed
    // session rather than inherit its stale context meter.
    this.lastCallTokenUsage = normalizeLastCallTokenUsage(
      this.sessionSettings.lastCallTokenUsage
    );
    this.recomputeInclusiveTokenUsage();

    // A session created with a bare mission tag before this CLI knew the
    // identity shape gains it on load, the same way a new session does.
    const missionV2Tags = this.withMissionV2Identity(
      this.sessionSettings.tags,
      sessionId
    );
    if (!options.displayOnly && missionV2Tags !== this.sessionSettings.tags) {
      this.sessionSettings.tags = missionV2Tags;
      this.setCurrentSessionId(sessionId);
      this.saveSessionSettings({ async: false, shouldSyncToCloud: true });
      this.setCurrentSessionId(null);
    }

    let wasTruncatedAtCompaction = false;
    let uiRenderCutoffMessageId: string | null = null;
    let latestCompaction: CompactionStateEvent | null = null;
    if (options.loadAllMessages) {
      const {
        sessionMetadata: parsedMetadata,
        messages: parsedMessages,
        latestCompaction: parsedLatestCompaction,
      } = await readSessionSummaryAndMessagesFromJsonl({
        sessionPath: sessionMessagesPath,
      });

      sessionMetadata = parsedMetadata;
      messages.push(...parsedMessages);
      latestCompaction = parsedLatestCompaction;
    } else {
      const {
        sessionMetadata: parsedMetadata,
        messages: parsedMessages,
        latestCompaction: parsedLatestCompaction,
        retainedFromAnchorId,
        wasTruncated,
      } = await readSessionWithCompactionTruncation({
        sessionPath: sessionMessagesPath,
      });

      sessionMetadata = parsedMetadata;
      messages.push(...parsedMessages);
      wasTruncatedAtCompaction = wasTruncated;
      latestCompaction = parsedLatestCompaction;
      // The display boundary is derived from the anchor the reader cut at,
      // exactly as the live path derives it after a compaction; compaction
      // records carry no separate UI state.
      uiRenderCutoffMessageId =
        deriveUiRenderCutoffMessageId(parsedMessages, {
          anchorMessageId: retainedFromAnchorId,
        }) ?? null;
    }

    if (!sessionMetadata) {
      throw new MetaError('Invalid session file: missing session_start event');
    }
    const orgVisibility = await resolveActiveOrgVisibility(
      getRuntimeAuthConfig()
    );
    if (
      !isSessionVisibleForActiveOrg({
        sessionOrganizationId: sessionMetadata.organizationId,
        activeOrganizationId: orgVisibility.activeOrganizationId,
        additionalOrganizationIds: orgVisibility.additionalOrganizationIds,
        airgapEnabled: orgVisibility.airgapEnabled,
      })
    ) {
      throw new SessionNotFoundError({ sessionId });
    }

    const runtimeCwd = getSessionSummaryRuntimeCwd(sessionMetadata);

    // If the session file lives in the btw directory, mark it so writes
    // continue going to the btw dir instead of a project-dir path.
    this.currentSessionInBtwDir = sessionDir === this.getBtwSessionsDirectory();

    this.setActiveSession({
      sessionId,
      cwd: runtimeCwd,
      // Writes go where the transcript was found: its project key need not
      // match its saved folder (the global directory, a key from an older
      // folder spelling). A btw fork's writes target the project directory
      // the daemon promotes it to.
      storageDir: this.currentSessionInBtwDir
        ? this.getSessionsDirectory(sessionMetadata.cwd)
        : sessionDir,
      hostId: sessionMetadata.hostId,
      title: sessionMetadata.title,
      historyTruncatedAtCompaction: wasTruncatedAtCompaction,
    });
    if (wasTruncatedAtCompaction) {
      // The reader's own log fires before the session becomes active and so
      // carries no session id; this is the per-session record of the cut.
      logInfo('[Session] Loaded session history from a compaction anchor', {
        sessionId,
        count: messages.length,
      });
    }
    if (latestCompaction?.loadedDeferredToolNames?.length) {
      getDeferredToolsService().markLoadedBatch(
        sessionId,
        latestCompaction.loadedDeferredToolNames
      );
    }
    this.refreshProviderRouting({ refreshRouting: true });
    if (
      !options.displayOnly &&
      options.sessionStartSource === undefined &&
      pendingSessionStartSource !== undefined
    ) {
      // Consume the persisted source before running hooks so retries cannot
      // execute one-time creation hooks twice.
      this.saveSessionSettings({ async: false, shouldSyncToCloud: false });
    }
    this.lastMessageId =
      messages.findLast((message) => !isPersistedHookMessage(message))?.id ??
      null;
    this.persistedMessageIds = new Set(messages.map((message) => message.id));
    this.activeUserMessageSource = undefined;
    this.onboardingTurn = undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const userMessageSource = messages[i]?.userMessageSource;
      if (userMessageSource) {
        this.activeUserMessageSource = userMessageSource;
        break;
      }
    }
    this.resetSessionTokenUsageEmitter();
    // CLI-1143: the restored last-call usage reaches the client via the load
    // response (SessionController -> DaemonSessionController), mirroring how
    // cumulative tokenUsage is seeded on resume. Seed the emitter with the
    // restored value so loading a session does not itself emit a change.
    this.lastSessionTokenUsageJson = JSON.stringify({
      tokenUsage: this.getTokenUsage(),
      inclusiveTokenUsage: this.recomputeInclusiveTokenUsage(),
      lastCallTokenUsage: { ...this.lastCallTokenUsage },
    });
    this.sessionEndHooksExecuted = false;
    this.sessionEndListenersNotified = false;
    // Compaction reloads the session it runs in; that session keeps its key.
    if (this.promptCacheKeyLease?.sessionId !== sessionId) {
      this.promptCacheKeyLease = undefined;
    }

    if (!options.displayOnly) {
      this.migrateDeprecatedMissionMetadataToSessionTags({
        sessionId,
        sessionPath: sessionMessagesPath,
        sessionMetadata,
      });
    }
    if (!options.displayOnly && !this.currentSessionInBtwDir) {
      this.recreateSessionIfMissing({
        sessionId,
        sessionMetadata,
        orgVisibility,
        sessionSource: this.currentSessionSource,
        tags: this.sessionSettings.tags,
      });
    }
    const missionTagMetadata = getMissionSessionTagMetadata(
      this.sessionSettings.tags
    );
    this.currentDecompMissionId =
      missionTagMetadata?.missionId ?? sessionMetadata.decompMissionId;
    this.currentDecompSessionType =
      getDecompSessionTypeFromTags(this.sessionSettings.tags) ??
      sessionMetadata.decompSessionType;
    // Resolve the canonical mission id for the ambient telemetry tag. Worker
    // and resumed sessions don't hold it in memory, so read it from the
    // mission state file (fire-and-forget; the getter omits it until ready).
    this.currentMissionStateId = null;
    this.currentMissionStateIdBaseSession = null;
    void this.refreshMissionStateId();

    // Enforce invariant: orchestrator sessions must use Mission interaction mode
    this.ensureOrchestratorModeInvariant(this.currentDecompSessionType);

    // that funnels previously-separate concerns: known-id check
    // (FAC-19594 / FAC-16834 Pattern A), hard deprecation, org model policy,
    // and provider lock.
    if (!options.displayOnly) {
      await this.migrateSessionModelsOnLoad(messages, record);
    }
    if (resumeFacts) {
      logInfo('[Session] Settings loaded from file', {
        sessionId,
        operation: 'resume',
        data: JSON.stringify(resumeReadiness),
        ...settingsProvenance(resumeFacts),
        modelId: loggableModelRef(this.sessionSettings.model),
        inputTokens: this.sessionSettings.tokenUsage?.inputTokens,
        outputTokens: this.sessionSettings.tokenUsage?.outputTokens,
        cachedTokensWritten:
          this.sessionSettings.tokenUsage?.cacheCreationTokens,
        cachedTokensRead: this.sessionSettings.tokenUsage?.cacheReadTokens,
        reasoningTokens: this.sessionSettings.tokenUsage?.thinkingTokens,
      });
    }
    this.pinToolExecutionModeOnLoad();
    // Loaded pins were validated against possibly-provisional org state;
    // re-clamp once hydrated policy arrives (detached, never blocks a turn).
    if (!options.displayOnly) {
      this.scheduleOrgPolicyRevalidation();
    }

    // Self-heal old session files: persist without the dropped compaction
    // model snapshot so a stale value (possibly an id no longer in the model
    // registry) doesn't linger on disk and in the cloud copy.
    if (hadStaleCompactionModelSnapshot && !options.displayOnly) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }

    // Inform telemetry client of the loaded active session
    const runtimeScope = getAgentRuntimeScope();
    if (runtimeScope) {
      runtimeScope.setSessionId(sessionId);
    } else {
      CliTelemetryClient.getInstance().setSessionId(sessionId);
    }

    // Notify UI hooks that session settings have been restored
    this.emitSessionSettingsChanged();

    // Execute SessionStart hooks for resumed session. A droid opened from
    // the Droids view already ran them in its daemon worker.
    if (!options.displayOnly) {
      await this.executeSessionStartHooks(
        sessionStartSource,
        sessionMetadata.parent || undefined,
        sessionMetadata.callingSessionId || undefined
      );
    }

    // Populate PDF content from disk for frontend display
    const messagesWithPdfContent =
      await populateMessagesWithPdfContent(messages);

    // Mark true only for real resumes so startup pre-created sessions do not
    // inherit resume-only first-turn behavior.
    this.wasSessionResumed = sessionStartSource === 'resume';

    if (this.getToolExecutionMode() !== ToolExecutionMode.DirectOnly) {
      void prewarmReplWorker({ cwd: runtimeCwd ?? getAgentWorkingDirectory() });
    }

    // Warm the connector tools cache now so the fetch races session setup
    // rather than the first turn's request build, letting that turn route
    // by-name connector calls that history already shows as loaded.
    void prewarmConnectorToolsCache().catch((error) => {
      logWarn('[Session] Failed to prewarm connector tools', { cause: error });
    });

    await this.waitForPendingSessionSettingsWrites(sessionId);

    return {
      id: sessionMetadata.id,
      title: sessionMetadata.title,
      owner: sessionMetadata.owner,
      messages: messagesWithPdfContent,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      cwd: runtimeCwd,
      ...(sessionMetadata.hostId ? { hostId: sessionMetadata.hostId } : {}),
      ...(sessionMetadata.callingSessionId
        ? { callingSessionId: sessionMetadata.callingSessionId }
        : {}),
      ...(sessionMetadata.callingToolUseId
        ? { callingToolUseId: sessionMetadata.callingToolUseId }
        : {}),
      decompSessionType:
        getDecompSessionTypeFromTags(this.sessionSettings.tags) ??
        sessionMetadata.decompSessionType,
      decompMissionId:
        missionTagMetadata?.missionId ?? sessionMetadata.decompMissionId,
      tokenUsage: this.getTokenUsage(),
      wasTruncatedAtCompaction,
      uiRenderCutoffMessageId,
    };
  }

  /**
   * Retrieves metadata for all available sessions, sorted by modification time.
   * By default, only returns sessions from the current project directory and global sessions.
   *
   * @param options - Options for filtering sessions
   * @param options.currentCwd - Optional current working directory for project-based filtering
   * @param options.fetchOutsideCWD - If true, includes sessions from other project directories (default: false)
   * @param options.maxOtherSessions - Maximum sessions from other folders (current folder sessions always included)
   * @returns An array of session summaries with metadata and message counts
   */
  public async getAllSessions(options?: {
    currentCwd?: string;
    fetchOutsideCWD?: boolean;
    maxOtherSessions?: number;
    includeArchived?: boolean;
  }): Promise<SessionMetadata[]> {
    const {
      currentCwd,
      fetchOutsideCWD = false,
      maxOtherSessions,
      includeArchived = false,
    } = options || {};
    // The indexed reader reads rows and never walks the directory. It answers
    // from the index or rejects; an empty listing is authoritative.
    const listing = { currentCwd, fetchOutsideCWD, includeArchived };
    const sessions = await listSessionsFromIndex(
      this.indexedListingRequest(),
      listing
    );
    return limitAndFilterListedSessions(
      await this.filterSessionsForActiveOrganization(sessions),
      maxOtherSessions
    );
  }

  /**
   * Finds one session by id in any folder, archived or not. Unlike the
   * listings, it keeps sessions whose working directory no longer exists,
   * since naming a session is a request to open it.
   */
  public async findSession(
    sessionId: string
  ): Promise<SessionMetadata | undefined> {
    const sessions = await listSessionsFromIndex(this.indexedListingRequest(), {
      fetchOutsideCWD: true,
      includeArchived: true,
    });
    const visible = await this.filterSessionsForActiveOrganization(sessions);
    return visible.find(({ id }) => id === sessionId);
  }

  public async getMissionListingSessions(
    artifactSessionIds: readonly string[]
  ): Promise<SessionMetadata[]> {
    const sessions = await listMissionSessionsFromIndex(
      this.indexedListingRequest(),
      artifactSessionIds
    );
    return await this.filterSessionsForActiveOrganization(sessions);
  }

  /** What the shared indexed listing needs from this host: the CLI's tenancy. */
  private indexedListingRequest(): IndexedListingRequest {
    return {
      sessionsDir: this.sessionsDir,
      resolveVisibility: () =>
        resolveActiveOrgVisibility(getRuntimeAuthConfig()),
    };
  }

  private async filterSessionsForActiveOrganization(
    sessions: SessionMetadata[]
  ): Promise<SessionMetadata[]> {
    const orgVisibility = await resolveActiveOrgVisibility(
      getRuntimeAuthConfig()
    );
    return sessions.filter((session) =>
      isSessionVisibleForActiveOrg({
        sessionOrganizationId: session.organizationId,
        activeOrganizationId: orgVisibility.activeOrganizationId,
        additionalOrganizationIds: orgVisibility.additionalOrganizationIds,
        airgapEnabled: orgVisibility.airgapEnabled,
      })
    );
  }

  public async getAllNonEmptySessions(options?: {
    currentCwd?: string;
    fetchOutsideCWD?: boolean;
    maxOtherSessions?: number;
    includeArchived?: boolean;
  }): Promise<SessionMetadata[]> {
    const { maxOtherSessions, ...rest } = options || {};
    const sessions = await this.getAllSessions(rest);
    const nonEmpty = sessions.filter(sessionHasVisibleContent);

    if (maxOtherSessions === undefined) {
      return nonEmpty;
    }

    const currentProjectSessions = nonEmpty.filter((s) => s.isCurrentProject);
    const otherSessions = nonEmpty
      .filter((s) => !s.isCurrentProject)
      .sort((a, b) => b.modifiedTime.getTime() - a.modifiedTime.getTime())
      .slice(0, maxOtherSessions);

    return [...currentProjectSessions, ...otherSessions].sort(
      (a, b) => b.modifiedTime.getTime() - a.modifiedTime.getTime()
    );
  }

  public async getSessionListPage(options?: {
    currentCwd?: string;
    cursor?: string;
    pageSize?: number;
  }): Promise<{
    sessions: SessionMetadata[];
    nextCursor?: string;
  }> {
    const { currentCwd, cursor, pageSize = 50 } = options || {};
    const allSessions = await this.getAllNonEmptySessions({
      currentCwd,
      fetchOutsideCWD: !currentCwd,
    });

    const filteredSessions = currentCwd
      ? allSessions.filter(
          (session) => session.isCurrentProject && session.cwd === currentCwd
        )
      : allSessions.filter(
          // The listing has already left out sessions whose directory is missing.
          (session) => session.cwd !== undefined
        );

    const startIndex = decodeSessionListOffset(cursor);
    const paginatedSessions = filteredSessions.slice(
      startIndex,
      startIndex + pageSize
    );

    const nextCursor =
      startIndex + pageSize < filteredSessions.length
        ? encodeSessionListOffset(startIndex + pageSize)
        : undefined;

    return {
      sessions: paginatedSessions,
      nextCursor,
    };
  }

  /**
   * Loads the session list shown by the session selector UI (`/sessions` and
   * `droid resume`).
   *
   * Archived sessions are fetched along with the live ones so the picker can
   * offer the Archived tab (and so a picker whose only sessions are archived
   * opens there instead of reporting "no sessions").
   *
   * Pinned-state sync is deliberately NOT awaited here: the app-level effect
   * refreshes (sync pinned + re-query) in the background as soon as the
   * selector opens, so the picker paints instantly even on a slow network.
   */
  public async getSessionsForSelector(
    currentCwd: string
  ): Promise<SessionMetadata[]> {
    return await this.getAllNonEmptySessions({
      currentCwd,
      fetchOutsideCWD: true,
      maxOtherSessions: SESSION_SELECTOR_MAX_OTHER_SESSIONS,
      includeArchived: true,
    });
  }

  public async getMostRecentResumableSession(
    currentCwd: string
  ): Promise<SessionMetadata | null> {
    const sessions = await this.getAllNonEmptySessions({
      currentCwd,
      fetchOutsideCWD: false,
    });

    return sessions.find((session) => !session.isSubagent) ?? null;
  }

  public getCurrentSessionId(): string | null {
    return this.currentSessionId;
  }

  public closeResponsesWsSession(): void {
    this.responsesWsGeneration += 1;
    this.responsesWs?.transport.close();
    this.responsesWs = undefined;
  }

  public isResponsesWsTurnActive(): boolean {
    return this.responsesWs?.transport.isTurnActive() ?? false;
  }

  public async getResponsesWsSession(
    request: SessionResponsesWsRequest
  ): Promise<OpenAIResponsesWsSession | undefined> {
    if (request.signal?.aborted) return undefined;
    const generation = this.responsesWsGeneration;
    let authScope:
      | ['openai-byok', credentialScope: string]
      | ['factory', userId: string, organizationId: string | undefined];
    let webSocketUrl: string | undefined;
    if (request.directOpenAI) {
      authScope = ['openai-byok', request.directOpenAI.credentialScope];
    } else {
      const config = getRuntimeAuthConfig();
      if (config.airgapEnabled) {
        this.closeResponsesWsSession();
        return undefined;
      }
      const backendClient = new BackendClient();
      const [user, activeOrganizationId] = await Promise.all([
        getAuthedUser(config),
        getActiveOrganizationId(config),
        backendClient.resolvePremBaseHost(),
      ]);
      if (!user) {
        if (
          !request.signal?.aborted &&
          request.sessionId === this.currentSessionId &&
          generation === this.responsesWsGeneration
        ) {
          this.closeResponsesWsSession();
        }
        return undefined;
      }
      webSocketUrl = backendClient.resolveUrl({
        route: BackendRoute.OpenAIResponsesWebSocket,
        hostedBaseUrl: request.apiBaseUrl,
      });
      authScope = ['factory', user.userId, activeOrganizationId ?? user.orgId];
    }
    if (
      request.signal?.aborted ||
      request.sessionId !== this.currentSessionId
    ) {
      return undefined;
    }
    const scope = JSON.stringify([
      request.sessionId,
      request.apiBaseUrl,
      webSocketUrl,
      request.modelId,
      request.apiProvider,
      ...authScope,
    ]);
    if (generation !== this.responsesWsGeneration) {
      return this.responsesWs?.scope === scope
        ? this.responsesWs.transport
        : undefined;
    }
    if (this.responsesWs?.scope !== scope) {
      this.closeResponsesWsSession();
      this.responsesWs = {
        scope,
        transport: new OpenAIResponsesWsSession({ ...request, webSocketUrl }),
      };
    }
    return this.responsesWs.transport;
  }

  /**
   * Returns the in-memory output-style prompt frozen for the active session.
   * The snapshot is cleared whenever a session is activated.
   */
  public getOutputStyleSessionSnapshot():
    | OutputStyleSessionSnapshot
    | undefined {
    return this.outputStyleSessionSnapshot;
  }

  /** Freezes the output-style prompt bytes used by the active session. */
  public setOutputStyleSessionSnapshot(
    snapshot: OutputStyleSessionSnapshot
  ): void {
    this.outputStyleSessionSnapshot = snapshot;
  }

  /** Root directory containing project and legacy session transcripts. */
  public getSessionsRootDirectory(): string {
    return this.sessionsDir;
  }

  public getCurrentSessionCwd(): string | undefined {
    return this.currentSessionCwd;
  }

  public getCurrentSessionHostId(): string | undefined {
    return this.currentSessionHostId;
  }

  public getDecompMissionId(): string | undefined {
    if (this.currentDecompMissionId) {
      return this.currentDecompMissionId;
    }

    const missionTagMetadata = getMissionSessionTagMetadata(
      this.sessionSettings.tags
    );
    if (missionTagMetadata?.missionId) {
      this.currentDecompMissionId = missionTagMetadata.missionId;
      this.currentDecompSessionType = missionTagMetadata.role;
      return missionTagMetadata.missionId;
    }

    const summary = this.getSessionSummary();
    if (
      summary?.decompMissionId ||
      summary?.decompSessionType === DecompSessionType.Orchestrator
    ) {
      this.currentDecompMissionId = summary.decompMissionId ?? summary.id;
      if (summary.decompSessionType) {
        this.currentDecompSessionType = summary.decompSessionType;
      }
      return this.currentDecompMissionId;
    }

    return undefined;
  }

  /**
   * Sync push of the canonical mission id (state.json `mis_…`) from mission
   * code that already holds it (orchestrator run paths). Guarded by
   * baseSessionId so one session's mission id is never attributed to another
   * active session. Surfaced to telemetry via getActiveMissionStateId().
   */
  public setActiveMissionStateId(
    baseSessionId: string,
    missionId: string
  ): void {
    if (this.currentDecompMissionId === baseSessionId) {
      this.currentMissionStateId = missionId;
      this.currentMissionStateIdBaseSession = baseSessionId;
    }
  }

  /**
   * Resolve the canonical mission id from the mission state file for the
   * active mission session. Used by worker / resumed sessions that don't
   * otherwise hold it in memory. Async IO, so callers fire-and-forget; never
   * throws and never runs on the telemetry hot path.
   */
  public async refreshMissionStateId(): Promise<void> {
    const baseSessionId = this.currentDecompMissionId;
    if (!baseSessionId) {
      return;
    }
    try {
      const state = await getMissionFileService(baseSessionId).readState();
      if (this.currentDecompMissionId === baseSessionId && state?.missionId) {
        this.currentMissionStateId = state.missionId;
        this.currentMissionStateIdBaseSession = baseSessionId;
      }
    } catch {
      // Best effort: telemetry simply omits missionId until it resolves.
    }
  }

  /**
   * Side-effect-free read of the canonical mission id (state.json `mis_…`) for
   * the active mission session, used by the telemetry client to ambiently tag
   * every event. Runs on the hot path of every telemetry event, so it never
   * does IO; returns null until a push/refresh has resolved it for the
   * current session.
   */
  public getActiveMissionStateId(): string | null {
    if (
      this.currentDecompMissionId &&
      this.currentMissionStateIdBaseSession === this.currentDecompMissionId
    ) {
      return this.currentMissionStateId;
    }
    return null;
  }

  public getDecompSessionType(): DecompSessionType | undefined {
    if (this.currentDecompSessionType) {
      return this.currentDecompSessionType;
    }

    const decompSessionTypeFromTags = getDecompSessionTypeFromTags(
      this.sessionSettings.tags
    );
    if (decompSessionTypeFromTags) {
      this.currentDecompSessionType = decompSessionTypeFromTags;
      this.currentDecompMissionId = getMissionSessionTagMetadata(
        this.sessionSettings.tags
      )?.missionId;
      return decompSessionTypeFromTags;
    }

    const summary = this.getSessionSummary();
    if (summary?.decompSessionType) {
      this.currentDecompSessionType = summary.decompSessionType;
      this.currentDecompMissionId = summary.decompMissionId;
      return summary.decompSessionType;
    }

    return this.currentDecompSessionType;
  }

  public getCurrentSessionTags(): SessionTag[] | undefined {
    return this.sessionSettings.tags;
  }

  /**
   * The current session's Missions 2.0 identity, or undefined outside a
   * mission. Telemetry reads it on every event, so the parse is memoized on
   * the tags array, which every tag write replaces.
   */
  public getMissionV2Identity(): MissionV2SessionTagMetadata | undefined {
    if (!this.currentSessionId) return undefined;
    const tags = this.sessionSettings.tags;
    const cache = this.missionV2IdentityCache;
    if (cache && cache.tags === tags) return cache.identity;
    const identity = getMissionV2SessionTagMetadata(tags);
    this.missionV2IdentityCache = { tags, identity };
    return identity;
  }

  /**
   * When true, permission requests in this session are auto-rejected instead of
   * being forwarded to a user/approver. Set on create/load (default false =
   * forwarded) and used by the delegated-session permission gate: a subagent
   * forwards its prompts when this is false, otherwise it auto-rejects.
   */
  public autoRejectPermissionRequests(): boolean {
    return this.currentSessionAutoRejectPermissionRequests;
  }

  public setAutoRejectPermissionRequests(
    autoRejectPermissionRequests: boolean
  ): void {
    this.currentSessionAutoRejectPermissionRequests =
      autoRejectPermissionRequests;
  }

  public areBuiltinSkillsDisabled(): boolean {
    return (
      this.processDisableBuiltinSkills ||
      this.currentSessionDisableBuiltinSkills ||
      // Daemon (Hackbot HQ, factory-deviations row 233).
      this.sessionSettings.workstreamProfile === 'hackbot-hq'
    );
  }

  /**
   * Daemon (Hackbot ADR-0003): the skill names this session may use, or
   * undefined when it may use every skill.
   */
  public getAllowedSkills(): ReadonlySet<string> | undefined {
    const allowed = this.sessionSettings.allowedSkills;
    return allowed === undefined ? undefined : new Set(allowed);
  }

  /**
   * Daemon (Hackbot ADR-0003): this session's Droid Shield override, or
   * undefined when `general.enableDroidShield` decides.
   */
  public getDroidShieldEnabled(): boolean | undefined {
    return this.sessionSettings.droidShieldEnabled;
  }

  /** Daemon (Hackbot ADR-0003): this session's sandbox profile, if any. */
  public getSandboxProfile(): 'hackbot-airgap' | undefined {
    return this.sessionSettings.sandboxProfile;
  }

  /** Daemon (Hackbot ADR-0003): the airgap run's capability token, if any. */
  public getHbCapToken(): string | undefined {
    return this.sessionSettings.hbCapToken;
  }

  /** Daemon (Hackbot ADR-0011): the run's sandbox, as Hackbot set it. */
  public getHbSandbox(): SessionSettings['hbSandbox'] {
    return this.sessionSettings.hbSandbox;
  }

  /** Daemon (Hackbot v7): the session's own Stop hook, as Hackbot set it. */
  public getHbStopHook(): SessionSettings['hbStopHook'] {
    return this.sessionSettings.hbStopHook;
  }

  /** Daemon (Hackbot v8): the session's own PreCompact hook, as Hackbot set it. */
  public getHbPreCompactHook(): SessionSettings['hbPreCompactHook'] {
    return this.sessionSettings.hbPreCompactHook;
  }

  /** Daemon (Hackbot v8): optional per-session orchestrator compaction token limit. */
  public getOrchestratorCompactionTokenLimit(): number | undefined {
    return this.sessionSettings.orchestratorCompactionTokenLimit;
  }

  /** Daemon (Hackbot HQ): this session's workstream profile, if any. */
  public getWorkstreamProfile(): 'hackbot-hq' | undefined {
    return this.sessionSettings.workstreamProfile;
  }

  public setDisableBuiltinSkills(disableBuiltinSkills: boolean): void {
    this.currentSessionDisableBuiltinSkills = disableBuiltinSkills;
  }

  public setProcessDisableBuiltinSkills(disableBuiltinSkills: boolean): void {
    this.processDisableBuiltinSkills = disableBuiltinSkills;
  }

  public setCurrentSessionOrigin(origin: SessionOrigin | undefined): void {
    this.currentSessionOrigin = origin;
  }

  public getCurrentSessionOrigin(): SessionOrigin | undefined {
    return this.currentSessionOrigin;
  }

  /** Whether the current session is driven by an ACP client. */
  public isAcpSession(): boolean {
    return this.currentSessionOrigin === SessionOrigin.CliAcp;
  }

  /**
   * Maps the current CLI surface (set on load via the session origin) to a
   * structured source so a resumed session attributes to its surface
   * (TUI/desktop/ACP/web) instead of Unknown. Source is never persisted, so
   * every load re-derives it here.
   * Returns undefined for surfaces without a dedicated platform.
   */
  private surfaceSessionSource(sessionId: string): SessionSource | undefined {
    switch (this.currentSessionOrigin) {
      case SessionOrigin.CliTui:
        return { platform: SessionPlatform.Tui };
      case SessionOrigin.Desktop:
        return { platform: SessionPlatform.Desktop };
      case SessionOrigin.CliAcp:
        return { platform: SessionPlatform.Acp };
      case SessionOrigin.Web:
        // The web source schema requires delegationSessionId, but web sessions
        // have no external thread; the session's own id fills it. Backend
        // delegation lookups key on (platform, delegationSessionId) and never
        // query the web platform.
        return {
          platform: SessionPlatform.Web,
          delegationSessionId: sessionId,
        };
      default:
        return undefined;
    }
  }

  /**
   * Returns the current session's origin source, used to propagate origin
   * attribution to subagent spawns. Undefined for a fresh session that was
   * never delegated; resolves to the surface source or Unknown sentinel after
   * a load/resume.
   */
  public getSessionSource(): SessionSource | undefined {
    return this.currentSessionSource;
  }

  /**
   * Returns the current session's creation location, used to propagate origin
   * attribution to subagent spawns. Undefined for a fresh session that was
   * never delegated; resolves to SessionLocation.Unknown after a load/resume.
   */
  public getSessionLocation(): SessionLocation | undefined {
    return this.currentSessionLocation;
  }

  public getCallingSessionId(sessionId?: string): string | undefined {
    return this.getSessionSummary(sessionId)?.callingSessionId || undefined;
  }

  public getCallingToolUseId(sessionId?: string): string | undefined {
    return this.getSessionSummary(sessionId)?.callingToolUseId || undefined;
  }

  private migrateDeprecatedMissionMetadataToSessionTags(params: {
    sessionId: string;
    sessionPath: string;
    sessionMetadata: SessionSummaryEvent;
  }): void {
    const { sessionId, sessionPath, sessionMetadata } = params;
    const rawMissionTag = this.sessionSettings.tags?.find(
      (tag) => tag.name === MISSION_SESSION_TAG
    );
    const rawMissionTagRole = rawMissionTag?.metadata?.role;
    const hasLegacyMissionTagWithoutMissionId =
      rawMissionTag !== undefined &&
      typeof rawMissionTagRole === 'string' &&
      rawMissionTag.metadata?.missionId === undefined;
    const hasDeprecatedMissionMetadata =
      sessionMetadata.decompSessionType !== undefined ||
      sessionMetadata.decompMissionId !== undefined;

    if (!hasDeprecatedMissionMetadata && !hasLegacyMissionTagWithoutMissionId) {
      return;
    }

    const existingMissionTagMetadata = getMissionSessionTagMetadata(
      this.sessionSettings.tags
    );
    const decompSessionType =
      existingMissionTagMetadata?.role ??
      (rawMissionTagRole === DecompSessionType.Orchestrator ||
      rawMissionTagRole === DecompSessionType.Worker
        ? rawMissionTagRole
        : undefined) ??
      sessionMetadata.decompSessionType;
    const decompMissionId =
      existingMissionTagMetadata?.missionId ??
      sessionMetadata.decompMissionId ??
      (decompSessionType === DecompSessionType.Orchestrator
        ? sessionId
        : sessionMetadata.callingSessionId);

    if (!decompSessionType) {
      logWarn(
        '[Session] Unable to migrate deprecated mission metadata without a session type',
        { sessionId }
      );
      return;
    }
    if (!decompMissionId) {
      logWarn(
        '[Session] Unable to migrate deprecated mission metadata without a mission ID',
        { sessionId, type: decompSessionType }
      );
      return;
    }

    const needsTagBackfill =
      existingMissionTagMetadata?.role !== decompSessionType ||
      existingMissionTagMetadata?.missionId !== decompMissionId;

    if (needsTagBackfill) {
      this.sessionSettings.tags = upsertMissionSessionTag(
        this.sessionSettings.tags,
        {
          role: decompSessionType,
          missionId: decompMissionId,
        }
      );
      this.saveSessionSettings({ async: false, shouldSyncToCloud: true });
    }

    if (!hasDeprecatedMissionMetadata) {
      return;
    }

    this.clearDecompFieldsFromSessionSummary(sessionId, sessionPath);
  }

  private clearDecompFieldsFromSessionSummary(
    sessionId: string,
    sessionPath: string
  ): void {
    try {
      const rewritten = this.writeSessionSummaryLine({
        sessionPath,
        mutate: (summary) => {
          delete summary.decompSessionType;
          delete summary.decompMissionId;
          return summary;
        },
        preserveFileTimes: true,
      });
      if (!rewritten) return;
      const { summary, stats: sessionStats, messageCount } = rewritten;
      this.sessionDiscoveryIndex.noteSessionMutation({
        sessionId,
        sessionPath,
        sessionSummary: summary,
        messageCount,
        sessionStats,
      });
    } catch (error) {
      logWarn(
        '[Session] Failed to clear decomp metadata from session summary',
        { sessionId, cause: error }
      );
    }
  }

  /**
   * Upgrade the current session to an orchestrator session for Mission mode.
   * This preserves the existing conversation history while enabling Mission mode features.
   *
   * @throws {MetaError} If no active session exists
   */
  public async upgradeToOrchestratorSession(): Promise<void> {
    if (!this.currentSessionId) {
      throw new MetaError('No active session to upgrade to orchestrator');
    }

    // If already an orchestrator session, this is a no-op
    if (
      getMissionSessionTagMetadata(this.sessionSettings.tags)?.role ===
      DecompSessionType.Orchestrator
    ) {
      logInfo('[Session] Session is already an orchestrator session', {
        sessionId: this.currentSessionId,
      });
      return;
    }
    if (getActiveMigrationRecord(this.currentSessionId)) {
      throw new MetaError(MIGRATE_ACTIVE_MISSION_ENTRY_ERROR);
    }

    // Update in-memory state first so React re-renders (green highlight, system prompt)
    // happen immediately, without waiting for the daemon to be ready.
    const previousMissionId = this.currentDecompMissionId;
    this.currentDecompSessionType = DecompSessionType.Orchestrator;
    this.currentDecompMissionId = this.currentSessionId;

    const previousTags = this.sessionSettings.tags;
    this.sessionSettings.tags = upsertMissionSessionTag(previousTags, {
      role: DecompSessionType.Orchestrator,
      missionId: this.currentSessionId,
    });

    try {
      this.saveSessionSettings({
        async: false,
        shouldSyncToCloud: true,
        throwOnSyncError: true,
      });

      logInfo('[Session] Upgraded session to orchestrator', {
        sessionId: this.currentSessionId,
      });
    } catch (error) {
      // Revert in-memory state on failure so a stale missionId/type can't leak
      // into the ambient telemetry tag after a failed upgrade.
      this.currentDecompSessionType = undefined;
      this.currentDecompMissionId = previousMissionId;
      this.sessionSettings.tags = previousTags;
      throw error;
    }
  }

  /**
   * Writes the identity a bare `mission-v2` tag stands for into the tag.
   * Agents arrive with their full identity and pass through.
   */
  private withMissionV2Identity(
    tags: SessionTag[] | undefined,
    sessionId: string
  ): SessionTag[] | undefined {
    const identity = resolveMissionV2Identity(tags, sessionId);
    if (!identity || getMissionV2SessionTagMetadata(tags) !== undefined) {
      return tags;
    }
    return upsertMissionV2SessionTag(tags, { metadata: identity });
  }

  /** Records the Missions 2.0 session's shared context space in its tag. */
  public async setMissionV2SpaceId(
    sessionId: string,
    spaceId: string
  ): Promise<void> {
    await this.waitForPendingSessionSettingsWrites(sessionId);
    if (this.currentSessionId !== sessionId) {
      throw new MetaError(
        'The active session changed while recording the Mission space'
      );
    }
    if (!hasMissionV2SessionTag(this.sessionSettings.tags)) {
      throw new MetaError('The active session is not a Missions 2.0 session');
    }

    const previousTags = this.sessionSettings.tags;
    this.sessionSettings.tags = upsertMissionV2SessionTag(previousTags, {
      spaceId,
    });
    try {
      this.saveSessionSettings({
        async: false,
        shouldSyncToCloud: true,
        throwOnSyncError: true,
      });
    } catch (error) {
      this.sessionSettings.tags = previousTags;
      throw error;
    }
    // Without content sync, tags reach the backend record only through a
    // registration, and agents on other machines read the space from it.
    if (!this.isCurrentSessionCloudSyncEligible) {
      this.refreshSessionMetadata(sessionId);
    }
    this.emitSessionSettingsChanged();
  }

  /**
   * Downgrade the current session from an orchestrator session back to a normal session.
   * This preserves the existing conversation history while disabling Mission mode features.
   *
   * @throws {MetaError} If no active session exists
   */
  public async downgradeFromOrchestratorSession(): Promise<void> {
    if (!this.currentSessionId) {
      throw new MetaError('No active session to downgrade from orchestrator');
    }

    // If not an orchestrator session, this is a no-op
    if (this.currentDecompSessionType !== DecompSessionType.Orchestrator) {
      logInfo('[Session] Session is not an orchestrator session', {
        sessionId: this.currentSessionId,
      });
      return;
    }

    // Update in-memory state
    const previousType = this.currentDecompSessionType;
    const previousMissionId = this.currentDecompMissionId;
    const previousTags = this.sessionSettings.tags;
    this.currentDecompSessionType = undefined;
    this.currentDecompMissionId = undefined;

    this.sessionSettings.tags = removeMissionSessionTag(previousTags) ?? [];

    try {
      this.saveSessionSettings({
        async: false,
        shouldSyncToCloud: true,
        throwOnSyncError: true,
      });

      const sessionPath = this.getSessionMessagesPath(
        this.currentSessionId,
        this.currentSessionStorageDir
      );
      if (sessionPath && fs.existsSync(sessionPath)) {
        this.clearDecompFieldsFromSessionSummary(
          this.currentSessionId,
          sessionPath
        );
      }

      logInfo('[Session] Downgraded session from orchestrator', {
        sessionId: this.currentSessionId,
      });
    } catch (error) {
      // Revert in-memory state on failure
      this.currentDecompSessionType = previousType;
      this.currentDecompMissionId = previousMissionId;
      this.sessionSettings.tags = previousTags;
      throw error;
    }
  }

  /**
   * Check if the current session was resumed (loaded from disk) and clear the flag.
   * Used by useAgent to determine if fresh system info should be injected on the first message.
   * The flag is automatically cleared after being checked to ensure it only triggers once.
   */
  public checkAndClearWasSessionResumed(): boolean {
    const wasResumed = this.wasSessionResumed;
    this.wasSessionResumed = false;
    return wasResumed;
  }

  /**
   * Non-destructive read of `wasSessionResumed`. Use
   * {@link checkAndClearWasSessionResumed} when you need the one-shot semantics.
   */
  public isSessionResumed(): boolean {
    return this.wasSessionResumed;
  }

  /**
   * Whether the active session's in-memory history starts at a compaction
   * anchor rather than at the transcript's beginning. A compaction only ever
   * follows a completed turn, so a truncated history proves the user has
   * spoken even when none of the loaded messages is a visible user message.
   */
  public isHistoryTruncatedAtCompaction(): boolean {
    return this.historyTruncatedAtCompaction;
  }

  /** Peek without consuming so failed persistence can retry on a later request. */
  public hasPendingSpecModeReminder(): boolean {
    return this.pendingSpecModeReminder;
  }

  public hasPendingSpecModeExitReminder(): boolean {
    return this.pendingSpecModeExitReminder;
  }

  /** Consume only after the entry reminder has been persisted. */
  public checkAndClearPendingSpecModeReminder(): boolean {
    const pending = this.pendingSpecModeReminder;
    this.pendingSpecModeReminder = false;
    if (pending) this.specModeBeforePendingReminder = undefined;
    return pending;
  }

  /** Consume only after the manual-exit reminder has been persisted. */
  public checkAndClearPendingSpecModeExitReminder(): boolean {
    const pending = this.pendingSpecModeExitReminder;
    this.pendingSpecModeExitReminder = false;
    if (pending) this.specModeBeforePendingReminder = undefined;
    return pending;
  }

  /**
   * Mark that a full system info refresh is needed on the next LLM turn.
   * Used after changing model context or the working directory mid-session.
   */
  public markSystemInfoRefreshNeeded(): void {
    this.needsSystemInfoRefresh = true;
  }

  /**
   * Check whether a system info refresh was requested and clear the flag.
   */
  public checkAndClearSystemInfoRefreshNeeded(): boolean {
    const needsRefresh = this.needsSystemInfoRefresh;
    this.needsSystemInfoRefresh = false;
    return needsRefresh;
  }

  /**
   * Consume the pending SessionStart hook context.
   * Returns the context string and clears it so it's only injected once.
   * Used by AgentLoop when preparing the next user-submitted LLM turn.
   */
  public consumePendingSessionStartContext(): string | null {
    const context = this.pendingSessionStartContext;
    this.pendingSessionStartContext = null;
    return context;
  }

  /**
   * Get the transcript path for the current session.
   * Returns the path to the .jsonl file containing the session messages.
   */
  public getSessionTranscriptPath(sessionId?: string): string | null {
    const targetSessionId = sessionId ?? this.currentSessionId;
    if (!targetSessionId) {
      return null;
    }
    if (sessionId && sessionId !== this.currentSessionId) {
      return this.findSessionFile({
        sessionId,
        searchAllProjects: true,
      });
    }
    return this.getSessionMessagesPath(
      targetSessionId,
      this.currentSessionStorageDir
    );
  }

  /** Atomically append idempotent terminal outcomes for exact turns. */
  public async appendAgentTurnOutcomes(params: {
    outcomes: Iterable<AgentTurnOutcomeEvent>;
    sessionId?: string;
  }): Promise<void> {
    if (this.transcriptFrozen) {
      return;
    }
    const sessionPath = this.resolveSessionEventPath(params.sessionId);
    if (!sessionPath) {
      throw new MetaError('Cannot record completion without an active session');
    }
    const sessionId = params.sessionId ?? this.currentSessionId;
    const turn = this.onboardingTurn;
    const outcomes = [...params.outcomes];
    await appendAgentTurnOutcomesToTranscript({
      sessionPath,
      outcomes,
    });
    if (!turn || turn !== this.onboardingTurn || turn.sessionId !== sessionId)
      return;
    const completion = outcomes.find(
      (outcome) => outcome.turnId === turn.messageId
    );
    if (!completion) return;
    this.onboardingTurn = undefined;
    if (turn.responseRecorded) return;
    // Only an explicit durable completion closes a missing-text turn.
    // Unobserved process loss and resume-only output remain unknown.
    Metrics.addToCounter(
      Metric.ONBOARDING_TURN_OBSERVATION_V1,
      1,
      {
        action: 'response-ended',
        outcome: getOnboardingResponseEndOutcome(completion.reason),
        reason: completion.reason,
        source: turn.source ?? 'unknown',
        sessionId: turn.sessionId,
        messageId: turn.messageId,
      },
      { skipDiskLogging: true }
    );
  }

  /** Read the exact durable terminal outcome for one agent turn. */
  public async readAgentTurnOutcome(params: {
    turnId: string;
    sessionId?: string;
  }): Promise<AgentTurnOutcomeEvent | null> {
    const sessionPath = this.resolveSessionEventPath(params.sessionId);
    return sessionPath
      ? await readAgentTurnOutcomeFromTranscript({
          sessionPath,
          turnId: params.turnId,
        })
      : null;
  }

  /** Whether the session transcript durably records this turn as completed. */
  public async hasAgentTurnOutcome(params: {
    turnId: string;
    sessionId?: string;
  }): Promise<boolean> {
    const sessionPath = this.resolveSessionEventPath(params.sessionId);
    return sessionPath
      ? (await readAgentTurnOutcomeFromTranscript({
          sessionPath,
          turnId: params.turnId,
        })) !== null
      : false;
  }

  /** {@link hasAgentTurnOutcome} without yielding to the event loop. */
  public hasAgentTurnOutcomeSync(params: {
    turnId: string;
    sessionId?: string;
  }): boolean {
    const sessionPath = this.resolveSessionEventPath(params.sessionId);
    return sessionPath
      ? hasAgentTurnOutcomeInTranscriptSync({
          sessionPath,
          turnId: params.turnId,
        })
      : false;
  }

  /**
   * Get the settings file path for the current session.
   * Returns null if no session is active.
   */
  public getCurrentSessionSettingsPath(): string | null {
    if (!this.currentSessionId) {
      return null;
    }
    return this.getSessionSettingsPath(
      this.currentSessionId,
      this.currentSessionStorageDir
    );
  }

  /**
   * ISO timestamp the CURRENT session was archived at, or undefined when it is
   * not archived. Kept in sync by session load and by
   * {@link archiveSession}/{@link unarchiveSession} when they target the
   * current session.
   */
  public getCurrentSessionArchivedAt(): string | undefined {
    return this.sessionSettings.archivedAt;
  }

  /**
   * Get the ID of the last message in the current session.
   * Used for determining parent relationships before appending new messages.
   */
  public getParentMessageId(): string | null {
    return this.lastMessageId;
  }

  /**
   * Checks if a session has any messages (synchronous check).
   * Used to determine if resume command should be shown on exit.
   */
  public sessionHasMessages(sessionId: string): boolean {
    // Try to find the session across all directories (including other projects)
    const sessionPath = this.findSessionFile({
      sessionId,
      searchAllProjects: true,
    });
    if (!sessionPath || !fs.existsSync(sessionPath)) {
      return false;
    }

    try {
      const content = fs.readFileSync(sessionPath, 'utf-8');
      const lines = content.trim().split('\n');
      // More than just the session_start event (first line)
      return lines.length > 1;
    } catch {
      return false;
    }
  }

  /**
   * Returns the parent session id for the given session (or current session), if present.
   */
  public getParentSessionId(sessionId?: string): string | null {
    const id = sessionId ?? this.currentSessionId;
    if (!id) return null;

    // Find the session file if sessionId is provided, otherwise use current session path
    const sessionPath = sessionId
      ? this.findSessionFile({ sessionId })
      : this.getSessionMessagesPath(
          this.currentSessionId!,
          this.currentSessionStorageDir
        );
    if (!sessionPath || !fs.existsSync(sessionPath)) return null;
    try {
      const firstLine = readFirstTranscriptRecordSync(sessionPath);
      if (!firstLine) return null;
      const summary = JSON.parse(firstLine) as SessionSummaryEvent;
      if (summary.type !== 'session_start') return null;
      return summary.parent ?? null;
    } catch {
      return null;
    }
  }

  public getSessionTitle(sessionId?: string): string | null {
    if (
      this.isViewingRemoteSession() &&
      (sessionId === undefined || sessionId === this.remoteSessionView?.id)
    ) {
      return this.remoteSessionView?.title || null;
    }
    return this.getSessionSummary(sessionId)?.title ?? null;
  }

  /**
   * The folder loading a saved session enters, found with the loader's own
   * header read so both agree on which summary row counts. Undefined when
   * this machine has no transcript for it (loading then fails too) or its
   * summary names no folder (loading then stays in the current folder).
   * Rejects like the loader when the transcript has no session_start.
   */
  public async getSessionWorkingDirectory(
    sessionId: string
  ): Promise<string | undefined> {
    const sessionPath = this.findSessionFile({
      sessionId,
      searchAllProjects: true,
    });
    if (!sessionPath) return undefined;
    const { sessionMetadata } = await readSessionStart(sessionPath);
    return getSessionSummaryRuntimeCwd(sessionMetadata);
  }

  private getSessionSummary(sessionId?: string): SessionSummaryEvent | null {
    const id = sessionId ?? this.currentSessionId;
    if (!id) return null;

    const sessionPath = sessionId
      ? this.findSessionFile({ sessionId, searchAllProjects: true })
      : this.getSessionMessagesPath(
          this.currentSessionId!,
          this.currentSessionStorageDir
        );
    return sessionPath ? readSessionSummaryAt(sessionPath) : null;
  }

  /**
   * Update the last-used working directory stored in the session summary.
   * This allows resume flows to restore the latest runtime cwd without moving
   * the session transcript to a different storage directory.
   */
  public updateSessionLastCwd(newCwd: string): void {
    if (!this.currentSessionId) {
      return;
    }

    const sessionPath = this.getSessionMessagesPath(
      this.currentSessionId,
      this.currentSessionStorageDir
    );
    if (!sessionPath || !fs.existsSync(sessionPath)) {
      return;
    }

    try {
      const rewritten = this.writeSessionSummaryLine({
        sessionPath,
        mutate: (summary) => {
          const nextLastCwd = newCwd === summary.cwd ? undefined : newCwd;
          if (summary.lastCwd === nextLastCwd) {
            this.currentSessionCwd = newCwd;
            return undefined;
          }
          if (nextLastCwd === undefined) {
            delete summary.lastCwd;
          } else {
            summary.lastCwd = nextLastCwd;
          }
          return summary;
        },
        preserveFileTimes: true,
      });
      if (!rewritten) return;
      this.currentSessionCwd = newCwd;
      const { summary, stats: sessionStats, messageCount } = rewritten;
      this.sessionDiscoveryIndex.noteSessionMutation({
        sessionId: this.currentSessionId,
        sessionPath,
        sessionSummary: summary,
        messageCount,
        sessionStats,
      });
    } catch (error) {
      logException(error, 'Failed to update session lastCwd');
    }
  }

  /**
   * CLI metadata policy for the shared locked summary writer.
   */
  private writeSessionSummaryLine(params: {
    sessionPath: string;
    mutate: Parameters<typeof rewriteSessionSummaryLine>[1];
    preserveFileTimes?: boolean;
  }): ReturnType<typeof rewriteSessionSummaryLine> {
    return rewriteSessionSummaryLine(params.sessionPath, params.mutate, {
      readStats: (sessionPath) => this.getSessionFileStats(sessionPath),
      afterWrite: (_summary, originalStats) => {
        setSecureFilePermissionsSync(params.sessionPath);
        if (params.preserveFileTimes) {
          this.restoreSessionFileTimes(params.sessionPath, originalStats);
        }
      },
    });
  }

  private getSessionFileStats(sessionPath: string): fs.Stats | undefined {
    try {
      return fs.statSync(sessionPath);
    } catch {
      return undefined;
    }
  }

  private restoreSessionFileTimes(
    sessionPath: string,
    stats: fs.Stats | undefined
  ): void {
    if (!stats) {
      return;
    }
    try {
      fs.utimesSync(sessionPath, stats.atime, stats.mtime);
    } catch {
      // The metadata update already succeeded; avoid failing the caller if
      // restoring timestamps is unsupported on this filesystem.
    }
  }

  public isSessionTitleManuallySet(sessionId?: string): boolean {
    const summary = this.getSessionSummary(sessionId);
    return summary?.isSessionTitleManuallySet === true;
  }

  public getSessionTitleAutoStage(
    sessionId?: string
  ): SessionTitleAutoStage | null {
    const summary = this.getSessionSummary(sessionId);
    return summary?.sessionTitleAutoStage ?? null;
  }

  /**
   * Writes a session title. Returns whether the title was actually written:
   * automatic writes yield to a manual rename and to an already-completed
   * automatic stage, so callers must not report a title this method declined.
   */
  public async updateSessionTitle(
    sessionId: string,
    title: string,
    options?: { manual?: boolean; stage?: SessionTitleAutoStage }
  ): Promise<boolean> {
    const isManual = options?.manual === true;
    const stage = options?.stage;
    const sanitizedTitle = sanitizeSessionTitle(title);

    try {
      const sessionPath = this.resolveSessionEventPath(sessionId);
      if (!sessionPath || !fs.existsSync(sessionPath)) {
        logWarn(
          '[Session] Cannot update session title: session file not found',
          {
            sessionId,
          }
        );
        return false;
      }

      const rewritten = this.writeSessionSummaryLine({
        sessionPath,
        preserveFileTimes: isManual,
        mutate: (sessionSummary) => {
          if (!isManual && sessionSummary.isSessionTitleManuallySet === true) {
            return undefined;
          }

          const existingStage = sessionSummary.sessionTitleAutoStage;
          // A stage-less automatic write is the first-message text fallback: a
          // placeholder that only stands in until an LLM title lands. Once any
          // automatic stage has been recorded, that placeholder must never
          // replace the title the stage produced (a turn misread as the
          // session's first would otherwise retitle the session with its text).
          if (!isManual && stage === undefined && existingStage) {
            return undefined;
          }
          if (!isManual && stage === SessionTitleAutoStage.FirstMessage) {
            if (existingStage === SessionTitleAutoStage.FirstFileEdit) {
              return undefined;
            }
            const existingTitle = sessionSummary.title?.trim() ?? '';
            const hasGeneratedTitle =
              existingTitle.length > 0 &&
              !isSessionPlaceholderTitle(existingTitle);
            if (
              existingStage === SessionTitleAutoStage.FirstMessage &&
              hasGeneratedTitle
            ) {
              return undefined;
            }
          }
          if (!isManual && stage === 'first_file_edit') {
            if (existingStage === 'first_file_edit') {
              return undefined;
            }
          }

          sessionSummary.title = sanitizedTitle;
          delete (
            sessionSummary as SessionSummaryEvent & { sessionTitle?: unknown }
          ).sessionTitle;
          sessionSummary.isSessionTitleManuallySet = isManual;
          if (stage) {
            sessionSummary.sessionTitleAutoStage = stage;
          }

          return sessionSummary;
        },
      });
      if (!rewritten) return false;
      const {
        summary: sessionSummary,
        stats: sessionStats,
        messageCount,
      } = rewritten;

      this.sessionDiscoveryIndex.noteSessionMutation({
        sessionId,
        sessionPath,
        sessionSummary,
        messageCount,
        sessionStats,
      });

      // Only mirror the rename to the terminal tab when the renamed session
      // is the active one. Renaming a different session (e.g. from the session
      // list) must not steal the active tab title.
      if (this.currentSessionId === sessionId) {
        setTerminalTabTitle(sanitizedTitle);
      }

      const cloudTitleSync = this.syncSessionTitleToCloud({
        sessionId,
        sessionPath,
        title: sanitizedTitle,
        isManuallySet: isManual,
      });
      // Automatic titles coalesce with other cloud writes for up to a
      // second; callers announce the new title once this returns, so only a
      // manual rename (sent expedited) waits for its cloud write.
      if (isManual) {
        await cloudTitleSync;
      } else {
        void cloudTitleSync.catch((error: unknown) => {
          logException(error, 'Failed to sync session title to cloud');
        });
      }
      if (
        (this.currentSessionId !== sessionId ||
          !this.isViewingRemoteSession()) &&
        getSettingsService().isSessionTitleInMetadataAllowed()
      ) {
        this.refreshSessionMetadata(sessionId);
      }
      return true;
    } catch (error) {
      logException(error, 'Failed to update session title during rename');
      return false;
    }
  }

  /**
   * The backend may hold only the metadata registered while cloud sync was
   * off, so a write that finds that record recreates the session from what
   * the transcript recorded. A transcript of another organization, admitted
   * while sync is off, is never uploaded under the active one.
   */
  private recreateSessionIfMissing({
    sessionId,
    sessionMetadata,
    orgVisibility,
    sessionSource,
    tags,
  }: {
    sessionId: string;
    sessionMetadata: SessionSummaryEvent;
    orgVisibility: Awaited<ReturnType<typeof resolveActiveOrgVisibility>>;
    sessionSource: SessionSource | undefined;
    tags: SessionTag[] | undefined;
  }): void {
    if (
      !isSessionVisibleForActiveOrg({
        sessionOrganizationId: sessionMetadata.organizationId,
        activeOrganizationId: orgVisibility.activeOrganizationId,
        airgapEnabled: orgVisibility.airgapEnabled,
      })
    ) {
      return;
    }
    const { createOnSync, isCreateOnSyncHosted } = this.createOnSync({
      sessionId,
      title: sessionMetadata.title,
      machineConnectionType:
        getEnv().extras.machineType === MachineType.Computer
          ? MachineConnectionType.Computer
          : MachineConnectionType.TUI,
      parentSessionId: sessionMetadata.parent || undefined,
      callingSessionId: sessionMetadata.callingSessionId || undefined,
      callingToolUseId: sessionMetadata.callingToolUseId || undefined,
      hostId: sessionMetadata.hostId,
      sessionSource,
      tags,
      ...(sessionMetadata.privacyLevel === SessionPrivacyLevel.Organization
        ? { privacyLevel: SessionPrivacyLevel.Organization }
        : {}),
      cwd: getSessionSummaryRuntimeCwd(sessionMetadata),
    });
    getCloudSyncService().recreateIfMissing(
      sessionId,
      createOnSync,
      isCreateOnSyncHosted
    );
  }

  /**
   * Sends a manual title that the daemon already wrote to the session file
   * to Cloud Sync, as `updateSessionTitle` does for its own renames. A
   * session whose content is not synced has its metadata record refreshed
   * instead, which carries the title only where the organization allows it.
   */
  public async syncManualSessionTitleToCloud(
    sessionId: string,
    title: string
  ): Promise<void> {
    const sessionPath = this.resolveSessionEventPath(sessionId);
    if (!sessionPath) {
      logWarn(
        '[Session] Cannot sync renamed session title: session file not found',
        { sessionId }
      );
      return;
    }
    // An inactive session never loaded by this process has no recreate yet,
    // so a title write would not land on a record registered while sync was
    // off.
    const summary =
      sessionId !== this.currentSessionId &&
      this.isSessionCloudSyncEligible(sessionId, sessionPath)
        ? this.getSessionSummary(sessionId)
        : null;
    if (summary) {
      this.recreateSessionIfMissing({
        sessionId,
        sessionMetadata: summary,
        orgVisibility: await resolveActiveOrgVisibility(getRuntimeAuthConfig()),
        sessionSource: this.surfaceSessionSource(sessionId),
        tags: this.readSavedSessionTags(sessionId, sessionPath),
      });
    }
    await this.syncSessionTitleToCloud({
      sessionId,
      sessionPath,
      title,
      isManuallySet: true,
    });
    if (sessionId !== this.currentSessionId || !this.isViewingRemoteSession()) {
      this.refreshSessionMetadata(sessionId);
    }
  }

  private syncSessionTitleToCloud({
    sessionId,
    sessionPath,
    title,
    isManuallySet,
  }: {
    sessionId: string;
    sessionPath: string;
    title: string;
    isManuallySet: boolean;
  }): Promise<void> {
    if (!this.isSessionCloudSyncEligible(sessionId, sessionPath)) {
      return Promise.resolve();
    }

    return getCloudSyncService().syncSessionTitle(
      sessionId,
      sanitizeSessionTitle(title),
      {
        consent: this.getCloudSyncConsent(),
        ...(isManuallySet ? { isManuallySet: true } : {}),
      }
    );
  }

  /**
   * Mirrors an archive-state change the daemon wrote to a session's settings
   * file. The current session's in-memory copy must follow, or its next save
   * would write the old archive state back.
   */
  public noteSessionArchiveState(
    sessionId: string,
    archivedAt: string | undefined
  ): void {
    if (this.currentSessionId === sessionId) {
      if (archivedAt) {
        this.sessionSettings.archivedAt = archivedAt;
      } else {
        delete this.sessionSettings.archivedAt;
      }
    }
    const sessionPath = this.findSessionFile({
      sessionId,
      searchAllProjects: true,
    });
    if (sessionPath) {
      this.sessionDiscoveryIndex.noteSessionSettingsMutation({
        sessionId,
        sessionPath,
      });
    }
  }

  private getSessionMessagesPath(
    sessionId: string,
    directory = this.sessionsDir
  ): string {
    if (this.isCurrentSessionStillInBtwDir(sessionId)) {
      return path.join(this.getBtwSessionsDirectory(), `${sessionId}.jsonl`);
    }
    return path.join(directory, `${sessionId}.jsonl`);
  }

  private resolveSessionEventPath(sessionId?: string): string | null {
    const id = sessionId ?? this.currentSessionId;
    if (!id) {
      return null;
    }
    const sessionPath =
      id === this.currentSessionId
        ? this.getSessionMessagesPath(id, this.currentSessionStorageDir)
        : this.findSessionFile({ sessionId: id, searchAllProjects: true });
    return sessionPath;
  }

  private getSessionSettingsPath(
    sessionId: string,
    directory = this.sessionsDir
  ): string {
    if (this.isCurrentSessionStillInBtwDir(sessionId)) {
      return path.join(
        this.getBtwSessionsDirectory(),
        `${sessionId}.settings.json`
      );
    }
    return path.join(directory, `${sessionId}.settings.json`);
  }

  // The daemon promotes a btw fork by renaming its JSONL/settings out of
  // sessions/btw/ into the project directory while this exec subprocess
  // is still running with `currentSessionInBtwDir = true`. If we trusted
  // the in-memory flag blindly, subsequent appends would re-create a
  // corrupted btw/<id>.jsonl (no session_start header), which then breaks
  // fork/load on the promoted session. Detect the disappearance and
  // clear the flag so writes flow back to the project directory.
  private isCurrentSessionStillInBtwDir(sessionId: string): boolean {
    if (!this.currentSessionInBtwDir || sessionId !== this.currentSessionId) {
      return false;
    }
    const btwPath = path.join(
      this.getBtwSessionsDirectory(),
      `${sessionId}.jsonl`
    );
    if (fs.existsSync(btwPath)) {
      return true;
    }
    this.currentSessionInBtwDir = false;
    return false;
  }

  private emitSessionSettingsChanged(): void {
    if (this.currentSessionId) {
      getRemoteDelegationService().configureSession(
        this.currentSessionId,
        this.sessionSettings
      );
    }
    agentEventBus.emit(AgentEvent.SettingsUpdated, {
      settings: {
        ...(this.sessionSettings.model !== undefined && {
          modelId: this.sessionSettings.model,
        }),
        ...(this.sessionSettings.reasoningEffort !== undefined && {
          reasoningEffort: this.sessionSettings.reasoningEffort,
        }),
        ...(this.sessionSettings.autonomyMode !== undefined && {
          autonomyMode: this.sessionSettings.autonomyMode,
        }),
        ...(this.sessionSettings.interactionMode !== undefined && {
          interactionMode: this.sessionSettings.interactionMode,
        }),
        ...(this.sessionSettings.autonomyLevel !== undefined && {
          autonomyLevel: this.sessionSettings.autonomyLevel,
        }),
        ...(this.sessionSettings.specModeModel !== undefined && {
          specModeModelId: this.sessionSettings.specModeModel,
        }),
        ...(this.sessionSettings.specModeReasoningEffort !== undefined && {
          specModeReasoningEffort: this.sessionSettings.specModeReasoningEffort,
        }),
        ...(this.sessionSettings.compactionThresholdCheckEnabled !==
          undefined && {
          compactionThresholdCheckEnabled:
            this.sessionSettings.compactionThresholdCheckEnabled,
        }),
        ...(this.sessionSettings.tags !== undefined && {
          tags: this.sessionSettings.tags,
        }),
      },
      sessionId: this.currentSessionId ?? '',
    });
  }

  /**
   * Record that the current session's worktree checkout was removed (the
   * `droid exec --worktree` at-exit cleanup), so the session keeps resolving
   * to its parent project instead of a directory that no longer exists.
   * Mirrors the daemon's teardown bookkeeping.
   */
  public markCurrentSessionWorktreeRemoved(): void {
    if (!this.currentSessionId || !this.sessionSettings.worktree) {
      return;
    }
    this.sessionSettings.worktree = {
      ...this.sessionSettings.worktree,
      removedAt: new Date().toISOString(),
    };
    this.saveSessionSettings({ async: false, shouldSyncToCloud: false });
  }

  private saveSessionSettings(params: {
    async: boolean;
    shouldSyncToCloud: boolean;
    throwOnSyncError?: boolean;
  }): void {
    const sessionId = this.currentSessionId;
    if (!sessionId || this.isViewingRemoteSession()) {
      return;
    }

    const sessionSettingsPath = this.getSessionSettingsPath(
      sessionId,
      this.currentSessionStorageDir
    );
    const onDiskSettings = readSessionSettings(sessionSettingsPath);
    if (onDiskSettings) {
      this.applyPersistedSessionSettings(sessionId, onDiskSettings);
    }
    const inMemorySettings: SessionSettings = {
      ...this.sessionSettings,
      childInclusiveTokenUsageBySessionId: this.sessionSettings
        .childInclusiveTokenUsageBySessionId
        ? { ...this.sessionSettings.childInclusiveTokenUsageBySessionId }
        : undefined,
    };
    const reconcile = (latestOnDiskSettings: SessionSettings) =>
      reconcileSessionSettingsForSave(
        this.currentSessionId === sessionId
          ? this.sessionSettings
          : inMemorySettings,
        latestOnDiskSettings
      );
    const shouldSyncToCloud =
      this.isCurrentSessionCloudSyncEligible && params.shouldSyncToCloud;
    // Read before any await: by the time an async write lands, the current
    // session (and with it the consent source) may be a different one.
    const consent = this.getCloudSyncConsent();

    if (params.async) {
      const previousWrite = this.pendingSessionSettingsWrites.get(sessionId);
      const persist = () =>
        mutateSessionSettingsAtomic(sessionSettingsPath, reconcile, {
          replaceUnreadable: true,
        });
      const write = (previousWrite ? previousWrite.then(persist) : persist())
        .then((persistedSettings) => {
          const previousUsage = getInclusiveTokenUsageState(
            this.sessionSettings
          );
          const settings = this.applyPersistedSessionSettings(
            sessionId,
            persistedSettings
          );
          if (
            shouldSyncToCloud &&
            previousUsage !== getInclusiveTokenUsageState(settings)
          ) {
            void getCloudSyncService().syncSessionSettings(
              sessionId,
              settings,
              { consent }
            );
          }
        })
        .catch((err: unknown) => {
          logError('[Session] Failed to save session settings (async write)', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      this.pendingSessionSettingsWrites.set(sessionId, write);
      void write.finally(() => {
        if (this.pendingSessionSettingsWrites.get(sessionId) === write) {
          this.pendingSessionSettingsWrites.delete(sessionId);
        }
      });
      if (shouldSyncToCloud) {
        void getCloudSyncService().syncSessionSettings(
          sessionId,
          this.sessionSettings,
          { consent }
        );
      }
      return;
    }

    try {
      const persistedSettings = mutateSessionSettingsAtomicSync(
        sessionSettingsPath,
        reconcile,
        { replaceUnreadable: true }
      );
      const settings = this.applyPersistedSessionSettings(
        sessionId,
        persistedSettings
      );
      if (shouldSyncToCloud) {
        void getCloudSyncService().syncSessionSettings(sessionId, settings, {
          consent,
        });
      }
    } catch (err) {
      logError('[Session] Failed to save session settings (sync write)', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (params.throwOnSyncError) {
        throw err;
      }
    }
  }

  private async waitForPendingSessionSettingsWrites(
    sessionId: string
  ): Promise<void> {
    while (true) {
      const pendingWrite = this.pendingSessionSettingsWrites.get(sessionId);
      if (!pendingWrite) {
        return;
      }
      await pendingWrite;
    }
  }

  private applyPersistedSessionSettings(
    sessionId: string,
    persistedSettings: SessionSettings
  ): SessionSettings {
    if (this.currentSessionId !== sessionId) {
      return persistedSettings;
    }

    const previousUsage = getInclusiveTokenUsageState(this.sessionSettings);
    this.sessionSettings = reconcileSessionSettingsForSave(
      this.sessionSettings,
      persistedSettings
    );
    if (previousUsage !== getInclusiveTokenUsageState(this.sessionSettings)) {
      this.scheduleSessionTokenUsageEmit({ isTokenStreaming: false });
    }
    return this.sessionSettings;
  }

  /**
   * Registers a callback run once per session as it ends, alongside and
   * regardless of user SessionEnd hooks. Lets features that SessionService
   * cannot import (they depend on it) react to session end. Session end waits
   * for listeners so their work finishes before the process exits or the agent
   * scope is disposed (except when a client clears its session and keeps
   * running), so each listener must settle within
   * {@link SESSION_END_LISTENER_TIMEOUT_MS}.
   */
  public addSessionEndListener(listener: SessionEndListener): void {
    this.sessionEndListeners.add(listener);
  }

  private async notifySessionEndListeners(): Promise<void> {
    if (this.sessionEndListenersNotified) return;
    const sessionId = this.currentSessionId;
    if (!sessionId) return;
    this.sessionEndListenersNotified = true;
    const transcriptPath = this.getSessionMessagesPath(
      sessionId,
      this.currentSessionStorageDir
    );
    await Promise.all(
      Array.from(this.sessionEndListeners, async (listener) => {
        try {
          await listener({ sessionId, transcriptPath });
        } catch (error) {
          logException(error, '[Session] SessionEnd listener failed');
        }
      })
    );
  }

  async executeSessionEndHooks(params: {
    reason: SessionEndReason;
    owner: SessionEndOwner;
  }): Promise<void> {
    const processOwner: SessionEndOwner =
      getDroidRuntimeService().isAgentProcess() ? 'agent' : 'client';
    if (params.owner !== processOwner || this.isViewingRemoteSession()) {
      return;
    }
    this.closeResponsesWsSession();
    // All three start together so their waits overlap, and so the hooks hold
    // the exit from the moment it starts rather than after a lease round trip.
    const listenersSettled = this.notifySessionEndListeners();
    const hooksRun = this.runSessionEndHooks(params.reason);
    // A client clearing its session (/new) keeps running, so listener work can
    // finish in the background instead of delaying the next session.
    const processOutlivesSession =
      params.owner === 'client' && params.reason === 'clear';
    try {
      await Promise.all([this.releasePromptCacheKeyLease(), hooksRun]);
    } finally {
      if (!processOutlivesSession) await listenersSettled;
    }
  }

  private async runSessionEndHooks(reason: SessionEndReason): Promise<void> {
    if (this.sessionEndHooksExecuted) {
      return;
    }
    if (
      !getHookService().hasMatchingHooks({
        eventName: HookEventName.SessionEnd,
      })
    ) {
      return;
    }
    this.sessionEndHooksExecuted = true;
    // The user asked for these to run when the session ends, so even an exit
    // on schedule waits for them; each hook command bounds itself.
    const run = this.runSessionEndHookCommands(reason);
    getShutdownCoordinator().deferExit(run);
    await run;
  }

  private async runSessionEndHookCommands(
    reason: SessionEndReason
  ): Promise<void> {
    try {
      const sessionId = this.currentSessionId;
      if (!sessionId) {
        return; // No active session to end
      }

      // Calculate session duration
      const sessionPath = this.getSessionMessagesPath(
        sessionId,
        this.currentSessionStorageDir
      );
      if (!fs.existsSync(sessionPath)) {
        return; // Session file doesn't exist
      }

      const sessionStats = fs.statSync(sessionPath);
      const sessionStartTime = sessionStats.birthtimeMs;
      const sessionDurationMs = Date.now() - sessionStartTime;

      // Count messages in the session
      let messageCount = 0;
      try {
        const fileContent = fs.readFileSync(sessionPath, 'utf-8');
        const lines = fileContent.split('\n').filter((line) => line.trim());
        // Count message events (skip session_start and compaction_state events)
        messageCount = lines.filter((line) => {
          try {
            const event = JSON.parse(line);
            return event.type === 'message';
          } catch {
            return false;
          }
        }).length;
      } catch (error) {
        logException(
          error,
          '[Session] Failed to count messages for SessionEnd hook'
        );
      }

      const hookResults = await executeHooksWithDisplay(
        HookEventName.SessionEnd,
        {
          ...this.buildSessionHookInput({
            eventName: HookEventName.SessionEnd,
            sessionId,
          }),
          reason,
          session_duration_ms: sessionDurationMs,
          message_count: messageCount,
        },
        undefined,
        { sessionId }
      );

      // Log any hook failures
      for (const result of hookResults) {
        if (result.exitCode !== 0) {
          logWarn('[Session] SessionEnd hook failed', {
            exitCode: result.exitCode,
            stderr: result.stderr,
          });
        }
      }
    } catch (error) {
      // Log but don't fail - hooks should never break session termination
      logException(error, '[Session] Error executing SessionEnd hooks');
    }
  }

  private buildSessionHookInput(params: {
    eventName: HookEventName.SessionStart | HookEventName.SessionEnd;
    sessionId?: string;
  }): HookInput {
    const { eventName } = params;
    const sessionId = params.sessionId ?? 'unknown';
    return {
      session_id: sessionId,
      transcript_path: params.sessionId
        ? this.getSessionMessagesPath(
            params.sessionId,
            this.currentSessionStorageDir
          )
        : '',
      cwd: getAgentWorkingDirectory(),
      permission_mode: convertAutonomyModeToPermissionMode(
        this.getCurrentAutonomyMode()
      ),
      hook_event_name: eventName,
      message_id:
        eventName === HookEventName.SessionEnd
          ? (this.lastMessageId ?? undefined)
          : undefined,
    };
  }

  /**
   * Execute SessionStart hooks with environment variable support
   */
  private async executeSessionStartHooks(
    source: SessionStartSource,
    previousSessionId?: string,
    callingSessionId?: string
  ): Promise<void> {
    if (!getDroidRuntimeService().isAgentProcess()) {
      return;
    }
    await this.cancelSessionStartHookExecutions();
    const sessionIdAtLaunch = this.currentSessionId;
    const isCurrentDirectory =
      getAgentRuntimeScope()?.captureWorkingDirectoryGeneration();

    try {
      // Create temporary file for environment variables
      const tempDir = path.join(
        getFactoryHome(),
        getFactoryDirName(),
        'temp',
        'env'
      );
      if (!fs.existsSync(tempDir)) {
        fs.mkdirSync(tempDir, { recursive: true });
      }
      const envFilePath = path.join(
        tempDir,
        `droid-env-${this.currentSessionId}-${randomUUID()}.sh`
      );

      const sessionId = this.currentSessionId ?? 'unknown';
      const abortController = new AbortController();
      const execution = {
        abortController,
        settled: Promise.resolve(),
      };
      const isCurrent = () =>
        !abortController.signal.aborted &&
        !this.disposed &&
        this.currentSessionId === sessionIdAtLaunch &&
        (isCurrentDirectory?.() ?? true);
      const hooksPromise = executeHooksWithDisplay(
        HookEventName.SessionStart,
        {
          ...this.buildSessionHookInput({
            eventName: HookEventName.SessionStart,
            sessionId: this.currentSessionId ?? undefined,
          }),
          source,
          previous_session_id: previousSessionId,
          calling_session_id: callingSessionId,
          message_id:
            source === 'startup'
              ? undefined
              : (this.lastMessageId ?? undefined),
          CLAUDE_ENV_FILE: envFilePath,
        },
        source,
        { sessionId, abortSignal: abortController.signal }
      );
      execution.settled = hooksPromise.then(
        () => undefined,
        () => undefined
      );
      this.sessionStartHookExecutions.add(execution);
      void execution.settled.then(() => {
        this.sessionStartHookExecutions.delete(execution);
      });

      let budgetTimer: NodeJS.Timeout | undefined;
      let hookResults: HookExecutionResult[] | undefined;
      try {
        hookResults = await Promise.race([
          hooksPromise,
          new Promise<undefined>((resolve) => {
            budgetTimer = setTimeout(
              () => resolve(undefined),
              sessionStartHooksWaitBudgetMs
            );
          }),
        ]);
      } finally {
        if (budgetTimer) {
          clearTimeout(budgetTimer);
        }
      }

      if (hookResults === undefined) {
        logWarn(
          '[Session] SessionStart hooks exceeded wait budget; continuing session start without them',
          { budget: sessionStartHooksWaitBudgetMs }
        );
        void hooksPromise
          .then((lateResults) =>
            this.applySessionStartHookResults(
              lateResults,
              envFilePath,
              isCurrent
            )
          )
          .catch((error) =>
            logException(
              error,
              '[Session] Error applying late SessionStart hook results'
            )
          );
        return;
      }

      this.applySessionStartHookResults(hookResults, envFilePath, isCurrent);
    } catch (error) {
      // Log but don't fail - hooks should never break session creation
      logException(error, '[Session] Error executing SessionStart hooks');
    }
  }

  /** Join active SessionStart commands before an agent host waits for exit. */
  async cancelSessionStartHookExecutions(): Promise<void> {
    const executions = Array.from(this.sessionStartHookExecutions);
    for (const execution of executions) {
      execution.abortController.abort();
    }
    await Promise.all(executions.map((execution) => execution.settled));
  }

  private applySessionStartHookResults(
    hookResults: HookExecutionResult[],
    envFilePath: string,
    isCurrent: () => boolean = () => !this.disposed
  ): void {
    if (!isCurrent()) {
      try {
        if (fs.existsSync(envFilePath)) fs.unlinkSync(envFilePath);
      } catch (error) {
        logException(
          error,
          '[Session] Failed to remove retired hook environment file'
        );
      }
      return;
    }
    // Process hook results and apply environment variables if file was created
    if (fs.existsSync(envFilePath)) {
      try {
        const envContent = fs.readFileSync(envFilePath, 'utf-8');
        // Parse and apply environment variables
        const lines = envContent.split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed && trimmed.startsWith('export ')) {
            // Extract variable assignment from export statement
            const assignment = trimmed.substring(7).trim();
            const eqIndex = assignment.indexOf('=');
            if (eqIndex > 0) {
              const key = assignment.substring(0, eqIndex);
              let value = assignment.substring(eqIndex + 1);
              // Remove quotes if present
              if (
                (value.startsWith('"') && value.endsWith('"')) ||
                (value.startsWith("'") && value.endsWith("'"))
              ) {
                value = value.substring(1, value.length - 1);
              }
              setAgentEnvironmentVariable(key, value);
              logInfo('[Session] Applied environment variable from hook', {
                key,
              });
            }
          }
        }
      } catch (error) {
        logException(
          error,
          '[Session] Failed to apply environment variables from hook'
        );
      } finally {
        // Clean up temporary file
        try {
          fs.unlinkSync(envFilePath);
        } catch {
          // Ignore cleanup errors
        }
      }
    }

    // Collect all successful hook contexts in execution order for injection
    // into the next user-submitted turn.
    const additionalContext = hookResults
      .map(getHookAdditionalContext)
      .filter((context) => context !== undefined)
      .join('\n\n');
    if (additionalContext) {
      this.pendingSessionStartContext = [
        this.pendingSessionStartContext,
        additionalContext,
      ]
        .filter((context) => context !== null)
        .join('\n\n');
      logInfo('[Session] Collected context from SessionStart hooks', {
        length: this.pendingSessionStartContext.length,
      });
    }

    // Log any hook failures
    for (const result of hookResults) {
      if (result.exitCode !== 0) {
        logWarn('[Session] SessionStart hook failed', {
          exitCode: result.exitCode,
          stderr: result.stderr,
        });
      }
    }
  }

  // Pinned Sessions Management
  //
  // Pinned state is persisted to the backend API and cached locally in
  // the `.favorites` file for fast synchronous reads and offline fallback.

  private get favoriteSessionsPath(): string {
    return path.join(this.sessionsDir, '.favorites');
  }

  private loadFavoriteSessions(): Set<string> {
    return readFavoriteSessionIds(this.sessionsDir);
  }

  private saveFavoriteSessions(favoriteIds: Set<string>): void {
    try {
      const favoritePath = this.favoriteSessionsPath;
      const content = JSON.stringify(Array.from(favoriteIds), null, 2);
      fs.writeFileSync(favoritePath, content);
      setSecureFilePermissionsSync(favoritePath);
    } catch (error) {
      logException(error, 'Failed to save favorite sessions');
    }
  }

  /**
   * Sync pinned sessions from the backend API into the local cache.
   * On the first call, migrates any local-only `.favorites` entries
   * to the backend, then renames the file to `.favorites.migrated`.
   */
  public async syncPinnedSessions(): Promise<void> {
    try {
      const backendClient = new BackendClient();
      const deadline = AbortSignal.timeout(pinnedSyncBudgetMs);
      const parsed = await this.fetchBackendPinnedSessionIds(
        backendClient,
        deadline
      );
      if (!parsed.success) return;

      const serverIds = new Set(parsed.data.sessionIds);
      const failedLocalMigrationIds = new Set<string>();

      const migrationMarkerPath = `${this.favoriteSessionsPath}.migrated`;
      if (!fs.existsSync(migrationMarkerPath)) {
        const localIds = this.loadFavoriteSessions();
        const toMigrate = [...localIds].filter((id) => !serverIds.has(id));

        if (toMigrate.length > 0) {
          for (const sessionId of toMigrate) {
            try {
              await this.requestBackendPin(sessionId, true, {
                backendClient,
                signal: deadline,
              });
              serverIds.add(sessionId);
            } catch {
              if (
                this.findSessionFile({ sessionId, searchAllProjects: true })
              ) {
                failedLocalMigrationIds.add(sessionId);
              }
            }
          }
          logInfo('[Session] Migrated local favorites to backend API', {
            count: toMigrate.length - failedLocalMigrationIds.size,
            errorCount: failedLocalMigrationIds.size,
          });
        }

        if (failedLocalMigrationIds.size === 0) {
          // Write marker so migration doesn't run again
          try {
            fs.writeFileSync(migrationMarkerPath, '', 'utf-8');
          } catch {
            // Non-fatal
          }
        }
      }

      for (const sessionId of failedLocalMigrationIds) {
        serverIds.add(sessionId);
      }

      // Replace local cache with the authoritative server state, while keeping
      // locally present favorites that could not be migrated yet.
      this.saveFavoriteSessions(serverIds);
    } catch (error) {
      logWarn('[Session] Failed to sync pinned sessions from API', { error });
    }
  }

  /**
   * The backend's pinned session ids as a parse result, so each caller
   * decides how a malformed response is handled.
   */
  private async fetchBackendPinnedSessionIds(
    backendClient: BackendClient,
    signal?: AbortSignal
  ): Promise<
    ReturnType<typeof CloudSyncPinnedSessionsResponseSchema.safeParse>
  > {
    const response = await backendClient.request({
      route: BackendRoute.GetPinnedSessions,
      init: { ...(signal && { signal }) },
    });
    return CloudSyncPinnedSessionsResponseSchema.safeParse(
      await response.json()
    );
  }

  private async requestBackendPin(
    sessionId: string,
    pin: boolean,
    {
      backendClient = new BackendClient(),
      signal,
    }: { backendClient?: BackendClient; signal?: AbortSignal } = {}
  ): Promise<void> {
    await backendClient.request({
      route: pin ? BackendRoute.PinSession : BackendRoute.UnpinSession,
      params: { sessionId },
      init: { ...(signal && { signal }) },
    });
  }

  private pinSessionViaApi(sessionId: string): void {
    void this.requestBackendPin(sessionId, true).catch((error: unknown) => {
      logWarn('[Session] Failed to pin session via API', {
        sessionId,
        error,
      });
    });
  }

  private unpinSessionViaApi(sessionId: string): void {
    void this.requestBackendPin(sessionId, false).catch((error: unknown) => {
      logWarn('[Session] Failed to unpin session via API', {
        sessionId,
        error,
      });
    });
  }

  /**
   * Pin a session by its ID.
   */
  public pinSession(sessionId?: string): boolean {
    const targetSessionId = sessionId || this.currentSessionId;
    if (!targetSessionId) {
      return false;
    }

    const favorites = this.loadFavoriteSessions();
    if (favorites.has(targetSessionId)) {
      return false;
    }

    favorites.add(targetSessionId);
    this.saveFavoriteSessions(favorites);
    this.pinSessionViaApi(targetSessionId);
    logInfo('[Session] Session pinned', { sessionId: targetSessionId });
    return true;
  }

  /**
   * @deprecated Use pinSession instead.
   */
  public favoriteSession(sessionId?: string): boolean {
    return this.pinSession(sessionId);
  }

  /**
   * Unpin a session by its ID.
   */
  public unpinSession(sessionId?: string): boolean {
    const targetSessionId = sessionId || this.currentSessionId;
    if (!targetSessionId) {
      return false;
    }

    const favorites = this.loadFavoriteSessions();
    if (!favorites.has(targetSessionId)) {
      return false;
    }

    favorites.delete(targetSessionId);
    this.saveFavoriteSessions(favorites);
    this.unpinSessionViaApi(targetSessionId);
    logInfo('[Session] Session unpinned', { sessionId: targetSessionId });
    return true;
  }

  /**
   * @deprecated Use unpinSession instead.
   */
  public unfavoriteSession(sessionId?: string): boolean {
    return this.unpinSession(sessionId);
  }

  /**
   * Check if a session is pinned.
   */
  public isPinned(sessionId: string): boolean {
    const favorites = this.loadFavoriteSessions();
    return favorites.has(sessionId);
  }

  /**
   * @deprecated Use isPinned instead.
   */
  public isFavorited(sessionId: string): boolean {
    return this.isPinned(sessionId);
  }

  /**
   * Toggle the pinned state of a session.
   * Returns true if session is now pinned, false if unpinned.
   */
  public togglePinSession(sessionId?: string): boolean {
    const targetSessionId = sessionId || this.currentSessionId;
    if (!targetSessionId) {
      throw new MetaError('No session ID provided and no current session');
    }

    if (this.isPinned(targetSessionId)) {
      this.unpinSession(targetSessionId);
      return false;
    }
    this.pinSession(targetSessionId);
    return true;
  }

  /**
   * @deprecated Use togglePinSession instead.
   */
  public toggleFavoriteSession(sessionId?: string): boolean {
    return this.togglePinSession(sessionId);
  }

  /**
   * Toggles the pin of a session another machine runs, on the backend only:
   * the local `.favorites` cache serves this machine's sessions. Resolves to
   * whether the backend now has it pinned.
   */
  public async toggleBackendPin(sessionId: string): Promise<boolean> {
    const backendClient = new BackendClient();
    const parsed = await this.fetchBackendPinnedSessionIds(backendClient);
    if (!parsed.success) {
      throw new MetaError('Unexpected pinned sessions response', {
        cause: parsed.error,
      });
    }
    const pin = !parsed.data.sessionIds.includes(sessionId);
    await this.requestBackendPin(sessionId, pin, { backendClient });
    logInfo('[Session] Remote session pin toggled', { sessionId });
    return pin;
  }

  /**
   * Get all pinned sessions with metadata.
   * Searches across all project directories since pinned sessions can be from any project.
   */
  public async getPinnedSessions(): Promise<SessionMetadata[]> {
    const favoriteIds = this.loadFavoriteSessions();
    const allSessions = await this.getAllNonEmptySessions({
      currentCwd: getAgentWorkingDirectory(),
      fetchOutsideCWD: true,
    });

    return allSessions
      .filter((session) => favoriteIds.has(session.id))
      .map((session) => ({ ...session, isFavorite: true }));
  }

  /**
   * @deprecated Use getPinnedSessions instead.
   */
  public async getFavoriteSessions(): Promise<SessionMetadata[]> {
    return this.getPinnedSessions();
  }

  private static generateTitle(firstMessage?: string): string {
    const derived = deriveSessionListingFallbackTitle(firstMessage ?? '');
    if (derived) return derived;
    try {
      return getI18n().t('common:appMessages.newSession');
    } catch {
      return 'New Session';
    }
  }

  private static getCurrentUser(): string {
    try {
      return os.userInfo().username;
    } catch {
      return 'unknown';
    }
  }
}

/**
 * Runs the SessionEnd hooks when the process exits. Registered with the first
 * process-level instance because a session cannot exist without one, and the
 * hook is a no-op without a session; entrypoints that never touch sessions
 * keep this module, and everything it imports, off their startup path.
 * Agent-scoped instances are disposed through their service descriptor.
 */
function registerSessionEndHook(sessionService: SessionService): void {
  // Track if we're in the middle of exiting to avoid duplicate hook calls
  let isExiting = false;

  const executeSessionEndHooks = async (reason: ShutdownContext['reason']) => {
    if (isExiting) {
      return;
    }
    isExiting = true;

    try {
      getMissionExecutionWakeLockService().release({ force: true });
      // The hooks hold the exit only once they start, so they must not wait
      // behind a network post that can outlast a scheduled exit.
      await Promise.all([
        sessionService.releaseBackgroundChildStatus(),
        sessionService.executeSessionEndHooks({
          reason,
          owner: getDroidRuntimeService().isAgentProcess() ? 'agent' : 'client',
        }),
      ]);
    } catch (error) {
      // Log but don't fail - hooks should never prevent exit
      logException(error, '[Session] Error in SessionEnd exit handler');
    }
  };

  const shutdownCoordinator = getShutdownCoordinator();
  shutdownCoordinator.registerHook(
    'session-end',
    async ({ reason }) => {
      await executeSessionEndHooks(reason);
    },
    {
      priority: SHUTDOWN_HOOK_PRIORITY.SessionEnd,
      timeoutMs: SESSION_END_LISTENER_TIMEOUT_MS,
    }
  );
}

let sessionServiceInstance: SessionService | null = null;
const sessionServiceDescriptor = createAgentServiceDescriptor({
  name: 'SessionService',
  lifecycle: 'agent',
  create: () => new SessionService(),
  dispose: (service: SessionService) => service.dispose(),
});

/**
 * Gets the singleton SessionService instance.
 */
export function getSessionService(): SessionService {
  const scoped = getAgentScopedService(sessionServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!sessionServiceInstance) {
    sessionServiceInstance = new SessionService();
    registerSessionEndHook(sessionServiceInstance);
  }
  return sessionServiceInstance;
}

/** Read the host TUI's session service for teardown without creating a session. */
export function getExistingSessionService(): SessionService | undefined {
  return sessionServiceInstance ?? undefined;
}

export const __testing = Object.freeze({
  computeForkedTranscript,
  setSessionStartHooksWaitBudgetMs(value: number): void {
    sessionStartHooksWaitBudgetMs = value;
  },
  resetSessionStartHooksWaitBudgetMs(): void {
    sessionStartHooksWaitBudgetMs = DEFAULT_SESSION_START_HOOKS_WAIT_BUDGET_MS;
  },
  setPinnedSyncBudgetMs(value: number): void {
    pinnedSyncBudgetMs = value;
  },
  resetPinnedSyncBudgetMs(): void {
    pinnedSyncBudgetMs = DEFAULT_PINNED_SYNC_BUDGET_MS;
  },
});

/**
 * Map AutonomyMode to PermissionMode string for hooks.
 */
export function getPermissionModeString(mode: AutonomyMode): PermissionMode {
  switch (mode) {
    case AutonomyMode.Normal:
      return PermissionMode.Off;
    case AutonomyMode.Spec:
      return PermissionMode.Spec;
    case AutonomyMode.AutoLow:
      return PermissionMode.AutoLow;
    case AutonomyMode.AutoMedium:
      return PermissionMode.AutoMedium;
    case AutonomyMode.AutoHigh:
      return PermissionMode.AutoHigh;
    default:
      return PermissionMode.Off;
  }
}
