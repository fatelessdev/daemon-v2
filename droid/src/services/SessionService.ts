import fs from 'fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'os';
import path from 'path';

import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import { CloudSyncPinnedSessionsResponseSchema } from '@factory/common/api/prem';
import { PINNED_SESSION_METADATA_QUERY } from '@factory/common/api/sessions';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ROOT_MESSAGE_ID,
  BTW_FORK_SIDE_CHAT_ID_METADATA_KEY,
  convertMessageEventToFactoryDroidMessage,
  MachineConnectionType,
  DroidExecutionStatus,
  SESSION_TAG_AUTOMATION,
  SESSION_TAG_AUTOMATION_RUN_CONTEXT,
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_CODE_REVIEW,
  CODE_REVIEW_SOURCE_BUILTIN_SKILL,
  SESSION_TAG_READ_ONLY,
  SessionListingMessageEventSchema,
  SessionListingTextBlockSchema,
  MISSION_SESSION_TAG,
  MISSION_V2_SESSION_TAG,
  MissionV2SessionKind,
  SessionPrivacyLevel,
  MissionAgentAttentionKind,
  PersistedDocumentPathBlockSchema,
  PersistedMessageBlocksRowSchema,
  type AgentTurnOutcomeEvent,
  type DeferredToolsLoadedEvent,
  type MessageReactionEvent,
  type MissionAgentAttention,
  type MissionV2SessionTagMetadata,
} from '@factory/common/session';
import {
  EffectiveFactoryRouterModel,
  type MissionMachinesPromptBaseline,
  SessionSettings,
  SessionSettingsSchema,
  type SessionToolLists,
  SessionWorktreeMetadata,
  StandardModelsToRestore,
  TokenUsage,
} from '@factory/common/session/settings';
import {
  SessionSummaryEventSchema,
  SessionTitleAutoStage,
  type SessionSummaryEvent,
} from '@factory/common/session/summary';
import { TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT } from '@factory/common/sessionV2';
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
import { populateMessagesWithPdfContent } from '@factory/daemon-core/session-messages';
import { stripHiddenUserTextTags } from '@factory/daemon-sdk';
import { discoverAllAutomations } from '@factory/droid-core/automations';
import { resolveFactoryRouterModelForMessage } from '@factory/droid-core/llms/client/factory-router-routing';
import { promptCacheBreakMonitor } from '@factory/droid-core/llms/client/prompt-cache-break-monitor';
import { OpenAIResponsesWsSession } from '@factory/droid-core/llms/client/responsesWebSocket';
import { LLMError } from '@factory/droid-core/llms/errors';
import {
  FactoryRouterUnavailableError,
  RoutingReason,
} from '@factory/droid-core/model-router';
import {
  AUTOMATION_FILE_CLI_TOOLS,
  messageUserTool,
} from '@factory/droid-core/tools/definitions';
import { MAX_PDF_SIZE_BYTES } from '@factory/droid-core/tools/definitions/cli/constants';
import { DiskBand } from '@factory/droid-sdk-core/computers';
import {
  LOCAL_MACHINE_ID,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DecompSessionType,
  DroidWorkingState,
  SessionNotificationType,
  TokenCountsScope,
  WorktreeLifecycle,
  type AgentTurnCompletionReason,
  type InitializeSessionParams,
  type LoadSessionResult,
  type SessionStartCause,
  type SettingsUpdatedNotification,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ApiProvider,
  ModelProvider,
  ReasoningEffort,
  ThinkingDisplay,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  MissionRemoteMachineTargetInputSchema,
  SessionLocation,
  SessionOrigin,
  SessionArtifactAction,
  SessionArtifactKind,
  SessionArtifactProvider,
  type SessionArtifact,
  SessionPlatform,
  SessionSource,
  SessionTag,
  type SessionTagPatch,
  SESSION_TAG_REWIND,
  SESSION_TAG_STARTED_BY_TOP_LEVEL,
  type SystemPromptConfig,
  applySessionTagPatch,
  isMissionV2Lead,
  getMissionMachineAddedBy,
  type MissionV2LeadTagMetadata,
} from '@factory/droid-sdk-core/protocol/session';
import {
  canonicalizeToolCallIds,
  DocumentSource,
  DocumentSourceType,
  FactoryDroidMessage,
  findToolAnswers,
  foldMessageReactionChanges,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  systemNoticeMarker,
  SystemNoticeKind,
  withEffectiveSeq,
  type Base64PDFSource,
  type MessageReaction,
  type MessageReactionChange,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  SandboxMode,
  SkillLocation,
} from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyLevel,
  AutonomyMode,
  DroidInteractionMode,
  ToolExecutionMode,
  escapeJsonLineSeparators,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  getSharedCopyMarkerKind,
  SharedCopyMarkerKind,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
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
  resolveActiveOrgVisibility,
} from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import { withFileLockSync } from '@factory/runtime/file-lock';
import { normalizeWorktreePath } from '@factory/runtime/git';
import { diskBand, getHostIdentityService } from '@factory/runtime/host';
import {
  byRecency,
  listMissionSessionsFromIndex,
  listSessionsFromIndex,
  readFavoriteSessionIds,
} from '@factory/runtime/session-index';
import {
  sanitizePathToDirectoryName,
  visitTranscriptRecordBuffersReverseFromHandle,
} from '@factory/runtime/session-paths';
import {
  isForkSidebandMessage,
  openScriptCallIds,
  readForkTranscriptEvents,
  type ForkCopyBoundary,
  type ForkTranscript,
} from '@factory/runtime/session-paths/fork';
import {
  readSessionStartedAt,
  rewriteSessionSummaryLine,
  rewriteSessionSummaryLineAsync,
} from '@factory/runtime/session-paths/summary';
import {
  applyChildUsageToSessionSettings,
  commitBirthToolLists,
  mutateSessionSettingsAtomic,
  mutateSessionSettingsAtomicSync,
  readMissionMachinesPromptBaseline,
  readSessionSettings,
  readSessionSettingsState,
  reconcileSessionSettingsForSave,
  sessionToolLists,
  setPendingSessionStart,
  takePendingSessionStart,
  withoutPendingStart,
  type PendingSessionStart,
} from '@factory/runtime/session-settings';
import { expandTilde } from '@factory/runtime/shell';
import {
  clampAutonomyLevelToMax,
  deriveAutonomyMode,
  parseAutonomyMode,
  resolveInteractionSettingsWithLegacyFallback,
} from '@factory/utils';
import { getFactoryDirName } from '@factory/utils/environment';
import {
  assertNever,
  findErrorCause,
  getErrorCode,
  getErrorKind,
  isDiskFullErrno,
} from '@factory/utils/errors';
import {
  isAbortError,
  isTimeoutError,
  nextRetryDelay,
  raceWithAbort,
  type RetrySchedule,
  withTimeout,
} from '@factory/utils/function';
import {
  FUSION_PRESET,
  isCustomModelID,
  isDroidCoreModel,
  isLatestModelAlias,
  isRouterModel,
  isModelRuntimeAvailable,
  loggableModelRef,
  resolveDefaultAnthropicModel,
  resolveDefaultOpenAIModel,
  resolveModelId,
  supportsProviderResponsesWebSocket,
} from '@factory/utils/llm';
import {
  deriveSessionListingFallbackTitle,
  isPersistedHookMessage,
  projectSessionListingMessage,
} from '@factory/utils/messages';
import {
  findCustomModel,
  formatMissingModelLabel,
  getCustomModelProviderId,
} from '@factory/utils/models';
import {
  clampReasoningEffortForConfig,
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
  isMissionV2CveRemediationOn,
  isMissionV2EvidenceOn,
  isMissionV2LedgerOn,
  isSessionCloudSyncExcluded,
  isSessionVisibleForActiveOrg,
  hasMissionV2SessionTag,
  getAutomationSessionInfo,
  missionV2CveRemediationPatch,
  missionV2EvidencePatch,
  missionV2LedgerPatch,
  getMissionV2CloudSync,
  getMissionV2SessionKind,
  hasTopLevelMissionV2Marker,
  getMissionV2SessionTagMetadata,
  getMissionV2SessionTagPointer,
  keepMissionV2MachineMetadata,
  hasBtwForkSessionTag,
  hasTaskSubagentSessionTag,
  isMissionV2ToolMessagingOn,
  isSessionPlaceholderTitle,
  mayHoldManagedTokenCounts,
  normalizeSessionTokenUsage as normalizeTokenUsage,
  parseSessionJsonlLine,
  restoreTopLevelMissionV2Kind,
  sanitizeSessionTitle,
  upsertMissionV2SessionTag,
  withoutMissionV2UserMessaging,
} from '@factory/utils/session';
import {
  findSessionArtifactMentions,
  mergeSessionArtifacts,
  parseSessionArtifactPullRequest,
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
  modelUpgradeFacts,
  settingsProvenanceFromChain,
  type SettingsProvenanceFact,
} from '@factory/utils/settings';
import { calculateFactoryTokenUsage } from '@factory/utils/usage';

import { setCurrentSessionTagsSource } from '@/agent/turnContext';
import { BackendClient } from '@/api/BackendClient';
import { parseEachDroppingUnreadable } from '@/api/schemas';
import { BackendSessionRowSchema, readBackendSession } from '@/api/sessions';
import type { BackendSessionRow } from '@/api/types';
import {
  getEnv,
  getRuntimeAuthConfig,
  isAirgapEnabled,
  isDirectlyInvokedExec,
} from '@/environment';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { areAutomationMemoryToolsEnabled } from '@/feature-flags/service';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import type { RetainedLists } from '@/hooks/compaction/types';
import type { HbSandbox } from '@/sandbox/hackbotAirgapPolicy';
import { FUSION_WORKER_RULES_HEADING } from '@/hooks/constants';
import { HookEventName, HookExecutionStatus } from '@/hooks/enums';
import {
  HookInput,
  type HookOutcome,
  type SessionEndInput,
  type SessionStartInput,
} from '@/hooks/types';
import { getI18n, loadUserLocale } from '@/i18n';
import { exactSelector } from '@/mcp/utils';
import { getDefaultModelId } from '@/models/availability';
import {
  getReasoningEffortDisplayName,
  getTuiModelConfig,
  predictModelSwitchEffects,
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
import type { ReplWorkerStartRecord } from '@/repl/protocol/types';
import { createInterruptedResultMessage } from '@/repl/ScriptRunPolicy';
import { resolveToolExecutionMode } from '@/repl/toolExecutionMode';
import {
  getReplWorkerStartRecord,
  warmReplWorker,
} from '@/repl/worker/workerPool';
import {
  assignEnvironmentVariable,
  getAgentProcessHost,
  getAgentRuntimeScope,
  getAgentScopedService,
  getAgentWorkingDirectory,
  runOutsideAgentRuntimeScope,
  setAgentEnvironmentVariables,
  setAgentSessionExports,
} from '@/runtime/agent/AgentRuntimeScope';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  getDiskAdmission,
  sampleDirectory,
} from '@/runtime/agent/DiskAdmission';
import type { AgentEnvironmentRejection } from '@/runtime/agent/enums';
import type {
  CloudSyncConsent,
  SessionMetadataRegistrationParams,
  SyncSessionCreateParams,
} from '@/services/cloud-sync/types';
import {
  getCloudSyncService,
  isCloudSessionSyncEnabled,
} from '@/services/CloudSyncService';
import {
  enterSession,
  holdSessionHost,
} from '@/services/daemon/sessionHostExclusion';
import type { SessionHold } from '@/services/daemon/types';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import {
  CloudSessionDefaultsSettlement,
  HookSide,
  OrgPolicyAsk,
  SessionAppendDropReason,
} from '@/services/enums';
import {
  getExecRuntimeConfig,
  resolveAutonomyLevelInForce,
} from '@/services/ExecRuntimeConfigService';
import {
  convertAutonomyModeToPermissionMode,
  executeHooksWithDisplay,
  toPersistedHookStatus,
} from '@/services/hook-utils';
import { getHookService } from '@/services/HookService';
import { getFreshChatPrefixSnapshot } from '@/services/local-signals/chatPrefixCacheContext';
import { convertFactoryDroidMessageToLocallyPersistedMessage } from '@/services/message-converters';
import { getActiveMigrationRecord } from '@/services/migration/store';
import { MIGRATE_ACTIVE_MISSION_ENTRY_ERROR } from '@/services/mission/constants';
import { getMissionExecutionWakeLockService } from '@/services/mission/MissionExecutionWakeLockService';
import {
  getMissionFileService,
  type MissionFileService,
} from '@/services/mission/MissionFileService';
import { isWorkstreamTasksEnabled } from '@/services/mission/missionV2Access';
import {
  getDecompSessionTypeFromTags,
  getMissionSessionTagMetadata,
  removeMissionSessionTag,
  upsertMissionSessionTag,
} from '@/services/mission/sessionTags';
import { MissionAgentChildStatus } from '@/services/mission-v2/agentChildStatus';
import { setMissionSessionTagsSource } from '@/services/mission-v2/compaction';
import { CVE_REMEDIATION_SKILL_NAMES } from '@/services/mission-v2/constants';
import {
  DaemonIdleReleaseReason,
  DaemonWorkingStateAction,
  MissionAgentChildStatusAction,
  MissionStorageMode,
  MissionV2StartTrigger,
} from '@/services/mission-v2/enums';
import { getMissionLocalComputerId } from '@/services/mission-v2/machines';
import {
  findMissionLead,
  getMissionStorageMode,
} from '@/services/mission-v2/mode';
import {
  getNewMissionLeadMessaging,
  MissionSessionRegistration,
  nextMissionAgentAttention,
  readMissionSessionPrivacyLevel,
  refusesSpecMode,
  resolveMissionV2Identity,
} from '@/services/mission-v2/session';
import { reportMissionV2Started } from '@/services/mission-v2/telemetry';
import {
  releasePromptCacheKey,
  takePromptCacheKey,
} from '@/services/promptCacheKeyHandoff';
import {
  getHeldPromptCacheSnapshot,
  notePromptCacheSideChatActivity,
  releaseAllIdlePromptCachePrefixes,
} from '@/services/promptCacheLifetime';
import { getPrService } from '@/services/PrService';
import {
  getRemoteDelegationService,
  getRemoteDelegationLifecycleTag,
} from '@/services/RemoteDelegationService';
import { getSandboxService } from '@/services/SandboxService';
import {
  InFlightTailBlockSchema,
  PersistedCliCompactionStateEventSchema,
  PinnedTurnToolsSchema,
  ForkSourceSessionSettingsSchema,
  SideChatPrefixFieldsSchema,
  SystemInfoSchema,
  type InFlightTailBlock,
  type PersistedCliCompactionStateEvent,
} from '@/services/schemas';
import { sessionRuns } from '@/services/session-tree/treeRows';
import { SessionDiscoveryIndex } from '@/services/SessionDiscoveryIndex';
import {
  createSessionEnvStage,
  ensureSessionEnvRoots,
  inheritSessionEnv,
  saveSessionEnvParts,
  sourcesSessionEnv,
  startSessionEnvRun,
} from '@/services/sessionEnv';
import {
  readLfDelimitedLines,
  readSessionStart,
  readSessionSummaryAndMessagesFromJsonl,
  readSessionWithCompactionTruncation,
  readTranscriptAtCompaction,
} from '@/services/sessionJsonl';
import {
  appendAgentTurnOutcomesToTranscript,
  appendMessageEventToTranscriptSync,
  appendTranscriptMetadataRecordSync,
  claimSessionOrganization,
  nextMessageSeq,
  readAgentTurnOutcomeFromTranscript,
  readAgentTurnOutcomeTurnIdsFromTranscriptSync,
  hasTranscriptMessageSync,
  loadTranscriptReaderCaches,
  readFirstTranscriptRecordSync,
  readLoadedDeferredToolsSync,
  readLastTranscriptRecord,
  readLastTranscriptRecordSync,
  appendMessageReactionToTranscriptSync,
  getForkMessageReactionChanges,
  isAttentionRequestLine,
  readMessageReactionEvents,
  readMessageReactions,
  readNotifiedReasoningEffortStepDownSync,
} from '@/services/sessionTranscriptEvents';
import { getSettingsService } from '@/services/SettingsService';
import {
  TranscriptSyncReason,
  TranscriptSyncState,
} from '@/services/space-sync/enums';
import { createTranscriptSyncRecord } from '@/services/space-sync/transcripts';
import type {
  BackgroundChildActivity,
  ChildLifecycle,
} from '@/services/task-invocations/types';
import {
  DroidSession,
  DroidSessionEvent,
  SessionAutonomy,
  SessionStartEnvRun,
  SessionStartHookParams,
  DroidMessageEvent,
  CompactionStateEvent,
  ForkModelOverrides,
  ForkSessionOptions,
  type MessageReactionAppendOutcome,
  SessionMetadata,
  TodoStateEvent,
  AppendMessageToSessionResult,
  type ToolRestrictions,
  TranscriptAtCompaction,
} from '@/services/types';
import { SESSION_SELECTOR_MAX_OTHER_SESSIONS } from '@/session-selector/constants';
import { REVIEW_SKILL_NAMES } from '@/skills/review/constants';
import { recordPreTurnStep } from '@/telemetry/agent/AgentTelemetry';
import { PreTurnStep, PreTurnStepOutcome } from '@/telemetry/agent/enums';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { setCustomerTelemetrySessionId } from '@/telemetry/customer/CustomerTelemetryContext';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { setConnectorAmbientSessionId } from '@/tools/executors/client/connectors/connector-session';
import { prewarmConnectorToolsCache } from '@/tools/executors/client/connectors/reminder';
import { buildSessionCommandEnv } from '@/tools/executors/client/sessionCommandEnv';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  SESSION_END_LISTENER_TIMEOUT_MS,
  SHUTDOWN_HOOK_PRIORITY,
} from '@/utils/constants';
import {
  computeContextUsageRatio,
  computeLastCallCompactionTokens,
} from '@/utils/contextUsage';
import {
  InvalidSessionListCursorError,
  SessionNotFoundError,
} from '@/utils/errors';
import { stripUserMessageSystemBlocks } from '@/utils/escapeUserMessageSystemTags';
import {
  setSecureDirectoryPermissionsSync,
  setSecureFilePermissionsSync,
} from '@/utils/filePermissions';
import {
  hookContextMessageIds,
  isCompactionContextRow,
  isHookContextRow,
  isPromptContextRow,
  isPromptOwnedRow,
} from '@/utils/messageUtils';
import type { ModelResolutionSettingsView } from '@/utils/modelResolution/types';
import {
  clampReasoningEffortForModel,
  resolveReasoningEffortForTurn,
  resolveSlotReasoningEffortForTurn,
  isMessageText,
  resolveHardDeprecatedModelFallback,
} from '@/utils/modelUtils';
import {
  classifyOnboardingPrompt,
  getOnboardingResponseEndOutcome,
} from '@/utils/onboarding';
import { ProviderRoutingFailoverState } from '@/utils/providerLocking';
import {
  assertMayStart,
  getShutdownCoordinator,
} from '@/utils/shutdownCoordinator';
import {
  formatSystemReminder,
  getSystemInfo,
  restartSystemInfoPrefetch,
} from '@/utils/systemInfo';
import { setTerminalTabTitle } from '@/utils/terminalTitle';
import {
  buildIdentifierMap,
  resolveToolsByIdentifier,
} from '@/utils/toolCatalog';
import type {
  ModelValidationResult,
  ModelSlotLabel,
  ResolvedReasoningEffort,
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
  RecordedTokenUsage,
  RequestPrefixPin,
  ResolvedTurnTools,
  SessionLike,
  SessionResponsesWsRequest,
} from '@factory/droid-core/llms/client/types';
import type { TodoWriteToolParams } from '@factory/droid-core/tools/definitions/todo';
import type { IndexedListingRequest } from '@factory/runtime/session-index';

// SessionStart hooks run while initialize_session/load_session responses are
// pending, and daemon clients abandon those requests after 120s
// (SESSION_INIT_TIMEOUT in @factory/droid-sdk). Cap that wait well below it so
// a slow or hung hook cannot wedge opening the session; a prompt sent before
// the hooks settle waits for them instead, at its admission
// (SessionService.joinEntrySessionStartRuns).
// Overridable via FACTORY_SESSION_START_HOOKS_WAIT_BUDGET_MS, resolved per use.
const DEFAULT_SESSION_START_HOOKS_WAIT_BUDGET_MS = 60_000;
let sessionStartHooksWaitBudgetOverrideMs: number | undefined;

function getSessionStartHooksWaitBudgetMs(): number {
  return (
    sessionStartHooksWaitBudgetOverrideMs ??
    resolveEnvAsPositiveInt({
      name: EnvironmentVariable.FACTORY_SESSION_START_HOOKS_WAIT_BUDGET_MS,
    }) ??
    DEFAULT_SESSION_START_HOOKS_WAIT_BUDGET_MS
  );
}

/**
 * `export KEY=VALUE` lines of a SessionStart env file, one entry per
 * variable as the platform names them; a later line wins.
 */
function parseSessionStartExports(envContent: string): Map<string, string> {
  const exports = new Map<string, string>();
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('export ')) continue;
    const assignment = trimmed.substring(7).trim();
    const eqIndex = assignment.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = assignment.substring(0, eqIndex);
    const value = assignment.substring(eqIndex + 1);
    assignEnvironmentVariable(
      exports,
      key,
      value.replace(/^(["'])(.*)\1$/s, '$2')
    );
  }
  return exports;
}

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
/** Whether a create asks for org policy, by its strict model check's ask. */
const CREATE_ASKS_ORG_POLICY: Record<OrgPolicyAsk, boolean> = {
  [OrgPolicyAsk.Asked]: false,
  [OrgPolicyAsk.Owed]: true,
};
let pinnedSyncBudgetMs = DEFAULT_PINNED_SYNC_BUDGET_MS;
/** A pinned response's records, once its ids parsed, before each is read. */
const PinnedSessionRecordsSchema = z.object({
  sessions: z.array(z.unknown()).optional(),
});

/** What a parent with no direct background Task children, or none of its concern, sees them doing. */
const NO_CHILD_LIFECYCLE: ChildLifecycle = {
  running: false,
  waitingForPermission: false,
};

const MESSAGE_RECORD_NEEDLES = ['"message"', '\\u006', '\\u007'].map((s) =>
  Buffer.from(s)
);

/**
 * Whether direct Task children still owe their parent a turn: one runs or
 * waits on a permission prompt, one finished but its completion turn is owed
 * or queued and unfinished, or a background Script that called Task still
 * owes its result. A permission wait counts because the child resumes once
 * answered, and a mission agent's roster or an automation run must not read
 * the parent idle meanwhile.
 */
function owesChildWork(activity: Readonly<BackgroundChildActivity>): boolean {
  return (
    activity.running ||
    activity.waitingForPermission ||
    activity.completionOwed ||
    activity.completionQueued ||
    activity.scriptOwed
  );
}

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

/**
 * Only a message the model answers starts a turn. LLM-only reminders and
 * user-only records land mid-turn and must not replace the source of the
 * message that started it, live or on reload.
 */
function startsUserTurn(
  message: Pick<FactoryDroidMessage, 'role' | 'visibility'>
): boolean {
  return (
    message.role === MessageRole.User &&
    (message.visibility ?? MessageVisibility.Both) === MessageVisibility.Both
  );
}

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
 * its own surface calls for (`upgradeLegacyMissionModelSettings`). A Fusion
 * worker runs the preset model its lead picked, which the Fusion evals measured.
 */
function upgradesPickedLegacyModels({
  origin,
  isChildSession,
  isMissionWorker,
  isFusionWorker,
}: {
  origin: SessionOrigin | undefined;
  isChildSession: boolean;
  isMissionWorker: boolean;
  isFusionWorker: boolean;
}): boolean {
  if (isMissionWorker || isFusionWorker) return false;
  return (
    isChildSession ||
    (origin !== undefined && LEGACY_MODEL_PICK_UPGRADE_ORIGINS.has(origin))
  );
}

/**
 * A Mission orchestrator created with no chosen level saves the built-in
 * default instead of none.
 */
function isMissionOrchestratorBirth(
  tags: SessionTag[] | undefined,
  sessionId: string,
  decompSessionType: DecompSessionType | undefined
): boolean {
  return (
    decompSessionType === DecompSessionType.Orchestrator ||
    resolveMissionV2Identity(tags, sessionId)?.kind ===
      MissionV2SessionKind.Orchestrator
  );
}

function legacyModelUpgradeNotice(
  upgrade: LegacyModelUpgrade,
  settings: Pick<SessionSettings, 'reasoningEffort' | 'specModeReasoningEffort'>
): string {
  const reasoningEffort = clampReasoningEffortForConfig(
    getTuiModelConfig(upgrade.toModelId),
    upgrade.slot === LegacyModelUpgradeSlot.SpecMode
      ? settings.specModeReasoningEffort
      : settings.reasoningEffort
  );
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
  slots: { main?: boolean; spec?: boolean; agent?: boolean }
): StandardModelsToRestore | undefined {
  if (!record) return undefined;
  const {
    model,
    reasoningEffort,
    specModeModel,
    specModeReasoningEffort,
    agentModel,
    agentReasoningEffort,
  } = record.restore;
  const restore: StandardModelsToRestore['restore'] = {
    // A slot without a model adds no keys: an explicit undefined would
    // override a slot the swap records when it merges with this record.
    ...(!slots.main && model !== undefined && { model, reasoningEffort }),
    ...(!slots.spec &&
      specModeModel !== undefined && {
        specModeModel,
        specModeReasoningEffort,
      }),
    ...(!slots.agent &&
      agentModel !== undefined && { agentModel, agentReasoningEffort }),
  };
  return restore.model !== undefined ||
    restore.specModeModel !== undefined ||
    restore.agentModel !== undefined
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

/**
 * Writes each file beside its target and renames them into place only once
 * all are written, removing every one on failure, so readers see all of them
 * or none.
 */
function writeFilesTogetherSync(
  files: ReadonlyArray<{ filePath: string; content: string }>
): void {
  const placed: string[] = [];
  try {
    for (const { filePath, content } of files) {
      const tempPath = `${filePath}.tmp`;
      placed.push(tempPath);
      fs.writeFileSync(tempPath, content);
      setSecureFilePermissionsSync(tempPath);
    }
    for (const { filePath } of files) {
      fs.renameSync(`${filePath}.tmp`, filePath);
      placed.push(filePath);
    }
  } catch (error) {
    for (const filePath of placed) {
      fs.rmSync(filePath, { force: true });
    }
    throw error;
  }
}

function resolveForkModelSettings(
  source: SessionSettings | null,
  overrides: ForkModelOverrides | undefined
): ForkModelOverrides {
  return {
    model: overrides?.model ?? source?.model,
    reasoningEffort: overrides?.reasoningEffort ?? source?.reasoningEffort,
    specModeModel: overrides?.specModeModel ?? source?.specModeModel,
    specModeReasoningEffort:
      overrides?.specModeReasoningEffort ?? source?.specModeReasoningEffort,
  };
}

/**
 * Thinking display a new session is pinned to. Progress updates by default;
 * a user who chose to show thinking in the main view keeps summarized
 * thinking, as Claude Code keeps it for users who opted into thinking
 * summaries. The TUI default for that setting is on, so only the user's own
 * choice counts. Without the flag the session gets no pin, which keeps the
 * registry thinking display and the unpinned AskUser description.
 */
function getNewSessionThinkingDisplay(): ThinkingDisplay | undefined {
  if (!getFlag(FactoryFeatureFlags.ClaudeProgressUpdates)) return undefined;
  return getSettingsService().getUserShowThinkingInMainView() === true
    ? ThinkingDisplay.Summarized
    : ThinkingDisplay.Updates;
}

/**
 * Settings that fix the request prefix a new session starts with. They stay as
 * set for the session's life, since changing them mid-session changes its
 * tools and can invalidate earlier signed thinking.
 */
export function getNewSessionPromptSettings(): Pick<
  SessionSettings,
  'thinkingDisplay' | 'claudeProgressUpdateCadence'
> {
  return {
    thinkingDisplay: getNewSessionThinkingDisplay(),
    ...(getFlag(FactoryFeatureFlags.ClaudeProgressUpdateCadence) && {
      claudeProgressUpdateCadence: true,
    }),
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

/** `level` bounded by the organization's current maximum autonomy. */
export function clampToManagedMaxAutonomyLevel(
  level: AutonomyLevel
): AutonomyLevel {
  return clampAutonomyLevelToMax(level, getManagedMaxAutonomyLevel());
}

function applyMaxAutonomyLevel(requestedLevel: AutonomyLevel): AutonomyLevel {
  const clampedLevel = clampToManagedMaxAutonomyLevel(requestedLevel);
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

type SessionStartSource = SessionStartInput['source'];

/**
 * What launches a SessionStart run, and the session it is launched for,
 * named by the caller before the launcher's first await: the one entered,
 * or the one compacted. A session entry's context and its stop
 * (`continue: false`) wait for that session's next prompt; a compaction's
 * context goes back to the compaction.
 */
interface SessionStartLaunch {
  kind: 'entry' | 'compaction';
  sessionId: string;
}

/** A SessionStart run from its launch until it has applied its results. */
interface SessionStartHookExecution extends SessionStartLaunch {
  abortController: AbortController;
  settled: Promise<string | undefined>;
}

type SessionSettingsWithPendingStart = SessionSettings &
  Partial<PendingSessionStart>;
type SessionEndReason = SessionEndInput['reason'];
type SessionEndOwner = 'client' | 'agent';
/**
 * A migration's notice and the slot it is about. The active slot can change
 * before the notice is posted: another request can switch the mode while
 * load is still running.
 */
type SlotModelFallback = AppliedModelFallback & { slot: ModelSlotLabel };

interface LoadSessionOptions {
  /** The daemon worker still owns execution, migrations and hooks. */
  displayOnly?: boolean;
  loadAllMessages?: boolean;
  /**
   * `startup` when a create adopts the session's existing transcript;
   * absent means `resume`.
   */
  sessionStartSource?: 'startup';
  autoRejectPermissionRequests?: boolean;
  disableBuiltinSkills?: boolean;
  sessionSource?: SessionSource;
  sessionLocation?: SessionLocation;
  /** The caller posts the returned `modelFallback` notice itself. */
  deferModelFallbackNotice?: boolean;
  /** The tool lists a create that adopts the session names for it. */
  toolLists?: SessionToolLists;
}

type LoadedSession = DroidSession & {
  sessionStart: SessionStartHookParams;
  modelFallback?: SlotModelFallback;
};

const TRANSCRIPT_DISK_WAIT_LIMIT_MS = 10 * 60_000;

/** The pause before each disk sample a waiting append takes. */
const TRANSCRIPT_DISK_SAMPLE_SCHEDULE = {
  retries: Infinity,
  delay: 500,
  exponentialBackoff: true,
  backoffFactor: 2,
  jitter: true,
  maxDelay: 5000,
} as const satisfies RetrySchedule;

function userOnlySystemMessage(
  text: string,
  hookRowId?: string,
  noticeKind?: SystemNoticeKind,
  reasoningEffortStepDown?: FactoryDroidMessage['reasoningEffortStepDown']
): FactoryDroidMessage {
  const now = Date.now();
  return {
    id: generateUUID(),
    role: MessageRole.System,
    ...systemNoticeMarker(MessageVisibility.UserOnly),
    content: [{ type: MessageContentBlockType.Text, text }],
    visibility: MessageVisibility.UserOnly,
    ...(hookRowId !== undefined && { hookRowId }),
    ...(noticeKind !== undefined && { noticeKind }),
    ...(reasoningEffortStepDown !== undefined && { reasoningEffortStepDown }),
    createdAt: now,
    updatedAt: now,
  };
}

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

function getSessionSummaryRuntimeCwd(
  session: Pick<SessionSummaryEvent, 'cwd' | 'lastCwd'>
): string | undefined {
  return session.lastCwd ?? session.cwd;
}

function isProviderPullRequest(artifact: SessionArtifact): boolean {
  return (
    (artifact.provider === SessionArtifactProvider.GitHub ||
      artifact.provider === SessionArtifactProvider.GitLab) &&
    artifact.kind === SessionArtifactKind.PullRequest
  );
}

/**
 * GitHub PRs and GitLab MRs created since `previous`. Diffing against the
 * previously recorded list (which is persisted and reloaded on resume) yields
 * each PR once, including when a PR first recorded as viewed is later upgraded
 * to created.
 */
function findNewlyCreatedPullRequests(
  previous: readonly SessionArtifact[] | undefined,
  current: readonly SessionArtifact[]
): SessionArtifact[] {
  const isCreatedPullRequest = (artifact: SessionArtifact): boolean =>
    artifact.action === SessionArtifactAction.Create &&
    isProviderPullRequest(artifact);
  const alreadyCreated = new Set(
    (previous ?? []).filter(isCreatedPullRequest).map((artifact) => artifact.id)
  );
  return current.filter(
    (artifact) =>
      isCreatedPullRequest(artifact) && !alreadyCreated.has(artifact.id)
  );
}

/**
 * GitHub PRs and GitLab MRs `incoming` writes to that the session did not
 * create, once each. Every write counts, not only the first: an earlier
 * subscribe may have failed, or another agent's write may have taken the PR
 * over since.
 */
function findWrittenPullRequests(
  incoming: readonly SessionArtifact[],
  merged: readonly SessionArtifact[]
): SessionArtifact[] {
  const created = new Set(
    merged
      .filter((artifact) => artifact.action === SessionArtifactAction.Create)
      .map((artifact) => artifact.id)
  );
  const written = new Map<string, SessionArtifact>();
  for (const artifact of incoming) {
    if (
      artifact.action === SessionArtifactAction.Update &&
      isProviderPullRequest(artifact) &&
      !created.has(artifact.id)
    ) {
      written.set(artifact.id, artifact);
    }
  }
  return [...written.values()];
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
      exists = fs.existsSync(expandTilde(cwd));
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

function encodeSessionListOffset(offset: number): string {
  return Buffer.from(JSON.stringify({ offset })).toString('base64');
}

function decodeSessionListOffset(
  cursor: string | undefined,
  { strict = false }: { strict?: boolean } = {}
): number {
  if (cursor === undefined) {
    return 0;
  }
  if (!strict && cursor.length === 0) {
    return 0;
  }

  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(cursor, 'base64').toString('utf8')
    );
    if (
      typeof decoded === 'object' &&
      decoded !== null &&
      !Array.isArray(decoded)
    ) {
      const offset = (decoded as { offset?: unknown }).offset;
      if (strict) {
        if (
          typeof offset === 'number' &&
          Number.isSafeInteger(offset) &&
          offset >= 0 &&
          encodeSessionListOffset(offset) === cursor
        ) {
          return offset;
        }
      } else if (typeof offset === 'number' && Number.isFinite(offset)) {
        return Math.max(0, Math.floor(offset));
      }
    }
  } catch {
    // Handled below based on strictness.
  }

  if (strict) {
    throw new InvalidSessionListCursorError(cursor);
  }
  return 0;
}

/**
 * Override settings applied during session creation, baked into the initial
 * synchronous settings write so they are never lost to an async race.
 */
interface CreateSessionInitialSettings {
  model?: string;
  /** `null` saves no level, as a copy of a session with none does. */
  reasoningEffort?: ReasoningEffort | null;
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
  subagentsInheritSystemPrompt?: boolean;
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
  fusion?: boolean;
}

interface CreateSessionWithIdParams {
  sessionId: string;
  firstUserMessage?: string;
  parentSessionId?: string;
  callingSessionId?: string;
  callingToolUseId?: string;
  skipRemoteCreation?: boolean;
  /**
   * Without one, a process that runs no hooks records no pending start.
   */
  startCause?: SessionStartCause;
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
   * A strict SDK start's org-policy ask (askOrgPolicyForSessionStart); an
   * `Owed` one is asked here, in a daemon worker too. Unset, a create asks
   * only in a droid exec its caller invoked.
   */
  orgPolicyAsk?: OrgPolicyAsk;
  /** Autonomy this run applies to the session without saving it. */
  runAutonomy?: SessionAutonomy;
  /**
   * Whether this run bypasses confirmations. It takes effect only once the
   * session is current, before its SessionStart hooks, so a create that fails
   * leaves the bypass as it was. Omitted, the host's bypass carries over.
   */
  skipPermissionsUnsafe?: boolean;
  /**
   * When true, permission requests in this session are auto-rejected instead of
   * being forwarded to a user/approver. Defaults to false (forwarded).
   */
  autoRejectPermissionRequests?: boolean;
  /** When true, Factory-provided builtin skills are unavailable. */
  disableBuiltinSkills?: boolean;
  /**
   * Another session's transcript events the new session starts with. They
   * follow its session_start, ahead of anything the create itself appends.
   */
  importedHistory?: InitializeSessionParams['importedHistory'];
  /**
   * Receives the saved session a create adopts instead of starting one, as
   * its load returned it.
   */
  onAdopt?: (session: DroidSession) => void;
  /**
   * Called with each row the create writes to the transcript for the user,
   * as it is written: its model fallback notice, then its SessionStart hook
   * row and notices. A SessionStart run that outlives the create still
   * reports its rows.
   */
  onStartRow?: (row: FactoryDroidMessage) => void;
  /**
   * Called in the step that makes a session with a new transcript current,
   * before the create awaits anything else. Only the current id, folder and
   * host are the new session's by then; its settings and message tracking
   * are set after. Not called for an adopted session.
   */
  onCurrent?: () => void;
}

interface CreateInactiveSessionWithIdParams extends ToolRestrictions {
  sessionId: string;
  parentSessionId?: string;
  source?: Exclude<PendingSessionStart['pendingSessionStartSource'], 'clear'>;
  cwd?: string;
  inheritTokenUsage?: TokenUsage;
  initialSettings?: CreateSessionInitialSettings;
  tags?: SessionTag[];
  enabledToolIds?: string[];
  disabledToolIds?: string[];
  restrictToolIds?: string[];
  /** Explicit title, kept as a manual one. */
  title?: string;
  /**
   * Last admission check: runs after creation's final await, right before its
   * first write, so a throw leaves nothing persisted.
   */
  beforePersist?: () => void;
}

interface CreateNewSessionParams {
  firstUserMessage?: string;
  parentSessionId?: string;
  /** See `CreateSessionWithIdParams.startCause`. */
  startCause?: SessionStartCause;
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
  /** Autonomy this run applies to the session without saving it. */
  runAutonomy?: SessionAutonomy;
  /** See `CreateSessionWithIdParams.skipPermissionsUnsafe`. */
  skipPermissionsUnsafe?: boolean;
  /**
   * When true, permission requests in this session are auto-rejected instead of
   * being forwarded to a user/approver. Defaults to false (forwarded).
   */
  autoRejectPermissionRequests?: boolean;
  /** When true, Factory-provided builtin skills are unavailable. */
  disableBuiltinSkills?: boolean;
  /** See `CreateSessionWithIdParams.orgPolicyAsk`. */
  orgPolicyAsk?: OrgPolicyAsk;
  /** See `CreateSessionWithIdParams.onStartRow`. */
  onStartRow?: CreateSessionWithIdParams['onStartRow'];
  /** See `CreateSessionWithIdParams.onCurrent`. */
  onCurrent?: CreateSessionWithIdParams['onCurrent'];
}

/** What a compaction summary event is built from. */
interface CompactionSummaryArgs {
  sessionId?: string;
  summaryText: string;
  summaryTokens: number;
  summaryKind?: CompactionSummaryKind;
  anchorMessage?: { id?: string; index?: number };
  removedCount: number;
  timestamp?: string;
  systemInfo?: SystemInfo;
  retainedLists?: RetainedLists;
  skillsListingText?: string;
  messageReactionsToldThrough?: string;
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

type PreparedMessageAppend = {
  write: () => AppendMessageToSessionResult;
  writeWhenDiskAllows: () =>
    | AppendMessageToSessionResult
    | Promise<AppendMessageToSessionResult>;
  fail: (error: unknown) => never;
};

type HeldMessageWrites = {
  /** Each returns whether its append settled in the step that ran it. */
  behind: Array<() => boolean>;
  drained: PromiseWithResolvers<void>;
  /** The deadline of the full-disk episode the hold began in. */
  cap: AbortSignal;
};

/** A write's committed result, or the full-disk error that refused it. */
type MessageWriteAttempt<T> = { committed: T } | { diskFull: unknown };

type MissionSettingsBase = {
  globalMissionSettings: Required<MissionModelSettings>;
  currentSettings: MissionModelSettings;
  /** The mission's files, when its directory exists. */
  missionFiles: MissionFileService | null;
};

const IN_FLIGHT_TAIL_LIMITS = {
  prompt: 2000,
  text: 1500,
  toolInput: 300,
  toolResult: 600,
  total: 6000,
} as const;

function clipInFlightText(text: string, maxLength: number): string {
  const trimmed = text.trim();
  return trimmed.length > maxLength
    ? `${trimmed.slice(0, maxLength)}… [truncated]`
    : trimmed;
}

/**
 * Describes the part of main's turn a fork's copy boundary cut off (its
 * prompt, replies so far, and tool calls with their results), bounded so it
 * can ride in a side chat's reminder. Keeps the first step and the latest
 * ones when it runs long.
 */
function describeInFlightTail(lines: readonly string[]): string | undefined {
  const messages: { role: MessageRole; blocks: InFlightTailBlock[] }[] = [];
  for (const line of lines) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const event = SessionListingMessageEventSchema.safeParse(row);
    if (!event.success) continue;
    const { message } = event.data;
    const blocks: InFlightTailBlock[] =
      typeof message.content === 'string'
        ? [{ type: MessageContentBlockType.Text, text: message.content }]
        : message.content.flatMap((block) => {
            const parsed = InFlightTailBlockSchema.safeParse(block);
            return parsed.success ? [parsed.data] : [];
          });
    if (
      !isForkSidebandMessage({ ...message, content: blocks }) &&
      message.visibility !== MessageVisibility.LLMOnly
    ) {
      messages.push({ role: message.role, blocks });
    }
  }
  const answeredToolUseIds = new Set(
    messages.flatMap(({ blocks }) =>
      blocks.flatMap((block) =>
        block.type === MessageContentBlockType.ToolResult
          ? [block.tool_use_id]
          : []
      )
    )
  );
  const toolNames = new Map<string, string>();
  const steps: string[] = [];
  for (const { role, blocks } of messages) {
    const text = blocks
      .flatMap((block) => {
        if (block.type !== MessageContentBlockType.Text) return [];
        const visible =
          role === MessageRole.User
            ? stripHiddenUserTextTags(block.text)
            : block.text;
        return visible.trim() ? [visible] : [];
      })
      .join('\n');
    if (role === MessageRole.User) {
      if (text.trim()) {
        steps.push(
          `The user asked:\n${clipInFlightText(text, IN_FLIGHT_TAIL_LIMITS.prompt)}`
        );
      }
      for (const block of blocks) {
        if (block.type !== MessageContentBlockType.ToolResult) continue;
        const result =
          typeof block.content === 'string'
            ? block.content
            : (block.content ?? [])
                .flatMap((part) => {
                  const parsed = SessionListingTextBlockSchema.safeParse(part);
                  return parsed.success ? [parsed.data.text] : [];
                })
                .join('\n');
        steps.push(
          `${block.is_error ? 'Error from' : 'Result of'} ${toolNames.get(block.tool_use_id) ?? 'a tool'}:\n${clipInFlightText(result, IN_FLIGHT_TAIL_LIMITS.toolResult)}`
        );
      }
    } else if (role === MessageRole.Assistant) {
      if (text.trim()) {
        steps.push(
          `The main agent wrote:\n${clipInFlightText(text, IN_FLIGHT_TAIL_LIMITS.text)}`
        );
      }
      for (const block of blocks) {
        if (block.type !== MessageContentBlockType.ToolUse) continue;
        toolNames.set(block.id, block.name);
        const status = answeredToolUseIds.has(block.id)
          ? 'finished'
          : 'still running';
        steps.push(
          `The main agent called ${block.name} (${status}) with ${clipInFlightText(JSON.stringify(block.input ?? {}), IN_FLIGHT_TAIL_LIMITS.toolInput)}`
        );
      }
    }
  }
  if (steps.length === 0) return undefined;
  let omitted = 0;
  while (
    steps.length > 2 &&
    steps.join('\n\n').length > IN_FLIGHT_TAIL_LIMITS.total
  ) {
    steps.splice(1, 1);
    omitted++;
  }
  if (omitted > 0) {
    steps.splice(1, 0, `[${omitted} earlier steps omitted]`);
  }
  return steps.join('\n\n');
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
  folderTrusted: boolean;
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

/** The message events among copied transcript lines, in order. */
function parseCopiedMessageEvents(
  lines: readonly string[]
): DroidMessageEvent[] {
  return lines.flatMap((line) => {
    const { event } = parseSessionJsonlLine(line);
    return event?.type === 'message' ? [event] : [];
  });
}

/**
 * Whether `lines`, split from newline-terminated events, end with a history
 * transfer's marker.
 */
function endsWithHistoryMarker(lines: readonly string[]): boolean {
  const [last, end] = lines.slice(-2);
  if (!last || end !== '') return false;
  const { event } = parseSessionJsonlLine(last);
  return (
    event?.type === 'message' &&
    getSharedCopyMarkerKind(event.id) === SharedCopyMarkerKind.History
  );
}

/**
 * The results recovery writes for a dead run's nested Script calls, for the
 * calls `calls` that the message events `copied` of a copy leave open: the
 * run that would answer them writes to the session they were copied from.
 * Each result is stamped as an append to the rows before it stamps it, and
 * they follow the copy's last message in a chain.
 *
 * A result answers the call a load names by it. They are returned only when
 * the load's naming of `copied` then the results gives each as the first
 * answer of one call, a Script's nested one. Otherwise, and when a load
 * cannot read the rows, none are.
 */
function interruptedScriptCallResults(
  copied: readonly DroidMessageEvent[],
  calls: readonly string[]
): DroidMessageEvent[] {
  if (calls.length === 0) return [];
  let maxSeq = copied.reduce<number | undefined>(
    (max, { seq }) => (seq === undefined ? max : Math.max(max ?? seq, seq)),
    undefined
  );
  let parentId = copied.findLast(
    (event) => !isForkSidebandMessage(event.message)
  )?.id;
  const timestamp = new Date().toISOString();
  const results: DroidMessageEvent[] = [];
  for (const toolUseId of calls) {
    const id = generateUUID();
    maxSeq = nextMessageSeq(maxSeq, copied.length + results.length);
    results.push({
      type: 'message',
      id,
      timestamp,
      message: convertFactoryDroidMessageToLocallyPersistedMessage(
        createInterruptedResultMessage(
          id,
          toolUseId,
          TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
          undefined
        )
      ),
      seq: maxSeq,
      parentId,
    });
    parentId = id;
  }
  try {
    const named = canonicalizeToolCallIds(
      [...copied, ...results].map(convertMessageEventToFactoryDroidMessage)
    );
    const answers = findToolAnswers(named);
    // Per result, whether each call it is the first answer of is nested.
    const answered = results.map((): boolean[] => []);
    for (const { content } of named) {
      for (const block of content) {
        if (block.type !== MessageContentBlockType.ToolUse) continue;
        const row = answers.get(block.id)?.messageIndex ?? -1;
        answered[row - copied.length]?.push(
          block.scriptExecution !== undefined
        );
      }
    }
    return answered.every((nested) => nested.length === 1 && nested[0])
      ? results
      : [];
  } catch (error) {
    logWarn('[Session] Left a copy without interrupted Script results', {
      errorName: getErrorKind(error),
    });
    return [];
  }
}

/**
 * Imported transcript lines with every document block's `path` removed. The
 * path names a file on the machine that wrote the transcript, and a load reads
 * whatever an empty PDF's path names, so only processFileAttachments may set
 * one.
 */
function withoutImportedDocumentPaths(events: string): string {
  return events
    .split('\n')
    .map((line) => {
      if (!line) return line;
      const row = PersistedMessageBlocksRowSchema.safeParse(
        parseSessionJsonlLine(line).event
      );
      if (!row.success) return line;
      let hadPath = false;
      const content = row.data.message.content.map((block) => {
        const document = PersistedDocumentPathBlockSchema.safeParse(block);
        if (!document.success) return block;
        hadPath = true;
        const { path: _path, ...source } = document.data.source;
        return { ...document.data, source };
      });
      return hadPath
        ? escapeJsonLineSeparators(
            JSON.stringify({
              ...row.data,
              message: { ...row.data.message, content },
            })
          )
        : line;
    })
    .join('\n');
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
  return { ...params, title: title || params.title, tags };
}

/** What an orchestrator's tag says about its machines, to compare writes. */
function missionMachinesKey(
  identity: MissionV2SessionTagMetadata | undefined
): string {
  return isMissionV2Lead(identity)
    ? JSON.stringify([
        identity.machines,
        identity.removedMachines,
        identity.defaultMachineLabel,
      ])
    : '';
}

export class SessionService implements SessionLike {
  private providerRoutingTurnId: string | undefined;

  private providerRoutingTurnActive = false;

  private providerRoutingSessionId: string | null = null;

  private providerRoutingFailoverState = new ProviderRoutingFailoverState();

  private currentSessionId: string | null = null;

  /**
   * The Script worker start record as last adopted. Only a running turn
   * adopts it, never a change of the current session: a turn can outlive a
   * session switch, and its request must keep the mode it was assembled in.
   */
  private scriptWorkerStart: ReplWorkerStartRecord = {
    available: true,
    lastFailure: 0,
  };

  /**
   * Counts the times `currentSessionId` changed hands. A caller that captures
   * it can tell a session that was replaced apart from one that was not; the
   * id alone cannot, since a session can be replaced and later made current
   * again.
   */
  private currentSessionGeneration = 0;

  /** Requests to make another session current that have not settled yet. */
  private pendingSessionSwitches = 0;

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

  /**
   * The current session's persisted message ids, each with the seq of its
   * transcript record when one is known.
   */
  private persistedMessageSeqs = new Map<string, number | undefined>();

  /**
   * The appends a full disk holds for each session: those issued behind the
   * one waiting at the disk, in issue order, and a promise for the step the
   * last of them settles. A session has an entry only from an append's first
   * full-disk error until then, so with room on the disk every append writes
   * in its caller's step. The entry keeps the deadline it began under, which
   * bounds every append it holds.
   */
  private heldMessageWrites = new Map<string, HeldMessageWrites>();

  /**
   * The deadline of the full-disk episode under way: set when a full disk
   * first holds an append, in any session, and dropped once it holds none.
   * A deadline that has passed stays until the next turn, so until then an
   * append the full disk refuses fails at once instead of waiting again.
   */
  private messageWriteDeadline?: AbortSignal;

  /**
   * Aborted while appends must not wait for disk space: by Stop, or by a
   * turn refused on a full disk. One latch serves every session, so it
   * reaches an append issued before the current session changed and one
   * queued or issued after the abort, until the next turn replaces it.
   */
  private messageWriteStop = new AbortController();

  /** Aborted once, as the worker starts to exit. Nothing replaces it. */
  private readonly diskWaitsEnded = new AbortController();

  private transcriptFrozen = false;

  /** Reaction changes this process recorded, in any session. */
  private messageReactionChanges = 0;

  /** Sessions whose loaded reaction list was already queued for Cloud Sync. */
  private readonly resyncedReactionSessionIds = new Set<string>();

  /**
   * The reaction changes of the last transcript read, in order. Read once per
   * session load, then kept current from each locked write, so answering a
   * client or noting changes for Droid does not rescan the transcript.
   */
  private messageReactionsRead:
    | {
        sessionPath: string;
        events: Promise<MessageReactionEvent[]>;
      }
    | undefined;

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
   * Droid-status posts for a session enter cloud sync one at a time, in the
   * order they were made, even when one waits on registration. Cloud sync
   * sends them in that order and folds a queued one into the newest, so a
   * post never waits on the answer to the one before it: an exit then hands
   * off the latest status even while an earlier one is unanswered. Keyed by
   * session so a switch away and back keeps the first session's posts ahead
   * of its later ones.
   */
  private readonly droidStatusLanes = new Map<
    string,
    {
      /** Posts not yet answered; the lane is pruned once none are left. */
      inFlight: number;
      /** Settles once the latest post has entered cloud sync. */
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

  /**
   * Whether a session is owed background work it started itself (background
   * Execute commands, Script runs), from the host of its turns.
   */
  private ownBackgroundWorkSource?: (sessionId: string) => boolean;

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
   * Reconciles the Idle the daemon was told with what the session's
   * background work owes it now; the protocol adapter registers it.
   */
  private idleReconciler?: () => void;

  /**
   * Returns true when the current session is a hidden /btw fork.
   * Cloud sync and auto-title generation should be skipped for such sessions.
   */
  public get isCurrentSessionBtwFork(): boolean {
    return (this.sessionSettings.tags ?? []).some(
      (t) => t.name === SESSION_TAG_BTW_FORK
    );
  }

  /** The main session a /btw side chat was forked from. */
  public getBtwSourceSessionId(): string | undefined {
    return this.sessionSettings.btwSource?.sessionId;
  }

  /** What main was doing past the side chat's fork point, if anything. */
  public getBtwInFlightTail(): string | undefined {
    return this.sessionSettings.btwSource?.inFlightTail;
  }

  /**
   * The main session's request prefix this /btw side chat copied at fork
   * time, when the request targets the model it was captured for and runs in
   * the tool execution mode it was captured in. Callers ask only during a
   * side-chat turn.
   */
  public getRequestPrefixPin(
    modelId: string,
    toolExecutionMode: ToolExecutionMode
  ):
    | (RequestPrefixPin & { reattachedReminders?: readonly string[] })
    | undefined {
    const btwSource = this.sessionSettings.btwSource;
    const prefix = btwSource?.prefix;
    const reason = !prefix
      ? 'no_pin'
      : prefix.modelId !== modelId
        ? 'model_mismatch'
        : prefix.toolExecutionMode !== toolExecutionMode
          ? 'mode_mismatch'
          : PinnedTurnToolsSchema.safeParse(prefix.tools).success
            ? undefined
            : 'invalid_pin';
    if (prefix && reason === undefined) {
      return {
        systemMessage:
          prefix.systemMessage as RequestPrefixPin['systemMessage'],
        tools: prefix.tools as ResolvedTurnTools,
        ...(prefix.reattachedReminders
          ? { reattachedReminders: prefix.reattachedReminders }
          : {}),
      };
    }
    const logKey = `${this.currentSessionId}:${reason}:${modelId}`;
    if (this.lastUnusedRequestPrefixPinLogKey !== logKey) {
      this.lastUnusedRequestPrefixPinLogKey = logKey;
      logInfo('[Prompt-Caching] Side chat prefix pin unused', {
        sessionId: this.currentSessionId ?? undefined,
        baseSessionId: btwSource?.sessionId,
        reason,
      });
    }
    return undefined;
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
  private isSessionCloudSyncExcludedAt(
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

  // Posted before any client listens to the session, so the TUI shows it and
  // exec prints it from here.
  private createModelFallbackNotice: FactoryDroidMessage | undefined;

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

  private lastUnusedRequestPrefixPinLogKey: string | undefined;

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
    const previous = this.sessionSettings.codeChannelDiff;
    this.sessionSettings.codeChannelDiff = config;
    try {
      this.saveSessionSettings({
        async: false,
        shouldSyncToCloud: false,
        throwOnSyncError: true,
      });
    } catch (error) {
      this.sessionSettings.codeChannelDiff = previous;
      throw error;
    }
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

  /**
   * The session whose reasoning levels this process mirrors from its daemon,
   * which reports a level with none saved as the model's default; a save
   * from the mirror keeps the levels on disk.
   */
  private daemonMirroredEffortSessionId: string | null = null;

  // Token usage tracking for the current session
  private sessionTokenUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    thinkingTokens: 0,
    factoryCredits: 0,
  };

  // The latest main-conversation call's usage (not accumulated), which the
  // context meter shows. One-shot requests never write it.
  private lastCallTokenUsage: LastCallTokenUsage =
    createEmptyLastCallTokenUsage();

  // Whether the session's token counts include managed-inference counts: a
  // proxied call reported them instead of withholding them. Until then the
  // counts cover only BYOK calls.
  private hasManagedCounts = false;

  // Context size the agent loop estimated for the latest call whose token
  // counts the Factory proxy withheld. Sizes the meter in place of the zeroed
  // counts; in memory only. Cleared when a later call reports counts.
  private withheldLastCallContextTokens: number | undefined;

  // Running per-request time-to-first-token accumulator (ms) for the current
  // run. Kept in memory only and surfaced as a mean for exec/eval metrics; a
  // running (sum, count) avoids retaining every sample for the process lifetime.
  private ttftSumMs = 0;

  private ttftCount = 0;

  private sessionTokenUsageTimer: NodeJS.Timeout | null = null;

  private disposed = false;

  /** Set by a host's stop: this service starts no SessionStart run again. */
  private sessionStartHooksStopped = false;

  private readonly heldCreateSources = new Map<string, HeldCreateSource>();

  private readonly sessionStartHookExecutions =
    new Set<SessionStartHookExecution>();

  /** How many reads of the session parts' exports have started. */
  private sessionExportsReads = 0;

  private lastSessionTokenUsageJson = '';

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

  // SessionStart hook context for the next user-submitted turn, filed under
  // the session that was current when it arrived.
  private readonly pendingSessionStartContext = new Map<
    string | null,
    string
  >();

  // The reason of a session entry's SessionStart stop (`continue: false`) for
  // the session's next prompt, filed like the context above.
  private readonly pendingSessionStartStop = new Map<string | null, string>();

  // Guard to prevent SessionEnd hooks from firing twice (e.g. /quit direct call + shutdown coordinator)
  private sessionEndHooksExecuted: boolean = false;

  // Autonomy a run gives the session it entered, kept out of saved settings
  // so one run's elevation is never saved. It lasts until the session is
  // entered again (`setCurrentSessionId`) or an explicit level change
  // replaces it; an explicit interaction-mode change saves the new mode with
  // the saved level and moves this override onto the new mode at its run
  // level. The confirmation bypass and the Missions 1.0 elevation are not
  // stored here: `getAutonomyLevel` derives their High base from the bypass
  // flag and the session's mission kind, within the organization's current
  // maximum.
  private runAutonomy: SessionAutonomy | undefined;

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
      const resolved = resolveInteractionSettingsWithLegacyFallback(
        {
          interactionMode: svc.getInteractionMode(),
          autonomyLevel: svc.getAutonomyLevel(),
          autonomyMode: svc.getAutonomyMode(),
        },
        getManagedMaxAutonomyLevel()
      );
      const mode = resolved.interactionMode ?? DroidInteractionMode.Auto;
      const level = resolved.autonomyLevel ?? AutonomyLevel.Off;

      this.sessionSettings.autonomyLevel = level;
      this.sessionSettings.interactionMode = mode;
      this.sessionSettings.autonomyMode = deriveAutonomyMode(mode, level);
      // Snapshot what startup derived so a later cloud session-defaults
      // arrival can tell "still on startup defaults" from "user or loaded
      // session changed autonomy" and only re-derive the former.
      this.autonomyDefaultsSnapshot = {
        autonomyLevel: level,
        interactionMode: mode,
        autonomyMode: this.sessionSettings.autonomyMode,
      };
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
    if (this.isOnAutonomyDefaults(this.sessionSettings)) {
      this.initializeAutonomyFromGlobalDefaults();
    }
  }

  private isOnAutonomyDefaults(settings: SessionSettings): boolean {
    const snapshot = this.autonomyDefaultsSnapshot;
    return (
      snapshot !== null &&
      settings.autonomyLevel === snapshot.autonomyLevel &&
      settings.interactionMode === snapshot.interactionMode &&
      settings.autonomyMode === snapshot.autonomyMode
    );
  }

  /**
   * This process's hold on the active session. Undefined for a session
   * that runs elsewhere and is shown here.
   */
  private activeSessionHold: SessionHold | undefined;

  /**
   * This service's door to a session: runs a transition to `sessionId` as
   * one entry of its process, under a hold taken before the transition's
   * first effect. `setActiveSession` keeps the hold once the session is the
   * active one; a transition that does not get there gives it back, and the
   * active session's hold is left as it was.
   */
  private hostingSession<T>(
    sessionId: string,
    transition: (hold: SessionHold | undefined) => Promise<T>
  ): Promise<T> {
    return enterSession(sessionId, async () => {
      const hold = await holdSessionHost(sessionId);
      try {
        return await transition(hold);
      } finally {
        if (this.activeSessionHold !== hold) {
          hold?.release();
        }
      }
    });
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
   * Title is optional: when a caller has none, the tab shows the default
   * title instead of keeping the previous session's.
   *
   * `hold` is the hold the caller took on the session before its first
   * effect, and becomes this service's from here. The hold on the session
   * left behind is given back once its queued settings writes have landed;
   * each append is an entry of its own, which keeps the session to its end.
   */
  private setActiveSession(params: {
    sessionId: string;
    cwd: string | undefined;
    storageDir?: string;
    hostId?: string;
    title: string | null | undefined;
    historyTruncatedAtCompaction: boolean;
    hold: SessionHold | undefined;
  }): void {
    const previous = this.activeSessionHold;
    this.activeSessionHold = params.hold;
    if (previous) {
      void this.waitForPendingSessionSettingsWrites(previous.sessionId).then(
        () => previous.release()
      );
    }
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
    if (!this.isCurrentSession(sessionId)) {
      this.currentSessionGeneration += 1;
      this.closeResponsesWsSession();
      if (this.currentSessionId) {
        this.releaseHeldDaemonIdle(
          this.currentSessionId,
          DaemonIdleReleaseReason.SessionSwitch
        );
      }
      this.missionAgentChildStatus.currentSessionChanged();
      // A session's exports leave with it, so a read in the next session
      // that does not finish leaves none of this one's behind.
      setAgentSessionExports(new Map());
    }
    const previousSessionId = this.currentSessionId;
    if (previousSessionId && previousSessionId !== sessionId) {
      void this.releaseMissionAgentChildren(previousSessionId);
      getRemoteDelegationService().clearSession(previousSessionId);
    }
    this.currentSessionId = sessionId;
    this.daemonMirroredEffortSessionId = null;
    this.runAutonomy = undefined;
    if (previousSessionId) this.pruneDroidStatusLane(previousSessionId);
    // Inside an agent runtime scope this moves the scope's session identity
    // (customer telemetry and connector attribution both read it from the
    // scope); outside one it updates their process-wide ambient ids.
    setCustomerTelemetrySessionId(sessionId);
    setConnectorAmbientSessionId(sessionId);
    getAgentProcessHost().hostSession(sessionId ?? undefined);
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

  /**
   * `reasoningEffort` is saved with the model, `null` removes the saved level,
   * and undefined keeps it.
   */
  public setModel(
    model: string,
    reasoningEffort?: ReasoningEffort | null
  ): void {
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
    this.settleModelSlotChoice({
      slot: 'main',
      previousModel,
      previousConfigured,
      nextModel: effectiveModel,
    });
    if (reasoningEffort) {
      this.sessionSettings.reasoningEffort = reasoningEffort;
    } else if (reasoningEffort === null) {
      delete this.sessionSettings.reasoningEffort;
    }
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    this.emitSessionSettingsChanged();
  }

  /**
   * What choosing `nextModel` for a slot changes beyond the slot itself: the
   * refusal pin, the slot's Droid Core restore record, a routed pick the
   * configured routers no longer cover, the held idle prompt-cache prefixes,
   * and, after a provider switch, the environment snapshot.
   */
  private settleModelSlotChoice({
    slot,
    previousModel,
    previousConfigured,
    nextModel,
  }: {
    slot: 'main' | 'spec';
    previousModel: string | undefined;
    previousConfigured: string | undefined;
    nextModel: string;
  }): void {
    this.sessionSettings.refusalPin = undefined;
    this.releaseStandardModelToRestoreUnlessDroidCore(slot, nextModel);
    this.invalidateFactoryRouterPickOnModelChange({
      previousConfigured,
      nextConfigured: nextModel,
      otherSlotConfigured:
        slot === 'main'
          ? this.sessionSettings.specModeModel
          : this.sessionSettings.model,
    });
    if (
      this.currentSessionId &&
      this.isProviderChangingModelSwitch(previousModel, nextModel)
    ) {
      this.markSystemInfoRefreshNeeded();
    }
    releaseAllIdlePromptCachePrefixes();
  }

  private validateSelectedModelAccess(modelId: string): ModelValidationResult {
    const settingsService = getSettingsService();
    return this.isViewingRemoteSession()
      ? settingsService.validateRemoteSessionModelAccess(modelId)
      : settingsService.validateModelAccess(modelId);
  }

  /** Saved as picked: a turn fits it to whichever model runs. */
  public setReasoningEffort(effort: ReasoningEffort): void {
    this.sessionSettings.reasoningEffort = effort;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    releaseAllIdlePromptCachePrefixes();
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
  private syncAutomationSkillSource(automationId: string | undefined): void {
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

  private static getAutomationRunId(
    tags: SessionTag[] | undefined
  ): string | undefined {
    const runTag = tags?.find(
      (tag) =>
        tag.name === 'automation' &&
        String(tag.metadata?.type ?? '') === 'run' &&
        tag.metadata?.automationId !== undefined
    );
    return runTag ? String(runTag.metadata?.automationId) : undefined;
  }

  /**
   * Appends artifacts the session created (see `SessionArtifact`) to the
   * current session, deduping by id. Persists to the session's settings file
   * and syncs the cumulative list to the session's cloud record. PRs recorded
   * as created or updated reach PR auto-fix, and created ones a delegation's
   * surface, only when `subscribePullRequests` says their reporter can be
   * trusted to have seen that happen.
   */
  public recordSessionArtifacts(
    sessionId: string,
    artifacts: readonly SessionArtifact[],
    { subscribePullRequests = false }: { subscribePullRequests?: boolean } = {}
  ): void {
    if (!this.currentSessionId || this.currentSessionId !== sessionId) return;
    if (artifacts.length === 0) return;
    const previousArtifacts = this.sessionSettings.artifacts;
    const merged = mergeSessionArtifacts(previousArtifacts, artifacts);
    const createdPullRequests = findNewlyCreatedPullRequests(
      previousArtifacts,
      merged.artifacts
    );
    // Writes subscribe even when nothing new was recorded: a repeat write
    // retries a failed subscribe or takes the PR back from another agent.
    if (subscribePullRequests && this.isCurrentSessionCloudSyncEligible) {
      this.subscribePullRequestsToAutofix(sessionId, {
        created: createdPullRequests,
        updated: findWrittenPullRequests(artifacts, merged.artifacts),
      });
    }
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
    } else if (!this.isCurrentSessionCloudSyncExcluded) {
      // Pull request links are session metadata, so they still reach the
      // session's record while its contents don't. A snapshot the server
      // refuses falls back to them in the cloud sync queue.
      void getCloudSyncService().syncSessionPullRequestLinks(
        sessionId,
        merged.artifacts
      );
    }
    if (createdPullRequests.length > 0) {
      for (const artifact of createdPullRequests) {
        const parsed = parseSessionArtifactPullRequest(artifact);
        CustomerMetrics.addToCounter(MetricName.GIT_PULL_REQUESTS, 1, {
          [AttributeName.SESSION_ID]: sessionId,
          [AttributeName.PR_URL]: parsed?.url ?? artifact.url,
          ...(parsed && {
            [AttributeName.PR_NUMBER]: String(parsed.number),
            [AttributeName.REPO_HOST]: parsed.host,
            [AttributeName.REPO_NAME]: parsed.repositoryPath,
          }),
        });
      }
      void getPrService().refresh();
    }
    if (subscribePullRequests) {
      this.postLifecycleCreatedPullRequests(sessionId, createdPullRequests);
    }
    // Clients hold artifacts as session state, so ship the cumulative list
    // rather than making them reload the session or parse tool results.
    agentEventBus.emit(AgentEvent.SettingsUpdated, {
      settings: { artifacts: [...merged.artifacts] },
      sessionId,
    });
  }

  /**
   * Whether PRs this session writes to, rather than creates, are subscribed
   * to PR auto-fix. Writes go through their own route; an older backend
   * without it answers 404, which counts as no subscription.
   */
  public canSubscribeWrittenPullRequests(sessionId: string): boolean {
    return (
      this.currentSessionId === sessionId &&
      this.isCurrentSessionCloudSyncEligible &&
      isMissionV2AgentSession(this.sessionSettings.tags)
    );
  }

  /**
   * Subscribes the GitHub PRs and GitLab MRs this mission agent just created
   * or wrote to. A PR it only wrote to starts off, so a PR someone else opened
   * is never auto-fixed until the user turns it on.
   */
  private subscribePullRequestsToAutofix(
    sessionId: string,
    {
      created,
      updated,
    }: {
      created: readonly SessionArtifact[];
      updated: readonly SessionArtifact[];
    }
  ): void {
    if (
      (created.length === 0 && updated.length === 0) ||
      !isMissionV2AgentSession(this.sessionSettings.tags)
    ) {
      return;
    }
    const consent = this.getCloudSyncConsent();
    for (const artifact of created) {
      void getCloudSyncService().subscribePrAutofix(sessionId, artifact.url, {
        consent,
      });
    }
    if (!this.canSubscribeWrittenPullRequests(sessionId)) return;
    for (const artifact of updated) {
      void getCloudSyncService().subscribePrAutofix(sessionId, artifact.url, {
        consent,
        startsOff: true,
      });
    }
  }

  /**
   * Tells a lifecycle-enrolled delegation's surface about PRs the session just
   * created, so the thread can show and follow them. Rides the lifecycle
   * stream, which reports regardless of the cloud-session-sync setting.
   */
  private postLifecycleCreatedPullRequests(
    sessionId: string,
    created: readonly SessionArtifact[]
  ): void {
    if (created.length === 0 || this.isCurrentSessionCloudSyncExcluded) {
      return;
    }
    const tag = getRemoteDelegationLifecycleTag(this.sessionSettings.tags);
    if (!tag) {
      return;
    }
    for (const artifact of created) {
      void getRemoteDelegationService().postPullRequestCreated(
        { sessionId, tag },
        artifact.url
      );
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

  public setTags(
    incomingTags: SessionTag[] | undefined,
    { missionMachineEdit = false }: { missionMachineEdit?: boolean } = {}
  ): void {
    this.writeTags(
      this.keepMissionV2UserMessaging(
        this.keepMissionV2FlagsOn(
          missionMachineEdit
            ? incomingTags
            : keepMissionV2MachineMetadata({
                currentTags: this.sessionSettings.tags,
                incomingTags,
              })
        )
      )
    );
  }

  private writeTags(tags: SessionTag[] | undefined): void {
    logInfo('[SessionService] setTags called', {
      sessionId: this.currentSessionId ?? undefined,
      count: tags?.length ?? 0,
    });
    const previousIdentity = getMissionV2SessionTagMetadata(
      this.sessionSettings.tags
    );
    const nextIdentity = getMissionV2SessionTagMetadata(tags);
    // A lead loaded from before baselines existed keeps the machines it was
    // prompted with, so an edit written here is announced rather than
    // rendered. A write that leaves the machines alone captures nothing: the
    // next edit or request captures, keyed to the lead's latest compaction
    // summary, which this write can't read.
    if (
      !this.sessionSettings.missionMachinesPromptBaseline &&
      missionMachinesKey(previousIdentity) !== missionMachinesKey(nextIdentity)
    ) {
      this.captureMissionMachinesPromptBaseline();
    }
    const previousTags = this.sessionSettings.tags;
    const previousBaseline = this.sessionSettings.missionMachinesPromptBaseline;
    const previousBtwSource = this.sessionSettings.btwSource;
    // The agent slot is released before the save, so a failed save must put
    // the record back for the next turn's restore to retry.
    const previousStandardModelsToRestore =
      this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable;
    this.sessionSettings.tags = tags;
    // A session that becomes a lead here starts from these machines.
    if (!isMissionV2Lead(previousIdentity)) {
      this.captureMissionMachinesPromptBaseline();
    }
    if (
      previousIdentity?.kind === MissionV2SessionKind.Orchestrator &&
      nextIdentity?.kind === MissionV2SessionKind.Orchestrator &&
      previousIdentity.agentModel !== nextIdentity.agentModel
    ) {
      this.releaseStandardModelToRestoreUnlessDroidCore(
        'agent',
        nextIdentity.agentModel
      );
    }
    // A promoted side chat builds its own prefix from here on.
    if (!hasBtwForkSessionTag(tags)) {
      delete this.sessionSettings.btwSource;
    }
    if (this.currentSessionId) {
      // Tags include worker outcomes. A settings RPC must not acknowledge
      // them before they are durable: its owner may immediately close us.
      try {
        this.saveSessionSettings({
          async: false,
          shouldSyncToCloud: true,
          throwOnSyncError: true,
        });
      } catch (error) {
        this.sessionSettings.tags = previousTags;
        this.sessionSettings.missionMachinesPromptBaseline = previousBaseline;
        this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable =
          previousStandardModelsToRestore;
        this.emitStandardRestorePending();
        if (previousBtwSource !== undefined) {
          this.sessionSettings.btwSource = previousBtwSource;
        }
        throw error;
      }
    }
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
    this.syncAutomationSkillSource(
      SessionService.getAutomationRunId(this.sessionSettings.tags)
    );
  }

  private captureMissionMachinesPromptBaseline(recapture?: {
    compactionSummaryId: string;
  }): MissionMachinesPromptBaseline | undefined {
    if (this.sessionSettings.missionMachinesPromptBaseline && !recapture) {
      return this.sessionSettings.missionMachinesPromptBaseline;
    }
    const identity = getMissionV2SessionTagMetadata(this.sessionSettings.tags);
    if (!isMissionV2Lead(identity)) return undefined;
    // Tag entries also carry execution fields, and the stored baseline keeps
    // whatever fields it is given, so copy only what the prompt reads.
    // A removal's target is opaque, so a kind this version doesn't know stays.
    const promptTarget = (target: { kind: string }) =>
      MissionRemoteMachineTargetInputSchema.safeParse(target).data ?? {
        kind: target.kind,
      };
    this.sessionSettings.missionMachinesPromptBaseline = {
      machines: (identity.machines ?? []).map((machine) => {
        const addedBy = getMissionMachineAddedBy(machine);
        return {
          label: machine.label,
          target: promptTarget(machine.target),
          description: machine.description,
          ...(addedBy && { addedBy }),
        };
      }),
      defaultMachineLabel: identity.defaultMachineLabel,
      // The target, and an environment's size, tell a cancelled or
      // superseded removal apart.
      removedMachines: (identity.removedMachines ?? []).map(
        ({ label, mode, deadline, target }) => ({
          label,
          mode,
          deadline,
          target: promptTarget(target),
        })
      ),
      compactionSummaryId: recapture?.compactionSummaryId,
      capturedAt: Date.now(),
    };
    return this.sessionSettings.missionMachinesPromptBaseline;
  }

  /**
   * The machines this lead's Machines prompt section shows, or undefined
   * outside a lead. Render that section and diff machine
   * notices against this, not the live tag, which machine edits change.
   *
   * Not a pure read: the first call for a session with no stored baseline
   * captures one from the current tag and persists it synchronously, to cloud
   * sync too when it is on, so a restart renders the same section. A failed
   * write is logged and this process keeps the capture.
   */
  public getMissionMachinesPromptBaseline():
    | MissionMachinesPromptBaseline
    | undefined {
    const previous = this.sessionSettings.missionMachinesPromptBaseline;
    const baseline = this.captureMissionMachinesPromptBaseline();
    if (!previous && baseline) {
      // Persisted before first use so a restart renders the same Machines
      // section; a failed write is logged and this process keeps the capture.
      this.saveSessionSettings({ async: false, shouldSyncToCloud: true });
    }
    return baseline
      ? this.sessionSettings.missionMachinesPromptBaseline
      : undefined;
  }

  /** The stored Machines prompt baseline, without capturing one. */
  public peekMissionMachinesPromptBaseline():
    | MissionMachinesPromptBaseline
    | undefined {
    return this.sessionSettings.missionMachinesPromptBaseline;
  }

  /**
   * Captures an orchestrator's Machines prompt baseline again from the
   * current tag when `compactionSummaryId` is a summary it was not captured
   * at. The summary drops the machines notices sent before it, so from there
   * the section itself shows the machines in effect. Persisted like a first
   * capture. `sessionId` is the session the summary belongs to; once
   * another session is current, the summary is not this one's and nothing is
   * captured.
   */
  public syncMissionMachinesPromptBaseline(
    compactionSummaryId: string | undefined,
    sessionId: string
  ): void {
    if (
      compactionSummaryId === undefined ||
      this.currentSessionId !== sessionId ||
      this.sessionSettings.missionMachinesPromptBaseline
        ?.compactionSummaryId === compactionSummaryId
    ) {
      return;
    }
    if (this.captureMissionMachinesPromptBaseline({ compactionSummaryId })) {
      this.saveSessionSettings({ async: false, shouldSyncToCloud: true });
    }
  }

  /**
   * Captures the Machines prompt baseline of a lead loaded from before
   * baselines existed, keyed to its latest compaction summary, so the next
   * request keeps the machines it was prompted with instead of taking that
   * summary for a new one. Call before a machine edit: the edit is then
   * announced. Does nothing once a baseline exists; a summary that can't be
   * read leaves the capture to `setTags`.
   */
  public async captureLegacyMissionMachinesPromptBaseline(): Promise<void> {
    if (this.sessionSettings.missionMachinesPromptBaseline) return;
    const identity = getMissionV2SessionTagMetadata(this.sessionSettings.tags);
    if (identity?.kind !== MissionV2SessionKind.Orchestrator) return;
    const sessionId = this.currentSessionId;
    let latest: CompactionStateEvent | null;
    try {
      latest = await this.loadLatestCompactionSummary();
    } catch (error) {
      logWarn('[SessionService] Could not read the latest compaction summary', {
        sessionId: sessionId ?? undefined,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return;
    }
    // Another session loaded during the read has a summary of its own, and
    // a request or another edit may have captured one meanwhile.
    if (
      this.currentSessionId !== sessionId ||
      this.sessionSettings.missionMachinesPromptBaseline
    ) {
      return;
    }
    if (latest) {
      if (sessionId)
        this.syncMissionMachinesPromptBaseline(latest.id, sessionId);
    } else {
      this.getMissionMachinesPromptBaseline();
    }
  }

  /**
   * A lead whose tool settings leave out MessageUser cannot post, so it
   * falls back to plain chat for good: without the stamp its prompt and
   * reminders stop asking for MessageUser and every client shows its prose.
   */
  private withMissionV2ToolMessagingIfUsable(
    tags: SessionTag[] | undefined,
    {
      disabledToolIds = [],
      restrictToolIds = [],
    }: { disabledToolIds?: string[]; restrictToolIds?: string[] }
  ): SessionTag[] | undefined {
    if (!isMissionV2ToolMessagingOn(getMissionV2SessionTagMetadata(tags))) {
      return tags;
    }
    const tools = [messageUserTool];
    const identifierMap = buildIdentifierMap(tools);
    const namesMessageUser = (raw: string) =>
      resolveToolsByIdentifier(raw, identifierMap, tools).length > 0;
    const removed =
      disabledToolIds.some(namesMessageUser) ||
      (restrictToolIds.length > 0 && !restrictToolIds.some(namesMessageUser));
    return removed ? withoutMissionV2UserMessaging(tags) : tags;
  }

  public patchTags(patch: SessionTagPatch): void {
    this.setTags(applySessionTagPatch(this.sessionSettings.tags, patch));
  }

  /**
   * How a lead reaches the human is decided once, when its session is
   * created (see withMissionV2Identity), so a settings update of the same
   * workstream keeps it, or keeps it absent.
   */
  private keepMissionV2UserMessaging(
    tags: SessionTag[] | undefined
  ): SessionTag[] | undefined {
    const previous = getMissionV2SessionTagMetadata(this.sessionSettings.tags);
    const next = getMissionV2SessionTagMetadata(tags);
    if (next?.kind !== MissionV2SessionKind.Orchestrator) return tags;
    const kept =
      previous?.kind === MissionV2SessionKind.Orchestrator &&
      previous.missionId === next.missionId
        ? previous.userMessaging
        : undefined;
    if (next.userMessaging === kept) return tags;
    return applySessionTagPatch(tags, {
      [MISSION_V2_SESSION_TAG]: { userMessaging: kept ?? null },
    });
  }

  /**
   * Ledger, CVE remediation and outcome evidence never turn off. A whole tag
   * list built from a copy taken before one was turned on elsewhere, or a
   * patch that clears it, keeps it on.
   */
  private keepMissionV2FlagsOn(
    tags: SessionTag[] | undefined
  ): SessionTag[] | undefined {
    const previous = getMissionV2SessionTagMetadata(this.sessionSettings.tags);
    const next = getMissionV2SessionTagMetadata(tags);
    if (next?.missionId !== previous?.missionId) {
      return tags;
    }
    let kept = tags;
    if (isMissionV2LedgerOn(previous) && !isMissionV2LedgerOn(next)) {
      const ledgerPatch = missionV2LedgerPatch(kept);
      if (ledgerPatch) kept = applySessionTagPatch(kept, ledgerPatch);
    }
    if (
      isMissionV2CveRemediationOn(previous) &&
      !isMissionV2CveRemediationOn(next)
    ) {
      const cveRemediationPatch = missionV2CveRemediationPatch(kept);
      if (cveRemediationPatch) {
        kept = applySessionTagPatch(kept, cveRemediationPatch);
      }
    }
    if (isMissionV2EvidenceOn(previous) && !isMissionV2EvidenceOn(next)) {
      const evidencePatch = missionV2EvidencePatch(kept);
      if (evidencePatch) kept = applySessionTagPatch(kept, evidencePatch);
    }
    return kept;
  }

  /**
   * Marks the current session for a skill whose runs are attributed to it:
   * the first builtin review skill adds the `code-review` tag, and a CVE
   * remediation skill turns CVE remediation on in an orchestrator. A session
   * droid-action started already carries the review tag with the pass it
   * runs, which is kept. Best effort: the skill runs whether or not its
   * session could be marked.
   */
  public tagSkillInvocation(
    skillName: string,
    location: SkillLocation | undefined
  ): void {
    if (CVE_REMEDIATION_SKILL_NAMES.has(skillName)) {
      this.turnOnMissionV2CveRemediation();
      return;
    }
    if (
      location !== SkillLocation.Builtin ||
      !REVIEW_SKILL_NAMES.has(skillName)
    ) {
      return;
    }
    if (!this.currentSessionId || this.isViewingRemoteSession()) return;
    if (
      this.sessionSettings.tags?.some(
        (tag) => tag.name === SESSION_TAG_CODE_REVIEW
      )
    ) {
      return;
    }
    try {
      this.patchTags({
        [SESSION_TAG_CODE_REVIEW]: {
          source: CODE_REVIEW_SOURCE_BUILTIN_SKILL,
          skill: skillName,
        },
      });
    } catch (error) {
      logWarn('[SessionService] Failed to tag the review skill invocation', {
        cause: error,
        sessionId: this.currentSessionId,
      });
    }
  }

  /**
   * Plugin skills load from any location, so a CVE remediation skill is known
   * by name alone. Only an orchestrator changes: the flag offers the mission's
   * Tasks tab, which shows the orchestrator's board.
   */
  private turnOnMissionV2CveRemediation(): void {
    if (!this.currentSessionId || this.isViewingRemoteSession()) return;
    const tags = this.sessionSettings.tags;
    const cveRemediationPatch = missionV2CveRemediationPatch(tags);
    if (
      !cveRemediationPatch ||
      isMissionV2CveRemediationOn(getMissionV2SessionTagMetadata(tags))
    ) {
      return;
    }
    try {
      this.patchTags(cveRemediationPatch);
    } catch (error) {
      logWarn('[SessionService] Failed to turn on CVE remediation', {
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
          activity: this.readChildLifecycle(sessionId),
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
   * The lead of `identity`'s workstream as {@link findMissionLead} finds it
   * among the sessions saved on this machine.
   */
  public readSavedMissionLead(
    identity: MissionV2SessionTagMetadata
  ): MissionV2LeadTagMetadata | undefined {
    return findMissionLead(identity, (sessionId) =>
      getMissionV2SessionTagMetadata(this.readSavedSessionTagsById(sessionId))
    );
  }

  /**
   * The storage mode of the workstream `identity` belongs to, as its tag and
   * its lead saved here decide it.
   */
  private readMissionStorageMode(
    identity: MissionV2SessionTagMetadata
  ): MissionStorageMode {
    return getMissionStorageMode(
      identity,
      () => this.readSavedMissionLead(identity),
      LOCAL_MACHINE_ID
    );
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
      this.readMissionStorageMode(identity) !==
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
   * The host of this agent's turns registers how to tell whether a session
   * is owed background work it started itself; the returned function
   * unregisters it.
   */
  public registerOwnBackgroundWorkSource(
    source: (sessionId: string) => boolean
  ): () => void {
    this.ownBackgroundWorkSource = source;
    return () => {
      if (this.ownBackgroundWorkSource === source) {
        this.ownBackgroundWorkSource = undefined;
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
   * The protocol adapter registers its reconcile of the Idle the daemon was
   * told; the returned function unregisters it.
   */
  public registerIdleReconciler(reconcile: () => void): () => void {
    this.idleReconciler = reconcile;
    return () => {
      if (this.idleReconciler === reconcile) {
        this.idleReconciler = undefined;
      }
    };
  }

  /**
   * The children the session reports to the daemon as its own work: none for
   * a session other than the current one, or where no protocol adapter
   * publishes on its behalf.
   */
  private daemonChildActivity(sessionId: string): ChildLifecycle {
    return sessionId === this.currentSessionId &&
      this.daemonWorkingStatePublisher !== undefined &&
      this.reportsChildrenToDaemon()
      ? this.readChildLifecycle(sessionId)
      : NO_CHILD_LIFECYCLE;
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

  /**
   * What the session's children hold its published status for. `running`
   * lasts until they owe it no turn: a mission agent must not read idle on
   * the roster before a finished child's completion turn starts, and a run's
   * Idle is terminal, so it also waits for that turn and for the result of a
   * background Script that called Task, which would otherwise start after the
   * run was closed.
   */
  private readChildLifecycle(sessionId: string): ChildLifecycle {
    if (!(this.publishesChildKeptStatus() || this.reportsChildrenToDaemon())) {
      return NO_CHILD_LIFECYCLE;
    }
    const activity = this.backgroundChildActivitySource?.(sessionId);
    const owesWork = activity !== undefined && owesChildWork(activity);
    const waitingForPermission = activity?.waitingForPermission === true;
    if (!isAutomationRunSession(this.sessionSettings.tags)) {
      return {
        // A mission agent also works while its own background commands and
        // Script runs are owed, since their results wake it. An automation
        // run, on either lane, follows its turn and children only.
        running: owesWork || this.ownBackgroundWorkSource?.(sessionId) === true,
        waitingForPermission,
      };
    }
    return {
      running: owesWork,
      // Attention belongs to a mission orchestrator's roster; a run that is
      // not a mission agent has none, so a child's permission wait is only
      // work to it.
      waitingForPermission:
        waitingForPermission && this.publishesMissionAgentStatus(),
    };
  }

  /**
   * The session's direct Task children or own background work may have
   * changed; reads their activity and publishes whatever that changes about
   * the session's status: the working state the daemon is told, then its
   * Idle, then a mission agent's hosted status. An Idle the reconciler tells
   * runs the hosted step first, so one pass can run that step twice; the
   * trackers keep no record of what was reported, so repeats are normal.
   */
  public syncBackgroundChildActivity(parentSessionId: string): void {
    if (parentSessionId !== this.currentSessionId) {
      return;
    }
    this.syncDaemonWorkingState(parentSessionId);
    // The daemon lane goes first: an automation run's Idle ends the run on
    // the daemon, so a re-told Idle must not precede the ExecutingTool that
    // holds it.
    this.idleReconciler?.();
    this.syncHostedChildStatus(parentSessionId);
  }

  /**
   * The hosted lane of {@link syncBackgroundChildActivity}: a mission
   * agent's status follows its children and its own background work. The
   * protocol adapter runs it alone when that work changes the Idle it tells
   * with no child signal.
   */
  public syncHostedChildStatus(parentSessionId: string): void {
    if (!this.publishesChildKeptStatus()) {
      return;
    }
    const action = this.missionAgentChildStatus.childrenChanged({
      sessionId: parentSessionId,
      activity: this.readChildLifecycle(parentSessionId),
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
        this.readMissionStorageMode(identity) !==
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
    // Wrapped so entering does not wait on the answer it hands back.
    const admitted = (accepted: Promise<boolean>) => ({ accepted });
    const enter = async (): Promise<ReturnType<typeof admitted>> => {
      if (afterRegisteredPost && !lane.registered) {
        return admitted(Promise.resolve(false));
      }
      if (needsRegistration) {
        await this.registerMissionV2SessionMetadata();
      }
      lane.registered = true;
      return admitted(
        getCloudSyncService().syncDroidStatus({
          sessionId,
          status,
          processId: pid,
          attention,
        })
      );
    };
    lane.inFlight += 1;
    // An idle lane posts at once; a post behind another enters after it.
    const entered = lane.inFlight === 1 ? enter() : lane.tail.then(enter);
    lane.tail = entered.then(
      () => undefined,
      () => undefined
    );
    const run = entered
      .then(({ accepted }) => accepted)
      .catch((error: unknown) => {
        logWarn('Failed to publish session status', {
          sessionId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return false;
      });
    void run.then(() => {
      lane.inFlight -= 1;
      this.pruneDroidStatusLane(sessionId);
    });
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
      // Reaction changes made while sync was off reached only the transcript.
      this.queueStoredMessageReactions(
        sessionId,
        this.getSessionMessagesPath(sessionId, this.currentSessionStorageDir)
      );
      this.sessionSettings.cloudSyncBackfillPending = undefined;
      this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
    } finally {
      this.missionBackfillRunning = false;
    }
  }

  /**
   * Whether a session's own tag allows Cloud Sync. A session starts its
   * consent from this before anything uploads: an agent follows the
   * orchestrator Cloud Sync that spawn copied, or that it last read, until its
   * next request reads the orchestrator's record. No other session follows
   * another's.
   */
  private static isTaggedMissionCloudSyncAllowed(
    tags: SessionTag[] | undefined
  ): boolean {
    return (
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
        appendTranscriptMetadataRecordSync(sessionPath, record);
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
      this.readMissionStorageMode(identity) !==
        MissionStorageMode.SyncOffMultiMachine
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
      const metadataTitle =
        currentTitle && getSettingsService().isSessionTitleInMetadataAllowed()
          ? sanitizeSessionTitle(currentTitle)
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
  public getSessionTags(sessionId: string): SessionTag[] | undefined {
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
              this.getSessionTags(registration.sessionId) ?? registration.tags,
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
   * session's. A title a person set, here or by another process such as the
   * daemon, carries the time it was set, so the backend keeps whichever
   * rename is newest.
   */
  private refreshSessionMetadata(
    sessionId: string,
    { expedite = false } = {}
  ): void {
    const tags = this.getSessionTags(sessionId);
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
        ...(summary.isSessionTitleManuallySet === true && {
          titleManuallySet: true,
          titleUpdatedAt: summary.sessionTitleUpdatedAt,
        }),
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
        ...(expedite && { expedite }),
      },
      { fillMissionComputerId: false }
    );
  }

  /**
   * The level the next turn runs the main slot at, after organization policy
   * steps a disabled level down. Only for what a turn sends or reports:
   * copying, comparing or saving it would persist the step, so copy the slot
   * into another session with {@link getReasoningEffortToCopy}, and compare
   * or save with {@link getSavedReasoningEffort}. For Auto Model sessions,
   * returns the cached candidate's effort so the engine sees a coherent model
   * and reasoning pair instead of mixing the cached model with the [None] UI
   * effort.
   */
  public getReasoningEffort(): ReasoningEffort {
    return this.resolveMainReasoningEffort().used;
  }

  /**
   * The level the main slot asks of its model, fitted to what the model
   * offers, before organization policy steps it; in an Auto Model session,
   * the cached pick's level.
   */
  public getRequestedReasoningEffort(): ReasoningEffort {
    return this.resolveMainReasoningEffort().requested;
  }

  /**
   * The level a copy of `slot` carries with {@link getModel}, or with
   * {@link getSpecModeModel} for the Spec slot. On Auto Model those name the
   * cached pick, so the copy carries the pick's level; otherwise the slot's
   * saved level, undefined when none is saved so the copy keeps following
   * its model's default.
   */
  public getReasoningEffortToCopy(
    slot: 'main' | 'spec' = 'main'
  ): ReasoningEffort | undefined {
    const routed = this.sessionSettings.effectiveFactoryRouterModel;
    const [model, saved] =
      slot === 'spec'
        ? [
            this.getDisplaySpecModeModel(),
            this.sessionSettings.specModeReasoningEffort,
          ]
        : [this.getDisplayModel(), this.sessionSettings.reasoningEffort];
    return routed && isRouterModel(model) ? routed.reasoningEffort : saved;
  }

  /**
   * The main slot's saved level and the level a turn runs it at. Saved
   * levels are never rewritten for organization policy, so lifting a rule
   * restores the saved level on the next read.
   */
  private resolveMainReasoningEffort(): ResolvedReasoningEffort {
    const configured = this.sessionSettings.model;
    if (configured !== undefined && isRouterModel(configured)) {
      const cached = this.sessionSettings.effectiveFactoryRouterModel;
      if (cached) {
        // Policy is the dispatched model's: a BYOK mapping is not bound by
        // the Factory candidate's restrictions.
        return resolveReasoningEffortForTurn(
          resolveFactoryRouterGenerationModel(cached.modelId),
          cached.reasoningEffort
        );
      }
    }
    return resolveSlotReasoningEffortForTurn(
      this.getDisplayModel(),
      this.sessionSettings.reasoningEffort
    );
  }

  /**
   * The active slot's saved level as a turn on `modelId` runs it, for a
   * retry sent to another model than the slot's own.
   */
  public resolveActiveSlotReasoningEffortForModel(
    modelId: string
  ): ResolvedReasoningEffort {
    return resolveSlotReasoningEffortForTurn(
      modelId,
      this.getActiveModelSlot() === 'specModeModel'
        ? this.sessionSettings.specModeReasoningEffort
        : this.sessionSettings.reasoningEffort
    );
  }

  /**
   * The active slot's saved reasoning level and the level its turn runs at,
   * named for the model the turn is sent to.
   */
  public getActiveResolvedReasoningEffort(): ResolvedReasoningEffort {
    return this.getActiveModelSlot() === 'specModeModel'
      ? this.resolveSpecModeReasoningEffort()
      : this.resolveMainReasoningEffort();
  }

  /** Display companion to {@link getReasoningEffort}; skips the Auto Model → cache translation. */
  public getDisplayReasoningEffort(): ReasoningEffort {
    return (
      this.sessionSettings.reasoningEffort ??
      clampReasoningEffortForModel(this.getDisplayModel(), undefined)
    );
  }

  /** The main level a person chose for this session; undefined when none. */
  public getSavedReasoningEffort(): ReasoningEffort | undefined {
    return this.sessionSettings.reasoningEffort;
  }

  /** The Spec slot's {@link getSavedReasoningEffort}. */
  public getSavedSpecModeReasoningEffort(): ReasoningEffort | undefined {
    return this.sessionSettings.specModeReasoningEffort;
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
      reasoningEffort: this.sessionSettings.reasoningEffort ?? null,
      // Saved autonomy only: a run's or the bypass's elevation ends with the
      // run and must not become the successor's saved level.
      interactionMode: this.getSavedInteractionMode(),
      autonomyLevel: this.getSavedAutonomyLevel(),
      specModeModel: this.sessionSettings.specModeModel ?? undefined,
      specModeReasoningEffort:
        this.sessionSettings.specModeReasoningEffort ?? null,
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
      subagentsInheritSystemPrompt:
        this.sessionSettings.subagentsInheritSystemPrompt,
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
      ...(this.sessionSettings.fusion === true && { fusion: true }),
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
        isFusionWorker: false,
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
    this.daemonMirroredEffortSessionId = this.currentSessionId;

    if (settings.modelId !== undefined) {
      this.sessionSettings.model = settings.modelId;
    }

    if (settings.reasoningEffort !== undefined) {
      this.sessionSettings.reasoningEffort = settings.reasoningEffort;
    }

    if (
      settings.interactionMode !== undefined ||
      settings.autonomyLevel !== undefined
    ) {
      const interactionMode =
        settings.interactionMode ?? this.getSavedInteractionMode();
      const autonomyLevel = applyMaxAutonomyLevel(
        settings.autonomyLevel ?? this.getSavedAutonomyLevel()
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
      this.sessionSettings.specModeReasoningEffort =
        settings.specModeReasoningEffort;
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
    assertMayStart('adoptRemoteSession');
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
      subagentsInheritSystemPrompt: settings.subagentsInheritSystemPrompt,
      tokenUsage: { ...tokenUsage },
    };
    this.sessionTokenUsage = tokenUsage;
    this.hasManagedCounts = mayHoldManagedTokenCounts(tokenUsage);
    this.lastCallTokenUsage = normalizeLastCallTokenUsage(
      snapshot.lastCallTokenUsage
    );
    this.withheldLastCallContextTokens = undefined;
    this.setActiveSession({
      sessionId,
      cwd: snapshot.cwd,
      hostId: snapshot.hostId,
      title: snapshot.session.title,
      historyTruncatedAtCompaction: snapshot.hasOlderMessages ?? false,
      hold: undefined,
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

  /**
   * What a mission's settings are resolved against and stored beside: the
   * saved defaults, the mission's own settings, and its files when its
   * directory exists.
   */
  private async readMissionSettingsBase(
    missionSessionId: string | undefined
  ): Promise<MissionSettingsBase> {
    const globalMissionSettings =
      getSettingsService().getMissionModelSettings();
    const missionFileService = missionSessionId
      ? getMissionFileService(missionSessionId)
      : null;
    const missionFiles =
      missionFileService && (await missionFileService.missionExists())
        ? missionFileService
        : null;
    const cachedMissionSettings =
      missionSessionId &&
      this.currentMissionSettingsMissionId === missionSessionId
        ? this.currentMissionSettings
        : undefined;
    const currentSettings = missionFiles
      ? await missionFiles.readEffectiveModelSettings()
      : (cachedMissionSettings ?? globalMissionSettings);
    return { globalMissionSettings, currentSettings, missionFiles };
  }

  public async updateMissionSettings(
    missionSessionId: string | undefined,
    missionOverrides: MissionModelSettings
  ): Promise<void> {
    const base = await this.readMissionSettingsBase(missionSessionId);
    await this.storeResolvedMissionSettings(
      missionSessionId,
      await this.resolveMissionOverrides(missionOverrides, base),
      base
    );
  }

  /**
   * {@link updateMissionSettings} in two steps, for a caller that must not
   * wait on the network once it has started writing. This step pins aliases
   * and checks each model against organization policy, either of which can
   * wait on an organization refresh, and rejects a model the policy does not
   * allow. It stores nothing. The function it returns stores what was
   * resolved, in the mission's files when its directory exists by then and in
   * this session, and reads and writes local state only.
   */
  public async prepareMissionSettings(
    missionSessionId: string | undefined,
    missionSettings: Required<MissionModelSettings>
  ): Promise<() => Promise<void>> {
    const resolvedSettings = await this.resolveMissionOverrides(
      missionSettings,
      await this.readMissionSettingsBase(missionSessionId)
    );
    return async () =>
      await this.storeResolvedMissionSettings(
        missionSessionId,
        resolvedSettings,
        await this.readMissionSettingsBase(missionSessionId)
      );
  }

  private async resolveMissionOverrides(
    missionOverrides: MissionModelSettings,
    { globalMissionSettings, currentSettings }: MissionSettingsBase
  ): Promise<MissionModelSettings> {
    const settingsService = getSettingsService();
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

    return normalizedOverrides;
  }

  private async storeResolvedMissionSettings(
    missionSessionId: string | undefined,
    resolvedSettings: MissionModelSettings,
    {
      globalMissionSettings,
      currentSettings,
      missionFiles,
    }: MissionSettingsBase
  ): Promise<void> {
    if (missionFiles) {
      await missionFiles.writeModelSettings(resolvedSettings);
      const releasedSlots = (
        [
          ['worker', resolvedSettings.workerModel],
          ['validator', resolvedSettings.validationWorkerModel],
        ] as const
      ).flatMap(([slot, modelId]) =>
        modelId !== undefined && !isDroidCoreModel(modelId) ? [slot] : []
      );
      if (releasedSlots.length > 0) {
        await missionFiles.releaseStandardModelsToRestore(releasedSlots);
        this.setMissionStandardRestorePending(
          (await missionFiles.readStandardModelsToRestore()) !== undefined
        );
      }
    }

    this.setMissionSettings(
      {
        ...globalMissionSettings,
        ...currentSettings,
        ...resolvedSettings,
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
    this.runAutonomy = undefined;
    this.saveAutonomy(
      newInteractionMode,
      applyMaxAutonomyLevel(newAutonomyLevel)
    );
  }

  /** Set the interaction mode (Auto, Spec, or Mission). */
  public setInteractionMode(mode: DroidInteractionMode): void {
    if (
      mode === DroidInteractionMode.Spec &&
      refusesSpecMode(this.sessionSettings.tags)
    ) {
      logInfo('[SessionService] Refused Spec mode for a workstream session');
      return;
    }
    const previousMode = this.getInteractionMode();
    const effectiveMode = this.runAutonomy
      ? this.resolveRunInteractionMode(mode)
      : mode;
    this.owePendingSpecModeReminders(previousMode, effectiveMode);

    if (this.runAutonomy) {
      this.runAutonomy = {
        ...this.runAutonomy,
        interactionMode: effectiveMode,
      };
    }
    this.saveAutonomy(mode, this.getSavedAutonomyLevel());
  }

  /**
   * Set the autonomy level (Off, Low, Medium, High).
   */
  public setAutonomyLevel(level: AutonomyLevel): void {
    this.runAutonomy = undefined;
    this.saveAutonomy(
      this.getSavedInteractionMode(),
      applyMaxAutonomyLevel(level)
    );
  }

  /** The one writer of saved autonomy: never given effective (run or bypass) values. */
  private saveAutonomy(
    interactionMode: DroidInteractionMode,
    autonomyLevel: AutonomyLevel
  ): void {
    this.sessionSettings.interactionMode = interactionMode;
    this.sessionSettings.autonomyLevel = autonomyLevel;
    this.sessionSettings.autonomyMode = deriveAutonomyMode(
      interactionMode,
      autonomyLevel
    );
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    this.emitSessionSettingsChanged();
  }

  // ---------------------------------------------------------------------------
  // Autonomy / interaction mode — getters & derived helpers
  // ---------------------------------------------------------------------------

  /**
   * Owe the model the spec-mode reminder for a change of interaction mode, so
   * its latest mode instruction matches the mode in force.
   */
  private owePendingSpecModeReminders(
    previousMode: DroidInteractionMode,
    mode: DroidInteractionMode
  ): void {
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
  }

  /**
   * Apply a run's autonomy to the current session without saving it. A
   * Missions 1.0 or 2.0 orchestrator keeps Mission mode; only the run's
   * level applies to it, and a Missions 1.0 orchestrator keeps its High base
   * level regardless (`getAutonomyLevel`).
   */
  public setRunAutonomy(autonomy: Readonly<SessionAutonomy>): void {
    if (!this.currentSessionId) {
      this.runAutonomy = undefined;
      return;
    }
    const previousMode = this.getInteractionMode();
    const interactionMode = this.resolveRunInteractionMode(
      autonomy.interactionMode
    );
    this.runAutonomy = {
      interactionMode,
      autonomyLevel: applyMaxAutonomyLevel(autonomy.autonomyLevel),
    };
    this.owePendingSpecModeReminders(previousMode, interactionMode);
  }

  /**
   * The mode a run override takes for a requested mode. It keys on
   * orchestrator identity, decomp metadata (Missions 1.0) or the mission-v2
   * tag (2.0), because an explicit mode change rewrites the saved mode mid-run.
   */
  private resolveRunInteractionMode(
    requested: DroidInteractionMode
  ): DroidInteractionMode {
    const orchestrator =
      this.getDecompSessionType() === DecompSessionType.Orchestrator ||
      getMissionV2SessionKind(this.sessionSettings.tags) ===
        MissionV2SessionKind.Orchestrator;
    if (orchestrator) return DroidInteractionMode.Mission;
    return requested === DroidInteractionMode.Spec &&
      refusesSpecMode(this.sessionSettings.tags)
      ? DroidInteractionMode.Auto
      : requested;
  }

  /** The mode in force: a run override, else the saved mode. */
  public getInteractionMode(): DroidInteractionMode {
    return this.runAutonomy?.interactionMode ?? this.getSavedInteractionMode();
  }

  /**
   * The saved mode. Settings that clients edit and write back, and settings
   * carried into a new session, project this rather than the mode in force.
   */
  public getSavedInteractionMode(): DroidInteractionMode {
    return this.sessionSettings.interactionMode ?? DroidInteractionMode.Auto;
  }

  /**
   * The level confirmations actually run at: the session's own level through
   * `resolveAutonomyLevelInForce`, with the host's bypass and the
   * organization's maximum as they are now. Neither the bypass's elevation
   * nor a Missions 1.0 orchestrator's (`getSessionAutonomyLevel`) is ever
   * saved. The maximum can tighten between the turn-boundary revalidations
   * that persist a clamp, so the stored levels are bounded again on read.
   */
  public getAutonomyLevel(): AutonomyLevel {
    return resolveAutonomyLevelInForce(this.getSessionAutonomyLevel(), {
      bypassesConfirmations: getExecRuntimeConfig().getSkipAllConfirmations(),
      maxAutonomyLevel: getManagedMaxAutonomyLevel(),
    });
  }

  /**
   * `getAutonomyLevel` without the host's confirmation bypass: the level
   * that is the session's own. A program captures this at launch; the bypass
   * belongs to the host and is read when each call is confirmed
   * (`resolveConfirmationSessionPolicy`), so turning it off also ends it
   * for a program that is still running.
   */
  public getSessionAutonomyLevel(): AutonomyLevel {
    return this.isLegacyMissionMode()
      ? clampToManagedMaxAutonomyLevel(AutonomyLevel.High)
      : this.getRequestedAutonomyLevel();
  }

  /**
   * The level this run asks for: the run level when one is set, else the
   * saved level, within the organization's current maximum. It leaves out
   * the elevations `getAutonomyLevel` applies, so a Task child inherits it as
   * its own level and gets the bypass only through its own
   * `skipPermissionsUnsafe`.
   */
  public getRequestedAutonomyLevel(): AutonomyLevel {
    return clampToManagedMaxAutonomyLevel(
      this.runAutonomy?.autonomyLevel ?? this.getSavedAutonomyLevel()
    );
  }

  /**
   * Whether confirmations are skipped: the host asked to bypass them and the
   * organization's current maximum allows the High level that bypass runs
   * at (`getAutonomyLevel`). Under a lower maximum the request is refused
   * and confirmations run at the maximum. Every admission decision reads
   * this, never the host's request alone.
   */
  public skipsConfirmations(): boolean {
    return (
      getExecRuntimeConfig().getSkipAllConfirmations() &&
      clampToManagedMaxAutonomyLevel(AutonomyLevel.High) === AutonomyLevel.High
    );
  }

  /** The saved level; see `getSavedInteractionMode`. */
  public getSavedAutonomyLevel(): AutonomyLevel {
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

  /**
   * `getCurrentAutonomyMode` without the host's confirmation bypass, for a
   * mode that is kept and reported later (a program's launch context, a
   * Task's parent snapshot): `convertAutonomyModeToPermissionMode` applies
   * the bypass when the mode is reported. See `getSessionAutonomyLevel`.
   */
  public getSessionAutonomyMode(): AutonomyMode {
    return deriveAutonomyMode(
      this.getInteractionMode(),
      this.getSessionAutonomyLevel()
    );
  }

  public isSpecMode(): boolean {
    return this.getInteractionMode() === DroidInteractionMode.Spec;
  }

  public isMissionMode(): boolean {
    return this.getInteractionMode() === DroidInteractionMode.Mission;
  }

  /**
   * Missions 1.0 orchestrators take a High base level regardless of the run
   * or saved level; Missions 2.0 orchestrators use the run level when one is
   * set, else the saved level. The organization's current maximum bounds
   * both (see `getAutonomyLevel`).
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
    return this.isAutoRunMode();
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
        return refusesSpecMode(this.sessionSettings.tags)
          ? DroidInteractionMode.Auto
          : DroidInteractionMode.Spec;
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

  /** The spec slot's {@link setModel}. */
  public setSpecModeModel(
    model: string,
    reasoningEffort?: ReasoningEffort | null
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
    this.settleModelSlotChoice({
      slot: 'spec',
      previousModel,
      previousConfigured: previousModel,
      nextModel: effectiveModel,
    });
    if (reasoningEffort) {
      this.sessionSettings.specModeReasoningEffort = reasoningEffort;
    } else if (reasoningEffort === null) {
      delete this.sessionSettings.specModeReasoningEffort;
    }
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    this.emitSessionSettingsChanged();
  }

  /** See {@link setReasoningEffort}. */
  public setSpecModeReasoningEffort(effort: ReasoningEffort): void {
    this.sessionSettings.specModeReasoningEffort = effort;
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
    }
    releaseAllIdlePromptCachePrefixes();
    this.emitSessionSettingsChanged();
  }

  /** The spec slot's {@link getReasoningEffort}: never copy or save it. */
  public getSpecModeReasoningEffort(): ReasoningEffort {
    return this.resolveSpecModeReasoningEffort().used;
  }

  /** See {@link resolveMainReasoningEffort}. */
  private resolveSpecModeReasoningEffort(): ResolvedReasoningEffort {
    const configuredSpecModel =
      this.sessionSettings.specModeModel ??
      getSettingsService().getSpecModeModel();
    if (isRouterModel(configuredSpecModel)) {
      const cached = this.sessionSettings.effectiveFactoryRouterModel;
      if (cached) {
        return resolveReasoningEffortForTurn(
          resolveFactoryRouterGenerationModel(cached.modelId),
          cached.reasoningEffort
        );
      }
    }
    return resolveSlotReasoningEffortForTurn(
      this.hasSpecModeModel() ? configuredSpecModel : this.getDisplayModel(),
      this.sessionSettings.specModeReasoningEffort
    );
  }

  /** Display companion to {@link getSpecModeReasoningEffort}; skips the Auto Model → cache translation. */
  public getDisplaySpecModeReasoningEffort(): ReasoningEffort {
    return (
      this.sessionSettings.specModeReasoningEffort ??
      clampReasoningEffortForModel(
        this.hasSpecModeModel()
          ? this.getDisplaySpecModeModel()
          : this.getDisplayModel(),
        undefined
      )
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
    releaseAllIdlePromptCachePrefixes();
    this.emitSessionSettingsChanged();
  }

  /**
   * Engine-dispatchable model id for the engine to run.
   * For Auto Model sessions: cached pick from `primeForMessage`, with a
   * default fallback if the engine hits this
   * unprimed. UI / status-line / picker / protocol-forwarder callers
   * should use {@link getDisplayModel} instead, which preserves
   * `auto` so clients render "Auto Model".
   */
  public getModel(): string {
    const configured =
      this.sessionSettings.model ?? getSettingsService().getModel();
    if (!isRouterModel(configured)) return configured;
    const resolved = this.resolveRouterDispatchModel();
    return resolved.modelId;
  }

  /**
   * Router cache → concrete dispatch id (BYOK-swapped), or the unprimed
   * fallback.
   */
  private resolveRouterDispatchModel(): {
    modelId: string;
    reasoningEffort?: ReasoningEffort;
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

  /** The slot turns are sent from: spec while Spec mode runs one, else main. */
  private getActiveModelSlot(): ModelSlotLabel {
    return this.isSpecMode() && this.hasSpecModeModel()
      ? 'specModeModel'
      : 'model';
  }

  /** Spec model when spec mode is active+explicit, else main. */
  public getDisplayActiveModel(): string {
    return this.getActiveModelSlot() === 'specModeModel'
      ? this.getDisplaySpecModeModel()
      : this.getDisplayModel();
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
    return this.getActiveModelSlot() === 'specModeModel'
      ? this.getSpecModeModel()
      : this.getModel();
  }

  /**
   * Concrete pick behind a router-configured session, for display surfaces:
   * what a send would use right now, as {@link getModel} resolves it.
   * `undefined` when the active slot is not a router. This is
   * session state only: whether a surface shows it is a display preference
   * (`showRoutedModel`, see {@link isRoutedModelVisibilityEnabled})
   * decided by the presenter, so a preference change never has to travel the
   * session-settings wire.
   */
  public getRoutedModelSelection():
    | { modelId: string; reasoningEffort?: ReasoningEffort }
    | undefined {
    if (!isRouterModel(this.getDisplayActiveModel())) return undefined;
    const resolved = this.resolveRouterDispatchModel();
    return {
      modelId: resolved.modelId,
      ...(resolved.reasoningEffort !== undefined && {
        reasoningEffort: resolveReasoningEffortForTurn(
          resolved.modelId,
          resolved.reasoningEffort
        ).used,
      }),
    };
  }

  public getInheritableActiveModelSelection(): {
    modelId: string;
    reasoningEffort: ReasoningEffort;
  } {
    // The display getters report a held level as saved; a child inherits the
    // level it runs as on the active model.
    if (this.getActiveModelSlot() === 'specModeModel') {
      const modelId = this.getDisplaySpecModeModel();
      return {
        modelId,
        reasoningEffort: clampReasoningEffortForModel(
          modelId,
          this.getDisplaySpecModeReasoningEffort()
        ),
      };
    }

    const modelId = this.getDisplayModel();
    return {
      modelId,
      reasoningEffort: clampReasoningEffortForModel(
        modelId,
        this.getDisplayReasoningEffort()
      ),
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
  public releaseStandardModelToRestore(slot: 'main' | 'spec' | 'agent'): void {
    const record =
      this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable;
    if (!record) return;
    this.setStandardModelsToRestore(
      withoutStandardRestoreSlots(record, { [slot]: true })
    );
  }

  /**
   * A pick of a Standard or custom model replaces the Standard model the
   * Droid Core swap would restore to that slot; another Droid Core model
   * keeps it, so the slot still returns to Standard once usage is available.
   * The swap itself only sets Droid Core models, so it releases nothing
   * here; the restore releases each slot once its Standard model is set.
   * Clearing the Workstreams agent model counts as a pick: agents then
   * follow the orchestrator's model.
   */
  private releaseStandardModelToRestoreUnlessDroidCore(
    slot: 'main' | 'spec' | 'agent',
    modelId: string | undefined
  ): void {
    if (modelId !== undefined && isDroidCoreModel(modelId)) return;
    this.releaseStandardModelToRestore(slot);
  }

  /** Records `folders` as announced to the user; returns those not announced before. */
  public takeUnnotifiedUntrustedFolders(folders: readonly string[]): string[] {
    // Resume loads settings unparsed; a malformed ledger reads as empty.
    const notified = new Set(
      SessionSettingsSchema.shape.notifiedUntrustedFolders.parse(
        this.sessionSettings.notifiedUntrustedFolders
      )
    );
    const fresh = folders.filter((folder) => !notified.has(folder));
    if (fresh.length === 0) return [];
    this.sessionSettings.notifiedUntrustedFolders = [...notified, ...fresh];
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
    }
    return fresh;
  }

  public hasShownByokUnmappedNotice(modelId: string): boolean {
    return (
      this.sessionSettings.byokUnmappedNoticeModelIds?.includes(modelId) ??
      false
    );
  }

  public markByokUnmappedNoticeShown(modelId: string): void {
    if (this.hasShownByokUnmappedNotice(modelId)) return;
    this.sessionSettings.byokUnmappedNoticeModelIds = [
      ...(this.sessionSettings.byokUnmappedNoticeModelIds ?? []),
      modelId,
    ];
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
    }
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

  /**
   * Get the enabled tool IDs for the current session.
   * These are additional tools enabled beyond defaults.
   */
  public getEnabledToolIds(): string[] {
    return this.sessionSettings.enabledToolIds || [];
  }

  /**
   * A session's tool lists: the held ones for the current session, and for
   * another the ones its settings file has. A list is saved before it is held
   * (`setToolSelectionOverrides`), so the file of a session that is no longer
   * current has its latest lists, and a session with no file has none.
   * Unreadable when the file cannot be located or read, so a caller bounding
   * a child by the lists can refuse rather than bound it by none.
   */
  public getSessionToolLists(
    sessionId: string | null
  ):
    | { readable: true; lists: Required<SessionToolLists> }
    | { readable: false } {
    if (this.isCurrentSession(sessionId)) {
      return {
        readable: true,
        lists: {
          restrictToolIds: this.getRestrictToolIds(),
          disabledToolIds: this.getDisabledToolIds(),
          enabledToolIds: this.getEnabledToolIds(),
        },
      };
    }
    const settingsPath = sessionId
      ? this.findSessionSettingsPath(sessionId, true)
      : null;
    if (!settingsPath) return { readable: false };
    const read = readSessionSettingsState(settingsPath);
    if (read.state === 'failed') return { readable: false };
    const saved = read.state === 'present' ? read.settings : {};
    return {
      readable: true,
      lists: {
        restrictToolIds: saved.restrictToolIds ?? [],
        disabledToolIds: saved.disabledToolIds ?? [],
        enabledToolIds: saved.enabledToolIds ?? [],
      },
    };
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
   * `sessionId`'s restricting tool lists, in the shape session creation
   * accepts. Opt-ins (`enabledToolIds`) are excluded until session switching
   * is atomic (CLI-4898). The live slots hold only the current session's
   * lists, so any other session reads none.
   */
  public getToolRestrictions(sessionId: string): ToolRestrictions {
    if (sessionId !== this.currentSessionId) return {};
    const { disabledToolIds, restrictToolIds } = this.getSuccessorToolLists();
    return {
      ...(disabledToolIds !== undefined && { disabledToolIds }),
      ...(restrictToolIds !== undefined && { restrictToolIds }),
    };
  }

  /**
   * Sets the enabled/disabled/restrict tool overrides the caller names for
   * the current session, in one write. The settings file is the lists' one
   * holder: the session's next worker reads them there. So they are saved
   * before this returns and held only once saved: a save that fails throws
   * and changes nothing, and whatever answers the caller, in the same turn,
   * reads the lists it named.
   */
  public setToolSelectionOverrides(lists: SessionToolLists): void {
    const named: SessionToolLists = {};
    for (const key of [
      'enabledToolIds',
      'disabledToolIds',
      'restrictToolIds',
    ] as const) {
      if (lists[key] !== undefined) named[key] = lists[key];
    }
    if (Object.keys(named).length > 0) {
      this.saveSessionSettings({
        async: false,
        shouldSyncToCloud: false,
        throwOnSyncError: true,
        toolLists: named,
      });
      Object.assign(this.sessionSettings, named);
    }
    const tags = this.withMissionV2ToolMessagingIfUsable(
      this.sessionSettings.tags,
      this.sessionSettings
    );
    if (tags !== this.sessionSettings.tags) this.writeTags(tags);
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
   * Whether the active model, or the explicit mode (Daemon: set mid-session
   * through `setToolExecutionModeOverride`), changed since the mode was last
   * resolved.
   */
  private isToolExecutionModeStale(): boolean {
    const { toolExecutionModeModelId, toolExecutionModeRefreshPending } =
      this.sessionSettings;
    return (
      toolExecutionModeRefreshPending === true ||
      toolExecutionModeModelId === undefined ||
      this.getToolExecutionModeModelId() !== toolExecutionModeModelId
    );
  }

  /**
   * The mode the next turn will run with, without applying it: after a model
   * switch, the one the active model resolves to.
   */
  public getToolExecutionModeForNextTurn(): ToolExecutionMode {
    return this.isToolExecutionModeStale()
      ? this.resolveToolExecutionModeForModel(
          this.getToolExecutionModeModelId()
        )
      : this.getToolExecutionMode();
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
    if (!this.currentSessionId || !this.isToolExecutionModeStale()) {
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
    this.prewarmScriptWorker();
    this.emitSessionSettingsChanged();
    return { previous, next };
  }

  /**
   * Adopt the Script worker start record. Call when a turn's loop starts, a
   * resumed turn included, and never between its requests: a start that
   * succeeds mid-turn must not switch that turn's tools to Script. Direct
   * tools stand in for Script only until a start succeeds, so a failed start
   * is retried here; the warmup owns the backoff.
   */
  public adoptReplWorkerStart(): void {
    if (!this.currentSessionId) return;
    this.scriptWorkerStart = getReplWorkerStartRecord(
      this.currentSessionId,
      getAgentWorkingDirectory()
    );
    if (
      !this.scriptWorkerStart.available &&
      this.getToolExecutionModeForNextTurn() !== ToolExecutionMode.DirectOnly
    ) {
      this.warmScriptWorker();
    }
  }

  /**
   * Adopt the turn's worker starts that failed since the record was last
   * adopted. Call at the start of each request assembly, so everything in
   * the request reads one mode. `sessionId` is the turn's own: a session
   * made current mid-turn keeps its own record. A start that succeeded
   * since is not adopted here.
   */
  public adoptReplWorkerFailures(sessionId: string): void {
    const { lastFailure } = getReplWorkerStartRecord(
      sessionId,
      getAgentWorkingDirectory()
    );
    if (lastFailure > this.scriptWorkerStart.lastFailure) {
      this.scriptWorkerStart = { available: false, lastFailure };
    }
  }

  /** Whether Script is offered, from the start record last adopted. */
  public isScriptWorkerAvailable(): boolean {
    return this.scriptWorkerStart.available;
  }

  /**
   * Warm a worker for this session's next Script. Call once the session's
   * cwd, sandbox policy, and environment are settled: a worker serves only
   * the identity it was started under, so one warmed earlier is never taken.
   */
  private prewarmScriptWorker(): void {
    if (this.getToolExecutionMode() === ToolExecutionMode.DirectOnly) return;
    this.warmScriptWorker();
  }

  /**
   * A worker is started for one session, so none is warmed before one
   * exists, and only where its turns run, which in a process hosting the
   * TUI is its agent scope.
   */
  private warmScriptWorker(): void {
    if (!this.currentSessionId || !getDroidRuntimeService().isAgentProcess())
      return;
    void warmReplWorker({
      sessionId: this.currentSessionId,
      cwd: getAgentWorkingDirectory(),
      source: 'prewarm',
    });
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

  /**
   * Whether the user selected Fusion for this session. Whether it applies is
   * decided by `isFusionActive`.
   */
  public getFusion(): boolean {
    return this.sessionSettings.fusion === true;
  }

  public setFusion(enabled: boolean): void {
    if (this.getFusion() === enabled) return;
    if (enabled) {
      this.sessionSettings.fusion = true;
    } else {
      delete this.sessionSettings.fusion;
    }
    if (this.currentSessionId) {
      this.saveSessionSettings({ async: true, shouldSyncToCloud: false });
    }
    this.emitSessionSettingsChanged();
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

  public getSubagentsInheritSystemPrompt(): boolean | undefined {
    return this.sessionSettings.subagentsInheritSystemPrompt;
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
      // make populateMessagesWithPdfContent read an arbitrary local file.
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
   * @param params.cwd - The folder whose project directory is tried first (default: the agent's working directory)
   */
  private findSessionFile(params: {
    sessionId: string;
    searchAllProjects?: boolean;
    cwd?: string;
  }): string | null {
    const { sessionId, searchAllProjects = false } = params;
    // An id names one file; one with separators would resolve outside the
    // session stores.
    if (path.basename(sessionId) !== sessionId) {
      return null;
    }
    const cwd = params.cwd ?? getAgentWorkingDirectory();

    // 1. Try current working directory first
    const projectPath = this.getSessionMessagesPath(
      sessionId,
      this.getSessionsDirectory(cwd)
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
      startCause: params?.startCause,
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
      runAutonomy: params?.runAutonomy,
      skipPermissionsUnsafe: params?.skipPermissionsUnsafe,
      autoRejectPermissionRequests: params?.autoRejectPermissionRequests,
      disableBuiltinSkills: params?.disableBuiltinSkills,
      orgPolicyAsk: params?.orgPolicyAsk,
      onStartRow: params?.onStartRow,
      onCurrent: params?.onCurrent,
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
  public async ensureFeatureFlagsSettled(): Promise<void> {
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
   *   instead and never replaced, so its load error fails the create, and so
   *   does a transcript another creator writes while this create is waiting.
   */
  public async createSessionWithId(
    params: CreateSessionWithIdParams
  ): Promise<string> {
    const facts: SettingsProvenanceFact[] = [];
    let readiness: Record<string, unknown> | undefined;
    let outcome: 'success' | 'failure' = 'failure';
    try {
      const sessionId = await this.hostingSession(params.sessionId, (hold) =>
        this.createSessionWithIdInternal(
          params,
          {
            record: (...observed) => facts.push(...observed),
            captureReadiness: (value) => {
              readiness = value;
            },
          },
          hold
        )
      );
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

  private findCustomModelFallback(
    modelId: string,
    settingsView?: ModelResolutionSettingsView
  ):
    | {
        reason: 'missing' | 'policy_denied';
        tier: string;
        fallbackModelId?: string;
      }
    | undefined {
    if (!isCustomModelID(modelId)) return undefined;
    const view = settingsView ?? getSettingsService();
    const customModels = view.getCustomModels();
    const isConfigured = findCustomModel(modelId, customModels) !== null;
    if (isConfigured && view.validateModelAccess(modelId).allowed) {
      return undefined;
    }
    const isAllowed = (id: string) =>
      id !== modelId &&
      (isRouterModel(id)
        ? isFactoryRouterSelectable(id)
        : isCustomModelID(id) || !getTuiModelConfig(id).isUnknownFallback) &&
      view.validateModelAccess(id).allowed;
    const provider = getCustomModelProviderId(modelId);
    const sameProvider =
      provider &&
      customModels.find(
        ({ id }) => getCustomModelProviderId(id) === provider && isAllowed(id)
      )?.id;
    const firstAllowed = sameProvider
      ? undefined
      : (view.getFirstAllowedModel(isAllowed) ?? undefined);
    // An org default may be a latest-model alias; pin it the way default
    // resolution does, since this runs after the slot's canonicalization.
    const fallbackModelId =
      sameProvider ||
      (firstAllowed &&
        (view.pinLatestModelAlias(firstAllowed) ?? firstAllowed));
    return {
      reason: isConfigured ? 'policy_denied' : 'missing',
      tier: !fallbackModelId
        ? 'refused'
        : sameProvider
          ? 'same-provider'
          : firstAllowed ===
              view.getOrgSettings().general?.sessionDefaultSettings?.model
            ? 'org-default'
            : fallbackModelId === getDefaultModelId()
              ? 'factory-default'
              : 'other-allowed',
      fallbackModelId,
    };
  }

  private logCustomModelFallback(
    fallback: NonNullable<
      ReturnType<SessionService['findCustomModelFallback']>
    >,
    source: string,
    slot: string,
    surface: string = this.currentSessionOrigin ?? 'none'
  ): void {
    logWarn('[Session] Custom model fallback', {
      reason: fallback.reason,
      source,
      slot,
      surface,
      tier: fallback.tier,
      isEnabled: getFlag(FactoryFeatureFlags.UnifiedModelFallbacks),
    });
  }

  private toAppliedCustomModelFallback(
    modelId: string,
    {
      reason,
      fallbackModelId,
    }: NonNullable<ReturnType<SessionService['findCustomModelFallback']>>
  ): AppliedModelFallback | undefined {
    if (!fallbackModelId) return undefined;
    return {
      previousModelId: modelId,
      fallbackModelId,
      message: getI18n().t(
        reason === 'missing'
          ? 'common:appMessages.modelUnavailableFallback'
          : 'common:appMessages.modelBlockedByOrgPolicyFallback',
        {
          model: formatMissingModelLabel(modelId),
          fallbackModel: fallbackModelId,
        }
      ),
    };
  }

  public resolveGatedCustomModelFallback(
    modelId: string,
    slot: string,
    options?: {
      surface?: string;
      deferAppliedLog?: boolean;
      onAppliedLog?: (logApplied: () => void) => void;
      settingsView?: ModelResolutionSettingsView;
    }
  ): AppliedModelFallback | undefined {
    const fallback = this.findCustomModelFallback(
      modelId,
      options?.settingsView
    );
    if (!fallback) return undefined;
    const applied = getFlag(FactoryFeatureFlags.UnifiedModelFallbacks)
      ? this.toAppliedCustomModelFallback(modelId, fallback)
      : undefined;
    const log = (): void => {
      this.logCustomModelFallback(fallback, 'explicit', slot, options?.surface);
    };
    if (!applied) {
      log();
    } else if (!options?.deferAppliedLog) {
      if (options?.onAppliedLog) {
        options.onAppliedLog(log);
      } else {
        log();
      }
    }
    return applied;
  }

  public getCreateModelFallbackNotices(): FactoryDroidMessage[] {
    return this.createModelFallbackNotice
      ? [this.createModelFallbackNotice]
      : [];
  }

  /**
   * Publishes a new session's transcript. Another creator can write the file
   * after this one looked for it, and that transcript is never replaced.
   */
  private static writeNewTranscript(
    sessionId: string,
    sessionPath: string,
    content: string
  ): void {
    try {
      fs.writeFileSync(sessionPath, content, { flag: 'wx' });
    } catch (error) {
      if (getErrorCode(error) !== 'EEXIST') throw error;
      throw new MetaError('Session already exists locally', {
        sessionId,
        cause: error,
      });
    }
    setSecureFilePermissionsSync(sessionPath);
  }

  // Daemon (Hackbot ADR-0003): kept in the session's own settings file,
  // never in the user's settings, so a load restores them.
  private static daemonInitialSettings(
    initialSettings?: CreateSessionInitialSettings
  ) {
    return {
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
    };
  }

  /**
   * Whether a create of `sessionId` in `cwd` may run: the transcript it
   * opens instead of writing one, null when it writes one, or the refusal it
   * fails with. The lookup starts from `searchFrom`, the folder the agent is
   * in when the create runs.
   */
  public async findTranscriptToAdopt({
    sessionId,
    cwd,
    searchFrom,
    importsHistory,
  }: {
    sessionId: string;
    cwd: string;
    searchFrom: string;
    importsHistory: boolean;
  }): Promise<string | null> {
    const sessionPath = this.getSessionMessagesPath(
      sessionId,
      this.getSessionsDirectory(cwd)
    );

    // A transcript stored under another key is opened, never shadowed by a
    // second file here, but only when its saved folder is the one entered:
    // a TUI resume enters that folder and then initializes its daemon session
    // with the same id. Any other folder (or a relative one saved before
    // request folders were resolved) would run it somewhere it never ran.
    const existingSessionPath = this.findSessionFile({
      sessionId,
      searchAllProjects: true,
      cwd: searchFrom,
    });
    const storedElsewhere =
      existingSessionPath !== null && existingSessionPath !== sessionPath;
    if (storedElsewhere) {
      const { sessionMetadata } = await readSessionStart(existingSessionPath);
      const savedCwd = getSessionSummaryRuntimeCwd(sessionMetadata);
      const savedFolder = savedCwd === undefined ? '' : expandTilde(savedCwd);
      let entersSavedFolder = false;
      if (path.isAbsolute(savedFolder)) {
        try {
          entersSavedFolder =
            fs.realpathSync(savedFolder) === fs.realpathSync(cwd);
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
    if (existingSessionPath && importsHistory) {
      throw new MetaError(
        'Session already exists; imported history cannot replace it',
        { sessionId }
      );
    }
    return existingSessionPath;
  }

  private async createSessionWithIdInternal(
    params: CreateSessionWithIdParams,
    { record, captureReadiness }: SessionSelectionRecorder,
    hold: SessionHold | undefined
  ): Promise<string> {
    this.createModelFallbackNotice = undefined;
    await this.ensureFeatureFlagsSettled();
    const {
      sessionId,
      firstUserMessage,
      parentSessionId,
      callingSessionId,
      callingToolUseId,
      skipRemoteCreation = false,
      startCause,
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
      runAutonomy,
      skipPermissionsUnsafe,
      autoRejectPermissionRequests = false,
      disableBuiltinSkills = false,
      importedHistory,
      onAdopt,
      onStartRow,
      onCurrent,
    } = params;
    const namesToolLists = [
      enabledToolIds,
      disabledToolIds,
      restrictToolIds,
    ].some((list) => list !== undefined);
    const effectiveCwd = cwd || getAgentWorkingDirectory();
    const resolvedMachineConnectionType =
      machineConnectionType ?? MachineConnectionType.TUI;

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
    const tags = this.withMissionV2ToolMessagingIfUsable(
      this.withMissionV2Identity(
        resolvedMissionTagMetadata
          ? upsertMissionSessionTag(requestedTags, resolvedMissionTagMetadata)
          : requestedTags,
        sessionId,
        { creating: true }
      ),
      { disabledToolIds, restrictToolIds }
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

    const sessionPath = this.getSessionMessagesPath(
      sessionId,
      this.getSessionsDirectory(effectiveCwd)
    );
    const existingSessionPath = await this.findTranscriptToAdopt({
      sessionId,
      cwd: effectiveCwd,
      searchFrom: getAgentWorkingDirectory(),
      importsHistory: Boolean(importedHistory),
    });
    // A session born here records the org policy it starts under, so a
    // start that owes the ask (a droid exec its caller invoked, or a strict
    // SDK start whose check could not ask) asks once more after a failed
    // startup request. An existing transcript is loaded instead, and the
    // load is the start.
    const { orgPolicyAsk } = params;
    if (
      !existingSessionPath &&
      (orgPolicyAsk === undefined
        ? isDirectlyInvokedExec()
        : CREATE_ASKS_ORG_POLICY[orgPolicyAsk])
    ) {
      await getSettingsService().askOrgPolicyForSessionStart();
    }
    // Orchestrator sessions must use Mission mode so the mission UI (green border)
    // renders correctly. Without this, /new in mission mode would reset the
    // interactionMode to the global default (Auto) and the green box would vanish.
    const explicitInteractionMode =
      resolvedDecompSessionType === DecompSessionType.Orchestrator
        ? DroidInteractionMode.Mission
        : initialSettings?.interactionMode;

    let adopted: Awaited<ReturnType<SessionService['loadSession']>> | undefined;
    if (existingSessionPath) {
      logInfo('[Session] Session already exists locally, loading instead', {
        sessionId,
      });
      // The transcript exists, so its load error fails the create: the id is
      // taken, and a transcript already written is never replaced. The start
      // cause describes a session this create makes, so the existing one
      // starts as any adopted session does.
      adopted = await this.loadSession(sessionId, {
        sessionStartSource: 'startup',
        autoRejectPermissionRequests,
        disableBuiltinSkills,
        sessionSource,
        sessionLocation,
        deferModelFallbackNotice: true,
        // The saved transcript came with the lists its last worker saved, or
        // none. The lists this create names replace them.
        ...(namesToolLists && {
          toolLists: { enabledToolIds, disabledToolIds, restrictToolIds },
        }),
      });
    }
    if (adopted) {
      // The saved sidecar predates the caller's request, so every explicit
      // choice is applied over it. A run's autonomy applies without saving,
      // so the saved mode and level stay the session's own.
      if (skipPermissionsUnsafe !== undefined) {
        getExecRuntimeConfig().setSkipAllConfirmations(skipPermissionsUnsafe);
      }
      if (runAutonomy) {
        this.setRunAutonomy(runAutonomy);
      } else {
        if (explicitInteractionMode !== undefined) {
          this.setInteractionMode(explicitInteractionMode);
        }
        if (initialSettings?.autonomyLevel !== undefined) {
          this.setAutonomyLevel(initialSettings.autonomyLevel);
        }
      }
      if (initialSettings?.specModeModel === null) {
        this.clearSpecModeModel();
      }
      // Requested models are staged and migrated as on creation: one the org
      // blocks moves to an allowed model, and the request fails only when
      // none is usable. The chosen model then settles its slot as a pick
      // would, against what the saved session ran.
      const requireAllowedInitialModels = {
        model: initialSettings?.model !== undefined,
        specModeModel: typeof initialSettings?.specModeModel === 'string',
      };
      const savedMainModel = this.getModel();
      const savedMainConfigured = this.sessionSettings.model;
      const savedSpecModel =
        this.sessionSettings.specModeModel ??
        getSettingsService().getSpecModeModel();
      if (initialSettings?.model !== undefined) {
        this.sessionSettings.model = initialSettings.model;
      }
      if (typeof initialSettings?.specModeModel === 'string') {
        this.sessionSettings.specModeModel = initialSettings.specModeModel;
      }
      let modelFallback: SlotModelFallback | undefined;
      if (
        requireAllowedInitialModels.model ||
        requireAllowedInitialModels.specModeModel
      ) {
        this.refreshProviderRouting({ refreshRouting: true });
        modelFallback = this.migrateSessionModels({
          enforceProviderLock: false,
          record,
          source: requireAllowedInitialModels.model ? 'explicit' : 'resumed',
          specSource: requireAllowedInitialModels.specModeModel
            ? 'explicit'
            : 'resumed',
          requireAllowedInitialModels,
        });
      }
      if (requireAllowedInitialModels.model && this.sessionSettings.model) {
        this.settleModelSlotChoice({
          slot: 'main',
          previousModel: savedMainModel,
          previousConfigured: savedMainConfigured,
          nextModel: this.sessionSettings.model,
        });
      }
      if (
        requireAllowedInitialModels.specModeModel &&
        this.sessionSettings.specModeModel
      ) {
        this.settleModelSlotChoice({
          slot: 'spec',
          previousModel: savedSpecModel,
          previousConfigured: savedSpecModel,
          nextModel: this.sessionSettings.specModeModel,
        });
      }
      if (initialSettings?.reasoningEffort) {
        this.setReasoningEffort(initialSettings.reasoningEffort);
      }
      if (initialSettings?.specModeReasoningEffort) {
        this.setSpecModeReasoningEffort(
          initialSettings.specModeReasoningEffort
        );
      }
      if (initialSettings?.compactionThresholdCheckEnabled !== undefined) {
        this.setCompactionThresholdCheckEnabled(
          initialSettings.compactionThresholdCheckEnabled
        );
      }
      if (initialSettings?.toolExecutionMode !== undefined) {
        this.sessionSettings.toolExecutionModeOverride =
          initialSettings.toolExecutionMode;
      }
      if (initialSettings?.allowSubagentsInScripts !== undefined) {
        this.sessionSettings.allowSubagentsInScripts =
          initialSettings.allowSubagentsInScripts;
      }
      if (initialSettings?.systemPrompt !== undefined) {
        this.sessionSettings.systemPrompt = initialSettings.systemPrompt;
      }
      if (initialSettings?.subagentsInheritSystemPrompt !== undefined) {
        this.sessionSettings.subagentsInheritSystemPrompt =
          initialSettings.subagentsInheritSystemPrompt;
      }
      if (initialSettings?.standardModelsToRestoreWhenUsageIsAvailable) {
        this.sessionSettings.standardModelsToRestoreWhenUsageIsAvailable =
          initialSettings.standardModelsToRestoreWhenUsageIsAvailable;
      }
      Object.assign(
        this.sessionSettings,
        SessionService.daemonInitialSettings(initialSettings)
      );
      if (
        requireAllowedInitialModels.model ||
        requireAllowedInitialModels.specModeModel ||
        initialSettings?.toolExecutionMode !== undefined
      ) {
        this.resolveToolExecutionModeForActiveModel();
      }
      this.saveSessionSettings({ async: true, shouldSyncToCloud: true });
      this.emitSessionSettingsChanged();
      // Load moved the saved model before the request applied, so its notice
      // stands only while the request left that slot's model alone. Policy
      // revalidation scheduled by load can move it again before load returns;
      // the poster writes only while the slot is active and runs the fallback.
      const loadFallback = adopted.modelFallback;
      const modelFallbackNotice = this.postModelFallbackNotice(
        sessionId,
        modelFallback ??
          (loadFallback && initialSettings?.[loadFallback.slot] === undefined
            ? loadFallback
            : undefined),
        adopted.messages
      );
      if (modelFallbackNotice) {
        adopted.messages.push(modelFallbackNotice);
        onStartRow?.(modelFallbackNotice);
      }
      await this.executeSessionStartHooks(adopted.sessionStart, onStartRow);
      onAdopt?.(adopted);
      return sessionId;
    }

    // Adopting a saved session above was a load. A new transcript starts
    // here, so everything that writes for one comes after this.
    await getDiskAdmission().assertCanStartWork(effectiveCwd);
    this.ensureProjectSessionsDirectory(effectiveCwd);
    const hostId =
      requestedHostId ??
      (await getHostIdentityService().getHostIdentity()).hostId;

    // Resolve source/location for a genuinely new session with the same
    // precedence used on load: an explicit source (e.g. a delegated session)
    // wins, otherwise attribute to the creating client's surface
    // (TUI/desktop/ACP/web). This ensures a fresh interactive session records its
    // surface and propagates that attribution to subagent spawns instead of
    // resolving to Unknown on a later load.
    const resolvedSessionSource =
      sessionSource ?? this.surfaceSessionSource(sessionId);

    const title = explicitSessionTitle
      ? sanitizeSessionTitle(explicitSessionTitle)
      : SessionService.generateTitle(firstUserMessage);
    const owner = SessionService.getCurrentUser();
    const organizationId =
      requestedOrganizationId ??
      (await getActiveOrganizationId(getRuntimeAuthConfig())) ??
      undefined;
    assertMayStart('createSession');
    const parent = parentSessionId ?? importedHistory?.sourceSessionId;

    const sessionSummary: SessionSummaryEvent = {
      type: 'session_start',
      id: sessionId,
      title,
      ...(explicitSessionTitle
        ? { isSessionTitleManuallySet: true, sessionTitleUpdatedAt: Date.now() }
        : {}),
      owner,
      ...(organizationId ? { organizationId } : {}),
      ...(parent ? { parent } : {}),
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

    const importedEvents = importedHistory
      ? withoutImportedDocumentPaths(importedHistory.events)
      : '';
    const importedLines = importedEvents ? importedEvents.split('\n') : [];
    const importedMessageEvents = parseCopiedMessageEvents(importedLines);
    // A transfer ends the history it copied here with its marker. A client's
    // own import does not, and that client may still append what followed.
    const interrupted = interruptedScriptCallResults(
      importedMessageEvents,
      endsWithHistoryMarker(importedLines)
        ? openScriptCallIds(importedMessageEvents)
        : []
    );
    importedMessageEvents.push(...interrupted);

    // Capture any pending settings that were set before the session existed
    // (e.g., user pressed Ctrl+N before the async session creation completed).
    const pendingSettings = !this.currentSessionId
      ? { ...this.sessionSettings }
      : {};
    const toolLists: SessionToolLists = {
      enabledToolIds: enabledToolIds ?? pendingSettings.enabledToolIds,
      disabledToolIds: disabledToolIds ?? pendingSettings.disabledToolIds,
      restrictToolIds: restrictToolIds ?? pendingSettings.restrictToolIds,
    };
    const birthSettingsPath = this.getSessionSettingsPath(
      sessionId,
      path.dirname(sessionPath)
    );
    // The session's birth. Its settings file is the one holder of its tool
    // lists, and its transcript is what makes the id a session for every
    // reader. So the file is first made to hold this creation's lists and
    // none an earlier session left under the id, and the transcript is
    // published last: a creation that cannot save them throws here with no
    // session under the id, and the previous one and its lists as they were.
    // The lock makes the two writes one step among creators of the id: the
    // second finds the first's transcript before it writes, so it changes
    // none of the first's lists.
    withFileLockSync(`${sessionPath}.lock`, () => {
      if (fs.existsSync(sessionPath)) {
        throw new MetaError('Session already exists locally', { sessionId });
      }
      commitBirthToolLists(birthSettingsPath, toolLists);
      // Imported events keep their seq; later appends stamp past the largest.
      SessionService.writeNewTranscript(
        sessionId,
        sessionPath,
        `${escapeJsonLineSeparators(JSON.stringify(sessionSummary))}\n${importedEvents}${interrupted
          .map(
            (event) => `${escapeJsonLineSeparators(JSON.stringify(event))}\n`
          )
          .join('')}`
      );
    });
    const recordedDeferredTools = readLoadedDeferredToolsSync(sessionPath);

    // Counted here rather than in createNewSession so caller-supplied ids
    // (SessionController) count too, and only after the writes above so a
    // failed creation cannot count. Adopting an existing transcript returns
    // above and does not count. Deliberately NOT counted: compaction successors
    // (createInactiveSessionWithId) and /fork copies, which are bookkeeping
    // copies of work already counted once — the metric means sessions a user
    // or automation started. The new session is not active yet, so it is
    // named explicitly; the record-time stamp would read the previous one.
    CustomerMetrics.addToCounter(MetricName.SESSION_COUNT, 1, {
      [AttributeName.SESSION_ID]: sessionId,
    });

    this.sessionSettings = { ...this.sessionSettings, ...toolLists };

    this.currentSessionSource = resolvedSessionSource;
    this.currentSessionLocation = sessionLocation;
    this.currentSessionAutoRejectPermissionRequests =
      autoRejectPermissionRequests;
    this.currentSessionDisableBuiltinSkills = disableBuiltinSkills;
    this.setActiveSession({
      sessionId,
      cwd: effectiveCwd,
      hostId,
      title,
      historyTruncatedAtCompaction: false,
      hold,
    });
    onCurrent?.();
    this.restoreDeferredTools(sessionId, recordedDeferredTools, tags);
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
    this.lastMessageId =
      importedMessageEvents.findLast(
        (event) => !isForkSidebandMessage(event.message)
      )?.id ?? null;
    this.persistedMessageSeqs = new Map(
      importedMessageEvents.map((event) => [event.id, event.seq])
    );
    this.activeUserMessageSource = undefined;
    this.onboardingTurn = undefined;
    this.wasSessionResumed = false; // New session, not resumed
    // Imported history describes another machine's environment and AGENTS.md;
    // the first turn here must snapshot this one's.
    if (importedHistory) {
      this.markSystemInfoRefreshNeeded();
    }
    this.sessionEndHooksExecuted = false;
    this.promptCacheKeyLease = undefined;
    this.resetSessionTokenUsageEmitter();

    // Initialize session settings from global defaults, applying any
    // pending values that were set before the session existed.
    const settingsService = getSettingsService();

    const hasGlobalSpecModel = settingsService.hasSpecModeModel();

    // initialSettings (from caller) take priority over pendingSettings (from
    // pre-session UI interactions) which take priority over global defaults.
    // A reasoning level is saved only when someone chose one; explicit null
    // saves none.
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
    // The normal settings view drops or replaces an unusable custom default;
    // start from it instead so the slot pipeline falls back from it visibly.
    const callerModel = initialSettings?.model ?? pendingSettings.model;
    const authoredModel =
      callerModel === undefined
        ? settingsService.getAuthoredMainModelDefault()
        : undefined;
    const authoredFallback =
      authoredModel && this.findCustomModelFallback(authoredModel);
    const unusableAuthoredModel =
      authoredFallback && getFlag(FactoryFeatureFlags.UnifiedModelFallbacks)
        ? authoredModel
        : undefined;
    if (authoredFallback && !unusableAuthoredModel) {
      this.logCustomModelFallback(authoredFallback, 'authored', 'model');
    }
    const requestedSessionDefaults = {
      model:
        callerModel ??
        unusableAuthoredModel ??
        settingsService.getModel(undefined, record),
      reasoningEffort:
        initialSettings?.reasoningEffort !== undefined
          ? (initialSettings.reasoningEffort ?? undefined)
          : (pendingSettings.reasoningEffort ??
            settingsService.getConfiguredReasoningEffort(record) ??
            (isMissionOrchestratorBirth(
              tags,
              sessionId,
              resolvedDecompSessionType
            )
              ? settingsService.getReasoningEffort(record)
              : undefined)),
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
              ? settingsService.getConfiguredSpecModeReasoningEffort(record)
              : undefined)),
    };
    // Models the caller named for this session rather than saved defaults.
    const callerPickedModel =
      initialSettings?.model !== undefined ||
      pendingSettings.model !== undefined;
    const callerPickedSpecModel =
      initialSettings?.specModeModel !== undefined ||
      pendingSettings.specModeModel !== undefined;
    // Same check as isFusionHelperSystemPrompt, whose module imports this one.
    const childSystemPrompt =
      initialSettings?.systemPrompt ?? pendingSettings.systemPrompt;
    const keepPickedLegacyModels = !upgradesPickedLegacyModels({
      origin: this.currentSessionOrigin,
      isChildSession: Boolean(resolvedCallingSessionId),
      isMissionWorker: resolvedDecompSessionType === DecompSessionType.Worker,
      isFusionWorker:
        Boolean(resolvedCallingSessionId) &&
        typeof childSystemPrompt === 'string' &&
        childSystemPrompt.includes(FUSION_WORKER_RULES_HEADING),
    });
    // New sessions start on the current model line unless the user kept the
    // legacy model, the enterprise does not allow its replacement, or a
    // programmatic caller named the legacy model itself.
    const legacyModelUpgrades = await this.resolveLegacyModelUpgrades({
      sessionDefaultSettings: {
        ...requestedSessionDefaults,
        ...(keepPickedLegacyModels && callerPickedModel
          ? { model: undefined }
          : {}),
        ...(keepPickedLegacyModels && callerPickedSpecModel
          ? { specModeModel: undefined }
          : {}),
      },
    });
    const upgradedSessionDefaults =
      applyLegacyModelUpgradesToGeneral(
        { sessionDefaultSettings: requestedSessionDefaults },
        legacyModelUpgrades
      )?.sessionDefaultSettings ?? requestedSessionDefaults;
    // An upgrade replaces only the model: the saved levels hold across it.
    const sessionModel =
      upgradedSessionDefaults.model ?? requestedSessionDefaults.model;
    const sessionSpecModel = upgradedSessionDefaults.specModeModel;
    record(
      ...modelUpgradeFacts(requestedSessionDefaults, {
        ...requestedSessionDefaults,
        model: sessionModel,
        specModeModel: sessionSpecModel,
      })
    );
    // Creation owns default derivation, including hosted agents that never
    // run a process bootstrap. Pending choices were captured above. Deriving
    // after the last await before the assignment below leaves the live trio
    // unchanged until that assignment replaces it. A pending trio still on the
    // startup snapshot is a default, not a choice.
    const pendingAutonomy = this.isOnAutonomyDefaults(pendingSettings)
      ? {}
      : pendingSettings;
    this.initializeAutonomyFromGlobalDefaults();
    // The saved trio: the level in force also carries a confirmation bypass,
    // which is never the session's own.
    const defaultInteractionMode = this.getSavedInteractionMode();
    const defaultAutonomyLevel = this.getSavedAutonomyLevel();
    if (
      explicitInteractionMode !== undefined ||
      initialSettings?.autonomyLevel !== undefined
    ) {
      this.autonomyDefaultsSnapshot = null;
    }
    const sessionInteractionMode =
      explicitInteractionMode ??
      pendingAutonomy.interactionMode ??
      defaultInteractionMode;
    // Callers (mission workers, daemon dispatchers, backend delegation) can
    // request High directly, so clamp to the managed org maximum here rather
    // than trusting the requested level.
    const sessionAutonomyLevel = applyMaxAutonomyLevel(
      initialSettings?.autonomyLevel ??
        pendingAutonomy.autonomyLevel ??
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
    const sessionSubagentsInheritSystemPrompt =
      initialSettings?.subagentsInheritSystemPrompt ??
      pendingSettings.subagentsInheritSystemPrompt;
    // A saved Fusion default applies only to a top-level TUI session with no
    // model named: other clients choose Fusion per launch, and a session that
    // cannot use it keeps it dormant.
    const sessionFusion =
      initialSettings?.fusion ??
      pendingSettings.fusion ??
      (this.currentSessionOrigin === SessionOrigin.CliTui &&
        !callerPickedModel &&
        !resolvedCallingSessionId &&
        sessionModel === FUSION_PRESET.lead.modelId &&
        settingsService.getDefaultFusion());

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
      ...getNewSessionPromptSettings(),
      model: sessionModel,
      reasoningEffort: requestedSessionDefaults.reasoningEffort,
      interactionMode: sessionInteractionMode,
      autonomyLevel: sessionAutonomyLevel,
      autonomyMode: sessionAutonomyMode,
      specModeModel: sessionSpecModel,
      specModeReasoningEffort: requestedSessionDefaults.specModeReasoningEffort,
      compactionThresholdCheckEnabled: sessionCompactionThresholdCheckEnabled,
      ...(toolExecutionModeOverride !== undefined && {
        toolExecutionModeOverride,
      }),
      allowSubagentsInScripts: sessionAllowSubagentsInScripts,
      ...(worktreeMetadata ? { worktree: worktreeMetadata } : {}),
      ...(sessionSystemPrompt !== undefined && {
        systemPrompt: sessionSystemPrompt,
      }),
      ...(sessionSubagentsInheritSystemPrompt !== undefined && {
        subagentsInheritSystemPrompt: sessionSubagentsInheritSystemPrompt,
      }),
      ...(initialSettings?.standardModelsToRestoreWhenUsageIsAvailable && {
        standardModelsToRestoreWhenUsageIsAvailable:
          initialSettings.standardModelsToRestoreWhenUsageIsAvailable,
      }),
      ...SessionService.daemonInitialSettings(initialSettings),
      ...(sessionFusion === true && { fusion: true }),
      ...(tags ? { tags } : {}),
      // The lists saved at its birth, or named since.
      enabledToolIds: this.sessionSettings.enabledToolIds,
      disabledToolIds: this.sessionSettings.disabledToolIds,
      restrictToolIds: this.sessionSettings.restrictToolIds,
    };
    this.captureMissionMachinesPromptBaseline();
    getSettingsService().setMissionCloudSyncAllowed(
      SessionService.isTaggedMissionCloudSyncAllowed(this.sessionSettings.tags)
    );
    this.refreshProviderRouting({ refreshRouting: true });
    const modelFallback = this.migrateSessionModels({
      enforceProviderLock: false,
      record,
      source:
        initialSettings?.model !== undefined
          ? 'explicit'
          : pendingSettings.model !== undefined
            ? 'pending'
            : 'authored',
      specSource:
        initialSettings?.specModeModel !== undefined
          ? 'explicit'
          : pendingSettings.specModeModel !== undefined
            ? 'pending'
            : 'authored',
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
    // A session precreated from bounded/provisional org state pins model and
    // autonomy before hydration lands; re-clamp once policy arrives.
    this.scheduleOrgPolicyRevalidation();
    this.syncAutomationSkillSource(
      SessionService.getAutomationRunId(this.sessionSettings.tags)
    );

    // Inherit token usage from parent session (e.g., during compaction) or reset to zero
    if (inheritTokenUsage) {
      this.sessionTokenUsage = normalizeTokenUsage(inheritTokenUsage);
      this.hasManagedCounts = mayHoldManagedTokenCounts(this.sessionTokenUsage);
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
    // A scoped agent already carries the id from setActiveSession; only the
    // process-wide telemetry client still has to learn the new active session.
    if (!getAgentRuntimeScope()) {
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
        if (importedMessageEvents.length > 0) {
          void getCloudSyncService().syncMessages(
            sessionId,
            toCloudReplayMessages(importedMessageEvents),
            { consent: this.getCloudSyncConsent() }
          );
        }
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
    if (startCause && !getDroidRuntimeService().isAgentProcess()) {
      // No hooks run in this process, and the session's worker would start
      // it as a resume: this start waits for the worker's first run of its
      // hooks, beside the transcript written above. The session that is
      // current by now can be another one.
      try {
        setPendingSessionStart(
          this.getSessionSettingsPath(sessionId, path.dirname(sessionPath)),
          startCause.source === 'clear'
            ? {
                pendingSessionStartSource: 'clear',
                pendingSessionStartPreviousSessionId:
                  startCause.previousSessionId,
              }
            : startCause.source === 'startup'
              ? { pendingSessionStartSource: 'startup' }
              : assertNever(startCause)
        );
      } catch (error) {
        logException(
          error,
          '[Session] Failed to save the pending session start'
        );
      }
    }
    if (skipPermissionsUnsafe !== undefined) {
      getExecRuntimeConfig().setSkipAllConfirmations(skipPermissionsUnsafe);
    }
    if (runAutonomy) {
      this.setRunAutonomy(runAutonomy);
    }
    reportMissionV2Started({
      identity: this.getMissionV2Identity(),
      surface: resolvedSessionSource?.platform,
      trigger: MissionV2StartTrigger.NewSession,
    });

    // Notify UI hooks that session settings have been initialized
    this.emitSessionSettingsChanged();

    const modelFallbackNotice = this.postModelFallbackNotice(
      sessionId,
      modelFallback
    );
    this.createModelFallbackNotice = modelFallbackNotice;
    if (modelFallbackNotice) onStartRow?.(modelFallbackNotice);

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

    // A side chat sources no session environment.
    if (!this.isCurrentSessionBtwFork && sourcesSessionEnv()) {
      this.inheritSessionEnvAtCreation(
        sessionId,
        await this.visibleSessionId(parentSessionId ?? resolvedCallingSessionId)
      );
    }

    // Execute SessionStart hooks for new session
    await this.executeSessionStartHooks(
      {
        sessionId,
        source: startCause?.source ?? 'startup',
        previousSessionId:
          startCause?.source === 'clear'
            ? startCause.previousSessionId
            : parentSessionId,
        callingSessionId: resolvedCallingSessionId,
      },
      onStartRow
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
      messageCount: this.persistedMessageSeqs.size,
    });

    void restartSystemInfoPrefetch().catch((err) => {
      logWarn('[Session] Failed to restart system info prefetch', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    return sessionId;
  }

  /**
   * The settings a successor of `sourceSessionId` starts from: its settings
   * file's, with this process's own copy when the source is current, or that
   * copy alone when the file cannot be read. The tool lists are the file's
   * whenever it can be read, since the file is their one holder.
   */
  private readSuccessorSourceSettings(
    sourceSessionId: string,
    sourceSettingsPath: string
  ): SessionSettings | null {
    const held =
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
    if (!persistedSettings) {
      return held;
    }
    // The start pending for the source is not its successor's.
    return held === null
      ? withoutPendingStart(persistedSettings)
      : {
          ...held,
          apiProviderLock: persistedSettings.apiProviderLock,
          // The source's agent process may have taken over a key after this
          // process loaded the source.
          promptCacheKey: persistedSettings.promptCacheKey,
          // The source's worker can have saved a list after this copy was
          // loaded.
          ...sessionToolLists(persistedSettings),
          // The source's agent process (or an older CLI for
          // claudeAskUserQuestions) can set these after this copy was
          // loaded, at an older session's next user turn.
          thinkingDisplay:
            held.thinkingDisplay ?? persistedSettings.thinkingDisplay,
          claudeAskUserQuestions:
            held.claudeAskUserQuestions ??
            persistedSettings.claudeAskUserQuestions,
        };
  }

  /**
   * The current session's tool lists as a successor takes them, from the
   * same read a fork makes: a list the source names, `[]` included, stays
   * named, and one it does not name stays unnamed.
   */
  public getSuccessorToolLists(): SessionToolLists {
    const sessionId = this.currentSessionId;
    return sessionToolLists(
      (sessionId &&
        this.readSuccessorSourceSettings(
          sessionId,
          this.getSessionSettingsPath(sessionId, this.currentSessionStorageDir)
        )) ||
        this.sessionSettings
    );
  }

  /**
   * Persists a successor session without changing this process's active
   * session. The successor becomes active only after a later loadSession call.
   */
  public async createInactiveSessionWithId(
    params: CreateInactiveSessionWithIdParams
  ): Promise<string> {
    await getDiskAdmission().assertCanStartWork(params.cwd);
    const {
      sessionId,
      parentSessionId,
      source = 'startup',
      cwd = getAgentWorkingDirectory(),
      inheritTokenUsage,
      initialSettings,
      tags,
      enabledToolIds,
      disabledToolIds,
      restrictToolIds,
      title: explicitTitle,
      beforePersist,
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
    const title = explicitTitle
      ? sanitizeSessionTitle(explicitTitle)
      : SessionService.generateTitle();
    const organizationId =
      (await getActiveOrganizationId(getRuntimeAuthConfig())) ?? undefined;
    const continuedSessionId = sourcesSessionEnv()
      ? await this.visibleSessionId(parentSessionId)
      : undefined;
    assertMayStart('createInactiveSession');
    beforePersist?.();
    this.inheritSessionEnvAtCreation(sessionId, continuedSessionId);
    const sessionSummary: SessionSummaryEvent = {
      type: 'session_start',
      id: sessionId,
      title,
      ...(explicitTitle
        ? { isSessionTitleManuallySet: true, sessionTitleUpdatedAt: Date.now() }
        : {}),
      owner: SessionService.getCurrentUser(),
      ...(organizationId ? { organizationId } : {}),
      ...(parentSessionId ? { parent: parentSessionId } : {}),
      version: 2,
      cwd: effectiveCwd,
      ...(hostId ? { hostId } : {}),
    };
    SessionService.writeNewTranscript(
      sessionId,
      sessionPath,
      `${escapeJsonLineSeparators(JSON.stringify(sessionSummary))}\n`
    );

    const settingsService = getSettingsService();
    const model = initialSettings?.model ?? settingsService.getModel();
    const reasoningEffort =
      initialSettings?.reasoningEffort !== undefined
        ? (initialSettings.reasoningEffort ?? undefined)
        : (settingsService.getConfiguredReasoningEffort() ??
          (isMissionOrchestratorBirth(
            tags,
            sessionId,
            getDecompSessionTypeFromTags(tags)
          )
            ? settingsService.getReasoningEffort()
            : undefined));
    const resolvedDefaults = resolveInteractionSettingsWithLegacyFallback(
      {
        interactionMode: settingsService.getInteractionMode(),
        autonomyLevel: settingsService.getAutonomyLevel(),
        autonomyMode: settingsService.getAutonomyMode(),
      },
      getManagedMaxAutonomyLevel()
    );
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
      ...getNewSessionPromptSettings(),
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
      ...(initialSettings?.subagentsInheritSystemPrompt !== undefined && {
        subagentsInheritSystemPrompt:
          initialSettings.subagentsInheritSystemPrompt,
      }),
      ...(initialSettings?.standardModelsToRestoreWhenUsageIsAvailable && {
        standardModelsToRestoreWhenUsageIsAvailable:
          initialSettings.standardModelsToRestoreWhenUsageIsAvailable,
      }),
      ...SessionService.daemonInitialSettings(initialSettings),
      ...(initialSettings?.fusion === true && { fusion: true }),
      ...(tags !== undefined && { tags }),
      ...sessionToolLists({ enabledToolIds, disabledToolIds, restrictToolIds }),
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
    // Renamed into place: a write cut short in place would leave settings no
    // reader can parse, for a session whose transcript already exists.
    writeFilesTogetherSync([
      {
        filePath: settingsPath,
        content: JSON.stringify(persistedSessionSettings, null, 2),
      },
    ]);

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
      title: explicitTitle ? title : null,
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
    const newSessionId = options?.sessionId ?? generateUUID();
    const fork = (hold: SessionHold | undefined) =>
      this.writeFork(
        newSessionId,
        hold,
        sourceSessionId,
        copyBoundary,
        newTitle,
        parentSessionId,
        source,
        options
      );
    // Whoever writes the copy enters its session. A fork that leaves the
    // active session where it is keeps no hold after: nothing runs the copy
    // until something loads it.
    return options?.preserveCurrentSession
      ? enterSession(newSessionId, () => fork(undefined))
      : this.hostingSession(newSessionId, fork);
  }

  private async writeFork(
    newSessionId: string,
    hold: SessionHold | undefined,
    sourceSessionId: string,
    copyBoundary: ForkCopyBoundary,
    newTitle: string,
    parentSessionId: string | undefined,
    source: string | undefined,
    options: ForkSessionOptions | undefined
  ): Promise<string> {
    await this.ensureFeatureFlagsSettled();
    const forkStartTime = Date.now();
    const metricsLabels = source ? { source } : {};
    Metrics.addToCounter(Metric.SESSION_FORK_COUNT, 1, metricsLabels);

    // Find the source session file
    const sourceSessionPath = this.findSessionFile({
      sessionId: sourceSessionId,
      searchAllProjects: true,
    });
    if (!sourceSessionPath || !fs.existsSync(sourceSessionPath)) {
      Metrics.addToCounter(Metric.SESSION_FORK_FAILURE_COUNT, 1, metricsLabels);
      throw new SessionNotFoundError({ sessionId: sourceSessionId });
    }

    logInfo('[Session] Forking session', {
      sessionId: newSessionId,
    });

    const sourceSessionSettings = this.readSuccessorSourceSettings(
      sourceSessionId,
      path.join(
        path.dirname(sourceSessionPath),
        `${sourceSessionId}.settings.json`
      )
    );
    const sourceTags: SessionTag[] | undefined = sourceSessionSettings?.tags;
    let forkedMissionTagMetadata = getMissionSessionTagMetadata(sourceTags);

    const targetHookContextIds =
      copyBoundary.kind === 'beforeMessage'
        ? hookContextMessageIds(copyBoundary.messageId)
        : [];
    // Read the source and copy events up to the boundary.
    const fileStream = fs.createReadStream(sourceSessionPath);
    let transcript: ForkTranscript;
    try {
      transcript = await readForkTranscriptEvents(
        readLfDelimitedLines(fileStream),
        copyBoundary,
        {
          // Hook context rows belong to the prompt they preceded; a fork
          // before that prompt leaves them behind with it.
          ownedByTarget: (row) => isPromptOwnedRow(row, targetHookContextIds),
          // Context and hook context rows, and the SessionStart context a
          // compaction saved before the prompt, were model input of the
          // prompt's request, so a fork during that request keeps them as
          // its prefix.
          sentAheadOfPrompt: (row) =>
            isPromptContextRow(row) ||
            isHookContextRow(row) ||
            isCompactionContextRow(row),
        }
      );
    } finally {
      fileStream.destroy();
    }
    const { lastMessageId: lastMsgId } = transcript;
    // A doc request asks the source's human, so the fork starts with none.
    const forkedEvents = transcript.events.filter(
      (line) => !isAttentionRequestLine(line)
    );
    const sourceHeader = SessionSummaryEventSchema.safeParse(
      forkedEvents[0] === undefined ? undefined : JSON.parse(forkedEvents[0])
    );
    if (!sourceHeader.success) {
      Metrics.addToCounter(Metric.SESSION_FORK_FAILURE_COUNT, 1, metricsLabels);
      throw new MetaError(
        'Invalid session file: first line is not session_start event'
      );
    }
    const summaryEvent = sourceHeader.data;
    const orgVisibility = await resolveActiveOrgVisibility(
      getRuntimeAuthConfig()
    );
    if (
      !isSessionVisibleForActiveOrg({
        sessionOrganizationId: summaryEvent.organizationId,
        activeOrganizationId: orgVisibility.activeOrganizationId,
        additionalOrganizationIds: orgVisibility.additionalOrganizationIds,
        airgapEnabled: orgVisibility.airgapEnabled,
      })
    ) {
      throw new SessionNotFoundError({ sessionId: sourceSessionId });
    }
    const effectiveSourceCwd =
      options?.cwdOverride ??
      summaryEvent.lastCwd ??
      summaryEvent.cwd ??
      this.currentSessionCwd ??
      getAgentWorkingDirectory();
    const cwd = effectiveSourceCwd;
    await getDiskAdmission().assertCanStartWork(cwd);
    let newSessionPath: string;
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
    const summaryMissionId =
      summaryEvent.decompSessionType === DecompSessionType.Orchestrator
        ? (summaryEvent.decompMissionId ?? sourceSessionId)
        : summaryEvent.decompMissionId;
    const summaryMissionTagMetadata =
      summaryEvent.decompSessionType && summaryMissionId
        ? { role: summaryEvent.decompSessionType, missionId: summaryMissionId }
        : null;
    forkedMissionTagMetadata =
      forkedMissionTagMetadata ?? summaryMissionTagMetadata;
    const summaryBase = { ...summaryEvent, cwd: effectiveSourceCwd };
    const hostId =
      summaryEvent.hostId ??
      (await getHostIdentityService().getHostIdentity()).hostId;
    delete summaryBase.decompSessionType;
    delete summaryBase.decompMissionId;
    delete summaryBase.lastCwd;

    if (transcript.invalidTarget !== undefined) {
      Metrics.addToCounter(Metric.SESSION_FORK_FAILURE_COUNT, 1, metricsLabels);
      throw new MetaError(
        {
          sideband: 'Cannot fork before a transcript-only message',
          imported:
            'Cannot rewind or fork to a message imported from another tool',
          notFound: 'Target message not found in source session',
        }[transcript.invalidTarget]
      );
    }

    // A fork of a Task child is not that Task's child, so it names neither the
    // Task's parent nor the Task's tool call as its caller.
    const isTaskChildSource = hasTaskSubagentSessionTag(sourceTags);
    const forkSummary: SessionSummaryEvent = {
      ...summaryBase,
      id: newSessionId,
      title: newTitle,
      isSessionTitleManuallySet: options?.isTitleManuallySet === true,
      sessionTitleUpdatedAt:
        options?.isTitleManuallySet === true ? Date.now() : undefined,
      sessionTitleAutoStage: undefined,
      // A fork keeps its source's title verbatim, even one that equals the
      // first message, so loading it must not retry an LLM title.
      isSessionTitleLoadRetryDisabled: true,
      parent: parentSessionId || summaryEvent.parent,
      // Propagate callingSessionId only for btw forks so the daemon registry
      // can link them back to their parent (used by restoreEntries). Regular
      // /fork sessions should appear as top-level entries in the sidebar.
      callingSessionId: options?.useBtwDirectory
        ? parentSessionId || summaryEvent.callingSessionId
        : isTaskChildSource
          ? undefined
          : summaryEvent.callingSessionId,
      callingToolUseId: isTaskChildSource
        ? undefined
        : summaryEvent.callingToolUseId,
      hostId,
      forkedAtMessageId: lastMsgId,
    };
    forkedEvents[0] = JSON.stringify(forkSummary);
    // Reactions follow their message, so a copied message also carries the
    // reactions people made on the source after the cut.
    const forkReactions = getForkMessageReactionChanges({
      forkedLines: forkedEvents,
      sourceReactions: (await readMessageReactions(sourceSessionPath)) ?? [],
    });
    const forkReactionTimestamp = new Date().toISOString();
    for (const change of forkReactions.changes) {
      forkedEvents.push(
        JSON.stringify({
          type: 'message_reaction',
          id: generateUUID(),
          timestamp: forkReactionTimestamp,
          ...change,
        } satisfies MessageReactionEvent)
      );
    }

    // Compute the merged settings for the new fork (preserving source model,
    // reasoning effort, etc. and adding any extra tags). A fork is an
    // independent session under the user's control, so it does not keep
    // working for the automation run that spawned its source, nor is it a
    // run itself when its source was one: with the marker or the run tag,
    // its memory edits would be attributed to that run and win over the
    // user's own, and the file-write guard would refuse its direct memory
    // writes. The run tag is dropped rather than retyped: the other tag
    // types name the setup and Improve sessions, which a fork is not. The
    // user started the fork, not a top-level session, so the started-by
    // marker stays on the source only.
    const inheritableSourceTags = sourceTags?.filter(
      (tag) =>
        tag.name !== SESSION_TAG_REWIND &&
        tag.name !== SESSION_TAG_STARTED_BY_TOP_LEVEL &&
        tag.name !== SESSION_TAG_AUTOMATION_RUN_CONTEXT &&
        !(
          tag.name === SESSION_TAG_AUTOMATION &&
          getAutomationSessionInfo([tag])?.type === 'run'
        )
    );
    const baseTags = forkedMissionTagMetadata
      ? upsertMissionSessionTag(inheritableSourceTags, forkedMissionTagMetadata)
      : inheritableSourceTags;
    const extraTags = options?.extraTags ?? [];
    // No fork is a Task child, whether it would inherit a Task-child tag or
    // be asked for one: its new id has no Task invocation behind it.
    const combinedTags = (
      extraTags.length === 0
        ? baseTags
        : [
            ...(baseTags ?? []),
            ...extraTags.filter(
              (tag) => !(baseTags ?? []).some((t) => t.name === tag.name)
            ),
          ]
    )?.filter((tag) => !hasTaskSubagentSessionTag([tag]));
    // Every /btw fork, whichever client created it, runs under the read-only
    // permission policy until it is promoted (which clears both tags).
    const mergedTags =
      combinedTags &&
      hasBtwForkSessionTag(combinedTags) &&
      !combinedTags.some((tag) => tag.name === SESSION_TAG_READ_ONLY)
        ? [...combinedTags, { name: SESSION_TAG_READ_ONLY }]
        : combinedTags;
    // A fork in a droid exec its caller invoked starts the run's session, so
    // once its source is admitted it asks as a new session does. An
    // in-session copy starts nothing until it is loaded, and that load asks.
    if (!options?.preserveCurrentSession && isDirectlyInvokedExec()) {
      await getSettingsService().askOrgPolicyForSessionStart();
    }
    // A fork is a new session, so it gets the same automatic legacy-model
    // upgrade as one created from scratch, including keeping a model a
    // programmatic caller names as an override; the source session keeps its
    // models. A /btw side chat is the exception: it must run the parent's
    // exact model to reuse the parent's prompt cache.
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
      isFusionWorker: false,
    });
    const forkLegacyModelUpgrades = hasBtwForkSessionTag(mergedTags)
      ? []
      : await this.resolveLegacyModelUpgrades({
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
    // key, so its first request reads the history the source cached.
    const forkPromptCacheKey: SessionSettings['promptCacheKey'] =
      options?.keepPromptCacheKey
        ? {
            key: sourceSessionSettings?.promptCacheKey?.key ?? sourceSessionId,
            source: 'fork',
          }
        : undefined;
    const forkUpgradedModels = applyLegacyModelUpgradesToGeneral(
      { sessionDefaultSettings: sourceModelSettings },
      forkLegacyModelUpgrades
    )?.sessionDefaultSettings;
    const forkedSessionSettings = {
      ...(sourceSessionSettings ?? {}),
      ...sourceModelSettings,
      // An upgrade replaces only the model: the saved levels hold across it.
      model: forkUpgradedModels?.model ?? sourceModelSettings.model,
      specModeModel:
        forkUpgradedModels?.specModeModel ?? sourceModelSettings.specModeModel,
      assistantActiveTimeMs: 0,
      tokenUsage: undefined,
      inclusiveTokenUsage: undefined,
      childInclusiveTokenUsageBySessionId: undefined,
      lastCallTokenUsage: undefined,
      archivedAt: undefined,
      tags: mergedTags,
      // Older CLIs pin task tools to a saved value; a fork carries none.
      workstreamTasks: undefined,
      // A /fork of a root session is itself a root session, so a copied
      // selection would make it a Fusion session the user never chose.
      fusion: undefined,
      // Other forks start their own key.
      promptCacheKey: forkPromptCacheKey,
      standardModelsToRestoreWhenUsageIsAvailable:
        resolveForkStandardModelsToRestore(
          sourceSessionSettings?.standardModelsToRestoreWhenUsageIsAvailable,
          options?.modelOverrides
        ),
      btwSource: hasBtwForkSessionTag(mergedTags)
        ? this.captureBtwSource(
            sourceSessionId,
            sourceSessionSettings,
            transcript.trimmedEvents ?? []
          )
        : undefined,
    };

    const interrupted = transcript.openScriptCallIds
      ? interruptedScriptCallResults(
          parseCopiedMessageEvents(forkedEvents),
          transcript.openScriptCallIds
        )
      : [];
    forkedEvents.push(...interrupted.map((event) => JSON.stringify(event)));
    // The fork point stays the last source message; the fork's own history
    // continues from its last row.
    const forkTailId = interrupted.at(-1)?.id ?? lastMsgId;
    // Its message rows are an unchanged prefix of the source's, then the
    // interrupted results stamped past them, so stamped rows keep the
    // source's seq order and never repeat an id; the desktop
    // optimistic read (apps/desktop/src/main/readSessionFile.ts) depends on
    // that, and later rows go through appendMessageEventToTranscriptSync.
    const newSessionContent = `${forkedEvents.map(escapeJsonLineSeparators).join('\n')}\n`;
    assertMayStart('forkSession');
    // The fork continues its source, found visible above. A side chat
    // sources no session environment.
    if (!hasBtwForkSessionTag(mergedTags)) {
      this.inheritSessionEnvAtCreation(newSessionId, sourceSessionId);
    }
    // The fork's settings carry its permissions, such as its tool lists and
    // a side chat's read-only tags, and no later save writes a list the file
    // lacks. Both files land together or neither does, so no fork exists
    // without its settings or with a partial transcript.
    writeFilesTogetherSync([
      {
        filePath: this.getSessionSettingsPath(
          newSessionId,
          path.dirname(newSessionPath)
        ),
        content: JSON.stringify(forkedSessionSettings, null, 2),
      },
      { filePath: newSessionPath, content: newSessionContent },
    ]);

    Metrics.addToCounter(Metric.SESSION_FORK_SUCCESS_COUNT, 1, metricsLabels);
    Metrics.recordHistogram(
      Metric.SESSION_FORK_LATENCY,
      (Date.now() - forkStartTime) / 1000,
      metricsLabels
    );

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
        forkCreateParams,
        { consent: forkCloudSyncConsent }
      );
      if (!options?.useBtwDirectory) {
        this.registerIfContentRefused(forkCreateSent, forkRegistration);
      }

      void cloudSyncService.syncMessages(
        newSessionId,
        toCloudReplayMessages(parseCopiedMessageEvents(forkedEvents)),
        { consent: forkCloudSyncConsent }
      );
      if (forkReactions.reactions.length > 0) {
        void cloudSyncService.syncMessageReactions(
          newSessionId,
          forkReactions.reactions,
          { consent: forkCloudSyncConsent }
        );
      }
      void cloudSyncService.syncSessionSettings(
        newSessionId,
        forkedSessionSettings,
        { consent: forkCloudSyncConsent }
      );
    } else if (!options?.skipRemoteCreation && !options?.useBtwDirectory) {
      this.registerSessionMetadata({
        ...forkRegistration,
        ...this.createOnSync(forkCreateParams),
      });
    }

    if (options?.preserveCurrentSession) {
      // Update the session index so the next listing immediately knows about
      // this fork (including isBtwFork from the settings tags).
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
        parentId: forkTailId ?? undefined,
      });
      if (
        hasBtwForkSessionTag(mergedTags) &&
        sourceSessionId === this.currentSessionId
      ) {
        // A client that keeps a side chat's forks until the user closes it
        // names the side chat in the tag; the TUI deletes its fork after
        // every answer.
        const keptUntilClosed =
          mergedTags?.find((tag) => tag.name === SESSION_TAG_BTW_FORK)
            ?.metadata?.[BTW_FORK_SIDE_CHAT_ID_METADATA_KEY] !== undefined;
        notePromptCacheSideChatActivity(sourceSessionId, {
          contextTokens:
            this.lastCallTokenUsage.inputTokens +
            this.lastCallTokenUsage.cacheReadTokens,
          forkSessionId: newSessionId,
          ...(keptUntilClosed && { sideChatFile: newSessionPath }),
        });
      }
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
      hold,
    });
    this.lastMessageId = forkTailId;
    this.persistedMessageSeqs = new Map(
      parseCopiedMessageEvents(forkedEvents).map((event) => [
        event.id,
        event.seq,
      ])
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
    this.hasManagedCounts = false;
    this.lastCallTokenUsage = createEmptyLastCallTokenUsage();
    this.withheldLastCallContextTokens = undefined;
    this.refreshProviderRouting({ refreshRouting: true });
    this.syncAutomationSkillSource(
      SessionService.getAutomationRunId(this.sessionSettings.tags)
    );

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
    /** The fork's last message, for a fork that is not the current session. */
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
            ...systemNoticeMarker(MessageVisibility.UserOnly),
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
   * Provider a lock would record for `modelId`, or undefined when that says
   * nothing about the history: Auto Model, whose pick can change with every
   * message, and an unknown id, which resolves to the default model's config.
   */
  private getLockProviderForModel(modelId: string): ModelProvider | undefined {
    if (isRouterModel(modelId)) return undefined;
    const config = getTuiModelConfig(modelId);
    return config.isUnknownFallback ? undefined : config.modelProvider;
  }

  /**
   * Moves an existing provider lock along with a change from `fromModelId`
   * to `toModelId`. A lock left on the previous provider makes the next
   * load, and every fork, serialize history the live session sends as-is.
   *
   * The lock moves when the change serialized the history, or a summary
   * already covered it. A change that kept the history moves it only from
   * `fromModelId`'s provider to a model with the same wire format (Droid
   * Core and a custom chat-completions model); across wire formats the lock
   * stays, so the next load or fork still serializes that history.
   */
  public syncLockedModelProvider({
    fromModelId,
    toModelId,
    historySerialized,
  }: {
    fromModelId: string;
    toModelId: string;
    historySerialized: boolean;
  }): void {
    const lock = this.sessionSettings.providerLock;
    if (!lock || this.isViewingRemoteSession()) return;
    const provider = this.getLockProviderForModel(toModelId);
    if (provider === undefined || provider === lock) return;
    if (
      !historySerialized &&
      (this.getLockProviderForModel(fromModelId) !== lock ||
        predictModelSwitchEffects(fromModelId, toModelId).requiresCompaction)
    ) {
      return;
    }
    this.updateLockedModelProvider(provider);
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
  private migrateSessionModelsOnLoad(
    record: (fact: SettingsProvenanceFact) => void
  ): SlotModelFallback | undefined {
    return this.migrateSessionModels({
      enforceProviderLock: true,
      record,
      source: 'resumed',
    });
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
    source: string;
    specSource?: string;
  }): SlotModelFallback | undefined {
    const slot = this.getActiveModelSlot();
    const specSlotIsActive = slot === 'specModeModel';

    const mainFallback = this.migrateSessionModelSlot({
      label: 'model',
      record: options.record,
      source: options.source,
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
      source: options.specSource ?? options.source,
      get: () => this.sessionSettings.specModeModel,
      set: (next) => this.setSpecModeModel(next),
      // Provider lock applies to the active turn's provider routing; the
      // spec-mode model is not expected to honor it.
      enforceProviderLock: false,
      requireAllowedModel:
        options.requireAllowedInitialModels?.specModeModel ?? false,
    });

    const fallback = specSlotIsActive ? specModeFallback : mainFallback;
    return fallback && { ...fallback, slot };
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
    // Saved and run levels are clamped apart: the run's elevation must not
    // be saved, and the saved level must not lose the run.
    if (this.runAutonomy) {
      this.runAutonomy = {
        ...this.runAutonomy,
        autonomyLevel: applyMaxAutonomyLevel(this.runAutonomy.autonomyLevel),
      };
    }
    const savedLevel = this.getSavedAutonomyLevel();
    const cappedSavedLevel = applyMaxAutonomyLevel(savedLevel);
    if (cappedSavedLevel !== savedLevel) {
      this.saveAutonomy(this.getSavedInteractionMode(), cappedSavedLevel);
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
        source: 'turn',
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
   * org-managed settings have propagated into SettingsService and the
   * member's user servers (cloud) list has its first answer (both bounded
   * by the org settings budget and waited for together), then
   * re-validates this session's pinned model/autonomy against the hydrated
   * policy. A failed remote load proceeds on the last-known snapshot after
   * logging; unlike auto-update authorization, user turns must remain
   * available offline.
   *
   * Awaited by the turn owners before each external turn they serve (exec
   * runners, the JSON-RPC worker per user message and pending-tools resume),
   * where that turn is the enforcement opportunity. The interactive TUI
   * send path must NOT await this — serializing the first send behind org
   * hydration recreates the swallowed-Esc regression class the send-path
   * readiness join removal fixed; the TUI gets
   * `scheduleOrgPolicyRevalidation` at session create/load instead.
   *
   * Resolves with how the join settled so the turn owner can attribute the
   * wait: `TimedOut` when the cloud session-defaults pull outlived its
   * startup budget or the user servers (cloud) list outlived the join's,
   * `Degraded` when the org load was not authoritative or the pull failed,
   * `Released` otherwise. `turnId` keys the nested
   * cloud-defaults sample; undefined for a turn without one (a pending-tools
   * resume).
   */
  public async joinOrgPolicyBeforeTurn(
    turnId: string | undefined
  ): Promise<PreTurnStepOutcome> {
    const settingsService = getSettingsService();
    // Started before the org wait so the turn waits for the slower of the
    // two, not their sum: a Prem with user servers (cloud) turned off still
    // answers the list request. It never rejects, so nothing is left
    // unhandled when the org wait throws.
    const userCloudMcpServers = recordPreTurnStep({
      step: PreTurnStep.UserCloudMcpServers,
      run: async () =>
        (await settingsService.waitForUserCloudMcpServers())
          ? PreTurnStepOutcome.Released
          : PreTurnStepOutcome.TimedOut,
      labelsOf: (outcome) => ({
        sessionId: this.getCurrentSessionId() ?? undefined,
        turnId,
        outcome,
      }),
    });
    const authoritative = await settingsService.waitForOrgSettingsApplied();
    await settingsService.joinOrgSettingsRefreshInflight();
    const userCloudMcpServersOutcome = await userCloudMcpServers;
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
    const cloudDefaults = await recordPreTurnStep({
      step: PreTurnStep.CloudDefaults,
      run: async () => {
        const settlement =
          await settingsService.waitForCloudSessionDefaultsSettled();
        switch (settlement) {
          case CloudSessionDefaultsSettlement.Settled:
            return PreTurnStepOutcome.Released;
          case CloudSessionDefaultsSettlement.TimedOut:
            return PreTurnStepOutcome.TimedOut;
          case CloudSessionDefaultsSettlement.Failed:
            return PreTurnStepOutcome.Degraded;
          default:
            return assertNever(settlement);
        }
      },
      labelsOf: (outcome) => ({
        sessionId: this.getCurrentSessionId() ?? undefined,
        turnId,
        outcome,
      }),
    });
    this.reapplyGlobalAutonomyDefaultsIfUntouched();
    this.revalidateSessionAgainstOrgPolicy();
    // A budget explains the join's duration better than a degraded load.
    if (cloudDefaults !== PreTurnStepOutcome.Released) return cloudDefaults;
    if (userCloudMcpServersOutcome !== PreTurnStepOutcome.Released) {
      return userCloudMcpServersOutcome;
    }
    return authoritative
      ? PreTurnStepOutcome.Released
      : PreTurnStepOutcome.Degraded;
  }

  /**
   * Detached org-policy revalidation for a just-created or just-loaded
   * session: once hydrated policy lands, re-clamp the session's pinned model
   * and autonomy; once cloud session defaults land, however long after the
   * startup budget, re-derive still-default autonomy and re-clamp again.
   * Deliberately fire-and-forget so no turn ever serializes behind org
   * hydration; the residual window before policy lands is covered by the
   * daemon-spawned worker's own pre-turn join — every external turn ingress
   * awaits `joinOrgPolicyBeforeTurn` in the process that serves the turn.
   * No turn waits here, so it never takes the turn's bounded join.
   *
   * Scope: internal continuation turns (mission handoff nudges, spec-handoff
   * recursion, queued/stop-hook continuations) run on the policy their flow's
   * head turn joined; they never re-join mid-flow.
   */
  private scheduleOrgPolicyRevalidation(): void {
    const settingsService = getSettingsService();
    void (async () => {
      await settingsService.waitForOrgSettingsApplied();
      this.revalidateSessionAgainstOrgPolicy();
      if (!(await settingsService.waitForCloudSessionDefaultsWithoutDeadline()))
        return;
      this.reapplyGlobalAutonomyDefaultsIfUntouched();
      this.revalidateSessionAgainstOrgPolicy();
    })().catch((error: unknown) => {
      logException(
        error,
        '[SessionService] Detached org-policy revalidation failed'
      );
    });
  }

  /**
   * Tells the user in the transcript that a migration moved the model the
   * session runs, so they are not surprised by the model they end up talking
   * to. Decides and writes with no await, so nothing can move the session
   * in between: the notice is written only to `sessionId` while it
   * is current and its `fallback.slot` is active and still runs the
   * fallback, and not when the caller's loaded messages already end with it
   * as a notice. Returns the notice as written, or nothing. Informational:
   * never throws.
   */
  private postModelFallbackNotice(
    sessionId: string,
    fallback: SlotModelFallback | undefined,
    loadedMessages: readonly FactoryDroidMessage[] = []
  ): FactoryDroidMessage | undefined {
    const last = loadedMessages.at(-1);
    if (
      !fallback ||
      sessionId !== this.currentSessionId ||
      this.getActiveModelSlot() !== fallback.slot ||
      this.getDisplayActiveModel() !== fallback.fallbackModelId ||
      (last?.visibility === MessageVisibility.UserOnly &&
        isMessageText(last, fallback.message))
    ) {
      return undefined;
    }
    try {
      const notice = userOnlySystemMessage(fallback.message);
      const result = this.appendMessageToSessionUnlocked(notice, {
        sessionId,
        sessionPath: this.getSessionMessagesPath(
          sessionId,
          this.currentSessionStorageDir
        ),
        id: this.unpersistedMessageId(notice.id),
      });
      return result.appended ? result.committedMessage : undefined;
    } catch (error) {
      logException(error, '[Session] Failed to post model fallback notice', {
        sessionId,
      });
      return undefined;
    }
  }

  /**
   * Appends a user-only system notice to the current session, or to
   * `sessionId` when the notice belongs to another one (a hook batch that
   * outlived a session switch): that session's transcript takes it as
   * {@link appendHookExecution} takes its row. Writes now, with no await:
   * `onAppended` is called with the notice as written, in the synchronous
   * block that publishes it as MessageCreated. Returns the append's own
   * result: only an appended notice was written and published. A dropped one
   * names why nothing was written.
   */
  public async appendUserOnlySystemMessage(
    text: string,
    options?: {
      sessionId?: string;
      /** The notice's own id, for a row readers find by id; a new one otherwise. */
      id?: string;
      onAppended?: (row: FactoryDroidMessage) => void;
      /** The hook row whose error this notice repeats. */
      hookRowId?: string;
      /** Lets clients that drop system notices show this one. */
      noticeKind?: SystemNoticeKind;
      /** On a reasoning-level notice: the step-down it reports. */
      reasoningEffortStepDown?: FactoryDroidMessage['reasoningEffortStepDown'];
    }
  ): Promise<AppendMessageToSessionResult> {
    const message = {
      ...userOnlySystemMessage(
        text,
        options?.hookRowId,
        options?.noticeKind,
        options?.reasoningEffortStepDown
      ),
      ...(options?.id !== undefined && { id: options.id }),
    };
    const sessionId = options?.sessionId ?? this.currentSessionId ?? undefined;
    const sessionPath = sessionId && this.resolveSessionEventPath(sessionId);
    if (!sessionId || !sessionPath) {
      logWarn('[Session] Dropped a notice: its session has no transcript', {
        sessionId,
      });
      return {
        id: message.id,
        appended: false,
        reason: SessionAppendDropReason.NoTranscript,
      };
    }
    const result = this.appendMessageToSessionUnlocked(message, {
      sessionId,
      sessionPath,
      id: message.id,
    });
    if (result.appended) options?.onAppended?.(result.committedMessage);
    return result;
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
    source: string;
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
      slot.set(next);
      resolved = slot.get() ?? next;
      slot.record(modelChange(slot.label, previous, resolved, reason));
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

    // A custom model that is gone or denied moves to an allowed model instead
    // of failing on the first message; only no allowed model at all refuses.
    const customFallback = this.findCustomModelFallback(resolved);
    if (customFallback) {
      this.logCustomModelFallback(customFallback, slot.source, slot.label);
    }
    if (customFallback && getFlag(FactoryFeatureFlags.UnifiedModelFallbacks)) {
      const applied = this.toAppliedCustomModelFallback(
        resolved,
        customFallback
      );
      if (applied) {
        appliedFallback = applied;
        migrate(
          applied.fallbackModelId,
          customFallback.reason === 'missing'
            ? Reason.UnknownModel
            : Reason.PolicyDenied
        );
      } else if (slot.requireAllowedModel) {
        throw new MetaError('No models allowed by organization policy', {
          sessionId: this.currentSessionId ?? undefined,
          value: slot.label,
          modelId: loggableModelRef(resolved),
        });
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
    // history no longer shows an assistant reply, such as after compaction;
    // a call whose counts the proxy withheld records only credits.
    const usage = this.sessionTokenUsage;
    const claim =
      turn.isFirstTurn &&
      !pinned &&
      usage.inputTokens +
        usage.cacheReadTokens +
        usage.cacheCreationTokens +
        usage.outputTokens ===
        0 &&
      (usage.factoryCredits ?? 0) === 0;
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

  public getThinkingDisplay(): ThinkingDisplay | undefined {
    return this.sessionSettings.thinkingDisplay;
  }

  public getClaudeProgressUpdateCadence(): boolean {
    return this.sessionSettings.claudeProgressUpdateCadence === true;
  }

  /**
   * Follows the live flag, so every workstream gains the task tools as soon as
   * the flag turns on. A `workstreamTasks` value older CLIs saved in session
   * settings is ignored.
   */
  public getWorkstreamTasks(): boolean {
    return isWorkstreamTasksEnabled();
  }

  /**
   * Gives a session created before these settings existed, or forked from one,
   * the prompt settings a new session gets now. A setting the session already
   * has is kept, so only the first user turn after the flags turn on changes
   * the request prefix. Task subagents keep the settings they were created with.
   */
  public applyNewSessionPromptSettings(): void {
    const sessionId = this.currentSessionId;
    if (!sessionId || this.isViewingRemoteSession()) return;
    if (hasTaskSubagentSessionTag(this.sessionSettings.tags)) return;
    const defaults = getNewSessionPromptSettings();
    const keys: string[] = [];
    if (
      this.sessionSettings.thinkingDisplay === undefined &&
      defaults.thinkingDisplay !== undefined
    ) {
      this.sessionSettings.thinkingDisplay = defaults.thinkingDisplay;
      keys.push('thinkingDisplay');
    }
    if (keys.length === 0) return;
    this.saveSessionSettings({ async: false, shouldSyncToCloud: true });
    logInfo(
      '[Session] Applied new-session prompt settings to an existing session',
      {
        sessionId,
        keys,
      }
    );
    this.emitSessionSettingsChanged();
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
    if (computeLastCallCompactionTokens(this.lastCallTokenUsage) > 0) {
      this.withheldLastCallContextTokens = undefined;
    }

    this.scheduleSessionTokenUsageEmit({ isTokenStreaming });
  }

  /**
   * Records the agent loop's context size for a call whose token counts the
   * Factory proxy withheld. Surfaces get it only as a context share, so
   * nothing is persisted.
   */
  public setWithheldLastCallContextTokens(tokens: number): void {
    if (!this.currentSessionId) return;
    this.withheldLastCallContextTokens = tokens;
    this.scheduleSessionTokenUsageEmit({ isTokenStreaming: false });
  }

  /**
   * Accumulates and persists one billed provider attempt's usage. Attempts
   * that are retried, cut, resampled or aborted after reporting prompt tokens
   * are billed by the proxy, so they count toward `/cost` totals too.
   */
  public commitTurnTokenUsage(
    usage: RecordedTokenUsage,
    requestModelId: string,
    { viaFactoryProxy }: { viaFactoryProxy: boolean }
  ): void {
    if (!this.currentSessionId) return;

    // A withheld call carries the credits the proxy adds in place of counts.
    if (
      viaFactoryProxy &&
      usage.factoryCredits === undefined &&
      mayHoldManagedTokenCounts(usage)
    ) {
      this.hasManagedCounts = true;
    }
    if (this.hasManagedCounts) {
      delete this.sessionTokenUsage.tokenCountsScope;
    } else {
      this.sessionTokenUsage.tokenCountsScope = TokenCountsScope.ByokOnly;
    }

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
    usage: RecordedTokenUsage,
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
        cacheCreationTtlBreakdown: {
          oneHourInputTokens: usage.cacheCreationOneHourTokens,
        },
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

  /** A session's tags as this machine saved them; undefined when it has none here. */
  public readSavedSessionTagsById(sessionId: string): SessionTag[] | undefined {
    const settingsPath = this.findSessionSettingsPath(sessionId, true);
    return settingsPath ? readSessionSettings(settingsPath)?.tags : undefined;
  }

  public readSessionInclusiveTokenUsage(sessionId: string): TokenUsage | null {
    const settingsPath = this.findSessionSettingsPath(sessionId, true);
    if (!settingsPath || !fs.existsSync(settingsPath)) {
      return null;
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
    const contextUsageRatio = this.getContextUsageRatio();
    const tokenUsageJson = JSON.stringify({
      tokenUsage,
      inclusiveTokenUsage,
      lastCallTokenUsage,
      contextUsageRatio,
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
          ...(contextUsageRatio !== undefined && { contextUsageRatio }),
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

  /**
   * One session's cumulative usage with its subagents' included, and the
   * subagents' share alone. The current session reports its live counters.
   * Another session reports its stored settings once the writes it still owed
   * when the process left it have landed: usage is saved asynchronously, so
   * its last commits can still be waiting on the settings lock.
   */
  public async getSessionUsageTotals(sessionId: string): Promise<{
    inclusive: TokenUsage;
    child: TokenUsage;
  }> {
    if (sessionId !== this.currentSessionId) {
      await this.waitForPendingSessionSettingsWrites(sessionId);
    }
    if (sessionId === this.currentSessionId) {
      return {
        inclusive: this.getInclusiveTokenUsage(),
        child: this.getChildTokenUsage(),
      };
    }
    const settingsPath = this.findSessionSettingsPath(sessionId, true);
    const stored = (settingsPath && readSessionSettings(settingsPath)) || {};
    return {
      inclusive: computeSessionInclusiveTokenUsage(stored),
      child: computeSessionChildTokenUsage(stored),
    };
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
   * Returns the latest main-conversation call's usage, without accumulating
   * usage from prior model calls.
   */
  public getLastCallTokenUsage(): Pick<
    TokenUsage,
    'inputTokens' | 'outputTokens' | 'cacheReadTokens'
  > {
    return { ...this.lastCallTokenUsage };
  }

  /**
   * The latest call's context size as threshold compaction counts it: the
   * reported counts, or the estimate for a call whose counts were withheld.
   */
  public getLastCallContextTokens(): number {
    return (
      this.withheldLastCallContextTokens ??
      computeLastCallCompactionTokens(this.lastCallTokenUsage)
    );
  }

  /**
   * Share of the session model's compaction limit the latest call filled,
   * matching the TUI footer's meter. Undefined before any call reports usage.
   */
  public getContextUsageRatio(): number | undefined {
    const contextTokens = this.getLastCallContextTokens();
    // Resolving the limit before any call has reported usage would warn on
    // an unprimed Auto Model session.
    if (contextTokens <= 0) return undefined;
    return computeContextUsageRatio(
      contextTokens,
      getSettingsService().getCompactionTokenLimitForModel(this.getModel())
    );
  }

  /**
   * Resets token usage to zero.
   */
  private resetTokenUsage(): void {
    this.sessionTokenUsage = createEmptyTokenUsage();
    this.sessionSettings.tokenUsage = { ...this.sessionTokenUsage };
    this.sessionSettings.childInclusiveTokenUsageBySessionId = {};
    this.recomputeInclusiveTokenUsage();
    this.hasManagedCounts = false;
    this.lastCallTokenUsage = createEmptyLastCallTokenUsage();
    this.withheldLastCallContextTokens = undefined;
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
    // Also ends a handshake still in progress, which would otherwise open a
    // socket no turn can reach.
    this.closeResponsesWsSession();
    this.transcriptSyncSubscription?.unsubscribe();
    this.transcriptSyncSubscription = undefined;
    for (const [sessionId, source] of this.heldCreateSources) {
      this.detachHeldCreateSource(sessionId, source);
    }
    this.heldCreateSources.clear();
    // Clear before awaiting: a pending emit that fires while hooks settle
    // would resolve the owning agent scope after it began disposing.
    this.resetSessionTokenUsageEmitter();
    try {
      await this.endSessionStartHooks();
      await this.settleSessionSettingsWrites();
    } finally {
      // After the session's last writes: with the hold gone another
      // process may host the session, and would write the same files.
      this.activeSessionHold?.release();
      this.activeSessionHold = undefined;
    }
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

  public isTranscriptFrozen(): boolean {
    return this.transcriptFrozen;
  }

  /**
   * Ends every disk wait until the next turn: an append that hits a full
   * disk, or one already waiting for space, rejects at once. Stop gives no
   * reason and the append rejects as aborted, so the turn ends cancelled. A
   * turn refused on a full disk gives its refusal, and the append rejects
   * with its own disk-full error. Whichever closes the waits first decides
   * for the rest of the turn.
   */
  public abortMessageWrites(refusal?: Error): void {
    this.messageWriteStop.abort(refusal);
  }

  /** The next turn: appends wait for disk space again, to a new deadline. */
  public beginMessageWrites(): void {
    if (this.messageWriteStop.signal.aborted) {
      this.messageWriteStop = new AbortController();
    }
    this.messageWriteDeadline = undefined;
  }

  /**
   * The worker's exit or its session's close, for good: an append that hits
   * a full disk, or one already waiting for space, rejects with its own
   * disk-full error unless Stop has closed the turn's latch, and no later
   * turn waits again.
   */
  public endDiskWaits(): void {
    this.diskWaitsEnded.abort();
  }

  /**
   * Runs `write` in this step, or behind the session's appends that a full
   * disk holds, in the step the last one ahead of it settles.
   */
  private writeMessageInOrder<T>(
    sessionId: string,
    write: () => T | Promise<T>
  ): T | Promise<T> {
    const held = this.heldMessageWrites.get(sessionId);
    if (!held) return write();
    return new Promise<T>((resolve) => {
      held.behind.push(() => {
        let settled = true;
        // Async, so that a throw from `write` rejects this append and not
        // the one whose settling released it.
        resolve(
          (async () => {
            const written = write();
            settled = !(written instanceof Promise);
            return written;
          })()
        );
        return settled;
      });
    });
  }

  /**
   * Called in the step the append at the disk settles: the ones behind it
   * write now, in order, until one waits at the disk in its turn. With none
   * left the session's appends write in their callers' steps again.
   */
  private releaseHeldMessageWrites(
    sessionId: string,
    held: HeldMessageWrites
  ): void {
    for (let next = held.behind.shift(); next; next = held.behind.shift()) {
      if (!next()) return;
    }
    this.heldMessageWrites.delete(sessionId);
    // The episode is over; one that ended before its deadline leaves the
    // next full disk a whole one.
    if (
      this.heldMessageWrites.size === 0 &&
      !this.messageWriteDeadline?.aborted
    ) {
      this.messageWriteDeadline = undefined;
    }
    held.drained.resolve();
  }

  /**
   * Writes and commits in this step, so nothing runs between a record and
   * its commit, or waits out the full disk `write` says refused the record.
   * Every other end goes to `fail`.
   */
  private writeOrWaitOutFullDisk<W, T>(
    sessionId: string,
    sessionPath: string,
    write: () => { written: W } | { diskFull: unknown },
    commit: (written: W) => T,
    fail: (error: unknown) => never
  ): T | Promise<T> {
    const attempt = (): MessageWriteAttempt<T> => {
      let outcome: ReturnType<typeof write>;
      try {
        outcome = write();
      } catch (error) {
        return fail(error);
      }
      return 'diskFull' in outcome
        ? outcome
        : { committed: commit(outcome.written) };
    };
    const first = attempt();
    return 'committed' in first
      ? first.committed
      : this.retryOnFullDisk(
          sessionId,
          sessionPath,
          first.diskFull,
          attempt,
          fail
        );
  }

  /**
   * After the full disk refused a write with `diskFull`: holds the session's
   * later appends behind this one, from this step, and attempts again each
   * time a fresh disk sample leaves Full. Stop ends the wait with its abort
   * reason, so the turn ends cancelled. The episode's deadline, a turn
   * refused on the full disk, or the worker's exit ends it with the write's
   * disk-full error.
   */
  private async retryOnFullDisk<T>(
    sessionId: string,
    sessionPath: string,
    diskFull: unknown,
    attempt: () => MessageWriteAttempt<T>,
    fail: (error: unknown) => never
  ): Promise<T> {
    const held = this.heldMessageWrites.get(sessionId) ?? {
      behind: [],
      drained: Promise.withResolvers<void>(),
      // The timer outlives an agent that ends before it fires, so it is not
      // started in the scope of the agent whose append began the wait.
      cap: (this.messageWriteDeadline ??= runOutsideAgentRuntimeScope(() =>
        AbortSignal.timeout(TRANSCRIPT_DISK_WAIT_LIMIT_MS)
      )),
    };
    this.heldMessageWrites.set(sessionId, held);
    const stop = this.messageWriteStop;
    const signal = AbortSignal.any([
      stop.signal,
      this.diskWaitsEnded.signal,
      held.cap,
    ]);
    let refusal = diskFull;
    try {
      while (true) {
        try {
          await this.waitForDiskToLeaveFull(path.dirname(sessionPath), signal);
        } catch (waitError) {
          if (!signal.aborted) return fail(waitError);
          return fail(
            isAbortError(stop.signal.reason) ? stop.signal.reason : refusal
          );
        }
        const retried = attempt();
        if ('committed' in retried) return retried.committed;
        refusal = retried.diskFull;
      }
    } finally {
      this.releaseHeldMessageWrites(sessionId, held);
    }
  }

  private async waitForDiskToLeaveFull(
    directoryPath: string,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted();
    for (let samples = 0; ; samples++) {
      await delay(
        nextRetryDelay(TRANSCRIPT_DISK_SAMPLE_SCHEDULE, undefined, samples) ??
          TRANSCRIPT_DISK_SAMPLE_SCHEDULE.maxDelay,
        undefined,
        { signal }
      );
      try {
        const sample = await raceWithAbort(
          sampleDirectory(directoryPath),
          signal
        );
        // The failed write already established Full, so recovery must clear
        // its hysteresis rather than use the threshold for entering Full.
        if (diskBand(sample, DiskBand.Full) !== DiskBand.Full) return;
      } catch (error) {
        signal.throwIfAborted();
        // An unknown disk state is not evidence that writing is safe.
        logWarn(
          '[Session] Failed to sample disk while waiting for transcript space',
          { cause: error }
        );
      }
    }
  }

  /** Writes the message to the transcript now, with no await. */
  private appendMessageToSessionUnlocked(
    message: FactoryDroidMessage,
    options: AppendMessageToSessionOptions
  ): AppendMessageToSessionResult {
    return this.prepareMessageAppend(message, options).write();
  }

  /**
   * Claims the session for the active organization before writing a user
   * message that names one; a claim the full disk refuses is left to a write
   * that waits. What the message is (its provenance and source) is read when
   * the call starts.
   */
  private async appendMessageToSessionClaimingOrganization(
    message: FactoryDroidMessage,
    options: AppendMessageToSessionOptions,
    onFullDisk: 'wait' | 'fail'
  ): Promise<AppendMessageToSessionResult> {
    const append = this.prepareMessageAppend(message, options);
    if (
      !this.transcriptFrozen &&
      message.role === MessageRole.User &&
      options.organizationIdToClaim !== undefined
    ) {
      try {
        await claimSessionOrganization({
          sessionPath: options.sessionPath,
          organizationId: options.organizationIdToClaim,
          additionalOrganizationIds: options.additionalOrganizationIds,
          airgapEnabled: options.airgapEnabled,
          canWrite: () => !this.transcriptFrozen,
        });
      } catch (error) {
        // A write that waits makes the claim itself on each attempt, so a
        // full disk here is its to wait out; an untagged session's summary
        // is then rewritten without this claim's rename retries. A caller
        // that fails on a full disk keeps this claim's error.
        if (onFullDisk === 'fail' || !findErrorCause(error, isDiskFullErrno)) {
          return append.fail(error);
        }
      }
    }
    // The synchronous append rechecks ownership under the same lock, and
    // computes its parent after the wait so competing appends remain ordered.
    return onFullDisk === 'wait'
      ? this.writeMessageInOrder(options.sessionId, append.writeWhenDiskAllows)
      : append.write();
  }

  private prepareMessageAppend(
    message: FactoryDroidMessage,
    options: AppendMessageToSessionOptions
  ): PreparedMessageAppend {
    if (!options.id.trim()) {
      throw new MetaError('Session message id is required');
    }
    const frozen = (): AppendMessageToSessionResult => ({
      id: options.id,
      appended: false,
      reason: SessionAppendDropReason.TranscriptFrozen,
    });
    if (this.transcriptFrozen) {
      return {
        write: frozen,
        writeWhenDiskAllows: frozen,
        fail: (error) => {
          throw error;
        },
      };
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
    // Fixed by the first attempt, so a retry after a full disk writes
    // the same record.
    let timestamp = options.timestamp;
    const append = (onWritten?: (event: DroidMessageEvent) => void) => {
      timestamp ??= new Date().toISOString();
      return appendMessageEventToTranscriptSync({
        sessionPath: options.sessionPath,
        event: {
          type: 'message',
          id: options.id,
          timestamp,
          message: convertFactoryDroidMessageToLocallyPersistedMessage({
            ...message,
            userMessageSource: effectiveUserMessageSource,
          }),
          ...(isCurrentSession &&
          options.sessionId === this.currentSessionId &&
          !this.persistedMessageSeqs.has(options.id)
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
        onWritten,
      });
    };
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
        this.persistedMessageSeqs.set(options.id, result.event.seq);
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
        if (startsUserTurn(message)) {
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
        return {
          id: options.id,
          appended: true,
          committedMessage,
          sessionId: options.sessionId,
        };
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
      const cloudSyncConsent =
        this.cloudSessionSync && !isCloudSyncExcluded
          ? this.getCloudSyncConsent()
          : undefined;
      if (cloudSyncConsent) {
        void getCloudSyncService().syncMessage(
          options.sessionId,
          committedMessage,
          { consent: cloudSyncConsent }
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
        sessionId: options.sessionId,
        ...(cloudSyncConsent ? { cloudSyncConsent } : {}),
      };
    };

    return {
      write: () => {
        if (this.transcriptFrozen) return frozen();
        let result: ReturnType<typeof appendMessageEventToTranscriptSync>;
        try {
          result = append();
        } catch (error) {
          return fail(error);
        }
        return complete(result);
      },
      writeWhenDiskAllows: () =>
        this.writeOrWaitOutFullDisk(
          options.sessionId,
          options.sessionPath,
          () => {
            if (this.transcriptFrozen) return { written: null };
            let landed = undefined as DroidMessageEvent | undefined;
            try {
              return {
                written: append((event) => {
                  landed = event;
                }),
              };
            } catch (error) {
              if (!findErrorCause(error, isDiskFullErrno)) throw error;
              // A record that reached the file before the disk filled is
              // written: it commits now, in its place, and waits for nothing.
              if (landed) return { written: { event: landed, appended: true } };
              // One the file holds although its attempt failed, as when only
              // close reports the full disk, fails like any write: a second
              // attempt would find the record instead of writing it.
              if (hasTranscriptMessageSync(options.sessionPath, options.id)) {
                throw error;
              }
              return { diskFull: error };
            }
          },
          (written) => (written ? complete(written) : frozen()),
          fail
        ),
      fail,
    };
  }

  /**
   * Idempotently appends a caller-addressed message to an existing transcript.
   * The supplied id is never regenerated: a matching persisted message is a
   * no-op, while reusing the id for different persisted content is an error.
   * Unlike {@link appendMessage}, it never waits for disk space: a full disk
   * fails it at once, and recovering the write is the caller's.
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
      meta?: { compactionSummaryId?: string; requestId?: string };
    }
  ): Promise<AppendMessageToSessionResult> {
    return this.appendMessageToSessionClaimingOrganization(
      message,
      { ...options, ...(await this.getMessageOrganizationClaim(message)) },
      'fail'
    );
  }

  /**
   * Whether the current session's transcript would refuse to save `message`
   * now because the session belongs to an organization the active one may
   * not see: the claim {@link appendMessage} hands the transcript, decided by
   * the rule the transcript applies to it, without writing. A message the
   * session already holds is not saved again, so it is not refused. The
   * transcript still decides every save.
   */
  public async refusesMessageForActiveOrganization(
    message: Pick<FactoryDroidMessage, 'id' | 'role'>
  ): Promise<boolean> {
    const { organizationIdToClaim, additionalOrganizationIds, airgapEnabled } =
      await this.getMessageOrganizationClaim(message);
    if (
      organizationIdToClaim === undefined ||
      this.hasPersistedMessage(message.id)
    ) {
      return false;
    }
    const summary = this.getSessionSummary();
    return (
      summary !== null &&
      !isSessionVisibleForActiveOrg({
        sessionOrganizationId: summary.organizationId,
        activeOrganizationId: organizationIdToClaim,
        additionalOrganizationIds,
        airgapEnabled,
      })
    );
  }

  private async getMessageOrganizationClaim(
    message: Pick<FactoryDroidMessage, 'role'>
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
   * Whether the session's transcript, the current session's by default,
   * holds this message id. A load cut at a compaction anchor knows only the
   * ids after it, so past that cut, and for any other session, the
   * transcript's own message index answers.
   */
  public hasPersistedMessage(
    messageId: string,
    sessionId = this.currentSessionId
  ): boolean {
    const current = sessionId === this.currentSessionId;
    if (current && this.persistedMessageSeqs.has(messageId)) return true;
    const sessionPath =
      !current || this.historyTruncatedAtCompaction
        ? this.resolveSessionEventPath(sessionId ?? undefined)
        : null;
    return (
      sessionPath !== null && hasTranscriptMessageSync(sessionPath, messageId)
    );
  }

  /**
   * The level `sessionId`'s transcript last told the user runs on `modelId`
   * in place of a disabled `requested`, unless the model has answered at
   * `requested` since. As for {@link hasPersistedMessage}, the transcript's
   * own message index answers: a load cut at a compaction anchor may not
   * hold the notice.
   */
  public getNotifiedReasoningEffortStepDown(
    sessionId: string,
    modelId: string,
    requested: ReasoningEffort
  ): ReasoningEffort | undefined {
    const sessionPath = this.resolveSessionEventPath(sessionId);
    return sessionPath === null
      ? undefined
      : readNotifiedReasoningEffortStepDownSync(
          sessionPath,
          modelId,
          requested
        );
  }

  /**
   * The seq of the current session's transcript record for this message id,
   * when this process saw the record persisted or loaded with one.
   */
  public getPersistedMessageSeq(messageId: string): number | undefined {
    return this.persistedMessageSeqs.get(messageId);
  }

  /**
   * The id a message is written under in the current session: its own,
   * unless the session already holds that id, where a second record would
   * clobber the original and cycle the parent chain. A frozen transcript
   * drops the write, so its id is never a collision.
   */
  private unpersistedMessageId(id: string): string {
    if (this.transcriptFrozen || !this.persistedMessageSeqs.has(id)) return id;
    logWarn('[Session] Message id is already persisted; regenerating id', {
      messageId: id,
    });
    return generateUUID();
  }

  /**
   * Appends a message to the current session with optional metadata, and
   * reports whether the transcript committed it.
   */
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
  ): Promise<AppendMessageToSessionResult> {
    if (!this.currentSessionId) {
      throw new MetaError('Session must exist before calling appendMessage');
    }

    let id = this.unpersistedMessageId(message.id || generateUUID());
    const sessionId = this.currentSessionId;
    const sessionPath = this.getSessionMessagesPath(
      sessionId,
      this.currentSessionStorageDir
    );
    // An entry of its own from the moment it names the session: a switch
    // away while it is on its way to the disk gives the session back only
    // once it has landed.
    return enterSession(sessionId, async () => {
      const organizationClaim = await this.getMessageOrganizationClaim(message);
      const appendUnder = (messageId: string) =>
        this.appendMessageToSessionClaimingOrganization(
          message,
          { sessionId, sessionPath, id: messageId, ...organizationClaim, meta },
          'wait'
        );
      let result = await appendUnder(id);
      if (
        !result.appended &&
        result.reason === SessionAppendDropReason.AlreadyPersisted
      ) {
        logWarn(
          '[Session] appendMessage found an already-persisted message id; regenerating id',
          { messageId: id }
        );
        id = generateUUID();
        result = await appendUnder(id);
      }
      return result;
    });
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
      if (this.persistedMessageSeqs.has(message.id)) {
        ids.push(message.id);
        continue;
      }
      ids.push((await this.appendMessage(message, meta)).id);
    }
    return ids;
  }

  /**
   * Saves a hook batch's row to its session and returns it as written, or
   * nothing.
   */
  public appendHookExecution(args: {
    id: string;
    sessionId?: string;
    hookEventName: HookEventName | string;
    hookMatcher?: string;
    hookCommands: Array<{ command: string; timeout?: number }>;
    hookStatus: HookExecutionStatus;
    hookResults?: FactoryDroidMessage['hookResults'];
    hookToolCallId?: string;
    hookParentId?: string;
    hookOrder?: number;
    hookPreventedAction?: boolean;
    hiddenFromUserViews?: boolean;
    isParallelExecution?: boolean;
    parallelGroupId?: string;
    startTime?: number;
    endTime?: number;
  }): FactoryDroidMessage | undefined {
    const sessionId = args.sessionId ?? this.currentSessionId;
    if (!sessionId) return undefined;

    const sessionPath = this.resolveSessionEventPath(sessionId);
    if (!sessionPath) {
      logWarn('[Session] Dropped a hook row: its session has no transcript', {
        sessionId,
        value: String(args.hookEventName),
      });
      return undefined;
    }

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
      const result = this.appendMessageToSessionUnlocked(hookMessage, {
        sessionId,
        sessionPath,
        id: args.id,
        timestamp: new Date(timestampMs).toISOString(),
        publish: false,
      });
      return result.appended ? result.committedMessage : undefined;
    } catch (error) {
      logException(error, 'Failed to persist hook execution');
      return undefined;
    }
  }

  /**
   * Persists a compaction summary event to the requested session and returns
   * it, so in-process summary metas carry the exact persisted bytes instead
   * of re-rendering live values on every later send. The writer of an LLM
   * summary then runs {@link executeCompactionSessionStartHooks}.
   */
  public saveCompactionSummary(
    args: CompactionSummaryArgs & { cwd?: string }
  ): CompactionStateEvent {
    const targetSessionId = args.sessionId ?? this.currentSessionId;
    if (!targetSessionId) {
      throw new MetaError(
        'Session must exist before calling saveCompactionSummary'
      );
    }
    const event = this.buildCompactionStateEvent(args);
    const { id } = event;
    if (this.transcriptFrozen) {
      return event;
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
    appendTranscriptMetadataRecordSync(sessionPath, JSON.stringify(event));
    // Every later request of this session is built from the summary, so it
    // rewrites the prompt on purpose and must not be reported as a break.
    promptCacheBreakMonitor.resetPrefix(targetSessionId);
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
    return event;
  }

  /**
   * The compaction summary event {@link saveCompactionSummary} writes for
   * `args`, without writing it.
   */
  public buildCompactionStateEvent(
    args: CompactionSummaryArgs
  ): CompactionStateEvent {
    const targetSessionId = args.sessionId ?? this.currentSessionId;
    if (!targetSessionId) {
      throw new MetaError(
        'Session must exist before calling buildCompactionStateEvent'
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
    return {
      type: 'compaction_state',
      id,
      timestamp: args.timestamp ?? new Date().toISOString(),
      summaryText: args.summaryText,
      summaryTokens: args.summaryTokens,
      summaryKind: args.summaryKind,

      ...(args.anchorMessage ? { anchorMessage: args.anchorMessage } : {}),
      removedCount: args.removedCount,
      systemInfo: args.systemInfo,
      ...(systemInfoText !== undefined ? { systemInfoText } : {}),
      ...(args.skillsListingText !== undefined
        ? { skillsListingText: args.skillsListingText }
        : {}),
      ...(args.messageReactionsToldThrough !== undefined && {
        messageReactionsToldThrough: args.messageReactionsToldThrough,
      }),
      ...(args.retainedLists
        ? {
            retainedSkills: args.retainedLists.retainedSkills ?? [],
            retainedImages: args.retainedLists.retainedImages ?? [],
            retainedSpec: args.retainedLists.retainedSpec ?? null,
          }
        : {}),
    };
  }

  /**
   * Loads the latest compaction summary event from disk for a session.
   * Returns null if none exists.
   */
  public async loadLatestCompactionSummary(
    sessionId?: string
  ): Promise<CompactionStateEvent | null> {
    return this.loadCompactionSummary({ sessionId, label: 'latest' });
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
    return this.loadCompactionSummary({
      sessionId,
      label: 'latest LLM',
      accept: (candidate) =>
        (candidate.summaryKind ?? CompactionSummaryKind.LlmSummary) ===
        CompactionSummaryKind.LlmSummary,
      memoKey: CompactionSummaryKind.LlmSummary,
    });
  }

  /**
   * The current session's transcript as compaction `latest` found it: its
   * messages and the compaction before it, read in one scan so both come
   * from the same file. Rejects when there is no session or its file does
   * not hold the compaction: the window is unavailable then, not empty.
   */
  public async loadTranscriptAtCompaction(latest: {
    id: string;
    anchorId?: string;
  }): Promise<TranscriptAtCompaction> {
    const sessionId = this.currentSessionId;
    const sessionPath = this.resolveSessionEventPath();
    if (!sessionId || !sessionPath) {
      throw new MetaError('No session to read the compaction from');
    }
    const { messages, previous } = await readTranscriptAtCompaction(
      sessionPath,
      { recordId: latest.id, anchorId: latest.anchorId }
    );
    return {
      messages,
      previous:
        previous &&
        (await normalizeCompactionStateEvent({
          persisted: PersistedCliCompactionStateEventSchema.parse(previous),
          sessionId,
        })),
    };
  }

  private async loadCompactionSummary({
    sessionId,
    label,
    accept,
    memoKey,
  }: {
    sessionId?: string;
    label: string;
    accept?: (candidate: PersistedCliCompactionStateEvent) => boolean;
    memoKey?: string;
  }): Promise<CompactionStateEvent | null> {
    const id = sessionId ?? this.currentSessionId;
    if (!id) return null;

    const sessionPath = this.findMessageEventsPath(sessionId);
    if (!sessionPath) return null;

    const record = await readLastTranscriptRecord({
      sessionPath,
      recordType: 'compaction_state',
      schema: PersistedCliCompactionStateEventSchema,
      accept,
      memoKey,
    });
    if (!record) return null;
    const summary = await normalizeCompactionStateEvent({
      persisted: record,
      sessionId: id,
    });

    logInfo('[Session] Loaded compaction summary', {
      sessionId: id,
      type: label,
      found: true,
    });
    return summary;
  }

  /**
   * The transcript of one session: the current session's own file, otherwise
   * the given session found across all projects. Null when there is no
   * session or the file does not exist. Every reader of a session's records
   * resolves it here, so a summary and a message can never come from two
   * different transcripts.
   */
  private findMessageEventsPath(sessionId?: string): string | null {
    const sessionPath = this.resolveSessionEventPath(sessionId);
    if (!sessionPath || !fs.existsSync(sessionPath)) return null;
    return sessionPath;
  }

  /**
   * Returns all message events from a session file in order.
   */
  public async getAllMessageEvents(
    sessionId?: string
  ): Promise<DroidMessageEvent[]> {
    const id = sessionId ?? this.currentSessionId;
    if (!id) return [];

    const sessionPath = this.findMessageEventsPath(sessionId);
    if (!sessionPath) return [];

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

  /**
   * The last element {@link getAllMessageEvents} would return, read from the
   * end of the file so the history before it is never parsed. It opens and
   * parses the file the same way (following symlinks, unlike the canonical
   * transcript readers), so the two read and fail alike on a file no one is
   * writing; it reads up to the size the file has when the scan starts.
   */
  public async getLastMessageEvent(
    sessionId?: string
  ): Promise<DroidMessageEvent | null> {
    const sessionPath = this.findMessageEventsPath(sessionId);
    if (!sessionPath) return null;

    let last: DroidMessageEvent | null = null;
    const handle = await fs.promises.open(sessionPath, 'r');
    try {
      const stat = await handle.stat();
      // A directory can report a size of 0 (procfs, for one), so the reverse
      // scan below would read nothing and never reach the read that raises
      // EISDIR. Delegate to the full read, whose last element this method
      // returns, so a directory fails here exactly as it does there.
      if (stat.isDirectory()) {
        return (await this.getAllMessageEvents(sessionId)).at(-1) ?? null;
      }
      await visitTranscriptRecordBuffersReverseFromHandle(
        handle,
        (record) => {
          // A record parses to type "message" only if it spells the word
          // literally or escapes one of its letters (\u006x/\u007x); the
          // control-character escapes JSON.stringify emits never match.
          if (
            !MESSAGE_RECORD_NEEDLES.some((needle) => record.includes(needle))
          ) {
            return;
          }
          try {
            const event: DroidSessionEvent = JSON.parse(
              record.toString('utf8')
            );
            if (event.type === 'message') {
              last = event as DroidMessageEvent;
              return false;
            }
          } catch {
            // ignore malformed lines
          }
        },
        { endByte: stat.size }
      );
    } finally {
      await handle.close();
    }
    return last;
  }

  /**
   * Find one delivered user message without loading the rest of the
   * transcript. Answers and tool results never match: a tool result is
   * stored as a User row but reads back as a Tool message.
   */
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
            convertMessageEventToFactoryDroidMessage(event).role ===
              MessageRole.User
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
      appendTranscriptMetadataRecordSync(
        sessionPath,
        JSON.stringify(todoEvent)
      );
      // At the moment we only persist to local JSONL. Remote DB persistence
      // can be added later if needed.
    } catch (error) {
      logException(error, 'Failed to persist TODO state');
    }
  }

  /**
   * Check one person's reaction change against the current session's
   * transcript and record it there when it changes something.
   */
  public appendMessageReaction(
    change: MessageReactionChange
  ): MessageReactionAppendOutcome {
    if (!this.currentSessionId || this.transcriptFrozen) {
      throw new MetaError('No session transcript to record the reaction in');
    }
    const sessionId = this.currentSessionId;
    const sessionPath = this.getSessionMessagesPath(
      sessionId,
      this.currentSessionStorageDir
    );
    const outcome = appendMessageReactionToTranscriptSync({
      sessionPath,
      event: {
        type: 'message_reaction',
        id: generateUUID(),
        timestamp: new Date().toISOString(),
        ...change,
      },
    });
    if (outcome.kind === 'changed' || outcome.kind === 'unchanged') {
      this.messageReactionsRead = {
        sessionPath,
        events: Promise.resolve(outcome.events),
      };
    }
    if (outcome.kind === 'changed') {
      this.messageReactionChanges += 1;
      if (this.isCurrentSessionCloudSyncEligible) {
        void getCloudSyncService().syncMessageReactions(
          sessionId,
          outcome.reactions,
          { consent: this.getCloudSyncConsent() }
        );
      } else {
        // The cloud copy missed this change, so the next load resends.
        this.resyncedReactionSessionIds.delete(sessionId);
      }
    }
    return outcome;
  }

  /** Every reaction change recorded on the current session's messages, in order. */
  public async getMessageReactionEvents(): Promise<
    readonly MessageReactionEvent[]
  > {
    if (!this.currentSessionId) return [];
    return await this.readStoredMessageReactionEvents(
      this.getSessionMessagesPath(
        this.currentSessionId,
        this.currentSessionStorageDir
      )
    );
  }

  /** Every reaction on the current session's messages. */
  public async getMessageReactions(): Promise<MessageReaction[]> {
    return foldMessageReactionChanges(await this.getMessageReactionEvents());
  }

  private readStoredMessageReactionEvents(
    sessionPath: string
  ): Promise<MessageReactionEvent[]> {
    if (this.messageReactionsRead?.sessionPath === sessionPath) {
      return this.messageReactionsRead.events;
    }
    const read = {
      sessionPath,
      events: readMessageReactionEvents(sessionPath),
    };
    this.messageReactionsRead = read;
    read.events.catch(() => {
      if (this.messageReactionsRead === read) {
        this.messageReactionsRead = undefined;
      }
    });
    return read.events;
  }

  /**
   * Queues the full reaction list of the session just loaded, once per
   * session in this process. An exit handoff cannot hold the batch-only
   * reaction write, so a list an earlier process sent without hearing back
   * reaches the cloud copy here rather than waiting for the next reaction
   * change. The transcript is read in the background; a reaction change that
   * lands meanwhile queued a newer list itself, so the one read is dropped.
   */
  private resyncMessageReactions(sessionId: string, sessionPath: string): void {
    if (
      !this.isCurrentSessionCloudSyncEligible ||
      this.resyncedReactionSessionIds.has(sessionId)
    ) {
      return;
    }
    this.resyncedReactionSessionIds.add(sessionId);
    this.queueStoredMessageReactions(sessionId, sessionPath);
  }

  /**
   * Queues the session's stored reaction list for Cloud Sync once it is read,
   * unless the transcript never had reactions or a reaction change landed
   * meanwhile, which queued a newer list itself.
   */
  private queueStoredMessageReactions(
    sessionId: string,
    sessionPath: string
  ): void {
    const changesBefore = this.messageReactionChanges;
    void this.readStoredMessageReactionEvents(sessionPath).then(
      (events) => {
        if (this.currentSessionId !== sessionId) {
          this.resyncedReactionSessionIds.delete(sessionId);
          return;
        }
        if (
          events.length === 0 ||
          this.messageReactionChanges !== changesBefore ||
          !this.isCurrentSessionCloudSyncEligible
        ) {
          return;
        }
        void getCloudSyncService().syncMessageReactions(
          sessionId,
          foldMessageReactionChanges(events),
          { consent: this.getCloudSyncConsent() }
        );
      },
      (error: unknown) => {
        this.resyncedReactionSessionIds.delete(sessionId);
        logWarn('[Session] Failed to read reactions to resync', {
          sessionId,
          cause: error,
        });
      }
    );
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
    options: LoadSessionOptions = {}
  ): Promise<LoadedSession> {
    // A display-only load runs nothing of the session here.
    return options.displayOnly
      ? this.readAsActiveSession(sessionId, options, undefined)
      : this.hostingSession(sessionId, (hold) =>
          this.readAsActiveSession(sessionId, options, hold)
        );
  }

  private async readAsActiveSession(
    sessionId: string,
    options: LoadSessionOptions,
    hold: SessionHold | undefined
  ): Promise<LoadedSession> {
    await this.ensureFeatureFlagsSettled();
    // An executing load must read the appends issued before it; a display-only
    // one reads the durable prefix and must not hang on a disk wait.
    const held = !options.displayOnly && this.heldMessageWrites.get(sessionId);
    if (held) await held.drained.promise;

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

    // The first synchronous reader of a transcript this process has not
    // indexed scans all of it in one step, and so does the first read of its
    // latest todo state. An executing load runs one scan for both here
    // instead, in steps. It comes before the conversation read so that an
    // append issued during the scan is still in what the load reads. The
    // scan collects the transcript's load records too. A load for display
    // runs no loop, so it takes none of this.
    if (!options.displayOnly) {
      await loadTranscriptReaderCaches({
        sessionPath: sessionMessagesPath,
        recordType: 'todo_state',
      });
    }

    // A load reads everything it can fail on into locals first (the
    // transcript, the organization check, the sidecar, the settings service)
    // and only then changes service state; see the note before the latches.
    const {
      sessionMetadata,
      messages,
      wasTruncated: wasTruncatedAtCompaction,
      uiRenderCutoffMessageId,
      orgVisibility,
    } = await this.readAdmittedConversation(sessionId, sessionMessagesPath, {
      allMessages: options.loadAllMessages,
    });
    // A load that starts a session in a droid exec its caller invoked is the
    // run's start, so a startup policy request that failed gets one more ask
    // before the session reads the policy. It asks once the transcript is
    // admitted; a missing session throws above, and the create that follows
    // asks. A load of the session already current starts nothing.
    if (
      !options.displayOnly &&
      !this.isCurrentSession(sessionId) &&
      isDirectlyInvokedExec()
    ) {
      await getSettingsService().askOrgPolicyForSessionStart();
    }

    const runtimeCwd = getSessionSummaryRuntimeCwd(sessionMetadata);

    // Determine the directory where the session file was found
    const sessionDir = path.dirname(sessionMessagesPath);
    const sessionBaseName = path.basename(sessionDir);

    // If the session is in a project directory (starts with -), reconstruct the cwd
    if (sessionBaseName.startsWith('-')) {
      // This is a project-specific session, but we'll get the actual cwd from metadata
      // The directory name is just for organization
    }

    // A runtime-scoped settings service is created per cwd on first access
    // and resolves no custom models until initialized; the backfill and the
    // reasoning-effort clamp below must not read it before then. Awaited
    // here, ahead of the settings file, so that nothing yields between
    // reading the file and holding what it says: a tool list saved in
    // between would be replaced in this service by the older read.
    await getSettingsService().initialize();

    // Read session settings from settings file (in same directory as session file)
    const sessionSettingsPath = path.join(
      sessionDir,
      `${sessionId}.settings.json`
    );
    let settings: SessionSettings = {};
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
        // Not settings: the session's first SessionStart run takes the
        // pending start from the file itself.
        delete loadedSettings.pendingSessionStartSource;
        delete loadedSettings.pendingSessionStartPreviousSessionId;
        loadedSettings.missionMachinesPromptBaseline =
          readMissionMachinesPromptBaseline(
            loadedSettings.missionMachinesPromptBaseline,
            sessionId
          );
        settings = loadedSettings;
        resumeFacts = modelFacts(settings, {
          source: SettingsProvenanceSource.SavedSession,
        });
      } catch (error) {
        // If settings file is invalid, start with empty settings
        settings = {};
        logInfo('[Session] Invalid settings file, using empty settings', {
          sessionId,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    } else {
      // No settings file exists
      logInfo(
        '[Session] No settings file found, using empty session settings',
        {
          sessionId,
        }
      );
    }
    // Read back as raw JSON: validate before a turn replays the prefix.
    settings.btwSource = SessionSettingsSchema.shape.btwSource.parse(
      settings.btwSource
    );
    const missionCloudSyncAllowed =
      SessionService.isTaggedMissionCloudSyncAllowed(settings.tags);
    const automationRunId = SessionService.getAutomationRunId(settings.tags);
    const sessionStartSource = options.sessionStartSource ?? 'resume';

    // Backfill any missing settings from global defaults (for older sessions
    // that were created before session-scoped settings existed).
    if (settings.assistantActiveTimeMs === undefined) {
      settings.assistantActiveTimeMs = 0;
    }
    {
      const settingsService = getSettingsService();
      resumeReadiness = settingsService.getModelPreferenceReadiness();
      // A configured model is adopted with its configured level; a session
      // that saved a model but no level runs that model's default.
      if (settings.model === undefined) {
        settings.model = settingsService.getModel(undefined, record);
        settings.reasoningEffort ??=
          settingsService.getConfiguredReasoningEffort(record);
      }
      if (
        settings.interactionMode === undefined ||
        settings.autonomyMode === undefined
      ) {
        // First try to derive from the session's own autonomyMode (older
        // sessions stored autonomyMode but not the decoupled fields).
        // Fall back to global settings only if the session has nothing.
        const sessionAutonomyMode = settings.autonomyMode;
        // The session's own level stays uncapped here: org policy
        // revalidation caps it through setAutonomyLevel, which also
        // re-derives the autonomyMode kept below. A global default is capped
        // as it resolves.
        const resolvedBackfill = sessionAutonomyMode
          ? resolveInteractionSettingsWithLegacyFallback(
              {
                interactionMode: undefined,
                autonomyLevel: undefined,
                autonomyMode: sessionAutonomyMode,
              },
              undefined
            )
          : resolveInteractionSettingsWithLegacyFallback(
              {
                interactionMode: settingsService.getInteractionMode(),
                autonomyLevel: settingsService.getAutonomyLevel(),
                autonomyMode: settingsService.getAutonomyMode(),
              },
              getManagedMaxAutonomyLevel()
            );
        if (settings.interactionMode === undefined) {
          settings.interactionMode =
            resolvedBackfill.interactionMode ?? DroidInteractionMode.Auto;
        }
        if (settings.autonomyLevel === undefined) {
          settings.autonomyLevel =
            resolvedBackfill.autonomyLevel ?? AutonomyLevel.Off;
        }
        if (settings.autonomyMode === undefined) {
          settings.autonomyMode = deriveAutonomyMode(
            settings.interactionMode,
            settings.autonomyLevel
          );
        }
      }
      if (
        settings.specModeModel === undefined &&
        settingsService.hasSpecModeModel()
      ) {
        settings.specModeModel = settingsService.getSpecModeModel(record);
        settings.specModeReasoningEffort =
          settingsService.getConfiguredSpecModeReasoningEffort(record);
      }
    }

    const hadStaleCompactionModelSnapshot =
      settings.compactionModel !== undefined;
    delete settings.compactionModel;

    const restoredTokenUsage = settings.tokenUsage
      ? normalizeTokenUsage(settings.tokenUsage)
      : undefined;
    // The last-call snapshot lets the context meter show the pre-resume state
    // before the first new turn (CLI-1143). Normalized even when absent:
    // SessionService is a singleton, so a legacy session with no persisted
    // snapshot must clear any value left by a previously resumed session
    // rather than inherit its stale context meter.
    const restoredLastCallTokenUsage = normalizeLastCallTokenUsage(
      settings.lastCallTokenUsage
    );
    if (restoredTokenUsage) {
      settings.tokenUsage = { ...restoredTokenUsage };
      settings.inclusiveTokenUsage = computeSessionInclusiveTokenUsage({
        tokenUsage: settings.tokenUsage,
        childInclusiveTokenUsageBySessionId:
          settings.childInclusiveTokenUsageBySessionId,
      });
    }
    // Resolve source/location in memory only (never persisted to disk) with
    // precedence: explicit options (a resuming client re-indicating them) >
    // the resuming client's surface (TUI/desktop/ACP) > unknown sentinel. The
    // resolved value lives on the instance for the lifetime of the load so it
    // can be propagated to subagent spawns, but a later resume re-derives it
    // from the surface instead of reviving a stale persisted value.
    const resolvedSessionSource = options.sessionSource ??
      this.surfaceSessionSource(sessionId) ?? {
        platform: SessionPlatform.Unknown,
      };

    // Read last: nothing is awaited between here and the install below, so
    // the set installed is the file's at that moment, with any load this
    // process recorded while the load was reading. A load for display
    // installs none.
    const recordedDeferredTools = options.displayOnly
      ? undefined
      : readLoadedDeferredToolsSync(sessionMessagesPath);

    // Service state changes from here on. Nothing between here and
    // setActiveSession reads saved data or awaits, so a load that failed above
    // left the active session, and the settings the next new session starts
    // from, as they were.
    assertMayStart('loadSession');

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
    if (settings.btwSource?.disableBuiltinSkills) {
      this.currentSessionDisableBuiltinSkills = true;
    }
    // A loaded session's autonomy is persisted session state, not a startup
    // default: disarm the cloud-defaults re-derive so it is never overwritten.
    this.autonomyDefaultsSnapshot = null;
    this.sessionSettings = settings;
    getSettingsService().setMissionCloudSyncAllowed(missionCloudSyncAllowed);
    this.syncAutomationSkillSource(automationRunId);
    this.currentSessionSource = resolvedSessionSource;
    this.currentSessionLocation =
      options.sessionLocation ?? SessionLocation.Unknown;

    // Restore token usage from settings or initialize to zero
    if (restoredTokenUsage) {
      this.sessionTokenUsage = restoredTokenUsage;
      this.hasManagedCounts = mayHoldManagedTokenCounts(this.sessionTokenUsage);
      this.lastCallTokenUsage = restoredLastCallTokenUsage;
      this.withheldLastCallContextTokens = undefined;
      logInfo('[Session] Token usage restored from settings', {
        sessionId,
        inputTokens: settings.tokenUsage?.inputTokens,
        outputTokens: settings.tokenUsage?.outputTokens,
        cachedTokensWritten: settings.tokenUsage?.cacheCreationTokens,
        cachedTokensRead: settings.tokenUsage?.cacheReadTokens,
        reasoningTokens: settings.tokenUsage?.thinkingTokens,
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
      hold,
    });
    // A session created with a bare mission tag before this CLI knew the
    // identity shape gains it on load, the same way a new session does.
    const missionV2Tags = this.withMissionV2Identity(
      this.sessionSettings.tags,
      sessionId
    );
    if (!options.displayOnly && missionV2Tags !== this.sessionSettings.tags) {
      this.sessionSettings.tags = missionV2Tags;
      this.saveSessionSettings({ async: false, shouldSyncToCloud: true });
    }
    if (wasTruncatedAtCompaction) {
      // The reader's own log fires before the session becomes active and so
      // carries no session id; this is the per-session record of the cut.
      logInfo('[Session] Loaded session history from a compaction anchor', {
        sessionId,
        count: messages.length,
      });
    }
    if (recordedDeferredTools) {
      this.restoreDeferredTools(
        sessionId,
        recordedDeferredTools,
        this.sessionSettings.tags
      );
    }
    this.refreshProviderRouting({ refreshRouting: true });
    this.lastMessageId =
      messages.findLast((message) => !isPersistedHookMessage(message))?.id ??
      null;
    this.persistedMessageSeqs = new Map(
      messages.map((message) => [message.id, message.seq])
    );
    this.activeUserMessageSource =
      messages.findLast(startsUserTurn)?.userMessageSource;
    this.onboardingTurn = undefined;
    this.resetSessionTokenUsageEmitter();
    // CLI-1143: the restored last-call usage reaches the client via the load
    // response (SessionController -> DaemonSessionController), mirroring how
    // cumulative tokenUsage is seeded on resume. Seed the emitter with the
    // restored value so loading a session does not itself emit a change.
    this.lastSessionTokenUsageJson = JSON.stringify({
      tokenUsage: this.getTokenUsage(),
      inclusiveTokenUsage: this.recomputeInclusiveTokenUsage(),
      lastCallTokenUsage: { ...this.lastCallTokenUsage },
      contextUsageRatio: this.getContextUsageRatio(),
    });
    this.sessionEndHooksExecuted = false;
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
      // Another process may have changed the reactions since the last read.
      this.messageReactionsRead = undefined;
      if (
        isSessionVisibleForActiveOrg({
          sessionOrganizationId: sessionMetadata.organizationId,
          activeOrganizationId: orgVisibility.activeOrganizationId,
          airgapEnabled: orgVisibility.airgapEnabled,
        })
      ) {
        this.resyncMessageReactions(sessionId, sessionMessagesPath);
      }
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
    const modelFallback = options.displayOnly
      ? undefined
      : this.migrateSessionModelsOnLoad(record);
    const modelFallbackNotice = options.deferModelFallbackNotice
      ? undefined
      : this.postModelFallbackNotice(sessionId, modelFallback, messages);
    if (modelFallbackNotice) messages.push(modelFallbackNotice);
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

    // A scoped agent already carries the id from setActiveSession; only the
    // process-wide telemetry client still has to learn the loaded session.
    if (!getAgentRuntimeScope()) {
      CliTelemetryClient.getInstance().setSessionId(sessionId);
    }

    // Set in the turn this session became current, ahead of the waits
    // below: by the time the load returns, another session can be.
    if (options.toolLists) this.setToolSelectionOverrides(options.toolLists);

    // Notify UI hooks that session settings have been restored
    this.emitSessionSettingsChanged();

    // Populate PDF content from disk for frontend display
    const messagesWithPdfContent =
      await populateMessagesWithPdfContent(messages);

    // Mark true only for real resumes so startup pre-created sessions do not
    // inherit resume-only first-turn behavior.
    this.wasSessionResumed = sessionStartSource === 'resume';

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
      uiRenderCutoffMessageId,
      ...(modelFallback ? { modelFallback } : {}),
      sessionStart: {
        sessionId,
        source: sessionStartSource,
        previousSessionId: sessionMetadata.parent || undefined,
        callingSessionId: sessionMetadata.callingSessionId || undefined,
      },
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

    // The cap counts runs: sessions the user started, each with the Task
    // subagents under it. A run is kept or dropped whole, by its own folder
    // and recency, so the picker never holds part of a branch it archives
    // whole. A subagent with no run is in no picker tab, so none is kept.
    const runs = sessionRuns(nonEmpty);
    const keptOtherRuns = new Set(
      nonEmpty
        .filter((s) => runs.get(s.id) === s && !s.isCurrentProject)
        .sort(byRecency)
        .slice(0, maxOtherSessions)
    );

    return nonEmpty
      .filter((s) => {
        const run = runs.get(s.id);
        return (
          run !== undefined && (run.isCurrentProject || keptOtherRuns.has(run))
        );
      })
      .sort(byRecency);
  }

  public async getSessionListPage(options?: {
    currentCwd?: string;
    cursor?: string;
    pageSize?: number;
    excludeSubagents?: boolean;
    strictCursor?: boolean;
  }): Promise<{
    sessions: SessionMetadata[];
    nextCursor?: string;
  }> {
    const {
      currentCwd,
      cursor,
      pageSize = 50,
      excludeSubagents = false,
      strictCursor = false,
    } = options || {};
    const startIndex = decodeSessionListOffset(cursor, {
      strict: strictCursor,
    });
    const allSessions = await this.getAllNonEmptySessions({
      currentCwd,
      fetchOutsideCWD: !currentCwd,
    });

    const filteredSessions = allSessions.filter((session) => {
      if (excludeSubagents && session.isSubagent) {
        return false;
      }
      return currentCwd
        ? session.isCurrentProject && session.cwd === currentCwd
        : // The listing has already left out sessions whose directory is missing.
          session.cwd !== undefined;
    });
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

  public getCurrentSessionGeneration(): number {
    return this.currentSessionGeneration;
  }

  /**
   * Tracks a request that will make `sessionId` current (a new session when
   * undefined) from its arrival until it settles; the caller runs the returned
   * function after the request's response, success or error, is written. A
   * request for the session already current is not a switch.
   */
  public beginSessionSwitch(sessionId: string | undefined): () => void {
    if (this.isCurrentSession(sessionId)) return () => {};
    this.pendingSessionSwitches += 1;
    let settled = false;
    return () => {
      // A second settle would hide another request's pending switch.
      if (settled) return;
      settled = true;
      this.pendingSessionSwitches -= 1;
    };
  }

  public isSessionSwitchPending(): boolean {
    return this.pendingSessionSwitches > 0;
  }

  /** Whether a load has replaced, or is replacing, `sessionId` as current at `generation`. */
  public isSessionGone({
    sessionId,
    generation,
  }: Readonly<{ sessionId: string; generation: number }>): boolean {
    return (
      this.isSessionSwitchPending() ||
      this.currentSessionGeneration !== generation ||
      !this.isCurrentSession(sessionId)
    );
  }

  /**
   * Whether `sessionId` is this process's current session. A durable caller
   * such as a Script asks before reading the live session as its own.
   */
  public isCurrentSession(sessionId: string | null | undefined): boolean {
    return sessionId === this.currentSessionId;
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
    const matches = this.responsesWs?.scope === scope;
    if (generation !== this.responsesWsGeneration) {
      return matches ? this.responsesWs?.transport : undefined;
    }
    if (!matches) {
      this.closeResponsesWsSession();
      this.responsesWs = {
        scope,
        transport: new OpenAIResponsesWsSession({ ...request, webSocketUrl }),
      };
    }
    return this.responsesWs?.transport;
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

  /**
   * Runs in the main session's process at fork time, the only place its
   * last request prefix and load options are known.
   */
  private captureBtwSource(
    sourceSessionId: string,
    sourceSettings: SessionSettings | null,
    trimmedEvents: readonly string[]
  ): SessionSettings['btwSource'] {
    const snapshot =
      getHeldPromptCacheSnapshot(sourceSessionId) ??
      getFreshChatPrefixSnapshot(sourceSessionId, Number.MAX_SAFE_INTEGER);
    const sideChatFields = snapshot
      ? SideChatPrefixFieldsSchema.safeParse(snapshot)
      : undefined;
    const { hasOutputFormat, toolExecutionMode, reattachedReminders } =
      sideChatFields?.success ? sideChatFields.data : {};
    const inFlightTail = describeInFlightTail(trimmedEvents);
    return {
      ...(inFlightTail ? { inFlightTail } : {}),
      sessionId: sourceSessionId,
      disableBuiltinSkills:
        sourceSessionId === this.currentSessionId
          ? this.areBuiltinSkillsDisabled()
          : sourceSettings?.btwSource?.disableBuiltinSkills,
      ...(snapshot && toolExecutionMode && !hasOutputFormat
        ? {
            prefix: {
              modelId: snapshot.modelId,
              toolExecutionMode,
              systemMessage: snapshot.systemMessage,
              tools: snapshot.tools,
              ...(reattachedReminders ? { reattachedReminders } : {}),
              capturedAt: snapshot.capturedAt,
            },
          }
        : {}),
    };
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

  public areProcessBuiltinSkillsDisabled(): boolean {
    return this.processDisableBuiltinSkills;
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
   * Agents arrive with their full identity and pass through. A top-level
   * session an older CLI rewrote as an orchestrator gets its kind back first,
   * and one without the top-level marker gains it, so a later rewrite can be
   * undone too. A lead being created takes how it reaches the human from this
   * droid, replacing whatever its client sent: only this droid knows whether
   * it has MessageUser. It also turns outcome evidence on, which this droid's
   * prompt follows. One loaded keeps what it started with.
   */
  private withMissionV2Identity(
    persistedTags: SessionTag[] | undefined,
    sessionId: string,
    { creating = false }: { creating?: boolean } = {}
  ): SessionTag[] | undefined {
    const tags = restoreTopLevelMissionV2Kind(
      creating ? withoutMissionV2UserMessaging(persistedTags) : persistedTags
    );
    const identity = resolveMissionV2Identity(tags, sessionId);
    if (!identity) return tags;
    const lead =
      creating && identity.kind === MissionV2SessionKind.Orchestrator;
    const messaging = lead ? getNewMissionLeadMessaging() : {};
    const identified =
      messaging.userMessaging === undefined &&
      getMissionV2SessionTagMetadata(tags) !== undefined &&
      (identity.kind !== MissionV2SessionKind.TopLevel ||
        hasTopLevelMissionV2Marker(tags))
        ? tags
        : upsertMissionV2SessionTag(tags, {
            metadata: { ...identity, ...messaging },
          });
    const evidencePatch = lead ? missionV2EvidencePatch(identified) : undefined;
    return evidencePatch
      ? applySessionTagPatch(identified, evidencePatch)
      : identified;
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
   * The current session's conversation as a load reads it from the
   * transcript, for a session that starts with history it did not live
   * through. Applies the load's compaction cut to this session's state.
   */
  public async readCurrentSessionConversation(): Promise<{
    messages: FactoryDroidMessage[];
    uiRenderCutoffMessageId: string | null;
  }> {
    const sessionId = this.currentSessionId;
    if (!sessionId) {
      throw new MetaError('No current session to read');
    }
    const { messages, wasTruncated, uiRenderCutoffMessageId } =
      await SessionService.readConversationFromCompaction(
        this.getSessionMessagesPath(sessionId, this.currentSessionStorageDir)
      );
    this.historyTruncatedAtCompaction = wasTruncated;
    return { messages, uiRenderCutoffMessageId };
  }

  /**
   * The messages `loadSession` returns for `sessionId`, read from its
   * transcript without resuming it, so no settings, hooks or other session
   * state change.
   */
  public async readSessionMessages(
    sessionId: string
  ): Promise<FactoryDroidMessage[]> {
    const sessionPath = this.findSessionFile({
      sessionId,
      searchAllProjects: true,
    });
    if (!sessionPath) {
      throw new SessionNotFoundError({ sessionId });
    }
    const { messages } = await this.readAdmittedConversation(
      sessionId,
      sessionPath
    );
    return populateMessagesWithPdfContent(messages);
  }

  /**
   * The conversation a load reads from `sessionId`'s transcript at
   * `sessionPath`: from its latest compaction anchor on, or whole with
   * `allMessages`. The reader rejects a transcript without a `session_start`
   * header. A transcript of an organization the active one cannot see is
   * not found, as the session list hides it. Returns the visibility it
   * checked against with the conversation.
   */
  private async readAdmittedConversation(
    sessionId: string,
    sessionPath: string,
    { allMessages = false }: { allMessages?: boolean } = {}
  ) {
    const conversation = allMessages
      ? {
          ...(await readSessionSummaryAndMessagesFromJsonl({ sessionPath })),
          wasTruncated: false,
          uiRenderCutoffMessageId: null,
        }
      : await SessionService.readConversationFromCompaction(sessionPath);
    const orgVisibility = await resolveActiveOrgVisibility(
      getRuntimeAuthConfig()
    );
    if (
      !isSessionVisibleForActiveOrg({
        sessionOrganizationId: conversation.sessionMetadata.organizationId,
        activeOrganizationId: orgVisibility.activeOrganizationId,
        additionalOrganizationIds: orgVisibility.additionalOrganizationIds,
        airgapEnabled: orgVisibility.airgapEnabled,
      })
    ) {
      throw new SessionNotFoundError({ sessionId });
    }
    return { ...conversation, orgVisibility };
  }

  /**
   * A transcript's conversation from its latest compaction anchor on, with
   * the display boundary derived from that anchor exactly as the live path
   * derives it after a compaction; compaction records carry no separate UI
   * state.
   */
  private static async readConversationFromCompaction(sessionPath: string) {
    const { sessionMetadata, messages, retainedFromAnchorId, wasTruncated } =
      await readSessionWithCompactionTruncation({ sessionPath });
    return {
      sessionMetadata,
      messages,
      wasTruncated,
      uiRenderCutoffMessageId: deriveUiRenderCutoffMessageId(
        messages,
        retainedFromAnchorId
      ),
    };
  }

  /**
   * What a session opened to run a loop starts with: the tools its file
   * records as loaded, then the file tools of an automation run, which the
   * run reminder tells it to change `memory/` and `skills/` through, so it
   * must not have to find them through ToolSearch first. In that order, so a
   * tool the file already records is not recorded again.
   */
  private restoreDeferredTools(
    sessionId: string,
    recorded: readonly string[],
    tags: SessionTag[] | undefined
  ): void {
    getDeferredToolsService().restore(sessionId, recorded);
    if (isAutomationRunSession(tags) && areAutomationMemoryToolsEnabled()) {
      this.preloadDeferredTools(
        sessionId,
        AUTOMATION_FILE_CLI_TOOLS.map(exactSelector)
      );
    }
  }

  /**
   * A load the host makes on its own initiative: for a prompt it is about to
   * send, an automation run's start, a call already dispatched. None of
   * those may fail for want of the record, so an append that throws is
   * logged and the tool stays deferred in this runtime, for the model to
   * find through ToolSearch.
   */
  public preloadDeferredTools(
    sessionId: string | null | undefined,
    selectors: readonly string[]
  ): void {
    try {
      this.loadDeferredTools(sessionId, selectors);
    } catch (error) {
      logException(error, 'Failed to record a preloaded deferred tool');
    }
  }

  /**
   * A hand-off: the child starts with the loads its parent's file records,
   * whichever process made them, as one load record of its own. A host load
   * like the ones above, so a parent that cannot be read leaves the child to
   * find its tools through ToolSearch.
   */
  public copyDeferredToolLoads(
    fromSessionId: string,
    toSessionId: string
  ): void {
    try {
      const fromPath = this.resolveSessionEventPath(fromSessionId);
      if (!fromPath) return;
      this.loadDeferredTools(
        toSessionId,
        readLoadedDeferredToolsSync(fromPath)
      );
    } catch (error) {
      logException(error, 'Failed to copy the deferred tools of a hand-off');
    }
  }

  /**
   * The one way a deferred tool becomes loaded. Appends one transcript record
   * naming the selectors not yet loaded, in the order given, then adds them
   * to the session's loaded set, and returns them. The record comes first: an
   * append that throws adds nothing. After a write error on the transcript
   * the set and the file can differ by this one load, either way, until the
   * session is next opened to run; a session with no transcript here (none
   * yet, another machine's, or a frozen one) is loaded in memory only until
   * then. A search lets the throw fail it, because there the load is the
   * answer; a load the host makes on its own catches it.
   */
  public loadDeferredTools(
    sessionId: string | null | undefined,
    selectors: readonly string[]
  ): string[] {
    const deferredTools = getDeferredToolsService();
    const loaded = deferredTools.getLoaded(sessionId);
    const tools = [...new Set(selectors)].filter(
      (selector) => !loaded.has(selector)
    );
    if (tools.length === 0) {
      return tools;
    }
    const sessionPath =
      !sessionId ||
      this.transcriptFrozen ||
      (sessionId === this.currentSessionId && this.isViewingRemoteSession())
        ? null
        : this.resolveSessionEventPath(sessionId);
    if (sessionPath) {
      const record: DeferredToolsLoadedEvent = {
        type: 'deferred_tools_loaded',
        tools,
      };
      appendTranscriptMetadataRecordSync(sessionPath, JSON.stringify(record));
    }
    deferredTools.add(sessionId, tools);
    return tools;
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
   * Consume the current session's pending SessionStart hook context.
   * Returns the context string and clears it so it's only injected once.
   * Used by AgentLoop when preparing the next user-submitted LLM turn.
   */
  public consumePendingSessionStartContext(): string | null {
    const context =
      this.pendingSessionStartContext.get(this.currentSessionId) ?? null;
    this.pendingSessionStartContext.delete(this.currentSessionId);
    return context;
  }

  /**
   * Consume the reason of the stop the current session's entry SessionStart
   * hooks asked for, so it refuses one prompt: the session's next.
   */
  public hasPendingSessionStartStop(): boolean {
    return this.pendingSessionStartStop.has(this.currentSessionId);
  }

  public consumePendingSessionStartStop(): string | undefined {
    const reason = this.pendingSessionStartStop.get(this.currentSessionId);
    this.pendingSessionStartStop.delete(this.currentSessionId);
    return reason;
  }

  /**
   * Offers consumed SessionStart hook context to the next prompt of the
   * session it was consumed from again, ahead of any context collected since.
   * A prompt consumes it for the row that carries it; when the transcript
   * refuses that row, nothing else holds the context.
   */
  public restorePendingSessionStartContext(
    sessionId: string | null,
    context: string
  ): void {
    this.pendingSessionStartContext.set(
      sessionId,
      [context, this.pendingSessionStartContext.get(sessionId)]
        .filter((entry) => entry !== undefined)
        .join('\n\n')
    );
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

  /**
   * Atomically append idempotent terminal outcomes for exact turns. Resolves
   * with whether they were stored: a frozen transcript takes none.
   */
  public async appendAgentTurnOutcomes(params: {
    outcomes: Iterable<AgentTurnOutcomeEvent>;
    sessionId?: string;
  }): Promise<boolean> {
    if (this.transcriptFrozen) {
      return false;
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
      return true;
    const completion = outcomes.find(
      (outcome) => outcome.turnId === turn.messageId
    );
    if (!completion) return true;
    this.onboardingTurn = undefined;
    if (turn.responseRecorded) return true;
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
    return true;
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

  /**
   * Which of these turns the session transcript durably records as
   * completed, read in one pass without yielding to the event loop. A
   * transcript that cannot be found or read answers for none of them: a
   * caller acts on an outcome only once it is on record.
   */
  public readAgentTurnOutcomeTurnIdsSync(params: {
    turnIds: ReadonlySet<string>;
    sessionId?: string;
  }): Set<string> {
    try {
      const sessionPath = this.resolveSessionEventPath(params.sessionId);
      if (!sessionPath) return new Set();
      return readAgentTurnOutcomeTurnIdsFromTranscriptSync({
        sessionPath,
        turnIds: params.turnIds,
      });
    } catch (error) {
      logWarn('[SessionService] Failed to read turn outcomes', {
        cause: error,
        sessionId: params.sessionId ?? this.currentSessionId ?? undefined,
      });
      return new Set();
    }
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
   * Another session's transcript, found the way
   * {@link getSessionTranscriptPath} finds it, and the settings path beside
   * it. Null when no transcript is found, its first record is not a readable
   * session_start, or it belongs to an organization the active one cannot
   * see. The settings file may not exist.
   * The current session's files come from {@link getSessionTranscriptPath}
   * and {@link getCurrentSessionSettingsPath} instead, which follow its active
   * storage directory.
   */
  public async getVisibleSessionFiles(sessionId: string): Promise<{
    sessionFilePath: string;
    sessionSettingsPath: string;
  } | null> {
    const sessionFilePath = this.findSessionFile({
      sessionId,
      searchAllProjects: true,
    });
    const summary = sessionFilePath
      ? readSessionSummaryAt(sessionFilePath)
      : null;
    if (!sessionFilePath || !summary) {
      return null;
    }
    const orgVisibility = await resolveActiveOrgVisibility(
      getRuntimeAuthConfig()
    );
    if (
      !isSessionVisibleForActiveOrg({
        sessionOrganizationId: summary.organizationId,
        activeOrganizationId: orgVisibility.activeOrganizationId,
        additionalOrganizationIds: orgVisibility.additionalOrganizationIds,
        airgapEnabled: orgVisibility.airgapEnabled,
      })
    ) {
      return null;
    }
    return {
      sessionFilePath,
      sessionSettingsPath: path.join(
        path.dirname(sessionFilePath),
        `${sessionId}.settings.json`
      ),
    };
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
    const sessionPath = this.findMessageEventsPath(sessionId);
    if (!sessionPath) {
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
    // The current session reads from its own file; another session keeps its
    // narrower lookup, which does not scan the project directories.
    const sessionPath =
      sessionId === undefined || sessionId === this.currentSessionId
        ? this.resolveSessionEventPath()
        : this.findSessionFile({ sessionId });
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
    const sessionPath = this.findMessageEventsPath(sessionId);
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

  private sessionSummaryWriteOptions(params: {
    sessionPath: string;
    preserveFileTimes?: boolean;
  }) {
    return {
      readStats: (sessionPath: string) => this.getSessionFileStats(sessionPath),
      afterWrite: (_summary: unknown, originalStats: fs.Stats | undefined) => {
        setSecureFilePermissionsSync(params.sessionPath);
        if (params.preserveFileTimes) {
          this.restoreSessionFileTimes(params.sessionPath, originalStats);
        }
      },
    };
  }

  /**
   * CLI metadata policy for the shared locked summary writer.
   */
  private writeSessionSummaryLine(params: {
    sessionPath: string;
    mutate: Parameters<typeof rewriteSessionSummaryLine>[1];
    preserveFileTimes?: boolean;
  }): ReturnType<typeof rewriteSessionSummaryLine> {
    return rewriteSessionSummaryLine(
      params.sessionPath,
      params.mutate,
      this.sessionSummaryWriteOptions(params)
    );
  }

  private writeSessionSummaryLineAsync(params: {
    sessionPath: string;
    mutate: Parameters<typeof rewriteSessionSummaryLineAsync>[1];
    preserveFileTimes?: boolean;
  }): ReturnType<typeof rewriteSessionSummaryLineAsync> {
    return rewriteSessionSummaryLineAsync(
      params.sessionPath,
      params.mutate,
      this.sessionSummaryWriteOptions(params)
    );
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
   * Forks keep their source's title. Ones written before forkSession recorded
   * the disabled retry are known only by their fork point.
   */
  public isSessionTitleLoadRetryDisabled(sessionId: string): boolean {
    const summary = this.getSessionSummary(sessionId);
    return (
      summary?.isSessionTitleLoadRetryDisabled === true ||
      summary?.forkedAtMessageId !== undefined
    );
  }

  /**
   * Stops later loads from retrying the session's first-message title.
   * Returns whether this call disabled it: the summary lock lets exactly one
   * of several concurrent loads, in any process, win. False when the retry was
   * already disabled or the transcript is missing.
   */
  public disableSessionTitleLoadRetry(sessionId: string): boolean {
    const sessionPath = this.resolveSessionEventPath(sessionId);
    if (!sessionPath || !fs.existsSync(sessionPath)) {
      return false;
    }

    try {
      const rewritten = this.writeSessionSummaryLine({
        sessionPath,
        mutate: (summary) => {
          if (summary.isSessionTitleLoadRetryDisabled === true) {
            return undefined;
          }
          summary.isSessionTitleLoadRetryDisabled = true;
          return summary;
        },
        preserveFileTimes: true,
      });
      if (!rewritten) return false;
      const { summary, stats: sessionStats, messageCount } = rewritten;
      this.sessionDiscoveryIndex.noteSessionMutation({
        sessionId,
        sessionPath,
        sessionSummary: summary,
        messageCount,
        sessionStats,
      });
      return true;
    } catch (error) {
      logException(error, '[Session] Failed to disable session title retry', {
        sessionId,
      });
      return false;
    }
  }

  /**
   * Writes a session title. Returns whether the title was actually written:
   * automatic writes yield to a manual rename and to an already-completed
   * automatic stage, so callers must not report a title this method declined.
   * A manual rename keeps the transcript's file times, and so does an
   * automatic write passing `preserveFileTimes`, so the session keeps its place
   * in the session list.
   */
  public async updateSessionTitle(
    sessionId: string,
    title: string,
    options?: {
      manual?: boolean;
      stage?: SessionTitleAutoStage;
      preserveFileTimes?: boolean;
    }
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

      const rewritten = await this.writeSessionSummaryLineAsync({
        sessionPath,
        preserveFileTimes: isManual || options?.preserveFileTimes === true,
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
          sessionSummary.sessionTitleUpdatedAt = isManual
            ? Date.now()
            : undefined;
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
        this.refreshSessionMetadata(sessionId, { expedite: isManual });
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
      this.refreshSessionMetadata(sessionId, { expedite: true });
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

    return getCloudSyncService().syncSessionTitle(sessionId, title, {
      consent: this.getCloudSyncConsent(),
      ...(isManuallySet ? { isManuallySet: true } : {}),
    });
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
        // The levels a client's own request is acknowledged with, so an
        // automatic switch of a slot with none moves every viewer too.
        reasoningEffort: this.getDisplayReasoningEffort(),
        ...(this.sessionSettings.autonomyMode !== undefined && {
          autonomyMode: this.sessionSettings.autonomyMode,
        }),
        interactionMode: this.getSavedInteractionMode(),
        autonomyLevel: this.getSavedAutonomyLevel(),
        ...(this.sessionSettings.specModeModel !== undefined && {
          specModeModelId: this.sessionSettings.specModeModel,
        }),
        ...(this.hasSpecModeModel()
          ? {
              specModeReasoningEffort: this.getDisplaySpecModeReasoningEffort(),
            }
          : this.sessionSettings.specModeReasoningEffort !== undefined && {
              specModeReasoningEffort:
                this.sessionSettings.specModeReasoningEffort,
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

  private saveSessionSettings(
    params:
      | { async: true; shouldSyncToCloud: boolean }
      | {
          async: false;
          shouldSyncToCloud: boolean;
          throwOnSyncError?: boolean;
          /** The tool lists this save sets. Every other is written as the file has it. */
          toolLists?: SessionToolLists;
        }
  ): void {
    const sessionId = this.currentSessionId;
    if (!sessionId || this.isViewingRemoteSession()) {
      return;
    }

    const sessionSettingsPath = this.getSessionSettingsPath(
      sessionId,
      this.currentSessionStorageDir
    );
    const inMemorySettings: SessionSettings = {
      ...this.sessionSettings,
      childInclusiveTokenUsageBySessionId: this.sessionSettings
        .childInclusiveTokenUsageBySessionId
        ? { ...this.sessionSettings.childInclusiveTokenUsageBySessionId }
        : undefined,
    };
    const preserveOnDiskReasoningEfforts =
      this.daemonMirroredEffortSessionId === sessionId;
    const reconcile = (latestOnDiskSettings: SessionSettings) => {
      const held =
        this.currentSessionId === sessionId
          ? this.sessionSettings
          : inMemorySettings;
      return {
        ...reconcileSessionSettingsForSave(held, latestOnDiskSettings, {
          preserveOnDiskReasoningEfforts,
        }),
        // The file's tool lists, then the ones this save sets. Decided here,
        // where the file is written, and not in the reconcile above, because
        // that is also how a landed save is folded back into this service: a
        // queued save is folded back in a later tick than it lands, and a
        // list set in between would be replaced, in the worker serving the
        // session, by the older one the queued save wrote back.
        ...sessionToolLists(latestOnDiskSettings),
        ...(!params.async && params.toolLists),
      };
    };
    // The session's own facts are fixed now, and so is the consent that covers
    // them: read before any await, since by the time an async write lands the
    // current session (and with it the consent source) may be a different
    // one. The consent is live and the exclusion tags are read from what the
    // landed write persists, so a toggle or a tag applied during the lock
    // wait decides the sync.
    const consent = params.shouldSyncToCloud
      ? this.getCloudSyncConsent()
      : undefined;
    const cloudSyncConsentFor = (settings: SessionSettings) =>
      consent?.enabled && !isSessionCloudSyncExcluded(settings.tags)
        ? consent
        : undefined;
    // Submitted where the write lands and as what it wrote, so the payload
    // holds the fields another process wrote to disk (archivedAt, tags,
    // worktree, child usage, tool lists) and none this service holds that
    // the file does not, and so submissions leave in the order the writes
    // landed: a queued save can land inside this call, and a synchronous
    // save after it, before anything the queued one awaits resumes.
    // update-settings replaces the whole value, so the last one submitted
    // is the one kept. The sync tracks itself for the exit flush as soon as
    // it starts, so a drain that joins a queued write also covers it.
    const submit = (persistedSettings: SessionSettings) => {
      const landedConsent = cloudSyncConsentFor(persistedSettings);
      if (landedConsent) {
        void getCloudSyncService().syncSessionSettings(
          sessionId,
          persistedSettings,
          { consent: landedConsent }
        );
      }
    };

    if (params.async) {
      // The cloud sync service registers its exit flush when it is first
      // resolved, and a shutdown that starts during the lock wait snapshots
      // its hooks before the session-end drain releases this write; a write
      // eligible as queued resolves the service now so the flush exists by
      // then. Nothing is uploaded here: the payload is the landed write's.
      if (cloudSyncConsentFor(inMemorySettings)) getCloudSyncService();
      const previousWrite = this.pendingSessionSettingsWrites.get(sessionId);
      const persist = () =>
        mutateSessionSettingsAtomic(sessionSettingsPath, reconcile, {
          replaceDamaged: true,
          onLanded: submit,
        });
      const write = (previousWrite ? previousWrite.then(persist) : persist())
        .then((persistedSettings) =>
          this.applyPersistedSessionSettings(sessionId, persistedSettings)
        )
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
      return;
    }

    try {
      const { settings: persistedSettings } = mutateSessionSettingsAtomicSync(
        sessionSettingsPath,
        reconcile,
        { replaceDamaged: true, onLanded: submit }
      );
      this.applyPersistedSessionSettings(sessionId, persistedSettings);
    } catch (err) {
      logError('[Session] Failed to save session settings (sync write)', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (params.throwOnSyncError) {
        throw err;
      }
    }
  }

  /**
   * Joins every session's queued settings writes, not only the current
   * session's: a write queued before a session switch is still pending under
   * the session that queued it. Session end and agent disposal drain through
   * here before the cloud sync flush runs, so the sync a write starts when it
   * lands is in flight by the time the flush snapshots what it waits for.
   */
  public async settleSessionSettingsWrites(): Promise<void> {
    while (this.pendingSessionSettingsWrites.size > 0) {
      await Promise.allSettled(this.pendingSessionSettingsWrites.values());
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
  ): void {
    if (this.currentSessionId !== sessionId) {
      return;
    }

    const previousUsage = getInclusiveTokenUsageState(this.sessionSettings);
    this.sessionSettings = reconcileSessionSettingsForSave(
      this.sessionSettings,
      persistedSettings
    );
    if (previousUsage !== getInclusiveTokenUsageState(this.sessionSettings)) {
      this.scheduleSessionTokenUsageEmit({ isTokenStreaming: false });
    }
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
    // Both start together so their waits overlap, and so the hooks hold the
    // exit from the moment it starts rather than after a lease round trip.
    await Promise.all([
      this.releasePromptCacheKeyLease(),
      this.runSessionEndHooks(params.reason),
    ]);
  }

  /**
   * The SessionEnd hooks alone, for an agent whose host ends it with no
   * close. A close also posts the Idle owed for the agent's children and
   * hands on its prompt-cache key; an ending joins neither, so an agent with
   * no matching hook ends without waiting. Nobody asked for this ending, so
   * hook commands still running after `deadlineMs` are stopped.
   */
  runSessionEndHooksWithoutClose(deadlineMs: number): Promise<void> {
    return this.runSessionEndHooks('other', deadlineMs);
  }

  private async runSessionEndHooks(
    reason: SessionEndReason,
    deadlineMs?: number
  ): Promise<void> {
    // A side chat ends outside any turn, so the turn's flag cannot fence it.
    if (this.sessionEndHooksExecuted || this.isCurrentSessionBtwFork) {
      return;
    }
    if (
      !getHookService().hasMatchingHooks({
        hook_event_name: HookEventName.SessionEnd,
        reason,
      })
    ) {
      return;
    }
    this.sessionEndHooksExecuted = true;
    // The user asked for these to run when the session ends, so even an exit
    // on schedule waits for them; each hook command bounds itself, and the
    // deadline of an ending nobody asked for bounds them all.
    const run = this.runSessionEndHookCommands(
      reason,
      deadlineMs === undefined ? undefined : AbortSignal.timeout(deadlineMs)
    );
    getShutdownCoordinator().deferExit(run);
    await run;
  }

  private async runSessionEndHookCommands(
    reason: SessionEndReason,
    abortSignal: AbortSignal | undefined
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

      const sessionDurationMs =
        Date.now() - (await readSessionStartedAt(sessionPath)).getTime();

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

      const outcome = await executeHooksWithDisplay(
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
        { sessionId, abortSignal }
      );

      if (outcome.errors.length > 0) {
        logWarn('[Session] SessionEnd hook failed', {
          count: outcome.errors.length,
        });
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
   * Execute a session entry's SessionStart hooks, whose context waits for the
   * next user-submitted turn, then warm the session's first Script worker
   * under the environment the hooks export. The entry's
   * initialize_session/load_session response waits on the run at most the
   * wait budget; a prompt admitted while the run is still in flight waits for
   * it ({@link joinEntrySessionStartRuns}), and the warm follows its settle.
   * `onStartRow` is called with each transcript row the run writes, as it is
   * written, within the budget or after it.
   * `loadSession` leaves a loaded session's hooks to its caller, which first
   * enters the run's cwd and autonomy so these hooks report what the session's
   * later hooks do. A start the creation of `sessionId` left pending replaces
   * `source` and `previousSessionId` in the first run that starts while that
   * session is current.
   */
  async executeSessionStartHooks(
    {
      sessionId,
      source,
      previousSessionId,
      callingSessionId,
    }: SessionStartHookParams,
    onStartRow?: (row: FactoryDroidMessage) => void
  ): Promise<void> {
    const run = await this.startSessionStartHooks(
      source,
      { kind: 'entry', sessionId },
      { previousSessionId, callingSessionId, onStartRow }
    );
    void Promise.resolve(run?.settled).then(() => {
      if (this.currentSessionId === sessionId) this.prewarmScriptWorker();
    });
    if (!run) return;
    const waitBudgetMs = getSessionStartHooksWaitBudgetMs();
    await withTimeout(run.settled, waitBudgetMs).catch(() =>
      logWarn(
        '[Session] SessionStart hooks outlasted the wait budget; the session answers, and a prompt waits for them',
        { budget: waitBudgetMs }
      )
    );
  }

  /**
   * Runs SessionStart with source `compact` after an LLM summary was saved to
   * `sessionId` and waits for that run to settle, as PreCompact waits for its
   * hooks: each command's timeout bounds it and `signal` cancels it.
   * Resolves the context the hooks returned, for the caller to deliver after
   * the summary; no run starts once another session is current or into a
   * frozen transcript. Callers capture `sessionId` before their first await,
   * because a session entered while they summarize is current by the time
   * they ask.
   */
  async executeCompactionSessionStartHooks({
    sessionId,
    signal,
  }: {
    sessionId: string;
    signal?: AbortSignal;
  }): Promise<string | undefined> {
    const run = await this.startSessionStartHooks(
      'compact',
      { kind: 'compaction', sessionId },
      { callingSessionId: this.getCallingSessionId(), signal }
    );
    return run?.settled;
  }

  /**
   * Whether this process runs inside a whole-process sandbox, where the
   * session environment's roots are read-only to it.
   */
  private isSealedInSandbox(): boolean {
    const sandbox = getSandboxService();
    return (
      sandbox.isEnabled() && sandbox.getMode() === SandboxMode.WholeProcess
    );
  }

  /**
   * `sessionId` when the active organization can see that session, as a
   * load of it requires.
   */
  private async visibleSessionId(
    sessionId: string | undefined
  ): Promise<string | undefined> {
    return sessionId && (await this.getVisibleSessionFiles(sessionId))
      ? sessionId
      : undefined;
  }

  /**
   * Starts a session that is being created from the saved environment of
   * the session it continues, which the call creating it names. Entering an
   * existing session copies nothing: the lineage its transcript records is
   * under `sessions`, which a sandboxed command may write. Nothing is
   * copied inside a whole-process sandbox, or on Windows.
   */
  private inheritSessionEnvAtCreation(
    sessionId: string,
    continuedSessionId: string | undefined
  ): void {
    if (
      !continuedSessionId ||
      !sourcesSessionEnv() ||
      this.isSealedInSandbox()
    ) {
      return;
    }
    try {
      inheritSessionEnv(sessionId, continuedSessionId);
    } catch (error) {
      logException(error, '[Session] Failed to inherit session environment');
    }
  }

  /**
   * Start SessionStart hooks with environment variable support once the
   * earlier runs of the same kind still in flight are cancelled; undefined
   * when no run starts. A compaction's run returns its context to the
   * compaction and a session entry's run files it for its session's next
   * prompt, so neither kind supersedes the other. The run's `settled` resolves
   * once it has applied its results, with the context the hooks returned:
   * undefined when they returned none, or the run failed, was cancelled, or
   * outlived its session. A launch whose session is not current, or that comes
   * after a host's stop, cancels nothing and starts nothing. Any other launch
   * is registered before it joins the earlier runs, so a host's stop or a newer
   * launch of its kind during that wait cancels it like a run in flight. A run
   * starts only if, once the earlier runs are joined, nothing cancelled it, its
   * session is still current, and for a compaction the transcript unfrozen: an
   * entry overtaken by another session's starts nothing. Inside a whole-process
   * sandbox every child runs under the one policy, so nothing there can
   * vouch for who wrote a file: the commands get no CLAUDE_ENV_FILE, nothing
   * is saved, and the session sources the parts it already has. On Windows
   * no command sources a part: the commands share one CLAUDE_ENV_FILE, whose
   * `export` lines droid installs in its own environment when they settle,
   * and tells the user which it left out. Elsewhere a run that settles
   * installs there what the session's parts export
   * ({@link setAgentSessionExports}). Aborting
   * `signal` cancels the run as {@link cancelSessionStartHookExecutions}
   * does. `onStartRow` is called with each transcript row the run writes,
   * as it is written.
   */
  private async startSessionStartHooks(
    source: SessionStartSource,
    launch: SessionStartLaunch,
    ids: {
      previousSessionId?: string;
      callingSessionId?: string;
      signal?: AbortSignal;
      onStartRow?: (row: FactoryDroidMessage) => void;
    }
  ): Promise<{ settled: Promise<string | undefined> } | undefined> {
    if (
      this.sessionStartHooksStopped ||
      !getDroidRuntimeService().isAgentProcess() ||
      launch.sessionId !== this.currentSessionId
    ) {
      return undefined;
    }
    const abortController = new AbortController();
    // Aborts the earlier runs now; this launch is not among them yet.
    const run = this.cancelSessionStartHookExecutions(launch.kind).then(() =>
      this.runSessionStartHooks(source, launch, ids, abortController)
    );
    const execution = {
      ...launch,
      abortController,
      settled: run.then((started) => started?.settled).catch(() => undefined),
    };
    this.sessionStartHookExecutions.add(execution);
    void execution.settled.then(() => {
      this.sessionStartHookExecutions.delete(execution);
    });
    return run;
  }

  /** A launch's run, once the earlier runs of its kind are joined. */
  private runSessionStartHooks(
    source: SessionStartSource,
    launch: SessionStartLaunch,
    {
      previousSessionId,
      callingSessionId,
      signal,
      onStartRow,
    }: {
      previousSessionId?: string;
      callingSessionId?: string;
      signal?: AbortSignal;
      onStartRow?: (row: FactoryDroidMessage) => void;
    },
    abortController: AbortController
  ): { settled: Promise<string | undefined> } | undefined {
    const abortSignal = signal
      ? AbortSignal.any([abortController.signal, signal])
      : abortController.signal;
    if (
      abortSignal.aborted ||
      launch.sessionId !== this.currentSessionId ||
      (launch.kind === 'compaction' && this.transcriptFrozen)
    ) {
      return undefined;
    }
    // A side chat loads outside any turn, so the turn's flag cannot fence it.
    if (this.isCurrentSessionBtwFork) {
      return undefined;
    }
    const { sessionId } = launch;
    const isCurrentDirectory =
      getAgentRuntimeScope()?.captureWorkingDirectoryGeneration();

    try {
      let envFilePath: string | undefined;
      let sessionEnv: SessionStartEnvRun | undefined;
      if (!sourcesSessionEnv()) {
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
        envFilePath = path.join(
          tempDir,
          `droid-env-${sessionId}-${randomUUID()}.sh`
        );
      } else if (!this.isSealedInSandbox()) {
        ensureSessionEnvRoots();
        sessionEnv = {
          sessionId,
          run: startSessionEnvRun(),
          stages: {
            [HookSide.Member]: createSessionEnvStage(HookSide.Member),
            [HookSide.Org]: createSessionEnvStage(HookSide.Org),
          },
        };
      }

      const isCurrent = () =>
        !abortSignal.aborted &&
        !this.disposed &&
        this.currentSessionId === sessionId &&
        (isCurrentDirectory?.() ?? true);
      const sessionInput = this.buildSessionHookInput({
        eventName: HookEventName.SessionStart,
        sessionId,
      });
      // The last synchronous step before the hooks are launched. A start is
      // taken at most once: the hook commands start after awaited
      // preparation, and a run cancelled before they do has consumed it.
      let pendingStart: PendingSessionStart | undefined;
      if (launch.kind === 'entry') {
        try {
          pendingStart = takePendingSessionStart(
            this.getSessionSettingsPath(
              launch.sessionId,
              this.currentSessionStorageDir
            )
          );
        } catch (error) {
          // This run reports what it was handed.
          logException(
            error,
            '[Session] Failed to take the pending session start'
          );
        }
      }
      if (pendingStart) {
        this.wasSessionResumed = false;
      }
      const startSource = pendingStart?.pendingSessionStartSource ?? source;
      const hooksPromise = executeHooksWithDisplay(
        HookEventName.SessionStart,
        {
          ...sessionInput,
          source: startSource,
          previous_session_id:
            pendingStart?.pendingSessionStartPreviousSessionId ??
            previousSessionId,
          calling_session_id: callingSessionId,
          message_id:
            startSource === 'startup'
              ? undefined
              : (this.lastMessageId ?? undefined),
          ...(envFilePath && { CLAUDE_ENV_FILE: envFilePath }),
        },
        { sessionId, abortSignal, onHookRow: onStartRow },
        undefined,
        sessionEnv?.stages
      );
      return {
        // One chain whether or not a caller stops waiting, so the stages go
        // when the hooks settle: applied, retired or rejected.
        settled: hooksPromise
          .then((outcome) =>
            this.applySessionStartHookOutcome(
              outcome,
              envFilePath,
              sessionEnv,
              launch.kind,
              isCurrent,
              abortSignal,
              onStartRow
            )
          )
          .catch((error) => {
            logException(
              error,
              '[Session] Failed to run SessionStart hooks or apply their results'
            );
            return undefined;
          })
          .finally(() => {
            try {
              for (const stage of Object.values(sessionEnv?.stages ?? {})) {
                fs.rmSync(stage, { recursive: true, force: true });
              }
            } catch (error) {
              logException(
                error,
                '[Session] Failed to remove SessionStart hook environment files'
              );
            }
          }),
      };
    } catch (error) {
      // Log but don't fail - hooks should never break session creation
      logException(error, '[Session] Error executing SessionStart hooks');
      return undefined;
    }
  }

  /**
   * A host's stop, called before the host waits for exit: aborts and joins
   * every SessionStart run in flight, and no launch of either kind starts
   * one in this service afterwards.
   */
  endSessionStartHooks(): Promise<void> {
    // Set before the runs are joined: a launch that comes during that wait
    // finds the stop.
    this.sessionStartHooksStopped = true;
    return this.abortSessionStartHookExecutions(
      Array.from(this.sessionStartHookExecutions)
    );
  }

  /**
   * Joins the entry runs of `sessionId` in flight, and any that starts while
   * it waits, without cancelling them, so a prompt admitted after it reads
   * the context and the stop they file, and its turn runs under the
   * environment they export. A run settles once its commands have ended and
   * what they returned is applied. Undefined when none is in flight, so a
   * prompt with nothing to wait for reads them at once. Ends when `signal`
   * aborts, and the runs go on.
   */
  joinEntrySessionStartRuns(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<void> | undefined {
    const runs = Array.from(this.sessionStartHookExecutions).filter(
      (execution) =>
        execution.kind === 'entry' && execution.sessionId === sessionId
    );
    if (runs.length === 0) return undefined;
    return raceWithAbort(
      Promise.all(runs.map((run) => run.settled)),
      signal
    ).then(
      // The joined runs have left the registry by now: each one's removal
      // was chained on its settle when it was added, before this join.
      () => this.joinEntrySessionStartRuns(sessionId, signal),
      // Only the signal rejects: a run's settle always resolves.
      () => undefined
    );
  }

  /**
   * Abort and join the SessionStart runs of `kind` in flight, as a newer
   * launch of that kind does before it starts.
   */
  private cancelSessionStartHookExecutions(
    kind: SessionStartLaunch['kind']
  ): Promise<void> {
    return this.abortSessionStartHookExecutions(
      Array.from(this.sessionStartHookExecutions).filter(
        (execution) => execution.kind === kind
      )
    );
  }

  private async abortSessionStartHookExecutions(
    executions: readonly SessionStartHookExecution[]
  ): Promise<void> {
    for (const execution of executions) {
      execution.abortController.abort();
    }
    await Promise.all(executions.map((execution) => execution.settled));
  }

  /**
   * Records how many SessionStart exports droid installed in its own
   * environment, and tells the user which it left out.
   */
  private reportSessionStartExports(
    count: number,
    rejected: ReadonlyMap<string, AgentEnvironmentRejection>,
    onStartRow?: (row: FactoryDroidMessage) => void
  ): void {
    logInfo('[Session] Applied environment variables from hook', {
      count: count - rejected.size,
    });
    for (const reason of new Set(rejected.values())) {
      logWarn('[Session] Rejected environment variables from hook', {
        reason,
        count: [...rejected.values()].filter((r) => r === reason).length,
      });
    }
    if (rejected.size > 0) {
      void this.appendSkippedExportsNotice(
        rejected,
        this.currentSessionId ?? undefined,
        onStartRow
      ).catch((error) =>
        logException(error, '[Session] Skipped-export notice failed')
      );
    }
  }

  /**
   * `sessionId` is the session whose run left the exports out, taken before
   * the locale loads: by then droid may have switched to another session.
   */
  private async appendSkippedExportsNotice(
    rejected: ReadonlyMap<string, AgentEnvironmentRejection>,
    sessionId: string | undefined,
    onStartRow?: (row: FactoryDroidMessage) => void
  ): Promise<void> {
    const lng = await loadUserLocale(
      getSettingsService().getSettings().general?.locale
    );
    // The user's own transcript, not telemetry: names say which hook.
    await this.appendUserOnlySystemMessage(
      getI18n().t('common:appMessages.sessionStartExportsSkipped', {
        lng,
        count: rejected.size,
        exports: [...rejected]
          .map(([name, reason]) => `${name} (${reason})`)
          .join(', '),
      }),
      { sessionId, onAppended: onStartRow }
    );
  }

  /**
   * `envFilePath` is the file a Windows run's commands share, read here;
   * `sessionEnv` holds the stages of a run anywhere else.
   */
  private async applySessionStartHookOutcome(
    outcome: HookOutcome,
    envFilePath: string | undefined,
    sessionEnv: SessionStartEnvRun | undefined,
    kind: SessionStartLaunch['kind'],
    isCurrent: () => boolean,
    abortSignal: AbortSignal,
    onStartRow?: (row: FactoryDroidMessage) => void
  ): Promise<string | undefined> {
    if (!isCurrent()) {
      try {
        if (envFilePath && fs.existsSync(envFilePath)) {
          fs.unlinkSync(envFilePath);
        }
      } catch (error) {
        logException(
          error,
          '[Session] Failed to remove retired hook environment file'
        );
      }
      return undefined;
    }
    // Process hook results and apply environment variables if file was created
    if (envFilePath && fs.existsSync(envFilePath)) {
      try {
        const exports = parseSessionStartExports(
          fs.readFileSync(envFilePath, 'utf-8')
        );
        this.reportSessionStartExports(
          exports.size,
          setAgentEnvironmentVariables(exports),
          onStartRow
        );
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
    let savedParts = 0;
    if (sessionEnv) {
      try {
        savedParts = saveSessionEnvParts(
          sessionEnv.sessionId,
          sessionEnv.run,
          outcome.envFiles
        );
      } catch (error) {
        logException(
          error,
          '[Session] Failed to save SessionStart environment'
        );
      }
    }

    // Collect all successful hook contexts in execution order.
    const additionalContext = outcome.contexts.join('\n\n');
    // `isCurrent` held above, so the current session launched these hooks. A
    // session entry's verdict and context wait for the session's next user
    // request: this run's stop, or none, replaces an earlier run's that no
    // prompt consumed, and its context joins what is already waiting.
    if (kind === 'entry') {
      if (outcome.kind === 'stop') {
        this.pendingSessionStartStop.set(this.currentSessionId, outcome.reason);
      } else {
        this.pendingSessionStartStop.delete(this.currentSessionId);
      }
      if (additionalContext) {
        const pending = [
          this.pendingSessionStartContext.get(this.currentSessionId),
          additionalContext,
        ]
          .filter((context) => context !== undefined)
          .join('\n\n');
        this.pendingSessionStartContext.set(this.currentSessionId, pending);
      }
    }
    if (additionalContext) {
      logInfo('[Session] Collected context from SessionStart hooks', {
        length: additionalContext.length,
      });
    }

    if (outcome.errors.length > 0) {
      logWarn('[Session] SessionStart hook failed', {
        count: outcome.errors.length,
      });
    }
    if (sessionEnv) {
      await this.installSessionExports(
        sessionEnv.sessionId,
        savedParts > 0,
        isCurrent,
        abortSignal,
        onStartRow
      );
    }
    return additionalContext || undefined;
  }

  /**
   * Droid's own environment holds what the session's parts export, so later
   * hooks, apiKeyHelper, MCP servers and droid itself read a SessionStart
   * hook's exports where a command gets them from the parts. Whatever the run
   * saved: a session entered with parts, inherited or from an earlier
   * process, has exports for droid too. Only the newest read installs, and
   * only while the run's session is current; a read that did not finish
   * leaves the session's installed exports as they are (a switch to another
   * session takes them back). The user hears about exports
   * left out only from a run that saved parts, so a resume or `/compact`
   * does not repeat the notice.
   */
  private async installSessionExports(
    sessionId: string,
    savedParts: boolean,
    isCurrent: () => boolean,
    abortSignal: AbortSignal,
    onStartRow?: (row: FactoryDroidMessage) => void
  ): Promise<void> {
    const read = ++this.sessionExportsReads;
    try {
      const exports = await getHookService().readSessionExports(
        sessionId,
        buildSessionCommandEnv({
          sessionId,
          sessionTags: this.getCurrentSessionTags(),
          workingDirectoryFullPath: getAgentWorkingDirectory(),
        }),
        abortSignal
      );
      if (
        exports === undefined ||
        read !== this.sessionExportsReads ||
        !isCurrent()
      ) {
        return;
      }
      const rejected = setAgentSessionExports(exports);
      if (savedParts && exports.size > 0) {
        this.reportSessionStartExports(exports.size, rejected, onStartRow);
      }
    } catch (error) {
      logException(
        error,
        '[Session] Failed to install the session parts exports'
      );
    }
  }

  // Pinned Sessions Management
  //
  // Pinned state is persisted to the backend API and cached locally in
  // the `.favorites` file for fast synchronous reads and offline fallback.

  private get favoriteSessionsPath(): string {
    return path.join(this.sessionsDir, '.favorites');
  }

  /** The pinned sessions' ids, as the last pinned sync cached them. */
  public loadFavoriteSessions(): Set<string> {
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
   * Sync pinned sessions from the backend API into the local cache, and
   * resolve to the caller's own pinned sessions as the backend recorded them:
   * a pinned session on another machine lists by its record even when it is
   * older than the newest page of the session list. None when the sync fails.
   * On the first call, migrates any local-only `.favorites` entries
   * to the backend, then renames the file to `.favorites.migrated`.
   */
  public async syncPinnedSessions(): Promise<readonly BackendSessionRow[]> {
    try {
      const backendClient = new BackendClient();
      const deadline = AbortSignal.timeout(pinnedSyncBudgetMs);
      const body = await this.fetchBackendPinnedSessions(backendClient, {
        signal: deadline,
        withSessions: true,
      });
      const parsed = CloudSyncPinnedSessionsResponseSchema.safeParse(body);
      if (!parsed.success) return [];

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
      // From the raw records: the response schema reads an unknown status as
      // none, which the session list's row schema drops the row for.
      return parseEachDroppingUnreadable(
        PinnedSessionRecordsSchema.parse(body).sessions ?? [],
        BackendSessionRowSchema,
        '[Session] Dropped unreadable pinned session rows'
      );
    } catch (error) {
      logWarn('[Session] Failed to sync pinned sessions from API', { error });
      return [];
    }
  }

  /**
   * The backend's pinned sessions response, unparsed, so each caller decides
   * how a malformed response is handled. `withSessions` asks for the owned
   * pinned sessions' records too; a backend that predates them sends ids only.
   */
  private async fetchBackendPinnedSessions(
    backendClient: BackendClient,
    {
      signal,
      withSessions,
    }: { signal?: AbortSignal; withSessions?: boolean } = {}
  ): Promise<unknown> {
    const response = await backendClient.request({
      route: BackendRoute.GetPinnedSessions,
      init: { ...(signal && { signal }) },
      ...(withSessions && {
        query: new URLSearchParams({ [PINNED_SESSION_METADATA_QUERY]: 'true' }),
      }),
    });
    return response.json();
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
    const parsed = CloudSyncPinnedSessionsResponseSchema.safeParse(
      await this.fetchBackendPinnedSessions(backendClient)
    );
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
      // A scheduled exit stops waiting for this hook at its deadline but
      // holds for deferred work, and a landed write enqueues its cloud sync
      // before the courier snapshots what to send. The hooks hold the exit
      // only once they start, so they must not wait behind a network post
      // that can outlast a scheduled exit.
      const settingsWrites = sessionService.settleSessionSettingsWrites();
      getShutdownCoordinator().deferExit(settingsWrites);
      await Promise.all([
        settingsWrites,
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

setCurrentSessionTagsSource(() => getSessionService().getCurrentSessionTags());

/** Read the host TUI's session service for teardown without creating a session. */
export function getExistingSessionService(): SessionService | undefined {
  return sessionServiceInstance ?? undefined;
}

/**
 * Runs the SessionEnd hooks of the agent whose scope the caller is in, as its
 * host ends it. An agent that never made a session service, such as a host
 * built ahead of its session and never claimed, has none made for it here. A
 * session the process's own service is on is left to the process, which runs
 * its hooks when the person clears it, starts a new one, logs out or switches
 * deployment, and when it exits.
 */
export async function runSessionEndHooksAtAgentEnd(
  deadlineMs: number
): Promise<void> {
  const agent = getAgentRuntimeScope()?.findService(sessionServiceDescriptor);
  const sessionId = agent?.getCurrentSessionId();
  if (
    sessionId &&
    sessionId !== sessionServiceInstance?.getCurrentSessionId()
  ) {
    await agent?.runSessionEndHooksWithoutClose(deadlineMs);
  }
}

export const __testing = Object.freeze({
  setSessionStartHooksWaitBudgetMs(value: number): void {
    sessionStartHooksWaitBudgetOverrideMs = value;
  },
  resetSessionStartHooksWaitBudgetMs(): void {
    sessionStartHooksWaitBudgetOverrideMs = undefined;
  },
  setPinnedSyncBudgetMs(value: number): void {
    pinnedSyncBudgetMs = value;
  },
  resetPinnedSyncBudgetMs(): void {
    pinnedSyncBudgetMs = DEFAULT_PINNED_SYNC_BUDGET_MS;
  },
});
