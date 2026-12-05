import * as crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import https from 'https';
import os from 'os';
import path from 'path';
import { Readable, Transform, type TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';
import { isDeepStrictEqual } from 'util';

import { z } from 'zod';

import {
  MissionReadinessGateState,
  type ReadinessLevel,
} from '@factory/common/agentReadiness';
import { SharedSessionGrantMode } from '@factory/common/api/act-as-grants';
import { BackendTargetType } from '@factory/common/api/backend';
import { UsageTurnIdSchema } from '@factory/common/api/llm-proxy';
import { PR_AUTOFIX_MESSAGE_ID_PREFIX } from '@factory/common/api/pr-autofix';
import {
  CloudSyncBatchErrorCode,
  CloudSyncPinnedSessionsResponseSchema,
} from '@factory/common/api/prem';
import {
  AutomationSetupState,
  SlackAutomationSessionPrivacy,
} from '@factory/common/api/v0/automations';
import {
  FILE_TRANSFER_URL_EXPIRY_SECONDS,
  MAX_FILE_TRANSFER_BYTES,
} from '@factory/common/api/v0/computers';
import {
  AUTOMATION_HEARTBEAT_FILE,
  AUTOMATION_OWNED_BY_ANOTHER_HOST_MESSAGE,
  AUTOMATION_VISUAL_FILE,
  AutomationCreationSource,
  MCP_AUTH_RECOVERY_DETAIL,
  type ValidAutomationDescriptor,
  AutomationChainSource,
} from '@factory/common/automations';
import { FactoryEnv } from '@factory/common/environment';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  DaemonSessionLimitRefusalSchema,
  MissionV2SessionKind,
  MISSION_V2_SESSION_TAG,
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_READ_ONLY,
  SESSION_TAG_SUBAGENT,
  type FactoryMissionArtifactMetadata,
} from '@factory/common/session';
import {
  SessionSettingsSchema,
  type SessionSettings,
  type SessionWorktreeMetadata,
} from '@factory/common/session/settings';
import { SessionSummaryEventSchema } from '@factory/common/session/summary';
import {
  MarketplaceSourceSchema,
  type MarketplaceSource,
} from '@factory/common/settings';
import { ClientType } from '@factory/common/shared';
import {
  ConnectionError,
  DroidClient,
  DroidClientEvent,
  DroidConnectionEndedError,
  DroidRefusalError,
  InvalidSessionCwdError,
  isDroidConnectionEnded,
  PeerProtocolTooOldError,
  PickOptionsUnavailableError,
  ProcessExitError,
  ProcessTransport,
  ProtocolError,
  RequestCancelledError,
  SessionNotFoundError,
  TimeoutError,
} from '@factory/droid-sdk';
import {
  DaemonAddUserMessageResult,
  DaemonAdmitSessionEventRequest,
  DaemonAdmitSessionEventResult,
  DaemonAnswerElicitationOutcome,
  DaemonAnswerElicitationRequestParams,
  DaemonAnswerElicitationResult,
  MachineType,
  DaemonInitializeSessionResult,
  DaemonInterruptSessionResult,
  DaemonCloseSessionResult,
  DaemonListOpenedSessionsResult,
  DaemonListAvailableSessionsResult,
  DaemonLoadSessionResult,
  DaemonResolveQueuedUserMessageRequest,
  DaemonResolveQueuedUserMessageResult,
  DaemonUpdateSessionSettingsResult,
  DaemonChangeWorkingDirectoryResult,
  DaemonChangeWorkingDirectoryResultSchema,
  DaemonDroidEvent,
  DaemonDroidMethod,
  type DaemonRequest,
  DaemonRequestSchema,
  DaemonInitializeSessionRequestSchema,
  DaemonPullRequestState,
  DaemonPullRequestSubjectKind,
  DaemonInitializeSessionRequest,
  DaemonLoadSessionRequest,
  DaemonAddUserMessageRequest,
  DaemonInterruptSessionRequest,
  DaemonCloseSessionRequest,
  DaemonKillWorkerSessionRequest,
  DaemonKillWorkerSessionResult,
  DaemonUpdateSessionSettingsRequest,
  DaemonChangeWorkingDirectoryRequest,
  DaemonValidateWorkingDirectoryRequest,
  DaemonValidateWorkingDirectoryResult,
  DaemonRequestPermission,
  DaemonAskUser,
  DaemonPickOptions,
  DaemonSessionNotification,
  DaemonListOpenedSessionsRequest,
  DaemonListAvailableSessionsRequest,
  DaemonListModelsRequest,
  DaemonListModelsResult,
  DaemonGetSessionMessagesRequest,
  DaemonGetSessionMessagesResult,
  DaemonGetMessageBlocksRequest,
  DaemonGetMessageBlocksResult,
  DaemonGetSessionTurnOutcomeRequest,
  DaemonGetSessionTurnOutcomeResult,
  DaemonGetSessionTurnOutcomeResultSchema,
  DaemonGetSessionTurnOutcomeUnavailableReason,
  DaemonSharedFolderRefusalReason,
  DaemonArchiveRefusalReason,
  DaemonSessionNotFoundReason,
  DaemonToggleMcpServerRequest,
  McpSuccessResult,
  DaemonAuthenticateMcpServerRequest,
  DaemonCancelMcpAuthRequest,
  DaemonClearMcpAuthRequest,
  DaemonListFilesRequest,
  DaemonListFilesResult,
  DaemonSearchFilesRequest,
  DaemonSearchFilesResult,
  DaemonResolveFileLinksRequest,
  DaemonResolveFileLinksResult,
  DaemonAddMcpServerRequest,
  DaemonRemoveMcpServerRequest,
  DaemonListMcpRegistryRequest,
  DaemonListMcpRegistryResult,
  DaemonListMcpRegistryResultSchema,
  DaemonListMcpToolsRequest,
  DaemonListMcpToolsResult,
  DaemonListMcpToolsResultSchema,
  DaemonListMcpServersRequest,
  DaemonListMcpServersResult,
  DaemonListMcpServersResultSchema,
  DaemonToggleMcpToolRequest,
  DaemonSubmitMcpAuthCodeRequest,
  DaemonSubmitMcpAuthErrorRequest,
  DaemonSearchSessionsRequest,
  DaemonSearchSessionsResult,
  DaemonCancelSearchSessionsRequest,
  DaemonCancelSearchSessionsResult,
  DaemonArchiveSessionRequest,
  DaemonArchiveSessionResult,
  DaemonUnarchiveSessionRequest,
  DaemonUnarchiveSessionResult,
  DaemonRenameSessionRequest,
  DaemonRenameSessionResult,
  DaemonListSkillsRequest,
  DaemonListSkillsResult,
  DaemonSetSkillDisabledRequest,
  DaemonSetSkillDisabledResult,
  DaemonSetSkillDisabledResultSchema,
  DaemonListCommandsRequest,
  DaemonListCommandsResult,
  DaemonListCommandsResultSchema,
  DaemonListAvailablePluginsRequest,
  DaemonListAvailablePluginsResult,
  DaemonListAvailablePluginsResultSchema,
  DaemonListInstalledPluginsRequest,
  DaemonListInstalledPluginsResult,
  DaemonListInstalledPluginsResultSchema,
  DaemonInstallPluginRequest,
  DaemonInstallPluginResult,
  DaemonInstallPluginResultSchema,
  DaemonUninstallPluginRequest,
  DaemonUninstallPluginResult,
  DaemonUninstallPluginResultSchema,
  DaemonSetPluginEnabledRequest,
  DaemonSetPluginEnabledResult,
  DaemonSetPluginEnabledResultSchema,
  DaemonUpdatePluginRequest,
  DaemonUpdatePluginResult,
  DaemonUpdatePluginResultSchema,
  DaemonListMarketplacesRequest,
  DaemonListMarketplacesResult,
  DaemonListMarketplacesResultSchema,
  DaemonAddMarketplaceRequest,
  DaemonAddMarketplaceResult,
  DaemonAddMarketplaceResultSchema,
  DaemonRemoveMarketplaceRequest,
  DaemonRemoveMarketplaceResult,
  DaemonRemoveMarketplaceResultSchema,
  DaemonUpdateMarketplaceRequest,
  DaemonUpdateMarketplaceResult,
  DaemonUpdateMarketplaceResultSchema,
  DaemonSubmitBugReportRequest,
  DaemonSubmitBugReportResult,
  DaemonSubmitBugReportResultSchema,
  AutomationPendingSetup,
  DaemonListAutomationsRequest,
  DaemonListAutomationsResult,
  DaemonRunAutomationRequest,
  DaemonRunAutomationResult,
  DaemonDispatchAutomationRunRequest,
  DaemonDispatchAutomationRunResult,
  DaemonPauseAutomationRequest,
  DaemonPauseAutomationResult,
  DaemonResumeAutomationRequest,
  DaemonResumeAutomationResult,
  DaemonGetAutomationHistoryRequest,
  DaemonGetAutomationHistoryResult,
  DaemonGetAutomationVisualRequest,
  DaemonGetAutomationVisualResult,
  DaemonCreateAutomationRequest,
  DaemonCreateAutomationResult,
  DaemonUpdateAutomationModelRequest,
  DaemonUpdateAutomationModelResult,
  DaemonUpdateAutomationPrivacyRequest,
  DaemonUpdateAutomationPrivacyResult,
  DaemonUpdateAutomationPromptRequest,
  DaemonUpdateAutomationPromptResult,
  DaemonUpdateAutomationScheduleRequest,
  DaemonUpdateAutomationScheduleResult,
  DaemonRenameAutomationRequest,
  DaemonRenameAutomationResult,
  DaemonDeleteAutomationRequest,
  DaemonDeleteAutomationResult,
  DaemonForkAutomationRequest,
  DaemonForkAutomationResult,
  DaemonApplyAutomationConfigRequest,
  DaemonApplyAutomationConfigResult,
  DaemonUpdateAutomationRequest,
  DaemonUpdateAutomationResult,
  DaemonAutomationMemoryListRequest,
  DaemonAutomationMemoryListResult,
  DaemonAutomationMemoryReadRequest,
  DaemonAutomationMemoryReadResult,
  DaemonAutomationMemoryEditRequest,
  DaemonAutomationMemoryEditResult,
  DaemonAutomationRunOutcomeSetRequest,
  DaemonAutomationRunOutcomeSetResult,
  DaemonAutomationSkillsListRequest,
  DaemonAutomationSkillsListResult,
  DaemonAutomationFileReadRequest,
  DaemonAutomationFileReadResult,
  DaemonAutomationFileEditRequest,
  DaemonAutomationFileEditResult,
  DaemonListCronsRequest,
  DaemonListCronsResult,
  DaemonCreateCronRequest,
  DaemonCreateCronResult,
  DaemonCreateSessionGoalRequest,
  DaemonCreateSessionGoalResult,
  DaemonCancelSessionGoalRequest,
  DaemonCancelSessionGoalResult,
  DaemonUpdateCronRequest,
  DaemonUpdateCronResult,
  DaemonDeleteCronRequest,
  DaemonDeleteCronResult,
  DaemonHoldSessionCronsResult,
  DaemonResumeSessionCronsResult,
  DaemonListSkillsResultSchema,
  DaemonListGitBranchesRequest,
  DaemonGetCheckoutMetadataRequest,
  DaemonGetCheckoutMetadataResult,
  DaemonListGitBranchesResult,
  DaemonCheckoutGitBranchRequest,
  DaemonCheckoutGitBranchResult,
  type DaemonCheckoutGitBranchConflictData,
  DaemonGetGitBranchDivergenceRequest,
  DaemonGetGitBranchDivergenceResult,
  DaemonGetFolderStarterSignalsRequest,
  DaemonGetFolderStarterSignalsResult,
  DaemonGetMissionAgentRosterRequest,
  DaemonGetMissionAgentRosterResult,
  DaemonListSubagentSessionIdsRequest,
  DaemonListSubagentSessionIdsResult,
  DaemonObserveSessionRequest,
  DaemonObserveSessionResult,
  DaemonRecordMissionAgentTitleRequest,
  DaemonRecordMissionAgentTitleResult,
  DaemonPullRequestLookup,
  DaemonPullRequestStatusResult,
  DaemonResolvePullRequestStatusesRequest,
  DaemonResolvePullRequestStatusesResult,
  DaemonGetGitDiffRequest,
  DaemonGetGitDiffResult,
  DaemonGetGitDiffUnavailableReason,
  DaemonInspectMissionReadinessRequest,
  DaemonInspectMissionReadinessResult,
  DaemonAcknowledgeMissionReadinessWarningRequest,
  DaemonAcknowledgeMissionReadinessWarningResult,
  DaemonGitPushRequest,
  DaemonGitPushResult,
  DaemonGitCommitRequest,
  DaemonGitCommitResult,
  DaemonCreatePRRequest,
  DaemonCreatePRResult,
  DaemonGetSemanticDiffCacheRequest,
  DaemonGetSemanticDiffCacheResult,
  DaemonGetSemanticDiffCacheResultSchema,
  DaemonSaveSemanticDiffCacheRequest,
  DaemonSaveSemanticDiffCacheResult,
  DaemonGenerateSemanticDiffRequest,
  DaemonGenerateSemanticDiffResult,
  DaemonStartPullRequestLayerManifestGenerationRequest,
  DaemonStartPullRequestLayerManifestGenerationResult,
  DaemonListWorktreeSetupProfilesRequest,
  DaemonListWorktreeSetupProfilesResult,
  DaemonSaveWorktreeSetupProfileRequest,
  DaemonSaveWorktreeSetupProfileResult,
  DaemonDeleteWorktreeSetupProfileRequest,
  DaemonDeleteWorktreeSetupProfileResult,
  DaemonListManagedWorktreesRequest,
  DaemonListManagedWorktreesResult,
  DaemonCleanupWorktreeRequest,
  DaemonCleanupWorktreeResult,
  DaemonInspectWorktreeDeletionRequest,
  DaemonInspectWorktreeDeletionResult,
  DaemonWorktreeBranchPullRequest,
  DaemonWorktreePreservedReason,
  DaemonGetProxyTokenResult,
  DaemonGetWorkspaceFileContentRequest,
  DaemonGetWorkspaceFileContentResult,
  DaemonGetTranscriptMediaRequest,
  DaemonGetTranscriptMediaResult,
  DaemonWriteWorkspaceFileContentRequest,
  DaemonWriteWorkspaceFileContentResult,
  DaemonGetGitDiffFileContentsRequest,
  DaemonGetGitDiffFileContentsResult,
  DaemonPushCwdFileToUrlRequest,
  DaemonPushCwdFileToUrlResult,
  DaemonPullUrlToCwdFileRequest,
  DaemonPullUrlToCwdFileResult,
  DaemonGetRewindInfoRequest,
  DaemonGetRewindInfoResult,
  DaemonGetRewindInfoResultSchema,
  DaemonExecuteRewindRequest,
  DaemonExecuteRewindResult,
  DaemonExecuteRewindResultSchema,
  DaemonCompactSessionRequest,
  DaemonCompactSessionResult,
  DaemonCompactSessionResultSchema,
  DaemonForkSessionRequest,
  DaemonCheckSessionCopyRequest,
  DaemonCheckSessionCopyResult,
  DaemonSendSessionRequest,
  DaemonSendSessionResult,
  DaemonImportSessionRequest,
  DaemonImportSessionResult,
  DaemonForkSessionResult,
  DaemonForkSessionResultSchema,
  DaemonGetContextBreakdownRequest,
  DaemonGetContextBreakdownResult,
  DaemonGetContextStatsRequest,
  DaemonGetContextStatsResult,
  DaemonListToolsRequest,
  DaemonListToolsResult,
  DaemonKillBackgroundProcessRequest,
  DaemonKillBackgroundProcessResult,
  DaemonClearAttentionRequestRequest,
  DaemonClearAttentionRequestResult,
  DaemonAddMessageReactionRequest,
  DaemonRemoveMessageReactionRequest,
  DaemonMessageReactionResult,
  DaemonWarmupCacheRequest,
  DaemonSpecificNotificationType,
  DAEMON_WORKSPACE_FILE_READ_MAX_BYTES,
  DaemonFileLinkKind,
  LOCAL_MACHINE_ID,
  McpSuccessResultSchema,
  type WorktreeSetupProfileFile,
  canMachineScheduleCrons,
  DaemonCronAdmissionFailureReason,
  type DaemonSessionPageNotification,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  ACTIVE_ORGANIZATION_HEADER,
  AddUserMessageResultSchema,
  AgentTurnCompletionReason,
  AskUserResultSchema,
  PickOptionsResultSchema,
  DecompSessionType,
  DROID_RUNNING_STATES,
  DroidClientMethod,
  DroidErrorType,
  DroidWorkingState,
  FACTORY_PROTOCOL_VERSION,
  GetHandoffSummaryResultSchema,
  InitializeSessionResultSchema,
  InterruptSessionResultSchema,
  KillWorkerSessionResultSchema,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
  KillBackgroundProcessResultSchema,
  ClearAttentionRequestResultSchema,
  MessageReactionResultSchema,
  RequestPermissionResultSchema,
  ResolveQueuedUserMessageAction,
  ResolveQueuedUserMessageResultSchema,
  SessionNotificationSchema,
  SessionNotificationType,
  SessionTitleUpdateType,
  SummarizeForMembersResultSchema,
  McpServerStatus,
  ToolConfirmationOutcome,
  SYSTEM_REMINDER_START,
  SYSTEM_REMINDER_END,
  UpdateSessionSettingsResultSchema,
  RefreshConnectorToolCatalogResultSchema,
  WorktreeBranchMode,
  WorktreeLifecycle,
  type AppendMessagesParams,
  type AskUserResult,
  type ClientCapabilities,
  type PickOptionsResult,
  type DroidClientOptions,
  type LoadSessionParams,
  type OutputFormat,
  type SessionNotificationEvent,
  type RequestPermissionResult,
  type McpServerStatusInfo,
  type SessionPage,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  applySessionTagPatch,
  SessionOrigin,
  SessionPlatform,
  type SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import {
  formatMessageAuthorName,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type MessageAuthor,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyLevel,
  DroidInteractionMode,
  InternalErrorDataSchema,
  JsonRpcBaseNotification,
  JsonRpcBaseRequest,
  JsonRpcBaseResponseFailure,
  JsonRpcBaseResponseSuccess,
  JsonRpcErrorCode,
  JsonRpcInternalErrorReason,
  TraceContextMeta,
} from '@factory/droid-sdk-core/protocol/shared';
import { mergeAdditionalToolIds } from '@factory/droid-sdk-core/protocol/tools';
import {
  EnvironmentVariable,
  RuntimeSettingsOrigin,
  resolveEnv,
} from '@factory/environment';
import {
  logException,
  logInfo,
  logWarn,
  Metric,
  Metrics,
  getRequestStore,
} from '@factory/logging';
import { HttpStatusCode, MetaError } from '@factory/logging/errors';
import {
  ClientUiSurface,
  DaemonLoadSessionWorker,
  DaemonRpcPhase,
  deriveSessionAttributionFromPlatform,
  isMeaningfulSessionSource,
  OtelTracing,
  SpanAttribute,
  SpanName,
  type Span,
} from '@factory/logging/tracing';
import {
  type ActiveOrgVisibility,
  getAuthedUser,
  getAuthToken,
  getFreshCredentialSnapshot,
  getPremBaseHost,
  getCustomerPremOrigin,
  resolveActiveOrgVisibility,
  type RuntimeAuthConfig,
} from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  getFactoryHomeOperationalPath,
  resolveWorkstreamSharedFolderSync,
} from '@factory/runtime/cli/home';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  addRemoteBranchFetchMapping,
  type CheckoutHold,
  CheckoutRemovalInProgressError,
  claimCheckout,
  countWorktreeLocalCommits,
  deleteWorktreeBranch,
  getDefaultBranch,
  getExistingWorktreeSessionInfo,
  getRemoteDefaultBranch,
  getWorktreeUserWorkState,
  isUnmappedTrackingStartPointError,
  listWorktrees,
  normalizeWorktreePath,
  pickDefaultBranch,
  resolveBranchRemote,
  resolveCheckoutRoot,
  resolveCheckoutRootAsync,
  resolveRepoRoot,
  resolveWorktreesRoot,
  type WorktreeSessionInfo,
} from '@factory/runtime/git';
import {
  isCanonicalMissionRuntimeSettingsPath,
  readMissionAgentRoster,
  readMissionArtifactMetadataForSession,
  recordMissionAgentUserTitle,
  readMissionReadinessWarningShownFolders,
  recordMissionReadinessWarningShown,
} from '@factory/runtime/mission';
import { PluginFailureReason } from '@factory/runtime/plugins/enums';
import { noteSessionIndexSettingsMutation } from '@factory/runtime/session-index';
import {
  findSessionFilePath,
  readFirstJsonlLine,
  readValidatedSessionOrganizationId,
  readValidatedSessionOrganizationIdSync,
  readValidatedSessionSummary,
  SessionPathReadError,
  SessionTranscriptDeadlineError,
  sessionFilePathsForProjectKey,
  sessionProjectKey,
} from '@factory/runtime/session-paths';
import { rewriteSessionSummaryLineAsync } from '@factory/runtime/session-paths/summary';
import { readSessionTurnFromTail } from '@factory/runtime/session-paths/turn';
import {
  mutateSessionSettingsAtomicSync,
  readSessionSettingsState,
} from '@factory/runtime/session-settings';
import {
  loadRuntimeSettingsOverlay,
  PluginMarketplaceManager,
  waitForConnectedModelProvidersSync,
} from '@factory/runtime/settings';
import { launchSettingsOff } from '@factory/runtime/settings/startup-telemetry';
import {
  expandTilde,
  resolveUserPath,
  wrapWorkloadCommand,
} from '@factory/runtime/shell';
import { arePathsEqual } from '@factory/runtime/shell/path-comparison';
import {
  evaluateMissionReadinessGate,
  inspectMissionRepo,
} from '@factory/utils/agentReadiness';
import { redactedZodIssues } from '@factory/utils/api';
import {
  buildAutomationRunFailureLabels,
  buildAutomationSlug,
  buildRunTriggerContextBlock,
  getAutomationRunFailureDetail,
  getAutomationWorkstreamId,
  isAutomationRunTriggerSource,
  type AutomationRunTriggerSource,
} from '@factory/utils/automations';
import { getFactoryDirName } from '@factory/utils/environment';
import {
  findErrorCause,
  getErrorCode,
  getErrorKind,
  isErrnoException,
} from '@factory/utils/errors';
import { parseFrontmatter } from '@factory/utils/frontmatter';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import {
  formatShellCommand,
  getPullRequestLookupCommand,
  normalizeBranchName,
  normalizePullRequestTitle,
  validatePullRequestUrl,
} from '@factory/utils/git';
import { parseReasoningEffort } from '@factory/utils/llm';
import { doesMcpServerFailureRequireAuthentication } from '@factory/utils/mcp';
import { removeCleanClone } from '@factory/utils/mission/cleanClones';
import { escapeSystemTags } from '@factory/utils/messages';
import { tryExtractSessionId } from '@factory/utils/protocol';
import { projectPullRequestStatus } from '@factory/utils/pull-requests';
import { scrubSecrets } from '@factory/utils/secretScrubber';
import { isAllowedFileTransferUrl } from '@factory/utils/security';
import {
  buildAutomationRunTag,
  buildUserOnlyExecuteToolResultMessage,
  buildUserOnlyExecuteToolUseMessage,
  getSubagentCallingMetadata,
  getSessionLaunchOperationIdentity,
  getMissionSessionRoleFromTags,
  getMissionSessionTagMetadata,
  getMissionV2CloudSync,
  getMissionV2SessionKind,
  getMissionV2SpaceId,
  hasBtwForkSessionTag,
  hasTaskSubagentSessionTag,
  hasTopLevelMissionV2Marker,
  isAutomationRunSession,
  isMissionSessionOrDescendant,
  isMissionSessionMetadata,
  isMissionSessionMetadataForVersion,
  isMissionV2SessionMetadata,
  isOwnMissionV2Orchestrator,
  isSessionVisibleForActiveOrg,
  sanitizeManualSessionTitle,
} from '@factory/utils/session';
import {
  getCloudSessionSettings,
  redactGitUrl,
  toClassifiedError,
  toRedactedGitError,
} from '@factory/utils/settings';

import { ATTENTION_FLUSH_TIMEOUT_MS } from '../../attention/constants';
import { isRetryableStatus } from '../../attention/utils';
import {
  AgentTurnRunFailureReason,
  AutomationSyncService,
  classifyAgentTurnRunFailureReason,
  getPersistedLocalAutomationHistory,
  McpRunFailureReason,
  type AutomationOutcomeTracking,
  type TrackedSessionInfo,
} from '../../automations';
import { applyAutomationModelFallback } from '../../automations/apply-model-fallback';
import {
  readAutomationStateId,
  setAutomationStateTemplateMark,
  recordRunModelFallback,
  writeAutomationState,
} from '../../automations/automation-state';
import {
  buildAutomationRunReminderLines,
  buildAutomationRunVisualReminder,
} from '../../automations/buildAutomationVisualBrandReminder';
import { AUTOMATION_OWNERSHIP_UNCONFIRMED_MESSAGE } from '../../automations/constants';
import {
  serveAutomationFileEdit,
  serveAutomationFileRead,
  serveAutomationMemoryEdit,
  serveAutomationMemoryList,
  serveAutomationMemoryRead,
  serveAutomationRunOutcomeSet,
  serveAutomationSkillsList,
} from '../../automations/memory-rpc';
import { resolveAutomationRunModel } from '../../automations/resolve-run-model';
import {
  readAutomationRunPrompt,
  resolveAutomationRunContext,
} from '../../automations/resolveAutomationRunContext';
import { SharedSessionDelivery } from '../../automations/shared-session-delivery';
import {
  recordAutomationEventToBackend,
  recordRunCatchUpToBackend,
  recordRunFailureToBackend,
} from '../../automations/sync';
import {
  CronRegistry,
  CronRuntime,
  SessionCronPromptRunner,
} from '../../crons';
import {
  DroidRegistry,
  readSessionLimitRefusal,
} from '../../droid/droid-registry';
import {
  ActiveListenerLifecycleEventType,
  SessionStartKind,
} from '../../droid/enums';
import { SessionInUseError } from '../../droid/session-host-admission/errors';
import { listModels } from '../../models/catalog';
import {
  getApiClient,
  getApiErrorCode,
  getApiErrorStatusCode,
  getCredentialScope,
} from '../../services/ApiClient';
// Keep the upstream relay-import insertion point clear while this stack is pinned.
// eslint-disable-next-line import/order
import { startPullRequestLayerManifestGeneration } from '../../pull-requests/layerManifestGeneration';
import { enforceMissionPolicyForDaemon } from '../../utils/enforce-mission-policy';
import { normalizeWorkspaceRelativePath } from '../../utils/file-listing-utils';
import { searchFiles } from '../../utils/file-search';
import { resolveSessionFileLinks } from '../../utils/file-search/file-links';
import { getDaemonFolderTrust } from '../../utils/folder-trust';
import {
  getSessionVisibleOrganizationIds,
  getWorktreeDefaults,
} from '../../utils/settings';
import {
  assertSessionCwdUsable,
  resolveBasePathOrCwd,
  resolveWorkingDirectory,
  validateWorkingDirectory,
} from '../../utils/validate-working-directory';
import { getOrCreateDaemonProxyToken } from '../auth/proxy-token';
import {
  admitSharedSessionRequest,
  getConnectionAuthor,
  getConnectionPerson,
  getConnectionResolver,
  getMemberSideChatForkTags,
  getSharedSessionScope,
  getSharedSessionTarget,
  isMemberSideChat,
  isSessionVisibleToConnection,
  isSharedSessionViewer,
  withoutPendingMcpSignIn,
  withoutSharedSessionScope,
} from '../auth/shared-session';
import { getDaemonUserAuthEnv } from '../auth/utils';
import {
  FILES_TAB_LIST_MAX_BYTES,
  FILES_TAB_LIST_MAX_ENTRIES,
  FORWARDED_SESSION_ORIGINS_FILE_NAME,
  SESSION_ADMISSION_WAIT_MS,
} from '../constants/constants';
import { SharedSessionTarget } from '../enums';
import {
  BaseRequestHandler,
  TRUSTED_EXPLICIT_USER_MESSAGE_SOURCE_CALLERS,
} from './base-request-handler';
import {
  assertCanonicalPathInsideCwd,
  fingerprintFileBytes,
  getOpenNoFollowFlag,
  holdsAnyDirectory,
  isPathOutsideCwd,
  safeErrorCause,
  writeFully,
} from './canonical-path-safety';
import { resolveCloudSessionSyncIneligibility } from './cloud-session-sync';
import { validateCLIValue, validateGitRef } from './command-sanitization';
import { PREVIEW_MIME_BY_EXTENSION } from './constants';
import { MAX_DIFF_SIZE } from './droid/git/constants';
import { GitProcess } from './droid/git/process';
import {
  CloudSessionSyncIneligibility,
  CloudSessionSyncOutcome,
  MissionRuntimeAuthorityDeclineReason,
  PendingDaemonRequestDispatchResult,
  PendingDaemonRequestRejectReason,
  PreloadToolIdsRefusal,
  SharedSessionViewerRefusal,
} from './enums';
import {
  ForwardedDroidRpcError,
  InvalidSessionListLimitError,
  JoinToolListRefusedError,
  ManagedWorktreeBranchConflictError,
  PreloadToolIdsRefusalError,
  RuntimeSettingsRefusalError,
  SessionClosingError,
  SessionLoadNotDispatchedError,
  SessionTransferRefusalError,
  SharedFolderRefusalError,
  SharedSessionAlreadyExistsError,
  SharedSessionSettingsRefusedError,
  SharedSessionViewerRefusalError,
  TranscriptMediaRefusalError,
} from './errors';
import { BoundedExpiringMap } from './expiring-map';
import { collectFolderStarterSignals } from './folder-starter-signals';
import { ForwardedSessionClients } from './forwarded-session-clients';
import { buildGitDiffData, readFsmonitorConfig } from './git-diff-data-builder';
import { GitDiffFileContentsReader } from './git-diff-file-contents-reader';
import { retryOnGitIndexLock } from './git-index-lock';
import { GitProviderCache } from './git-provider-cache';
import {
  fetchMissionReadinessLevel,
  listLocalMissionSessions,
  shouldIncludeMissionSession,
} from './mission-session-listing';
import { PendingDaemonRequestStore } from './pending-daemon-request-store';
import {
  parsePullRequestLookupList,
  PullRequestStatusCache,
} from './pull-request-status-cache';
import {
  BackendAutomationListEntrySchema,
  BackendAutomationListResponseSchema,
} from './schemas';
import { admitSessionEvent } from './session-admission';
import {
  findSessionCodeClone,
  prepareSessionCode,
  reserveSharedBranchName,
} from './session-code';
import { createSessionGoalRunner } from './session-goals';
import {
  deleteBtwForkSessionFiles,
  deleteSessionIfEmptyDraft,
  sessionIndexCache,
} from './session-index-cache';
import { pageSessionList, sessionInstant } from './session-list-page';
import { SessionLoadCoordinator } from './session-load-coordinator';
import {
  openHistoryTranscript,
  readSessionMediaPaths,
  readSessionMessageBlocks,
  readSessionMessagesPage,
} from './session-messages-page';
import {
  relaySessionPresenceReport,
  SessionPresenceRateLimiter,
} from './session-presence';
import { SessionSender } from './session-send';
import {
  SessionImports,
  connectionPrincipal,
  isSamePrincipal,
} from './session-transfer';
import { unarchiveSessionWithRecovery } from './session-unarchive-recovery';
import {
  deleteSharedFolderEntry,
  getModifiedAtMs,
  listSharedFolder,
  refuseSharedFolderRequest,
  writeSharedFolderFile,
} from './shared-folder';
import { readTranscriptMedia } from './transcript-media';
import {
  WORKTREE_DELETION_ANSWER_WAIT_MS,
  WorktreeBranchTracker,
  WorktreeLaunchPhase,
  WorktreeLifecycleManager,
} from './worktree';
import { listProfiles, saveProfile, deleteProfile } from './worktree-profiles';

import type { AttentionProducer } from '../../attention/AttentionProducer';
import type {
  ActiveAutomationRun,
  AutomationPreSessionFailureReason,
} from '../../automations/types';
import type {
  DroidAgentHost,
  DroidAgentHostFactory,
  DroidAgentHostOptions,
} from '../../capabilities/droid/types';
import type { CheckInTimers } from '../../check-ins/CheckInTimers';
import type {
  DaemonSessionState,
  FetchedWorktreeBase,
  OriginPullOutcome,
  QueuedLaunchOperation,
  SessionCleanup,
  SessionLifetime,
  SessionRuntimeSettings,
} from '../../droid/types';
import type { CredentialScope } from '../../services/types';
import type { ChildIpcAttacher, DroidChildLaunchPreparer } from '../core/types';
import type {
  DaemonSharedSessionScope,
  DaemonUser,
  IAuthedDaemonConnection,
} from '../types';
import type { GitCommandOptions } from './droid/git/types';
import type {
  BaseResponse,
  ImportedSession,
  ImportedSessionCode,
  DroidRequestHandlerDeps,
  MissionSessionIndexEntry,
  PendingDaemonRequestResolver,
  PendingInitializeOperation,
  ProcessResult,
  ForwardedSessionClient,
  PullRequestRecordEntry,
  SessionCloseOptions,
  SessionCodeSource,
  SessionIndexEntry,
  SessionSummarySource,
} from './types';
import type {
  BranchPullRequestLookup,
  PrepareWorktreeProgressEvent,
  WorktreeSetupRunInfo,
} from './worktree';
import type { CloudSyncUpdateTitleRequest } from '@factory/common/api/prem';
import type { ProcessTransportSpawnOptions } from '@factory/droid-sdk';
import type { TrustedRuntimeSettingsSource } from '@factory/environment';
import type { MissionArtifactReadError } from '@factory/utils/mission';
import type { ZodError } from 'zod';

const TOOL_CONFIRMATION_OUTCOMES = new Set<string>(
  Object.values(ToolConfirmationOutcome)
);

type ConnectableDroidTransport = DroidAgentHost;

type PushedAvailableModels = NonNullable<
  DaemonLoadSessionResult['availableModels']
>;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ceiling for the git commands that talk to a remote. Well under the client's
 * 30s request timeout, so a slow remote surfaces as a reported failure rather
 * than as a request the caller gives up on and retries.
 */
const GIT_NETWORK_TIMEOUT_MS = 15_000;
/**
 * Ceiling for the session-start fetches from origin: the one behind a pull,
 * and the one that refreshes the base a new worktree is cut from. A busy
 * repository can need far longer than GIT_NETWORK_TIMEOUT_MS to bring down a
 * few days of commits. Clients wait longer for a first message that asks for
 * the pull (`ORIGIN_PULL_REQUEST_TIMEOUT` in the daemon SDK) and for a
 * worktree launch (`WORKTREE_INITIALIZE_SESSION_TIMEOUT_MS` in the frontend).
 */
const ORIGIN_PULL_FETCH_TIMEOUT_MS = 60_000;
/**
 * Deadline for the pull that applies what the fetch brought down. It checks
 * back with the remote but has nothing left to download; hooks and checkout
 * filters run inside it and may never finish.
 */
const ORIGIN_PULL_UPDATE_TIMEOUT_MS = 30_000;
/**
 * The ages at which an identical request joins a diff read in flight. Joining
 * is for a client that gave up at its 30s request timeout and asked again: a
 * fresh read would not beat one already that old, so its snapshot is the
 * better answer even if an edit has landed since. A younger read still has its
 * caller waiting and is not joined, so a second caller, such as another window
 * refreshing after an edit, gets a read that starts after its own request. The
 * margin under 30s absorbs transport delay. A read past the upper bound is
 * taken to be stuck, on a hung fsmonitor hook for one, and is no longer joined.
 */
const GIT_DIFF_READ_JOIN_AGE_MS = { min: 20_000, max: 5 * 60_000 };
/** Avoid another network fetch while a recently completed branch list is fresh. */
const ORIGIN_BRANCH_CACHE_TTL_MS = 30_000;
const ORIGIN_BRANCH_CACHE_MAX_ENTRIES = 50;
const SESSION_SUMMARY_MAX_BYTES = 64 * 1024;
/**
 * The most sessions one `daemon.list_available_sessions` page holds. Daemon
 * policy kept out of the wire schema, so raising it changes no client.
 */
const SESSION_LIST_MAX_LIMIT = 1_000;
/**
 * Cap on the git output quoted in an origin-pull failure. The text is stored
 * in the transcript and handed to the model, and a conflicted pull can list
 * every conflicting file.
 */
const ORIGIN_PULL_OUTPUT_LIMIT = 4_000;
/** Bounds for the sidebar's polled checkout metadata. */
const CHECKOUT_METADATA = {
  /** Checkouts whose branch and PR are read at once. */
  concurrency: 4,
  /** Matches the sidebar poll, so a later `git init` shows up on the next one. */
  unresolvedRootRetryMs: 30_000,
  remoteTtlMs: 5 * 60_000,
} as const;

/** The remote and branch a local branch tracks. */
interface GitBranchUpstream {
  remote: string;
  remoteBranch: string;
}

type RemoteBranchFetchStatus = 'fetched' | 'no_remote' | 'unreachable';

function isToolConfirmationOutcome(
  value: unknown
): value is ToolConfirmationOutcome {
  return typeof value === 'string' && TOOL_CONFIRMATION_OUTCOMES.has(value);
}

/**
 * The methods whose handlers are allowed to pick the JSON-RPC error code the
 * client sees, by setting `metadata.code` on the `MetaError` they throw.
 *
 * Kept to an allowlist rather than honouring any handler's `metadata.code`:
 * every other failure is classified centrally, so an internal fault cannot
 * reach a client wearing a code the client is expected to act on. A droid's
 * own answer travels as a `ForwardedDroidRpcError` instead. A
 * `SharedFolderRefusalError` carries its code from any method, such as a read
 * of a file missing from a workstream's shared folder, a
 * `TranscriptMediaRefusalError` from `get_transcript_media`, a
 * `RuntimeSettingsRefusalError` from every method that opens a session, and
 * a `PreloadToolIdsRefusalError` from `initialize_session`.
 */
const METHODS_WITH_DECLARED_ERROR_CODES = new Set<string>([
  DaemonDroidMethod.CREATE_CRON,
  DaemonDroidMethod.CREATE_SESSION_GOAL,
  DaemonDroidMethod.PUSH_CWD_FILE_TO_URL,
  DaemonDroidMethod.PULL_URL_TO_CWD_FILE,
  DaemonDroidMethod.ARCHIVE_SESSION,
  DaemonDroidMethod.UNARCHIVE_SESSION,
  DaemonDroidMethod.WRITE_WORKSPACE_FILE_CONTENT,
  DaemonDroidMethod.LIST_SHARED_FOLDER,
  DaemonDroidMethod.WRITE_SHARED_FOLDER_FILE,
  DaemonDroidMethod.DELETE_SHARED_FOLDER_ENTRY,
  DaemonDroidMethod.CLEANUP_WORKTREE,
  DaemonDroidMethod.INSPECT_WORKTREE_DELETION,
  DaemonDroidMethod.RENAME_SESSION,
  DaemonDroidMethod.OBSERVE_SESSION,
]);

function resolveJsonRpcErrorCode(value: unknown): JsonRpcErrorCode | undefined {
  return Object.values(JsonRpcErrorCode).find(
    (code): code is JsonRpcErrorCode =>
      typeof code === 'number' && code === value
  );
}

/**
 * Re-throws a coded `ProtocolError` from the droid as a
 * `ForwardedDroidRpcError` so callers receive the droid's own JSON-RPC code
 * and message instead of a generic daemon wrapper. A `ProtocolError` without
 * a numeric code means the daemon failed to reach the droid and stays a daemon
 * fault.
 */
function rethrowCodedDroidProtocolError(
  error: unknown,
  wrapperMessage: string,
  sessionId: string,
  options?: { includeData?: boolean }
): void {
  if (
    error instanceof ProtocolError &&
    typeof error.metadata?.code === 'number'
  ) {
    throw new ForwardedDroidRpcError(wrapperMessage, {
      code:
        resolveJsonRpcErrorCode(error.metadata.code) ??
        JsonRpcErrorCode.INTERNAL_ERROR,
      droidMessage:
        typeof error.metadata.message === 'string'
          ? error.metadata.message
          : error.message,
      sessionId,
      ...(options?.includeData ? { data: error.metadata.data } : {}),
    });
  }
}

function withoutJsonRpcErrorCodeMetadata(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!metadata) {
    return undefined;
  }
  const { code: _code, ...safeMetadata } = metadata;
  return safeMetadata;
}

/**
 * Map a human-interaction client surface (`factory.client.surface`) to the
 * corresponding SessionOrigin. Used to derive the session origin for sessions
 * spawned from a client that supplied `tracing.app` in its connection
 * metadata but did not set an explicit `sessionOriginHint`.
 */
const CLIENT_UI_SURFACE_TO_SESSION_ORIGIN: ReadonlyMap<string, SessionOrigin> =
  new Map<string, SessionOrigin>([
    [ClientUiSurface.Web, SessionOrigin.Web],
    [ClientUiSurface.Desktop, SessionOrigin.Desktop],
    [ClientUiSurface.CliTui, SessionOrigin.CliTui],
    [ClientUiSurface.CliExec, SessionOrigin.CliExec],
    [ClientUiSurface.CliAcp, SessionOrigin.CliAcp],
    [ClientUiSurface.Ios, SessionOrigin.Ios],
  ]);

/**
 * Grace period before a headless automation run session is torn down after the
 * agent first goes idle. Lets the agent resume work after a transient mid-run
 * idle (e.g. between tool batches) and finish writing VISUAL.html before we
 * close and publish the final visual.
 */
const AUTOMATION_IDLE_TEARDOWN_GRACE_MS = 15_000;

/**
 * Longest a session start waits for the host's login-shell environment. The
 * probe itself may run for 30 s, longer than the daemon SDK's default request
 * deadline, so a slow profile starts that session from the daemon environment
 * instead; later sessions pick up the login environment once it loads.
 */
const SESSION_LOGIN_SHELL_ENV_WAIT_MS = 5_000;
const FACTORY_ENV_PREFIX = 'FACTORY_';

/**
 * Cap on how long a headless run session may run while the host
 * is awake. Headless runs opt out of the registry's inactivity reaper, which
 * counts wall-clock time and is not sleep-aware: on a Mac that sleeps
 * mid-run it would fire the instant the machine wakes and kill the run. The
 * idle watcher owns their normal lifecycle; this cap is what still bounds a
 * worker that hangs forever. Time the host spends asleep does not count
 * against it, so a run that spanned an overnight sleep gets the rest of its
 * budget after the wake instead of being cut off at the wake.
 */
const HEADLESS_RUN_MAX_DURATION_MS = 6 * 60 * 60_000;

/**
 * Run detail for a `PromptRejected` turn that no ERROR notification preceded.
 * A `UserPromptSubmit` hook veto surfaces its own reason on an ERROR first,
 * so a bare rejection is the client's other producer: the prompt exceeded
 * the model's context window. Names that so the owner is not sent hunting
 * for a hook that does not exist.
 */
const PROMPT_REJECTED_WITHOUT_REASON_DETAIL =
  "The prompt was rejected before the agent started and no hook reported a reason; the prompt may exceed the model's context window.";

/**
 * Session-init timeout for headless automation dispatch. Cold CLI
 * starts on loaded or just-woken machines routinely exceed the default 60s
 * SESSION_INIT_TIMEOUT; when that fires the poller records a terminal
 * dispatch_exception and kills a child that would usually have completed
 * (observed init responses at 60-120s). 180s covers those cold starts with
 * margin while still bounding a truly hung child. Applies to every automation
 * run regardless of who starts it: the daemon's own poller, and the backend
 * dispatching a remote run through `initialize_session` (its 120s x 3 wait
 * from AUT-2255 is unreachable if the worker is killed here at 60s).
 * Interactive sessions keep the default: a user is watching and 60s is the
 * right UX bound there.
 */
const AUTOMATION_SESSION_INIT_TIMEOUT_MS = 180_000;

/**
 * Trigger sources the daemon itself starts headless runs for: the scheduler
 * (`scheduled`) and the backend's dispatch RPC (`manual` for a user-started
 * run, `automation` for a chain handoff). Webhook and Slack runs are
 * doc-sourced and never start through this path.
 */
type HeadlessAutomationRunTriggerSource = Extract<
  AutomationRunTriggerSource,
  'scheduled' | 'manual' | 'automation'
>;

/**
 * What a chain dispatch tells the run about the source run that started it:
 * the dispatcher's rendering of that run's outcome and output, to be fenced
 * after the automation's instructions as untrusted data, and the source
 * automation's display name for the intro line. Either may be absent (the
 * target's switch is off, or the dispatcher could not read the name).
 */
interface UpstreamRunContextInput {
  triggerContext?: string;
  sourceAutomationName?: string;
}

/** Article and adjective the run's system reminder uses for its trigger. */
const AUTOMATION_RUN_REMINDER_TRIGGER_PHRASE: Record<
  HeadlessAutomationRunTriggerSource,
  string
> = {
  scheduled: 'a scheduled',
  manual: 'an',
  automation: 'a chained',
};

/**
 * Tag field read as a string, or dropped when absent, empty, or not a string.
 * Fields are caught individually so one malformed value cannot take the
 * others down with it.
 */
const automationTagStringField = z.string().min(1).optional().catch(undefined);

/**
 * The fields the daemon reads back off a persisted `automation` session tag
 * (written by `startAutomationRunSession` for its own runs, and by app
 * clients for theirs). Non-strict: the tag also carries fields other
 * consumers own.
 */
const AutomationSessionTagMetadataSchema = z
  .object({
    automationUuid: automationTagStringField,
    triggerSource: automationTagStringField,
    sourceAutomationId: automationTagStringField,
    sourceRunId: automationTagStringField,
    reservationId: automationTagStringField,
  })
  .passthrough();

/**
 * Retry cadence for a cloud archive or title write that finds no session
 * record yet, and for a cloud restore the backend failed to take. Doubling
 * from the base, it outlasts the creating process's own create retries.
 */
const CLOUD_SYNC_RETRY_MAX_ATTEMPTS = 6;
const CLOUD_SYNC_RETRY_BASE_DELAY_MS = 500;
const MISSING_CLOUD_SESSION_STATUS_CODES = new Set<number>([
  HttpStatusCode.NotFound,
  HttpStatusCode.Gone,
]);

const FILE_TRANSFER_REQUEST_TIMEOUT_MS =
  FILE_TRANSFER_URL_EXPIRY_SECONDS * 1000;

const CHECKOUT_BLOCKED_BY_LOCAL_CHANGES_PATTERN =
  /(?:local changes|untracked working tree files)[\s\S]+would be (?:overwritten|removed)/i;

/** The settings the daemon adds to what the agent reports for a load. */
type DaemonLoadSettings = Pick<
  DaemonLoadSessionResult['settings'],
  'contentsCloudSync' | 'sharedFolderPath'
>;

/**
 * What a page load hands `client.loadSessionPage`: it queues the page for
 * delivery in its place among that client's notifications and returns the
 * page as the agent wrote it.
 */
type PageTaker = (
  client: DroidClient,
  settings: DaemonLoadSettings
) => (page: SessionPage) => SessionPage;

interface SessionLoadRecovery {
  failedClient?: DroidClient;
  state: ReturnType<DroidRegistry['getSessionState']>;
}

interface LoadSessionOptions {
  recovery?: SessionLoadRecovery;
  /**
   * The pending initialize this load runs on behalf of, which the load must
   * not wait for.
   */
  joiningInitialize?: PendingInitializeOperation;
  /** The lifetime a retry's load goes out in, if it goes out at all. */
  within?: SessionLifetime;
  /**
   * The tool lists of the initialize this load joins the session for, which
   * the session must not run wider than (`refuseWiderJoin`).
   */
  joinedToolLists?: Pick<
    DaemonInitializeSessionRequest['params'],
    'restrictToolIds' | 'enabledToolIds' | 'additionalToolIds'
  >;
  /**
   * Records how a `daemon.load_session` RPC obtained its worker. Omitted for
   * internal loads run on behalf of other RPCs.
   */
  onWorkerDisposition?: (worker: DaemonLoadSessionWorker) => void;
  /**
   * The `daemon.load_session_page` request this load answers. The agent then
   * publishes the result as a page in the session's notification stream, the
   * connection is handed it and admitted in its place in that stream
   * (`deliverPage`), and the reply to the request carries no session state.
   */
  pageRequestId?: string;
}

/** What a create or load tells the session's worker about the session's clients. */
interface ToldSessionClient {
  client: ForwardedSessionClient;
  /** All of it came from the file, which then has nothing new to save. */
  replayed: boolean;
}

interface CreateDroidClientForLoadSessionParams {
  /** The worker's load request. */
  load: LoadSessionParams;
  told: ToldSessionClient;
  /** What the loading connection declares for the session, if it declares. */
  declared: ClientCapabilities | undefined;
  skipPermissionsUnsafe?: boolean;
  inactivityTimeoutMs?: number;
  disableInactivityTimeout?: boolean;
  runtimeSettingsPath?: string;
  runtimeSettingsSource?: TrustedRuntimeSettingsSource;
  runtimeSettingsSha256?: string;
  context: IAuthedDaemonConnection;
  cwd?: string;
  onWorkerDisposition?: (worker: DaemonLoadSessionWorker) => void;
  requireOrgPolicy?: boolean;
  /** Set when the result leaves as a page; see `LoadSessionOptions`. */
  takePage?: PageTaker;
}

/**
 * The runtime settings file a request runs under: its admitted real path,
 * which is compared and recorded, the name it was selected by, and what the
 * lifetime's last accepted open ran that file as.
 */
interface SelectedRuntimeSettings {
  file: string;
  named: string;
  held?: SessionLifetime['runtimeSettings'];
}

interface RuntimeSettingsSpawnConfig {
  path?: string;
  source?: TrustedRuntimeSettingsSource;
  sha256?: string;
}

interface AgentLaunchRequest {
  cwd?: string;
  context: IAuthedDaemonConnection;
  sourceSessionId: string;
  runtimeSettings?: RuntimeSettingsSpawnConfig;
  skipPermissionsUnsafe?: boolean;
  extraEnv?: Record<string, string>;
  traceProcessConnect?: boolean;
  /** The open behind this launch requires the organization's policy of its worker. */
  requireOrgPolicy?: boolean;
}

interface StructuredOutputFormatFields {
  structuredOutputFormat?: OutputFormat | null;
}

/**
 * The worktree a new session runs in, if any. The optional fields are set
 * only when this launch created the checkout.
 */
interface SessionWorktree {
  /** Where the session's droid process starts. */
  cwd: string;
  worktreeInfo: WorktreeSessionInfo | undefined;
  lifecycle: WorktreeLifecycle | undefined;
  /**
   * Claim on a checkout this launch created, released once the worker holds
   * the checkout itself or the launch has failed.
   */
  reservation?: CheckoutHold;
  /** What the setup profile ran, reported in the first turn's transcript. */
  setup?: WorktreeSetupRunInfo;
  /** The profile whose setup script ran, so a failed launch can clean up. */
  setupProfile?: WorktreeSetupProfileFile;
  /** The base branch as fetched from origin before the checkout was cut. */
  baseOriginPull?: FetchedWorktreeBase;
  /** The checkout the worktree was cut from, when it is not the request's cwd. */
  sourceCwd?: string;
  /** The existing branch's pull from origin after checkout. */
  originPullOutcome?: OriginPullOutcome;
}

function resolveStructuredOutputFormat(
  requested: StructuredOutputFormatFields,
  current: OutputFormat | null
): OutputFormat | null {
  return requested.structuredOutputFormat === undefined
    ? current
    : requested.structuredOutputFormat;
}

function structuredOutputFormatChanged(
  requested: StructuredOutputFormatFields,
  current: OutputFormat | null
): boolean {
  return !isDeepStrictEqual(
    resolveStructuredOutputFormat(requested, current),
    current
  );
}

function structuredOutputFormatRpcFields(
  outputFormat: OutputFormat | null
): StructuredOutputFormatFields {
  return outputFormat ? { structuredOutputFormat: outputFormat } : {};
}

/**
 * Who a workspace file request serves. A shared-session member's file paths
 * stay inside the session cwd, while the account may name any absolute path.
 */
interface WorkspaceAccessScope {
  isSharedSessionMember: boolean;
  /** A member held to reading the session; see `isSharedSessionViewer`. */
  isSharedSessionViewer: boolean;
}

function getWorkspaceAccessScope(
  sharedSession: DaemonSharedSessionScope | undefined
): WorkspaceAccessScope {
  return {
    isSharedSessionMember: sharedSession !== undefined,
    isSharedSessionViewer:
      sharedSession !== undefined && isSharedSessionViewer(sharedSession),
  };
}

function getMissionsDir(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'missions');
}

function sanitizeDirName(name: string): string {
  const sanitized = path.basename(name);
  if (!sanitized || sanitized === '.' || sanitized === '..') {
    throw new MetaError('Invalid directory name', { name });
  }
  return sanitized;
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * A scaffold rebuild failure as telemetry may carry it: the error's name,
 * a filesystem error's code, and a MetaError's message, which is fixed text
 * by contract (its variable parts live in its metadata). Any other message,
 * and every stack, is left out, since they name paths on this machine.
 */
function classifyRebuildFailure(error: unknown): {
  errorName: string;
  errorMessage?: string;
  errnoCode?: string;
} {
  const code = getErrorCode(error);
  return {
    errorName: getErrorName(error),
    ...(error instanceof MetaError ? { errorMessage: error.message } : {}),
    ...(code === undefined ? {} : { errnoCode: code }),
  };
}

function logMissionArtifactReadError(error: MissionArtifactReadError): void {
  logWarn('[Daemon] Failed to read mission artifact metadata', {
    errorName: getErrorName(error.error),
    type: error.operation,
    ...(error.fileName ? { name: error.fileName } : {}),
  });
}

/**
 * Validates that an automation path is safely contained within the expected
 * automations directories (user-level or project-level). Prevents path
 * traversal attacks where a crafted automationId could escape the sandbox.
 *
 * Note: Snyk flags downstream filesystem operations as path traversal because
 * it traces taint from request.params through automation discovery to
 * automation.path. This is a false positive: automation.path comes from
 * discoverAllAutomations() which reads from the local filesystem, and the
 * daemon runs locally with authenticated WebSocket connections only.
 */
function validateAutomationPath(
  automationPath: string,
  basePath: string
): void {
  const resolved = path.resolve(automationPath);
  const projectAutomationsDir = path.resolve(
    basePath,
    '.factory',
    'automations'
  );
  const userAutomationsDir = path.resolve(
    getFactoryHome(),
    getFactoryDirName(),
    'automations'
  );

  const isWithinProject = resolved.startsWith(projectAutomationsDir + path.sep);
  const isWithinUser = resolved.startsWith(userAutomationsDir + path.sep);

  if (!isWithinProject && !isWithinUser) {
    throw new MetaError('Automation path is outside the allowed directory', {
      path: resolved,
    });
  }
}

function parseSettingsLevel(scope: string): SettingsLevel {
  const values = Object.values(SettingsLevel);
  const match = values.find((v) => v === scope);
  if (!match) {
    throw new MetaError('Invalid settings level', { value: scope });
  }
  return match;
}

function redactUrl(url: string): string {
  return redactGitUrl(url, () =>
    logWarn(
      '[Daemon] redactUrl could not parse the URL, falling back to regex scrub'
    )
  );
}

/**
 * A git remote as a response may carry it. Git reports a remote with its
 * `url.<base>.insteadOf` rewrites applied, and a computer's managed SCM setup
 * rewrites a token into the URL that way, so the raw value stays inside the
 * daemon for its own git and provider calls.
 */
function redactRemoteUrl(remoteUrl: string | null): string | null {
  return remoteUrl === null ? null : redactUrl(remoteUrl);
}

/**
 * Produce a redacted representation of a MarketplaceSource suitable for
 * sending over the RPC boundary. Omits filesystem paths for local sources
 * (which can leak user home directories) and strips credential userinfo from
 * URL-bearing sources. Unknown/malformed sources collapse to `{ source: 'local' }`.
 */
function redactMarketplaceSource(
  source: MarketplaceSource
): DaemonListMarketplacesResult['marketplaces'][number]['source'] {
  switch (source.source) {
    case 'github':
      return { source: 'github', repo: source.repo };
    case 'url':
      return { source: 'url', url: redactUrl(source.url) };
    case 'local':
      return { source: 'local' };
    case 'git-subdir':
      return {
        source: 'git-subdir',
        url: redactUrl(source.url),
        path: source.path,
      };
    default:
      return { source: 'local' };
  }
}

function escapeHtmlForAutomationVisual(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildAutomationVisualScaffold(automationName: string): string {
  const escapedName = escapeHtmlForAutomationVisual(automationName);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapedName} - Visual Output</title>
  <script>
    (function () {
      function applyTheme(t) {
        if (t === 'light' || t === 'dark') {
          document.documentElement.setAttribute('data-theme', t);
        }
      }
      try {
        var m = (location.hash || '').match(/theme=(light|dark)/);
        if (m) applyTheme(m[1]);
      } catch (e) {}
      window.addEventListener('message', function (event) {
        var data = event && event.data;
        if (data && data.type === 'factory:set-theme') applyTheme(data.theme);
      });
    })();
  </script>
  <style>
    :root {
      color-scheme: dark;
      --page-bg: #000000;
      --surface-1: #161413;
      --surface: #161413;
      --surface-3: #161413;
      --surface-4: #342f2d;
      --surface-5: #4d4d4d;
      --border-1: #342f2d;
      --border: #342f2d;
      --border-2: #4d4d4d;
      --text-default: #ffffff;
      --text: #ffffff;
      --text-muted: #9b8e87;
      --text-footer: #948781;
      --mica-accent: #EE6018;
      --accent: #EE6018;
      --jade-1: rgba(111, 171, 120, 0.15);
      --jade-text: #6FAB78;
      --ruby-1: rgba(217, 54, 62, 0.15);
      --ruby-text: #D9363E;
      --topaz-1: rgba(240, 163, 48, 0.15);
      --topaz-text: #F0A330;
      --font-sans: 'Geist', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      --font-mono: 'Geist Mono', 'SF Mono', Monaco, Consolas, monospace;
    }
    @media (prefers-color-scheme: light) {
      :root:not([data-theme="dark"]) {
        color-scheme: light;
        --page-bg: #F2F0F0;
        --surface-1: #FFFFFF;
        --surface: #FFFFFF;
        --surface-3: #E4E2E1;
        --surface-4: #CBC5C2;
        --surface-5: #B8B3B0;
        --border-1: #CBC5C2;
        --border: #CBC5C2;
        --border-2: #B8B3B0;
        --text-default: #161413;
        --text: #161413;
        --text-muted: #666666;
        --text-footer: #555555;
        --mica-accent: #EE6018;
        --jade-1: rgba(63, 107, 71, 0.12);
        --jade-text: #3F6B47;
        --ruby-1: rgba(176, 38, 44, 0.12);
        --ruby-text: #B0262C;
        --topaz-1: rgba(140, 90, 20, 0.12);
        --topaz-text: #8C5A14;
      }
    }
    :root[data-theme="light"] {
      color-scheme: light;
      --page-bg: #F2F0F0;
      --surface-1: #FFFFFF;
      --surface: #FFFFFF;
      --surface-3: #E4E2E1;
      --surface-4: #CBC5C2;
      --surface-5: #B8B3B0;
      --border-1: #CBC5C2;
      --border: #CBC5C2;
      --border-2: #B8B3B0;
      --text-default: #161413;
      --text: #161413;
      --text-muted: #666666;
      --text-footer: #555555;
      --mica-accent: #EE6018;
      --jade-1: rgba(63, 107, 71, 0.12);
      --jade-text: #3F6B47;
      --ruby-1: rgba(176, 38, 44, 0.12);
      --ruby-text: #B0262C;
      --topaz-1: rgba(140, 90, 20, 0.12);
      --topaz-text: #8C5A14;
    }
    :root[data-theme="dark"] {
      color-scheme: dark;
      --page-bg: #000000;
      --surface-1: #161413;
      --surface: #161413;
      --surface-3: #161413;
      --surface-4: #342f2d;
      --surface-5: #4d4d4d;
      --border-1: #342f2d;
      --border: #342f2d;
      --border-2: #4d4d4d;
      --text-default: #ffffff;
      --text: #ffffff;
      --text-muted: #9b8e87;
      --text-footer: #948781;
      --mica-accent: #EE6018;
      --jade-1: rgba(111, 171, 120, 0.15);
      --jade-text: #6FAB78;
      --ruby-1: rgba(217, 54, 62, 0.15);
      --ruby-text: #D9363E;
      --topaz-1: rgba(240, 163, 48, 0.15);
      --topaz-text: #F0A330;
    }
    * {
      box-sizing: border-box;
    }
    body {
      background: var(--page-bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 20px;
      font-weight: 300;
      letter-spacing: -0.01em;
      line-height: 1.5;
      margin: 0;
      min-height: 100vh;
      padding: 24px;
    }
    main {
      margin: 0 auto;
      max-width: 960px;
      padding-top: 32px;
      width: 100%;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 4px;
      max-width: 520px;
      padding: 16px;
    }
    .eyebrow {
      color: var(--text-muted);
      font-family: var(--font-mono);
      font-size: 14px;
      font-weight: 400;
      letter-spacing: 0.05em;
      margin-bottom: 8px;
      text-transform: uppercase;
    }
    h1 {
      font-size: 28px;
      font-weight: 300;
      letter-spacing: -0.01em;
      margin: 0 0 8px;
    }
    p {
      color: var(--text-muted);
      font-size: 14px;
      margin: 0;
    }
  </style>
</head>
<body data-factory-visual-scaffold="true">
  <main>
    <section class="card">
      <div class="eyebrow">Visual scaffold ready</div>
      <h1>${escapedName}</h1>
      <p>This starter visual exists so the automation always has a dashboard file. The automation can replace it with the task-specific layout that best fits each run.</p>
    </section>
  </main>
</body>
</html>`;
}

function resolveCreateAutomationPath(
  slug: string,
  automationId?: string
): string {
  // Resolve from the machine's real factory home (FACTORY_HOME_OVERRIDE ||
  // homedir), never the request cwd. The frontend sends the machine home as the
  // session cwd, but it can arrive empty (resolving to `/`) when machine info is
  // not yet available, which would place the automation under the filesystem
  // root (`/.factory/automations/...`) and fail with EROFS on a read-only root.
  // The daemon runs on the machine that hosts the automation, so its factory
  // home is the authoritative base and matches where automation discovery looks
  // for user-level automations.
  const automationsPath = path.resolve(
    getFactoryHome(),
    getFactoryDirName(),
    'automations'
  );
  const automationPath = path.resolve(
    automationsPath,
    buildAutomationSlug(slug, automationId)
  );
  if (!automationPath.startsWith(`${automationsPath}${path.sep}`)) {
    throw new MetaError(
      'Security violation: Attempted automation scaffold outside automations directory'
    );
  }
  return automationPath;
}

/**
 * Resolve the per-automation directory for a *create* (setup) session, or
 * `undefined` when the session is not an identified automation-create session.
 * Shared by the pre-spawn cwd redirect and the post-spawn visual scaffold so
 * both agree on a single path.
 */
function resolveCreateAutomationCwd(
  tags: DaemonInitializeSessionRequest['params']['tags']
): string | undefined {
  const createTag = tags?.find(
    (tag) =>
      tag.name === 'automation' &&
      String(tag.metadata?.type ?? '') === 'create' &&
      tag.metadata?.automationId !== undefined
  );
  if (!createTag) {
    return undefined;
  }
  return resolveCreateAutomationPath(
    createTag.metadata?.automationSlug
      ? String(createTag.metadata.automationSlug)
      : createTag.metadata?.automationName
        ? String(createTag.metadata.automationName)
        : 'Automation',
    String(createTag.metadata?.automationId)
  );
}

/**
 * A remote automation run the backend starts through `initialize_session`.
 * Scheduled, manual, webhook, and chained runs arrive with an `Automation`
 * session source; a Slack, Teams, Jira, or Google Chat auto-run keeps its
 * surface as the source and is recognizable only by its `automation` run
 * tag. Both take the backend's AUT-2255 recovery budget, so both need the
 * matching init budget (`AUTOMATION_SESSION_INIT_TIMEOUT_MS`) here.
 */
function isBackendDispatchedAutomationRun(
  params: DaemonInitializeSessionRequest['params']
): boolean {
  return (
    params.sessionSource?.platform === SessionPlatform.Automation ||
    isAutomationRunSession(params.tags)
  );
}

/**
 * The runner upgrades a bare `mission-v2` tag into the orchestrator identity
 * at init. The live registry must publish that shape, as a reload does from the
 * settings file, while every other tag keeps its daemon-canonicalized form:
 * runner-reported tags never establish lineage.
 */
function withRunnerMissionV2Tag(
  canonicalTags: DaemonInitializeSessionRequest['params']['tags'],
  runnerTags: DaemonInitializeSessionRequest['params']['tags']
): DaemonInitializeSessionRequest['params']['tags'] {
  const runnerMissionTag = runnerTags?.find(
    (tag) => tag.name === MISSION_V2_SESSION_TAG
  );
  if (
    !runnerMissionTag ||
    !canonicalTags?.some((tag) => tag.name === MISSION_V2_SESSION_TAG)
  ) {
    return canonicalTags;
  }
  return canonicalTags.map((tag) =>
    tag.name === MISSION_V2_SESSION_TAG ? runnerMissionTag : tag
  );
}

/**
 * Client-provided tags cannot establish session lineage. Replace every
 * subagent tag with metadata derived from child IPC, a daemon-verified parent
 * listener, or a trusted same-process connection owned by the parent worker.
 * The tag's root turn id is a usage analytics hint rather than lineage, so an
 * id-shaped one is kept beside a caller the tag established.
 */
function canonicalizeInitializeSessionLineage({
  tags,
  sourceSessionId,
  sessionId,
  isTrustedInitializerForSession,
  explicitCallingMetadata,
}: {
  tags: DaemonInitializeSessionRequest['params']['tags'];
  sourceSessionId: string | undefined;
  sessionId: string;
  isTrustedInitializerForSession: (requestedSessionId: string) => boolean;
  explicitCallingMetadata:
    | {
        callingSessionId: string;
        callingToolUseId: string;
      }
    | undefined;
}): {
  tags: DaemonInitializeSessionRequest['params']['tags'];
  lineage?:
    | {
        source: 'tag';
        callingSessionId: string;
        callingToolUseId: string;
      }
    | {
        source: 'explicit';
        callingSessionId: string;
        callingToolUseId: string;
      };
} {
  const {
    callingSessionId: requestedCallingSessionId,
    callingToolUseId: requestedCallingToolUseId,
  } = getSubagentCallingMetadata(tags);
  const tagCallingSessionId =
    typeof requestedCallingSessionId === 'string' &&
    requestedCallingSessionId !== sessionId &&
    (sourceSessionId
      ? requestedCallingSessionId === sourceSessionId
      : isTrustedInitializerForSession(requestedCallingSessionId))
      ? requestedCallingSessionId
      : undefined;
  const tagCallingToolUseId =
    tagCallingSessionId &&
    typeof requestedCallingToolUseId === 'string' &&
    requestedCallingToolUseId.length > 0
      ? requestedCallingToolUseId
      : undefined;
  const tagLineage =
    tagCallingSessionId && tagCallingToolUseId
      ? {
          source: 'tag' as const,
          callingSessionId: tagCallingSessionId,
          callingToolUseId: tagCallingToolUseId,
        }
      : undefined;
  const explicitLineage =
    explicitCallingMetadata &&
    explicitCallingMetadata.callingSessionId !== sessionId
      ? {
          source: 'explicit' as const,
          ...explicitCallingMetadata,
        }
      : undefined;
  const lineage = tagLineage ?? explicitLineage;
  const nonLineageTags = tags?.filter(
    (tag) => tag.name !== SESSION_TAG_SUBAGENT
  );
  const rootTurnId = UsageTurnIdSchema.safeParse(
    tags?.find((tag) => tag.name === SESSION_TAG_SUBAGENT)?.metadata?.rootTurnId
  ).data;

  const canonicalTags = tagLineage
    ? [
        ...(nonLineageTags ?? []),
        {
          name: SESSION_TAG_SUBAGENT,
          metadata: {
            callingSessionId: tagLineage.callingSessionId,
            callingToolUseId: tagLineage.callingToolUseId,
            ...(rootTurnId && { rootTurnId }),
          },
        },
      ]
    : nonLineageTags && nonLineageTags.length > 0
      ? nonLineageTags
      : undefined;

  if (!lineage) {
    return { tags: canonicalTags };
  }

  return {
    tags: canonicalTags,
    lineage,
  };
}

function isUserAutomationCwd(cwd: string): boolean {
  const resolved = path.resolve(cwd);
  const userAutomationsDir = path.resolve(
    getFactoryHome(),
    getFactoryDirName(),
    'automations'
  );
  return resolved.startsWith(`${userAutomationsDir}${path.sep}`);
}

/**
 * The path of the automation's visual file. A filesystem root fails the
 * containment test and is refused: it is not an automation directory.
 */
function resolveAutomationVisualPath(automationPath: string): string {
  const resolvedAutomationPath = path.resolve(automationPath);
  const visualPath = path.resolve(
    resolvedAutomationPath,
    AUTOMATION_VISUAL_FILE
  );
  if (!visualPath.startsWith(`${resolvedAutomationPath}${path.sep}`)) {
    throw new MetaError(
      'Security violation: Attempted visual write outside automation directory'
    );
  }
  return visualPath;
}

async function ensureAutomationVisualFile(
  automationPath: string,
  automationName: string
): Promise<void> {
  const visualPath = resolveAutomationVisualPath(automationPath);

  try {
    await fs.promises.mkdir(path.dirname(visualPath), { recursive: true });
    await fs.promises.writeFile(
      visualPath,
      buildAutomationVisualScaffold(automationName),
      {
        encoding: 'utf-8',
        flag: 'wx',
      }
    );
    logInfo('[Daemon] Automation created missing VISUAL.html scaffold', {
      value: automationPath,
    });
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
    if (code === 'EEXIST') {
      return;
    }
    logWarn('[Daemon] Automation failed to create VISUAL.html scaffold', {
      cause: error,
    });
  }
}

type AgentNotice = NonNullable<QueuedLaunchOperation['agentNotice']>;

/**
 * What the agent is told about a failed session-start pull. The user sees
 * the failed Execute result; the agent does not, so the failure is restated
 * rather than left to be discovered mid-task.
 */
export function originPullFailureNotice(failure: string): AgentNotice {
  return {
    instruction:
      'This session was started with "pull from origin" enabled, but the pull failed. The user cannot see this notice. If you do not need to make code changes immediately, or the failed pull does not affect your immediate work, ignore the pull error and continue with their request. Otherwise, after you acknowledge their request, tell them the pull failed, what git reported, and ask them if they would like you to fix the pull failure first. Do not attempt any repair until they answer. If they say yes, fix it before proceeding. If they say no, continue with their request.',
    detail: failure,
  };
}

/** The text of the LLM-only message that hands the agent a notice. */
export function formatAgentNotice(notice: AgentNotice): string {
  return [
    SYSTEM_REMINDER_START,
    notice.instruction,
    // The detail quotes values the notice's author controls (a remote's
    // operator, a setup script, a branch name); a reminder tag in one would
    // close this notice and leave whatever follows looking like trusted
    // instructions.
    escapeSystemTags(notice.detail),
    SYSTEM_REMINDER_END,
  ].join('\n');
}

/** The tool lists a join is judged against; a list left out is not known. */
type JoinedSessionToolLists = Pick<
  SessionSettings,
  'restrictToolIds' | 'enabledToolIds'
>;

export class DroidRequestHandler extends BaseRequestHandler {
  private droidRegistry: DroidRegistry;

  private readonly sessionPresenceRateLimiter =
    new SessionPresenceRateLimiter();

  private droidExecPath?: string;

  private readonly pendingDaemonRequests: PendingDaemonRequestStore;

  /** Global Inbox attention producer; absent only in handler unit tests. */
  private readonly attentionProducer: AttentionProducer | undefined;

  /** Workstream check-in timers; absent only in handler unit tests. */
  private readonly checkInTimers: CheckInTimers | undefined;

  /** Owning machine id for this daemon (LOCAL_MACHINE_ID or the computer id). */
  private readonly machineId: string;

  /**
   * Origin branch names are daemon process state, not persisted repository
   * state. Listing local branches can therefore return immediately while one
   * shared background fetch per repository refreshes this cache.
   */
  private readonly originBranchCache = new BoundedExpiringMap<{
    branches: string[];
    refreshedAt: number;
  }>(ORIGIN_BRANCH_CACHE_MAX_ENTRIES);

  private readonly originBranchFetches = new Map<string, Promise<void>>();

  private readonly forwardedSessionClients = new ForwardedSessionClients(
    getFactoryHomeOperationalPath('state', FORWARDED_SESSION_ORIGINS_FILE_NAME)
  );

  private readonly sessionLoads = new SessionLoadCoordinator({
    assertSessionNotArchived: (sessionId) =>
      DroidRequestHandler.assertSessionNotArchived(sessionId),
    getDroidClient: (sessionId) => this.droidRegistry.getDroidClient(sessionId),
    addConnectionToSession: (sessionId, connection) =>
      this.droidRegistry.addConnectionToSession(sessionId, connection),
    forwardedOrigin: (sessionId) =>
      this.forwardedSessionClients.recall(sessionId).sessionOriginHint,
    sessionLifetime: (sessionId) =>
      this.droidRegistry.sessionLifetime(sessionId),
    withSessionLifetime: (sessionId, work) =>
      this.droidRegistry.withSessionLifetime(sessionId, work),
  });

  /**
   * Tail of each session's queue of daemon-owned cloud syncs. Archive,
   * restore and title syncs await auth and host lookups before posting, so
   * without a queue a sync that started first can reach the backend last.
   */
  private readonly cloudSessionSyncs = new Map<string, Promise<void>>();

  /**
   * The latest admission of each session's requests. A request is admitted
   * (its handler starts, or it joins its lane) once its access check has
   * passed or failed and every earlier request for its session was admitted,
   * so a check that answers late cannot let a later request overtake it.
   * Admission never waits for a handler to finish. `abandon` fails the
   * request's access check if it has not settled yet.
   */
  private readonly sessionAdmissions = new Map<
    string,
    { admitted: Promise<void>; abandon: () => void }
  >();

  /**
   * Lanes that hold a session's request until its handler finishes, for
   * handlers that await before they write: admission orders when requests are
   * admitted, not when their handlers write. The lanes are separate so an
   * archive waiting on its index invalidation never holds a settings update.
   */
  private readonly sessionRequestLanes = {
    // Mission Access is checked before the update reaches the worker.
    settings: new Map<string, Promise<void>>(),
    // An archive holds its lane through the session index invalidation it
    // awaits before it broadcasts: a restore let in sooner would broadcast
    // first, and clients would end on the stale archive broadcast.
    archive: new Map<string, Promise<void>>(),
    // The registry cwd and its broadcast wait for the worker's answer, and
    // the worker finishes concurrent cwd changes in either order.
    cwd: new Map<string, Promise<void>>(),
    // A rename holds its lane across sharing-violation retries and index
    // invalidation so an earlier rename retrying after a reader closes cannot
    // overwrite a later rename's title or broadcast last.
    rename: new Map<string, Promise<void>>(),
  };

  private readonly sessionCodeSource: SessionCodeSource = {
    resolveCwd: (sessionId) => this.resolveSessionCwdWithoutLoading(sessionId),
    // Another process on this machine, such as an SSH TUI's daemon, may be
    // running a turn this daemon's registry knows nothing about.
    isIdle: (sessionId) =>
      this.isSessionIdle(sessionId) &&
      !this.droidRegistry.isSessionHostedElsewhere(sessionId),
  };

  /** Pieces of sessions other daemons are copying onto this machine. */
  private readonly sessionImports = new SessionImports();

  /** Copies of this machine's sessions sent to other daemons. */
  private readonly sessionSender: SessionSender;

  private isDevelopment: boolean;

  private readonly machineType: MachineType;

  private apiBaseUrl: string;

  private deploymentEnv: string;

  private runtimeAuthConfig: RuntimeAuthConfig;

  private automationSyncService: AutomationSyncService;

  private cronRegistry: CronRegistry;

  private cronRuntime: CronRuntime;

  private cronPromptRunner: SessionCronPromptRunner;

  private readonly sessionGoals: ReturnType<typeof createSessionGoalRunner>;

  private readonly interruptsInFlight = new Map<
    string,
    Promise<DaemonInterruptSessionResult>
  >();

  private readonly unsubscribeActiveListenerLifecycle: () => void;

  /**
   * Cancels the pending run-duration cap of each headless run
   * session, keyed by session id. Settled on SessionClosed so a run that
   * ends by any other path (idle teardown, user close, crash, daemon
   * shutdown) never trips its cap later.
   */
  private readonly headlessRunDurationCaps = new Map<string, () => void>();

  /**
   * Headless automation dispatches whose run session is not yet registered
   * with the sync service, keyed by dispatch id: the session id a new-session
   * run will initialize, or the run id of a shared-session run being
   * delivered into its target session. Valued by the automation's directory
   * slug and the session the run lands in. Registration is the earliest point
   * a run appears in the sync service's active runs, and session
   * initialization can take minutes on a cold host, so the scheduler's
   * concurrency cap counts these too.
   */
  private readonly pendingAutomationDispatches = new Map<
    string,
    { automationId: string; sessionId: string }
  >();

  private readonly sharedSessionDelivery = new SharedSessionDelivery({
    recordRun: (run) => this.automationSyncService.recordSharedSessionRun(run),
    isAirgapped: () => this.runtimeAuthConfig.airgapEnabled,
  });

  private readonly attachChildIpc?: ChildIpcAttacher;

  private readonly prepareDroidChildLaunch?: DroidChildLaunchPreparer;

  private readonly agentHostFactory: DroidAgentHostFactory;

  private readonly getConnectionHandler: DroidRequestHandlerDeps['getConnectionHandler'];

  private readonly listSubagentSessionIds: DroidRequestHandlerDeps['listSubagentSessionIds'];

  private readonly resolveRipgrepPath: () => Promise<string>;

  private readonly loginShellEnv: Promise<Record<string, string>> | undefined;

  private readonly getChildEnvironment?: (
    inherited?: Readonly<Record<string, string>>
  ) => Record<string, string>;

  /** Owns worktree creation holds, auto-delete, teardown and maintenance. */
  private readonly worktrees: WorktreeLifecycleManager;

  /** Owns the branch of each persistent checkout, and reporting changes to it. */
  private readonly worktreeBranches: WorktreeBranchTracker;

  /** Running session searches by connection and request id, for cancellation. */
  private readonly sessionSearches = new Map<string, AbortController>();

  constructor(deps: DroidRequestHandlerDeps) {
    super();
    this.droidRegistry = deps.registry;
    this.worktreeBranches = new WorktreeBranchTracker({
      broadcast: (params) =>
        this.droidRegistry.broadcastWorktreeBranchChanged(params),
    });
    this.machineId = deps.env.machineId;
    this.machineType = deps.env.machineType;
    this.droidExecPath = deps.env.droidExecPath;
    this.isDevelopment = deps.env.isDevelopment;
    this.apiBaseUrl = deps.env.apiBaseUrl;
    this.deploymentEnv = deps.env.deploymentEnv;
    this.runtimeAuthConfig = deps.env.runtimeAuthConfig;
    this.automationSyncService = deps.automationSyncService;
    this.cronRegistry = deps.cronRegistry;
    this.cronRuntime = deps.cronRuntime;
    this.cronPromptRunner = deps.cronPromptRunner;
    this.sessionGoals = createSessionGoalRunner({
      getWorker: (sessionId) => this.droidRegistry.getDroidClient(sessionId),
      hasPendingLoad: (sessionId) => this.isSessionLoadPending(sessionId),
      isHostedElsewhere: (sessionId) =>
        this.droidRegistry.isSessionHostedElsewhere(sessionId),
      isArchived: (sessionId) =>
        DroidRequestHandler.isSessionArchived(sessionId),
      onChange: ({ sessionId, reason, goalId }) => {
        this.droidRegistry.broadcastCronStateChanged(
          {
            reason,
            cronIds: [goalId],
            sessionId,
          },
          (connection) =>
            connection.sourceSessionId === undefined ||
            connection.sourceSessionId === sessionId
        );
      },
    });
    this.attachChildIpc = deps.attachChildIpc;
    this.prepareDroidChildLaunch = deps.prepareDroidChildLaunch;
    this.agentHostFactory =
      deps.agentHostFactory ??
      ((options) => {
        const host = options.createProcessHost();
        const connectHost = options.connectProcessHost;
        if (!connectHost) {
          return host;
        }
        return {
          get isConnected() {
            return host.isConnected;
          },
          connect: () => connectHost(host),
          send: (message) => host.send(message),
          onMessage: (handler) => host.onMessage(handler),
          onError: (handler) => host.onError(handler),
          close: () => host.close(),
          getManagedProcess: () => host.getManagedProcess?.() ?? null,
        };
      });
    this.getConnectionHandler = deps.getConnectionHandler;
    this.listSubagentSessionIds = deps.listSubagentSessionIds;
    this.sessionSender = new SessionSender({
      codeSource: this.sessionCodeSource,
      getApiClient,
      connectPeer: deps.connectSharedSessionPeer,
      broadcast: (message) =>
        this.getConnectionHandler?.().broadcastToAuthenticatedConnections(
          message
        ),
    });
    this.resolveRipgrepPath = deps.env.resolveRipgrepPath;
    this.loginShellEnv = deps.env.loginShellEnv;
    this.getChildEnvironment = deps.env.getChildEnvironment;
    this.pendingDaemonRequests = deps.pendingRequests;
    this.attentionProducer = deps.attentionProducer;
    this.checkInTimers = deps.checkInTimers;

    this.worktrees = new WorktreeLifecycleManager({
      registry: this.droidRegistry,
      getSessionSettingsPath: (sessionId) =>
        DroidRequestHandler.getSessionSettingsPath(sessionId) ?? undefined,
      mutateSessionSettings: (settingsPath, mutator) => {
        DroidRequestHandler.mutateSessionSettings(settingsPath, mutator);
      },
      archiveSession: (sessionId) => this.archiveSession(sessionId),
      closeSession: (sessionId) => this.closeSession(sessionId),
      buildProfileEnv: (context) =>
        this.buildSpawnEnv(context.user, undefined, context.caller),
      buildNonInteractiveGitEnv: (cwd) =>
        GitProcess.buildNonInteractiveGitEnv(cwd),
      resolveLoginPath: async () => (await deps.env.loginShellEnv)?.PATH,
      lookUpBranchPullRequest: ({ cwd, branch, remote }) =>
        DroidRequestHandler.lookUpWorktreeBranchPullRequest(
          cwd,
          branch,
          remote,
          {
            includeHeadSha: true,
            resolveEnvironment: () => this.getScmLaunchEnvironment(),
          }
        ),
      lookUpPinnedSessionIds: (organizationId) =>
        DroidRequestHandler.lookUpPinnedSessionIds(organizationId),
      onWorktreeRemoved: (checkoutPath) => {
        this.worktreeBranches.forget(checkoutPath);
        this.droidRegistry.broadcastWorktreeRemoved({ checkoutPath });
      },
    });

    this.unsubscribeActiveListenerLifecycle =
      this.droidRegistry.subscribeToActiveListenerLifecycle((event) => {
        if (event.type === ActiveListenerLifecycleEventType.SessionClosed) {
          // Fires on every unregister path (explicit close, inactivity
          // timeout, process crash, registry shutdown): the session's cron
          // jobs are unregistered here rather than at individual call sites.
          this.cronPromptRunner.forgetSession(event.sessionId);
          this.sessionGoals.endIfUnhosted(event.sessionId);
          this.cronRuntime.sync();
          this.headlessRunDurationCaps.get(event.sessionId)?.();
          this.headlessRunDurationCaps.delete(event.sessionId);
          return;
        }
        if (event.type !== ActiveListenerLifecycleEventType.Connected) {
          return;
        }

        // A registration connects its listener before it commits the worker,
        // so the dispatch waits for that worker, and a connection attached to
        // a hosted session waits for its host the same way. By then the
        // listener may have disconnected, or lost sight of the session under
        // the tags registration records; a send to it would be lost or would
        // spend a retry attempt of every prompt it carries.
        const worker =
          event.registering ??
          this.droidRegistry.getDroidClient(event.sessionId);
        this.droidRegistry.afterRegistration(worker, () => {
          if (
            this.droidRegistry
              .getListenersForSession(event.sessionId)
              .includes(event.listener)
          ) {
            this.dispatchPendingRequestsForListener(
              event.sessionId,
              event.listener,
              event.paged
            );
          }
        });
      });
  }

  shutdown(): void {
    this.worktreeBranches.dispose();
    this.unsubscribeActiveListenerLifecycle();
    for (const cancelDurationCap of this.headlessRunDurationCaps.values()) {
      cancelDurationCap();
    }
    this.headlessRunDurationCaps.clear();
    this.cronRuntime.stop();
    this.checkInTimers?.stop();
    this.automationSyncService.dispose();
    this.attentionProducer?.dispose();
  }

  /** Remove one idle ephemeral worktree under disk pressure; see {@link WorktreeLifecycleManager.reclaimIdleWorktree}. */
  reclaimIdleWorktree(
    context: IAuthedDaemonConnection,
    device: number,
    isPressured: () => boolean
  ): Promise<void> {
    return this.worktrees.reclaimIdleWorktree(context, device, isPressured);
  }

  /**
   * Announce a graceful daemon shutdown before the registry tears down its
   * sessions, so tracked automation runs killed by the teardown stamp
   * `daemon_restarted` instead of the closed_before_completion residual
   * (AUT-2068). Distinct from `shutdown()`, which runs after the registry
   * teardown.
   */
  notifyShutdownBegin(): void {
    this.cronRuntime.stop();
    this.checkInTimers?.stop();
    this.automationSyncService.noteDaemonShutdown();
  }

  /**
   * Bounded wait for the close-time terminal writes the shutdown teardown
   * just triggered, so the `daemon_restarted` attributions are durable
   * before the process exits (AUT-2068).
   */
  async drainAutomationTerminalWrites(): Promise<void> {
    await this.automationSyncService.drainTerminalWrites();
  }

  /**
   * Bounded wait for the attention events the shutdown teardown produced
   * (rejected/dropped prompts) to reach the backend before the process exits.
   */
  async drainAttentionEvents(): Promise<void> {
    await this.attentionProducer?.flush(ATTENTION_FLUSH_TIMEOUT_MS);
  }

  /**
   * Surfaces the automation sync service's registered run sessions, plus the
   * dispatches still initializing theirs, to request core for the
   * scheduler's concurrency cap.
   */
  getActiveAutomationRuns(): ActiveAutomationRun[] {
    const registeredRuns = this.automationSyncService.getActiveAutomationRuns();
    const pendingRuns: ActiveAutomationRun[] = [];
    for (const pending of this.pendingAutomationDispatches.values()) {
      // Matched on the automation too: several shared-session automations
      // can target one session, and a registered run of one must not hide a
      // pending run of another.
      const registered = registeredRuns.some(
        (run) =>
          run.automationId === pending.automationId &&
          run.sessionId === pending.sessionId
      );
      if (!registered) {
        pendingRuns.push({ ...pending });
      }
    }
    return [...registeredRuns, ...pendingRuns];
  }

  /**
   * Surfaces the sync service's record of automations the backend withheld
   * (org without the Automations product) so the poller can hold their runs.
   */
  isDispatchWithheldByBackend(automationId: string): boolean {
    return this.automationSyncService.isDispatchWithheldByBackend(automationId);
  }

  /** See {@link AutomationSyncService.isOwnedByAnotherHost}. */
  isOwnedByAnotherHost(automationId: string): boolean {
    return this.automationSyncService.isOwnedByAnotherHost(automationId);
  }

  /** See {@link AutomationSyncService.isAwaitingOwnershipAnswer}. */
  isAwaitingOwnershipAnswer(automationId: string): boolean {
    return this.automationSyncService.isAwaitingOwnershipAnswer(automationId);
  }

  /** See {@link AutomationSyncService.syncBeforeRun}. */
  syncBeforeRun(): void {
    this.automationSyncService.syncBeforeRun();
  }

  /** See {@link AutomationSyncService.isAutomationsProductEnabled}. */
  isAutomationsProductEnabled(): boolean | undefined {
    return this.automationSyncService.isAutomationsProductEnabled();
  }

  /**
   * Surfaces the sync service's suspend/resume probe to request core so the
   * daemon's schedulers can hold off dispatching into a dark wake.
   */
  getResumeSettleRemainingMs(): number {
    return this.automationSyncService.getResumeSettleRemainingMs();
  }

  /** Whether a load of this session has started and not yet settled. */
  isSessionLoadPending(sessionId: string): boolean {
    return this.sessionLoads.pendingLoad(sessionId) !== undefined;
  }

  /** The kernel's wake type, for the same schedulers; see the sync service. */
  probeForDarkWake(): Promise<boolean> {
    return this.automationSyncService.probeForDarkWake();
  }

  private static combineCleanups(
    ...cleanups: Array<SessionCleanup | undefined>
  ): SessionCleanup {
    return (options) => {
      for (const cleanup of cleanups) {
        cleanup?.(options);
      }
    };
  }

  private createDroidClient(options: DroidClientOptions): DroidClient {
    return new DroidClient({
      ...options,
      getRequestAttribution: () => getRequestStore()?.requestAttribution,
      answersQueuedAskUser: true,
    });
  }

  /**
   * Every droid child the daemon spawns goes through here so host process
   * topology (IPC attach, sandbox launch material) is applied uniformly.
   */
  private createProcessTransport(
    options: Pick<
      ProcessTransportSpawnOptions,
      'cwd' | 'droidExecExtraArgs' | 'env' | 'runtimeSettingsAuthority'
    >
  ): ProcessTransport {
    const enableIpc = this.attachChildIpc !== undefined;
    const launch = this.prepareDroidChildLaunch?.({ enableIpc });
    const environment = { ...options.env, ...launch?.env };
    return new ProcessTransport({
      ...options,
      droidExecPath: this.droidExecPath,
      isDevelopment: this.isDevelopment,
      enableIpc,
      env: {
        ...environment,
        ...this.getChildEnvironment?.(environment),
        [EnvironmentVariable.FACTORY_EXEC_ORIGINAL_INVOCATION]: '0',
      },
      trustedEnv: {
        ...launch?.trustedEnv,
        [EnvironmentVariable.FACTORY_EXEC_ORIGINAL_INVOCATION]: '0',
      },
      stdio: launch?.stdio,
      onSpawned: launch?.onSpawned,
    });
  }

  private buildSpawnEnv(
    user: DaemonUser,
    extra?: Record<string, string>,
    caller?: string
  ): Record<string, string> {
    // Forward packaged-dependency override env vars so spawned droid processes
    // also resolve rg / agent-browser / keytar / the Windows sandbox runtime
    // from the admin-provided paths.
    const depOverrides: Record<string, string> = {};
    for (const key of [
      EnvironmentVariable.FACTORY_NPM_MODULES_DIR,
      EnvironmentVariable.FACTORY_RIPGREP_PATH,
      EnvironmentVariable.FACTORY_AGENT_BROWSER_PATH,
      EnvironmentVariable.FACTORY_KEYTAR_PATH,
      EnvironmentVariable.FACTORY_MXC_BIN_DIR,
    ] as const) {
      const val = resolveEnv({ name: key });
      if (val) depOverrides[key] = val;
    }

    return {
      // FACTORY_ENV selects the CLI home dir and auth store (~/.factory vs
      // ~/.factory-dev); without it, nested `droid` invocations inside a
      // session's shell commands resolve prod credentials against the
      // daemon's API base URL and fail.
      [EnvironmentVariable.FACTORY_ENV]: this.isDevelopment
        ? FactoryEnv.Development
        : FactoryEnv.Production,
      [EnvironmentVariable.FACTORY_API_BASE_URL]: this.apiBaseUrl,
      [EnvironmentVariable.FACTORY_DEPLOYMENT_ENV]: this.deploymentEnv,
      [EnvironmentVariable.FACTORY_DROID_AUTO_UPDATE_ENABLED]: 'false',
      [EnvironmentVariable.FACTORY_OTEL_ENABLED]: 'true',
      ...(caller
        ? { [EnvironmentVariable.FACTORY_UPSTREAM_CLIENT_TYPE]: caller }
        : {}),
      ...(() => {
        const cdpPort = resolveEnv({
          name: EnvironmentVariable.FACTORY_DESKTOP_CDP_PORT,
        });
        const agentBrowserCdp = resolveEnv({
          name: EnvironmentVariable.AGENT_BROWSER_CDP,
        });
        const agentBrowserSession = resolveEnv({
          name: EnvironmentVariable.AGENT_BROWSER_SESSION,
        });
        const cdpIdentity = resolveEnv({
          name: EnvironmentVariable.FACTORY_DESKTOP_CDP_IDENTITY,
        });
        return cdpPort
          ? {
              [EnvironmentVariable.FACTORY_DESKTOP_CDP_PORT]: cdpPort,
              ...(agentBrowserCdp
                ? { [EnvironmentVariable.AGENT_BROWSER_CDP]: agentBrowserCdp }
                : {}),
              ...(agentBrowserSession
                ? {
                    [EnvironmentVariable.AGENT_BROWSER_SESSION]:
                      agentBrowserSession,
                  }
                : {}),
              ...(cdpIdentity
                ? {
                    [EnvironmentVariable.FACTORY_DESKTOP_CDP_IDENTITY]:
                      cdpIdentity,
                  }
                : {}),
            }
          : {};
      })(),
      ...depOverrides,
      ...getDaemonUserAuthEnv(user),
      ...extra,
      ...this.getChildEnvironment?.(extra),
    };
  }

  /**
   * The login-shell environment as a session's base layer, without Factory
   * keys: those reach the session from the daemon's own environment, so a
   * profile cannot replace its auth, API URLs or home override. A JWT user's
   * auth env is empty, so a profile's FACTORY_API_KEY would otherwise win.
   */
  private async getSessionLoginShellEnv(): Promise<Record<string, string>> {
    if (this.loginShellEnv === undefined) return {};
    let loginShellEnv: Record<string, string>;
    try {
      loginShellEnv = await withTimeout(
        this.loginShellEnv,
        SESSION_LOGIN_SHELL_ENV_WAIT_MS
      );
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
      logWarn(
        '[Daemon] Login-shell environment not ready; starting session from the daemon environment'
      );
      return {};
    }
    const environment = {
      ...loginShellEnv,
      ...this.getChildEnvironment?.(loginShellEnv),
    };
    return Object.fromEntries(
      Object.entries(environment).filter(
        ([key]) => !key.startsWith(FACTORY_ENV_PREFIX)
      )
    );
  }

  private async getScmLaunchEnvironment(): Promise<Record<string, string>> {
    const {
      GH_CONFIG_DIR,
      GLAB_CONFIG_DIR,
      GIT_CONFIG_GLOBAL,
      XDG_CONFIG_HOME,
    } = await this.getSessionLoginShellEnv();
    const environment = {
      ...getProcessEnvironment(),
      ...(GH_CONFIG_DIR !== undefined ? { GH_CONFIG_DIR } : {}),
      ...(GLAB_CONFIG_DIR !== undefined ? { GLAB_CONFIG_DIR } : {}),
      ...(GIT_CONFIG_GLOBAL !== undefined ? { GIT_CONFIG_GLOBAL } : {}),
      ...(XDG_CONFIG_HOME !== undefined ? { XDG_CONFIG_HOME } : {}),
    };
    return { ...environment, ...this.getChildEnvironment?.(environment) };
  }

  private async buildAgentLaunch({
    cwd: requestedCwd,
    context,
    sourceSessionId,
    runtimeSettings,
    skipPermissionsUnsafe,
    extraEnv,
    traceProcessConnect,
    requireOrgPolicy,
  }: AgentLaunchRequest): Promise<DroidAgentHostOptions> {
    // Both hosts get the saved folder with `~` expanded, as the process host
    // always did; nothing else about the path changes.
    const cwd = requestedCwd ? expandTilde(requestedCwd) : undefined;
    const loginShellEnv = await this.getSessionLoginShellEnv();
    const runtimeSettingsAuthority =
      runtimeSettings?.source && runtimeSettings.sha256
        ? {
            source: runtimeSettings.source,
            sha256: runtimeSettings.sha256,
          }
        : undefined;
    const environment = {
      ...loginShellEnv,
      ...this.buildSpawnEnv(
        context.user,
        {
          ...(runtimeSettings?.path
            ? {
                [EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH]:
                  runtimeSettings.path,
              }
            : {}),
          ...(launchSettingsOff()
            ? { [EnvironmentVariable.FACTORY_LAUNCH_TELEMETRY_OFF]: '1' }
            : {}),
          ...extraEnv,
        },
        context.caller
      ),
      // Applies to embedded and subprocess hosts, regardless of ancestor SDK
      // identity or an inherited original SDK invocation.
      [EnvironmentVariable.FACTORY_EXEC_ORIGINAL_INVOCATION]: '0',
    };
    const processOptions: ConstructorParameters<typeof ProcessTransport>[0] = {
      ...(cwd ? { cwd } : {}),
      droidExecExtraArgs: skipPermissionsUnsafe
        ? ['--skip-permissions-unsafe']
        : [],
      // A subprocess worker learns its launch's requirement from the spawn
      // alone: the variable is in no environment an embedded worker or a
      // child of either reads. Every spawn states it, so a dotenv file the
      // worker's runtime loads from the session's directory cannot.
      env: {
        ...environment,
        [EnvironmentVariable.FACTORY_REQUIRE_ORG_POLICY]: requireOrgPolicy
          ? '1'
          : '0',
      },
      runtimeSettingsAuthority,
    };

    return {
      ...(cwd ? { cwd } : {}),
      environment,
      requireOrgPolicy,
      ...(runtimeSettings?.path
        ? { runtimeSettingsPath: runtimeSettings.path }
        : {}),
      ...(runtimeSettingsAuthority ? { runtimeSettingsAuthority } : {}),
      ...(skipPermissionsUnsafe !== undefined ? { skipPermissionsUnsafe } : {}),
      ...(context.isTrustedSameProcessConnection === true &&
      context.sourceSessionId === undefined
        ? { useSharedIdeContext: true }
        : {}),
      ...(this.getConnectionHandler
        ? {
            daemonConnection: {
              connectionHandler: this.getConnectionHandler(),
              // The agent's own connection drives Task children and other
              // sessions, so a member's session scope must not follow it.
              user: withoutSharedSessionScope(context.user),
              caller: context.caller,
              sourceSessionId,
              tracingMetadata: context.tracingMetadata,
              interactive: context.interactive,
            },
          }
        : {}),
      createProcessHost: () => this.createProcessTransport(processOptions),
      ...(traceProcessConnect
        ? {
            connectProcessHost: (processHost) =>
              OtelTracing.trace(
                SpanName.DAEMON_DROID_SPAWN,
                () => processHost.connect(),
                { sanitizeErrors: true }
              ),
          }
        : {}),
    };
  }

  private createAgentTransport(
    launch: DroidAgentHostOptions
  ): ConnectableDroidTransport {
    return this.agentHostFactory(launch);
  }

  /**
   * Admits a worker's start, before the worker is spawned: claims every
   * checkout containing the folder it will run in, then takes its place in
   * the session pool. A checkout a removal has closed refuses the start
   * instead of disappearing under the worker.
   *
   * Returns the start's end, which its starter calls however the start
   * finishes: it ends the registry's start, closing a worker that never
   * registered, and only then lets go of the claim, which by that point the
   * worker holds itself or has exited from.
   */
  private async admitAgentStart(
    cwd: string | undefined,
    ...start: Parameters<DroidRegistry['admitSessionStart']>
  ): Promise<() => Promise<void>> {
    const hold =
      cwd === undefined ? undefined : await claimCheckout(expandTilde(cwd));
    let endStart: () => Promise<void>;
    try {
      endStart = await this.droidRegistry.admitSessionStart(...start);
    } catch (error) {
      hold?.release();
      throw error;
    }
    return async () => {
      await endStart();
      hold?.release();
    };
  }

  private async bindRuntimeSettingsContent(
    config: RuntimeSettingsSpawnConfig
  ): Promise<RuntimeSettingsSpawnConfig> {
    if (config.path === undefined || config.sha256) return config;
    const file = await DroidRequestHandler.admitRuntimeSettingsFile(
      config.path
    );
    try {
      if (!config.source) {
        // Both hosts start without an overlay they cannot read or parse, so
        // the file is read here, where the launch can still be refused.
        await loadRuntimeSettingsOverlay(file, {});
        return { ...config, path: file };
      }
      const content = await fs.promises.readFile(file);
      return {
        ...config,
        path: file,
        sha256: fingerprintFileBytes(content),
      };
    } catch (error) {
      throw DroidRequestHandler.runtimeSettingsRefusal(config.path, error);
    }
  }

  /**
   * The file `named` names, as its real path, so every name of one file is
   * the same path, and the path every worker host is handed. Each host
   * trims the path it reads, so a real path that trimming changes is
   * refused: the worker would open another file, or none. Checked to be a
   * regular file before anything reads it, as the worker checks it, so a
   * pipe or device refuses the open instead of leaving its read waiting.
   */
  private static async admitRuntimeSettingsFile(
    named: string
  ): Promise<string> {
    try {
      const file = await fs.promises.realpath(named).catch((cause) => {
        throw new MetaError('Failed to read runtime settings file', { cause });
      });
      if (file !== file.trim()) {
        throw new MetaError('Its real path ends in whitespace');
      }
      if (!(await fs.promises.stat(file)).isFile()) {
        throw new MetaError('Not a regular file');
      }
      return file;
    } catch (error) {
      throw DroidRequestHandler.runtimeSettingsRefusal(named, error);
    }
  }

  private static runtimeSettingsRefusal(
    named: string,
    error: unknown
  ): RuntimeSettingsRefusalError {
    const errno = findErrorCause(error, isErrnoException);
    return new RuntimeSettingsRefusalError(
      `Cannot use runtime settings file ${named}: ${
        error instanceof Error ? error.message : String(error)
      }${isErrnoException(errno) ? ` (${errno.code})` : ''}`,
      { code: JsonRpcErrorCode.INVALID_PARAMS, cause: error }
    );
  }

  /**
   * The one spelling of the file a request names: trimmed, as the CLI trims
   * every runtime settings path it reads, then absolute, `~` the daemon
   * user's home, a relative path under the session's folder. Every worker
   * host reads it, and two requests naming one file compare equal. An empty
   * name is the folder itself, which no worker can read, so an unset
   * variable refuses the open instead of opening it without a file.
   */
  private static runtimeSettingsPathIn(
    cwd: string | undefined,
    requested: string | undefined
  ): string | undefined {
    return requested === undefined
      ? undefined
      : resolveUserPath(requested.trim(), expandTilde(cwd ?? process.cwd()));
  }

  /**
   * The file a request runs under: the one it names, or else the one its
   * lifetime's last accepted open named or started a worker under. Either
   * comes with what that open ran the file as, so the authority a worker
   * ran it under outlives that worker's state.
   */
  private static selectedRuntimeSettings(
    lifetime: SessionLifetime,
    named: SelectedRuntimeSettings | undefined
  ): SelectedRuntimeSettings | undefined {
    const held = lifetime.runtimeSettings;
    const selected = named ?? (held && { file: held.path, named: held.path });
    return selected && held?.path === selected.file
      ? { ...selected, held }
      : selected;
  }

  private isAuthenticatedSessionCaller(
    context: IAuthedDaemonConnection,
    sessionId: string
  ): boolean {
    return (
      context.sourceSessionId === sessionId ||
      context.isTrustedSameProcessConnection === true ||
      this.droidRegistry.getListenersForSession(sessionId).includes(context)
    );
  }

  /**
   * Reuses a session's trusted overlay for a spawn that requests the same
   * path or none at all. Without an explicit `source`, the spawn keeps the
   * session's own classification (a session reloading its own overlay);
   * a child taking a parent's overlay is reclassified as `Inherited` by the
   * caller.
   */
  private static reuseTrustedRuntimeSettings(
    state: DaemonSessionState | undefined,
    requestedPath: string | undefined,
    source?: TrustedRuntimeSettingsSource
  ): RuntimeSettingsSpawnConfig | undefined {
    if (
      !state?.runtimeSettingsPath ||
      !state.runtimeSettingsSource ||
      (requestedPath && requestedPath !== state.runtimeSettingsPath)
    ) {
      return undefined;
    }
    return {
      path: state.runtimeSettingsPath,
      source: source ?? state.runtimeSettingsSource,
      sha256: state.runtimeSettingsSha256,
    };
  }

  /**
   * Mints `Generated` authority for a mission worker's canonical overlay:
   * the caller must be authenticated for the mission session, and that
   * session must be the orchestrator whose approved settings the overlay was
   * derived from.
   */
  private async mintGeneratedRuntimeSettings(
    context: IAuthedDaemonConnection,
    tags: SessionTag[] | undefined,
    requestedPath: string
  ): Promise<RuntimeSettingsSpawnConfig | undefined> {
    const mission = getMissionSessionTagMetadata(tags);
    // Only a request that claims to be a mission worker is a mint decision;
    // ordinary sessions with an overlay are not logged.
    if (mission?.role !== DecompSessionType.Worker) return undefined;
    const decline = (reason: MissionRuntimeAuthorityDeclineReason) => {
      logInfo('[Daemon] Declined mission runtime authority', { reason });
      return undefined;
    };
    if (!this.isAuthenticatedSessionCaller(context, mission.missionId)) {
      return decline(
        MissionRuntimeAuthorityDeclineReason.CallerNotAuthenticated
      );
    }
    const parentState = this.droidRegistry.getSessionState(mission.missionId);
    const parentRole =
      parentState?.decompSessionType ??
      getMissionSessionRoleFromTags(parentState?.tags);
    if (parentRole !== DecompSessionType.Orchestrator) {
      return decline(
        MissionRuntimeAuthorityDeclineReason.ParentNotOrchestrator
      );
    }
    if (
      !(await isCanonicalMissionRuntimeSettingsPath(
        mission.missionId,
        requestedPath
      ))
    ) {
      return decline(MissionRuntimeAuthorityDeclineReason.PathNotCanonical);
    }
    logInfo('[Daemon] Minted mission runtime authority');
    return {
      path: requestedPath,
      source: RuntimeSettingsOrigin.Generated,
    };
  }

  private async resolveRuntimeSettingsForInitialize({
    context,
    selected,
    tags,
    lineageParentSessionId,
  }: {
    context: IAuthedDaemonConnection;
    selected: SelectedRuntimeSettings | undefined;
    tags: SessionTag[] | undefined;
    lineageParentSessionId: string | undefined;
  }): Promise<RuntimeSettingsSpawnConfig> {
    const sourceSessionId = context.sourceSessionId ?? lineageParentSessionId;
    const inherited = DroidRequestHandler.reuseTrustedRuntimeSettings(
      sourceSessionId
        ? this.droidRegistry.getSessionState(sourceSessionId)
        : undefined,
      selected?.file,
      RuntimeSettingsOrigin.Inherited
    );
    if (inherited) return inherited;
    if (!selected) return {};
    return (
      (await this.mintGeneratedRuntimeSettings(
        context,
        tags,
        selected.named
      )) ??
      selected.held ?? { path: selected.file }
    );
  }

  private async resolveRuntimeSettingsForLoad({
    context,
    sessionId,
    selected,
    preservedState,
  }: {
    context: IAuthedDaemonConnection;
    sessionId: string;
    selected: SelectedRuntimeSettings | undefined;
    preservedState?: DaemonSessionState;
  }): Promise<RuntimeSettingsSpawnConfig> {
    // The session's own worker state only vouches for the file selected: it
    // never selects one, so a lifetime starts no worker under a file only an
    // earlier lifetime named.
    const reused =
      selected &&
      DroidRequestHandler.reuseTrustedRuntimeSettings(
        this.droidRegistry.getSessionState(sessionId) ?? preservedState,
        selected.file
      );
    if (reused) return reused;

    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    const persistedSettings = settingsPath
      ? DroidRequestHandler.readSessionSettings(settingsPath)
      : null;
    const subagentParentId = getSubagentCallingMetadata(
      persistedSettings?.tags
    ).callingSessionId;
    // A side chat forked from a Task subagent keeps the subagent tag, so its
    // direct source goes first and the subagent's own caller is the fallback.
    for (const parentSessionId of [
      persistedSettings?.btwSource?.sessionId,
      typeof subagentParentId === 'string' ? subagentParentId : undefined,
    ]) {
      if (
        typeof parentSessionId !== 'string' ||
        !this.isAuthenticatedSessionCaller(context, parentSessionId)
      ) {
        continue;
      }
      const inherited = DroidRequestHandler.reuseTrustedRuntimeSettings(
        this.droidRegistry.getSessionState(parentSessionId),
        selected?.file,
        RuntimeSettingsOrigin.Inherited
      );
      if (inherited) return inherited;
    }

    if (!selected) return {};
    return (
      (await this.mintGeneratedRuntimeSettings(
        context,
        persistedSettings?.tags,
        selected.named
      )) ??
      selected.held ?? { path: selected.file }
    );
  }

  private async connectDroidTransport({
    transport,
    context,
    sourceSessionId,
  }: {
    transport: ConnectableDroidTransport;
    context: IAuthedDaemonConnection;
    sourceSessionId?: string;
  }): Promise<void> {
    await transport.connect();

    // A worker hosts its session only as a process its host's hold names,
    // so it is named before it is sent its first request.
    const worker = transport.getManagedProcess?.()?.childProcess;
    if (sourceSessionId !== undefined && worker) {
      await this.droidRegistry.hostAdmission?.recordWorker(
        sourceSessionId,
        worker
      );
    }

    if (!this.attachChildIpc) {
      return;
    }

    const childProcess = transport.getManagedProcess?.()?.childProcess;
    if (!childProcess) {
      return;
    }

    this.attachChildIpc({
      childProcess,
      context,
      sourceSessionId,
    });
  }

  private getSessionOriginHintForSpawn(
    context: IAuthedDaemonConnection,
    params: DaemonInitializeSessionRequest['params']
  ): SessionOrigin | undefined {
    if (params.sessionOriginHint) {
      return params.sessionOriginHint;
    }

    if (
      params.sessionSource &&
      isMeaningfulSessionSource(params.sessionSource)
    ) {
      return deriveSessionAttributionFromPlatform(params.sessionSource.platform)
        .sessionOrigin;
    }

    const app = context.tracingMetadata?.app;
    if (app !== undefined) {
      const origin = CLIENT_UI_SURFACE_TO_SESSION_ORIGIN.get(app);
      if (origin !== undefined) {
        return origin;
      }
    }

    return undefined;
  }

  /**
   * What the worker of `sessionId` is told about its clients by a create or
   * load over `context` that names `namedOrigin` and declares `declared`:
   * what every connected client declared for the session, this request's
   * connection included. When none has declared, what the file last saved, so
   * a restart, a loop tick or an agent's message after every window closed
   * does not read as a client that cannot hold a non-blocking (async) AskUser
   * set. A request that names no client and no origin replays the saved
   * origin too.
   */
  private sessionClientToldToWorker(
    sessionId: string,
    context: IAuthedDaemonConnection,
    namedOrigin: SessionOrigin | undefined,
    declared: ClientCapabilities | undefined
  ): ToldSessionClient {
    const connected = this.droidRegistry.getSessionClientCapabilities(
      sessionId,
      declared === undefined
        ? undefined
        : { connection: context, clientCapabilities: declared }
    );
    const replaysOrigin =
      namedOrigin === undefined && DroidRequestHandler.namesNoClient(context);
    const saved =
      replaysOrigin || connected === undefined
        ? this.forwardedSessionClients.recall(sessionId)
        : undefined;
    return {
      client: {
        sessionOriginHint: replaysOrigin
          ? saved?.sessionOriginHint
          : namedOrigin,
        clientCapabilities: connected ?? saved?.clientCapabilities,
      },
      replayed: replaysOrigin && connected === undefined,
    };
  }

  /**
   * Saves what a create or load told the worker, for one made later while no
   * connected client has declared. Called as a load is sent to a running
   * worker, or once a worker the request starts has registered.
   */
  private async saveSessionClient(
    sessionId: string,
    { client, replayed }: ToldSessionClient
  ): Promise<void> {
    if (!replayed) {
      await this.forwardedSessionClients.remember(sessionId, client);
    }
  }

  /**
   * Whether a request over the connection names no client of the session:
   * the Factory backend's own connection (Sessions API, Slack, workstream
   * moves), the daemon's scheduler opening a loop's session, or a worker
   * relaying for an agent (its connection has a source session, and inherits
   * the caller of whatever started that worker). None of them holds a
   * non-blocking (async) AskUser set, so a request of theirs that carries no
   * origin or no declaration says nothing about who uses the session.
   */
  private static namesNoClient(context: IAuthedDaemonConnection): boolean {
    const sharedSession = getSharedSessionScope(context.user);
    return (
      context.sourceSessionId !== undefined ||
      (sharedSession !== undefined && isSharedSessionViewer(sharedSession)) ||
      (!context.interactive &&
        (context.caller === ClientType.Backend ||
          context.caller === ClientType.Daemon))
    );
  }

  /**
   * What a connection's own create or load declares for it. A client that
   * omits `clientCapabilities` declares that it has none. A shared-session
   * viewer answers no prompts and always declares nothing. A connection that
   * names no client and omits them declares nothing, as does every load the
   * daemon makes itself, which never passes through here.
   */
  private static declaredClientCapabilities(
    context: IAuthedDaemonConnection,
    clientCapabilities: ClientCapabilities | undefined
  ): ClientCapabilities | undefined {
    const sharedSession = getSharedSessionScope(context.user);
    if (sharedSession !== undefined && isSharedSessionViewer(sharedSession)) {
      return undefined;
    }
    return (
      clientCapabilities ??
      (DroidRequestHandler.namesNoClient(context) ? undefined : {})
    );
  }

  /**
   * Derive the client surface from a connection's tracing metadata
   * (web/desktop/cli_*). Returns undefined for non-UI surfaces.
   */
  private deriveSessionOriginFromContextSurface(
    context: IAuthedDaemonConnection
  ): SessionOrigin | undefined {
    const app = context.tracingMetadata?.app;
    if (app !== undefined) {
      const origin = CLIENT_UI_SURFACE_TO_SESSION_ORIGIN.get(app);
      if (origin !== undefined) {
        return origin;
      }
    }

    return undefined;
  }

  /**
   * The origin hint named by a load or delivery over the connection, or
   * undefined when none is named (e.g. a viewer, relaying worker, backend, or
   * non-UI client without an explicit hint).
   */
  private namedSessionOrigin(
    context: IAuthedDaemonConnection,
    sessionOriginHint?: SessionOrigin
  ): SessionOrigin | undefined {
    // A viewer's load names no client either: a viewer does not answer the
    // session's prompts, so its surface is not one the worker is told of.
    const sharedSession = getSharedSessionScope(context.user);
    const isViewer =
      sharedSession !== undefined && isSharedSessionViewer(sharedSession);
    // A relaying worker's surface is the one it inherited from whatever
    // started the sender, not a client of this session.
    return (
      sessionOriginHint ??
      (context.sourceSessionId === undefined && !isViewer
        ? this.deriveSessionOriginFromContextSurface(context)
        : undefined)
    );
  }

  private getUserMessageSourceForAddUserMessage(
    context: IAuthedDaemonConnection,
    explicitUserMessageSource?: SessionOrigin
  ): SessionOrigin | undefined {
    // A member connection carries the service account's key but is a human
    // app client, so it gets the user-token rules and cannot claim a relay.
    if (
      'apiKey' in context.user &&
      context.user.apiKey &&
      !getSharedSessionScope(context.user)
    ) {
      return explicitUserMessageSource;
    }

    if (
      explicitUserMessageSource === SessionOrigin.Web ||
      explicitUserMessageSource === SessionOrigin.Desktop ||
      explicitUserMessageSource === SessionOrigin.CliTui
    ) {
      return explicitUserMessageSource;
    }

    if (
      explicitUserMessageSource === SessionOrigin.Sdk &&
      context.caller === ClientType.SDK &&
      getRequestStore()?.requestAttribution?.client === ClientType.SDK
    ) {
      return explicitUserMessageSource;
    }

    if (
      explicitUserMessageSource !== SessionOrigin.Slack &&
      TRUSTED_EXPLICIT_USER_MESSAGE_SOURCE_CALLERS.has(context.caller)
    ) {
      return explicitUserMessageSource;
    }

    return undefined;
  }

  private async setupAutomationOutcomeTracking(params: {
    client: DroidClient;
    sessionId: string;
    info: TrackedSessionInfo;
  }): Promise<void> {
    const { client, sessionId, info } = params;
    const { automationId, automationPath, outcome } = info;

    const resolvedOutcome: AutomationOutcomeTracking =
      outcome.kind === 'none' || outcome.visualBaseline !== undefined
        ? outcome
        : {
            ...outcome,
            visualBaseline:
              await AutomationSyncService.captureVisualBaseline(automationPath),
          };

    this.automationSyncService.registerAutomationRun(sessionId, {
      ...info,
      outcome: resolvedOutcome,
    });

    const keepAlive = info.keepAliveForVisualEdits === true;
    let hasSeenNonIdle = false;
    let setupWaitingForInput = false;
    let teardownTimer: ReturnType<typeof setTimeout> | undefined;
    let outcomeTimer: ReturnType<typeof setTimeout> | undefined;
    // Turn-outcome tracking: the run-completion signal (idle) cannot tell a
    // finished turn from one that died on an LLM transport error — the agent
    // loop converts terminal errors into a graceful end-of-turn, so both
    // arrive as the same idle transition. Track the child's ERROR and
    // AGENT_TURN_COMPLETED notifications so the outcome emitted at the idle
    // boundary reflects how the final turn actually ended.
    let lastErrorMessage: string | undefined;
    let lastErrorWasTimeout = false;
    let lastTurnFailureMessage: string | undefined;
    let lastTurnFailureReason = AgentTurnRunFailureReason.AgentError;
    let mcpFailure: { reason: McpRunFailureReason; detail: string } | undefined;
    // Whether the run produced at least one live assistant message. Observed
    // from CREATE_MESSAGE notifications (never persisted chat messages, which
    // can lag or never land for real, working runs — AUT-2072); the sync
    // service uses the verdict at the outcome boundary to refuse to finalize
    // a silent run as success.
    let hasSeenAssistantMessage = false;

    const recordTurnFailureIfAny = () => {
      if (lastTurnFailureMessage === undefined) {
        return;
      }
      this.automationSyncService.recordAgentTurnFailure(
        sessionId,
        lastTurnFailureMessage,
        lastTurnFailureReason
      );
    };

    const recordMcpFailureIfAny = () => {
      if (mcpFailure === undefined || hasSeenAssistantMessage) {
        return;
      }
      this.automationSyncService.recordMcpRunFailure(
        sessionId,
        mcpFailure.reason,
        mcpFailure.detail
      );
    };

    const cancelPendingTeardown = () => {
      if (teardownTimer) {
        clearTimeout(teardownTimer);
        teardownTimer = undefined;
      }
    };

    const cancelPendingOutcome = () => {
      if (outcomeTimer) {
        clearTimeout(outcomeTimer);
        outcomeTimer = undefined;
      }
    };

    // Publish whatever VISUAL.* is on disk now. Change-gated downstream, so
    // re-publishing on every idle is cheap and keeps the dashboard in sync
    // with later-turn edits.
    const publishCurrentVisual = () => {
      this.automationSyncService.snapshotAutomationVisual(sessionId);
      this.automationSyncService.syncTrackedAutomation(sessionId);
      if (resolvedOutcome.kind === 'create') {
        this.automationSyncService.evaluateCreateOutcome(sessionId);
      }
    };

    const idleWatcher = (event: {
      params: {
        notification: {
          type: string;
          newState?: string;
          reason?: string;
          // `message` is a string on ERROR notifications but a rich object on
          // CREATE_MESSAGE ones, so it stays `unknown` here and is narrowed at
          // the use site.
          message?: unknown;
          errorType?: string;
          servers?: McpServerStatusInfo[];
          summary?: {
            failed?: unknown;
            configError?: unknown;
          };
        };
      };
    }) => {
      const { notification } = event.params;
      if (notification.type === SessionNotificationType.MCP_STATUS_CHANGED) {
        const failedEnabledServers = (notification.servers ?? []).filter(
          (server) =>
            server.status === McpServerStatus.Failed &&
            server.blockedByPolicy !== true
        );
        const hasAuthenticationFailure = failedEnabledServers.some((server) =>
          doesMcpServerFailureRequireAuthentication(server)
        );

        if (hasAuthenticationFailure) {
          mcpFailure = {
            reason: McpRunFailureReason.AuthRequired,
            detail: MCP_AUTH_RECOVERY_DETAIL,
          };
        } else if (failedEnabledServers.length > 0) {
          const count = failedEnabledServers.length;
          mcpFailure = {
            reason: McpRunFailureReason.Unavailable,
            detail: `${count} enabled MCP integration${count === 1 ? '' : 's'} failed.`,
          };
        } else if (notification.summary?.configError !== undefined) {
          mcpFailure = {
            reason: McpRunFailureReason.Unavailable,
            detail: 'MCP configuration could not be loaded.',
          };
        } else if (
          typeof notification.summary?.failed === 'number' &&
          notification.summary.failed > 0
        ) {
          // A reload-wide MCP error is reported with an empty server list and
          // only `summary.failed` set. It is not a healthy status, so it must
          // not clear a failure retained from an earlier notification.
          mcpFailure ??= {
            reason: McpRunFailureReason.Unavailable,
            detail: 'MCP integrations could not be loaded.',
          };
        } else {
          mcpFailure = undefined;
        }
        return;
      }
      if (notification.type === SessionNotificationType.CREATE_MESSAGE) {
        const message: unknown = notification.message;
        const role: unknown =
          typeof message === 'object' && message !== null && 'role' in message
            ? message.role
            : undefined;
        if (role === MessageRole.Assistant) {
          hasSeenAssistantMessage = true;
          // The sync service dates the latest one to tell a run that came
          // back from a host sleep from one still dying of it.
          this.automationSyncService.recordAssistantResponse(sessionId);
        }
        return;
      }
      if (notification.type === SessionNotificationType.ERROR) {
        // Remember the most recent surfaced error; when the turn then ends
        // with a non-completed reason this is the human-readable detail for
        // the failure record.
        lastErrorMessage =
          typeof notification.message === 'string'
            ? notification.message
            : undefined;
        lastErrorWasTimeout =
          notification.errorType === DroidErrorType.TIMEOUT_ERROR;
        return;
      }
      if (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED) {
        if (
          notification.reason === AgentTurnCompletionReason.Completed ||
          notification.reason === AgentTurnCompletionReason.SpecHandoff
        ) {
          // A later successful turn clears an earlier turn's failure (a
          // keepAlive session can recover with a follow-up turn before the
          // outcome is emitted).
          lastTurnFailureMessage = undefined;
          lastTurnFailureReason = AgentTurnRunFailureReason.AgentError;
        } else {
          lastTurnFailureMessage =
            lastErrorMessage ??
            (notification.reason === AgentTurnCompletionReason.PromptRejected
              ? PROMPT_REJECTED_WITHOUT_REASON_DETAIL
              : `Agent turn ended without completing (${notification.reason ?? 'unknown reason'})`);
          // Carry the client's per-class verdict onto the run record;
          // `agent_error` is only the residual for unmapped turn reasons. A
          // confirmed LLM timeout (machine-readable errorType on the ERROR
          // notification) outranks the coarser turn-reason class.
          lastTurnFailureReason = lastErrorWasTimeout
            ? AgentTurnRunFailureReason.ModelTimedOut
            : classifyAgentTurnRunFailureReason(
                notification.reason,
                lastErrorMessage
              );
        }
        lastErrorMessage = undefined;
        lastErrorWasTimeout = false;
        return;
      }
      if (
        notification.type !==
        SessionNotificationType.DROID_WORKING_STATE_CHANGED
      ) {
        return;
      }
      if (resolvedOutcome.kind === 'create' && info.automationUuid) {
        // Setup state is level-based (evaluated from the registry's current
        // working state), so nothing is persisted here; this only triggers a
        // prompt doc mirror on the blocked-on-AskUser edge in both
        // directions, instead of waiting for the next periodic sync.
        const waiting =
          notification.newState ===
          DroidWorkingState.WaitingForToolConfirmation;
        if (waiting !== setupWaitingForInput) {
          setupWaitingForInput = waiting;
          this.automationSyncService.notifySetupWorkingStateChanged();
        }
      }
      if (notification.newState !== DroidWorkingState.Idle) {
        hasSeenNonIdle = true;
        // The agent resumed work (e.g. another tool batch or a follow-up
        // turn); don't tear the session down or emit a run outcome on the
        // earlier transient idle.
        cancelPendingTeardown();
        cancelPendingOutcome();
        return;
      }
      if (!hasSeenNonIdle) {
        return;
      }

      logInfo('[Daemon] Agent idle, publishing automation visual', {
        automationId,
        sessionId,
      });
      publishCurrentVisual();

      if (keepAlive) {
        // User-attended session: stay open and re-arm for the next turn so
        // later visual edits are published too.
        hasSeenNonIdle = false;
        if (resolvedOutcome.kind === 'run') {
          // keepAlive sessions never reach the headless teardown, so the
          // grace-delayed idle is their run-completion signal. Same grace as
          // teardown so a transient mid-run idle can't record a premature
          // outcome; resumed work cancels it. Once-per-session inside
          // evaluateRunOutcome, so later turns don't re-emit.
          cancelPendingOutcome();
          outcomeTimer = setTimeout(() => {
            recordTurnFailureIfAny();
            recordMcpFailureIfAny();
            this.automationSyncService.evaluateRunOutcome(sessionId);
          }, AUTOMATION_IDLE_TEARDOWN_GRACE_MS);
          if (typeof outcomeTimer.unref === 'function') {
            outcomeTimer.unref();
          }
        }
        return;
      }

      // Headless run: defer teardown so a transient mid-run idle (the agent
      // pausing before it finishes writing VISUAL.html) doesn't close the
      // session before the final visual is on disk. Resumed work cancels it.
      cancelPendingTeardown();
      teardownTimer = setTimeout(() => {
        client.off(DroidClientEvent.SESSION_NOTIFICATION, idleWatcher);
        publishCurrentVisual();
        // Emit the run outcome before teardown: this marks the outcome as
        // idle-emitted so the close event's failure backstop knows the run
        // completed. Queued behind the publish above, so ordering with any
        // in-session failure is preserved. A final turn that ended in error
        // records its failure first so the outcome resolves to failure.
        recordTurnFailureIfAny();
        recordMcpFailureIfAny();
        this.automationSyncService.evaluateRunOutcome(sessionId);
        logInfo('[Daemon] Agent idle, closing automation session', {
          automationId,
          sessionId,
        });
        void this.droidRegistry.unregisterDroidClient(sessionId);
      }, AUTOMATION_IDLE_TEARDOWN_GRACE_MS);
      if (typeof teardownTimer.unref === 'function') {
        teardownTimer.unref();
      }
    };
    client.on(DroidClientEvent.SESSION_NOTIFICATION, idleWatcher);

    if (resolvedOutcome.kind !== 'run' || keepAlive) {
      return;
    }
    this.setupHeadlessRunDurationCap(sessionId, () => {
      client.off(DroidClientEvent.SESSION_NOTIFICATION, idleWatcher);
      cancelPendingTeardown();
      cancelPendingOutcome();
      logInfo(
        '[Daemon] Run exceeded the maximum duration, closing automation session',
        { automationId, sessionId }
      );
      // Stamp the reason before the close-time backstop evaluates the run.
      this.automationSyncService.recordRunMaxDurationExceeded(
        sessionId,
        HEADLESS_RUN_MAX_DURATION_MS
      );
      void this.droidRegistry.unregisterDroidClient(sessionId);
    });
  }

  private setupHeadlessRunDurationCap(
    sessionId: string,
    onExceeded: () => void
  ): () => void {
    const armedAt = Date.now();
    const suspendedAtArm = this.automationSyncService.getSuspendedTotalMs();
    const awakeElapsedMs = () =>
      Date.now() -
      armedAt -
      (this.automationSyncService.getSuspendedTotalMs() - suspendedAtArm);
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    const armDurationCap = (delayMs: number) => {
      capTimer = setTimeout(() => {
        const settleRemainingMs =
          this.automationSyncService.getResumeSettleRemainingMs();
        if (settleRemainingMs > 0) {
          // Just woke: the probe that books the sleep against this run's
          // budget may not have run yet. Decide again once the host has
          // stayed up.
          armDurationCap(settleRemainingMs);
          return;
        }
        const remainingMs = HEADLESS_RUN_MAX_DURATION_MS - awakeElapsedMs();
        if (remainingMs > 0) {
          armDurationCap(remainingMs);
          return;
        }
        this.headlessRunDurationCaps.delete(sessionId);
        onExceeded();
      }, delayMs);
      if (typeof capTimer.unref === 'function') {
        capTimer.unref();
      }
    };
    const cancel = () => {
      if (capTimer) {
        clearTimeout(capTimer);
        capTimer = undefined;
      }
      this.headlessRunDurationCaps.delete(sessionId);
    };
    this.headlessRunDurationCaps.set(sessionId, cancel);
    armDurationCap(HEADLESS_RUN_MAX_DURATION_MS);
    return cancel;
  }

  /**
   * Dispatch an automation run headlessly.
   * Spawns a droid process, initializes a session, and sends the automation prompt.
   * The session shows up in the sidebar and runs to completion without user interaction.
   *
   * `triggerSource` is stamped on the run's session tag and outcome record;
   * the scheduler dispatches `scheduled` runs (the default) and the remote run
   * RPC ({@link handleDispatchAutomationRun}) dispatches `manual` ones, or
   * `automation` ones when the backend chains this automation after another
   * run. A chain-started run carries `chainSource` so the tag and the
   * terminal reports attribute it to the run that started it.
   */
  async dispatchAutomationRun({
    automationId,
    context,
    basePath,
    triggerSource = 'scheduled',
    chainSource,
    upstreamContext,
    reservationId,
  }: {
    automationId: string;
    context: IAuthedDaemonConnection;
    basePath: string;
    triggerSource?: HeadlessAutomationRunTriggerSource;
    chainSource?: AutomationChainSource;
    /** What a chain dispatch tells the run about its source run, if anything. */
    upstreamContext?: UpstreamRunContextInput;
    /** A chain dispatcher's reservation receipt, carried on the run's tag. */
    reservationId?: string;
  }): Promise<{ sessionId: string }> {
    // The new session's id, or the run id when the automation turns out to
    // deliver into a target session; registered before the first await.
    const dispatchId = crypto.randomUUID();
    this.pendingAutomationDispatches.set(dispatchId, {
      automationId,
      sessionId: dispatchId,
    });
    // The poller reconciles ahead of a scheduled run; a run started any
    // other way gets the same refresh here, so a change made elsewhere
    // (a pause, a chain edge) is known before the run rather than after it.
    if (triggerSource !== 'scheduled') {
      this.automationSyncService.syncBeforeRun();
    }
    try {
      const automation = await DroidRequestHandler.findDispatchableAutomation(
        automationId,
        basePath
      );
      // Checked again where the run starts: a sync since the caller's check
      // (the one this dispatch asked for, or one that landed while the
      // scheduler looked up credentials) may have learned that another
      // machine owns it, and a run asked for on a copy no sync has answered
      // for waits for that answer. The poller skips a scheduled run refused
      // here.
      await this.assertOwnedHere(automation, automationId);
      const { targetSessionId } = automation.config;
      if (targetSessionId) {
        // Shared-session delivery stamps no chain lineage on the run it posts
        // into the target session, so a chain handoff onto one would surface
        // as an unattributed run; refused until delivery carries the lineage.
        if (triggerSource === 'automation') {
          throw new MetaError(
            'Chained runs cannot be delivered into a shared session',
            { automationId, sessionId: targetSessionId }
          );
        }
        this.pendingAutomationDispatches.set(dispatchId, {
          automationId,
          sessionId: targetSessionId,
        });
        return await this.deliverAutomationRunToSession({
          automation,
          targetSessionId,
          context,
          basePath,
          triggerSource,
          runId: dispatchId,
        });
      }
      return await this.droidRegistry.hostingSession(dispatchId, () =>
        this.startAutomationRunSession({
          automation,
          context,
          triggerSource,
          chainSource,
          upstreamContext,
          reservationId,
          sessionId: dispatchId,
        })
      );
    } finally {
      this.pendingAutomationDispatches.delete(dispatchId);
    }
  }

  /**
   * Refuses to start a session on a local automation this machine may not
   * run: another machine owns it, or no sync has said who does and none
   * answered in time (`AutomationSyncService.ownershipForRun`).
   */
  private async assertOwnedHere(
    automation: Pick<ValidAutomationDescriptor, 'id' | 'config'>,
    automationId: string
  ): Promise<void> {
    const ownership = await this.automationSyncService.ownershipForRun(
      automation.config.id ?? automation.id
    );
    if (ownership === 'owned_here') return;
    throw new MetaError(
      ownership === 'owned_elsewhere'
        ? AUTOMATION_OWNED_BY_ANOTHER_HOST_MESSAGE
        : AUTOMATION_OWNERSHIP_UNCONFIRMED_MESSAGE,
      { automationId }
    );
  }

  private static async findDispatchableAutomation(
    automationId: string,
    basePath: string
  ): Promise<ValidAutomationDescriptor> {
    const { discoverAllAutomations } =
      await import('@factory/droid-core/automations');
    const discovery = await discoverAllAutomations(basePath);
    const automation = discovery.automations.find((a) => a.id === automationId);

    if (!automation || !automation.isValid) {
      throw new MetaError('Automation not found or invalid', { automationId });
    }
    validateAutomationPath(automation.path, basePath);
    return automation;
  }

  /**
   * Deliver one run of a shared-session automation (one with
   * `targetSessionId`) into its target session; see
   * {@link SharedSessionDelivery.deliver}. The target is the user's session:
   * it is loaded, when not already open in this daemon, with its own
   * persisted settings (no permission bypass, autonomy, or automation tag),
   * and a worker loaded only for this delivery is reclaimed by the ordinary
   * inactivity timeout.
   */
  async deliverAutomationRunToSession({
    context,
    ...run
  }: {
    automation: ValidAutomationDescriptor;
    targetSessionId: string;
    context: IAuthedDaemonConnection;
    basePath: string;
    triggerSource: Extract<AutomationRunTriggerSource, 'scheduled' | 'manual'>;
    runId: string;
  }): Promise<{ sessionId: string }> {
    return await this.sharedSessionDelivery.deliver({
      ...run,
      openTargetSession: () =>
        this.connectedTargetSessionClient(context, run.targetSessionId),
    });
  }

  /**
   * Admits an event a producer outside this daemon holds under its own id,
   * as an automation's, into a session this daemon hosts, opened like any
   * delivery target, and answers from its transcript on disk; see
   * {@link admitSessionEvent}. Only a connection that may name an
   * automation as a message's source can ask: one authenticated with an API
   * key that is not a session member's, as the backend is when it relays
   * for the Computer's own user, or one that presents itself as the
   * backend. It reaches only the sessions that connection can already
   * message. A session member's connection, a viewer's included, never gets
   * here: no shared-session rule admits the method.
   */
  private async handleAdmitSessionEvent(
    context: IAuthedDaemonConnection,
    request: DaemonAdmitSessionEventRequest
  ): Promise<DaemonAdmitSessionEventResult> {
    const { sessionId, messageId, text, handOver } = request.params;
    if (
      this.getUserMessageSourceForAddUserMessage(
        context,
        SessionOrigin.Automation
      ) === undefined
    ) {
      throw new MetaError(
        'This connection cannot admit an automation event into a session',
        { sessionId }
      );
    }
    return {
      admission: await admitSessionEvent({
        event: { sessionId, messageId, text },
        handOver,
        findTranscript: () =>
          findSessionFilePath({
            factoryHome: getFactoryHome(),
            factoryDirName: getFactoryDirName(),
            sessionId,
          }),
        // The arrival check read the transcript before this read opens it,
        // and a claim may have put another organization's file in its place.
        assertVisible: async (organizationId) => {
          if (
            !DroidRequestHandler.isOrganizationIdAccessible(
              await this.resolveOrgVisibility(context),
              organizationId
            )
          ) {
            throw new SessionNotFoundError(sessionId);
          }
        },
        // A load refuses an archived session, but not one archived while it
        // loads, and a worker still connected is reused without a load.
        assertDeliverable: () => {
          if (DroidRequestHandler.isSessionArchived(sessionId)) {
            throw new SessionNotFoundError(sessionId);
          }
        },
        // The scan and the load outlast the check on arrival, and the
        // transcript may since name an organization this caller cannot see.
        openSession: async () => {
          const worker = await this.connectedTargetSessionClient(
            context,
            sessionId
          );
          await this.assertSessionAccessibleForOrganization(context, sessionId);
          return worker;
        },
      }),
    };
  }

  /**
   * Starts firing check-ins. The server calls it once restored prompts are
   * back and workers can launch, since a fire reads the one and opens the
   * other.
   */
  startCheckInTimers(): void {
    if (canMachineScheduleCrons(this.machineType)) this.checkInTimers?.start();
  }

  /**
   * Milliseconds until the next loop boundary or check-in; null for neither.
   * Undefined when the loops could not all be read: a check-in alone could
   * report a later alarm than an unread loop's, so the stored one is kept.
   */
  getCronWakeInMs(): number | null | undefined {
    const cronWake = this.cronRegistry.getWakeInMs();
    if (cronWake === undefined) return undefined;
    const wakes = [cronWake, this.checkInTimers?.getWakeInMs() ?? null].filter(
      (wakeInMs) => wakeInMs !== null
    );
    return wakes.length > 0 ? Math.min(...wakes) : null;
  }

  startCronRuntime(): void {
    if (canMachineScheduleCrons(this.machineType)) {
      this.cronRuntime.start();
    }
  }

  /** Opens a delivery target with its persisted settings and normal permissions. */
  connectedTargetSessionClient(
    context: IAuthedDaemonConnection,
    sessionId: string
  ): Promise<DroidClient> {
    return this.loadClientForDelivery(context, { sessionId, mcpServers: [] });
  }

  private loadClientForDelivery(
    context: IAuthedDaemonConnection,
    params: Omit<DaemonLoadSessionRequest['params'], 'token'>,
    recovery?: SessionLoadRecovery
  ): Promise<DroidClient> {
    const { sessionId } = params;
    const namedOrigin = this.namedSessionOrigin(
      context,
      params.sessionOriginHint
    );
    return this.sessionLoads.clientForDelivery(context, sessionId, {
      originHint: () =>
        this.sessionClientToldToWorker(
          sessionId,
          context,
          namedOrigin,
          undefined
        ).client.sessionOriginHint,
      failedClient: recovery?.failedClient,
      afterWait: () =>
        this.assertSessionAccessibleForOrganization(context, sessionId),
      load: () => this.handleLoadSession(context, params, { recovery }),
    });
  }

  private async startAutomationRunSession({
    automation,
    context,
    triggerSource,
    chainSource,
    upstreamContext,
    reservationId,
    sessionId,
  }: {
    automation: ValidAutomationDescriptor;
    context: IAuthedDaemonConnection;
    triggerSource: HeadlessAutomationRunTriggerSource;
    chainSource: AutomationChainSource | undefined;
    upstreamContext: UpstreamRunContextInput | undefined;
    reservationId: string | undefined;
    sessionId: string;
  }): Promise<{ sessionId: string }> {
    const automationId = automation.id;
    const prompt = await readAutomationRunPrompt(automation);

    // Loose frontmatter string -> enum; unrecognized values are dropped so the
    // session falls back to its default effort resolution.
    const automationReasoningEffort = parseReasoningEffort(
      automation.config.reasoningEffort
    );
    // The automation's scaffold (HEARTBEAT.md, VISUAL.html, memory/, reports/)
    // always lives at `automation.path`. The run session cwd defaults to that
    // same directory, but when the automation configures an explicit
    // `workingDirectory` we run from there instead, keeping scaffold
    // bookkeeping anchored to `automation.path`.
    const [{ cwd, scaffoldReminder }] = await Promise.all([
      resolveAutomationRunContext(automation),
      ensureAutomationVisualFile(automation.path, automation.config.name),
    ]);

    // Same substitution the RPC path applies, for the scheduler's own runs:
    // a BYOK model removed from settings after the automation was written
    // would otherwise reach the agent and abort the turn at send time.
    // Resolved against the run's own cwd so a project-scoped model counts as
    // configured here exactly as it will at send time, which is why this waits
    // on the run context above.
    const { model: automationModel, modelFallback } =
      await resolveAutomationRunModel(automation.config.model, cwd);
    if (modelFallback) {
      // The requested id is deliberately absent: a BYOK model id embeds a name
      // the user typed, and user-generated content must not reach daemon logs
      // or telemetry. The reason code is what an operator needs; the id itself
      // travels to the run record, which only the run's owner reads.
      logWarn(
        '[Daemon] Automation headless run: configured model does not resolve on this machine; running on the default model',
        {
          automationId,
          reason: modelFallback.reason,
          source: triggerSource,
        }
      );
      // Nobody is watching a scheduled run, so the substitution has to survive
      // until the owner opens run history. The terminal outcome writer merges
      // over this record rather than replacing it.
      recordRunModelFallback(automation.path, sessionId, modelFallback);
    }

    // Scheduled automation runs are headless: there is no user to approve
    // permission prompts, so the daemon's permission requests would just
    // time out / be cancelled, leaving the agent unable to call Execute,
    // Edit, Create, etc. (the very tools an automation needs to update
    // VISUAL.html and memory). Run with --skip-permissions-unsafe so the
    // CLI auto-approves every tool. Cannot be combined with --auto.
    const automationTags = [
      buildAutomationRunTag({
        triggerSource,
        automationId,
        automationUuid: automation.config.id,
        automationName: automation.config.name,
        templateId: automation.config.templateId,
        // The backend's session-status handler reads the lineage off this
        // tag to record the run as chain-started ("Started by ...") and
        // the receipt to release the dispatcher's target reservation.
        chainSource,
        reservationId,
      }),
    ];
    const transport = this.createAgentTransport(
      await this.buildAgentLaunch({
        cwd,
        context,
        sourceSessionId: sessionId,
        skipPermissionsUnsafe: true,
      })
    );
    const client = this.createDroidClient({
      transport,
      sessionInitTimeout: AUTOMATION_SESSION_INIT_TIMEOUT_MS,
    });
    let cleanup: SessionCleanup | undefined;
    let actualSessionId: string | undefined;
    let endStartup: (() => Promise<void>) | undefined;

    try {
      endStartup = await this.admitAgentStart(
        cwd,
        client,
        SessionStartKind.Other
      );
      await this.connectDroidTransport({
        transport,
        context,
        sourceSessionId: sessionId,
      });

      const response = await client.initializeSession({
        machineId: LOCAL_MACHINE_ID,
        sessionId,
        heldBySender: this.droidRegistry.heldBySender,
        cwd,
        skipPermissionsUnsafe: true,
        // The run itself auto-approves via --skip-permissions-unsafe, but the
        // persisted session settings outlive the run: follow-ups reload the
        // session without that flag, and at the machine-default autonomy (Off)
        // the automation tag auto-rejects every permission prompt, silently
        // cancelling tools. Persist High so follow-ups behave like missions.
        interactionMode: DroidInteractionMode.Auto,
        autonomyLevel: AutonomyLevel.High,
        // Scheduled runs auto-submit their prompt on spawn, so the first agent
        // turn would otherwise race MCP server startup and miss tools from
        // slow-loading (e.g. OAuth) servers. Gate the first turn on MCP load so
        // the full toolset is present.
        blockOnStartupLoad: true,
        ...(automationModel ? { modelId: automationModel } : {}),
        ...(automationReasoningEffort
          ? { reasoningEffort: automationReasoningEffort }
          : {}),
        // Team session privacy (HEARTBEAT.md frontmatter) maps to an
        // org-visible session doc; absent = private.
        ...(automation.config.sessionPrivacy ===
        SlackAutomationSessionPrivacy.Team
          ? { privacyLevel: 'organization' as const }
          : {}),
        sessionSource: {
          platform: SessionPlatform.Automation,
          automationId: automation.config.id ?? automation.id,
          computerId: '',
        },
        tags: automationTags,
      });

      if (response.error) {
        throw new MetaError('Failed to initialize automation session', {
          code: response.error.code,
          message: response.error.message,
        });
      }

      const result = InitializeSessionResultSchema.parse(response.result);
      actualSessionId = result.sessionId;

      cleanup = DroidRequestHandler.combineCleanups(
        this.setupEventForwarding(client, actualSessionId)
      );
      await this.droidRegistry.registerClient({
        sessionId: actualSessionId,
        droidClient: client,
        connection: context,
        cleanupFn: cleanup,
        cwd,
        skipPermissionsUnsafe: true,
        // The registry's inactivity timer is extended only by worker
        // notifications and is not sleep-aware: on a Mac that sleeps longer
        // than the timeout mid-run it fires the instant the machine wakes
        // and tears the run down. Nobody is attached to a scheduled run for
        // it to guard, and the run already closes itself at the idle
        // boundary (setupAutomationOutcomeTracking), with an awake-time cap
        // there for a worker that never goes idle.
        disableInactivityTimeout: true,
      });

      this.droidRegistry.setMessagesCount(
        actualSessionId,
        result.session.messages.length
      );

      const workstreamId = getAutomationWorkstreamId(automation.config);
      const outcomeRuleEnabled = getFlag(
        FactoryFeatureFlags.AutomationRunOutcomeRule
      );
      // Same flag that registers the file tools in the run's session, so
      // the rule never names a tool the run does not have.
      const memoryToolsEnabled = getFlag(
        FactoryFeatureFlags.AutomationMemoryTools
      );
      const visualReminder = await buildAutomationRunVisualReminder({
        automation,
        callsite: 'dispatchAutomationRun',
        outcomeRuleEnabled,
      });

      const automationSystemReminder = [
        SYSTEM_REMINDER_START,
        ...buildAutomationRunReminderLines({
          automationName: automation.config.name,
          triggerPhrase: AUTOMATION_RUN_REMINDER_TRIGGER_PHRASE[triggerSource],
          ...(upstreamContext?.sourceAutomationName !== undefined
            ? { sourceAutomationName: upstreamContext.sourceAutomationName }
            : {}),
          workstreamId,
          outcomeRuleEnabled,
          memoryToolsEnabled,
        }),
        SYSTEM_REMINDER_END,
      ].join('\n');
      // The source run's outcome and output are fenced after the automation's
      // own instructions as untrusted data, exactly as the backend's run
      // workflow lays them out for a run it starts itself: the block's lines
      // follow the instructions, a blank line between them.
      const runBody = upstreamContext?.triggerContext
        ? [
            prompt,
            ...buildRunTriggerContextBlock({
              triggerSource,
              triggerContext: upstreamContext.triggerContext,
              ...(upstreamContext.sourceAutomationName !== undefined
                ? {
                    sourceAutomationName: upstreamContext.sourceAutomationName,
                  }
                : {}),
            }),
          ].join('\n')
        : prompt;

      // Capture baseline + attach watcher BEFORE addUserMessage so a
      // fast Thinking->Idle can't fire before we listen and the agent
      // can't mutate VISUAL.* between baseline and snapshot.
      const visualBaseline = await AutomationSyncService.captureVisualBaseline(
        automation.path
      );

      await this.setupAutomationOutcomeTracking({
        client,
        sessionId: actualSessionId,
        info: {
          automationId,
          automationPath: automation.path,
          automationUuid: automation.config.id,
          outcome: {
            kind: 'run',
            executionLocation: 'local',
            triggerSource,
            ...(chainSource ? { chainSource } : {}),
            ...(reservationId !== undefined ? { reservationId } : {}),
            visualBaseline,
          },
        },
      });

      await client.addUserMessage({
        text: `${scaffoldReminder}${automationSystemReminder}\n${visualReminder}\n${runBody}`,
      });

      try {
        const titleSessionId = actualSessionId;
        await DroidRequestHandler.enqueueSessionOperation(
          this.sessionRequestLanes.rename,
          titleSessionId,
          () =>
            this.applyManualSessionTitle(
              titleSessionId,
              `[Automation] ${automation.config.name}`
            )
        );
      } catch (titleError) {
        logWarn(
          '[Daemon] Automation failed to set scheduled-run session title',
          {
            sessionId: actualSessionId,
            cause: titleError,
          }
        );
      }

      logInfo('[Daemon] Automation headless run dispatched', {
        automationId,
        sessionId: actualSessionId,
        source: triggerSource,
        value: automation.config.name,
      });

      return { sessionId: actualSessionId };
    } catch (error) {
      // Once registered, unregister through the registry: its SessionClosed
      // event is what settles the outcome tracker and the run-duration cap
      // and drops the run from the active list. Registered without the
      // inactivity reaper, the stale entry would otherwise stand until the
      // cap and count against the scheduler's concurrency cap the whole
      // time. The run is session-backed from registration on, so its failure
      // is stamped on the session (before the close, so the close-time
      // backstop keeps the dispatch error as the reason) and the error
      // rethrown carries the session id so the poller does not persist a
      // second, session-less dispatch-failure record for the same run. The
      // automation's files were already read and its scaffold written by
      // this point, so of the poller's dispatch-failure splits only the
      // request timeout still applies here.
      if (
        actualSessionId &&
        this.droidRegistry.hasDroidClient(actualSessionId)
      ) {
        this.automationSyncService.recordDispatchFailureAfterRegistration(
          actualSessionId,
          error instanceof TimeoutError
            ? 'dispatch_timed_out'
            : 'dispatch_exception',
          error instanceof Error ? error.message : undefined
        );
        await this.droidRegistry.unregisterDroidClient(actualSessionId);
        throw new MetaError(
          'Automation dispatch failed after the run session was registered',
          { sessionId: actualSessionId, cause: error }
        );
      }
      if (cleanup) {
        cleanup({ resumesPendingTools: false });
      }
      throw error;
    } finally {
      await endStartup?.();
    }
  }

  /**
   * Persist a local pre-session run failure (dispatch failure or missed
   * schedule) as a run record via the backend (the daemon has no direct
   * Firestore access). Resolves the automation's stable UUID from local
   * discovery so the record joins the same way session-backed runs do.
   * Best-effort: never throws — the metric is the source of truth and
   * persistence must not break the poller.
   */
  async recordAutomationDispatchFailure(
    automationId: string,
    reason: AutomationPreSessionFailureReason,
    basePath: string,
    errorMessage?: string
  ): Promise<void> {
    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) => a.id === automationId
      );
      const automationUuid = automation?.config?.id;
      if (!automationUuid) {
        logWarn('[Daemon] Cannot record dispatch failure: unknown automation', {
          automationId,
          reason,
        });
        return;
      }
      try {
        await recordRunFailureToBackend(
          automationUuid,
          {
            failureReason: reason,
            triggerSource: 'scheduled',
            // Dispatch failures happen before a run is placed anywhere else,
            // so this daemon's machine is by definition where they occurred.
            executionLocation: 'local',
            ...(errorMessage ? { errorMessage } : {}),
          },
          this.apiBaseUrl,
          this.runtimeAuthConfig
        );
      } catch (error) {
        logWarn(
          '[Daemon] Automation dispatch-failure record dropped by backend',
          {
            automationId,
            reason,
            cause: error,
          }
        );
        // Only a report that reached the POST and was dropped counts as a
        // rejection; discovery failures above stay log-only. Expected zero;
        // alertable (AUT-1987). `reason` is set from the local report rather
        // than the error metadata so network-level drops (no MetaError) keep
        // the report's own class instead of degrading to `workflow_failed`.
        Metrics.addToCounter(Metric.AUTOMATION_RUN_FAILURE_REPORT_REJECTED, 1, {
          ...buildAutomationRunFailureLabels({
            executionLocation: 'local',
            triggerSource: 'scheduled',
            error,
          }),
          reason,
        });
      }
    } catch (error) {
      logWarn('[Daemon] Automation failed to record dispatch failure', {
        automationId,
        reason,
        cause: error,
      });
    }
  }

  /**
   * Persist a non-run automation lifecycle event (AUT-1537) via the backend
   * (skip / degrade). Resolves the automation's stable UUID from local
   * discovery, like `recordAutomationDispatchFailure`. Best-effort: never
   * throws — the metric/status is the source of truth and persistence must not
   * break the poller.
   */
  async recordAutomationEvent(
    automationId: string,
    event: {
      eventType: string;
      reason?: string;
      executionLocation?: 'local' | 'remote';
      triggerSource?: string;
      consecutiveFailureCount?: number;
      occurredAt?: number;
      eventId?: string;
    },
    basePath: string
  ): Promise<void> {
    // Events only feed the backend's run history, which airgap cannot reach.
    if (this.runtimeAuthConfig.airgapEnabled) return;
    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) => a.id === automationId
      );
      const automationUuid = automation?.config?.id;
      if (!automationUuid) {
        logWarn('[Daemon] Cannot record event: unknown automation', {
          automationId,
          type: event.eventType,
        });
        return;
      }
      await recordAutomationEventToBackend(
        automationUuid,
        event,
        this.apiBaseUrl,
        this.runtimeAuthConfig
      );
    } catch (error) {
      logWarn('[Daemon] Failed to record automation event', {
        automationId,
        type: event.eventType,
        cause: error,
      });
    }
  }

  /**
   * Persist catch-up dispatch timing (AUT-1537) for a scheduled run via the
   * backend, keyed by `sessionId`. Resolves the automation's stable UUID from
   * local discovery. Best-effort: never throws.
   */
  async recordAutomationCatchUpContext(
    automationId: string,
    context: {
      sessionId: string;
      scheduledFor: number;
      dispatchLagMs: number;
      catchUp: boolean;
      missedSlots?: number;
    },
    basePath: string
  ): Promise<void> {
    // Catch-up context only feeds the backend's run history; see above.
    if (this.runtimeAuthConfig.airgapEnabled) return;
    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) => a.id === automationId
      );
      const automationUuid = automation?.config?.id;
      if (!automationUuid) {
        logWarn('[Daemon] Automation cannot record catch-up context: unknown', {
          automationId,
        });
        return;
      }
      await recordRunCatchUpToBackend(
        automationUuid,
        context,
        this.apiBaseUrl,
        this.runtimeAuthConfig
      );
    } catch (error) {
      logWarn('[Daemon] Automation failed to record catch-up context', {
        automationId,
        cause: error,
      });
    }
  }

  /** Keep validation diagnostics as data before any transport clones them. */
  private static validationErrorData(error: ZodError): {
    name: string;
    issues: unknown[];
  } {
    return {
      name: error.name,
      issues: error.issues.map((issue) => {
        switch (issue.code) {
          case 'invalid_union':
            return {
              ...issue,
              unionErrors: issue.unionErrors.map((unionError) =>
                DroidRequestHandler.validationErrorData(unionError)
              ),
            };
          case 'invalid_arguments':
            return {
              ...issue,
              argumentsError: DroidRequestHandler.validationErrorData(
                issue.argumentsError
              ),
            };
          case 'invalid_return_type':
            return {
              ...issue,
              returnTypeError: DroidRequestHandler.validationErrorData(
                issue.returnTypeError
              ),
            };
          default:
            return issue;
        }
      }),
    };
  }

  protected async dispatch(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest,
    envelopeSpan?: Span
  ): Promise<BaseResponse> {
    const requestId = String(request.id);
    const parseResult = DaemonRequestSchema.safeParse(request);
    if (!parseResult.success) {
      return {
        type: 'response',
        id: requestId,
        error: {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: 'Invalid request params',
          data: DroidRequestHandler.validationErrorData(parseResult.error),
        },
      };
    }
    const daemonRequest = parseResult.data;
    const arrivedAt = Date.now();
    const sessionId = tryExtractSessionId(daemonRequest.params);
    // Resolved once: the connection's visibility does not change while the
    // request waits, and resolving it again (a customer Prem lookup, say)
    // could stall the recheck past the admission wait. The transcript the
    // recheck re-reads is what may have changed.
    let orgVisibility: Promise<ActiveOrgVisibility> | undefined;
    const visibility = () => {
      orgVisibility ??= this.resolveOrgVisibility(context);
      return orgVisibility;
    };
    const check = this.assertRequestSessionsAccessible(
      context,
      daemonRequest,
      sessionId,
      visibility
    );
    const admission =
      sessionId === undefined
        ? undefined
        : this.admitSessionRequest(sessionId, check, () =>
            this.assertRequestSessionsAccessible(
              context,
              daemonRequest,
              sessionId,
              visibility
            )
          );
    const access = admission?.access ?? check;
    // Every session request waits here; only a message's and a load's wait
    // is a phase.
    const accessFailed =
      admission !== undefined &&
      (await (daemonRequest.method === DaemonDroidMethod.ADD_USER_MESSAGE ||
      daemonRequest.method === DaemonDroidMethod.LOAD_SESSION ||
      daemonRequest.method === DaemonDroidMethod.LOAD_SESSION_PAGE
        ? OtelTracing.traceDaemonRpcPhase(
            DaemonRpcPhase.Admission,
            () => admission.failed
          )
        : admission.failed));
    const run = () =>
      this.dispatchValidatedRequest(
        context,
        daemonRequest,
        access,
        visibility,
        arrivedAt,
        envelopeSpan
      );
    // A request that failed its check answers now rather than after an
    // earlier request's handler in its lane.
    if (accessFailed) {
      return run();
    }
    // An await between admission and joining a lane would let a later request
    // join first.
    switch (daemonRequest.method) {
      case DaemonDroidMethod.UPDATE_SESSION_SETTINGS:
        return DroidRequestHandler.enqueueSessionOperation(
          this.sessionRequestLanes.settings,
          daemonRequest.params.sessionId,
          run
        );
      case DaemonDroidMethod.ARCHIVE_SESSION:
      case DaemonDroidMethod.UNARCHIVE_SESSION:
        return DroidRequestHandler.enqueueSessionOperation(
          this.sessionRequestLanes.archive,
          daemonRequest.params.sessionId,
          run
        );
      case DaemonDroidMethod.CHANGE_WORKING_DIRECTORY:
        return DroidRequestHandler.enqueueSessionOperation(
          this.sessionRequestLanes.cwd,
          daemonRequest.params.sessionId,
          run
        );
      case DaemonDroidMethod.RENAME_SESSION:
        return DroidRequestHandler.enqueueSessionOperation(
          this.sessionRequestLanes.rename,
          daemonRequest.params.sessionId,
          run
        );
      default:
        return run();
    }
  }

  private async dispatchValidatedRequest(
    context: IAuthedDaemonConnection,
    daemonRequest: DaemonRequest,
    access: Promise<void>,
    visibility: () => Promise<ActiveOrgVisibility>,
    arrivedAt: number,
    envelopeSpan?: Span
  ): Promise<BaseResponse> {
    const requestId = String(daemonRequest.id);
    const sharedSession = getSharedSessionScope(context.user);
    try {
      await access;
      if (
        sharedSession &&
        daemonRequest.method === DaemonDroidMethod.INITIALIZE_SESSION
      ) {
        this.assertSharedSessionInitializeAllowed(sharedSession);
      }

      switch (daemonRequest.method) {
        case DaemonDroidMethod.INITIALIZE_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleInitializeSession(context, {
              ...daemonRequest,
              params: {
                ...daemonRequest.params,
                clientCapabilities:
                  DroidRequestHandler.declaredClientCapabilities(
                    context,
                    daemonRequest.params.clientCapabilities
                  ),
              },
            }),
          };
        case DaemonDroidMethod.LOAD_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleLoadSession(
              context,
              {
                ...daemonRequest.params,
                clientCapabilities:
                  DroidRequestHandler.declaredClientCapabilities(
                    context,
                    daemonRequest.params.clientCapabilities
                  ),
              },
              envelopeSpan
                ? {
                    onWorkerDisposition: (worker) => {
                      envelopeSpan.setAttributes({
                        [SpanAttribute.FACTORY_DAEMON_LOAD_SESSION_WORKER]:
                          worker,
                      });
                    },
                  }
                : undefined
            ),
          };
        case DaemonDroidMethod.LOAD_SESSION_PAGE:
          await this.handleLoadSession(
            context,
            {
              ...daemonRequest.params,
              clientCapabilities:
                DroidRequestHandler.declaredClientCapabilities(
                  context,
                  daemonRequest.params.clientCapabilities
                ),
            },
            {
              pageRequestId: requestId,
              onWorkerDisposition: (worker) => {
                envelopeSpan?.setAttributes({
                  [SpanAttribute.FACTORY_DAEMON_LOAD_SESSION_WORKER]: worker,
                });
              },
            }
          );
          return {
            type: 'response',
            id: requestId,
            result: { accepted: true },
          };
        case DaemonDroidMethod.ADD_USER_MESSAGE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAddUserMessage(context, daemonRequest),
          };
        case DaemonDroidMethod.ADMIT_SESSION_EVENT:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAdmitSessionEvent(context, daemonRequest),
          };
        case DaemonDroidMethod.RESOLVE_QUEUED_USER_MESSAGE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleResolveQueuedUserMessage(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.ANSWER_ELICITATION:
          return {
            type: 'response',
            id: requestId,
            result: this.handleAnswerElicitation(context, daemonRequest.params),
          };
        case DaemonDroidMethod.INTERRUPT_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleInterruptSession(daemonRequest),
          };
        case DaemonDroidMethod.CLOSE_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCloseSession(daemonRequest),
          };
        case DaemonDroidMethod.KILL_WORKER_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleKillWorkerSession(daemonRequest),
          };
        case DaemonDroidMethod.LIST_OPENED_SESSIONS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListOpenedSessions(context, daemonRequest),
          };
        case DaemonDroidMethod.LIST_AVAILABLE_SESSIONS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListAvailableSessions(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.LIST_MODELS:
          return {
            type: 'response',
            id: requestId,
            result: await DroidRequestHandler.handleListModels(daemonRequest),
          };
        case DaemonDroidMethod.GET_SESSION_MESSAGES:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetSessionMessages(daemonRequest),
          };
        case DaemonDroidMethod.GET_MESSAGE_BLOCKS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetMessageBlocks(daemonRequest),
          };
        case DaemonDroidMethod.GET_SESSION_TURN_OUTCOME:
          return {
            type: 'response',
            id: requestId,
            result:
              await DroidRequestHandler.handleGetSessionTurnOutcome(
                daemonRequest
              ),
          };
        case DaemonDroidMethod.UPDATE_SESSION_SETTINGS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUpdateSessionSettings(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.CHANGE_WORKING_DIRECTORY:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleChangeWorkingDirectory(daemonRequest),
          };
        case DaemonDroidMethod.VALIDATE_WORKING_DIRECTORY:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleValidateWorkingDirectory(daemonRequest),
          };
        case DaemonDroidMethod.CHECK_FOLDER_TRUST:
          return {
            type: 'response',
            id: requestId,
            result: await getDaemonFolderTrust().checkFolderTrust(
              resolveWorkingDirectory(daemonRequest.params.path)
            ),
          };
        case DaemonDroidMethod.TRUST_FOLDER:
          return {
            type: 'response',
            id: requestId,
            result: await getDaemonFolderTrust().trustFolder(
              resolveWorkingDirectory(daemonRequest.params.path)
            ),
          };
        case DaemonDroidMethod.INSPECT_MISSION_READINESS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleInspectMissionReadiness(daemonRequest),
          };
        case DaemonDroidMethod.ACKNOWLEDGE_MISSION_READINESS_WARNING:
          return {
            type: 'response',
            id: requestId,
            result:
              await this.handleAcknowledgeMissionReadinessWarning(
                daemonRequest
              ),
          };
        case DaemonDroidMethod.GET_MCP_CONFIG:
        case DaemonDroidMethod.UPDATE_MCP_CONFIG:
          throw new MetaError(
            'MCP config management not implemented in daemon'
          );
        case DaemonDroidMethod.TOGGLE_MCP_SERVER:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleToggleMcpServer(daemonRequest),
          };
        case DaemonDroidMethod.REFRESH_CONNECTOR_TOOL_CATALOG:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleRefreshConnectorToolCatalog(context),
          };
        case DaemonDroidMethod.AUTHENTICATE_MCP_SERVER:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAuthenticateMcpServer(daemonRequest),
          };
        case DaemonDroidMethod.CANCEL_MCP_AUTH:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCancelMcpAuth(daemonRequest),
          };
        case DaemonDroidMethod.CLEAR_MCP_AUTH:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleClearMcpAuth(daemonRequest),
          };
        case DaemonDroidMethod.LIST_FILES:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListFiles(
              daemonRequest,
              getWorkspaceAccessScope(sharedSession)
            ),
          };
        case DaemonDroidMethod.SEARCH_FILES:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleSearchFiles(
              daemonRequest,
              getWorkspaceAccessScope(sharedSession)
            ),
          };
        case DaemonDroidMethod.RESOLVE_FILE_LINKS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleResolveFileLinks(
              daemonRequest,
              getWorkspaceAccessScope(sharedSession)
            ),
          };
        case DaemonDroidMethod.ADD_MCP_SERVER:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAddMcpServer(daemonRequest),
          };
        case DaemonDroidMethod.REMOVE_MCP_SERVER:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleRemoveMcpServer(daemonRequest),
          };
        case DaemonDroidMethod.LIST_MCP_REGISTRY:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListMcpRegistry(daemonRequest),
          };
        case DaemonDroidMethod.LIST_MCP_TOOLS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListMcpTools(context, daemonRequest),
          };
        case DaemonDroidMethod.LIST_MCP_SERVERS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListMcpServers(
              context,
              daemonRequest,
              getWorkspaceAccessScope(sharedSession)
            ),
          };
        case DaemonDroidMethod.TOGGLE_MCP_TOOL:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleToggleMcpTool(daemonRequest),
          };
        case DaemonDroidMethod.SUBMIT_MCP_AUTH_CODE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleSubmitMcpAuthCode(daemonRequest),
          };
        case DaemonDroidMethod.SUBMIT_MCP_AUTH_ERROR:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleSubmitMcpAuthError(daemonRequest),
          };
        case DaemonDroidMethod.SEARCH_SESSIONS:
          return await this.handleSearchSessions(context, daemonRequest);
        case DaemonDroidMethod.CANCEL_SEARCH_SESSIONS:
          return {
            type: 'response',
            id: requestId,
            result: this.handleCancelSearchSessions(context, daemonRequest),
          };
        case DaemonDroidMethod.ARCHIVE_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleArchiveSession(context, daemonRequest),
          };
        case DaemonDroidMethod.UNARCHIVE_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUnarchiveSession(daemonRequest, arrivedAt),
          };
        case DaemonDroidMethod.RENAME_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleRenameSession(context, daemonRequest),
          };
        case DaemonDroidMethod.LIST_SKILLS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListSkills(context, daemonRequest),
          };
        case DaemonDroidMethod.SET_SKILL_DISABLED:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleSetSkillDisabled(daemonRequest),
          };
        case DaemonDroidMethod.LIST_COMMANDS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListCommands(daemonRequest),
          };
        case DaemonDroidMethod.LIST_AVAILABLE_PLUGINS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListAvailablePlugins(daemonRequest),
          };
        case DaemonDroidMethod.LIST_INSTALLED_PLUGINS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListInstalledPlugins(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.INSTALL_PLUGIN:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleInstallPlugin(daemonRequest),
          };
        case DaemonDroidMethod.UNINSTALL_PLUGIN:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUninstallPlugin(daemonRequest),
          };
        case DaemonDroidMethod.SET_PLUGIN_ENABLED:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleSetPluginEnabled(daemonRequest),
          };
        case DaemonDroidMethod.UPDATE_PLUGIN:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUpdatePlugin(daemonRequest),
          };
        case DaemonDroidMethod.LIST_MARKETPLACES:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListMarketplaces(daemonRequest),
          };
        case DaemonDroidMethod.ADD_MARKETPLACE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAddMarketplace(daemonRequest),
          };
        case DaemonDroidMethod.REMOVE_MARKETPLACE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleRemoveMarketplace(daemonRequest),
          };
        case DaemonDroidMethod.UPDATE_MARKETPLACE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUpdateMarketplace(daemonRequest),
          };
        case DaemonDroidMethod.SUBMIT_BUG_REPORT:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleSubmitBugReport(daemonRequest),
          };
        case DaemonDroidMethod.LIST_AUTOMATIONS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListAutomations(daemonRequest),
          };
        case DaemonDroidMethod.RUN_AUTOMATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleRunAutomation(daemonRequest),
          };
        case DaemonDroidMethod.DISPATCH_AUTOMATION_RUN:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleDispatchAutomationRun(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.PAUSE_AUTOMATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handlePauseAutomation(daemonRequest),
          };
        case DaemonDroidMethod.RESUME_AUTOMATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleResumeAutomation(daemonRequest),
          };
        case DaemonDroidMethod.GET_AUTOMATION_HISTORY:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetAutomationHistory(daemonRequest),
          };
        case DaemonDroidMethod.GET_AUTOMATION_VISUAL:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetAutomationVisual(daemonRequest),
          };
        case DaemonDroidMethod.CREATE_AUTOMATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCreateAutomation(daemonRequest),
          };
        case DaemonDroidMethod.UPDATE_AUTOMATION_MODEL:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUpdateAutomationModel(daemonRequest),
          };
        case DaemonDroidMethod.UPDATE_AUTOMATION_PRIVACY:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUpdateAutomationPrivacy(daemonRequest),
          };
        case DaemonDroidMethod.UPDATE_AUTOMATION_PROMPT:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUpdateAutomationPrompt(daemonRequest),
          };
        case DaemonDroidMethod.UPDATE_AUTOMATION_SCHEDULE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUpdateAutomationSchedule(daemonRequest),
          };
        case DaemonDroidMethod.RENAME_AUTOMATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleRenameAutomation(daemonRequest),
          };
        case DaemonDroidMethod.DELETE_AUTOMATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleDeleteAutomation(daemonRequest),
          };
        case DaemonDroidMethod.FORK_AUTOMATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleForkAutomation(daemonRequest),
          };
        case DaemonDroidMethod.APPLY_AUTOMATION_CONFIG:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleApplyAutomationConfig(daemonRequest),
          };
        case DaemonDroidMethod.UPDATE_AUTOMATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleUpdateAutomation(daemonRequest),
          };
        case DaemonDroidMethod.AUTOMATION_MEMORY_LIST:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAutomationMemoryList(daemonRequest),
          };
        case DaemonDroidMethod.AUTOMATION_MEMORY_READ:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAutomationMemoryRead(daemonRequest),
          };
        case DaemonDroidMethod.AUTOMATION_MEMORY_EDIT:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAutomationMemoryEdit(daemonRequest),
          };
        case DaemonDroidMethod.AUTOMATION_RUN_OUTCOME_SET:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAutomationRunOutcomeSet(daemonRequest),
          };
        case DaemonDroidMethod.AUTOMATION_SKILLS_LIST:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAutomationSkillsList(daemonRequest),
          };
        case DaemonDroidMethod.AUTOMATION_FILE_READ:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAutomationFileRead(daemonRequest),
          };
        case DaemonDroidMethod.AUTOMATION_FILE_EDIT:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleAutomationFileEdit(daemonRequest),
          };
        case DaemonDroidMethod.LIST_CRONS:
          return {
            type: 'response',
            id: requestId,
            result: this.handleListCrons(context, daemonRequest),
          };
        case DaemonDroidMethod.CREATE_CRON:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCreateCron(daemonRequest),
          };
        case DaemonDroidMethod.UPDATE_CRON:
          return {
            type: 'response',
            id: requestId,
            result: this.handleUpdateCron(daemonRequest),
          };
        case DaemonDroidMethod.DELETE_CRON:
          return {
            type: 'response',
            id: requestId,
            result: this.handleDeleteCron(daemonRequest),
          };
        case DaemonDroidMethod.CREATE_SESSION_GOAL:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCreateSessionGoal(context, daemonRequest),
          };
        case DaemonDroidMethod.CANCEL_SESSION_GOAL:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCancelSessionGoal(context, daemonRequest),
          };
        // The cron `held` state is retired, but both requests are still
        // shipped protocol surface and older clients send them on session
        // leave and load. They are served as no-ops so those clients keep
        // working; nothing is held or resumed.
        case DaemonDroidMethod.HOLD_SESSION_CRONS:
          return {
            type: 'response',
            id: requestId,
            result: { heldCount: 0 } satisfies DaemonHoldSessionCronsResult,
          };
        case DaemonDroidMethod.RESUME_SESSION_CRONS:
          return {
            type: 'response',
            id: requestId,
            result: {
              resumedCount: 0,
            } satisfies DaemonResumeSessionCronsResult,
          };
        case DaemonDroidMethod.LIST_GIT_BRANCHES:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListGitBranches(daemonRequest),
          };
        case DaemonDroidMethod.GET_CHECKOUT_METADATA:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetCheckoutMetadata(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.CHECKOUT_GIT_BRANCH:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCheckoutGitBranch(daemonRequest),
          };
        case DaemonDroidMethod.GET_GIT_BRANCH_DIVERGENCE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetGitBranchDivergence(daemonRequest),
          };
        case DaemonDroidMethod.GET_FOLDER_STARTER_SIGNALS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetFolderStarterSignals(daemonRequest),
          };
        case DaemonDroidMethod.GET_MISSION_AGENT_ROSTER:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetMissionAgentRoster(daemonRequest),
          };
        case DaemonDroidMethod.LIST_SUBAGENT_SESSION_IDS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListSubagentSessionIds(
              daemonRequest,
              await visibility()
            ),
          };
        case DaemonDroidMethod.OBSERVE_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: this.handleObserveSession(context, daemonRequest),
          };
        case DaemonDroidMethod.RECORD_MISSION_AGENT_TITLE:
          return {
            type: 'response',
            id: requestId,
            result: this.handleRecordMissionAgentTitle(daemonRequest),
          };
        case DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleResolvePullRequestStatuses(daemonRequest, {
              isSharedSessionMember: Boolean(sharedSession),
            }),
          };
        case DaemonDroidMethod.GET_GIT_DIFF:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetGitDiff(
              daemonRequest,
              getWorkspaceAccessScope(sharedSession)
            ),
          };
        case DaemonDroidMethod.GIT_PUSH:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGitPush(daemonRequest),
          };
        case DaemonDroidMethod.GIT_COMMIT:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGitCommit(daemonRequest),
          };
        case DaemonDroidMethod.CREATE_PR:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCreatePR(daemonRequest),
          };
        case DaemonDroidMethod.GET_SEMANTIC_DIFF_CACHE:
          return {
            type: 'response',
            id: requestId,
            result:
              DroidRequestHandler.handleGetSemanticDiffCache(daemonRequest),
          };
        case DaemonDroidMethod.SAVE_SEMANTIC_DIFF_CACHE:
          return {
            type: 'response',
            id: requestId,
            result:
              DroidRequestHandler.handleSaveSemanticDiffCache(daemonRequest),
          };
        case DaemonDroidMethod.GENERATE_SEMANTIC_DIFF:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGenerateSemanticDiff(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.START_PULL_REQUEST_LAYER_MANIFEST_GENERATION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleStartPullRequestLayerManifestGeneration(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.GET_PROXY_TOKEN:
          return {
            type: 'response',
            id: requestId,
            result: DroidRequestHandler.handleGetProxyToken(),
          };
        case DaemonDroidMethod.GET_WORKSPACE_FILE_CONTENT:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetWorkspaceFileContent(
              daemonRequest,
              getWorkspaceAccessScope(sharedSession)
            ),
          };
        case DaemonDroidMethod.GET_TRANSCRIPT_MEDIA:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetTranscriptMedia(daemonRequest),
          };
        case DaemonDroidMethod.WRITE_WORKSPACE_FILE_CONTENT:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleWriteWorkspaceFileContent(
              daemonRequest,
              getWorkspaceAccessScope(sharedSession)
            ),
          };
        case DaemonDroidMethod.LIST_SHARED_FOLDER:
          return {
            type: 'response',
            id: requestId,
            result: await listSharedFolder({
              root: await this.resolveLocalSharedFolder(
                context,
                daemonRequest.params.sessionId
              ),
              sessionId: daemonRequest.params.sessionId,
              limit: daemonRequest.params.limit,
              pathPrefix: daemonRequest.params.pathPrefix,
            }),
          };
        case DaemonDroidMethod.WRITE_SHARED_FOLDER_FILE:
          return {
            type: 'response',
            id: requestId,
            result: await writeSharedFolderFile({
              root: await this.resolveLocalSharedFolder(
                context,
                daemonRequest.params.sessionId
              ),
              params: daemonRequest.params,
            }),
          };
        case DaemonDroidMethod.DELETE_SHARED_FOLDER_ENTRY:
          await deleteSharedFolderEntry({
            root: await this.resolveLocalSharedFolder(
              context,
              daemonRequest.params.sessionId
            ),
            sessionId: daemonRequest.params.sessionId,
            relativePath: daemonRequest.params.path,
          });
          return { type: 'response', id: requestId, result: {} };
        case DaemonDroidMethod.GET_GIT_DIFF_FILE_CONTENTS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetGitDiffFileContents(
              daemonRequest,
              getWorkspaceAccessScope(sharedSession)
            ),
          };
        case DaemonDroidMethod.PUSH_CWD_FILE_TO_URL:
          return {
            type: 'response',
            id: requestId,
            result: await this.handlePushCwdFileToUrl(daemonRequest),
          };
        case DaemonDroidMethod.PULL_URL_TO_CWD_FILE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handlePullUrlToCwdFile(daemonRequest),
          };
        case DaemonDroidMethod.GET_REWIND_INFO:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetRewindInfo(context, daemonRequest),
          };
        case DaemonDroidMethod.EXECUTE_REWIND:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleExecuteRewind(daemonRequest),
          };
        case DaemonDroidMethod.COMPACT_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCompactSession(daemonRequest),
          };
        case DaemonDroidMethod.FORK_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleForkSession(context, daemonRequest),
          };
        case DaemonDroidMethod.CHECK_SESSION_COPY:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCheckSessionCopy(context, daemonRequest),
          };
        case DaemonDroidMethod.SEND_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleSendSession(context, daemonRequest),
          };
        case DaemonDroidMethod.IMPORT_SESSION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleImportSession(
              context,
              daemonRequest,
              sharedSession
            ),
          };
        case DaemonDroidMethod.WARMUP_CACHE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleWarmupCache(daemonRequest),
          };
        case DaemonDroidMethod.GET_CONTEXT_BREAKDOWN:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetContextBreakdown(
              context,
              daemonRequest
            ),
          };
        case DaemonDroidMethod.GET_CONTEXT_STATS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleGetContextStats(context, daemonRequest),
          };
        case DaemonDroidMethod.LIST_TOOLS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListTools(context, daemonRequest),
          };
        case DaemonDroidMethod.KILL_BACKGROUND_PROCESS:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleKillBackgroundProcess(daemonRequest),
          };
        case DaemonDroidMethod.CLEAR_ATTENTION_REQUEST:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleClearAttentionRequest(daemonRequest),
          };
        case DaemonDroidMethod.ADD_MESSAGE_REACTION:
        case DaemonDroidMethod.REMOVE_MESSAGE_REACTION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleMessageReaction(context, daemonRequest),
          };
        case DaemonDroidMethod.LIST_WORKTREE_SETUP_PROFILES:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListWorktreeSetupProfiles(daemonRequest),
          };
        case DaemonDroidMethod.SAVE_WORKTREE_SETUP_PROFILE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleSaveWorktreeSetupProfile(daemonRequest),
          };
        case DaemonDroidMethod.DELETE_WORKTREE_SETUP_PROFILE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleDeleteWorktreeSetupProfile(daemonRequest),
          };
        case DaemonDroidMethod.LIST_MANAGED_WORKTREES:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListManagedWorktrees(daemonRequest),
          };
        case DaemonDroidMethod.CLEANUP_WORKTREE:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleCleanupWorktree(context, daemonRequest),
          };
        case DaemonDroidMethod.INSPECT_WORKTREE_DELETION:
          return {
            type: 'response',
            id: requestId,
            result: await this.handleInspectWorktreeDeletion(daemonRequest),
          };
        default: {
          throw new MetaError('Unsupported request contents', {
            method: daemonRequest.method,
          });
        }
      }
    } catch (thrown) {
      const failureSessionId = tryExtractSessionId(daemonRequest.params);
      let error = thrown;
      let classified = DroidRequestHandler.classifyHandlerError(
        thrown,
        context
      );
      // A worker can refuse a load or an initialize before either has
      // checked that the caller may see the session, and the refusal names
      // the worker. A caller that check turns away is told what it tells a
      // caller with no minimum.
      if (
        classified.refused &&
        failureSessionId &&
        (daemonRequest.method === DaemonDroidMethod.LOAD_SESSION ||
          daemonRequest.method === DaemonDroidMethod.LOAD_SESSION_PAGE ||
          daemonRequest.method === DaemonDroidMethod.INITIALIZE_SESSION)
      ) {
        error = await this.assertSessionAccessibleForOrganization(
          context,
          failureSessionId
        ).then(
          () => thrown,
          (denied: unknown) => denied
        );
        if (error !== thrown) {
          classified = DroidRequestHandler.classifyHandlerError(error, context);
        }
      }

      const { code, message, data: classifiedData, refused } = classified;
      // What the daemon itself says failed; `message` answers the client.
      const reason = refused
        ? message
        : error instanceof Error
          ? error.message
          : undefined;
      const declaresOwnErrorCode =
        METHODS_WITH_DECLARED_ERROR_CODES.has(daemonRequest.method) ||
        error instanceof SharedFolderRefusalError ||
        error instanceof TranscriptMediaRefusalError ||
        error instanceof RuntimeSettingsRefusalError ||
        error instanceof PreloadToolIdsRefusalError;
      // A droid's own code, forwarded on purpose, is declared by delegation.
      const declaredErrorCode = refused
        ? code
        : error instanceof ForwardedDroidRpcError
          ? error.code
          : error instanceof MetaError && declaresOwnErrorCode
            ? resolveJsonRpcErrorCode(error.metadata?.code)
            : undefined;
      const responseCode = declaredErrorCode ?? code;
      const data =
        classifiedData !== undefined
          ? classifiedData
          : error instanceof MetaError && declaresOwnErrorCode
            ? withoutJsonRpcErrorCodeMetadata(error.metadata)
            : undefined;

      if (error instanceof ManagedWorktreeBranchConflictError) {
        logInfo('[Daemon] Branch checkout conflicts with a managed worktree', {
          method: daemonRequest.method,
          requestId,
          code: responseCode,
        });
      } else if (error instanceof SessionTransferRefusalError) {
        // The client reports a refused transfer; it is not a daemon fault.
        logWarn('[Daemon] Session transfer refused', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
          reason: error.reason,
        });
      } else if (error instanceof SharedSessionViewerRefusalError) {
        // The client shows the viewer what it can; it is not a daemon fault.
        logInfo('[Daemon] Droid request refused to a shared session viewer', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
          reason,
        });
      } else if (error instanceof JoinToolListRefusedError) {
        // The client is told which tools differ; they are ids a customer
        // chose, so the log names only the list.
        logInfo(
          '[Daemon] Join refused for the tool lists the initialize named',
          {
            method: daemonRequest.method,
            requestId,
            sessionId: failureSessionId,
            code: responseCode,
            reason: error.refusal.option,
          }
        );
      } else if (error instanceof SessionLoadNotDispatchedError) {
        // The session the initialize waited to join ended meanwhile.
        logInfo(
          '[Daemon] Initialize found the session it waited to join ended',
          {
            method: daemonRequest.method,
            requestId,
            sessionId: failureSessionId,
            code: responseCode,
          }
        );
      } else if (DaemonSessionLimitRefusalSchema.safeParse(data).success) {
        // A full daemon is backpressure on the caller, not a daemon fault.
        logWarn('[Daemon] Session start refused at the session limit', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
          ...data,
        });
      } else if (error instanceof SessionInUseError) {
        // The session runs in another process; the caller is told which.
        logWarn('[Daemon] Session refused: another process hosts it', {
          method: daemonRequest.method,
          requestId,
          sessionId: error.sessionId,
          code: responseCode,
          owner: error.holder.kind,
          pid: error.holder.pid,
        });
      } else if (error instanceof InvalidSessionCwdError) {
        logWarn('[Daemon] Invalid cwd supplied to droid request', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
          reason: error.message,
          cwd: error.cwd,
        });
      } else if (
        declaredErrorCode === JsonRpcErrorCode.CONFLICT ||
        declaredErrorCode === JsonRpcErrorCode.INVALID_REQUEST
      ) {
        // A refusal the handler chose to answer with and the client is expected
        // to act on — e.g. archiving a session whose agent is mid-turn, or a
        // droid refusing a second compression while one runs. Reporting it as
        // an exception would file a Sentry issue for a normal user flow. Keyed
        // on the declared code, not the response code: a refusal that arrives
        // any other way (a duplicate pending request) is a fault and stays an
        // exception.
        logWarn(
          declaredErrorCode === JsonRpcErrorCode.CONFLICT
            ? '[Daemon] Droid request refused as a conflict'
            : '[Daemon] Droid request refused',
          {
            method: daemonRequest.method,
            requestId,
            sessionId: failureSessionId,
            code: responseCode,
            reason,
          }
        );
      } else if (
        declaredErrorCode === JsonRpcErrorCode.INVALID_PARAMS ||
        error instanceof InvalidSessionListLimitError
      ) {
        // A request the handler refused on its contents, e.g. a session
        // history over the size cap. The client reports it; it is not a fault.
        logWarn('[Daemon] Droid request refused as invalid', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
          reason,
        });
      } else if (
        declaredErrorCode === JsonRpcErrorCode.ENTITY_NOT_FOUND ||
        (error instanceof SessionNotFoundError &&
          error.metadata?.reason === DaemonSessionNotFoundReason.Archived)
      ) {
        // A daemon asked about a session it does not have, e.g. one created on
        // another device, or one the user archived. The client falls back to
        // the backend record, or shows the session as archived.
        logInfo('[Daemon] Droid request answered as not found', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
        });
      } else if (declaredErrorCode === JsonRpcErrorCode.REQUEST_CANCELLED) {
        // The droid stopped the work because a client asked it to, e.g. Stop
        // during a compression.
        logInfo('[Daemon] Droid request cancelled', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
        });
      } else if (
        daemonRequest.method === DaemonDroidMethod.LOAD_SESSION_PAGE &&
        responseCode === JsonRpcErrorCode.METHOD_NOT_FOUND
      ) {
        // An agent from before `load_session_page` answers that it has no
        // such method. The client is given that answer and loads with
        // `load_session`; no page is built from a reply here.
        logInfo('[Daemon] Agent has no load_session_page method', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
        });
      } else if (error instanceof ProcessExitError) {
        // Only a DroidClient's transport raises this, and the client reported
        // the exit when the transport saw it.
        logInfo('[Daemon] Droid request ended with its droid process', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
          exitCode: error.exitCode,
          signal: error.signal,
        });
      } else if (isDroidConnectionEnded(error)) {
        logInfo('[Daemon] Droid request ended with its connection', {
          cause: error,
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
        });
      } else if (
        error instanceof ForwardedDroidRpcError ||
        findErrorCause(error, (cause) => cause instanceof DroidRefusalError) !==
          undefined
      ) {
        // The droid reported the fault behind its answer where it caught it,
        // or refused to serve, whichever request opened it, so relaying the
        // answer is not a second daemon fault.
        logWarn('[Daemon] Droid request failed in the droid', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
          reason,
        });
      } else if (
        error instanceof TimeoutError &&
        daemonRequest.method === DaemonDroidMethod.COMPACT_SESSION
      ) {
        // Clients stop waiting for a compression at this same deadline and
        // tell the user it continues in the background. The droid reports
        // the compression's own failure where it catches it, a stalled
        // summarizer included once its LLM request timeout ends it.
        logWarn('[Daemon] Droid compression outlived its request deadline', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
        });
      } else {
        logException(error, '[Daemon] JSON-RPC handler error (droid request)', {
          method: daemonRequest.method,
          requestId,
          sessionId: failureSessionId,
          code: responseCode,
        });
      }

      if (daemonRequest.method === DaemonDroidMethod.GET_GIT_DIFF) {
        Metrics.addToCounter(Metric.DIFF_VIEWER_GET_GIT_DIFF_FAILURE_COUNT, 1, {
          sessionId: failureSessionId,
        });
      } else if (daemonRequest.method === DaemonDroidMethod.CREATE_PR) {
        Metrics.addToCounter(Metric.DIFF_VIEWER_CREATE_PR_FAILURE_COUNT, 1, {
          sessionId: failureSessionId,
        });
      } else if (
        daemonRequest.method === DaemonDroidMethod.GENERATE_SEMANTIC_DIFF
      ) {
        Metrics.addToCounter(
          Metric.DIFF_VIEWER_SEMANTIC_DIFF_GENERATE_FAILURE_COUNT,
          1,
          { sessionId: failureSessionId }
        );
      }

      return {
        type: 'response',
        id: requestId,
        error: { code: responseCode, message, data },
      };
    }
  }

  private static classifyHandlerError(
    error: unknown,
    caller: Pick<IAuthedDaemonConnection, 'peerOnThisMachine'>
  ): {
    code: JsonRpcErrorCode;
    message: string;
    data?: unknown;
    /** The caller's SDK needs a newer worker than the one that would serve it. */
    refused?: PeerProtocolTooOldError;
  } {
    // The caller's to fix, wherever in the cause chain it is reported, so
    // the answer is the daemon's own and names both versions. The worker's
    // path, which can name the user's home directory, stays on this machine.
    const refusal = findErrorCause(
      error,
      (cause) => cause instanceof PeerProtocolTooOldError
    );
    if (refusal instanceof PeerProtocolTooOldError) {
      const { droidPath: _droidPath, ...versions } = refusal.data;
      return {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        message: refusal.message,
        data: caller.peerOnThisMachine === true ? refusal.data : versions,
        refused: refusal,
      };
    }
    if (error instanceof ManagedWorktreeBranchConflictError) {
      return {
        code: JsonRpcErrorCode.CONFLICT,
        message: error.message,
        data: error.conflictData,
      };
    }
    if (error instanceof SessionNotFoundError) {
      return {
        code: JsonRpcErrorCode.ENTITY_NOT_FOUND,
        message: error.message,
        data: error.metadata,
      };
    }
    if (error instanceof SharedSessionViewerRefusalError) {
      // No data: clients read `data.method` as a method this daemon is too
      // old to offer a member.
      return { code: JsonRpcErrorCode.INVALID_REQUEST, message: error.message };
    }
    if (
      error instanceof SharedSessionAlreadyExistsError ||
      error instanceof CheckoutRemovalInProgressError ||
      error instanceof SessionClosingError ||
      error instanceof SessionLoadNotDispatchedError
    ) {
      return {
        code: JsonRpcErrorCode.CONFLICT,
        message: error.message,
        data: error.metadata,
      };
    }
    if (
      error instanceof SessionInUseError ||
      error instanceof JoinToolListRefusedError
    ) {
      return {
        code: JsonRpcErrorCode.CONFLICT,
        message: error.message,
        data: error.refusal,
      };
    }
    if (
      error instanceof InvalidSessionCwdError ||
      error instanceof InvalidSessionListLimitError ||
      error instanceof SharedSessionSettingsRefusedError
    ) {
      return {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: error.message,
        data: error.metadata,
      };
    }
    if (error instanceof ProcessExitError) {
      return {
        code: JsonRpcErrorCode.SESSION_DISCONNECTED,
        message: error.message,
        data: error.metadata,
      };
    }
    if (error instanceof ConnectionError) {
      return {
        code: JsonRpcErrorCode.SESSION_DISCONNECTED,
        message: error.message,
        data: error.metadata,
      };
    }
    if (error instanceof SessionTransferRefusalError) {
      return { code: error.code, message: error.message, data: error.metadata };
    }
    if (error instanceof TimeoutError) {
      return {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: error.message,
        data: error.metadata,
      };
    }
    if (error instanceof ForwardedDroidRpcError) {
      return {
        code: error.code,
        message: error.droidMessage,
        data: error.data,
      };
    }
    const protocolError = findErrorCause(
      error,
      (cause) => cause instanceof ProtocolError
    );
    if (protocolError instanceof ProtocolError) {
      return {
        code:
          resolveJsonRpcErrorCode(protocolError.metadata?.code) ??
          JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          typeof protocolError.metadata?.message === 'string'
            ? protocolError.metadata.message
            : protocolError.message,
        data: protocolError.metadata?.data,
      };
    }
    if (error instanceof MetaError) {
      // The servers and the Task tool recognize a full daemon by this data.
      const sessionLimit = readSessionLimitRefusal(error);
      if (sessionLimit) {
        return {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: error.message,
          data: sessionLimit,
        };
      }
    }
    return {
      code: JsonRpcErrorCode.INTERNAL_ERROR,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  /** Relays a client's `daemon.session.report_presence` notification. */
  handleSessionPresenceReport(
    context: IAuthedDaemonConnection,
    notification: JsonRpcBaseNotification
  ): void {
    relaySessionPresenceReport({
      connection: context,
      notification,
      registry: this.droidRegistry,
      rateLimiter: this.sessionPresenceRateLimiter,
    });
  }

  private broadcastSessionNotification(
    sessionId: string,
    notification: DaemonSessionNotification['params']['notification']
  ): void {
    const daemonNotification: DaemonSessionNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonDroidEvent.SESSION_NOTIFICATION,
      params: {
        sessionId,
        notification,
      },
    };

    this.droidRegistry.broadcastForSession(sessionId, daemonNotification);
  }

  private emitChildSessionAvailable(childSessionId: string): boolean {
    const sessionState = this.droidRegistry.getSessionState(childSessionId);
    const callingSessionId = sessionState?.callingSessionId;
    if (
      typeof callingSessionId !== 'string' ||
      callingSessionId.length === 0 ||
      callingSessionId === childSessionId
    ) {
      return false;
    }

    this.droidRegistry.afterSessionRegistration(childSessionId, () =>
      this.broadcastSessionNotification(callingSessionId, {
        type: SessionNotificationType.CHILD_SESSION_AVAILABLE,
        childSessionId,
        timestamp: Date.now(),
      })
    );
    return true;
  }

  /**
   * Handles permission responses from WebSocket clients
   */
  handlePermissionResponse(
    response: JsonRpcBaseResponseSuccess | JsonRpcBaseResponseFailure,
    resolver: PendingDaemonRequestResolver = {}
  ): void {
    const isErrorResponse = 'error' in response && Boolean(response.error);
    const hasResultPayload =
      'result' in response && response.result !== undefined;
    const responseType = isErrorResponse
      ? 'error'
      : hasResultPayload
        ? 'result'
        : 'empty';
    // The result can carry user-authored `comment` / `editedSpecContent`
    // text, so only the fixed-enum outcome is lifted into telemetry.
    const rawResult = response.result;
    const rawSelectedOption =
      typeof rawResult === 'object' &&
      rawResult !== null &&
      'selectedOption' in rawResult
        ? rawResult.selectedOption
        : undefined;
    const selectedOptionLabel = isToolConfirmationOutcome(rawSelectedOption)
      ? rawSelectedOption
      : undefined;

    // `state` rather than `result`: the latter is fully redacted for
    // EU-residency and enterprise orgs, which would drop the response class.
    logInfo('[Daemon] Received permission response', {
      requestId: String(response.id),
      state: responseType,
      selectedOptionLabel,
    });

    const requestId = response.id;
    if (requestId === null) {
      logException(
        new MetaError('Received permission response with null id'),
        '[Daemon] Permission response handling'
      );
      return;
    }

    const pendingMethod =
      this.pendingDaemonRequests.getPendingMethod(requestId);
    if (!pendingMethod) {
      // No-op if permission already processed (idempotent for retries)
      // This handles the case where the CLI processed the response but the
      // daemon→client response was lost, causing the client to retry
      logWarn(
        '[Daemon] Received permission response for unknown request - likely already processed',
        {
          requestId,
        }
      );
      return;
    }

    if (pendingMethod !== DaemonDroidEvent.REQUEST_PERMISSION) {
      logWarn('[Daemon] Method mismatch for permission response', {
        requestId,
        method: pendingMethod,
      });
      return;
    }

    if ('error' in response && response.error) {
      this.pendingDaemonRequests.rejectRequest(
        requestId,
        new MetaError('Permission request failed', {
          code: response.error.code,
          message: response.error.message,
        }),
        PendingDaemonRequestRejectReason.Unknown,
        response._meta
      );
    } else if ('result' in response && response.result) {
      const parseResult = RequestPermissionResultSchema.safeParse(
        response.result
      );

      if (parseResult.success) {
        this.resolveElicitation(
          requestId,
          DaemonDroidEvent.REQUEST_PERMISSION,
          parseResult.data,
          resolver,
          response._meta
        );
      } else {
        this.pendingDaemonRequests.rejectRequest(
          requestId,
          new MetaError('Invalid permission response format', {
            cause: parseResult.error,
          })
        );
      }
    } else {
      this.pendingDaemonRequests.rejectRequest(
        requestId,
        new MetaError('Invalid permission response')
      );
    }
  }

  /**
   * Settles a pending permission or ask-user request with a client's answer.
   * Only the daemon names who answered, from the answering connection; a
   * client-supplied `respondedBy` is never trusted. False when nothing with
   * that id and kind is pending any more.
   */
  private resolveElicitation(
    requestId: string,
    method: DaemonAnswerElicitationRequestParams['method'],
    result: RequestPermissionResult | AskUserResult,
    resolver: PendingDaemonRequestResolver,
    meta?: TraceContextMeta
  ): boolean {
    const { respondedBy: _clientRespondedBy, ...answer } = result;
    const { resolvedBy } = resolver;
    return this.pendingDaemonRequests.resolveRequest(
      requestId,
      method,
      { ...answer, ...(resolvedBy && { respondedBy: resolvedBy }) },
      resolver,
      meta
    );
  }

  /**
   * Answers a pending request for a caller that does not listen to the
   * session and so never hears its `permission_resolved`, and tells it
   * whether its answer settled the request. The session check uses the same
   * routing rule as a listener's answer: a request raised by the session or
   * routed to its listeners on behalf of a child session.
   */
  private handleAnswerElicitation(
    context: IAuthedDaemonConnection,
    params: DaemonAnswerElicitationRequestParams
  ): DaemonAnswerElicitationResult {
    const { sessionId, requestId, method } = params;
    logInfo('[Daemon] Droid AnswerElicitation method called', {
      sessionId,
      requestId,
      method,
    });
    const pendingMethod = this.pendingDaemonRequests.isRequestRoutedToSession(
      requestId,
      sessionId
    )
      ? this.pendingDaemonRequests.getPendingMethod(requestId)
      : undefined;
    if (pendingMethod === undefined) {
      return { outcome: DaemonAnswerElicitationOutcome.NotPending };
    }
    if (pendingMethod !== method) {
      return { outcome: DaemonAnswerElicitationOutcome.TypeMismatch };
    }
    const resolver = getConnectionResolver(context, (attributedSessionId) =>
      this.pendingDaemonRequests.isRequestRoutedToSession(
        requestId,
        attributedSessionId
      )
    );
    // A caller the request's worker cannot serve is refused before its
    // answer touches the request, as its response would be.
    const applied =
      this.pendingDaemonRequests.admitsAnswerer(
        requestId,
        getRequestStore()?.requestAttribution
      ) && this.resolveElicitation(requestId, method, params.result, resolver);
    return {
      outcome: applied
        ? DaemonAnswerElicitationOutcome.Applied
        : DaemonAnswerElicitationOutcome.NotPending,
    };
  }

  /**
   * Handles AskUser responses from WebSocket clients
   */
  handleAskUserResponse(
    response: JsonRpcBaseResponseSuccess | JsonRpcBaseResponseFailure,
    resolver: PendingDaemonRequestResolver = {}
  ): void {
    const isErrorResponse = 'error' in response && Boolean(response.error);
    const hasResultPayload =
      'result' in response && response.result !== undefined;
    const responseType = isErrorResponse
      ? 'error'
      : hasResultPayload
        ? 'result'
        : 'empty';

    logInfo('[Daemon] Received ask-user response', {
      requestId: String(response.id),
      result: responseType,
      isEmpty: responseType === 'empty',
    });

    const requestId = response.id;
    if (requestId === null) {
      logException(
        new MetaError('Received ask-user response with null id'),
        '[Daemon] AskUser response handling'
      );
      return;
    }

    const pendingMethod =
      this.pendingDaemonRequests.getPendingMethod(requestId);
    if (!pendingMethod) {
      // No-op if already processed (idempotent for retries)
      logWarn(
        '[Daemon] Received ask-user response for unknown request - likely already processed',
        { requestId }
      );
      return;
    }

    if (pendingMethod !== DaemonDroidEvent.ASK_USER) {
      logWarn('[Daemon] Method mismatch for ask-user response', {
        requestId,
        method: pendingMethod,
      });
      return;
    }

    if ('error' in response && response.error) {
      this.pendingDaemonRequests.rejectRequest(
        requestId,
        new MetaError('AskUser request failed', {
          code: response.error.code,
          message: response.error.message,
        }),
        PendingDaemonRequestRejectReason.Unknown,
        response._meta
      );
      return;
    }

    if ('result' in response && response.result) {
      const parseResult = AskUserResultSchema.safeParse(response.result);

      if (parseResult.success) {
        this.resolveElicitation(
          requestId,
          DaemonDroidEvent.ASK_USER,
          parseResult.data,
          resolver,
          response._meta
        );
        return;
      }

      this.pendingDaemonRequests.rejectRequest(
        requestId,
        new MetaError('Invalid ask-user response format', {
          cause: parseResult.error,
        })
      );
      return;
    }

    this.pendingDaemonRequests.rejectRequest(
      requestId,
      new MetaError('Invalid ask-user response')
    );
  }

  /**
   * Handles picker responses from clients; same routing as ask-user.
   */
  handlePickOptionsResponse(
    response: JsonRpcBaseResponseSuccess | JsonRpcBaseResponseFailure
  ): void {
    const requestId = response.id;
    if (requestId === null) {
      logException(
        new MetaError('Received pick-options response with null id'),
        '[Daemon] PickOptions response handling'
      );
      return;
    }

    const pendingMethod =
      this.pendingDaemonRequests.getPendingMethod(requestId);
    if (!pendingMethod) {
      logWarn(
        '[Daemon] Received pick-options response for unknown request - likely already processed',
        { requestId }
      );
      return;
    }
    if (pendingMethod !== DaemonDroidEvent.PICK_OPTIONS) {
      logWarn('[Daemon] Method mismatch for pick-options response', {
        requestId,
        method: pendingMethod,
      });
      return;
    }

    // A client that cannot show the picker answers with an error; relaying
    // it as such keeps the CLI from reading it as the user's cancel.
    if ('error' in response && response.error) {
      this.pendingDaemonRequests.rejectRequest(
        requestId,
        new PickOptionsUnavailableError(response.error),
        PendingDaemonRequestRejectReason.Unknown,
        response._meta
      );
      return;
    }

    if ('result' in response && response.result) {
      const parseResult = PickOptionsResultSchema.safeParse(response.result);
      if (parseResult.success) {
        this.pendingDaemonRequests.resolveRequest(
          requestId,
          DaemonDroidEvent.PICK_OPTIONS,
          parseResult.data,
          {},
          response._meta
        );
        return;
      }
      this.pendingDaemonRequests.rejectRequest(
        requestId,
        new MetaError('Invalid pick-options response format', {
          cause: parseResult.error,
        })
      );
      return;
    }

    this.pendingDaemonRequests.rejectRequest(
      requestId,
      new MetaError('Invalid pick-options response')
    );
  }

  private dispatchPendingRequest(
    requestId: string,
    sessionId: string,
    listener: IAuthedDaemonConnection,
    options?: { targetListenerOnly?: boolean }
  ): PendingDaemonRequestDispatchResult {
    const dispatchResult = this.pendingDaemonRequests.dispatchRequest({
      requestId,
      listener,
      send: (targetListener, requestMessage) => {
        this.droidRegistry.broadcastForSession(
          sessionId,
          requestMessage,
          options?.targetListenerOnly ? targetListener : undefined
        );
      },
    });

    if (dispatchResult === PendingDaemonRequestDispatchResult.Sent) {
      logInfo('[Daemon] Dispatched pending daemon request', {
        requestId,
        sessionId,
      });
      return dispatchResult;
    }

    if (dispatchResult === PendingDaemonRequestDispatchResult.Failed) {
      logWarn('[Daemon] Failed to dispatch pending daemon request', {
        requestId,
        sessionId,
        result: dispatchResult,
      });
    }

    return dispatchResult;
  }

  /**
   * Re-send a restored prompt once the resumed tool call rebinds to it. The
   * resuming worker reports executing_tool before it re-asks, and clients
   * treat that as the prompt being abandoned and drop it. The rebind itself
   * sends nothing, so without this the prompt stays pending in the daemon but
   * invisible to the user, and the session waits on it forever.
   */
  private redispatchReboundElicitation(
    requestId: string,
    sessionId: string
  ): void {
    const activeListener =
      this.droidRegistry.getActiveListenerForSession(sessionId);
    if (!activeListener) {
      return;
    }
    this.dispatchPendingRequest(requestId, sessionId, activeListener);
  }

  /**
   * Sends a connection that began to listen to `sessionId` the prompts that
   * reach its listeners. One its page connected (`paged`) is sent only those
   * other sessions wait on through this one: the page lists the session's own.
   */
  private dispatchPendingRequestsForListener(
    sessionId: string,
    listener: IAuthedDaemonConnection,
    paged?: true
  ): void {
    const pendingRequestIds = new Set([
      ...this.pendingDaemonRequests.getRequestIdsForListenerSession(sessionId),
      ...this.pendingDaemonRequests.getRequestIdsForSession(sessionId),
    ]);

    if (pendingRequestIds.size === 0) {
      return;
    }

    for (const requestId of pendingRequestIds) {
      const executionSessionId =
        this.pendingDaemonRequests.getSessionIdForRequest(requestId);
      if (paged && executionSessionId === sessionId) {
        continue;
      }
      if (
        executionSessionId !== undefined &&
        this.rehydrateChildForListener({
          executionSessionId,
          listenerSessionId: sessionId,
          listener,
        })
      ) {
        continue;
      }
      if (
        executionSessionId !== undefined &&
        executionSessionId !== sessionId &&
        this.droidRegistry.getActiveListenerForSession(executionSessionId) ===
          listener
      ) {
        continue;
      }

      this.dispatchPendingRequest(requestId, sessionId, listener, {
        targetListenerOnly: true,
      });
    }
  }

  private rehydrateChildForListener({
    executionSessionId,
    listenerSessionId,
    listener,
  }: {
    executionSessionId: string;
    listenerSessionId: string;
    listener: IAuthedDaemonConnection;
  }): boolean {
    if (executionSessionId === listenerSessionId) {
      return false;
    }

    const childListener =
      this.droidRegistry.getActiveListenerForSession(executionSessionId);
    if (childListener === listener && childListener.isOpen()) {
      return false;
    }

    return this.emitChildSessionAvailable(executionSessionId);
  }

  private recordMcpOAuthCallbackUri(
    sessionId: string,
    mcpOAuthCallbackUri: string | undefined
  ): void {
    const state = this.droidRegistry.getSessionState(sessionId);
    if (state) {
      state.mcpOAuthCallbackUri = mcpOAuthCallbackUri;
    }
  }

  private getListenerSessionId(sessionId: string): string {
    const state = this.droidRegistry.getSessionState(sessionId);
    const callingSessionId = state?.callingSessionId;
    return typeof callingSessionId === 'string' &&
      callingSessionId.length > 0 &&
      callingSessionId !== sessionId
      ? callingSessionId
      : sessionId;
  }

  /**
   * A session pushes a replacement model list as soon as its init/load
   * response is out, which can land before setupEventForwarding and
   * registerClient give it a listener; the session does not resend it. The
   * list is state, so the latest one seen while the request completes
   * supersedes the response's.
   */
  private static trackPushedAvailableModels(client: DroidClient): {
    applyTo: <T extends { availableModels?: PushedAvailableModels }>(
      result: T
    ) => T;
    stop: () => void;
  } {
    let latest: PushedAvailableModels | undefined;
    const handler = (event: SessionNotificationEvent) => {
      const { notification } = event.params;
      if (
        notification.type === SessionNotificationType.SETTINGS_UPDATED &&
        notification.settings.availableModels
      ) {
        latest = notification.settings.availableModels;
      }
    };
    client.on(DroidClientEvent.SESSION_NOTIFICATION, handler);
    return {
      applyTo: (result) =>
        latest ? { ...result, availableModels: latest } : result,
      stop: () => client.off(DroidClientEvent.SESSION_NOTIFICATION, handler),
    };
  }

  /**
   * Forwards the worker's notifications and answers its prompts. Called once
   * per worker; returns the cleanup of both.
   */
  private setupEventForwarding(
    client: DroidClient,
    sessionId: string
  ): SessionCleanup {
    void this.checkInTimers?.observeSessionLoaded(sessionId).catch((error) => {
      logWarn('[Daemon] Check-in arm on load failed', {
        sessionId,
        cause: error,
      });
    });
    return DroidRequestHandler.combineCleanups(
      this.forwardSessionNotifications(client, sessionId),
      this.answerSessionPrompts(client, sessionId)
    );
  }

  /**
   * Forwards the worker's session notifications to the session's listeners:
   * once the worker is registered when its start named the session (a
   * create, a load), at once when it named none. Returns the detach.
   */
  private forwardSessionNotifications(
    client: DroidClient,
    sessionId: string
  ): () => void {
    // Delegated workers intentionally self-exit after emitting their terminal
    // turn notification. Remember that ordering per DroidClient so the later
    // process-exit error can be classified without putting lifecycle state on
    // the public ErrorNotification protocol.
    let completedTurnObserved = false;
    const forwardNotification = (event: SessionNotificationEvent) => {
      // Extract parent context from CLI's _meta if available
      const parentContext = event._meta?.traceparent
        ? OtelTracing.extractContext(event._meta)
        : undefined;

      // Wrap notification handling in a span linked to CLI's context
      OtelTracing.trace(
        SpanName.DAEMON_RECEIVE_NOTIFICATION,
        () => {
          const { params } = event;

          const parseResult = SessionNotificationSchema.safeParse({
            type: 'notification' as const,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            jsonrpc: JSONRPC_VERSION,
            method: DroidClientMethod.SESSION_NOTIFICATION,
            params,
          });

          if (!parseResult.success) {
            logException(
              new MetaError('Invalid session notification format', {
                sessionId,
                cause: parseResult.error,
              }),
              '[Daemon] Session notification validation'
            );
            return;
          }
          const validatedNotification = parseResult.data.params.notification;
          try {
            this.attentionProducer?.observeSessionNotification(
              sessionId,
              validatedNotification
            );
          } catch (error) {
            // Inbox projection is best-effort; never let it disturb forwarding.
            logWarn('[Daemon] Attention producer failed on notification', {
              sessionId,
              cause: error,
            });
          }
          const notificationSessionId = parseResult.data.params.sessionId;
          if (
            (notificationSessionId === undefined ||
              notificationSessionId === sessionId) &&
            this.droidRegistry.getDroidClient(sessionId) === client
          ) {
            if (
              validatedNotification.type ===
              SessionNotificationType.CREATE_MESSAGE
            ) {
              this.sessionGoals.handleMessageCreated(
                sessionId,
                validatedNotification.message.id
              );
            }
            if (
              validatedNotification.type ===
              SessionNotificationType.AGENT_TURN_COMPLETED
            ) {
              this.sessionGoals.handleTurnCompleted(
                client,
                sessionId,
                validatedNotification
              );
            }
          }
          this.checkInTimers?.observeSessionNotification(
            sessionId,
            validatedNotification
          );
          // The session owns its tags, so the registry takes the list every
          // settings update reports, including changes the session made to
          // itself, such as recording its space.
          if (
            validatedNotification.type ===
              SessionNotificationType.SETTINGS_UPDATED &&
            validatedNotification.settings.tags
          ) {
            this.droidRegistry.setSessionTags(
              sessionId,
              validatedNotification.settings.tags
            );
          }
          if (
            validatedNotification.type ===
              SessionNotificationType.DROID_WORKING_STATE_CHANGED &&
            validatedNotification.newState === DroidWorkingState.Idle &&
            this.hasPendingQueuedAskUser(sessionId)
          ) {
            this.droidRegistry.markUserAttentionRequested(sessionId);
          }
          if (
            validatedNotification.type ===
              SessionNotificationType.DROID_WORKING_STATE_CHANGED &&
            DROID_RUNNING_STATES.has(validatedNotification.newState)
          ) {
            // A prompt that outlives its turn publishes Waiting after the
            // completion; only real agent work starts a new turn.
            completedTurnObserved = false;
          } else if (
            validatedNotification.type ===
            SessionNotificationType.AGENT_TURN_COMPLETED
          ) {
            completedTurnObserved = true;
          }
          let isCompletedDelegatedExit = false;

          // Check if this is a process crash notification
          if (
            validatedNotification.type === SessionNotificationType.ERROR &&
            validatedNotification.errorType ===
              DroidErrorType.PROCESS_EXIT_ERROR
          ) {
            isCompletedDelegatedExit =
              validatedNotification.exitCode === 0 &&
              completedTurnObserved &&
              this.getListenerSessionId(sessionId) !== sessionId;
            completedTurnObserved = false;
            const processExitMessage = isCompletedDelegatedExit
              ? 'Droid process exited after completing its turn (exit code 0)'
              : validatedNotification.message;
            logInfo(
              isCompletedDelegatedExit
                ? '[Daemon] Delegated Droid process exited after completing its turn'
                : '[Daemon] Droid process exited, scheduling cleanup',
              {
                sessionId,
                message: processExitMessage,
              }
            );

            // Clean up the droid client after sending the notification
            // Similar to how we handle inactivity timeout
            setImmediate(() => {
              void this.droidRegistry.unregisterDroidClient(sessionId);
            });

            const processExitedNotification: DaemonSessionNotification = {
              type: 'notification' as const,
              factoryApiVersion: LEGACY_FACTORY_API_VERSION,
              factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
              jsonrpc: JSONRPC_VERSION,
              method: DaemonDroidEvent.SESSION_NOTIFICATION as const,
              params: {
                sessionId,
                notification: {
                  type: DaemonSpecificNotificationType.SESSION_PROCESS_EXITED,
                  message: processExitMessage,
                  timestamp: Date.now(),
                },
              },
            };

            try {
              this.droidRegistry.broadcastForSession(
                sessionId,
                processExitedNotification
              );
            } catch (err) {
              logWarn(
                '[Daemon] Failed to broadcast process exit session notification',
                {
                  sessionId,
                  error: err instanceof Error ? err.message : 'Unknown error',
                }
              );
            }
          }

          // A session's first real title is the first description of the work
          // that is worth putting on a branch, so it is where a worktree
          // session's derived branch gets renamed.
          if (
            validatedNotification.type ===
              SessionNotificationType.SESSION_TITLE_UPDATED &&
            validatedNotification.updateType ===
              SessionTitleUpdateType.LlmGenerated
          ) {
            void this.renameWorktreeBranchForTitle(
              sessionId,
              validatedNotification.title
            );
          }

          // Inject trace context for distributed tracing propagation
          const _meta: TraceContextMeta = {};
          OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

          // The resumed worker has a new request ID. Resolve the original
          // client-facing prompt when its permission result arrives.
          const originalPermissionId =
            validatedNotification.type ===
            SessionNotificationType.PERMISSION_RESOLVED
              ? this.pendingDaemonRequests.consumeReboundPermissionId(
                  sessionId,
                  validatedNotification.requestId
                )
              : undefined;
          this.pendingDaemonRequests.retireEndedByWorker(
            sessionId,
            validatedNotification,
            originalPermissionId
          );
          const notification: DaemonSessionNotification = {
            type: 'notification' as const,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            jsonrpc: JSONRPC_VERSION,
            method: DaemonDroidEvent.SESSION_NOTIFICATION as const,
            params: {
              sessionId,
              notification:
                originalPermissionId !== undefined &&
                validatedNotification.type ===
                  SessionNotificationType.PERMISSION_RESOLVED
                  ? {
                      ...validatedNotification,
                      requestId: originalPermissionId,
                    }
                  : validatedNotification.type ===
                      SessionNotificationType.ASK_USER_RESOLVED
                    ? {
                        ...validatedNotification,
                        // Requests a resumed worker re-asked keep their
                        // client-facing ids.
                        requestIds: validatedNotification.requestIds.map(
                          (requestId) =>
                            this.pendingDaemonRequests.toClientAskUserRequestId(
                              sessionId,
                              requestId
                            )
                        ),
                      }
                    : validatedNotification,
            },
            _meta: _meta.traceparent ? _meta : undefined,
          };

          // The completed delegated exit already has a daemon lifecycle event.
          // Do not also surface it as a user-visible session error.
          if (!isCompletedDelegatedExit) {
            try {
              this.droidRegistry.broadcastForSession(sessionId, notification);
            } catch (err) {
              // Don't re-throw - notifications are best-effort
              logWarn('[Daemon] Failed to broadcast session notification', {
                cause: err,
              });
            }
          }
        },
        {
          attributes: {
            [SpanAttribute.SESSION_ID]: sessionId,
            [SpanAttribute.NOTIFICATION_TYPE]: event.params.notification.type,
          },
          parentContext,
        }
      );
    };
    const notificationHandler = (event: SessionNotificationEvent) =>
      this.droidRegistry.afterRegistration(client, () =>
        forwardNotification(event)
      );

    client.on(DroidClientEvent.SESSION_NOTIFICATION, notificationHandler);
    return () =>
      client.off(DroidClientEvent.SESSION_NOTIFICATION, notificationHandler);
  }

  /**
   * Answers the worker's permission, ask-user and picker prompts through the
   * session's listeners. Returns the cleanup that clears the handlers and
   * parks or drops the prompts still pending.
   */
  private answerSessionPrompts(
    client: DroidClient,
    sessionId: string
  ): SessionCleanup {
    // Set up permission handler
    client.setPermissionHandler(async (event, setResponseMetadata) => {
      // No answering producer exists yet. Never fall back to the question's caller.
      setResponseMetadata?.({});
      const requestId = event.id;
      let resolvePendingRequest!: (
        value: unknown,
        meta?: TraceContextMeta
      ) => void;
      let rejectPendingRequest!: (
        error: Error,
        meta?: TraceContextMeta
      ) => void;

      const pendingResponsePromise = new Promise<RequestPermissionResult>(
        (resolve, reject) => {
          resolvePendingRequest = (value: unknown, meta?: TraceContextMeta) => {
            const parsed = RequestPermissionResultSchema.safeParse(value);
            if (parsed.success) {
              setResponseMetadata?.(meta ?? {});
              resolve(parsed.data);
              return;
            }

            // Handle bare ToolConfirmationOutcome (backward compat)
            if (isToolConfirmationOutcome(value)) {
              setResponseMetadata?.(meta ?? {});
              resolve({ selectedOption: value });
              return;
            }

            reject(
              new MetaError('Invalid permission response payload', {
                sessionId,
                requestId,
              })
            );
          };
          rejectPendingRequest = (error, meta) => {
            setResponseMetadata?.(meta ?? {});
            reject(error);
          };
        }
      );

      // Both must happen before the first yield. The extension invalidates an
      // in-flight inactivity expiry synchronously, so an expiry already
      // awaiting its retention answer cannot close the session once the
      // prompt exists. The CLI writes a prompt's resolution and turn
      // completion after the prompt itself while notifications are forwarded
      // synchronously, so a yield before forwarding would let them overtake
      // it. The span body below registers or rebinds the record and decides
      // its dispatch without an await in between, so a same-batch resolution
      // finds the record and a listener attaching meanwhile cannot deliver the
      // prompt a second time.
      const timeoutExtension =
        this.droidRegistry.safeExtendSessionTimeout(sessionId);

      // Extract parent context from CLI's _meta if available
      const parentContext = event._meta?.traceparent
        ? OtelTracing.extractContext(event._meta)
        : undefined;

      // Nothing is awaited before the callback below registers the request:
      // once this handler yields, DroidClient processes the rest of the same
      // stdout read, which can include the worker's PERMISSION_RESOLVED
      // withdrawing it.
      //
      // A teardown can reject the prompt while this handler still awaits
      // below, before the rejection has a consumer; the DroidClient handles
      // it once the promise is returned.
      //
      // The answer is the session's activity: the worker carries on, and an
      // inactivity check due before its next notification would find no
      // prompt and a window that ran out. Only a record this worker holds
      // settles the promise, so an answer to a parked or restored prompt
      // counts nothing. A rejection is not counted here: it reaches the
      // registry, if at all, as the error notification the worker's
      // DroidClient emits for it.
      pendingResponsePromise.then(
        () => {
          void this.droidRegistry.safeExtendSessionTimeout(sessionId);
        },
        () => {}
      );

      // Create a short-lived span for receiving and forwarding the permission request
      // The span ends after forwarding, not when the response comes back
      await OtelTracing.trace(
        SpanName.DAEMON_RECEIVE_PERMISSION_REQUEST,
        async () => {
          // Inject trace context for distributed tracing propagation
          const _meta: TraceContextMeta = {};
          OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

          // Forward permission request to all connected WebSockets
          const permissionRequest: DaemonRequestPermission = {
            type: 'request' as const,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            jsonrpc: JSONRPC_VERSION,
            id: requestId,
            method: DaemonDroidEvent.REQUEST_PERMISSION,
            params: {
              sessionId,
              ...event.params,
            },
            _meta: _meta.traceparent ? _meta : undefined,
          };

          const listenerSessionId = this.getListenerSessionId(sessionId);
          const reboundRequestId =
            this.pendingDaemonRequests.rebindRestoredElicitationRequest(
              sessionId,
              permissionRequest,
              resolvePendingRequest,
              rejectPendingRequest,
              client
            );
          if (reboundRequestId) {
            this.redispatchReboundElicitation(reboundRequestId, sessionId);
            return;
          }
          this.pendingDaemonRequests.addRequest({
            sessionId,
            listenerSessionId,
            payload: permissionRequest,
            resolve: resolvePendingRequest,
            reject: rejectPendingRequest,
            owner: client,
          });
          this.droidRegistry.markUserAttentionRequested(sessionId);

          const activeListener =
            this.droidRegistry.getActiveListenerForSession(sessionId);
          const ownerListener =
            this.droidRegistry.getActiveListenerForSession(listenerSessionId);
          if (
            (!activeListener || !activeListener.isOpen()) &&
            ownerListener &&
            this.rehydrateChildForListener({
              executionSessionId: sessionId,
              listenerSessionId,
              listener: ownerListener,
            })
          ) {
            return;
          }
          if (activeListener) {
            this.dispatchPendingRequest(requestId, sessionId, activeListener);
          } else {
            logInfo(
              '[Daemon] Queued permission request without active listener',
              {
                requestId,
                sessionId,
              }
            );
          }
        },
        {
          attributes: {
            [SpanAttribute.SESSION_ID]: sessionId,
            [SpanAttribute.RPC_REQUEST_ID]: requestId,
          },
          parentContext,
        }
      );

      await timeoutExtension;

      return pendingResponsePromise;
    });

    // Set up ask-user handler
    client.setAskUserHandler(async (event, setResponseMetadata) => {
      // No answering producer exists yet. Never fall back to the question's caller.
      setResponseMetadata?.({});
      const requestId = event.id;
      let resolvePendingRequest!: (
        value: unknown,
        meta?: TraceContextMeta
      ) => void;
      let rejectPendingRequest!: (
        error: Error,
        meta?: TraceContextMeta
      ) => void;

      const pendingResponsePromise = new Promise<AskUserResult>(
        (resolve, reject) => {
          resolvePendingRequest = (value: unknown, meta?: TraceContextMeta) => {
            const parseResult = AskUserResultSchema.safeParse(value);
            if (!parseResult.success) {
              reject(
                new MetaError('Invalid ask-user response payload', {
                  sessionId,
                  requestId,
                  cause: parseResult.error,
                })
              );
              return;
            }

            setResponseMetadata?.(meta ?? {});
            resolve(parseResult.data);
          };
          rejectPendingRequest = (error, meta) => {
            setResponseMetadata?.(meta ?? {});
            reject(error);
          };
        }
      );

      // Start before yielding and await after forwarding, as for permissions.
      const timeoutExtension =
        this.droidRegistry.safeExtendSessionTimeout(sessionId);

      const parentContext = event._meta?.traceparent
        ? OtelTracing.extractContext(event._meta)
        : undefined;

      // Counted and handled as the permission prompt's is.
      pendingResponsePromise.then(
        () => {
          void this.droidRegistry.safeExtendSessionTimeout(sessionId);
        },
        () => {}
      );

      await OtelTracing.trace(
        SpanName.DAEMON_RECEIVE_ASK_USER_REQUEST,
        async () => {
          const _meta: TraceContextMeta = {};
          OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

          const askUserRequest: DaemonAskUser = {
            type: 'request' as const,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            jsonrpc: JSONRPC_VERSION,
            id: requestId,
            method: DaemonDroidEvent.ASK_USER,
            params: {
              sessionId,
              toolCallId: event.params.toolCallId,
              questions: event.params.questions,
              ...(event.params.blocking === false && { blocking: false }),
            },
            _meta: _meta.traceparent ? _meta : undefined,
          };

          const listenerSessionId = this.getListenerSessionId(sessionId);
          const reboundRequestId =
            this.pendingDaemonRequests.rebindRestoredElicitationRequest(
              sessionId,
              askUserRequest,
              resolvePendingRequest,
              rejectPendingRequest,
              client
            );
          if (reboundRequestId) {
            this.redispatchReboundElicitation(reboundRequestId, sessionId);
            return;
          }
          this.pendingDaemonRequests.addRequest({
            sessionId,
            listenerSessionId,
            payload: askUserRequest,
            resolve: resolvePendingRequest,
            reject: rejectPendingRequest,
            owner: client,
          });
          // The agent keeps working past a queued question set, so it only
          // needs the user once the agent is idle.
          if (
            event.params.blocking !== false ||
            this.isSessionIdle(sessionId)
          ) {
            this.droidRegistry.markUserAttentionRequested(sessionId);
          }

          const activeListener =
            this.droidRegistry.getActiveListenerForSession(sessionId);
          const ownerListener =
            this.droidRegistry.getActiveListenerForSession(listenerSessionId);
          if (
            (!activeListener || !activeListener.isOpen()) &&
            ownerListener &&
            this.rehydrateChildForListener({
              executionSessionId: sessionId,
              listenerSessionId,
              listener: ownerListener,
            })
          ) {
            return;
          }
          if (activeListener) {
            this.dispatchPendingRequest(requestId, sessionId, activeListener);
          } else {
            logInfo(
              '[Daemon] Queued ask-user request without active listener',
              {
                requestId,
                sessionId,
              }
            );
          }
        },
        {
          attributes: {
            [SpanAttribute.SESSION_ID]: sessionId,
            [SpanAttribute.RPC_REQUEST_ID]: requestId,
          },
          parentContext,
        }
      );

      await timeoutExtension;

      return pendingResponsePromise;
    });

    // Pickers ride the ask-user path: the agent's request is re-issued to the
    // session's listener under the daemon method and the reply flows back
    // through the same pending-request store.
    client.setPickOptionsHandler(async (event, setResponseMetadata) => {
      // No answering producer exists yet. Never fall back to the question's caller.
      setResponseMetadata?.({});
      const requestId = event.id;
      let resolvePendingRequest!: (
        value: unknown,
        meta?: TraceContextMeta
      ) => void;
      let rejectPendingRequest!: (
        error: Error,
        meta?: TraceContextMeta
      ) => void;

      const pendingResponsePromise = new Promise<PickOptionsResult>(
        (resolve, reject) => {
          resolvePendingRequest = (value: unknown, meta?: TraceContextMeta) => {
            const parseResult = PickOptionsResultSchema.safeParse(value);
            if (!parseResult.success) {
              reject(
                new MetaError('Invalid pick-options response payload', {
                  sessionId,
                  requestId,
                  cause: parseResult.error,
                })
              );
              return;
            }
            setResponseMetadata?.(meta ?? {});
            resolve(parseResult.data);
          };
          rejectPendingRequest = (error, meta) => {
            setResponseMetadata?.(meta ?? {});
            reject(error);
          };
        }
      );

      // Start before yielding and await after forwarding, as for permissions.
      const timeoutExtension =
        this.droidRegistry.safeExtendSessionTimeout(sessionId);

      const parentContext = event._meta?.traceparent
        ? OtelTracing.extractContext(event._meta)
        : undefined;

      // Counted and handled as the permission prompt's is.
      pendingResponsePromise.then(
        () => {
          void this.droidRegistry.safeExtendSessionTimeout(sessionId);
        },
        () => {}
      );

      await OtelTracing.trace(
        SpanName.DAEMON_RECEIVE_PICK_OPTIONS_REQUEST,
        async () => {
          const _meta: TraceContextMeta = {};
          OtelTracing.injectContext(_meta, OtelTracing.getCurrentContext());

          const pickOptionsRequest: DaemonPickOptions = {
            type: 'request' as const,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            jsonrpc: JSONRPC_VERSION,
            id: requestId,
            method: DaemonDroidEvent.PICK_OPTIONS,
            params: { sessionId, ...event.params },
            _meta: _meta.traceparent ? _meta : undefined,
          };

          const listenerSessionId = this.getListenerSessionId(sessionId);
          this.pendingDaemonRequests.addRequest({
            sessionId,
            listenerSessionId,
            payload: pickOptionsRequest,
            resolve: resolvePendingRequest,
            reject: rejectPendingRequest,
            owner: client,
          });
          this.droidRegistry.markUserAttentionRequested(sessionId);

          const activeListener =
            this.droidRegistry.getActiveListenerForSession(sessionId);
          const ownerListener =
            this.droidRegistry.getActiveListenerForSession(listenerSessionId);
          if (
            (!activeListener || !activeListener.isOpen()) &&
            ownerListener &&
            this.rehydrateChildForListener({
              executionSessionId: sessionId,
              listenerSessionId,
              listener: ownerListener,
            })
          ) {
            return;
          }
          if (activeListener) {
            this.dispatchPendingRequest(requestId, sessionId, activeListener);
          } else {
            logInfo(
              '[Daemon] Queued pick-options request without active listener',
              { requestId, sessionId }
            );
          }
        },
        {
          attributes: {
            [SpanAttribute.SESSION_ID]: sessionId,
            [SpanAttribute.RPC_REQUEST_ID]: requestId,
          },
          parentContext,
        }
      );

      await timeoutExtension;

      return pendingResponsePromise;
    });

    // An unload that leaves the worker's tool calls in the saved session
    // parks the resumable prompts for the rerun and drops the rest; a
    // teardown that retires the worker drops them all and releases their
    // callbacks, because no answer can reach the tool calls behind them.
    // Explicit user stops reject them before either runs. Only this worker's
    // prompts are touched: a replacement raises and rebinds prompts for the
    // same session before its predecessor is torn down.
    return ({ resumesPendingTools }) => {
      client.clearPermissionHandler();
      client.clearAskUserHandler();
      client.clearPickOptionsHandler();

      if (resumesPendingTools) {
        this.pendingDaemonRequests.parkRequestsForSession(sessionId, {
          owner: client,
        });
      } else {
        this.pendingDaemonRequests.dropRequestsForSession(sessionId, {
          owner: client,
          error: new DroidConnectionEndedError(
            'Session worker torn down before the prompt was answered',
            { sessionId }
          ),
        });
      }
    };
  }

  /**
   * Get the method that initiated a request (for routing responses)
   */
  isPendingRequestRoutedToSession(
    requestId: string,
    sessionId: string
  ): boolean {
    return this.pendingDaemonRequests.isRequestRoutedToSession(
      requestId,
      sessionId
    );
  }

  /** The session that raised a pending request. */
  getPendingRequestSessionId(requestId: string): string | undefined {
    return this.pendingDaemonRequests.getSessionIdForRequest(requestId);
  }

  /**
   * Whether the caller that sent `response` may answer its pending request;
   * see {@link PendingDaemonRequestStore.admitsAnswerer}.
   */
  admitsPendingRequestAnswer(
    response: JsonRpcBaseResponseSuccess | JsonRpcBaseResponseFailure
  ): boolean {
    return this.pendingDaemonRequests.admitsAnswerer(
      String(response.id),
      response._meta?.requestAttribution
    );
  }

  getPendingRequestMethod(requestId: string): DaemonDroidEvent | undefined {
    const pendingMethod =
      this.pendingDaemonRequests.getPendingMethod(requestId);
    return pendingMethod;
  }

  rejectPendingInteractiveRequestsForSessions(
    sessionIds: string[],
    error: MetaError | RequestCancelledError,
    reason: PendingDaemonRequestRejectReason = PendingDaemonRequestRejectReason.Unknown,
    options: { preserveQueuedAskUser?: boolean } = {}
  ): void {
    for (const sessionId of sessionIds) {
      const rejectedCount = this.pendingDaemonRequests.rejectRequestsForSession(
        sessionId,
        error,
        reason,
        options
      );

      if (rejectedCount > 0) {
        if (error instanceof RequestCancelledError) {
          logInfo(
            '[Daemon] Cancelled pending interactive requests for session',
            {
              sessionId,
              count: rejectedCount,
              cause: error,
            }
          );
        } else {
          logException(
            error,
            '[Daemon] Rejected pending interactive requests for session',
            {
              sessionId,
              count: rejectedCount,
            }
          );
        }
      }
    }
  }

  /**
   * A worktree setup profile (or a cold droid spawn) can outlive the client's
   * request timeout, and the client then retries `initialize_session` with the
   * same session id. The retry has to join the attempt already running: a
   * second attempt derives the same worktree name, and `git worktree add`
   * fails on the checkout its predecessor already created — leaving the user
   * with an opaque "Failed to set up worktree for session" while the first
   * attempt goes on to succeed.
   */
  private async handleInitializeSession(
    context: IAuthedDaemonConnection,
    request: DaemonInitializeSessionRequest,
    imported?: ImportedSession
  ): Promise<DaemonInitializeSessionResult> {
    const requestedSessionId = request.params.sessionId;
    // An empty id names no session: the worker would choose its own.
    const sessionUuid = requestedSessionId || crypto.randomUUID();
    if (!requestedSessionId) {
      return await this.droidRegistry.withSessionLifetime(
        sessionUuid,
        (lifetime) =>
          this.initializeSessionWithContentsCloudSync(
            context,
            request,
            sessionUuid,
            lifetime,
            imported
          )
      );
    }

    let pendingInitialize =
      this.sessionLoads.pendingInitialize(requestedSessionId);
    // A close sent during that initialize ends the session it starts, so a
    // request sent after the close waits it out and opens the session anew.
    while (pendingInitialize?.closedWith) {
      await pendingInitialize.operation.catch(() => undefined);
      pendingInitialize =
        this.sessionLoads.pendingInitialize(requestedSessionId);
    }
    if (pendingInitialize) {
      // Joining bypasses the end-to-end access checks a fresh initialize
      // performs, so a caller authenticated as a different user or org must
      // not attach to the attempt. Report the session as unknown rather than
      // confirming to an unauthorized caller that it exists.
      // Every member connection authenticates as the service account, so
      // the operator distinguishes them: one member must not join another's
      // pending initialize.
      if (
        !isSamePrincipal(
          pendingInitialize.initiator,
          connectionPrincipal(context)
        )
      ) {
        throw new SessionNotFoundError(requestedSessionId);
      }
      // The join answers a retry of the same create, which loads its own
      // tools only by starting the session; another list would get none.
      const preloadToolIds = new Set(request.params.preloadToolIds);
      if (
        preloadToolIds.size !== pendingInitialize.preloadToolIds.size ||
        [...preloadToolIds].some(
          (id) => !pendingInitialize.preloadToolIds.has(id)
        )
      ) {
        throw new PreloadToolIdsRefusalError(
          PreloadToolIdsRefusal.PendingCreateDiffers,
          requestedSessionId
        );
      }
      logInfo('[Daemon] Waiting for pending session initialization', {
        sessionId: requestedSessionId,
      });
      // Held until the retry returns, so the lifetime the attempt was
      // claimed in is not dropped before the retry looks at it.
      return await this.droidRegistry.withSessionLifetime(
        requestedSessionId,
        async () => {
          // The attempt's refusal or failure is the retry's answer, except a
          // join refused for the tool lists its own caller named: that
          // leaves the session running, for this caller to join under its
          // own, in the attempt's lifetime like any retry.
          const result = await pendingInitialize.operation.catch(
            (error: unknown) => {
              if (error instanceof JoinToolListRefusedError) return undefined;
              throw error;
            }
          );
          const within = pendingInitialize.lifetime;
          try {
            if (result === undefined) {
              return await this.joinOpenedSession(
                context,
                requestedSessionId,
                request.params,
                { within }
              );
            }
            // The attempt may have asked for fewer restrictions than this
            // caller, and the retry can arrive on a different websocket,
            // which its load lists on the session. The settings are that
            // load's: the attempt's are its own caller's.
            const loaded = await this.loadForInitialize(
              context,
              requestedSessionId,
              request.params,
              { within }
            );
            return { ...result, settings: loaded.settings };
          } catch (error) {
            // A close or archive ended the attempt's lifetime, or no worker
            // serves the session: the retry sends nothing.
            if (error instanceof SessionLoadNotDispatchedError) {
              return await this.answerUndispatchedRetry(
                context,
                requestedSessionId,
                request.params,
                { result, ended: error }
              );
            }
            throw error;
          }
        }
      );
    }

    // Nothing has yielded since the look above found no initialize pending.
    return await this.sessionLoads.initialize(
      requestedSessionId,
      connectionPrincipal(context),
      new Set(request.params.preloadToolIds),
      async (claim, opened, lifetime) => {
        const result = opened
          ? await this.joinOpenedSession(
              context,
              requestedSessionId,
              request.params,
              { joiningInitialize: claim }
            )
          : await this.initializeSessionWithContentsCloudSync(
              context,
              request,
              sessionUuid,
              lifetime,
              imported
            );
        if (claim.closedWith) {
          await this.closeSession(requestedSessionId, claim.closedWith);
        }
        return result;
      }
    );
  }

  /**
   * The tool lists a session's settings file holds, a list it leaves out
   * being none. A session born with no tool lists has no file, so no file is
   * no lists. A file that cannot be read or holds no settings, or a
   * transcript that cannot be found, leaves both lists out: not known.
   */
  private static readSessionToolLists(
    sessionId: string
  ): JoinedSessionToolLists {
    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    const read = settingsPath
      ? readSessionSettingsState(settingsPath)
      : undefined;
    switch (read?.state) {
      case 'absent':
        return { restrictToolIds: [], enabledToolIds: [] };
      case 'present':
        return {
          restrictToolIds: read.settings.restrictToolIds ?? [],
          enabledToolIds: read.settings.enabledToolIds ?? [],
        };
      default:
        return {};
    }
  }

  /**
   * Answers a retry whose load cannot be sent (`ended`), from what its
   * attempt left (`result`). The caller's access is checked first whenever
   * the answer would tell it about the session as it is now: a refused
   * attempt left no result, so the retry hears that the session was archived
   * or that it ended (`ended`), as a conflict, not a daemon fault; and a
   * worker still connected may be listed. A succeeded attempt's result is
   * the answer, its named lists judged against the ones that result reports,
   * so a session with no worker left is neither said to run wider nor shown
   * what its settings say now; a list the result leaves out is not known.
   * The retry is listed on a worker still connected only when the session is
   * not archived, and then by what that worker runs with, which its answer
   * reports in place of the result's lists.
   */
  private async answerUndispatchedRetry(
    context: IAuthedDaemonConnection,
    sessionId: string,
    params: DaemonInitializeSessionRequest['params'],
    {
      result,
      ended,
    }: {
      result: DaemonInitializeSessionResult | undefined;
      ended: SessionLoadNotDispatchedError;
    }
  ): Promise<DaemonInitializeSessionResult> {
    const served = () =>
      this.droidRegistry.getDroidClient(sessionId)?.isConnected === true;
    if (result === undefined || served()) {
      await this.assertSessionAccessibleForOrganization(context, sessionId);
    }
    // Decided after that check: the worker may have exited, or the session
    // been archived, while it ran.
    if (result === undefined) {
      DroidRequestHandler.assertSessionNotArchived(sessionId);
      throw ended;
    }
    if (!served() || DroidRequestHandler.isSessionArchived(sessionId)) {
      DroidRequestHandler.refuseWiderJoin(
        sessionId,
        params,
        () => result.settings,
        'answered'
      );
      return result;
    }
    const admitted = DroidRequestHandler.refuseWiderJoin(
      sessionId,
      params,
      () => DroidRequestHandler.readSessionToolLists(sessionId),
      'running'
    );
    await this.sessionLoads.attach(context, sessionId);
    return {
      ...result,
      settings: {
        ...result.settings,
        ...admitted,
        // The worker reports its enabled tools under both names.
        ...(admitted.enabledToolIds && {
          additionalToolIds: admitted.enabledToolIds,
        }),
      },
    };
  }

  /**
   * An initialize that found its session opened by a load meanwhile joins
   * it as a load would, with that load's checks. Its own launch settings,
   * a requested worktree included, no longer apply, so the result names no
   * worktree: the session already exists, which is what a client that
   * names a session it saved beforehand expects of the daemon. Tools to
   * preload are refused, not dropped: only a start loads them. The refusal
   * says the session is open, so it waits for the access check the load
   * would make, which answers a caller who cannot see the session as unknown.
   */
  private async joinOpenedSession(
    context: IAuthedDaemonConnection,
    sessionId: string,
    params: DaemonInitializeSessionRequest['params'],
    options: Pick<LoadSessionOptions, 'joiningInitialize' | 'within'>
  ): Promise<DaemonInitializeSessionResult> {
    if (params.preloadToolIds?.length) {
      await this.assertSessionAccessibleForOrganization(context, sessionId);
      throw new PreloadToolIdsRefusalError(
        PreloadToolIdsRefusal.SessionAlreadyOpen,
        sessionId
      );
    }
    logInfo('[Daemon] Initialize joining the session a load opened', {
      sessionId,
    });
    const loaded = await this.loadForInitialize(
      context,
      sessionId,
      params,
      options
    );
    return {
      sessionId,
      hostId: loaded.hostId,
      session: loaded.session,
      hasOlderMessages: loaded.hasOlderMessages,
      mcpServers: loaded.mcpServers,
      settings: loaded.settings,
      gitRepo: loaded.gitRepo,
      enforcesQueueOwnership: loaded.enforcesQueueOwnership,
    };
  }

  /**
   * Loads a session an initialize joins with what a load of the same client
   * would send, so reloading the worker keeps its MCP auth relay and
   * attribution and applies the initialize's restrictions. The output format
   * is left out: a different one would restart the worker. A load request
   * carries no allow-only or enabled tool list, so the load is refused when
   * the session runs wider than either list the initialize names.
   */
  private async loadForInitialize(
    context: IAuthedDaemonConnection,
    sessionId: string,
    params: DaemonInitializeSessionRequest['params'],
    options: Pick<LoadSessionOptions, 'joiningInitialize' | 'within'>
  ): Promise<DaemonLoadSessionResult> {
    return await this.handleLoadSession(
      context,
      {
        sessionId,
        mcpServers: params.mcpServers,
        // Omitted, the worker would drop the callback the session already
        // has, and with it pending sign-ins.
        mcpOAuthCallbackUri:
          params.mcpOAuthCallbackUri ??
          this.droidRegistry.getSessionState(sessionId)?.mcpOAuthCallbackUri,
        sessionOriginHint: params.sessionOriginHint,
        clientCapabilities: params.clientCapabilities,
        autoRejectPermissionRequests: params.autoRejectPermissionRequests,
        disableBuiltinSkills: params.disableBuiltinSkills,
        disabledToolIds: params.disabledToolIds,
        sessionSource: params.sessionSource,
        runtimeSettingsPath: params.runtimeSettingsPath,
        requireOrgPolicy: params.requireOrgPolicy,
      },
      {
        ...options,
        joinedToolLists: {
          restrictToolIds: params.restrictToolIds,
          enabledToolIds: params.enabledToolIds,
          additionalToolIds: params.additionalToolIds,
        },
      }
    );
  }

  /**
   * Refuses a join whose named tool list the session exceeds: an allow-only
   * list that leaves out an id the session's allow-only list names, or
   * enabled tools, with the additional ids the worker enables with them,
   * that leave out an id the session enables. An empty allow-only list asks
   * for no restriction. Ids are compared literally, the conservative
   * reading: two spellings of one tool are refused, never admitted. The
   * lists are read from `held`, only when the join names one: the session's
   * settings file, their one holder, for a session that is `running`
   * (`readSessionToolLists`), or the result a retry is `answered` with. A
   * list `held` leaves out is not known, and refuses a join that names it.
   * Returns the lists of the session that an admitted join was judged
   * against, only those it names. This is a check at admission only: a settings update, before the load
   * reaches the worker or at any time after, can widen the session for every
   * client of it, this one included, as it can for the client that opened
   * it.
   */
  private static refuseWiderJoin(
    sessionId: string,
    asked: NonNullable<LoadSessionOptions['joinedToolLists']>,
    held: () => JoinedSessionToolLists,
    source: 'running' | 'answered'
  ): JoinedSessionToolLists {
    const restrictToolIds = asked.restrictToolIds ?? [];
    const enabledToolIds = mergeAdditionalToolIds(asked);
    if (restrictToolIds.length === 0 && enabledToolIds === undefined) {
      return {};
    }
    const lists = held();
    const refuse = (
      refusal: JoinToolListRefusedError['refusal']
    ): JoinToolListRefusedError => {
      const { option, appliedToolIds } = refusal;
      const asks =
        option === 'restrictToolIds'
          ? "this initialize's restrictToolIds"
          : "this initialize's enabledToolIds and additionalToolIds";
      const unnamed = appliedToolIds?.filter(
        (id) => !refusal.requestedToolIds.includes(id)
      );
      const found =
        source === 'running'
          ? appliedToolIds === undefined
            ? `The tool lists session ${sessionId} runs with could not be read`
            : appliedToolIds.length === 0
              ? `Session ${sessionId} is already running with no ${option}`
              : `Session ${sessionId} is already running and its ${option} name ${unnamed?.join(', ')}`
          : appliedToolIds === undefined
            ? `The answer to the initialize this retries does not report the ${option} of session ${sessionId}`
            : appliedToolIds.length === 0
              ? `The answer to the initialize this retries reports no ${option} for session ${sessionId}`
              : `The answer to the initialize this retries reports ${option} for session ${sessionId} that name ${unnamed?.join(', ')}`;
      const requested =
        option === 'restrictToolIds'
          ? 'the restrictToolIds this initialize named'
          : 'the enabled tools this initialize named';
      return new JoinToolListRefusedError(
        appliedToolIds === undefined
          ? `${found}, so joining it could allow tools outside ${requested}. Start a new session to use that list.`
          : appliedToolIds.length > 0
            ? `${found}, which ${asks} do not name. Start a new session to use that list.`
            : source === 'running'
              ? `${found}, so joining it would allow tools outside ${requested}. Start a new session to use that list.`
              : `${found}, which does not meet ${requested}. Start a new session to use that list.`,
        sessionId,
        refusal
      );
    };
    if (restrictToolIds.length > 0) {
      const appliedToolIds = lists.restrictToolIds;
      if (
        appliedToolIds === undefined ||
        appliedToolIds.length === 0 ||
        appliedToolIds.some((id) => !restrictToolIds.includes(id))
      ) {
        throw refuse({
          option: 'restrictToolIds',
          requestedToolIds: restrictToolIds,
          ...(appliedToolIds && { appliedToolIds }),
        });
      }
    }
    if (enabledToolIds !== undefined) {
      const appliedToolIds = lists.enabledToolIds;
      if (
        appliedToolIds === undefined ||
        appliedToolIds.some((id) => !enabledToolIds.includes(id))
      ) {
        throw refuse({
          option: 'enabledToolIds',
          requestedToolIds: enabledToolIds,
          ...(appliedToolIds && { appliedToolIds }),
        });
      }
    }
    return {
      ...(restrictToolIds.length > 0 && {
        restrictToolIds: lists.restrictToolIds,
      }),
      ...(enabledToolIds !== undefined && {
        enabledToolIds: lists.enabledToolIds,
      }),
    };
  }

  /**
   * Keeps the sync lookup inside the deduplicated operation, so a retry that
   * arrives while the response is still being prepared joins this attempt
   * instead of starting a second worker.
   */
  private async initializeSessionWithContentsCloudSync(
    context: IAuthedDaemonConnection,
    request: DaemonInitializeSessionRequest,
    sessionUuid: string,
    lifetime: SessionLifetime,
    imported?: ImportedSession
  ): Promise<DaemonInitializeSessionResult> {
    // Held before anything of the start has run: its worktree, its hooks,
    // its worker.
    const result = await this.droidRegistry.hostingSession(sessionUuid, () =>
      this.initializeSessionOnce(
        context,
        request,
        sessionUuid,
        lifetime,
        imported
      )
    );
    return await this.withContentsCloudSync(result.sessionId, result);
  }

  /**
   * Starts the session `sessionUuid`. One copied from another session
   * (`imported`) starts with that session's transcript, in a worktree holding
   * its code when the copy carried code.
   */
  private async initializeSessionOnce(
    context: IAuthedDaemonConnection,
    request: DaemonInitializeSessionRequest,
    sessionUuid: string,
    lifetime: SessionLifetime,
    imported?: ImportedSession
  ): Promise<DaemonInitializeSessionResult> {
    const { params: typedParams } = request;
    // The authenticated daemon connection is the ownership authority. A
    // renderer can briefly retain the previous org while Desktop rotates the
    // daemon, so never let that stale hint reject or stamp a new session.
    const organizationId = context.user.orgId;
    const importedHistory = imported && {
      sourceSessionId: imported.sourceSessionId,
      events: imported.history,
    };
    const importedCode = imported?.code;

    await enforceMissionPolicyForDaemon(
      typedParams.interactionMode,
      context,
      getMissionSessionRoleFromTags(typedParams.tags) ??
        typedParams.decompSessionType,
      typedParams.tags
    );

    logInfo('[Daemon] Droid InitializeSession method called', {
      sessionId: sessionUuid,
    });

    // Resolve cwd once (trim, expand `~`, normalize) so every downstream
    // consumer (process spawn, registry, automations) sees an
    // absolute path. `cwd` is required by InitializeSessionRequestParamsSchema,
    // so no undefined-fallback branch is needed here.
    const resolvedCwd = resolveWorkingDirectory(typedParams.cwd);

    // Validate the resolved cwd before spawning the droid process so callers
    // get a structured INVALID_PARAMS error instead of an opaque "Failed to
    // send request" produced by a child_process spawn failure on a missing
    // directory.
    let cwdValidation = await validateWorkingDirectory(resolvedCwd);
    if (
      !cwdValidation.isValid &&
      isAutomationRunSession(typedParams.tags) &&
      isUserAutomationCwd(resolvedCwd)
    ) {
      try {
        await fs.promises.mkdir(resolvedCwd, { recursive: true });
        cwdValidation = await validateWorkingDirectory(resolvedCwd);
        logInfo(
          '[Daemon] Automation created missing run cwd before session init',
          {
            sessionId: sessionUuid,
            path: resolvedCwd,
          }
        );
      } catch (err) {
        logWarn('[Daemon] Automation failed to create missing run cwd', {
          sessionId: sessionUuid,
          path: resolvedCwd,
          cause: err,
        });
      }
    }
    if (!cwdValidation.isValid) {
      throw new InvalidSessionCwdError(
        typedParams.cwd,
        cwdValidation.error ?? 'Invalid working directory'
      );
    }

    // A session created right after startup (a new computer) resolves its
    // model from settings.json, so the connected providers must be written.
    await waitForConnectedModelProvidersSync();

    // The request's `worktreeDir` is deprecated:
    // the checkout goes under the single root the user's setting names, so that
    // only one root's worktrees ever need their lifecycle managed. A request
    // that still carries the field is served, minus the override.
    if (typedParams.worktreeDir !== undefined) {
      logWarn(
        '[Daemon] Ignoring deprecated worktreeDir; using the worktree directory setting',
        { sessionId: sessionUuid }
      );
    }
    const worktreeDefaults = await getWorktreeDefaults();
    const worktreesRoot = resolveWorktreesRoot(
      worktreeDefaults.worktreeDirectory
    );
    // A session started from another session's code runs in a worktree
    // holding that code, in place of the requested cwd.
    const worktree: SessionWorktree = importedCode
      ? await this.createSessionCodeWorktree(context, importedCode, {
          sessionId: sessionUuid,
          autoDeleteLimit: worktreeDefaults.worktreeAutoDeleteLimit,
        })
      : await this.resolveSessionWorktree(context, typedParams, {
          sessionId: sessionUuid,
          cwd: resolvedCwd,
          autoDeleteLimit: worktreeDefaults.worktreeAutoDeleteLimit,
        });
    const { worktreeInfo, lifecycle: effectiveWorktreeLifecycle } = worktree;
    let effectiveCwd = worktree.cwd;
    let client: DroidClient | undefined;
    let stopForwarding: (() => void) | undefined;
    let cleanup: SessionCleanup | undefined;
    let endStartup: (() => Promise<void>) | undefined;
    let pushedModels:
      | ReturnType<typeof DroidRequestHandler.trackPushedAvailableModels>
      | undefined;

    // Everything after the worktree exists runs inside this try, so a failure
    // at any later step discards a checkout this launch created and releases
    // its creation hold.
    try {
      // Automation *create* (setup) sessions are dispatched with the machine
      // home directory as cwd, but the setup agent scaffolds files using paths
      // relative to its working directory. Running in home leaks the scaffold
      // (`HEARTBEAT.md`, `memory/`, `reports/`, `VISUAL.html`) into `~` instead
      // of the automation directory. Resolve the automation directory from the
      // home-dir base and run the setup session inside it so relative paths
      // resolve correctly regardless of prompt wording. Worktree sessions keep
      // their derived worktree cwd.
      const createAutomationCwd = worktreeInfo
        ? undefined
        : resolveCreateAutomationCwd(typedParams.tags);
      if (createAutomationCwd) {
        // Best-effort: a mkdir failure must not block session init. Fall back to
        // the original (home) cwd, mirroring the non-blocking visual-scaffold
        // step (`ensureAutomationVisualFile`) that previously created this
        // directory.
        try {
          await fs.promises.mkdir(createAutomationCwd, { recursive: true });
          effectiveCwd = createAutomationCwd;
          logInfo(
            '[Daemon] Running create session inside automation directory',
            { sessionId: sessionUuid, path: createAutomationCwd }
          );
        } catch (err) {
          logWarn(
            '[Daemon] Failed to create automation directory; using home cwd',
            { sessionId: sessionUuid, path: createAutomationCwd, cause: err }
          );
        }
      }

      // Create new DroidClient with ProcessTransport, passing token via env var
      const structuredOutputFormat = resolveStructuredOutputFormat(
        typedParams,
        null
      );
      const sessionOriginHint = this.getSessionOriginHintForSpawn(
        context,
        typedParams
      );
      const requestedExplicitCallingMetadata = typedParams.callingMetadata;
      const explicitParentListeners = requestedExplicitCallingMetadata
        ? this.droidRegistry.getListenersForSession(
            requestedExplicitCallingMetadata.callingSessionId
          )
        : [];
      const explicitParentIsLocal =
        requestedExplicitCallingMetadata !== undefined &&
        (explicitParentListeners.length > 0 ||
          this.droidRegistry.getSessionState(
            requestedExplicitCallingMetadata.callingSessionId
          ) !== undefined);
      // A child runner may name its own session as the parent, the same rule
      // tag lineage applies to child IPC; any other connection must be a
      // verified parent listener or same-process, or name a non-local parent.
      const trustedExplicitCallingMetadata =
        requestedExplicitCallingMetadata &&
        context.caller === ClientType.CLI &&
        (context.sourceSessionId === undefined
          ? !explicitParentIsLocal ||
            explicitParentListeners.includes(context) ||
            context.isTrustedSameProcessConnection === true
          : context.sourceSessionId ===
            requestedExplicitCallingMetadata.callingSessionId)
          ? requestedExplicitCallingMetadata
          : undefined;
      const { tags: canonicalTags, lineage } =
        canonicalizeInitializeSessionLineage({
          tags: typedParams.tags,
          sourceSessionId: context.sourceSessionId,
          sessionId: sessionUuid,
          isTrustedInitializerForSession: (requestedSessionId) =>
            this.droidRegistry
              .getListenersForSession(requestedSessionId)
              .includes(context) ||
            context.isTrustedSameProcessConnection === true,
          explicitCallingMetadata: trustedExplicitCallingMetadata,
        });
      const trustedCallingSessionId = lineage?.callingSessionId;
      const trustedCallingToolUseId = lineage?.callingToolUseId;
      const namedRuntimeSettingsPath =
        DroidRequestHandler.runtimeSettingsPathIn(
          effectiveCwd,
          typedParams.runtimeSettingsPath
        );
      const runtimeSettings = await this.bindRuntimeSettingsContent(
        await this.resolveRuntimeSettingsForInitialize({
          context,
          // One that adopts a transcript the lifetime has a file for, with no
          // worker running, starts under that file.
          selected: DroidRequestHandler.selectedRuntimeSettings(
            lifetime,
            namedRuntimeSettingsPath === undefined
              ? undefined
              : {
                  file: await DroidRequestHandler.admitRuntimeSettingsFile(
                    namedRuntimeSettingsPath
                  ),
                  named: namedRuntimeSettingsPath,
                }
          ),
          tags: canonicalTags,
          lineageParentSessionId: trustedCallingSessionId,
        })
      );
      if (worktreeInfo?.isNewlyCreated) {
        // The agent resolves its checkout's trust from user settings itself,
        // so the grant has to be persisted before it starts. Without it the
        // session runs as it would in any untrusted folder.
        try {
          await getDaemonFolderTrust().trustCreatedCheckout({
            sourceCwd: worktree.sourceCwd ?? resolvedCwd,
            checkoutPath: worktreeInfo.path,
          });
        } catch (error) {
          logWarn('[Daemon] Failed to trust the created worktree', {
            errorName: getErrorName(error),
          });
        }
      }
      const transport = this.createAgentTransport(
        await this.buildAgentLaunch({
          cwd: effectiveCwd,
          context,
          sourceSessionId: sessionUuid,
          runtimeSettings,
          skipPermissionsUnsafe: typedParams.skipPermissionsUnsafe,
          traceProcessConnect: true,
          requireOrgPolicy: typedParams.requireOrgPolicy,
        })
      );
      client = this.createDroidClient({
        transport,
        ...(isBackendDispatchedAutomationRun(typedParams)
          ? { sessionInitTimeout: AUTOMATION_SESSION_INIT_TIMEOUT_MS }
          : {}),
      });
      pushedModels = DroidRequestHandler.trackPushedAvailableModels(client);
      endStartup = await this.admitAgentStart(
        effectiveCwd,
        client,
        // The tags as declared: a start that calls itself a Task takes the
        // Task share even when its lineage is not attested.
        hasTaskSubagentSessionTag(typedParams.tags)
          ? SessionStartKind.TaskSubagent
          : SessionStartKind.Other,
        { sessionId: sessionUuid, created: true }
      );
      // The worker publishes while it initializes (a SessionStart hook's
      // start, MCP status), before it answers.
      stopForwarding = this.forwardSessionNotifications(client, sessionUuid);
      await this.connectDroidTransport({
        transport,
        context,
        sourceSessionId: sessionUuid,
      });
      // A caller this worker cannot serve records nothing of the session.
      const caller = getRequestStore()?.requestAttribution;
      if (!client.assertServesIfKnown(caller)) await client.admit(caller);

      // Initialize session. `pullFromOrigin` is daemon-only: the daemon
      // already honoured it (worktree base fetch above, working-tree pull on
      // the first turn), so the CLI never sees it.
      const {
        token: _token,
        callingMetadata: _callingMetadata,
        structuredOutputFormat: _structuredOutputFormat,
        pullFromOrigin: _pullFromOrigin,
        requireOrgPolicy: _requireOrgPolicy,
        ...initializeSessionParams
      } = typedParams;
      const restrictions = this.droidRegistry.restrictionsWith(
        lifetime,
        typedParams
      );
      const told = this.sessionClientToldToWorker(
        sessionUuid,
        context,
        sessionOriginHint,
        typedParams.clientCapabilities
      );
      // Written in the tick the worker was found to serve the caller, so a
      // registry shutdown queued behind that check cancels a request already
      // sent.
      const initialized = client.initializeSession({
        ...initializeSessionParams,
        ...restrictions,
        // LOCAL_MACHINE_ID is the client's routing label for "the daemon I
        // reached", not the session's machine: on a computer, that is this
        // daemon's computer id. A workspace sandbox id is a backend-owned
        // routing capability, so sandbox sessions keep the label.
        machineId:
          typedParams.machineId === LOCAL_MACHINE_ID &&
          this.machineType === MachineType.Computer
            ? this.machineId
            : typedParams.machineId,
        ...(importedHistory && { importedHistory }),
        sessionId: sessionUuid,
        heldBySender: this.droidRegistry.heldBySender,
        organizationId,
        tags: canonicalTags,
        ...structuredOutputFormatRpcFields(structuredOutputFormat),
        cwd: effectiveCwd,
        ...told.client,
        ...(lineage?.source === 'explicit' && {
          callingMetadata: {
            callingSessionId: lineage.callingSessionId,
            callingToolUseId: lineage.callingToolUseId,
          },
        }),
      });
      let response: Awaited<typeof initialized>;
      try {
        response = await initialized;
      } catch (error) {
        rethrowCodedDroidProtocolError(
          error,
          'Failed to initialize session',
          sessionUuid,
          { includeData: true }
        );
        throw error;
      }

      const result = InitializeSessionResultSchema.parse(response.result);
      if (result.sessionId !== sessionUuid) {
        throw new MetaError('Worker initialized a different session', {
          sessionId: sessionUuid,
          value: result.sessionId,
        });
      }

      // Answer the worker's prompts from here on. A failed
      // initialization is rolled back by the launch path; successful
      // ephemeral worktrees are cleaned up when their last session is archived
      // or by receipt-qualified crash recovery.
      cleanup = DroidRequestHandler.combineCleanups(
        stopForwarding,
        this.answerSessionPrompts(client, sessionUuid)
      );

      // Track automation sessions for visual snapshots and post-run sync.
      // Accepts run-typed tags, plus create- and improve-typed tags that
      // carry an automationId (create since AUT-227, which fixed 500s during
      // create). An improve ("Edit with session") session edits the
      // automation's files in place; tracking it syncs those edits on each
      // idle, which is how they reach the record from a Computer provisioned
      // for the edit alone instead of waiting on the periodic sync there.
      const automationTag = typedParams.tags?.find((tag) => {
        const type = String(tag.metadata?.type ?? '');
        return (
          tag.name === 'automation' &&
          (type === 'run' ||
            ((type === 'create' || type === 'improve') &&
              tag.metadata?.automationId !== undefined))
        );
      });
      const automationTagType = String(automationTag?.metadata?.type ?? '');
      const tagAutomationId = String(
        automationTag?.metadata?.automationId ?? ''
      );
      const automationName = automationTag?.metadata?.automationName
        ? String(automationTag.metadata.automationName)
        : 'Automation';
      // Run sessions may execute in the automation's configured
      // `workingDirectory` instead of its scaffold directory, so the session
      // cwd cannot be assumed to be the scaffold path. Resolve the scaffold
      // directory via local discovery so VISUAL.html bookkeeping and visual
      // snapshots stay anchored to the automation directory, falling back to
      // the session cwd only when the automation cannot be found locally.
      // The directory is settled before the worker registers: one that
      // cannot hold the automation's files refuses the session before a
      // connection is listed for it or a held notification is sent.
      const automationPath = !automationTag
        ? undefined
        : automationTagType === 'create'
          ? (createAutomationCwd ??
            resolveCreateAutomationPath(
              automationTag.metadata?.automationSlug
                ? String(automationTag.metadata.automationSlug)
                : automationName,
              tagAutomationId || undefined
            ))
          : ((tagAutomationId
              ? (await this.discoverAutomationById(tagAutomationId))?.path
              : undefined) ?? resolvedCwd);
      if (automationPath !== undefined) {
        resolveAutomationVisualPath(automationPath);
      }

      // The repository the checkout was cut from. Persisted with the session
      // below and read by the lifecycle passes, which run git against the
      // repository itself (branch deletion, setup profiles), so it
      // stays the main repo even when `cwd` is already inside a worktree.
      const worktreeRepoRoot = worktreeInfo
        ? (resolveRepoRoot(effectiveCwd) ?? worktreeInfo.repoRoot)
        : undefined;
      // Grouping key. It must resolve the same way as the registry's fallback
      // for a session that has none (`getAllSessionsWithStates`), because
      // `handleLoadSession` re-registers without a `repoRoot` and so takes that
      // fallback: resolving differently here would move a session between
      // groups when it is resumed or the daemon restarts. Sessions in a
      // Factory-created checkout are re-grouped under their parent project from
      // the worktree metadata, not from this key.
      const sessionGroupRoot = worktreeInfo
        ? (resolveCheckoutRoot(effectiveCwd, worktreesRoot) ??
          worktreeInfo.path)
        : undefined;
      await this.droidRegistry.registerClient({
        sessionId: sessionUuid,
        droidClient: client,
        connection: context,
        cleanupFn: cleanup,
        cwd: effectiveCwd,
        repoRoot: sessionGroupRoot,
        worktreeInfo,
        worktreeLifecycle: effectiveWorktreeLifecycle,
        hostId: result.hostId,
        decompSessionType: typedParams.decompSessionType,
        tags: withRunnerMissionV2Tag(canonicalTags, result.settings?.tags),
        callingSessionId: trustedCallingSessionId,
        callingToolUseId: trustedCallingToolUseId,
        inactivityTimeoutMs: typedParams.inactivityTimeoutMs,
        skipPermissionsUnsafe: typedParams.skipPermissionsUnsafe,
        runtimeSettingsPath: runtimeSettings.path,
        runtimeSettingsSource: runtimeSettings.source,
        runtimeSettingsSha256: runtimeSettings.sha256,
        structuredOutputFormat,
        disableInactivityTimeout: typedParams.disableInactivityTimeout,
        clientCapabilities: typedParams.clientCapabilities,
      });
      await this.saveSessionClient(sessionUuid, told);
      this.recordMcpOAuthCallbackUri(
        sessionUuid,
        typedParams.mcpOAuthCallbackUri
      );

      if (worktreeInfo && worktreeRepoRoot) {
        DroidRequestHandler.persistSessionWorktreeMetadata(
          sessionUuid,
          worktreeInfo,
          {
            lifecycle: effectiveWorktreeLifecycle,
            repoRoot: worktreeRepoRoot,
            setupProfileId: typedParams.worktreeSetupProfileId,
          }
        );
      }

      // Set initial message count from initialized session
      this.droidRegistry.setMessagesCount(
        sessionUuid,
        result.session.messages.length
      );
      this.cronRuntime.sync();

      this.queueWorktreeLaunchOperations(sessionUuid, typedParams, worktree);

      // Title-stamp any session created with an automation tag that carries a
      // human-readable name (added by #13818 / AUT-256).
      const titleStampTag = typedParams.tags?.find(
        (tag) => tag.name === 'automation'
      );
      const titleStampName = titleStampTag?.metadata?.automationName
        ? String(titleStampTag.metadata.automationName).trim()
        : '';
      if (titleStampTag && titleStampName) {
        try {
          await DroidRequestHandler.enqueueSessionOperation(
            this.sessionRequestLanes.rename,
            sessionUuid,
            () =>
              this.applyManualSessionTitle(
                sessionUuid,
                `[Automation] ${titleStampName}`
              )
          );
        } catch (titleError) {
          logWarn('[Daemon] Automation failed to set session title', {
            sessionId: sessionUuid,
            cause: titleError,
          });
        }
      } else if (titleStampTag) {
        logWarn(
          '[Daemon] Skipping title stamp: automationName missing from tag metadata',
          { sessionId: sessionUuid }
        );
      }

      if (automationTag && automationPath !== undefined) {
        await ensureAutomationVisualFile(automationPath, automationName);
        const parsedTagMetadata = AutomationSessionTagMetadataSchema.safeParse(
          automationTag.metadata
        );
        const tagMetadata = parsedTagMetadata.success
          ? parsedTagMetadata.data
          : undefined;
        const rawTriggerSource = tagMetadata?.triggerSource;
        const triggerSource: AutomationRunTriggerSource | undefined =
          rawTriggerSource && isAutomationRunTriggerSource(rawTriggerSource)
            ? rawTriggerSource
            : undefined;
        if (automationTagType === 'run' && rawTriggerSource && !triggerSource) {
          logWarn(
            '[Daemon] Automation ignoring unrecognized triggerSource on run tag; outcome metrics will not fire',
            {
              automationId: tagAutomationId,
              // eslint-disable-next-line factory/no-nested-log-metadata -- raw unrecognized trigger-source value retained for diagnosis
              value: { rawTriggerSource },
            }
          );
        } else if (automationTagType === 'run' && !rawTriggerSource) {
          logWarn(
            '[Daemon] Automation run tag missing triggerSource; outcome metrics will not fire',
            { automationId: tagAutomationId }
          );
        }
        const automationSessionSourceComputerId =
          typedParams.sessionSource?.platform === SessionPlatform.Automation
            ? typedParams.sessionSource.computerId
            : undefined;
        const executionLocation: 'local' | 'remote' =
          Boolean(automationSessionSourceComputerId) ||
          typedParams.machineId !== LOCAL_MACHINE_ID
            ? 'remote'
            : 'local';
        // Chain lineage and the target reservation receipt the dispatching
        // backend stamped on the tag. Kept on the tracked run so the terminal
        // reports carry them: for a routed org those reports, not the status
        // webhooks, create the hosted record and release the reservation.
        const chainSource: AutomationChainSource | undefined =
          triggerSource === 'automation' &&
          tagMetadata?.sourceAutomationId &&
          tagMetadata.sourceRunId
            ? {
                sourceAutomationId: tagMetadata.sourceAutomationId,
                sourceRunId: tagMetadata.sourceRunId,
              }
            : undefined;
        const outcome: AutomationOutcomeTracking =
          automationTagType === 'run' && triggerSource
            ? {
                kind: 'run',
                executionLocation,
                triggerSource,
                ...(chainSource ? { chainSource } : {}),
                ...(tagMetadata?.reservationId
                  ? { reservationId: tagMetadata.reservationId }
                  : {}),
              }
            : automationTagType === 'create'
              ? { kind: 'create', executionLocation }
              : { kind: 'none' };
        const automationUuid =
          tagMetadata?.automationUuid ??
          (automationTagType === 'create' ? tagAutomationId : undefined);
        await this.setupAutomationOutcomeTracking({
          client,
          sessionId: sessionUuid,
          info: {
            automationId: tagAutomationId,
            automationPath,
            automationUuid,
            outcome,
            // App-initiated automation sessions are user-attended: keep them
            // open across turns and re-publish the visual on each idle so
            // later-turn edits reach the dashboard.
            keepAliveForVisualEdits: true,
            ...(automationTagType === 'create'
              ? { syncRequiresCompleteStructure: true }
              : {}),
            ...(automationTagType === 'improve' ? { editSession: true } : {}),
          },
        });
      }

      // Only now that the worker has accepted the initialize. Every load of
      // the session waits for this initialize, so none reads them earlier.
      this.droidRegistry.recordInSessionLifetime(
        lifetime,
        typedParams,
        runtimeSettings
      );
      if (worktreeInfo) {
        return pushedModels.applyTo({
          ...result,
          worktree: {
            branch: worktreeInfo.branch,
            lifecycle: effectiveWorktreeLifecycle,
            path: worktreeInfo.path,
            ...(worktreeInfo.parentWorktreePath
              ? {
                  parentWorktreePath: worktreeInfo.parentWorktreePath,
                }
              : {}),
            repoRoot: resolveRepoRoot(effectiveCwd) ?? worktreeInfo.repoRoot,
            isNewlyCreated: worktreeInfo.isNewlyCreated,
          },
        });
      }
      return pushedModels.applyTo(result);
    } catch (error) {
      // Reject pending prompts before cleanup drops them.
      if (cleanup) {
        this.rejectPendingInteractiveRequestsForSessions(
          [sessionUuid],
          new MetaError('Session initialization failed', {
            sessionId: sessionUuid,
          }),
          PendingDaemonRequestRejectReason.InitializationFailed
        );
      }

      // Clean up event handlers if they were set up. A worker whose prompts
      // are not answered yet has only its notification listener, which must
      // not hear it exit: nothing of it was shown, and another worker may
      // host the id.
      if (cleanup) {
        cleanup({ resumesPendingTools: false });
      } else {
        stopForwarding?.();
      }

      // Clean up client/transport on failure to prevent leaked child process.
      // The worker registered for the session, which is this start's own once
      // it registered and otherwise one that hosted the session before it, is
      // unregistered through the registry: its close frees the pool slot and
      // leaves no worker behind, whether or not it succeeds. A worker that
      // never registered is closed by the start's end.
      // This comes before the checkout is discarded: the worker holds its
      // working directory, as the start and the worktree setup still do, and
      // any of those holds would refuse the discard.
      if (cleanup && this.droidRegistry.hasDroidClient(sessionUuid)) {
        await this.droidRegistry.unregisterDroidClient(sessionUuid);
      }
      await endStartup?.();
      worktree.reservation?.release();

      // If worktree was created but session init failed afterwards, clean it up.
      if (worktreeInfo) {
        await this.worktrees.discardNewWorktree(
          context,
          worktreeInfo,
          'session init failure',
          worktree.setupProfile
        );
        if (importedCode && worktreeInfo.isNewlyCreated) {
          await DroidRequestHandler.deleteSessionCodeBranch(worktreeInfo);
        }
      }
      throw error;
    } finally {
      // The worker holds the checkout itself by now, or the checkout is gone,
      // so the launch's own holds on it can be released.
      await endStartup?.();
      pushedModels?.stop();
      worktree.reservation?.release();
    }
  }

  /**
   * The worktree a new session runs in, resolved before its droid process is
   * spawned so the process starts in the checkout.
   *
   * Only an explicit `worktree: true` from the client creates a checkout.
   * Otherwise, or when the cwd is not a git repository and creation falls back
   * to running there, a cwd already inside a linked worktree adopts it.
   */
  private async resolveSessionWorktree(
    context: IAuthedDaemonConnection,
    typedParams: DaemonInitializeSessionRequest['params'],
    target: { sessionId: string; cwd: string; autoDeleteLimit: number }
  ): Promise<SessionWorktree> {
    if (typedParams.worktree) {
      const created = await this.createSessionWorktree(
        context,
        typedParams,
        target
      );
      if (created.worktreeInfo) {
        return {
          ...created,
          // Factory created this checkout for this session, so the picker's
          // default applies when the client sent no explicit lifecycle.
          lifecycle:
            typedParams.worktreeLifecycle ?? WorktreeLifecycle.Ephemeral,
        };
      }
    }
    return {
      cwd: target.cwd,
      ...(await this.adoptExistingWorktree(
        target.cwd,
        typedParams.worktreeLifecycle
      )),
    };
  }

  /**
   * Cut a new session's worktree from the clone another session's code was
   * prepared in, at that code's HEAD, and check its working tree out in it
   * before the session starts. The worktree keeps the source branch's name
   * with a `-shared` suffix; a detached HEAD gets a generated branch. Worktree
   * setup checks the code out, and discards the checkout and its branch when
   * that fails.
   */
  private async createSessionCodeWorktree(
    context: IAuthedDaemonConnection,
    code: ImportedSessionCode,
    {
      sessionId,
      autoDeleteLimit,
    }: { sessionId: string; autoDeleteLimit: number }
  ): Promise<SessionWorktree> {
    const { manifest } = code;
    const repoRoot = await findSessionCodeClone(manifest, sessionId);
    const creationSlot = await this.worktrees.acquireCreationSlot({
      sessionId,
      cwd: repoRoot,
    });
    let sharedBranch: { name: string; release: () => void } | undefined;
    try {
      // Fetching and writing the code's commits count against the clone's
      // creation limit like the rest of a checkout's git work.
      await prepareSessionCode(code, sessionId, {
        repoRoot,
        buildFetchEnv: (cwd) => GitProcess.buildNonInteractiveGitEnv(cwd),
      });
      // Held until the branch exists, so a concurrent copy of the same branch
      // numbers past it instead of failing to create it.
      sharedBranch = manifest.branch
        ? await reserveSharedBranchName(repoRoot, manifest.branch)
        : undefined;
      const prepared = await this.worktrees.prepareWorktreeForSession(
        {
          sessionId,
          cwd: repoRoot,
          worktreeName:
            WorktreeLifecycleManager.worktreeNameForSession(sessionId),
          autoDeleteLimit,
          lifecycle: WorktreeLifecycle.Ephemeral,
          // The start ref decides the checkout; the base only has to be a
          // valid branch name, which a detached HEAD's sha also is.
          baseBranch: manifest.branch ?? manifest.headSha,
          branchMode: WorktreeBranchMode.Copy,
          newBranch: sharedBranch?.name,
          newBranchStartRef: manifest.headSha,
          workspaceSnapshot: manifest,
          seedWorktreeIncludes: true,
          creationSlot,
        },
        context
      );
      if (!prepared.worktreeInfo) {
        throw new MetaError('Session code worktree was not created', {
          sessionId,
        });
      }
      return {
        ...prepared,
        cwd: path.join(prepared.worktreeInfo.path, manifest.relativeCwd),
        lifecycle: WorktreeLifecycle.Ephemeral,
        sourceCwd: repoRoot,
      };
    } finally {
      sharedBranch?.release();
      creationSlot.release();
    }
  }

  /**
   * Deletes the branch a session code worktree was cut on, after its checkout
   * was discarded. The launch created the branch, so a retry would otherwise
   * find its name taken and number the next one.
   */
  private static async deleteSessionCodeBranch(
    worktreeInfo: WorktreeSessionInfo
  ): Promise<void> {
    await deleteWorktreeBranch(
      worktreeInfo.repoRoot,
      worktreeInfo.branch
    ).catch((error: unknown) =>
      logWarn('[Daemon] Failed to delete a discarded session code branch', {
        errorName: getErrorName(error),
      })
    );
  }

  /**
   * Create the checkout a `worktree: true` launch asked for. A creation slot
   * is held across every git step (origin fetch, checkout, origin pull), and
   * `prepareWorktreeForSession` gives it up before the setup script runs.
   */
  private async createSessionWorktree(
    context: IAuthedDaemonConnection,
    typedParams: DaemonInitializeSessionRequest['params'],
    {
      sessionId,
      cwd,
      autoDeleteLimit,
    }: { sessionId: string; cwd: string; autoDeleteLimit: number }
  ): Promise<Omit<SessionWorktree, 'lifecycle'>> {
    const baseBranch = typedParams.worktreeBaseBranch;
    const branchMode =
      typedParams.worktreeBranchMode ?? WorktreeBranchMode.Copy;
    const creationSlot = await this.worktrees.acquireCreationSlot({
      sessionId,
      cwd,
    });
    try {
      const baseOriginPull = await this.fetchSessionWorktreeBase(
        sessionId,
        cwd,
        typedParams,
        branchMode
      );
      const startRef = baseOriginPull?.startRef;
      let originPullOutcome: OriginPullOutcome | undefined;
      const prepared = await this.worktrees.prepareWorktreeForSession(
        {
          sessionId,
          cwd,
          // The session id's unique suffix keeps two concurrent sessions
          // started from the same branch from sharing one worktree directory.
          worktreeName:
            WorktreeLifecycleManager.worktreeNameForSession(sessionId),
          autoDeleteLimit,
          lifecycle: typedParams.worktreeLifecycle,
          baseBranch,
          branchMode,
          newBranch: typedParams.worktreeNewBranch,
          promptSlug: typedParams.worktreePromptSlug,
          existingBranchStartRef:
            branchMode === WorktreeBranchMode.Existing ? startRef : undefined,
          newBranchStartRef:
            branchMode === WorktreeBranchMode.Existing ? undefined : startRef,
          seedWorktreeIncludes: true,
          onProgress: (event) =>
            this.reportWorktreeOperationProgress({
              baseBranch,
              baseOriginPull,
              branchMode,
              event,
              sessionId,
            }),
          afterCreation:
            typedParams.pullFromOrigin === true &&
            branchMode === WorktreeBranchMode.Existing
              ? async (createdWorktree) => {
                  originPullOutcome = await this.pullSessionWorktreeFromOrigin(
                    sessionId,
                    createdWorktree.path,
                    { skipFetch: baseOriginPull !== undefined }
                  );
                }
              : undefined,
          creationSlot,
          setupProfileId: typedParams.worktreeSetupProfileId,
        },
        context
      );
      return { ...prepared, baseOriginPull, originPullOutcome };
    } finally {
      creationSlot.release();
    }
  }

  /**
   * Fetch the launch's base branch from origin before its checkout is cut,
   * when the checkout needs it. An origin-only existing branch needs a remote
   * ref from which to create its tracking branch. A new branch copy also has
   * no upstream to pull afterwards, so it is cut from the freshly fetched
   * remote-tracking ref.
   */
  private async fetchSessionWorktreeBase(
    sessionId: string,
    cwd: string,
    typedParams: DaemonInitializeSessionRequest['params'],
    branchMode: WorktreeBranchMode
  ): Promise<FetchedWorktreeBase | undefined> {
    const baseBranch = typedParams.worktreeBaseBranch;
    const forceRemote = typedParams.worktreeBaseBranchFromOrigin === true;
    const pullsCopy =
      typedParams.pullFromOrigin === true &&
      branchMode === WorktreeBranchMode.Copy;
    if (!baseBranch || !(forceRemote || pullsCopy)) {
      return undefined;
    }
    const fetched = await this.worktrees.timeSetupPhase(
      sessionId,
      WorktreeLaunchPhase.OriginFetch,
      () =>
        DroidRequestHandler.fetchWorktreeBaseFromOrigin(cwd, baseBranch, {
          forceRemote,
        }),
      (result) => result !== undefined
    );
    if (forceRemote && !fetched) {
      throw new MetaError('Could not fetch the selected origin branch', {
        branch: baseBranch,
      });
    }
    return fetched;
  }

  /**
   * Bring an existing branch's new checkout up to date with origin before its
   * setup profile sees it, showing the pull to the client as it starts and
   * finishes.
   */
  private async pullSessionWorktreeFromOrigin(
    sessionId: string,
    worktreePath: string,
    { skipFetch }: { skipFetch: boolean }
  ): Promise<OriginPullOutcome | undefined> {
    const outcome = await this.worktrees.timeSetupPhase(
      sessionId,
      WorktreeLaunchPhase.OriginPull,
      () =>
        DroidRequestHandler.pullBranchFromOrigin(worktreePath, {
          skipFetch,
          onPullStarted: (command) =>
            this.emitOptimisticLaunchOperation(
              DroidRequestHandler.originPullOperation({ sessionId, command })
            ),
        }),
      (result) => result?.failure === undefined
    );
    if (outcome) {
      this.emitLaunchOperationResult(
        DroidRequestHandler.originPullOperation({
          sessionId,
          command: outcome.command,
          outcome,
        })
      );
    }
    return outcome;
  }

  /**
   * The linked worktree `cwd` is already inside, which Factory did not create
   * for this session. Absent an explicit lifecycle from the client, the
   * lifecycle is whatever a session already running in it recorded, and so is
   * its persistent-parent provenance; both stay unset when none did.
   * Presuming "ephemeral" here would enrol a checkout Factory does not own in
   * the auto-delete budget.
   */
  private async adoptExistingWorktree(
    cwd: string,
    requestedLifecycle: WorktreeLifecycle | undefined
  ): Promise<Pick<SessionWorktree, 'worktreeInfo' | 'lifecycle'>> {
    const worktreeInfo = await getExistingWorktreeSessionInfo(cwd);
    if (!worktreeInfo) {
      return { worktreeInfo: undefined, lifecycle: requestedLifecycle };
    }
    // An index that cannot be read must not stop the session starting. What
    // the index recorded is skipped; an explicitly requested lifecycle and what
    // live sessions in the registry recorded still apply.
    let indexedSessions: SessionIndexEntry[] = [];
    try {
      indexedSessions = await sessionIndexCache.getAll();
    } catch (error) {
      logWarn(
        '[Daemon] Failed to read recorded worktree metadata for a session',
        {
          errorName: getErrorName(error),
        }
      );
    }
    const recordedWorktree = this.worktrees.resolveRecordedWorktreeMetadata(
      indexedSessions,
      worktreeInfo.path
    );
    const recordedParentPath = recordedWorktree.parentWorktreePath;
    if (recordedParentPath) {
      const recordedParent = this.worktrees.resolveRecordedWorktreeMetadata(
        indexedSessions,
        recordedParentPath
      );
      const liveParent =
        recordedParent.lifecycle === WorktreeLifecycle.Persistent
          ? await getExistingWorktreeSessionInfo(recordedParentPath)
          : undefined;
      if (
        liveParent &&
        normalizeWorktreePath(liveParent.path) ===
          normalizeWorktreePath(recordedParentPath)
      ) {
        worktreeInfo.parentWorktreePath = recordedParentPath;
      }
    }
    return {
      worktreeInfo,
      lifecycle: requestedLifecycle ?? recordedWorktree.lifecycle,
    };
  }

  /**
   * Record a session's worktree in its settings file, where the lifecycle
   * passes read it. Best-effort: a failed write is logged and the session
   * runs without the record.
   */
  private static persistSessionWorktreeMetadata(
    sessionId: string,
    worktreeInfo: WorktreeSessionInfo,
    {
      lifecycle,
      repoRoot,
      setupProfileId,
    }: {
      lifecycle: WorktreeLifecycle | undefined;
      repoRoot: string;
      setupProfileId: string | undefined;
    }
  ): void {
    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    if (!settingsPath) {
      return;
    }
    try {
      DroidRequestHandler.mutateSessionSettings(settingsPath, (settings) => ({
        ...settings,
        worktree: {
          // Detached worktrees have no branch to record.
          ...(worktreeInfo.branch ? { branch: worktreeInfo.branch } : {}),
          lifecycle,
          path: worktreeInfo.path,
          ...(worktreeInfo.parentWorktreePath
            ? { parentWorktreePath: worktreeInfo.parentWorktreePath }
            : {}),
          repoRoot,
          setupProfileId,
        },
      }));
      void sessionIndexCache.invalidate(sessionId);
    } catch (error) {
      logWarn('[Daemon] Failed to persist session worktree metadata', {
        sessionId,
        cause: error,
      });
    }
  }

  /**
   * Queue a new session's worktree launch operations for recording at the
   * head of its first user turn: a record written now would be lost to the
   * init response's transcript snapshot, which clients apply over live
   * records. Only a checkout this init created is recorded; re-adopting an
   * existing worktree would duplicate its steps.
   */
  private queueWorktreeLaunchOperations(
    sessionId: string,
    typedParams: DaemonInitializeSessionRequest['params'],
    worktree: SessionWorktree
  ): void {
    const { worktreeInfo } = worktree;
    if (typedParams.worktree && worktreeInfo?.isNewlyCreated) {
      this.droidRegistry.queueLaunchOperation(
        sessionId,
        DroidRequestHandler.worktreeCreationOperation({
          sessionId,
          worktreeInfo,
          baseBranch: typedParams.worktreeBaseBranch,
          baseOriginPull: worktree.baseOriginPull,
          branchMode: typedParams.worktreeBranchMode ?? WorktreeBranchMode.Copy,
        })
      );
      // A branch this launch cut is a copy of the base: whatever the base
      // could be brought up to date with was brought down before the copy
      // (or could not be reached at all), and nothing on origin answers to
      // the copy's own name. Either way the first turn has no pull left to
      // do, so the claim is seeded to keep it from attempting one. The pull
      // gets no step of its own: no pull ran, and the checkout card names
      // the ref the copy came from, which is the whole of what happened.
      if (
        typedParams.pullFromOrigin === true &&
        DroidRequestHandler.cutBranchCopy(
          worktreeInfo,
          typedParams.worktreeBaseBranch
        )
      ) {
        this.droidRegistry.claimOriginPull(sessionId, () =>
          Promise.resolve(undefined)
        );
      }
      if (worktree.setup) {
        // A failed script does not fail the launch: the checkout exists and
        // the session runs in it, so the failure is reported in the
        // transcript (and to the agent) rather than thrown.
        const setupFailureNotice =
          DroidRequestHandler.worktreeSetupFailureNotice(worktree.setup);
        this.droidRegistry.queueLaunchOperation(sessionId, {
          ...DroidRequestHandler.worktreeSetupScriptOperation(
            sessionId,
            worktree.setup
          ),
          ...(setupFailureNotice ? { agentNotice: setupFailureNotice } : {}),
        });
      }
    }
    if (worktree.originPullOutcome) {
      this.droidRegistry.queueLaunchOperation(
        sessionId,
        DroidRequestHandler.originPullOperation({
          sessionId,
          command: worktree.originPullOutcome.command,
          outcome: worktree.originPullOutcome,
        })
      );
    }
    if (
      typedParams.worktree &&
      typedParams.pullFromOrigin === true &&
      typedParams.worktreeBranchMode === WorktreeBranchMode.Existing
    ) {
      this.droidRegistry.claimOriginPull(sessionId, () =>
        Promise.resolve(undefined)
      );
    }
  }

  private async handleLoadSession(
    context: IAuthedDaemonConnection,
    typedParams: Omit<DaemonLoadSessionRequest['params'], 'token'>,
    options?: LoadSessionOptions
  ): Promise<DaemonLoadSessionResult> {
    // The session's worker is in use until this load's reply is built.
    const answered = this.droidRegistry.beginLoadAnswer(typedParams.sessionId);
    try {
      const loaded = await this.loadSessionForConnection(
        context,
        typedParams,
        options
      );
      // A page was decorated and checked where it was delivered.
      if (options?.pageRequestId !== undefined) {
        return loaded;
      }
      const result = await this.withContentsCloudSync(
        typedParams.sessionId,
        this.withLocalSharedFolderPath(context, typedParams.sessionId, loaded)
      );
      // Admission ran before the load and its response decoration yielded, so
      // a member's side chat may have been promoted out of its scope meanwhile.
      if (
        !isSessionVisibleToConnection(
          context.user,
          typedParams.sessionId,
          this.getSessionTags(typedParams.sessionId)
        )
      ) {
        throw new SessionNotFoundError(typedParams.sessionId);
      }
      // A viewer answers none of the session's prompts, so its load carries
      // none. Read here, not at admission: a re-verify changes a member's role
      // in place while the load is in flight.
      const sharedSession = getSharedSessionScope(context.user);
      if (sharedSession && isSharedSessionViewer(sharedSession)) {
        return DroidRequestHandler.withoutViewerPendingPrompts(result);
      }
      return result;
    } finally {
      answered();
    }
  }

  /**
   * A load result or session page as a shared-session viewer receives it:
   * without the pending prompts a viewer cannot answer.
   */
  private static withoutViewerPendingPrompts<
    T extends Pick<
      DaemonLoadSessionResult,
      | 'pendingPermissions'
      | 'pendingAskUserRequests'
      | 'pendingPickOptionsRequests'
    >,
  >(
    result: T
  ): Omit<
    T,
    | 'pendingPermissions'
    | 'pendingAskUserRequests'
    | 'pendingPickOptionsRequests'
  > {
    const {
      pendingPermissions: _pendingPermissions,
      pendingAskUserRequests: _pendingAskUserRequests,
      pendingPickOptionsRequests: _pendingPickOptionsRequests,
      ...readable
    } = result;
    return readable;
  }

  /**
   * Tells the client whether the session's contents leave this machine
   * through the session cloud sync, decided as the attention producer
   * decides it, so the client quotes a message in an Inbox notification
   * only where the transcript sync would carry the same text. An airgapped
   * daemon syncs nothing. When the answer cannot be read, the field is
   * left out, which clients treat as not synced.
   */
  private async withContentsCloudSync<
    T extends { settings: DaemonLoadSettings },
  >(
    sessionId: string,
    result: T,
    state: Parameters<
      typeof DroidRequestHandler.resolveSessionContentsCloudSyncIneligibility
    >[1] = this.droidRegistry.getSessionState(sessionId)
  ): Promise<T> {
    let contentsCloudSync = false;
    if (!this.runtimeAuthConfig.airgapEnabled) {
      try {
        contentsCloudSync =
          (await DroidRequestHandler.resolveSessionContentsCloudSyncIneligibility(
            sessionId,
            state
          )) === undefined;
      } catch (error) {
        logWarn('[Daemon] Failed to resolve whether a session syncs', {
          sessionId,
          cause: safeErrorCause(error),
        });
        return result;
      }
    }
    return { ...result, settings: { ...result.settings, contentsCloudSync } };
  }

  /**
   * Names an orchestrator's local shared folder in its load result, so a
   * client knows the folder is on this machine and reads it through here.
   * Members of a shared session cannot use the folder, so they are not told.
   * Synchronous, so a page names the folder as it is where the page is
   * delivered: the orchestrator announces the folder's creation once, to
   * whoever listens then.
   */
  private withLocalSharedFolderPath<T extends { settings: DaemonLoadSettings }>(
    context: IAuthedDaemonConnection,
    sessionId: string,
    result: T
  ): T {
    if (getSharedSessionScope(context.user)) return result;
    const sharedFolderPath = this.findLocalSharedFolderPath(sessionId);
    return sharedFolderPath
      ? { ...result, settings: { ...result.settings, sharedFolderPath } }
      : result;
  }

  /**
   * Whether a page's session syncs its contents, resolved before the agent
   * is asked: nothing may await between reading a page and sending it.
   * `state` names the runtime settings of a worker that has not registered
   * yet.
   */
  private async resolvePageSettings(
    sessionId: string,
    state?: Parameters<DroidRequestHandler['withContentsCloudSync']>[2]
  ): Promise<DaemonLoadSettings> {
    const { settings } = await this.withContentsCloudSync(
      sessionId,
      { settings: {} },
      state
    );
    return settings;
  }

  private async loadSessionForConnection(
    context: IAuthedDaemonConnection,
    typedParams: Omit<DaemonLoadSessionRequest['params'], 'token'>,
    options?: LoadSessionOptions
  ): Promise<DaemonLoadSessionResult> {
    const recovery = options?.recovery;
    const onWorkerDisposition = options?.onWorkerDisposition;
    const pageRequestId = options?.pageRequestId;
    const sessionId = typedParams.sessionId;
    // A viewer's load names no client either: a viewer does not answer the
    // session's prompts, so neither its surface nor its capabilities are
    // told to the worker.
    const sharedSession = getSharedSessionScope(context.user);
    const isViewer =
      sharedSession !== undefined && isSharedSessionViewer(sharedSession);
    const namedOrigin = this.namedSessionOrigin(
      context,
      typedParams.sessionOriginHint
    );
    // What this load's own connection declares. A viewer, or a load the daemon
    // makes for another request (a message that found no worker, a delivery),
    // declares nothing: the worker is told what the session's connected
    // clients declared, never that caller in their place.
    const declared = isViewer ? undefined : typedParams.clientCapabilities;
    const sessionClientNow = () =>
      this.sessionClientToldToWorker(sessionId, context, namedOrigin, declared);

    logInfo('[Daemon] Droid LoadSession method called', { sessionId });

    // Whether the connection may see the session is decided where its page
    // is delivered. A page it may not see is not sent, and the request is
    // refused once the page's turn among the agent's notifications has come.
    let pageRefused = false;
    const takePage: PageTaker | undefined =
      pageRequestId === undefined
        ? undefined
        : (client, settings) => (page) => {
            this.droidRegistry.afterRegistration(client, () => {
              pageRefused = !this.deliverPage({
                context,
                sessionId,
                requestId: pageRequestId,
                page,
                settings,
                clientCapabilities: declared,
              });
            });
            return page;
          };

    // What the worker this load names a file to, or starts, runs that file
    // as, for the record of the load.
    let openedUnder: RuntimeSettingsSpawnConfig | undefined;
    const serve = async (
      lifetime: SessionLifetime
    ): Promise<DaemonLoadSessionResult> => {
      await OtelTracing.traceDaemonRpcPhase(DaemonRpcPhase.HostLock, () =>
        this.droidRegistry.acquireSessionHostLock(sessionId)
      );
      const preservedState =
        this.droidRegistry.getSessionState(sessionId) ?? recovery?.state;
      const preservedInactivityTimeoutMs = preservedState?.inactivityTimeoutMs;
      const preservedDisableInactivityTimeout =
        preservedState?.disableInactivityTimeout;
      const preservedStructuredOutputFormat =
        preservedState?.structuredOutputFormat ?? null;
      const mcpOAuthCallbackUri = getSharedSessionScope(context.user)
        ? preservedState?.mcpOAuthCallbackUri
        : typedParams.mcpOAuthCallbackUri;
      const namedPath =
        typedParams.runtimeSettingsPath === undefined
          ? undefined
          : DroidRequestHandler.runtimeSettingsPathIn(
              preservedState?.cwd ??
                (await this.resolveSessionCwdWithoutLoading(sessionId)),
              typedParams.runtimeSettingsPath
            );
      // Admitted now and refused only once the access checks below pass, so
      // a caller without access learns nothing of the file.
      let refusal: unknown;
      const namedRuntimeSettings =
        namedPath === undefined
          ? undefined
          : await DroidRequestHandler.admitRuntimeSettingsFile(namedPath).then(
              (file) => ({ file, named: namedPath }),
              (error: unknown) => {
                refusal = error;
                return undefined;
              }
            );
      const runtimeSettings = await this.resolveRuntimeSettingsForLoad({
        context,
        sessionId,
        // A load that names no file starts its worker under the lifetime's.
        selected: DroidRequestHandler.selectedRuntimeSettings(
          lifetime,
          namedRuntimeSettings
        ),
        preservedState,
      });
      // A session may be archived during this read. Leave no page-settings
      // await between the checks below and the send to a running worker.
      const runningPage = takePage
        ? {
            take: takePage,
            settings: await this.resolvePageSettings(sessionId),
          }
        : undefined;
      // This caller's admission may predate the transcript that names the
      // session's organization. Checked, with archive state, before the
      // worker is looked up, so neither a worker that exits meanwhile nor an
      // archive that lands meanwhile is attached to.
      // A worker asked to unload refuses every request once it agrees: its
      // answer is waited for, and the checks made again, until no ask is out.
      for (;;) {
        await this.assertSessionAccessibleForOrganization(context, sessionId);
        this.sessionLoads.assertDispatchable(sessionId, options?.within);
        DroidRequestHandler.assertSessionNotArchived(sessionId);
        const asked = this.droidRegistry.getSessionState(sessionId)?.unloadAsk;
        if (!asked) break;
        await asked;
      }
      if (refusal !== undefined) throw refusal;
      // Once the caller may see the session, so the refusal tells no other
      // caller what the session runs with, and before the worker is looked
      // up, so a refused join sends it nothing.
      if (options?.joinedToolLists) {
        DroidRequestHandler.refuseWiderJoin(
          sessionId,
          options.joinedToolLists,
          () => DroidRequestHandler.readSessionToolLists(sessionId),
          'running'
        );
      }
      let client = this.droidRegistry.getDroidClient(sessionId);
      const clientRuns =
        client?.isConnected === true && client !== recovery?.failedClient;
      // Keep the running worker's authority only when this load names the same
      // file that worker runs under.
      if (clientRuns && namedRuntimeSettings !== undefined) {
        const running = this.droidRegistry.getSessionState(sessionId);
        openedUnder =
          running?.runtimeSettingsPath === namedRuntimeSettings.file
            ? {
                path: namedRuntimeSettings.file,
                source: running.runtimeSettingsSource,
                sha256: running.runtimeSettingsSha256,
              }
            : { path: namedRuntimeSettings.file };
      }
      // Whichever worker serves this load, including one the daemon starts
      // for a turn after the last one exited, runs under the session's
      // current restrictions; skipPermissionsUnsafe is not one of them.
      const restrictions = this.droidRegistry.restrictionsWith(
        lifetime,
        typedParams
      );
      // The one request every branch below sends the worker, so an option
      // reaches a running session and a cold one alike.
      const workerLoad = (
        structuredOutputFormat: OutputFormat | null,
        told: ToldSessionClient
      ): LoadSessionParams => ({
        sessionId,
        heldBySender: this.droidRegistry.heldBySender,
        agentTurnOutcomeTurnId: typedParams.agentTurnOutcomeTurnId,
        mcpServers: typedParams.mcpServers,
        loadAllMessages: typedParams.loadAllMessages,
        messageLimit: typedParams.messageLimit,
        display: typedParams.display,
        maxBytes: typedParams.maxBytes,
        mcpOAuthCallbackUri,
        ...told.client,
        ...restrictions,
        // This request's own, and none when it names none: the worker saves
        // a list it is named and otherwise runs under the one it saved.
        disabledToolIds: typedParams.disabledToolIds,
        sessionSource: typedParams.sessionSource,
        sessionLocation: typedParams.sessionLocation,
        ...structuredOutputFormatRpcFields(structuredOutputFormat),
      });

      const currentState = this.droidRegistry.getSessionState(sessionId);
      const capabilityChanged = structuredOutputFormatChanged(
        typedParams,
        currentState?.structuredOutputFormat ?? null
      );
      // A viewer reads a session someone else runs: its load neither starts
      // a worker nor replaces one. The role is read here, where the worker
      // is, because a re-verify changes it in place while the load waits.
      const memberScope = getSharedSessionScope(context.user);
      if (
        memberScope &&
        isSharedSessionViewer(memberScope) &&
        (client?.isConnected !== true ||
          client === recovery?.failedClient ||
          capabilityChanged)
      ) {
        throw new SharedSessionViewerRefusalError(
          SharedSessionViewerRefusal.SessionNotRunning,
          sessionId
        );
      }
      if (client && capabilityChanged) {
        if (currentState?.workingState !== DroidWorkingState.Idle) {
          throw new MetaError(
            'Cannot change child capabilities while its turn is active',
            { sessionId, state: currentState?.workingState }
          );
        }
        await OtelTracing.traceDaemonRpcPhase(
          DaemonRpcPhase.DroidUnregister,
          () => this.droidRegistry.unregisterDroidClient(sessionId)
        );
        client = undefined;
      }

      if (client) {
        if (!clientRuns) {
          // There is a client persisted, but it is disconnected.
          // For remote sessions: this could happen due to race conditions
          // in the daemon restarting and the child droid processes getting killed,
          // especially with memory persistence across hibernations.
          logInfo(
            '[Daemon] Existing DroidClient is disconnected, unregistering',
            {
              sessionId,
            }
          );
          await OtelTracing.traceDaemonRpcPhase(
            DaemonRpcPhase.DroidUnregister,
            () => this.droidRegistry.unregisterDroidClient(sessionId)
          );
          client = undefined;
        } else {
          logInfo('[Daemon] Reusing existing DroidClient for session', {
            sessionId,
          });
        }
      }

      // If we have a connected client, reuse it.
      if (client) {
        const reused = client;
        const state = this.droidRegistry.getSessionState(sessionId);
        const structuredOutputFormat = resolveStructuredOutputFormat(
          typedParams,
          state?.structuredOutputFormat ?? null
        );
        if (state && typedParams.disableInactivityTimeout !== undefined) {
          state.disableInactivityTimeout = typedParams.disableInactivityTimeout;
        }
        onWorkerDisposition?.(DaemonLoadSessionWorker.Reused);
        // The connection listens only from its page on, so until then this
        // request is what keeps the session loaded.
        if (takePage) this.droidRegistry.cancelSessionTimeout(sessionId);
        try {
          const told = sessionClientNow();
          const load = workerLoad(structuredOutputFormat, told);
          const save = () => this.saveSessionClient(sessionId, told);
          const stillServes = () => {
            // Decided here, after the load's last yield. A retried
            // initialize whose lifetime ended while it waited sends
            // nothing, and neither does a load whose worker is no longer
            // the session's.
            this.sessionLoads.assertDispatchable(sessionId, options?.within);
            if (this.droidRegistry.getDroidClient(sessionId) !== reused) {
              throw new MetaError('Failed to add websocket to session', {
                sessionId,
              });
            }
          };
          if (runningPage) {
            const take = runningPage.take(reused, runningPage.settings);
            const page = await this.forwardLoad(
              reused,
              () => reused.loadSessionPage(load, take),
              save,
              stillServes
            );
            this.recordMcpOAuthCallbackUri(sessionId, mcpOAuthCallbackUri);
            return page;
          }

          const response = await this.forwardLoad(
            reused,
            () => reused.loadSession(load),
            save,
            () => {
              stillServes();
              return this.droidRegistry.addConnectionToSession(
                sessionId,
                context,
                declared
              );
            }
          );

          if (response.error) {
            throw new MetaError('Failed to load session state', {
              code: response.error.code,
              message: response.error.message,
              data: response.error.data,
            });
          }
          this.recordMcpOAuthCallbackUri(sessionId, mcpOAuthCallbackUri);

          // CLI now handles PDF content population - pass through unchanged
          this.droidRegistry.noteSessionBackgroundWork(
            sessionId,
            response.result.backgroundWork
          );
          return this.withDaemonRecord(sessionId, response.result);
        } finally {
          if (takePage)
            await this.droidRegistry.safeExtendSessionTimeout(sessionId);
        }
      }

      logInfo('[Daemon] Creating new DroidClient for session', {
        sessionId,
      });

      const latestState = this.droidRegistry.getSessionState(sessionId);
      const currentStructuredOutputFormat = latestState
        ? (latestState.structuredOutputFormat ?? null)
        : preservedStructuredOutputFormat;
      const sessionCwd =
        preservedState?.cwd ??
        (await this.resolveSessionCwdWithoutLoading(sessionId));
      // A Droid spawned in a folder that no longer exists fails only on its
      // first request, as an opaque "Failed to send request".
      if (sessionCwd !== undefined) {
        await assertSessionCwdUsable(sessionCwd);
      }
      const told = sessionClientNow();
      const started = await this.createDroidClientForLoadSession({
        load: workerLoad(
          resolveStructuredOutputFormat(
            typedParams,
            currentStructuredOutputFormat
          ),
          told
        ),
        told,
        declared,
        skipPermissionsUnsafe: typedParams.skipPermissionsUnsafe,
        inactivityTimeoutMs:
          this.droidRegistry.getSessionState(sessionId)?.inactivityTimeoutMs ??
          preservedInactivityTimeoutMs,
        disableInactivityTimeout:
          typedParams.disableInactivityTimeout ??
          this.droidRegistry.getSessionState(sessionId)
            ?.disableInactivityTimeout ??
          preservedDisableInactivityTimeout,
        runtimeSettingsPath: runtimeSettings.path,
        runtimeSettingsSource: runtimeSettings.source,
        runtimeSettingsSha256: runtimeSettings.sha256,
        context,
        cwd: sessionCwd,
        onWorkerDisposition,
        requireOrgPolicy: typedParams.requireOrgPolicy,
        takePage,
      });
      openedUnder = started.runtimeSettings;
      return started.result;
    };
    // Recorded once a worker has accepted the load, inside the claimed load,
    // so ahead of every request that waited for it, a close included.
    const run = async (
      lifetime: SessionLifetime
    ): Promise<DaemonLoadSessionResult> => {
      const result = await this.droidRegistry.hostingSession(sessionId, () =>
        serve(lifetime)
      );
      this.droidRegistry.recordInSessionLifetime(
        lifetime,
        typedParams,
        openedUnder
      );
      return result;
    };

    return await this.sessionLoads.load(sessionId, {
      run,
      joiningInitialize: options?.joiningInitialize,
      within: options?.within,
      afterWait: () =>
        // Admission may have found no transcript and treated the session as
        // unscoped; the load or initialize we waited on may since have
        // written one owned by an organization this caller cannot see.
        this.assertSessionAccessibleForOrganization(context, sessionId),
      claimed: async (operation) => {
        try {
          const result = await operation;
          this.cronRuntime.sync();
          if (pageRefused) throw new SessionNotFoundError(sessionId);
          // Read once the load has ended, so a reply lists no prompt its caller
          // answered while the agent started. A page was sent with the prompts
          // held when it was delivered.
          return takePage
            ? result
            : this.withPendingElicitations(sessionId, result);
        } finally {
          // A load that replaced the session's worker and registered none.
          this.sessionGoals.endIfUnhosted(sessionId);
          await this.droidRegistry.releaseUnusedSessionHostLock(sessionId);
        }
      },
    });
  }

  /**
   * Sends the session's worker a load, in this order:
   *
   * 1. The worker is known to serve the caller, or admits it. A caller its
   *    protocol floor refuses stops here.
   * 2. In one step, with no yield inside it: `join`, for a worker already
   *    running, throws to stop here too, or lists the caller for a reply
   *    (a page lists it at delivery); the load is sent; `recordSessionClient`
   *    starts. All three are heard from this step, so none fails unheard.
   * 3. Once all three have settled, a failure among them is thrown, or the
   *    worker's answer returned.
   *
   * A load that stops in 1 or 2 has listed no caller, sent nothing and
   * recorded no client state. For a running worker, `recordSessionClient`
   * runs as soon as the load is sent and stays pending until it settles,
   * because the running worker took the load's client state as it received
   * it, whether it answers, errors or rejects. For a new worker,
   * `recordSessionClient` is a no-op here and the client state is saved
   * only once the worker succeeds and registers (a failed new worker is
   * discarded).
   */
  private async forwardLoad<T>(
    client: DroidClient,
    send: () => Promise<T>,
    recordSessionClient: () => Promise<void>,
    join?: () => Promise<unknown> | void
  ) {
    const caller = getRequestStore()?.requestAttribution;
    if (!client.assertServesIfKnown(caller)) await client.admit(caller);
    const listed = join?.();
    const answer = OtelTracing.traceDaemonRpcPhase(
      DaemonRpcPhase.DroidLoad,
      send
    );
    const saved = recordSessionClient();
    await Promise.allSettled([listed, answer, saved]);
    await listed;
    await saved;
    return await answer;
  }

  /**
   * Hands a connection the page of its load and admits it to the session, in
   * one step, which runs in the page's place among the agent's notifications:
   * in the step that read the page for a running agent, and when the agent
   * registers for one this load starts, behind what the daemon held of it
   * until then. The background work the page reports is recorded in that
   * step, so the record is never older than a notification delivered before
   * the page, and whoever asked: it is the agent's report of itself. Whether
   * the connection may see the session is decided there too, by the tags the
   * session has then. The connection is sent no session notification the
   * page already holds, and every one after it.
   *
   * Returns false, having sent nothing and admitted nobody, for a connection
   * that closed or logged out while its load read the agent, and for one
   * that may not see the session: a member's side chat may have been
   * promoted out of its scope while it loaded. A delivered page hands its
   * connection to the registry, which leaves out one that sending the page
   * closed. A load that fails after its page answers its request with the
   * failure and leaves the connection listening: what the connection holds is
   * the page and every notification since.
   */
  private deliverPage({
    context,
    sessionId,
    requestId,
    page,
    settings,
    clientCapabilities,
  }: {
    context: IAuthedDaemonConnection;
    sessionId: string;
    requestId: string;
    page: SessionPage;
    /** What `resolvePageSettings` read before the agent was asked. */
    settings: DaemonLoadSettings;
    clientCapabilities?: ClientCapabilities;
  }): boolean {
    this.droidRegistry.noteSessionBackgroundWork(
      sessionId,
      page.backgroundWork
    );
    if (
      !context.isOpen() ||
      !isSessionVisibleToConnection(
        context.user,
        sessionId,
        this.getSessionTags(sessionId)
      )
    ) {
      return false;
    }
    // Read here, not at admission: a re-verify changes a member's role in
    // place while the load is in flight.
    const sharedSession = getSharedSessionScope(context.user);
    const isViewer =
      sharedSession !== undefined && isSharedSessionViewer(sharedSession);
    let mcpStatus = context.interactive ? page.mcpStatus : undefined;
    if (isViewer && mcpStatus) {
      mcpStatus = {
        ...mcpStatus,
        servers: mcpStatus.servers.map(withoutPendingMcpSignIn),
      };
    }
    const deliveredPage = {
      ...this.withDaemonRecord(sessionId, page),
      ...this.pendingDaemonRequests.getUnansweredPrompts(sessionId),
      // The stream sends MCP status to interactive listeners only, and strips
      // pending sign-in challenges for a shared-session viewer.
      mcpStatus,
      settings: { ...page.settings, ...settings },
    };
    const notification: DaemonSessionPageNotification = {
      type: 'notification' as const,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      jsonrpc: JSONRPC_VERSION,
      method: DaemonDroidEvent.SESSION_PAGE as const,
      params: {
        requestId,
        page: this.withLocalSharedFolderPath(
          context,
          sessionId,
          isViewer
            ? DroidRequestHandler.withoutViewerPendingPrompts(deliveredPage)
            : deliveredPage
        ),
      },
    };
    context.sendMessage(notification);
    // The page is its first frame, and lists every prompt the session waits
    // on, so admission sends it none of them again.
    this.droidRegistry.verifyUserAndSetActiveListener(sessionId, context, {
      paged: true,
      clientCapabilities,
    });
    return true;
  }

  /**
   * Adds what the daemon knows of a running session to what its agent
   * answered, for a page and for the reply of an agent that was running:
   * where the registry has the session (a move updates the registry once the
   * droid confirms it, so the droid's answer can name the folder a move left
   * while the load was in flight) and when the registry last saw it change.
   */
  private withDaemonRecord<T extends DaemonLoadSessionResult>(
    sessionId: string,
    result: T
  ): T {
    const state = this.droidRegistry.getSessionState(sessionId);
    const cwd = state?.cwd ?? result.cwd;
    const located = DroidRequestHandler.ensureCwdOnLoadResult(
      sessionId,
      { ...result, ...(cwd !== undefined && { cwd }) },
      this.droidRegistry
    );
    const updatedAt = state?.updatedAt ?? result.updatedAt;
    return updatedAt === undefined ? located : { ...located, updatedAt };
  }

  private withPendingElicitations<T extends DaemonLoadSessionResult>(
    sessionId: string,
    result: T
  ): T {
    // The worker reports its pending tools before its resumed turn has
    // re-executed the pending tool. A normal client load reconciles against this
    // snapshot, so include the daemon's restored request until it is answered.
    const existing = result.pendingAskUserRequests ?? [];
    const elicitations =
      this.pendingDaemonRequests.getPendingElicitationRequests();
    const pending = elicitations.flatMap((request) => {
      if (
        request.sessionId !== sessionId ||
        request.bufferedAnswer !== undefined ||
        request.payload.method !== DaemonDroidEvent.ASK_USER
      ) {
        return [];
      }
      return [{ requestId: request.requestId, ...request.payload.params }];
    });
    const pendingPermissions = elicitations.flatMap((request) => {
      if (
        request.sessionId !== sessionId ||
        request.bufferedAnswer !== undefined ||
        request.payload.method !== DaemonDroidEvent.REQUEST_PERMISSION
      ) {
        return [];
      }
      return [{ requestId: request.requestId, ...request.payload.params }];
    });
    if (pending.length === 0 && pendingPermissions.length === 0) return result;
    // The worker may have queued the rerun under a fresh request id. The
    // daemon keeps the original client-facing id for that tool call.
    const pendingToolCalls = new Set(
      pending.map((request) => request.toolCallId)
    );
    return {
      ...result,
      pendingAskUserRequests: [
        ...existing.filter(
          (request) => !pendingToolCalls.has(request.toolCallId)
        ),
        ...pending,
      ],
      pendingPermissions: [
        ...(result.pendingPermissions ?? []).filter(
          (request) =>
            !pendingPermissions.some(
              (permission) =>
                permission.toolUses.length === request.toolUses.length &&
                permission.toolUses.every(
                  (toolUse, index) =>
                    toolUse.toolUse.id === request.toolUses[index]?.toolUse.id
                )
            )
        ),
        ...pendingPermissions,
      ],
    };
  }

  /**
   * Creates a new DroidClient for an existing session and registers it, and
   * returns the load's result with the runtime settings the worker runs
   * under. Only the session's claimed load operation may call this.
   */
  private async createDroidClientForLoadSession({
    load,
    told,
    declared,
    skipPermissionsUnsafe,
    inactivityTimeoutMs,
    disableInactivityTimeout,
    runtimeSettingsPath,
    runtimeSettingsSource,
    runtimeSettingsSha256,
    context,
    cwd,
    onWorkerDisposition,
    requireOrgPolicy,
    takePage,
  }: CreateDroidClientForLoadSessionParams): Promise<{
    result: DaemonLoadSessionResult;
    runtimeSettings: RuntimeSettingsSpawnConfig;
  }> {
    const { sessionId, mcpOAuthCallbackUri } = load;
    const structuredOutputFormat = load.structuredOutputFormat ?? null;
    await OtelTracing.traceDaemonRpcPhase(DaemonRpcPhase.DroidClose, () =>
      this.droidRegistry.waitForDroidClientClose(sessionId)
    );

    // A settings path exists only when the transcript does, so this also
    // fails fast for non-existent sessions before creating a client.
    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    if (!settingsPath) {
      throw new SessionNotFoundError(sessionId);
    }
    const persistedSettings =
      DroidRequestHandler.readSessionSettings(settingsPath);
    // A read-only session keeps Execute at Low autonomy, which skip would
    // bypass, so its saved tag wins over whatever the resuming caller sent.
    const launchSkipPermissionsUnsafe =
      skipPermissionsUnsafe &&
      !persistedSettings?.tags?.some(
        (tag) => tag.name === SESSION_TAG_READ_ONLY
      );
    const boundRuntimeSettings = await this.bindRuntimeSettingsContent({
      path: runtimeSettingsPath,
      source: runtimeSettingsSource,
      sha256: runtimeSettingsSha256,
    });
    let client: DroidClient | undefined;
    let pushedModels:
      | ReturnType<typeof DroidRequestHandler.trackPushedAvailableModels>
      | undefined;
    let cleanup: SessionCleanup | undefined;
    let endStartup: (() => Promise<void>) | undefined;
    let loadSent = false;
    const startingLineage = getSubagentCallingMetadata(persistedSettings?.tags);

    try {
      const transport = this.createAgentTransport(
        await OtelTracing.traceDaemonRpcPhase(
          DaemonRpcPhase.LaunchEnvironment,
          () =>
            this.buildAgentLaunch({
              cwd,
              context,
              sourceSessionId: sessionId,
              runtimeSettings: boundRuntimeSettings,
              skipPermissionsUnsafe: launchSkipPermissionsUnsafe,
              traceProcessConnect: true,
              requireOrgPolicy,
            })
        )
      );
      // A const for the phases below: a closure does not see `client` narrowed.
      const created = this.createDroidClient({ transport });
      client = created;
      // A page is delivered behind the models its agent pushed while
      // starting, so only a reply has them put into it.
      pushedModels = takePage
        ? undefined
        : DroidRequestHandler.trackPushedAvailableModels(created);
      endStartup = await OtelTracing.traceDaemonRpcPhase(
        DaemonRpcPhase.StartAdmission,
        () =>
          this.admitAgentStart(
            cwd,
            created,
            hasTaskSubagentSessionTag(persistedSettings?.tags)
              ? SessionStartKind.TaskSubagent
              : SessionStartKind.Other,
            {
              sessionId,
              tags: persistedSettings?.tags,
              callingSessionId: startingLineage.callingSessionId,
              callingToolUseId: startingLineage.callingToolUseId,
            },
            // The checks this load passed, made again if it waits for a slot.
            async () => {
              await this.assertSessionAccessibleForOrganization(
                context,
                sessionId
              );
              if (!DroidRequestHandler.getSessionSettingsPath(sessionId)) {
                throw new SessionNotFoundError(sessionId);
              }
              DroidRequestHandler.assertSessionNotArchived(sessionId);
            }
          )
      );
      // The worker publishes state while it loads (a queued pending-tool
      // replay, and that replay's prompts), before the load returns.
      cleanup = DroidRequestHandler.combineCleanups(
        this.setupEventForwarding(client, sessionId)
      );
      onWorkerDisposition?.(DaemonLoadSessionWorker.Started);
      await this.connectDroidTransport({
        transport,
        context,
        sourceSessionId: sessionId,
      });

      // Load existing session to verify it exists
      let result: DaemonLoadSessionResult;
      if (takePage) {
        const settings = await this.resolvePageSettings(sessionId, {
          runtimeSettingsPath,
          runtimeSettingsSource,
          runtimeSettingsSha256: boundRuntimeSettings.sha256,
        });
        result = await this.forwardLoad(
          created,
          () => {
            loadSent = true;
            return created.loadSessionPage(load, takePage(created, settings));
          },
          () => Promise.resolve()
        );
      } else {
        const response = await this.forwardLoad(
          created,
          () => {
            loadSent = true;
            return created.loadSession(load);
          },
          () => Promise.resolve()
        );

        if (response.error) {
          throw new MetaError('Failed to load session', {
            code: response.error.code,
            message: response.error.message,
            data: response.error.data,
          });
        }

        result = DroidRequestHandler.ensureCwdOnLoadResult(
          sessionId,
          response.result,
          this.droidRegistry
        );
      }

      // Resumed worktree sessions have to re-register their worktree, or the
      // registry reports them as worktree-less and the auto-delete pass treats
      // a running session's checkout as unused. The load result carries no
      // worktree metadata, so it comes from the session's own settings file.
      const loadedSettingsPath =
        DroidRequestHandler.getSessionSettingsPath(sessionId);
      const loadedWorktree = loadedSettingsPath
        ? DroidRequestHandler.readSessionSettings(loadedSettingsPath)?.worktree
        : undefined;
      await this.droidRegistry.registerClient({
        sessionId,
        droidClient: client,
        // A page admits its connection behind what the agent wrote before it.
        ...(!takePage && { connection: context }),
        cleanupFn: cleanup,
        cwd: result.cwd,
        repoRoot: loadedWorktree?.repoRoot,
        worktreeInfo:
          WorktreeLifecycleManager.toWorktreeSessionInfo(loadedWorktree),
        worktreeLifecycle: loadedWorktree?.lifecycle,
        hostId: result.hostId,
        decompSessionType: result.decompSessionType,
        tags: result.settings.tags,
        callingSessionId: result.callingSessionId,
        callingToolUseId: result.callingToolUseId,
        updatedAt: result.updatedAt,
        inactivityTimeoutMs,
        skipPermissionsUnsafe: launchSkipPermissionsUnsafe,
        runtimeSettingsPath: boundRuntimeSettings.path,
        runtimeSettingsSource: boundRuntimeSettings.source,
        runtimeSettingsSha256: boundRuntimeSettings.sha256,
        structuredOutputFormat,
        disableInactivityTimeout,
        ...(!takePage && { clientCapabilities: declared }),
      });
      await this.saveSessionClient(sessionId, told);
      this.recordMcpOAuthCallbackUri(sessionId, mcpOAuthCallbackUri);

      // Set initial message count from loaded session
      this.droidRegistry.setMessagesCount(
        sessionId,
        result.session.messages.length
      );

      // A page was recorded where it was delivered, in order with the models
      // its agent pushed while starting: the daemon held those behind this
      // registration, and the page behind them.
      if (pushedModels) {
        this.droidRegistry.noteSessionBackgroundWork(
          sessionId,
          result.backgroundWork
        );
        // The reply is the agent's answer as it read the session: what it
        // wrote while loading reached the registry when it registered, and
        // reaches the connection as notifications.
        result = pushedModels.applyTo(result);
      }
      return { result, runtimeSettings: boundRuntimeSettings };
    } catch (error) {
      // A worker can rerun a tool call or raise a prompt only after it is
      // sent the load, and one that refuses the load for want of its
      // organization's policy refuses before it opens the session. In both
      // cases the prompts parked for the session's next worker stay, with
      // the answers already given them, as they do for a load refused before
      // it starts a worker.
      const startedNothing =
        !loadSent ||
        InternalErrorDataSchema.safeParse(
          error instanceof ProtocolError ? error.metadata?.data : undefined
        ).data?.reason === JsonRpcInternalErrorReason.OrgPolicyUnconfirmed;
      if (!startedNothing) {
        // Reject pending prompts before cleanup drops them.
        this.rejectPendingInteractiveRequestsForSessions(
          [sessionId],
          new MetaError('Session load failed', {
            sessionId,
          }),
          PendingDaemonRequestRejectReason.LoadFailed
        );
      }

      // A registered client's cleanup is the registry's to run.
      if (client && this.droidRegistry.getDroidClient(sessionId) === client) {
        await OtelTracing.traceDaemonRpcPhase(
          DaemonRpcPhase.DroidUnregister,
          () => this.droidRegistry.unregisterDroidClient(sessionId)
        );
      } else {
        cleanup?.({ resumesPendingTools: startedNothing });
      }
      throw error;
    } finally {
      await endStartup?.();
      pushedModels?.stop();
    }
  }

  private static ensureCwdOnLoadResult<T extends DaemonLoadSessionResult>(
    sessionId: string,
    result: T,
    droidRegistry: DroidRegistry
  ): T {
    const state = droidRegistry.getSessionState(sessionId);

    const cwd = result.cwd ?? state?.cwd;
    const callingSessionId = result.callingSessionId ?? state?.callingSessionId;
    const callingToolUseId = result.callingToolUseId ?? state?.callingToolUseId;

    // Update daemon in-memory session state so follow-up requests include resolved metadata.
    if (state) {
      if (cwd) {
        state.cwd = cwd;
      }
      if (callingSessionId) {
        state.callingSessionId = callingSessionId;
      }
      if (callingToolUseId) {
        state.callingToolUseId = callingToolUseId;
      }

      // Hydrate tags from the on-disk settings file so list filters
      // (e.g. btw-fork exclusion) work after daemon restart or session
      // reload, without waiting for an explicit updateSessionSettings RPC.
      if (state.tags === undefined) {
        const settingsPath =
          DroidRequestHandler.getSessionSettingsPath(sessionId);
        if (settingsPath) {
          const settings =
            DroidRequestHandler.readSessionSettings(settingsPath);
          if (settings?.tags) {
            droidRegistry.setSessionTags(sessionId, settings.tags);
          }
        }
      }
    }

    return {
      ...result,
      ...(cwd && !result.cwd ? { cwd } : {}),
      ...(callingSessionId && !result.callingSessionId
        ? { callingSessionId }
        : {}),
      ...(callingToolUseId && !result.callingToolUseId
        ? { callingToolUseId }
        : {}),
    };
  }

  private async handleAddUserMessage(
    context: IAuthedDaemonConnection,
    request: DaemonAddUserMessageRequest
  ): Promise<DaemonAddUserMessageResult> {
    // A session-start pull can hold this request open past the client's RPC
    // timeout, and the client retries with the same request id. The claim
    // makes both requests one submission: the retry awaits the original
    // outcome instead of starting the agent on the same turn twice.
    const { firstClaim, outcome, link } =
      this.droidRegistry.claimTurnSubmission(
        request.params.sessionId,
        request.id,
        () => this.submitUserTurn(context, request)
      );
    if (!firstClaim) {
      logInfo(
        '[Daemon] AddUserMessage: joining the in-flight submission for this request id',
        { sessionId: request.params.sessionId }
      );
      return await OtelTracing.traceDaemonRpcPhase(
        DaemonRpcPhase.SubmissionWait,
        () => outcome,
        link
      );
    }
    return await outcome;
  }

  private async submitUserTurn(
    context: IAuthedDaemonConnection,
    request: DaemonAddUserMessageRequest
  ): Promise<DaemonAddUserMessageResult> {
    // The daemon consumes or decides the fields named here. The rest is the
    // message, which goes to the worker whole, so a field the schema gains
    // reaches the worker without a change here.
    const {
      sessionId,
      pullFromOrigin,
      userMessageSource: requestedUserMessageSource,
      author: requestedAuthor,
      ...message
    } = request.params;
    const truncatedText =
      message.text.length > 100
        ? `${message.text.slice(0, 100)}...`
        : message.text;
    logInfo('[Daemon] Droid AddUserMessage method called', {
      sessionId,
      // Harness-written notices can carry member names; only log a preview of
      // text a person typed.
      ...(message.visibility !== MessageVisibility.LLMOnly && {
        textPreview: truncatedText,
      }),
    });
    // Debug logging for file attachments. Never a file's name: it is the
    // user's content.
    if (message.files && message.files.length > 0) {
      const fileInfo = message.files.map((f) => ({
        type: f.type,
        mediaType: f.mediaType,
        hasData: Boolean(f.data),
        dataLength: f.data?.length ?? 0,
        hasParsedData: 'parsedData' in f && Boolean(f.parsedData),
        parsedDataLength:
          'parsedData' in f && typeof f.parsedData === 'string'
            ? f.parsedData.length
            : 0,
      }));
      logInfo('[Daemon] Received files with AddUserMessage', {
        sessionId,
        fileCount: message.files.length,
        data: fileInfo,
      });
    }

    // An initialize registers its worker and the settings a respawn inherits
    // only once the worker has answered; read before then, they would
    // respawn the session without them. The wait also outlasts admission,
    // which may have found no transcript yet and treated the session as
    // unscoped.
    const pendingInitialize = this.sessionLoads.pendingInitialize(sessionId);
    if (pendingInitialize) {
      await OtelTracing.traceDaemonRpcPhase(
        DaemonRpcPhase.InitializeWait,
        () => pendingInitialize.operation,
        pendingInitialize.link
      ).catch(() => undefined);
      await this.assertSessionAccessibleForOrganization(context, sessionId);
    }

    // Refused here as a load refuses it, so an archived session turns a
    // message away whether or not its worker has unloaded yet. Checked after
    // the wait above, which an archive can overtake.
    DroidRequestHandler.assertSessionNotArchived(sessionId);

    // Try to get existing client, respawn if missing or disconnected
    let client = this.droidRegistry.getDroidClient(sessionId);

    // Get the session state cwd for respawning (needed if client is missing/disconnected)
    const sessionState = this.droidRegistry.getSessionState(sessionId);
    const sessionCwd = sessionState?.cwd;
    const sessionDisableInactivityTimeout =
      sessionState?.disableInactivityTimeout;
    const sessionSkipPermissions = sessionState?.skipPermissionsUnsafe ?? false;
    const sessionStructuredOutputFormat =
      sessionState?.structuredOutputFormat ?? null;

    const loadClient = (failedClient?: DroidClient): Promise<DroidClient> =>
      this.loadClientForDelivery(
        context,
        {
          sessionId,
          mcpServers: [],
          skipPermissionsUnsafe: sessionSkipPermissions,
          disableInactivityTimeout: sessionDisableInactivityTimeout,
          structuredOutputFormat: sessionStructuredOutputFormat,
        },
        { failedClient, state: sessionState }
      );

    if (
      !client ||
      !client.isConnected ||
      this.isSessionLoadPending(sessionId)
    ) {
      // Client is missing or disconnected (e.g., after interrupt caused worker process to exit)
      // Respawn a new client by loading the session
      logInfo(
        '[Daemon] AddUserMessage: client missing or disconnected, respawning',
        {
          sessionId,
          clientExists: !!client,
          isConnected: client?.isConnected ?? false,
        }
      );

      client = await loadClient();

      logInfo('[Daemon] AddUserMessage: client respawned successfully', {
        sessionId,
      });
    } else {
      // Refused before the turn pulls from its origin or claims a launch.
      client.assertServesIfKnown(getRequestStore()?.requestAttribution);
    }

    const userMessageSource = this.getUserMessageSourceForAddUserMessage(
      context,
      requestedUserMessageSource
    );
    if (getSharedSessionScope(context.user) && !context.user.operator?.userId) {
      throw new MetaError('Shared session operator has no user id');
    }
    // An agent launching a Task child relays the author of the parent turn
    // that started the work, over its session's own connection or, when its
    // process hosts this daemon itself, as a root `droid exec` does, the
    // same-process one. Both authenticate as the principal itself, so they
    // could label calls anyway; the backend's receipt on the author, not this
    // daemon, is what makes the label verified.
    const relayedAuthor =
      context.sourceSessionId !== undefined ||
      context.isTrustedSameProcessConnection === true
        ? requestedAuthor
        : undefined;
    const author =
      relayedAuthor ??
      getConnectionAuthor(
        context,
        (attributedSessionId) => attributedSessionId === sessionId
      );

    // Pulling here rather than at session init keeps the working tree
    // untouched until the user actually starts a turn, and gives the agent a
    // turn in which to act on a pull it could not complete. The claim is what
    // makes this once-per-session: a client that retries its first message
    // waits for the running pull instead of racing the checkout it is still
    // mutating, and only the claimant reports the outcome so the agent hears
    // about a failure once.
    let gitPullOutcome: OriginPullOutcome | undefined;
    if (pullFromOrigin === true && sessionCwd) {
      const cwd = sessionCwd;
      const { firstClaim, outcome } = this.droidRegistry.claimOriginPull(
        sessionId,
        () =>
          DroidRequestHandler.pullBranchFromOrigin(cwd, {
            // Announced from inside the pull rather than staged by the client
            // at launch: whether there is anything to pull is only settled by
            // the fetch, and a card raised before that spins on for the whole
            // launch whenever the branch has no counterpart on origin.
            onPullStarted: (command) =>
              this.emitOptimisticLaunchOperation(
                DroidRequestHandler.originPullOperation({
                  sessionId,
                  command,
                })
              ),
          })
      );
      const pullOutcome = await OtelTracing.traceDaemonRpcPhase(
        DaemonRpcPhase.OriginPull,
        () => outcome
      );
      gitPullOutcome = firstClaim ? pullOutcome : undefined;
      if (gitPullOutcome) {
        this.emitLaunchOperationResult(
          DroidRequestHandler.originPullOperation({
            sessionId,
            command: gitPullOutcome.command,
            outcome: gitPullOutcome,
          })
        );
      }

      // A client that stopped waiting on this message during the pull may
      // have re-initialized the session meanwhile, which closes the droid
      // `client` was resolved to before the pull. Everything below goes to
      // whichever droid serves the session now.
      const currentClient = await loadClient();
      if (currentClient !== client) {
        logInfo(
          '[Daemon] AddUserMessage: session client was replaced during the origin pull',
          { sessionId }
        );
        client = currentClient;
      }
    }

    // Launch operations queued at initialize time are recorded here, at the head
    // of the session's first turn: a record written during init loses to the
    // transcript snapshot the init response carries. The claim is one-shot,
    // so of two racing first-message submissions only one writes the steps.
    // This turn's pull joins them, and everything lands in leading-order
    // sequence after the pull has answered. That is the order the client
    // shows the calls in, so they settle top to bottom instead of trading
    // positions as each record arrives.
    const launchOperations = [
      ...this.droidRegistry.claimPendingLaunchOperations(sessionId),
    ];
    if (gitPullOutcome) {
      launchOperations.push(
        DroidRequestHandler.originPullOperation({
          sessionId,
          command: gitPullOutcome.command,
          outcome: gitPullOutcome,
        })
      );
    }
    launchOperations.sort((a, b) => a.leadingOrder - b.leadingOrder);
    // A const for the phases below: a closure does not see `client` narrowed.
    const launchClient = client;
    for (const operation of launchOperations) {
      // Recorded ahead of the user's message so the transcript reads in the
      // order things happened: the launch ran before the turn it unblocked.
      await OtelTracing.traceDaemonRpcPhase(
        DaemonRpcPhase.LaunchOperations,
        () => DroidRequestHandler.recordLaunchOperation(launchClient, operation)
      );
    }
    for (const { agentNotice } of launchOperations) {
      // After every exchange, so the agent reads notices against a transcript
      // that already shows the launch it is being told about.
      if (agentNotice) {
        await OtelTracing.traceDaemonRpcPhase(
          DaemonRpcPhase.LaunchOperations,
          () =>
            DroidRequestHandler.sendAgentNotice(launchClient, agentNotice, {
              type: 'session_launch_step',
              sessionId,
            })
        );
      }
    }

    // An id under the PR auto-fix prefix marks the message as an auto-fix
    // delivery for usage analytics, so only the backend, which forwards
    // those, may choose one. Any other caller's is replaced as a missing id is.
    const requestedMessageId =
      message.messageId?.startsWith(PR_AUTOFIX_MESSAGE_ID_PREFIX) &&
      !TRUSTED_EXPLICIT_USER_MESSAGE_SOURCE_CALLERS.has(context.caller)
        ? undefined
        : message.messageId;
    const addUserMessageParams = {
      ...message,
      // A sender that names no message gets its id here, so both transport
      // attempts below file the same turn: a retry of one the first worker
      // already completed is then discarded rather than run again.
      messageId: requestedMessageId || crypto.randomUUID(),
      ...(userMessageSource && { userMessageSource }),
      // Forwarded from the request only for a session's own agent
      // connection; otherwise the verified identity of the delivering
      // connection names a message's author.
      ...(author && { author }),
    };

    // Pass files through unchanged to CLI - CLI handles PDF storage and processing
    // NOTE: There is a race after daemon.interrupt_session where the worker process exits
    // but the DroidClient may still appear connected. In that case, addUserMessage
    // rejects with a transport error. We retry once by respawning the client.
    const forward = (droid: DroidClient) =>
      OtelTracing.traceDaemonRpcPhase(DaemonRpcPhase.DroidForward, () =>
        droid.addUserMessage(addUserMessageParams, request.id)
      );
    let response: Awaited<ReturnType<typeof client.addUserMessage>>;
    try {
      response = await forward(client);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error ?? '');

      // Retry only on transport-level failures.
      if (!isDroidConnectionEnded(error)) {
        throw error;
      }

      logWarn(
        '[Daemon] AddUserMessage: addUserMessage threw; respawning and retrying once',
        {
          sessionId,
          errorMessage,
        }
      );

      client = await loadClient(client);
      response = await forward(client);
    }

    if (response.error) {
      throw new MetaError('Failed to add user message', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return AddUserMessageResultSchema.parse(response.result);
  }

  private async handleResolveQueuedUserMessage(
    context: IAuthedDaemonConnection,
    request: DaemonResolveQueuedUserMessageRequest
  ): Promise<DaemonResolveQueuedUserMessageResult> {
    const { sessionId, ...clientResolveParams } = request.params;
    // The session lets a person change only the prompts they queued, so the
    // resolver is the connection's verified identity, never a client's claim.
    const author = getConnectionAuthor(
      context,
      (attributedSessionId) => attributedSessionId === sessionId
    );
    const resolveParams = {
      ...clientResolveParams,
      ...(author && { author }),
    };
    const { requestId, action } = resolveParams;
    logInfo('[Daemon] Droid ResolveQueuedUserMessage method called', {
      sessionId,
      requestId,
      type: action,
    });

    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId,
      });
    }
    // An older runner ignores the author, so it would let a member change
    // anyone's prompt; only the account itself may change the queue there.
    if (getSharedSessionScope(context.user) && !client.enforcesQueueOwnership) {
      throw new MetaError(
        "This session's Droid version does not let members change queued messages",
        { sessionId }
      );
    }

    let forgotAtReceive = false;
    const response =
      action === ResolveQueuedUserMessageAction.Delete
        ? await client.resolveQueuedUserMessage(resolveParams, {
            // Forget at the receive boundary so a same-chunk retry ACK right
            // behind this delete does not get settled with the deleted copy.
            onSettled: (accepted) => {
              if (!accepted) return;
              forgotAtReceive = true;
              this.cronPromptRunner.forgetRequest(requestId);
            },
          })
        : await client.resolveQueuedUserMessage(resolveParams);

    if (response.error) {
      throw new MetaError('Failed to resolve queued user message', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    if (action === ResolveQueuedUserMessageAction.Delete && !forgotAtReceive) {
      this.cronPromptRunner.forgetRequest(requestId);
    }

    return ResolveQueuedUserMessageResultSchema.parse(response.result);
  }

  /**
   * The worker joins an interrupt that arrives while an earlier one is still
   * running without draining its queue again, so the daemon joins it too: a
   * worker too wedged to answer is escalated once, not once per Stop.
   */
  private handleInterruptSession(
    request: DaemonInterruptSessionRequest
  ): Promise<DaemonInterruptSessionResult> {
    const { sessionId } = request.params;
    // Before the interrupt is forwarded or anything yields: the worker may
    // already have reported a natural stop this daemon has yet to read, and
    // that one must find no goal left to continue.
    void this.sessionGoals.end(sessionId);
    const inFlight = this.interruptsInFlight.get(sessionId);
    if (inFlight) return inFlight;
    const interrupting = this.interruptSession(request).finally(() => {
      this.interruptsInFlight.delete(sessionId);
    });
    this.interruptsInFlight.set(sessionId, interrupting);
    return interrupting;
  }

  private async interruptSession(
    request: DaemonInterruptSessionRequest
  ): Promise<DaemonInterruptSessionResult> {
    logInfo('[Daemon] Droid InterruptSession method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Interrupt the session
    let response: Awaited<ReturnType<typeof client.interruptSession>>;
    try {
      response = await client.interruptSession({});
    } catch (error) {
      const unresponsive = error instanceof TimeoutError;
      if (!unresponsive && !isDroidConnectionEnded(error)) {
        throw error;
      }

      // A child that cannot even ack an interrupt is wedged or gone. A plain
      // error would leave it registered as connected forever, so no recovery
      // path would ever fire; escalate to termination so the session takes the
      // normal process-exited path and the next load spawns a fresh process.
      if (unresponsive) {
        logException(
          error,
          '[Daemon] InterruptSession: droid process unresponsive, terminating',
          { sessionId: typedParams.sessionId }
        );
      } else {
        logInfo('[Daemon] InterruptSession: droid connection ended', {
          sessionId: typedParams.sessionId,
          cause: error,
        });
      }

      this.broadcastSessionNotification(typedParams.sessionId, {
        type: DaemonSpecificNotificationType.SESSION_PROCESS_EXITED,
        message: unresponsive
          ? 'Droid process terminated: unresponsive to interrupt'
          : 'Droid process terminated: connection ended during interrupt',
        timestamp: Date.now(),
      });

      // The user's stop rejects the prompts while their callbacks are still
      // attached; the unregister below parks the resumable ones, which would
      // leave the wedged worker's callbacks unsettled.
      this.rejectPendingInteractiveRequestsForSessions(
        [typedParams.sessionId],
        new RequestCancelledError('Session interrupted by user', {
          sessionId: typedParams.sessionId,
        }),
        PendingDaemonRequestRejectReason.Interrupted
      );

      await this.droidRegistry.unregisterDroidClient(typedParams.sessionId, {
        skipGracefulInterrupt: true,
      });

      return InterruptSessionResultSchema.parse({});
    }

    if (response.error) {
      throw new MetaError('Failed to interrupt session', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    // Queued AskUser sets outlive the turn: the worker keeps them pending
    // across an interrupt, so rejecting them here would report a dismissal.
    this.rejectPendingInteractiveRequestsForSessions(
      [typedParams.sessionId],
      new RequestCancelledError('Session interrupted by user', {
        sessionId: typedParams.sessionId,
      }),
      PendingDaemonRequestRejectReason.Interrupted,
      { preserveQueuedAskUser: true }
    );

    return InterruptSessionResultSchema.parse(response.result);
  }

  private async handleCloseSession(
    request: DaemonCloseSessionRequest
  ): Promise<DaemonCloseSessionResult> {
    logInfo('[Daemon] Droid CloseSession method called');

    await this.closeSession(request.params.sessionId, {
      preserveEmptyDraft: request.params.preserveEmptyDraft,
      deleteBtwForkFiles: request.params.deleteBtwForkFiles,
    });

    return {};
  }

  /**
   * Tear down a running session: reject its pending interactive requests,
   * stop its crons, notify clients, and terminate the worker process.
   */
  private async closeSession(
    sessionId: string,
    options?: SessionCloseOptions
  ): Promise<void> {
    // First, and before anything yields: a caller that decided to close on
    // what it saw a moment ago needs no turn to start between that look and
    // this line, and no cron tick either. The mark lasts exactly as long as
    // this close, whatever happens inside it.
    const close = this.droidRegistry.beginSessionClose(sessionId);
    try {
      void this.sessionGoals.end(sessionId);
      // What a load claimed before this line records into the lifetime ended
      // here, so the close ends it in flight as well; a start claimed after
      // it opens the next lifetime.
      this.droidRegistry.endSessionLifetime(sessionId);
      // An initialize in flight registers its worker after this close has
      // looked for one, so it closes the session itself once it has.
      const starting = this.sessionLoads.pendingInitialize(sessionId);
      if (starting) starting.closedWith = options ?? {};
      this.cronRuntime.sync();
      // A close ends by deleting files of the session, so it holds the
      // session to its end, past the reference its worker's close gives
      // back, and whether or not this core hosts the session.
      await this.droidRegistry.hostingSession(sessionId, () =>
        this.runSessionClose(sessionId, options)
      );
    } catch (error) {
      // A close only unloads what this daemon has. A deletion is refused:
      // the host that has the session keeps its files, which the orphaned
      // fork sweep removes once nothing has touched them for a week.
      if (error instanceof SessionInUseError && !options?.deleteBtwForkFiles) {
        logInfo('[Daemon] Session to close is hosted by another process', {
          sessionId,
        });
        return;
      }
      throw error;
    } finally {
      close.end();
      this.cronRuntime.sync();
    }
  }

  private async runSessionClose(
    sessionId: string,
    options?: SessionCloseOptions
  ): Promise<void> {
    // Every closeSession caller is an explicit client request (close RPC,
    // worktree removal), never transport loss, so a tracked automation run
    // torn down here stamps `session_closed_by_user` instead of the
    // closed_before_completion residual (AUT-2068).
    this.automationSyncService.noteSessionClosedByUser(sessionId);
    this.rejectPendingInteractiveRequestsForSessions(
      [sessionId],
      new RequestCancelledError('Session closed', {
        sessionId,
      }),
      PendingDaemonRequestRejectReason.Closed
    );

    // A load still starting the session registers its worker only after this
    // close would unregister, leaving it running past the close, on deleted
    // files for a side-chat fork. Let the load finish so its worker is closed
    // below.
    const pendingLoad = this.sessionLoads.pendingLoad(sessionId);
    if (pendingLoad) {
      try {
        await pendingLoad;
      } catch (error) {
        // A failed load has already cleaned up its child and transport.
        logWarn('[Daemon] Pending load failed before session close', {
          sessionId,
          cause: error,
        });
      }
    }

    const client = this.droidRegistry.getDroidClient(sessionId);

    if (client) {
      let shouldAttemptGracefulClose = true;
      try {
        await client.interruptSession();
      } catch (error) {
        logWarn(
          '[Daemon] Failed to interrupt Droid session before graceful close',
          {
            sessionId,
            cause: error,
          }
        );
        shouldAttemptGracefulClose = !(
          error instanceof TimeoutError || isDroidConnectionEnded(error)
        );
      }
      if (shouldAttemptGracefulClose) {
        try {
          await client.closeSession({ reason: 'other' });
        } catch (error) {
          logWarn('[Daemon] Failed to gracefully close Droid session', {
            sessionId,
            cause: error,
          });
        }
      }
      this.broadcastSessionNotification(sessionId, {
        type: DaemonSpecificNotificationType.SESSION_CLOSED,
        timestamp: Date.now(),
      });
    }

    // Unregister the session from the daemon registry.
    // This closes the DroidClient (terminates the worker process) and
    // cancels any pending inactivity timeouts.
    await this.droidRegistry.unregisterDroidClient(sessionId, {
      skipGracefulInterrupt: true,
    });

    // A Desktop pre-init draft abandoned before its first real user message
    // (disposed on cwd/settings change or TTL expiry) would otherwise leave
    // its empty transcript on disk forever. Reap it now that the worker
    // process is closed and can no longer write to it. Close-for-respawn
    // callers opt out: they immediately re-load the same session, and reaping
    // the draft here would make that load fail with SessionNotFoundError.
    const endSessionLifetime = () =>
      this.droidRegistry.endSessionLifetime(sessionId);
    if (!options?.preserveEmptyDraft) {
      await deleteSessionIfEmptyDraft(sessionId, endSessionLifetime);
    }
    if (options?.deleteBtwForkFiles) {
      await deleteBtwForkSessionFiles(
        sessionId,
        (id) =>
          this.droidRegistry.hasDroidClient(id) ||
          this.isSessionLoadPending(id),
        endSessionLifetime
      );
    }
  }

  private async handleKillWorkerSession(
    request: DaemonKillWorkerSessionRequest
  ): Promise<DaemonKillWorkerSessionResult> {
    logInfo('[Daemon] Droid KillWorkerSession method called');

    const { params: typedParams } = request;
    // Route to the ORCHESTRATOR session, not the worker - the orchestrator
    // owns the mission state and should emit notifications on its session
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active orchestrator session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Kill the worker session via the orchestrator
    const response = await client.killWorkerSession({
      workerSessionId: typedParams.workerSessionId,
    });

    if (response.error) {
      throw new MetaError('Failed to kill worker session', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    this.rejectPendingInteractiveRequestsForSessions(
      [typedParams.workerSessionId],
      new RequestCancelledError('Session killed by user', {
        sessionId: typedParams.workerSessionId,
      }),
      PendingDaemonRequestRejectReason.Killed
    );

    return KillWorkerSessionResultSchema.parse(response.result);
  }

  private async handleListOpenedSessions(
    context: IAuthedDaemonConnection,
    request: DaemonListOpenedSessionsRequest
  ): Promise<DaemonListOpenedSessionsResult> {
    const missionSessionsFilter = request.params.filter?.missionSessions;
    const includeBtwForks = request.params.filter?.includeBtwForks === true;
    const includeArchived = request.params.includeArchived === true;

    // Get all active sessions from registry (in-memory, fast)
    const worktreeDefaults = await getWorktreeDefaults();
    const worktreesRoot = resolveWorktreesRoot(
      worktreeDefaults.worktreeDirectory
    );
    const registrySessions =
      await this.droidRegistry.getAllSessionsWithStatesAsync(worktreesRoot);
    const registrySessionsById = new Map(
      registrySessions.map((session) => [session.sessionId, session])
    );
    const tombstonedWorktreesBySessionId = new Map<
      string,
      SessionWorktreeMetadata
    >();
    const isDirectOpenedMissionSession = (
      session: (typeof registrySessions)[number]
    ) =>
      isMissionSessionMetadata({
        decompSessionType: session.decompSessionType,
        tags: session.tags,
      });

    const orgVisibility = await this.resolveOrgVisibility(context);
    const isSharedSessionMember =
      getSharedSessionScope(context.user) !== undefined;
    const matchingRegistrySessions: typeof registrySessions = [];
    for (const session of registrySessions) {
      if (
        !DroidRequestHandler.isSessionAccessibleForOrganization(
          orgVisibility,
          session.sessionId
        )
      ) {
        continue;
      }
      // Read on-disk settings once per session so we can both hydrate tags
      // (when missing from the in-memory registry) and detect archived
      // sessions. Without the archive check, listOpenedSessions leaks
      // archived sessions back into the sidebar after a page refresh
      // because the registry doesn't track `archivedAt`.
      const settingsPath = DroidRequestHandler.getSessionSettingsPath(
        session.sessionId
      );
      const settings = settingsPath
        ? DroidRequestHandler.readSessionSettings(settingsPath)
        : null;
      // A member's side chat is listed only to that member, and a member
      // lists nothing else. This runs before the writes below so a member
      // never triggers them on sessions outside its scope.
      const sessionTags = session.tags ?? settings?.tags;
      if (
        isSharedSessionMember
          ? getSharedSessionTarget(
              context.user,
              session.sessionId,
              sessionTags
            ) !== SharedSessionTarget.SideChat
          : isMemberSideChat(sessionTags)
      ) {
        continue;
      }
      if (settings?.worktree?.removedAt) {
        tombstonedWorktreesBySessionId.set(
          session.sessionId,
          settings.worktree
        );
      }

      const registryWorktree = session.worktree;
      if (
        settingsPath &&
        registryWorktree &&
        (settings?.worktree?.lifecycle !== registryWorktree.lifecycle ||
          settings?.worktree?.path !== registryWorktree.path ||
          settings?.worktree?.parentWorktreePath !==
            registryWorktree.parentWorktreePath ||
          settings?.worktree?.repoRoot !== registryWorktree.repoRoot ||
          settings?.worktree?.branch !== registryWorktree.branch)
      ) {
        try {
          // Merge rather than replace: the registry only tracks the live
          // worktree identity, while `removedAt` exists only on disk and keeps
          // the session grouped after its checkout is gone.
          DroidRequestHandler.mutateSessionSettings(
            settingsPath,
            (currentSettings) => {
              const {
                parentWorktreePath: _staleParentWorktreePath,
                ...persistedWorktree
              } = currentSettings.worktree ?? {};
              return {
                ...currentSettings,
                worktree: { ...persistedWorktree, ...registryWorktree },
              };
            }
          );
          void sessionIndexCache.invalidate(session.sessionId);
        } catch (error) {
          logWarn('[Daemon] Failed to reconcile session worktree metadata', {
            sessionId: session.sessionId,
            cause: error,
          });
        }
      }

      if (session.tags === undefined && settings?.tags) {
        session.tags = settings.tags;
        this.droidRegistry.setSessionTags(session.sessionId, settings.tags);
      }

      if (session.worktree === undefined && settings?.worktree) {
        session.repoRoot ??= settings.worktree.repoRoot;
        if (!settings.worktree.removedAt) {
          session.worktree = settings.worktree;
        }
      }

      // Hydrate the registry's archive flag from disk so legacy archived
      // sessions (archived before the registry mirror landed) still get
      // dropped after a daemon restart.
      if (!session.archivedAt && settings?.archivedAt) {
        session.archivedAt = settings.archivedAt;
        // The file read above holds the archive, so this ends a lifetime only
        // an archive the daemon did not apply left open.
        this.droidRegistry.endSessionLifetime(session.sessionId);
        this.droidRegistry.setSessionArchivedAt(
          session.sessionId,
          settings.archivedAt
        );
      }

      if (session.archivedAt && !includeArchived) {
        continue;
      }

      // Exclude btw fork sessions unless explicitly requested — they are
      // managed by the btw panel and should never appear in the sidebar.
      if (
        !includeBtwForks &&
        session.tags?.some((t) => t.name === SESSION_TAG_BTW_FORK)
      ) {
        continue;
      }

      const isMissionSession =
        missionSessionsFilter === undefined
          ? false
          : await isMissionSessionOrDescendant({
              session,
              getSessionId: (candidate) => candidate.sessionId,
              getCallingSessionId: (candidate) => candidate.callingSessionId,
              getParentSession: (sessionId) =>
                registrySessionsById.get(sessionId),
              isDirectMissionSession: isDirectOpenedMissionSession,
            });

      if (
        shouldIncludeMissionSession(isMissionSession, missionSessionsFilter)
      ) {
        matchingRegistrySessions.push(session);
      }
    }

    // Map to response format (updatedAt is already in seconds from registry)
    const liveWorktreeBranches = await this.resolveLiveWorktreeBranches(
      matchingRegistrySessions
    );
    const callersWithWorkingTaskChildren =
      this.getCallersWithWorkingTaskChildren();
    const sessions = await Promise.all(
      matchingRegistrySessions.map(async (session) => {
        const responseWorktree =
          tombstonedWorktreesBySessionId.get(session.sessionId) ??
          session.worktree;
        const repoRoot = await DroidRequestHandler.resolveSessionRepoRoot(
          { ...session, worktree: responseWorktree },
          worktreesRoot
        );
        return {
          sessionId: session.sessionId,
          ...(session.hostId ? { hostId: session.hostId } : {}),
          workingState: session.workingState,
          activity: session.activity,
          // Zero is sent, not omitted: a lister falls back to inferring a
          // permission prompt from the working state only when a daemon that
          // predates the counts reports neither.
          ...this.countPendingPrompts(
            session.sessionId,
            callersWithWorkingTaskChildren
          ),
          ...(session.backgroundWorkCount !== undefined && {
            backgroundWorkCount: session.backgroundWorkCount,
          }),
          updatedAt: session.updatedAt,
          cwd: DroidRequestHandler.resolveSessionResponseCwd(
            session,
            responseWorktree
          ),
          ...(repoRoot ? { repoRoot } : {}),
          messagesCount: session.messagesCount,
          ...(session.callingSessionId
            ? { callingSessionId: session.callingSessionId }
            : {}),
          ...(session.callingToolUseId
            ? { callingToolUseId: session.callingToolUseId }
            : {}),
          ...(session.tags ? { tags: session.tags } : {}),
          ...(responseWorktree && !responseWorktree.removedAt
            ? {
                worktree: DroidRequestHandler.withLiveWorktreeBranch(
                  responseWorktree,
                  liveWorktreeBranches
                ),
              }
            : {}),
        };
      })
    );
    return { sessions };
  }

  /**
   * How many prompts of each kind wait on a human for a session, from the
   * in-memory store alone. A prompt restored from the previous daemon's
   * snapshot counts although no worker is attached, so a session the daemon
   * has not reopened still reports what it waits on.
   */
  private countPendingPrompts(
    sessionId: string,
    callersWithWorkingTaskChildren: ReadonlySet<string>
  ): {
    pendingPermissionRequestCount: number;
    pendingAskUserRequestCount: number;
  } {
    let pendingPermissionRequestCount = 0;
    let pendingAskUserRequestCount = 0;
    // Queued question sets wait on the user only once the agent is idle. An
    // agent whose own turn ended still works while a Task child it started
    // runs, as listers roll its Task children's states into its own.
    const countsQueued =
      this.isSessionIdle(sessionId) &&
      !callersWithWorkingTaskChildren.has(sessionId);
    for (const summary of this.pendingDaemonRequests.getPendingRequestSummariesForSession(
      sessionId
    )) {
      if (summary.method === DaemonDroidEvent.REQUEST_PERMISSION) {
        pendingPermissionRequestCount += 1;
      } else if (
        summary.method === DaemonDroidEvent.ASK_USER &&
        (summary.queued !== true || countsQueued)
      ) {
        pendingAskUserRequestCount += 1;
      }
    }
    return { pendingPermissionRequestCount, pendingAskUserRequestCount };
  }

  /**
   * Sessions with a live Task subagent child that is not idle. Mission agents
   * and workers also name their lead as the calling session, but they report
   * their own state, so they don't keep the lead working.
   */
  private getCallersWithWorkingTaskChildren(): ReadonlySet<string> {
    const callers = new Set<string>();
    for (const childId of this.droidRegistry.getLiveSessionIds()) {
      const child = this.droidRegistry.getSessionState(childId);
      if (
        child?.callingSessionId !== undefined &&
        child.callingSessionId !== childId &&
        hasTaskSubagentSessionTag(child.tags) &&
        child.workingState !== DroidWorkingState.Idle
      ) {
        callers.add(child.callingSessionId);
      }
    }
    return callers;
  }

  /** A session without live state has no worker running, so it is idle. */
  private isSessionIdle(sessionId: string): boolean {
    return (
      (this.droidRegistry.getSessionState(sessionId)?.workingState ??
        DroidWorkingState.Idle) === DroidWorkingState.Idle
    );
  }

  private hasPendingQueuedAskUser(sessionId: string): boolean {
    return this.pendingDaemonRequests
      .getPendingRequestSummariesForSession(sessionId)
      .some((summary) => summary.queued === true);
  }

  /**
   * The single source of truth for a session's grouping key: the checkout it
   * runs in, or the repository that checkout was cut from once the checkout is
   * gone.
   *
   * A live session carries the key the create-session path pinned. Otherwise it
   * is resolved from `cwd`, which keeps a session in the same group whether it
   * is live, resumed, or listed from the index. Persisted worktree metadata
   * answers last, for a checkout that no longer exists on disk: `cwd` resolves
   * to nothing there, and the session belongs with the repository it came from.
   * The sidebar re-groups a Factory-created checkout under that repository from
   * the same metadata, so this deliberately does not collapse the checkout.
   *
   * Session lists resolve every session on the page, so `cwd` is read without
   * blocking the daemon: a folder on an unreachable network share would
   * otherwise stall every other request until the operating system gives up.
   */
  private static async resolveSessionRepoRoot(
    session: {
      cwd?: string;
      repoRoot?: string;
      worktree?: SessionWorktreeMetadata;
    },
    worktreesRoot?: string
  ): Promise<string | undefined> {
    if (session.repoRoot !== undefined) return session.repoRoot;
    const checkoutRoot = session.cwd
      ? await resolveCheckoutRootAsync(session.cwd, worktreesRoot)
      : undefined;
    return checkoutRoot ?? session.worktree?.repoRoot;
  }

  private static resolveSessionResponseCwd(
    session: { cwd?: string },
    worktree?: SessionWorktreeMetadata
  ): string | undefined {
    return worktree?.removedAt ? worktree.repoRoot : session.cwd;
  }

  /**
   * Whether a path names the directory `directory` names on this machine,
   * however it is spelled: through a symlink, through macOS's `/tmp` for
   * `/private/tmp`, or in another case on a case-insensitive volume. When
   * both are directories, their filesystem identity decides; a path that is
   * not one matches by spelling alone. Each distinct path is read once.
   */
  private static sameDirectoryAs(
    directory: string
  ): (candidate: string) => Promise<boolean> {
    const identities = new Map<string, Promise<string | undefined>>();
    const identify = (candidate: string) => {
      let identity = identities.get(candidate);
      if (identity === undefined) {
        identity = fs.promises.stat(candidate, { bigint: true }).then(
          // A filesystem without inode numbers reports 0 for every directory.
          (stats) =>
            stats.isDirectory() && stats.ino
              ? `${stats.dev}:${stats.ino}`
              : undefined,
          () => undefined
        );
        identities.set(candidate, identity);
      }
      return identity;
    };
    return async (candidate) => {
      const [target, identity] = await Promise.all([
        identify(directory),
        identify(candidate),
      ]);
      return target !== undefined && identity !== undefined
        ? target === identity
        : arePathsEqual(candidate, directory);
    };
  }

  /**
   * Current branch of every live worktree these sessions ran in, keyed by
   * checkout path. The persisted metadata only records the branch the
   * worktree was created with, so it goes stale the moment something else is
   * checked out inside it. Ephemeral checkouts are just as switchable as
   * persistent ones, so both are read; a checkout already torn down simply
   * resolves to nothing.
   *
   * Read through the branch tracker, so the checkouts a list call finds moved
   * are also reported to clients that are not asking for a list right now.
   */
  private async resolveLiveWorktreeBranches(
    sessions: { worktree?: SessionWorktreeMetadata }[]
  ): Promise<Map<string, string | undefined>> {
    return await this.worktreeBranches.resolve(
      sessions
        .filter((session) => session.worktree && !session.worktree.removedAt)
        .map((session) => session.worktree?.path)
        .filter((checkoutPath): checkoutPath is string => Boolean(checkoutPath))
    );
  }

  /**
   * `worktree` with its branch replaced by the checkout's live branch, or with
   * no branch at all when the checkout is on a detached HEAD: the branch it was
   * created with is not where it stands now.
   */
  private static withLiveWorktreeBranch(
    worktree: SessionWorktreeMetadata,
    liveBranches: Map<string, string | undefined>
  ): SessionWorktreeMetadata {
    if (!worktree.path || !liveBranches.has(worktree.path)) {
      return worktree;
    }
    const liveBranch = liveBranches.get(worktree.path);
    const { branch: recordedBranch, ...withoutBranch } = worktree;
    if (recordedBranch === liveBranch) {
      return worktree;
    }
    return liveBranch
      ? { ...withoutBranch, branch: liveBranch }
      : withoutBranch;
  }

  private async handleListAvailableSessions(
    context: IAuthedDaemonConnection,
    request: DaemonListAvailableSessionsRequest
  ): Promise<DaemonListAvailableSessionsResult> {
    const { limit } = request.params;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > SESSION_LIST_MAX_LIMIT
    ) {
      throw new InvalidSessionListLimitError(limit, SESSION_LIST_MAX_LIMIT);
    }
    const strict = request.params.strictPage !== undefined;
    const cursor = {
      endBefore: request.params.endBefore,
      afterSessionId: request.params.strictPage?.afterSessionId,
    };
    const includeArchived = request.params.includeArchived ?? false;
    const missionSessionsFilter = request.params.filter?.missionSessions;
    const missionVersion = request.params.filter?.missionVersion;
    const missionStateFilter = new Set(request.params.filter?.missionStates);
    const cwdFilter = request.params.filter?.cwd;
    const shouldFilterMissionSessions = missionSessionsFilter !== undefined;
    // Missions 2.0 sessions are told apart by tag alone, so a filter scoped
    // to that generation needs no Missions 1.0 artifact read per session.
    const shouldReadMissionMetadata =
      request.params.includeMissionMetadata ||
      (shouldFilterMissionSessions && missionVersion !== 'v2') ||
      missionStateFilter.size > 0;

    // In list order; filtering keeps it, so the listing never sorts again.
    const indexedSessions = await sessionIndexCache.getAll();
    const worktreeDefaults = await getWorktreeDefaults();
    const worktreesRoot = resolveWorktreesRoot(
      worktreeDefaults.worktreeDirectory
    );
    // Cheap reconciliation is rate-limited across sidebar refreshes. The
    // receipt-qualified crash-recovery scan starts on this manager's first
    // list request, once the session index and an authenticated context exist.
    this.worktrees.scheduleMaintenance(context);
    this.worktrees.scheduleRecovery(context);

    // Filter out internal sessions (e.g. semantic-diff generation) and
    // archived sessions unless requested.
    // /btw forks are stored under sessions/btw/, which the session index
    // cache leaves out, so no tag filter is needed.
    const orgVisibility = await this.resolveOrgVisibility(context);
    const isVisible = (session: SessionIndexEntry) =>
      DroidRequestHandler.isOrganizationIdAccessible(
        orgVisibility,
        session.organizationId
      ) &&
      !session.tags?.some((tag) => tag.name === 'semantic-diff') &&
      (includeArchived || !session.archivedAt);
    const sortedSessions = indexedSessions.filter(isVisible);

    const sessionCwd = (session: SessionIndexEntry) =>
      DroidRequestHandler.resolveSessionResponseCwd(session, session.worktree);
    // The filter names the directory a new session given the same cwd runs
    // in, so it is resolved as initialize resolves that cwd.
    const inRequiredDirectory =
      cwdFilter === undefined
        ? undefined
        : DroidRequestHandler.sameDirectoryAs(
            resolveWorkingDirectory(cwdFilter)
          );
    const isInRequiredCwd = async (session: SessionIndexEntry) => {
      if (inRequiredDirectory === undefined) return true;
      const cwd = sessionCwd(session);
      // A worker's cold load enters `path.resolve(expandTilde(cwd))`
      // (SessionController.holdSessionFolder), not the stored spelling.
      return (
        cwd !== undefined &&
        (await inRequiredDirectory(resolveUserPath(cwd, process.cwd())))
      );
    };
    const missionsDir = getMissionsDir();
    const missionMetadataBySessionId = new Map<
      string,
      FactoryMissionArtifactMetadata | undefined
    >();
    const readMissionMetadata = (sessionId: string) => {
      if (missionMetadataBySessionId.has(sessionId)) {
        return missionMetadataBySessionId.get(sessionId);
      }

      const mission = readMissionArtifactMetadataForSession({
        missionsDir,
        sessionId,
        onReadError: logMissionArtifactReadError,
        fallbackStateToPlanning: true,
      });
      missionMetadataBySessionId.set(sessionId, mission);
      return mission;
    };
    const sortedSessionsById = new Map(
      sortedSessions.map((session) => [session.sessionId, session])
    );
    // With `missionSessions: false`, `missionVersion` narrows the exclusion to
    // one generation: the sidebar hides Missions 1.0 but lists Missions 2.0.
    const isDirectAvailableMissionSession = (
      session: (typeof sortedSessions)[number]
    ) =>
      (missionVersion !== 'v2' &&
        Boolean(readMissionMetadata(session.sessionId))) ||
      isMissionSessionMetadataForVersion(
        { tags: session.tags },
        missionVersion
      );

    const matchSession = async (
      session: (typeof sortedSessions)[number]
    ): Promise<MissionSessionIndexEntry | undefined> => {
      if (
        missionSessionsFilter === true &&
        missionVersion === 'v2' &&
        !isMissionV2SessionMetadata({ tags: session.tags })
      ) {
        return undefined;
      }

      if (!(await isInRequiredCwd(session))) {
        return undefined;
      }

      const mission = shouldReadMissionMetadata
        ? readMissionMetadata(session.sessionId)
        : undefined;

      const isMissionSession =
        missionSessionsFilter === false
          ? await isMissionSessionOrDescendant({
              session,
              getSessionId: (candidate) => candidate.sessionId,
              getCallingSessionId: (candidate) => candidate.callingSessionId,
              getParentSession: (sessionId) =>
                sortedSessionsById.get(sessionId),
              isDirectMissionSession: isDirectAvailableMissionSession,
            })
          : false;

      if (missionSessionsFilter === false && isMissionSession) {
        return undefined;
      }

      if (missionStateFilter.size > 0) {
        const missionState = mission?.state;
        if (!missionState || !missionStateFilter.has(missionState)) {
          return undefined;
        }
      }

      return mission ? { ...session, mission } : session;
    };
    const listsMissionV1Sessions =
      missionSessionsFilter === true && missionVersion !== 'v2';
    const listMissionV1Sessions = async () => {
      // A mission folder can exist before its session's first message.
      const emptySessions = await sessionIndexCache.getEmpty();
      return listLocalMissionSessions({
        missionsDir,
        sessionsById: sortedSessionsById,
        emptySessionsById: new Map(
          emptySessions
            .filter(isVisible)
            .map((session) => [session.sessionId, session])
        ),
        hiddenSessionIds: new Set(
          [...indexedSessions, ...emptySessions]
            .filter((session) => !isVisible(session))
            .map((session) => session.sessionId)
        ),
        readMissionMetadata,
        missionStateFilter,
      });
    };
    const { page: sessionsPage, ...pageEdge } = await pageSessionList({
      cursor,
      limit,
      strict,
      rows: listsMissionV1Sessions
        ? await listMissionV1Sessions()
        : sortedSessions,
      match: listsMissionV1Sessions
        ? async (entry: MissionSessionIndexEntry) =>
            (await isInRequiredCwd(entry)) ? entry : undefined
        : matchSession,
    });

    // Map to response format
    const liveWorktreeBranches =
      await this.resolveLiveWorktreeBranches(sessionsPage);
    const callersWithWorkingTaskChildren =
      this.getCallersWithWorkingTaskChildren();
    const sessions = await Promise.all(
      sessionsPage.map(async (session) => {
        const repoRoot = await DroidRequestHandler.resolveSessionRepoRoot(
          session,
          worktreesRoot
        );
        return {
          sessionId: session.sessionId,
          ...(session.hostId ? { hostId: session.hostId } : {}),
          ...(session.createdAt
            ? { createdAt: Math.floor(session.createdAt / 1000) }
            : {}),
          updatedAt: sessionInstant(session),
          ...(session.title ? { title: session.title } : {}),
          ...this.countPendingPrompts(
            session.sessionId,
            callersWithWorkingTaskChildren
          ),
          cwd: DroidRequestHandler.resolveSessionResponseCwd(
            session,
            session.worktree
          ),
          ...(repoRoot ? { repoRoot } : {}),
          messagesCount: session.messagesCount,
          ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
          ...(session.callingSessionId
            ? { callingSessionId: session.callingSessionId }
            : {}),
          ...(session.callingToolUseId
            ? { callingToolUseId: session.callingToolUseId }
            : {}),
          ...(session.organizationId
            ? { organizationId: session.organizationId }
            : {}),
          ...(session.tags ? { tags: session.tags } : {}),
          ...(session.worktree && !session.worktree.removedAt
            ? {
                worktree: DroidRequestHandler.withLiveWorktreeBranch(
                  session.worktree,
                  liveWorktreeBranches
                ),
              }
            : {}),
          ...(session.artifacts?.length
            ? { artifacts: session.artifacts }
            : {}),
          ...(request.params.includeMissionMetadata && session.mission
            ? { mission: session.mission }
            : {}),
        };
      })
    );

    return { sessions, ...pageEdge };
  }

  private async handleGetSessionMessages(
    request: DaemonGetSessionMessagesRequest
  ): Promise<DaemonGetSessionMessagesResult> {
    const { sessionId, limit, cursor, role, display, maxBytes } =
      request.params;
    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });
    if (!sessionPath) {
      throw new SessionNotFoundError(sessionId);
    }
    // Durable file order, newest first. Sorting by createdAt would reorder
    // records across clock skew and break cursor stability.
    return await readSessionMessagesPage({
      sessionId,
      sessionPath,
      limit,
      cursor,
      role,
      display,
      maxBytes,
    });
  }

  private async handleGetMessageBlocks(
    request: DaemonGetMessageBlocksRequest
  ): Promise<DaemonGetMessageBlocksResult> {
    const { sessionId } = request.params;
    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });
    if (!sessionPath) {
      throw new SessionNotFoundError(sessionId);
    }
    return await readSessionMessageBlocks({ ...request.params, sessionPath });
  }

  /**
   * Read one exact prompt turn's durable outcome from a session transcript.
   *
   * Disk-only: the session is resolved through the same ownership and
   * session-directory rules as every other session RPC (the dispatch-level
   * organization check has already run for `sessionId`), and no droid worker
   * is created, loaded, resumed, prompted, interrupted, or closed. Every
   * "no evidence" branch answers `unavailable`, never a manufactured
   * completion: a missing, malformed, or conflicting receipt is
   * `turn_unverified`, and the caller's remaining wire budget stopping the
   * scan is `deadline_exceeded`. Authentication and I/O failures keep their
   * own classification and propagate instead of masquerading as absence.
   */
  private static async handleGetSessionTurnOutcome(
    request: DaemonGetSessionTurnOutcomeRequest
  ): Promise<DaemonGetSessionTurnOutcomeResult> {
    const { sessionId, turnId, timeoutMs } = request.params;
    const deadlineAtMs = Date.now() + timeoutMs;
    const unavailable = (
      reason: DaemonGetSessionTurnOutcomeUnavailableReason
    ): DaemonGetSessionTurnOutcomeResult => ({
      status: 'unavailable',
      sessionId,
      turnId,
      reason,
    });

    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });
    if (!sessionPath) {
      return unavailable(
        DaemonGetSessionTurnOutcomeUnavailableReason.SessionNotFound
      );
    }

    try {
      const { outcome: record, finalOutput } = await readSessionTurnFromTail({
        sessionPath,
        turnMessageId: turnId,
        deadlineAtMs,
      });
      // A receipt alone does not say which report belongs to the turn, and an
      // empty string would be indistinguishable from a turn that genuinely
      // answered with nothing.
      if (!record || finalOutput === null) {
        return unavailable(
          DaemonGetSessionTurnOutcomeUnavailableReason.TurnUnverified
        );
      }

      // The shared outcome schema tolerates an unknown terminal reason (e.g.
      // one added by a newer peer) by coercing it to `error`. A durable
      // outcome must not certify a completion the receipt never recorded, so
      // a reason this daemon cannot represent reads as unverified instead.
      if (
        !Object.values<string>(AgentTurnCompletionReason).includes(
          record.reason
        )
      ) {
        return unavailable(
          DaemonGetSessionTurnOutcomeUnavailableReason.TurnUnverified
        );
      }

      // Validate the rest against the wire contract rather than re-deriving it.
      const candidate = {
        status: 'available',
        sessionId,
        turnId,
        outcome: record,
        finalOutput,
      };
      const validated =
        DaemonGetSessionTurnOutcomeResultSchema.safeParse(candidate);
      if (!validated.success) {
        return unavailable(
          DaemonGetSessionTurnOutcomeUnavailableReason.TurnUnverified
        );
      }
      return validated.data;
    } catch (error) {
      if (error instanceof SessionTranscriptDeadlineError) {
        return unavailable(
          DaemonGetSessionTurnOutcomeUnavailableReason.DeadlineExceeded
        );
      }
      if (error instanceof SessionPathReadError) {
        // Malformed or conflicting persisted evidence. The turn is unverified;
        // it is emphatically not a failed or finished turn.
        return unavailable(
          DaemonGetSessionTurnOutcomeUnavailableReason.TurnUnverified
        );
      }
      throw error;
    }
  }

  private static async handleListModels(
    request: DaemonListModelsRequest
  ): Promise<DaemonListModelsResult> {
    return { models: await listModels(request.params) };
  }

  /**
   * Checks if a session file exists on the filesystem.
   * Searches both global and project-specific session directories.
   * Returns true if the session has been archived (soft-deleted) on disk.
   * Used to gate read paths so cloud-sync consumers don't observe deleted
   * sessions in list/get responses.
   */
  static isSessionArchived(sessionId: string): boolean {
    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    if (!settingsPath) {
      return false;
    }
    const settings = DroidRequestHandler.readSessionSettings(settingsPath);
    return Boolean(settings?.archivedAt);
  }

  /**
   * Refuses a load or message for an archived session as not found, the
   * answer clients from before the reason expect, with the reason in `data`
   * so newer clients can show the session as archived.
   */
  private static assertSessionNotArchived(sessionId: string): void {
    if (DroidRequestHandler.isSessionArchived(sessionId)) {
      throw new SessionNotFoundError(sessionId, {
        reason: DaemonSessionNotFoundReason.Archived,
      });
    }
  }

  private async handleUpdateSessionSettings(
    context: IAuthedDaemonConnection,
    request: DaemonUpdateSessionSettingsRequest
  ): Promise<DaemonUpdateSessionSettingsResult> {
    const { params: typedParams } = request;
    const {
      sessionId,
      tags,
      tagPatch,
      author: _clientAuthor,
      ...requestSettings
    } = typedParams;
    // Only the connection's verified identity names who changed the model.
    const author = getConnectionAuthor(
      context,
      (attributedSessionId) => attributedSessionId === sessionId
    );
    const settings = { ...requestSettings, ...(author && { author }) };
    const registeredTags = this.droidRegistry.getSessionState(sessionId)?.tags;
    // The tags the update itself names, without the ones the session keeps.
    const requestTags = tagPatch
      ? applySessionTagPatch(undefined, tagPatch)
      : tags;
    const updatedTags = tagPatch
      ? applySessionTagPatch(registeredTags, tagPatch)
      : tags;
    // Mission and Workstream Access gate entering mission mode, which only the
    // update's own interaction mode or tags do: a model change or unrelated
    // tag patch to a running mission is not an entry. A running Missions 2.0
    // session is not a Missions 1.0 entry either; its turns check Workstream
    // Access themselves.
    if (
      !isMissionV2SessionMetadata({ tags: updatedTags ?? registeredTags }) ||
      isMissionV2SessionMetadata({ tags: requestTags })
    ) {
      await enforceMissionPolicyForDaemon(
        typedParams.interactionMode,
        context,
        getMissionSessionRoleFromTags(requestTags),
        requestTags
      );
    }

    logInfo('[Daemon] UpdateSessionSettings received', {
      sessionId,
      modelId: typedParams.modelId,
      value: JSON.stringify({
        reasoningEffort: typedParams.reasoningEffort,
        autonomyMode: typedParams.autonomyMode,
        interactionMode: typedParams.interactionMode,
        autonomyLevel: typedParams.autonomyLevel,
        specModeModelId: typedParams.specModeModelId,
        specModeReasoningEffort: typedParams.specModeReasoningEffort,
      }),
    });

    const client = this.droidRegistry.getDroidClient(sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', { sessionId });
    }

    // A member's machine edit was admitted on arrival, but may have waited in
    // the settings lane while a re-verify demoted the member or a revocation
    // closed the connection.
    const sharedSession = getSharedSessionScope(context.user);
    if (
      settings.missionMachines !== undefined &&
      sharedSession &&
      (!context.isOpen() ||
        !admitSharedSessionRequest({
          scope: sharedSession,
          user: context.user,
          method: request.method,
          params: typedParams,
          getSessionTags: (id) => this.droidRegistry.getSessionState(id)?.tags,
        }).admitted)
    ) {
      throw new SharedSessionSettingsRefusedError(sessionId);
    }

    let response;
    try {
      response = await client.updateSessionSettings(
        settings.missionMachines !== undefined
          ? settings
          : tagPatch
            ? {
                ...settings,
                tagPatch,
                // Read again after the policy check: the session can report
                // newer tags while it waits, and a runner that predates
                // tagPatch gets the patch applied to this base.
                tagPatchBase:
                  this.droidRegistry.getSessionState(sessionId)?.tags,
              }
            : { ...settings, tags },
        request.id
      );
    } catch (error) {
      rethrowCodedDroidProtocolError(
        error,
        'Failed to update session settings',
        sessionId,
        { includeData: true }
      );
      throw error;
    }

    if (response.error) {
      throw new MetaError('Failed to update session settings', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    logInfo('[Daemon] UpdateSessionSettings succeeded', {
      sessionId: typedParams.sessionId,
    });

    // The registry already holds the tags the session reported in its
    // SETTINGS_UPDATED answer, which it sends before this response.
    // Removing a side chat's btw-fork tag promotes it: move the session files
    // from sessions/btw/ to the proper project directory so the session
    // persists across restarts and appears in normal listings. Any other
    // child keeps its parent.
    if (
      hasBtwForkSessionTag(registeredTags) &&
      updatedTags !== undefined &&
      !hasBtwForkSessionTag(updatedTags)
    ) {
      await DroidRequestHandler.promoteBtwSessionIfNeeded(sessionId);

      // Clear the parent link so the promoted session appears as a
      // top-level entry in the sidebar instead of a subsession.
      const sessionState = this.droidRegistry.getSessionState(sessionId);
      if (sessionState?.callingSessionId) {
        sessionState.callingSessionId = undefined;
      }
    }

    return UpdateSessionSettingsResultSchema.parse(response.result);
  }

  /**
   * Kept off the shared `validateWorkingDirectory`, which every handler that
   * takes a cwd runs, so only this RPC pays for the git spawn. Asks git the
   * same question `handleListGitBranches` does: a filesystem check for `.git`
   * disagrees with it when git refuses a `.git` it can see (dubious ownership,
   * an unreadable `.git`) and for a bare repository, and New Session would
   * then mount the branch controls only to remove them when the list answers.
   */
  private async handleValidateWorkingDirectory(
    request: DaemonValidateWorkingDirectoryRequest
  ): Promise<DaemonValidateWorkingDirectoryResult> {
    const validation = await validateWorkingDirectory(
      request.params.workingDirectory
    );
    if (!validation.isValid || validation.resolvedPath === undefined) {
      return validation;
    }
    const gitDir = await GitProcess.runGitCommand(
      ['rev-parse', '--git-dir'],
      validation.resolvedPath
    );
    return { ...validation, isGitRepository: Boolean(gitDir) };
  }

  private async handleChangeWorkingDirectory(
    request: DaemonChangeWorkingDirectoryRequest
  ): Promise<DaemonChangeWorkingDirectoryResult> {
    const { sessionId, workingDirectory } = request.params;
    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) {
      throw new MetaError('No active session found for ID', { sessionId });
    }

    let response;
    try {
      response = await client.changeWorkingDirectory({
        workingDirectory,
      });
    } catch (error) {
      rethrowCodedDroidProtocolError(
        error,
        'Failed to change working directory',
        sessionId
      );
      throw error;
    }

    const result = DaemonChangeWorkingDirectoryResultSchema.parse(
      response.result
    );
    this.droidRegistry.setSessionCwd(sessionId, result.resolvedPath);
    this.broadcastSessionNotification(sessionId, {
      type: SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED,
      cwd: result.resolvedPath,
    });
    return result;
  }

  private async handleListFiles(
    request: DaemonListFilesRequest,
    accessScope: WorkspaceAccessScope
  ): Promise<DaemonListFilesResult> {
    const { sessionId, showHidden = false, path: scopePath } = request.params;
    const scoped = scopePath !== undefined;

    logInfo('[Daemon] ListFiles received', {
      sessionId,
      scoped,
    });

    const cwd = await this.resolveSessionFolderWithoutLoading(
      sessionId,
      request.params.cwd
    );
    if (!cwd) {
      throw new MetaError('Session not found or has no working directory', {
        sessionId,
      });
    }
    await DroidRequestHandler.refuseViewerHomeFolderRead({
      sessionId,
      folder: cwd,
      scope: accessScope,
    });

    let normalizedScope: string | undefined;
    let listRoot = cwd;
    if (scopePath !== undefined) {
      const scope = normalizeWorkspaceRelativePath(scopePath);
      if (!scope.ok && scope.reason === 'empty') {
        throw new MetaError('ListFiles path must be a non-empty directory', {
          sessionId,
        });
      }
      if (!scope.ok) {
        throw new MetaError(
          'ListFiles path must be a workspace-relative directory without ".." segments',
          { sessionId }
        );
      }
      normalizedScope = scope.path;
      // The folder read above, not a second reading of the session: it can
      // move to another folder after a viewer's read of this one is allowed.
      const canonicalCwd =
        request.params.cwd !== undefined
          ? cwd
          : await DroidRequestHandler.realSessionFolder(sessionId, cwd);
      listRoot = await this.resolveWorkspaceFileTarget({
        sessionId,
        filePath: normalizedScope,
        canonicalCwd,
        outsideCwdMessage:
          'ListFiles path must resolve inside the working directory',
      });
    }

    logInfo('[Daemon] Listing files', {
      sessionId,
      cwd,
      scoped,
    });

    // Import listFiles utility
    const { listFilesWithMetadata } =
      await import('../../utils/file-listing.js');

    // Cap the listing so a huge worktree can't produce a JSON-RPC response
    // larger than websocket transports allow. Clients needing paths beyond
    // the cap resolve them via SearchFiles, which searches the full list.
    const MAX_RIPGREP_OUTPUT_BYTES = 6 * 1024 * 1024;
    // Resolve outside the scan catch so an unavailable executable fails the
    // request instead of masquerading as a successfully empty workspace.
    const ripgrepPath = await this.resolveRipgrepPath();

    let listing: DaemonListFilesResult;
    try {
      listing = await listFilesWithMetadata(listRoot, {
        maxBuffer: MAX_RIPGREP_OUTPUT_BYTES,
        maxBytes: FILES_TAB_LIST_MAX_BYTES,
        showHidden,
        maxFiles: FILES_TAB_LIST_MAX_ENTRIES,
        ripgrepPath,
      });
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        throw err;
      }
      logWarn('[Daemon] ListFiles failed, returning empty list', {
        sessionId,
        cwd,
        scoped,
        error: err instanceof Error ? err.message : String(err),
      });
      return { files: [] };
    }

    if (normalizedScope !== undefined) {
      // Prefixing happens after the maxBytes bounding, so the serialized
      // result can exceed 4 MiB by up to ~(prefix length x 25K files); that
      // still fits well under the relay's 8 MiB frame guard.
      listing = {
        ...listing,
        files: listing.files.map((file) => `${normalizedScope}/${file}`),
        // Breadth-first fallback directories are relative to the listing
        // root, so they need the same scope prefix. `completeDepth` stays
        // untouched: it is defined relative to the listing root.
        ...(listing.directories !== undefined
          ? {
              directories: listing.directories.map(
                (dir) => `${normalizedScope}/${dir}`
              ),
            }
          : {}),
      };
    }

    logInfo('[Daemon] Files listed', {
      sessionId,
      count: listing.files.length,
      truncated: listing.truncated,
      scoped,
    });

    return listing;
  }

  private async handleSearchFiles(
    request: DaemonSearchFilesRequest,
    scope: WorkspaceAccessScope
  ): Promise<DaemonSearchFilesResult> {
    const {
      sessionId,
      query,
      maxResults = 60,
      showHidden = false,
    } = request.params;

    // Queries are user-typed content and must stay out of telemetry; log
    // only their length.
    logInfo('[Daemon] SearchFiles received', {
      sessionId,
      length: query.length,
    });

    const cwd = await this.resolveSessionFolderWithoutLoading(
      sessionId,
      request.params.cwd
    );
    if (!cwd) {
      throw new MetaError('Session not found or has no working directory', {
        sessionId,
      });
    }
    await DroidRequestHandler.refuseViewerHomeFolderRead({
      sessionId,
      folder: cwd,
      scope,
    });

    // Results are cwd-relative, so like a whole-workspace listing the search
    // runs in the folder as saved and never needs a canonical cwd.
    return await searchFiles({
      cwd,
      query,
      maxResults,
      showHidden,
      resolveRipgrepPath: () => this.resolveRipgrepPath(),
    });
  }

  private async handleResolveFileLinks(
    request: DaemonResolveFileLinksRequest,
    scope: WorkspaceAccessScope
  ): Promise<DaemonResolveFileLinksResult> {
    const { sessionId, messageId, tokens } = request.params;

    // Link tokens come from chat content; log counts only.
    logInfo('[Daemon] ResolveFileLinks received', {
      sessionId,
      count: tokens.length,
    });

    const cwd = await this.resolveSessionCwdWithoutLoading(sessionId);
    if (!cwd) {
      throw new MetaError('Session not found or has no working directory', {
        sessionId,
      });
    }
    await DroidRequestHandler.refuseViewerHomeFolderRead({
      sessionId,
      folder: expandTilde(cwd),
      scope,
    });
    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });

    const result = await resolveSessionFileLinks({
      sessionId,
      sessionPath: sessionPath ?? undefined,
      cwd,
      messageId,
      tokens,
      homedir: os.homedir(),
      confineToCwd: scope.isSharedSessionMember,
      resolveRipgrepPath: () => this.resolveRipgrepPath(),
    });

    // processedCount: tokens that resolved to an entry to open.
    logInfo('[Daemon] ResolveFileLinks completed', {
      sessionId,
      count: result.links.length,
      processedCount: result.links.filter(
        (link) =>
          link.kind === DaemonFileLinkKind.File ||
          link.kind === DaemonFileLinkKind.Folder
      ).length,
    });

    return result;
  }

  private async handleToggleMcpServer(
    request: DaemonToggleMcpServerRequest
  ): Promise<McpSuccessResult> {
    const { params: typedParams } = request;
    logInfo('[Daemon] Droid ToggleMcpServer method called', {
      sessionId: typedParams.sessionId,
      name: typedParams.serverName,
      isEnabled: typedParams.enabled,
      state: typedParams.settingsLevel,
    });

    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
        name: typedParams.serverName,
        isEnabled: typedParams.enabled,
        state: typedParams.settingsLevel,
      });
    }

    // Forward to CLI via droid client
    const response = await client.toggleMcpServer({
      serverName: typedParams.serverName,
      enabled: typedParams.enabled,
      settingsLevel: typedParams.settingsLevel,
    });

    if (response.error) {
      throw new MetaError('Failed to toggle MCP server', {
        sessionId: typedParams.sessionId,
        name: typedParams.serverName,
        isEnabled: typedParams.enabled,
        state: typedParams.settingsLevel,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private async handleAuthenticateMcpServer(
    request: DaemonAuthenticateMcpServerRequest
  ): Promise<McpSuccessResult> {
    logInfo('[Daemon] Droid AuthenticateMcpServer method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.authenticateMcpServer({
      serverName: typedParams.serverName,
    });

    if (response.error) {
      // The droid's message is the user-facing explanation (for example the
      // CIMD cancel guidance); clients only surface this error's message, so
      // a generic constant here would bury it.
      throw new MetaError(
        response.error.message || 'Failed to authenticate MCP server',
        {
          code: response.error.code,
          data: response.error.data,
        }
      );
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private async handleCancelMcpAuth(
    request: DaemonCancelMcpAuthRequest
  ): Promise<McpSuccessResult> {
    logInfo('[Daemon] Droid CancelMcpAuth method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.cancelMcpAuth({
      serverName: typedParams.serverName,
    });

    if (response.error) {
      throw new MetaError('Failed to cancel MCP auth', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private async handleClearMcpAuth(
    request: DaemonClearMcpAuthRequest
  ): Promise<McpSuccessResult> {
    logInfo('[Daemon] Droid ClearMcpAuth method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.clearMcpAuth({
      serverName: typedParams.serverName,
    });

    if (response.error) {
      throw new MetaError('Failed to clear MCP auth', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private async handleAddMcpServer(
    request: DaemonAddMcpServerRequest
  ): Promise<McpSuccessResult> {
    logInfo('[Daemon] Droid AddMcpServer method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.addMcpServer({
      name: typedParams.name,
      type: typedParams.type,
      url: typedParams.url,
      headers: typedParams.headers,
      oauth: typedParams.oauth,
      command: typedParams.command,
      args: typedParams.args,
      env: typedParams.env,
    });

    if (response.error) {
      throw new ForwardedDroidRpcError('Failed to add MCP server', {
        code: response.error.code,
        droidMessage: response.error.message,
        sessionId: typedParams.sessionId,
        data: response.error.data,
      });
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private async handleRemoveMcpServer(
    request: DaemonRemoveMcpServerRequest
  ): Promise<McpSuccessResult> {
    logInfo('[Daemon] Droid RemoveMcpServer method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.removeMcpServer({
      serverName: typedParams.serverName,
      settingsLevel: typedParams.settingsLevel,
    });

    if (response.error) {
      throw new MetaError('Failed to remove MCP server', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private async handleListMcpRegistry(
    request: DaemonListMcpRegistryRequest
  ): Promise<DaemonListMcpRegistryResult> {
    logInfo('[Daemon] Droid ListMcpRegistry method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.listMcpRegistry();

    if (response.error) {
      throw new MetaError('Failed to list MCP registry', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return DaemonListMcpRegistryResultSchema.parse(response.result);
  }

  private async handleRefreshConnectorToolCatalog(
    context: IAuthedDaemonConnection
  ) {
    // Only refresh sessions attached to this connection. Start every request
    // before awaiting discovery so one session cannot delay the others.
    const refreshes = this.droidRegistry
      .getAllSessionIds()
      .filter((sessionId) =>
        this.droidRegistry.getListenersForSession(sessionId).includes(context)
      )
      .map(async (sessionId) => {
        const client = this.droidRegistry.getDroidClient(sessionId);
        if (!client) return;
        const response = await client.refreshConnectorToolCatalog();
        if (response.error) {
          throw new MetaError(
            'Failed to refresh worker connector tool catalog',
            {
              sessionId,
              code: response.error.code,
              message: response.error.message,
              data: response.error.data,
            }
          );
        }
        RefreshConnectorToolCatalogResultSchema.parse(response.result);
      });
    const rejections = (await Promise.allSettled(refreshes)).filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    // A connection-ended rejection must not mask another worker's real failure.
    const failure =
      rejections.find(({ reason }) => !isDroidConnectionEnded(reason)) ??
      rejections[0];
    if (failure) {
      throw failure.reason;
    }
    return {};
  }

  private async handleListMcpTools(
    context: IAuthedDaemonConnection,
    request: DaemonListMcpToolsRequest
  ): Promise<DaemonListMcpToolsResult> {
    logInfo('[Daemon] Droid ListMcpTools method called');

    const { sessionId } = request.params;
    const client = await this.connectedTargetSessionClient(context, sessionId);
    const response = await client.listMcpTools();

    if (response.error) {
      throw new MetaError('Failed to list MCP tools', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return DaemonListMcpToolsResultSchema.parse(response.result);
  }

  private async handleListMcpServers(
    context: IAuthedDaemonConnection,
    request: DaemonListMcpServersRequest,
    scope: WorkspaceAccessScope
  ): Promise<DaemonListMcpServersResult> {
    logInfo('[Daemon] Droid ListMcpServers method called');

    const { sessionId } = request.params;
    const client = await this.connectedTargetSessionClient(context, sessionId);
    const response = await client.listMcpServers();

    if (response.error) {
      throw new MetaError('Failed to list MCP servers', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    const result = DaemonListMcpServersResultSchema.parse(response.result);
    if (!scope.isSharedSessionViewer) return result;
    return {
      ...result,
      servers: result.servers.map(withoutPendingMcpSignIn),
    };
  }

  private async handleToggleMcpTool(
    request: DaemonToggleMcpToolRequest
  ): Promise<McpSuccessResult> {
    logInfo('[Daemon] Droid ToggleMcpTool method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.toggleMcpTool(
      typedParams.serverName,
      typedParams.toolName,
      typedParams.enabled
    );

    if (response.error) {
      throw new MetaError('Failed to toggle MCP tool', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private async handleSubmitMcpAuthCode(
    request: DaemonSubmitMcpAuthCodeRequest
  ): Promise<McpSuccessResult> {
    logInfo('[Daemon] Droid SubmitMcpAuthCode method called');

    const { sessionId, ...params } = request.params;
    const client = this.droidRegistry.getDroidClient(sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', { sessionId });
    }

    // Forward to CLI via droid client
    const response = await client.submitMcpAuthCode(params);

    if (response.error) {
      throw new MetaError('Failed to submit MCP auth code', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private async handleSubmitMcpAuthError(
    request: DaemonSubmitMcpAuthErrorRequest
  ): Promise<McpSuccessResult> {
    logInfo('[Daemon] Droid SubmitMcpAuthError method called');

    const { sessionId, ...params } = request.params;
    const client = this.droidRegistry.getDroidClient(sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', { sessionId });
    }

    const response = await client.submitMcpAuthError(params);

    if (response.error) {
      throw new MetaError('Failed to submit MCP auth error', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return McpSuccessResultSchema.parse(response.result);
  }

  private static sessionSearchKey(
    context: IAuthedDaemonConnection,
    requestId: string
  ): string {
    return `${context.connectionId}\0${requestId}`;
  }

  private async handleSearchSessions(
    context: IAuthedDaemonConnection,
    request: DaemonSearchSessionsRequest
  ): Promise<BaseResponse> {
    const requestId = String(request.id);
    const key = DroidRequestHandler.sessionSearchKey(context, requestId);
    const controller = new AbortController();
    // Registered before the first await: requests are handled concurrently,
    // so a cancel sent right behind the search must already find it.
    this.sessionSearches.set(key, controller);
    try {
      const { isSessionIndexSearchEnabled, searchSessionIndexForDaemon } =
        await import('@factory/runtime/session-index');
      if (!isSessionIndexSearchEnabled()) {
        this.sessionSearches.delete(key);
        return {
          type: 'response',
          id: requestId,
          result: await this.searchSessionsWithLegacyEngine(context, request),
        };
      }
      controller.signal.throwIfAborted();
      const { result } = await searchSessionIndexForDaemon(
        await this.resolveOrgVisibility(context),
        request.params,
        { signal: controller.signal }
      );

      // Never the query: it is user content.
      logInfo('[Daemon] SearchSessions completed', {
        count: result.sessions.length,
      });

      return { type: 'response', id: requestId, result };
    } catch (error) {
      if (controller.signal.aborted) {
        logInfo('[Daemon] SearchSessions cancelled', { requestId });
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.REQUEST_CANCELLED,
            message: 'Session search cancelled',
          },
        };
      }
      throw error;
    } finally {
      if (this.sessionSearches.get(key) === controller) {
        this.sessionSearches.delete(key);
      }
    }
  }

  /**
   * The engine `SEARCH_SESSIONS` runs while `session_index_search` is off. It
   * cannot be stopped, so its request leaves the cancellation map before it
   * runs and a cancel finds nothing to stop.
   */
  private async searchSessionsWithLegacyEngine(
    context: IAuthedDaemonConnection,
    request: DaemonSearchSessionsRequest
  ): Promise<DaemonSearchSessionsResult> {
    const {
      kind,
      limitSessions,
      limitHitsPerSession,
      contextChars,
      updatedAfterMs,
      updatedBeforeMs,
    } = request.params;
    const { runDroidSearch } = await import('@factory/runtime/session-search');
    const results = await runDroidSearch(request.params.query, {
      kind: kind ?? 'all',
      limitSessions,
      limitHitsPerSession,
      contextChars,
      updatedAfterMs,
      updatedBeforeMs,
      resolveOrgVisibility: () => this.resolveOrgVisibility(context),
    });

    // Never the query: it is user content.
    logInfo('[Daemon] SearchSessions completed with the legacy engine', {
      count: results.sessions.length,
    });

    return results;
  }

  /** Only the connection that started a search can stop it. */
  private handleCancelSearchSessions(
    context: IAuthedDaemonConnection,
    request: DaemonCancelSearchSessionsRequest
  ): DaemonCancelSearchSessionsResult {
    const controller = this.sessionSearches.get(
      DroidRequestHandler.sessionSearchKey(context, request.params.requestId)
    );
    controller?.abort();
    return { cancelled: controller !== undefined };
  }

  /**
   * Validates sessionId to prevent path traversal attacks (CWE-23).
   * Returns true if valid, logs warning and returns false if invalid.
   */
  private static validateSessionId(sessionId: string): boolean {
    if (
      sessionId.includes('/') ||
      sessionId.includes('\\') ||
      sessionId.includes('..') ||
      sessionId.includes('\0')
    ) {
      logWarn(
        '[Daemon] Invalid sessionId - contains path traversal characters',
        {
          sessionId,
        }
      );
      return false;
    }
    return true;
  }

  /**
   * A session's tags from the registry, or from its settings file when it is
   * not loaded.
   */
  getSessionTags(sessionId: string): DaemonSessionState['tags'] {
    const liveTags = this.droidRegistry.getSessionState(sessionId)?.tags;
    if (liveTags) return liveTags;
    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    return settingsPath
      ? DroidRequestHandler.readSessionSettings(settingsPath)?.tags
      : undefined;
  }

  /**
   * Gets the path to a session's settings file.
   * Returns null if session file doesn't exist or if sessionId is invalid.
   */
  private static getSessionSettingsPath(sessionId: string): string | null {
    if (!this.validateSessionId(sessionId)) {
      return null;
    }

    // Sanitize sessionId to strip directory components (CWE-23 defense in depth)
    const sanitizedSessionId = path.basename(sessionId);

    const sessionsDir = path.join(
      getFactoryHome(),
      getFactoryDirName(),
      'sessions'
    );

    let transcriptPath: string | null;
    try {
      transcriptPath = findSessionFilePath({
        factoryHome: getFactoryHome(),
        factoryDirName: getFactoryDirName(),
        sessionId: sanitizedSessionId,
      });
    } catch (error) {
      logWarn(
        '[Daemon] Failed to check project directories for session (settings lookup)',
        {
          sessionId: sanitizedSessionId,
          cause: error,
        }
      );
      return null;
    }
    if (!transcriptPath) {
      return null;
    }

    return (
      sessionFilePathsForProjectKey({
        sessionsDir,
        projectKey: sessionProjectKey(sessionsDir, transcriptPath),
        sessionId: sanitizedSessionId,
      })?.settingsPath ?? null
    );
  }

  /**
   * Why the daemon's session cloud sync would keep this session's record on
   * this machine, or `undefined` when it would carry it. The tags come from
   * the settings file beside the transcript; a session with no file yet, or
   * an unreadable one, reads as untagged. The archive mirror asks here right
   * before it writes, so the setting is read from disk now, as the
   * transcript sync reads it.
   */
  static async resolveSessionCloudSyncIneligibility(
    sessionId: string
  ): Promise<CloudSessionSyncIneligibility | undefined> {
    return await resolveCloudSessionSyncIneligibility(
      DroidRequestHandler.readCurrentSessionSettings(sessionId)?.tags,
      { fresh: true }
    );
  }

  /**
   * The same question for the session's contents, asked as the process
   * running the session asks it: a Missions 2.0 agent follows its
   * orchestrator's Cloud Sync, recorded on its tag, and off wins; then the
   * daemon-wide and organization setting, then the session's own
   * directory's, read from the transcript's saved cwd (a saved `~` expanded
   * first), and the runtime settings overlay its worker was spawned with,
   * taken from the hosted session's state when the daemon has it. Attention
   * events carry a prompt's text, so they follow this rule; the archive
   * mirror, which moves no contents, keeps
   * {@link resolveSessionCloudSyncIneligibility}, so an existing record of
   * such a session is still archived and restored.
   */
  static async resolveSessionContentsCloudSyncIneligibility(
    sessionId: string,
    state?: Pick<
      DaemonSessionState,
      'runtimeSettingsPath' | 'runtimeSettingsSource' | 'runtimeSettingsSha256'
    >
  ): Promise<CloudSessionSyncIneligibility | undefined> {
    const tags =
      DroidRequestHandler.readCurrentSessionSettings(sessionId)?.tags;
    if (getMissionV2CloudSync(tags) === false) {
      return CloudSessionSyncIneligibility.SessionExcluded;
    }
    const cwd = await DroidRequestHandler.readSessionCwdFromDisk(sessionId);
    return await resolveCloudSessionSyncIneligibility(tags, {
      cwd: cwd === undefined ? undefined : expandTilde(cwd),
      runtimeSettings: DroidRequestHandler.sessionRuntimeSettingsOf(state),
    });
  }

  /**
   * The overlay a hosted session's worker reads, with the authority it was
   * approved under when the daemon minted one, so the daemon verifies the
   * same bytes the worker does.
   */
  private static sessionRuntimeSettingsOf(
    state:
      | Pick<
          DaemonSessionState,
          | 'runtimeSettingsPath'
          | 'runtimeSettingsSource'
          | 'runtimeSettingsSha256'
        >
      | undefined
  ): SessionRuntimeSettings | undefined {
    if (!state?.runtimeSettingsPath) return undefined;
    return {
      path: state.runtimeSettingsPath,
      authority:
        state.runtimeSettingsSource && state.runtimeSettingsSha256
          ? {
              source: state.runtimeSettingsSource,
              sha256: state.runtimeSettingsSha256,
            }
          : undefined,
    };
  }

  /**
   * Reads session settings from the settings file.
   * Returns null if file doesn't exist or is invalid.
   */
  private static readSessionSettings(
    settingsPath: string
  ): SessionSettings | null {
    try {
      if (fs.existsSync(settingsPath)) {
        const content = fs.readFileSync(settingsPath, 'utf-8');
        return SessionSettingsSchema.parse(JSON.parse(content));
      }
    } catch (error) {
      logWarn('[Daemon] Failed to read session settings', {
        path: settingsPath,
        cause: error,
      });
    }
    return null;
  }

  private static mutateSessionSettings(
    settingsPath: string,
    mutator: (settings: SessionSettings) => SessionSettings
  ): SessionSettings {
    // Validate path stays within factory home (defense in depth for CWE-23)
    const sessionsDir = path.join(
      getFactoryHome(),
      getFactoryDirName(),
      'sessions'
    );
    if (!path.resolve(settingsPath).startsWith(path.resolve(sessionsDir))) {
      throw new MetaError(
        'Invalid settings path - outside sessions directory',
        {
          value: { settingsPath },
        }
      );
    }
    const { settings, mtimeMs } = mutateSessionSettingsAtomicSync(
      settingsPath,
      mutator,
      { replaceDamaged: true }
    );
    // The index's freshness is the writer's job, and pickers that list from it
    // would otherwise keep showing an archived session until the next refresh.
    // A write whose version could not be read is left to that refresh.
    if (mtimeMs !== undefined) {
      noteSessionIndexSettingsMutation({
        sessionId: path.basename(settingsPath, '.settings.json'),
        settings,
        settingsMtimeMs: mtimeMs,
      });
    }
    return settings;
  }

  /**
   * Marks a session archived in its settings file and mirrors the flag into
   * the in-memory registry so a follow-up listOpenedSessions can drop the
   * session even if the on-disk settings file isn't read (e.g. fast-path call
   * before the read completes, or an unexpected fs error swallowed by
   * readSessionSettings).
   */
  private async archiveSession(sessionId: string): Promise<string> {
    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    if (!settingsPath) {
      throw new MetaError('Session not found', { sessionId });
    }

    const archivedAt = new Date().toISOString();
    DroidRequestHandler.mutateSessionSettings(
      settingsPath,
      (existingSettings) => ({
        ...existingSettings,
        archivedAt,
      })
    );
    // An archived session takes no new messages, including goal
    // continuations. Not awaited: a worker that keeps the one it holds, or
    // is slow to answer, runs it, and the archive is done all the same.
    void this.sessionGoals.end(sessionId);
    // Its loads and messages are refused from here on, so the session starts
    // no worker its restrictions could apply to.
    this.droidRegistry.endSessionLifetime(sessionId);
    await sessionIndexCache.invalidate(sessionId);
    this.droidRegistry.setSessionArchivedAt(sessionId, archivedAt);
    await this.forwardedSessionClients.forget(sessionId);
    this.attentionProducer?.noteSessionArchived(sessionId);
    // Not awaited: the settings file is what every client lists from, so the
    // archive is done here, and a slow or stalled backend must not hold up
    // the archive response or a worktree teardown archiving its sessions one
    // by one. The per-session queue still delivers archive and restore to
    // the backend in the order they happened.
    void this.syncArchiveToBackend(sessionId).catch((error: unknown) =>
      logWarn('[Daemon] Cloud archive sync failed', {
        sessionId,
        errorName: getErrorName(error),
      })
    );
    this.droidRegistry.broadcastSessionArchiveStateChanged({
      sessionId,
      archivedAt,
    });

    return archivedAt;
  }

  /**
   * Archives the session's cloud record, retrying in the background while the
   * record does not exist yet: the process that created the session posts the
   * record without waiting, so an archive right after creation can reach the
   * backend first, and the record would then be created unarchived. An
   * attempt that reaches the front of the queue after a restore sends
   * nothing, because the restore's own sync leaves the record unarchived.
   */
  private async syncArchiveToBackend(
    sessionId: string,
    attempt = 0
  ): Promise<void> {
    const outcome = await DroidRequestHandler.enqueueSessionOperation(
      this.cloudSessionSyncs,
      sessionId,
      async () =>
        DroidRequestHandler.isSessionArchived(sessionId)
          ? await this.syncSessionToBackend({ sessionId, endpoint: 'archive' })
          : CloudSessionSyncOutcome.NotApplicable
    );
    if (
      outcome !== CloudSessionSyncOutcome.RecordMissing ||
      attempt >= CLOUD_SYNC_RETRY_MAX_ATTEMPTS
    ) {
      return;
    }
    setTimeout(
      () => {
        void this.syncArchiveToBackend(sessionId, attempt + 1);
      },
      CLOUD_SYNC_RETRY_BASE_DELAY_MS * 2 ** attempt
    ).unref();
  }

  /**
   * Restores the session's cloud record, then re-raises the session's pending
   * inbox requests. The backend drops attention traffic for a session whose
   * record is still archived, so the re-raise waits for the restore write to
   * be accepted and is skipped while it keeps failing; a transient failure
   * is retried in the background. A record the backend does not have, or a
   * session with no cloud record at all, gates nothing, so those re-raise at
   * once. An attempt that reaches the front of the queue after the session
   * was archived again sends nothing, like the archive path's retries.
   * Only an actual archive → open transition re-raises the session's pending
   * requests: clients also unarchive-before-load a session that is already
   * open, and that must not re-flag items the recipient has read or archived.
   */
  private async syncUnarchiveToBackend(
    sessionId: string,
    recoveredSettings: SessionSettings | undefined,
    wasArchived: boolean,
    attempt = 0
  ): Promise<void> {
    const outcome = await DroidRequestHandler.enqueueSessionOperation(
      this.cloudSessionSyncs,
      sessionId,
      async () => {
        if (DroidRequestHandler.isSessionArchived(sessionId)) {
          return CloudSessionSyncOutcome.NotApplicable;
        }
        const restore = await this.syncSessionToBackend({
          sessionId,
          endpoint: 'unarchive',
        });
        if (
          restore === CloudSessionSyncOutcome.Failed ||
          restore === CloudSessionSyncOutcome.Rejected
        ) {
          return restore;
        }
        if (wasArchived) {
          this.attentionProducer?.noteSessionUnarchived(sessionId);
        }
        if (recoveredSettings) {
          await this.syncSessionToBackend({
            sessionId,
            endpoint: 'update-settings',
            body: {
              sessionSettings: getCloudSessionSettings(recoveredSettings),
            },
          });
        }
        return restore;
      }
    );
    if (outcome !== CloudSessionSyncOutcome.Failed) return;
    if (attempt >= CLOUD_SYNC_RETRY_MAX_ATTEMPTS) {
      logWarn('[Daemon] Gave up restoring the session cloud record', {
        sessionId,
        attempt,
      });
      return;
    }
    setTimeout(
      () => {
        // The session has been usable locally since the restore, so a retry
        // sends the settings as they are now; the snapshot taken at restore
        // time would overwrite anything the user changed since.
        void this.syncUnarchiveToBackend(
          sessionId,
          recoveredSettings &&
            (DroidRequestHandler.readCurrentSessionSettings(sessionId) ??
              recoveredSettings),
          wasArchived,
          attempt + 1
        );
      },
      CLOUD_SYNC_RETRY_BASE_DELAY_MS * 2 ** attempt
    ).unref();
  }

  private static readCurrentSessionSettings(
    sessionId: string
  ): SessionSettings | undefined {
    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    return settingsPath
      ? (DroidRequestHandler.readSessionSettings(settingsPath) ?? undefined)
      : undefined;
  }

  /**
   * Admits a request for `sessionId` after the one before it, once `check`
   * settles. A request waits at most SESSION_ADMISSION_WAIT_MS for the one
   * before it; then that request's check, if still pending, is abandoned and
   * the request fails. A check that never settles therefore holds no later
   * request, a Stop included, for longer, while a slow check with nothing
   * behind it, such as an unanswered keychain prompt, still completes.
   * A request that waited runs `recheck` once its turn comes: its own check
   * ran on arrival and may predate the transcript that names the session's
   * organization. Rechecking here rather than in the handler keeps requests
   * in arrival order, which handlers rely on.
   * `access` is the request's own outcome, abandonment included; `failed`
   * resolves when the request is admitted.
   */
  private admitSessionRequest(
    sessionId: string,
    check: Promise<void>,
    recheck: () => Promise<void>
  ): { access: Promise<void>; failed: Promise<boolean> } {
    const abandonment = Promise.withResolvers<never>();
    const previous = this.sessionAdmissions.get(sessionId);
    const turn =
      previous === undefined
        ? Promise.resolve()
        : withTimeout(previous.admitted, SESSION_ADMISSION_WAIT_MS).catch(
            () => {
              previous.abandon();
              return previous.admitted;
            }
          );
    // Abandonment cuts short the arrival check, which may wait on a remote
    // lookup, and the recheck, which reuses the visibility that check
    // resolved but may read the transcript.
    const access = Promise.race([check, abandonment.promise]).then(async () => {
      if (previous !== undefined) {
        await turn;
        await Promise.race([recheck(), abandonment.promise]);
      }
    });
    // Settled at once, not after the wait, so a denial that lands while the
    // request waits behind an earlier one is never an unhandled rejection.
    const outcome = access.then(
      () => false,
      () => true
    );
    const failed = turn.then(() => outcome);
    const admission = {
      admitted: failed.then(() => undefined),
      abandon: () =>
        abandonment.reject(
          new MetaError('Session access check took too long', { sessionId })
        ),
    };
    this.sessionAdmissions.set(sessionId, admission);
    void admission.admitted.then(() => {
      if (this.sessionAdmissions.get(sessionId) === admission) {
        this.sessionAdmissions.delete(sessionId);
      }
    });
    return { access, failed };
  }

  /**
   * Runs each session's operations in arrival order, without letting a failed
   * operation block later ones.
   */
  private static enqueueSessionOperation<T>(
    operations: Map<string, Promise<void>>,
    sessionId: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const previous = operations.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    operations.set(sessionId, tail);
    void tail.then(() => {
      if (operations.get(sessionId) === tail) {
        operations.delete(sessionId);
      }
    });
    return result;
  }

  /**
   * Mirrors daemon-owned archive, title and recovered-settings changes to the
   * session's cloud record, the way the CLI does through `CloudSyncService`.
   * Never throws: the outcome says how the write ended. Consent is read at
   * every attempt, so a queued or retried write honours a refusal saved after
   * it was scheduled. With `scope`, the write is sent only while the daemon's
   * credentials still name it, and the scope chooses the session routes.
   *
   * Without this, the cloud record can restore stale archive or worktree state
   * when the client merges local and backend session lists.
   */
  private async syncSessionToBackend({
    sessionId,
    endpoint,
    body,
    scope,
  }: {
    sessionId: string;
    endpoint: 'archive' | 'unarchive' | 'update-settings' | 'update-title';
    body?: unknown;
    scope?: CredentialScope;
  }): Promise<CloudSessionSyncOutcome> {
    // Airgap forbids egress, and its synthetic auth token would pass the
    // checks below.
    if (this.runtimeAuthConfig.airgapEnabled) {
      return CloudSessionSyncOutcome.NotApplicable;
    }
    // Session data is about to leave the machine: read what the transcript
    // sync would read, not a remembered answer.
    const ineligibility =
      await DroidRequestHandler.resolveSessionCloudSyncIneligibility(sessionId);
    if (ineligibility === CloudSessionSyncIneligibility.CloudSyncDisabled) {
      logInfo('[Daemon] Session cloud sync disabled', {
        sessionId,
        operation: endpoint,
        reason: ineligibility,
      });
    }
    if (ineligibility !== undefined) {
      return CloudSessionSyncOutcome.NotApplicable;
    }
    try {
      if (!scope && !(await getAuthToken(this.runtimeAuthConfig))) {
        logWarn('[Daemon] Session cloud sync missing auth token', {
          sessionId,
          operation: endpoint,
          reason: 'missing_auth_token',
        });
        return CloudSessionSyncOutcome.NotApplicable;
      }
      const apiClient = getApiClient();
      if (!apiClient) {
        logWarn('[Daemon] Session cloud sync missing API client', {
          sessionId,
          operation: endpoint,
          reason: 'api_client_not_initialized',
        });
        return CloudSessionSyncOutcome.NotApplicable;
      }

      // An organization with a direct Prem host keeps its session records on
      // Prem, under the cloud-sync routes, as the CLI's CloudSyncService does.
      const onPrem = Boolean(
        scope
          ? scope.premBaseHost
          : await getPremBaseHost(this.runtimeAuthConfig)
      );
      const sessionsPath = onPrem
        ? '/api/apps/cloud-sync/sessions'
        : '/api/sessions';
      await apiClient.request(
        `${sessionsPath}/${encodeURIComponent(sessionId)}/${endpoint}`,
        {
          method: 'POST',
          body,
          target: onPrem ? BackendTargetType.Prem : BackendTargetType.Global,
          scope,
        }
      );
      return CloudSessionSyncOutcome.Synced;
    } catch (error) {
      const statusCode = getApiErrorStatusCode(error);
      logWarn('[Daemon] Failed to sync session state', {
        sessionId,
        operation: endpoint,
        statusCode,
        cause: error,
      });
      // A 404 that is not a missing record: the record holds only sync-off
      // metadata, which a content write cannot replace on any attempt.
      if (
        getApiErrorCode(error) === CloudSyncBatchErrorCode.MetadataOnlySession
      ) {
        return CloudSessionSyncOutcome.Rejected;
      }
      if (
        statusCode !== undefined &&
        MISSING_CLOUD_SESSION_STATUS_CODES.has(statusCode)
      ) {
        return CloudSessionSyncOutcome.RecordMissing;
      }
      return isRetryableStatus(statusCode)
        ? CloudSessionSyncOutcome.Failed
        : CloudSessionSyncOutcome.Rejected;
    }
  }

  /**
   * Answers a valid session id this machine has no transcript for with
   * ENTITY_NOT_FOUND. Clients archive and restore on the owning machine first
   * and fall back to the backend record alone on this code, so it must mean a
   * confirmed miss: findSessionFilePath throws when it cannot read the
   * sessions directory, where getSessionSettingsPath would return null. An
   * unsafe id stays an error.
   */
  private static assertSessionOnThisMachine(sessionId: string): void {
    if (
      DroidRequestHandler.validateSessionId(sessionId) &&
      !findSessionFilePath({
        factoryHome: getFactoryHome(),
        factoryDirName: getFactoryDirName(),
        sessionId,
      })
    ) {
      throw new MetaError('Session not found', {
        code: JsonRpcErrorCode.ENTITY_NOT_FOUND,
        sessionId,
      });
    }
  }

  private assertSessionIdle(sessionId: string): void {
    const workingState =
      this.droidRegistry.getSessionState(sessionId)?.workingState;
    if (workingState !== undefined && workingState !== DroidWorkingState.Idle) {
      throw new MetaError('Session is still working', {
        code: JsonRpcErrorCode.CONFLICT,
        sessionId,
        value: workingState,
      });
    }
  }

  /**
   * The background work the session's worker counts for it now. Undefined
   * when no worker can say: none is registered, it predates the request, it
   * could not count or did not answer in time, or another worker took the
   * session over while this one counted.
   */
  private async readBackgroundWork(
    sessionId: string
  ): Promise<number | undefined> {
    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) return undefined;
    try {
      const backgroundWork = await client.readBackgroundWork(sessionId);
      return this.droidRegistry.getDroidClient(sessionId) === client
        ? backgroundWork
        : undefined;
    } catch (error) {
      logWarn('[Daemon] Archive could not read the session background work', {
        sessionId,
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Archives a session by setting archivedAt in its settings file. Without
   * `force` it refuses a session that is not idle, and an idle one whose
   * worker still counts background work for it. It always refuses the
   * user's top-level session: Prem refuses to archive it too, so archiving
   * it here would leave a session Prem keeps returning and this daemon
   * refuses to load.
   */
  private async handleArchiveSession(
    context: IAuthedDaemonConnection,
    request: DaemonArchiveSessionRequest
  ): Promise<DaemonArchiveSessionResult> {
    const { sessionId, force } = request.params;
    const startedAt = Date.now();

    logInfo('[Daemon] ArchiveSession received', { sessionId });

    const tags = this.getSessionTags(sessionId);
    if (
      getMissionV2SessionKind(tags) === MissionV2SessionKind.TopLevel ||
      hasTopLevelMissionV2Marker(tags)
    ) {
      throw new MetaError("The Personal Partner session can't be archived", {
        code: JsonRpcErrorCode.CONFLICT,
        sessionId,
      });
    }

    if (force !== true) {
      this.assertSessionIdle(sessionId);
      const backgroundWork = await this.readBackgroundWork(sessionId);
      // A turn can have started while the worker counted.
      this.assertSessionIdle(sessionId);
      if (backgroundWork !== undefined && backgroundWork > 0) {
        throw new MetaError('Session still has background work', {
          code: JsonRpcErrorCode.CONFLICT,
          sessionId,
          reason: DaemonArchiveRefusalReason.BackgroundWork,
        });
      }
    }

    // Checked here rather than in archiveSession, which worktree cleanup
    // shares and which must not answer with this code for it.
    DroidRequestHandler.assertSessionOnThisMachine(sessionId);

    const archivedAt = await this.archiveSession(sessionId);

    // A completed ephemeral checkout can be removed as soon as its last
    // session is archived. Run in the background because setup-profile cleanup
    // can take minutes and the client is waiting on this response.
    void this.worktrees
      .cleanupAfterSessionArchive(context, sessionId)
      .catch((error: unknown) =>
        logWarn('[Daemon] Worktree archived-session cleanup failed', {
          sessionId,
          errorName: getErrorName(error),
        })
      );
    // Daemon (factory-deviations row 235): a workstream agent's clean clone
    // goes with its session.
    void removeCleanClone(sessionId).catch((error: unknown) =>
      logWarn('[Daemon] Clean clone cleanup failed', {
        sessionId,
        errorName: getErrorName(error),
      })
    );

    logInfo('[Daemon] Session archived', {
      sessionId,
      timestamp: archivedAt,
      durationMs: Date.now() - startedAt,
    });

    return { success: true, archivedAt };
  }

  /**
   * Unarchives a session by removing archivedAt from its settings file.
   * `arrivedAt` is when the request reached the daemon (ms).
   */
  private async handleUnarchiveSession(
    request: DaemonUnarchiveSessionRequest,
    arrivedAt: number
  ): Promise<DaemonUnarchiveSessionResult> {
    const { sessionId } = request.params;

    logInfo('[Daemon] UnarchiveSession received', { sessionId });

    DroidRequestHandler.assertSessionOnThisMachine(sessionId);
    const settingsPath = DroidRequestHandler.getSessionSettingsPath(sessionId);
    if (!settingsPath) {
      throw new MetaError('Session not found', { sessionId });
    }

    // A load that started before the session was archived can still be
    // constructing a child from the old transcript. Let it finish while the
    // archived flag continues to reject new loads, then recovery can remove
    // that child before making the session available again.
    const pendingLoad = this.sessionLoads.pendingLoad(sessionId);
    if (pendingLoad) {
      try {
        await pendingLoad;
      } catch (error) {
        // A failed load has already cleaned up its child and transport.
        logWarn('[Daemon] Pending load failed before session unarchive', {
          sessionId,
          cause: error,
        });
      }
    }

    // A worker that agrees to unload refuses every request until it has
    // closed, so a session restored while it closes has its next prompt and
    // load refused. The restore therefore waits for the answer, until
    // SESSION_ADMISSION_WAIT_MS after the request arrived, whatever it spent
    // queued behind another archive or restore. Past that it is applied with
    // the ask still out.
    const unloadAsk = this.droidRegistry.getSessionState(sessionId)?.unloadAsk;
    const remainingMs = arrivedAt + SESSION_ADMISSION_WAIT_MS - Date.now();
    if (unloadAsk && remainingMs > 0) {
      await withTimeout(unloadAsk, remainingMs).catch(() => undefined);
    }

    await unarchiveSessionWithRecovery({
      sessionId,
      settingsPath,
      deps: {
        mutateSessionSettings: (settingsFilePath, mutator) =>
          DroidRequestHandler.mutateSessionSettings(settingsFilePath, mutator),
        readSessionSettings: (settingsFilePath) =>
          DroidRequestHandler.readSessionSettings(settingsFilePath),
        registry: this.droidRegistry,
        syncUnarchivedSessionToBackend: (
          syncSessionId,
          settings,
          wasArchived
        ) => this.syncUnarchiveToBackend(syncSessionId, settings, wasArchived),
      },
    });

    logInfo('[Daemon] Session unarchived', { sessionId });

    return { success: true };
  }

  /**
   * Persist a manual session title to the session's .jsonl first line,
   * broadcast a title-updated notification, and start mirroring the title to
   * the session's cloud record. Rejects when the title is blank or cannot be
   * written; otherwise resolves with the saved, sanitized title once the
   * session caches have re-read the file.
   */
  private async applyManualSessionTitle(
    sessionId: string,
    title: string,
    requestId?: string
  ): Promise<string> {
    const sanitizedTitle = sanitizeManualSessionTitle(title);
    if (sanitizedTitle === undefined) {
      throw new MetaError('Session title is blank', {
        sessionId,
        code: JsonRpcErrorCode.INVALID_PARAMS,
      });
    }
    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });
    if (!sessionPath) {
      throw new MetaError('Session file not found', { sessionId });
    }

    const rewritten = await rewriteSessionSummaryLineAsync(
      sessionPath,
      (summary) => {
        summary.title = sanitizedTitle;
        summary.isSessionTitleManuallySet = true;
        summary.sessionTitleUpdatedAt = Date.now();
        return summary;
      },
      {
        afterWrite: (_summary, stats) => {
          if (stats) fs.utimesSync(sessionPath, stats.atime, stats.mtime);
        },
      }
    );
    if (!rewritten) {
      throw new MetaError('Invalid session file: missing session summary');
    }
    const invalidated = sessionIndexCache.invalidate(sessionId);
    // Not awaited, like the archive sync: the transcript is what every client
    // on this machine lists from, so the rename is done here.
    void this.syncManualTitleToBackend(sessionId, sanitizedTitle).catch(
      (error: unknown) =>
        logWarn('[Daemon] Cloud title sync failed', {
          sessionId,
          errorName: getErrorName(error),
        })
    );

    try {
      this.broadcastSessionNotification(sessionId, {
        type: SessionNotificationType.SESSION_TITLE_UPDATED,
        ...(requestId !== undefined ? { requestId } : {}),
        title: sanitizedTitle,
        updateType: SessionTitleUpdateType.ManualRename,
      });
    } catch (err) {
      logWarn('[Daemon] Failed to broadcast session title notification', {
        sessionId,
        cause: err,
      });
    }

    await invalidated;
    return sanitizedTitle;
  }

  /**
   * Mirrors a manual title to the session's cloud record, so other clients
   * show it whichever client renamed the session. Retries only a record that
   * does not exist yet: a title stamped right after the session was created
   * can reach the backend before the creating process posts the record. Any
   * other failure drops the write, because the write carries only the title
   * and the backend applies each one as it arrives: a later retry would
   * replace a newer title another client wrote meanwhile. The missing-record
   * retry has the same exposure for one backoff interval after the record is
   * created, which the backend cannot fence yet. A retry sends nothing once
   * the session's title has changed again, because that change queued its
   * own write. The scope is read when the rename is queued, and every
   * attempt is sent only under it.
   */
  private async syncManualTitleToBackend(
    sessionId: string,
    title: string,
    scope = this.readTitleSyncScope(sessionId),
    attempt = 0
  ): Promise<void> {
    const outcome = await DroidRequestHandler.enqueueSessionOperation(
      this.cloudSessionSyncs,
      sessionId,
      async () => {
        const authorized = await scope;
        if (
          !authorized ||
          (attempt > 0 &&
            (await DroidRequestHandler.readSessionTitle(sessionId)) !== title)
        ) {
          return CloudSessionSyncOutcome.NotApplicable;
        }
        // The title follows the consent of the process that runs the session:
        // a Missions 2.0 agent its orchestrator's Cloud Sync, and every
        // session its own tags and directory's.
        const tags =
          DroidRequestHandler.readCurrentSessionSettings(sessionId)?.tags;
        const ineligibility =
          getMissionV2CloudSync(tags) === false
            ? CloudSessionSyncIneligibility.SessionExcluded
            : await resolveCloudSessionSyncIneligibility(tags, {
                cwd: await this.resolveSessionFolderWithoutLoading(sessionId),
                fresh: true,
              });
        if (ineligibility !== undefined) {
          logInfo('[Daemon] Session title cloud sync disabled', {
            sessionId,
            operation: 'update-title',
            reason: ineligibility,
          });
          return CloudSessionSyncOutcome.NotApplicable;
        }
        return await this.syncSessionToBackend({
          sessionId,
          endpoint: 'update-title',
          body: {
            title,
            isManuallySet: true,
          } satisfies CloudSyncUpdateTitleRequest,
          scope: authorized,
        });
      }
    );
    if (
      outcome !== CloudSessionSyncOutcome.RecordMissing ||
      attempt >= CLOUD_SYNC_RETRY_MAX_ATTEMPTS
    ) {
      return;
    }
    setTimeout(
      () => {
        void this.syncManualTitleToBackend(
          sessionId,
          title,
          scope,
          attempt + 1
        );
      },
      CLOUD_SYNC_RETRY_BASE_DELAY_MS * 2 ** attempt
    ).unref();
  }

  /**
   * The scope a manual title may be published under: the daemon's, when the
   * session belongs to its organization. A transcript that records no
   * organization, as one created under an API key alone does, belongs to the
   * signed-in one, as it does for the CLI that created the session's cloud
   * record under those credentials. A session whose transcript cannot be
   * read is not published. Never rejects, because it is read when the rename
   * is queued but awaited only when the queue reaches it.
   */
  private async readTitleSyncScope(
    sessionId: string
  ): Promise<CredentialScope | undefined> {
    try {
      const scope = getCredentialScope(
        await getFreshCredentialSnapshot(this.runtimeAuthConfig)
      );
      const sessionPath = findSessionFilePath({
        factoryHome: getFactoryHome(),
        factoryDirName: getFactoryDirName(),
        sessionId,
      });
      return scope &&
        sessionPath &&
        isSessionVisibleForActiveOrg({
          sessionOrganizationId:
            await readValidatedSessionOrganizationId(sessionPath),
          activeOrganizationId: scope.organizationId,
        })
        ? scope
        : undefined;
    } catch (error) {
      logWarn('[Daemon] Failed to read the cloud title sync scope', {
        sessionId,
        cause: error,
      });
      return undefined;
    }
  }

  /** The title in the session's transcript summary, if it can be read. */
  private static async readSessionTitle(
    sessionId: string
  ): Promise<string | undefined> {
    try {
      const sessionPath = findSessionFilePath({
        factoryHome: getFactoryHome(),
        factoryDirName: getFactoryDirName(),
        sessionId,
      });
      return sessionPath
        ? (await readValidatedSessionSummary(sessionPath)).title
        : undefined;
    } catch (error) {
      logWarn('[Daemon] Failed to read the session title', {
        sessionId,
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Give a worktree session's derived branch a name from the session's title,
   * and tell every client the branch it was showing has been renamed, and the
   * agent the branch it was told about at launch.
   *
   * Runs off the title notification rather than blocking it: the notification is
   * what makes the new title appear, and a git call has no business delaying it.
   */
  private async renameWorktreeBranchForTitle(
    sessionId: string,
    title: string
  ): Promise<void> {
    try {
      const renamed = await this.worktrees.renameGeneratedBranchForTitle({
        sessionId,
        title,
      });
      if (!renamed) {
        return;
      }
      this.worktreeBranches.report({
        checkoutPath: renamed.checkoutPath,
        branch: renamed.branch,
      });
      // The agent was told the branch name at launch and has no other way to
      // learn the daemon moved it. Only this session's agent is told: the
      // rename is limited to a branch nothing else has taken up yet.
      const client = this.droidRegistry.getDroidClient(sessionId);
      if (client) {
        await DroidRequestHandler.sendAgentNotice(
          client,
          DroidRequestHandler.worktreeBranchRenameNotice(renamed),
          { type: 'worktree_branch_rename', sessionId }
        );
      }
    } catch (err) {
      logWarn('[Daemon] Failed to rename a worktree session branch', {
        sessionId,
        errorName: getErrorName(err),
      });
    }
  }

  /**
   * Renames a session by updating title in its .jsonl first line.
   */
  private async handleRenameSession(
    context: IAuthedDaemonConnection,
    request: DaemonRenameSessionRequest
  ): Promise<DaemonRenameSessionResult> {
    const { sessionId, title, announce } = request.params;

    logInfo('[Daemon] RenameSession received', { sessionId });

    // Awaited so a client that lists sessions on the reply sees the new title.
    const sanitizedTitle = await this.applyManualSessionTitle(
      sessionId,
      title,
      request.id
    );

    const person = getConnectionPerson(context, sessionId);
    if (person && (announce === true || getSharedSessionScope(context.user))) {
      // Not awaited: the title is already saved and broadcast, so a slow worker
      // append must not delay or time out the rename reply.
      void this.announceSessionRename(sessionId, sanitizedTitle, person);
    }

    logInfo('[Daemon] Session renamed', { sessionId });

    return { success: true };
  }

  // Best-effort, like sendAgentNotice: a rename still succeeds if the message fails.
  private async announceSessionRename(
    sessionId: string,
    title: string,
    person: Pick<MessageAuthor, 'userId' | 'name'>
  ): Promise<void> {
    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) {
      logInfo('[Daemon] Rename message skipped, no worker', { sessionId });
      return;
    }
    try {
      await client.appendMessages(
        {
          messages: [
            DroidRequestHandler.buildSessionRenameMessage(title, person),
          ],
        },
        crypto.randomUUID()
      );
    } catch (error) {
      logWarn('[Daemon] Could not add the rename message', {
        sessionId,
        errorName: getErrorName(error),
      });
    }
  }

  private static buildSessionRenameMessage(
    title: string,
    person: Pick<MessageAuthor, 'userId' | 'name'>
  ): AppendMessagesParams['messages'][number] {
    const actor = formatMessageAuthorName(person) ?? 'Someone';
    const createdAt = Date.now();
    return {
      id: crypto.randomUUID(),
      role: MessageRole.User,
      visibility: MessageVisibility.UserOnly,
      author: person,
      sessionRename: { title },
      content: [
        {
          type: MessageContentBlockType.Text,
          text: `${actor} renamed this session to "${title}"`,
        },
      ],
      createdAt,
      updatedAt: createdAt,
    };
  }

  /**
   * The organizations this connection may see local sessions for. Resolved
   * once per request so a listing does not re-read settings per session.
   */
  private async resolveOrgVisibility(
    context: IAuthedDaemonConnection
  ): Promise<ActiveOrgVisibility> {
    if (this.runtimeAuthConfig.airgapEnabled) {
      return { activeOrganizationId: context.user.orgId, airgapEnabled: true };
    }
    if (getCustomerPremOrigin(this.runtimeAuthConfig)) {
      const visibility = await resolveActiveOrgVisibility(
        this.runtimeAuthConfig
      );
      return { ...visibility, activeOrganizationId: context.user.orgId };
    }
    return {
      activeOrganizationId: context.user.orgId,
      additionalOrganizationIds: await getSessionVisibleOrganizationIds(),
      airgapEnabled: false,
    };
  }

  private static isOrganizationIdAccessible(
    orgVisibility: ActiveOrgVisibility,
    organizationId: string | undefined
  ): boolean {
    return isSessionVisibleForActiveOrg({
      sessionOrganizationId: organizationId,
      activeOrganizationId: orgVisibility.activeOrganizationId,
      additionalOrganizationIds: orgVisibility.additionalOrganizationIds,
      airgapEnabled: orgVisibility.airgapEnabled,
    });
  }

  private static isSessionAccessibleForOrganization(
    orgVisibility: ActiveOrgVisibility,
    sessionId: string
  ): boolean {
    if (orgVisibility.airgapEnabled) {
      return true;
    }
    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });
    if (!sessionPath) {
      return DroidRequestHandler.isOrganizationIdAccessible(
        orgVisibility,
        undefined
      );
    }
    try {
      // Read synchronously: on the file system's worker threads the read can
      // queue behind an exit's other file work, and a Stop that waits here
      // reaches its turn only after the exit has closed the daemon.
      const organizationId =
        readValidatedSessionOrganizationIdSync(sessionPath);
      return DroidRequestHandler.isOrganizationIdAccessible(
        orgVisibility,
        organizationId
      );
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return DroidRequestHandler.isOrganizationIdAccessible(
          orgVisibility,
          undefined
        );
      }
      logWarn('[Daemon] Failed to validate session organization', {
        sessionId,
        errorName: getErrorName(error),
      });
      return false;
    }
  }

  /**
   * Whether a history read of this id would answer now. History is admitted
   * by {@link isSessionAccessibleForOrganization} and then refuses a
   * transcript {@link openHistoryTranscript} reads as missing or cannot open;
   * the access check passes an id with no transcript, and every id on an
   * air-gapped daemon. The transcript is checked first, so the access check
   * reads the organization of a file that exists: checked after it, a
   * transcript appearing where the access check found none would be admitted
   * as belonging to no organization.
   */
  private static async isSessionHistoryReadable(
    orgVisibility: ActiveOrgVisibility,
    sessionId: string
  ): Promise<boolean> {
    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });
    if (!sessionPath) {
      return false;
    }
    try {
      const handle = await openHistoryTranscript(sessionId, sessionPath);
      if (handle === undefined) {
        return false;
      }
      await handle.close();
    } catch (error) {
      logWarn('[Daemon] Failed to read session transcript', {
        sessionId,
        errorName: getErrorName(error),
      });
      return false;
    }
    return DroidRequestHandler.isSessionAccessibleForOrganization(
      orgVisibility,
      sessionId
    );
  }

  /**
   * A member may initialize the session its grant names (admission refuses
   * any other) only with a `create` grant, and only while no session with
   * that id exists on this machine: the reserved id must never become a way
   * to take over an existing transcript. A concurrent retry by the same
   * member joins the pending attempt instead.
   */
  private assertSharedSessionInitializeAllowed(
    scope: DaemonSharedSessionScope
  ): void {
    if (scope.mode !== SharedSessionGrantMode.Create) {
      throw new SessionNotFoundError(scope.sessionId);
    }
    if (this.sessionLoads.pendingInitialize(scope.sessionId)) {
      return;
    }
    if (this.hasLocalSession(scope.sessionId)) {
      throw new SharedSessionAlreadyExistsError(scope.sessionId);
    }
  }

  /**
   * Whether a session with this id already exists on this machine, opened or
   * only on disk. A pending initialize is not counted: a shared-session
   * initialize joins it, while a history import must refuse it.
   */
  private hasLocalSession(sessionId: string): boolean {
    return (
      this.droidRegistry.getSessionState(sessionId) !== undefined ||
      findSessionFilePath({
        factoryHome: getFactoryHome(),
        factoryDirName: getFactoryDirName(),
        sessionId,
      }) !== null
    );
  }

  /**
   * Initialization may create a new transcript, so it performs its ownership
   * checks while resolving the requested session. Every other session-scoped
   * RPC is checked here before its handler can read or mutate session state.
   */
  private async assertRequestSessionsAccessible(
    context: IAuthedDaemonConnection,
    daemonRequest: DaemonRequest,
    topLevelSessionId: string | undefined,
    visibility: () => Promise<ActiveOrgVisibility>
  ): Promise<void> {
    if (
      daemonRequest.method === DaemonDroidMethod.INITIALIZE_SESSION ||
      // A release removes only this connection's own interest, and must work
      // for a session that became unreadable while it was observed.
      (daemonRequest.method === DaemonDroidMethod.OBSERVE_SESSION &&
        !daemonRequest.params.observe)
    ) {
      return;
    }
    // The access check passes an id with no transcript, which must reject
    // here rather than list nothing or read as "no worker".
    if (
      daemonRequest.method === DaemonDroidMethod.LIST_SUBAGENT_SESSION_IDS ||
      daemonRequest.method === DaemonDroidMethod.OBSERVE_SESSION
    ) {
      const { sessionId } = daemonRequest.params;
      if (
        !(await DroidRequestHandler.isSessionHistoryReadable(
          await visibility(),
          sessionId
        ))
      ) {
        throw new SessionNotFoundError(sessionId);
      }
      return;
    }
    const sessionIds = new Set<string>();
    if (topLevelSessionId !== undefined) {
      sessionIds.add(topLevelSessionId);
    }
    if (
      daemonRequest.method === DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES
    ) {
      for (const lookup of daemonRequest.params.lookups) {
        sessionIds.add(lookup.subject.sessionId);
      }
    }
    await Promise.all(
      Array.from(sessionIds, async (sessionId) =>
        this.assertSessionAccessibleForOrganization(
          context,
          sessionId,
          visibility
        )
      )
    );
  }

  private async assertSessionAccessibleForOrganization(
    context: IAuthedDaemonConnection,
    sessionId: string,
    visibility: () => Promise<ActiveOrgVisibility> = () =>
      this.resolveOrgVisibility(context)
  ): Promise<void> {
    if (
      !DroidRequestHandler.isSessionAccessibleForOrganization(
        await visibility(),
        sessionId
      )
    ) {
      throw new SessionNotFoundError(sessionId);
    }
  }

  /**
   * If a session's JSONL lives in sessions/btw/, move it (and its settings
   * file) to the proper project directory derived from the session's CWD.
   * Also deletes any stale project-dir copy that may have been created by
   * the parent CLI process before the btw-write fix.
   */
  private static async promoteBtwSessionIfNeeded(
    sessionId: string
  ): Promise<void> {
    const sessionsDir = path.join(
      getFactoryHome(),
      getFactoryDirName(),
      'sessions'
    );
    const btwDir = path.join(sessionsDir, 'btw');
    const btwJsonl = path.join(btwDir, `${sessionId}.jsonl`);
    const btwSettings = path.join(btwDir, `${sessionId}.settings.json`);

    if (!fs.existsSync(btwJsonl)) {
      return; // Not in btw dir, nothing to move
    }

    try {
      // The rewrite and the move share the append lock: a record appended in
      // between would otherwise be lost or left behind in the btw file.
      let projectDir: string | undefined;
      await rewriteSessionSummaryLineAsync(
        btwJsonl,
        (sessionStart) => {
          if (!sessionStart.cwd) return undefined;
          // Clear parent links so the promoted session appears as a top-level
          // entry in the sidebar after reload (not grouped as a subsession).
          delete sessionStart.callingSessionId;
          delete sessionStart.parent;
          return sessionStart;
        },
        {
          readStats: () => undefined,
          afterWrite: (sessionStart) => {
            // Derive project directory name: /Users/foo/bar → -Users-foo-bar
            const cwd = String(sessionStart.cwd).replace(/\/+$/, '');
            const dirName = `-${cwd.replace(/^\/+/, '').replace(/\/+/g, '-')}`;
            const destDir = path.join(sessionsDir, dirName);

            if (!fs.existsSync(destDir)) {
              fs.mkdirSync(destDir, { recursive: true });
            }

            const destJsonl = path.join(destDir, `${sessionId}.jsonl`);
            const destSettings = path.join(
              destDir,
              `${sessionId}.settings.json`
            );

            // Remove stale project-dir copy if it exists
            if (fs.existsSync(destJsonl)) {
              fs.unlinkSync(destJsonl);
            }
            if (fs.existsSync(destSettings)) {
              fs.unlinkSync(destSettings);
            }

            // Move JSONL
            fs.renameSync(btwJsonl, destJsonl);

            // Move settings file if it exists
            if (fs.existsSync(btwSettings)) {
              fs.renameSync(btwSettings, destSettings);
            }
            projectDir = destDir;
          },
        }
      );
      if (!projectDir) return;

      // The backup holds the pre-promotion settings, still tagged btw-fork,
      // and nothing reads a settings backup back, so it is dropped rather
      // than moved next to the promoted session.
      fs.rmSync(`${btwSettings}.bak`, { force: true });

      void sessionIndexCache.invalidate(sessionId);

      logInfo('[Daemon] Promoted btw session to project directory', {
        sessionId,
        value: JSON.stringify({ from: btwDir, to: projectDir }),
      });
    } catch (err) {
      logWarn('[Daemon] Failed to promote btw session', {
        sessionId,
        cause: err,
      });
    }
  }

  private async handleListSkills(
    context: IAuthedDaemonConnection,
    request: DaemonListSkillsRequest
  ): Promise<DaemonListSkillsResult> {
    logInfo('[Daemon] Droid ListSkills method called');

    const { sessionId, includeContent, skillName } = request.params;
    const client = await this.connectedTargetSessionClient(context, sessionId);
    const response = await client.listSkills({ includeContent, skillName });

    if (response.error) {
      throw new MetaError('Failed to list skills', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return DaemonListSkillsResultSchema.parse(response.result);
  }

  private async handleSetSkillDisabled(
    request: DaemonSetSkillDisabledRequest
  ): Promise<DaemonSetSkillDisabledResult> {
    logInfo('[Daemon] Droid SetSkillDisabled method called');

    const { params } = request;
    const client = this.droidRegistry.getDroidClient(params.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: params.sessionId,
      });
    }

    const response = await client.setSkillDisabled(
      params.skillName,
      params.disabled,
      params.settingsLevel
    );

    if (response.error) {
      throw new MetaError('Failed to set skill disabled state', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return DaemonSetSkillDisabledResultSchema.parse(response.result);
  }

  private async handleListCommands(
    request: DaemonListCommandsRequest
  ): Promise<DaemonListCommandsResult> {
    logInfo('[Daemon] Droid ListCommands method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.listCommands();

    if (response.error) {
      throw new MetaError('Failed to list commands', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return DaemonListCommandsResultSchema.parse(response.result);
  }

  private async handleListAvailablePlugins(
    request: DaemonListAvailablePluginsRequest
  ): Promise<DaemonListAvailablePluginsResult> {
    logInfo('[Daemon] Droid ListAvailablePlugins method called');
    const mgr = this.getSessionScopedPluginManager(request.params.sessionId);
    const plugins = await mgr.listAvailablePlugins();
    return DaemonListAvailablePluginsResultSchema.parse({ plugins });
  }

  // Project-scoped reads/writes must resolve against the requesting session's
  // cwd, not the daemon's launch cwd (which is usually not a project for
  // desktop/web daemons).
  private getSessionScopedPluginManager(
    sessionId: string
  ): PluginMarketplaceManager {
    const cwd = this.droidRegistry.getSessionState(sessionId)?.cwd;
    if (cwd === undefined) {
      // Degrades to the daemon-cwd singleton (the pre-scoping behavior);
      // without this line that fallback is indistinguishable from a
      // correctly scoped call.
      logWarn(
        '[Daemon] Plugin RPC has no session cwd; using daemon-scoped manager',
        {
          sessionId,
        }
      );
    }
    return PluginMarketplaceManager.getInstance().forWorkingDirectory(cwd);
  }

  private async handleListInstalledPlugins(
    context: IAuthedDaemonConnection,
    request: DaemonListInstalledPluginsRequest
  ): Promise<DaemonListInstalledPluginsResult> {
    logInfo('[Daemon] Droid ListInstalledPlugins method called');
    const { params } = request;
    const isSharedSessionMember =
      getSharedSessionScope(context.user) !== undefined;
    let mgr: PluginMarketplaceManager;
    if (isSharedSessionMember) {
      // A member reads only the session's project, so its listing never
      // falls back to the daemon's launch directory.
      const cwd = await this.resolveSessionCwdWithoutLoading(params.sessionId);
      if (cwd === undefined) throw new SessionNotFoundError(params.sessionId);
      mgr = PluginMarketplaceManager.getInstance().forWorkingDirectory(cwd);
    } else {
      mgr = this.getSessionScopedPluginManager(params.sessionId);
    }
    const scope = params.scope ? parseSettingsLevel(params.scope) : undefined;
    const { plugins: entries, loadWarnings } =
      await mgr.listInstalledPluginsWithLoadWarnings(scope);
    const plugins = entries
      // The account records project installs without their project, so an
      // inactive one may belong to any checkout on it.
      .filter(
        ({ entry, active }) =>
          !isSharedSessionMember ||
          entry.scope !== SettingsLevel.Project ||
          active
      )
      .map(({ id, entry, active, managed, reason }) => ({
        id,
        ...entry,
        // Blank rather than omitted, so clients whose schema requires the
        // field keep the entry.
        ...(isSharedSessionMember && { installPath: '' }),
        active,
        managed,
        reason,
      }));
    return DaemonListInstalledPluginsResultSchema.parse({
      plugins,
      // A loader's error can quote paths from the account's home.
      loadWarnings: isSharedSessionMember
        ? loadWarnings.map(({ pluginId, component }) => ({
            pluginId,
            component,
            error: '',
          }))
        : loadWarnings,
    });
  }

  private async handleInstallPlugin(
    request: DaemonInstallPluginRequest
  ): Promise<DaemonInstallPluginResult> {
    logInfo('[Daemon] Droid InstallPlugin method called');
    const { params } = request;
    const mgr = this.getSessionScopedPluginManager(params.sessionId);
    const result = await mgr.installPlugin(
      params.marketplace,
      params.pluginName,
      parseSettingsLevel(params.scope)
    );
    return DaemonInstallPluginResultSchema.parse(result);
  }

  private async handleUninstallPlugin(
    request: DaemonUninstallPluginRequest
  ): Promise<DaemonUninstallPluginResult> {
    logInfo('[Daemon] Droid UninstallPlugin method called');
    const { params } = request;
    const mgr = this.getSessionScopedPluginManager(params.sessionId);
    const success = await mgr.uninstallPlugin(
      params.pluginId,
      parseSettingsLevel(params.scope)
    );
    return DaemonUninstallPluginResultSchema.parse({ success });
  }

  private async handleSetPluginEnabled(
    request: DaemonSetPluginEnabledRequest
  ): Promise<DaemonSetPluginEnabledResult> {
    logInfo('[Daemon] Droid SetPluginEnabled method called');
    const { params } = request;
    const mgr = this.getSessionScopedPluginManager(params.sessionId);
    const result = await mgr.setPluginEnabled(
      params.pluginId,
      parseSettingsLevel(params.scope),
      params.enabled
    );
    return DaemonSetPluginEnabledResultSchema.parse(result);
  }

  private async handleUpdatePlugin(
    request: DaemonUpdatePluginRequest
  ): Promise<DaemonUpdatePluginResult> {
    logInfo('[Daemon] Droid UpdatePlugin method called');
    const { params } = request;
    const mgr = this.getSessionScopedPluginManager(params.sessionId);
    const raw = await mgr.updatePlugin(
      params.pluginId,
      params.scope ? parseSettingsLevel(params.scope) : undefined
    );
    const results = raw.map((r) => ({
      pluginId: r.pluginId ?? params.pluginId ?? '',
      success: r.success,
      error: r.error,
    }));
    return DaemonUpdatePluginResultSchema.parse({ results });
  }

  // Listing resolves against the session's project so its project-provisioned
  // marketplaces are listed with the removability removal enforces. Add and
  // update use the daemon-cwd singleton; add passes the session cwd only to
  // resolve relative local paths.
  private async handleListMarketplaces(
    request: DaemonListMarketplacesRequest
  ): Promise<DaemonListMarketplacesResult> {
    logInfo('[Daemon] Droid ListMarketplaces method called');
    const mgr = this.getSessionScopedPluginManager(request.params.sessionId);
    const items = await mgr.listMarketplaces();
    const marketplaces = items.map((m) => ({
      name: m.name,
      ...(m.displayName ? { displayName: m.displayName } : {}),
      source: redactMarketplaceSource(m.entry.source),
      pluginCount: m.pluginCount,
      // Missing autoUpdate means enabled, matching MarketplaceService (!== false).
      autoUpdate: m.entry.autoUpdate !== false,
      ...(m.provisionedBy ? { provisionedBy: m.provisionedBy } : {}),
      ...(m.removable === undefined ? {} : { removable: m.removable }),
    }));
    return DaemonListMarketplacesResultSchema.parse({ marketplaces });
  }

  private async handleAddMarketplace(
    request: DaemonAddMarketplaceRequest
  ): Promise<DaemonAddMarketplaceResult> {
    const { params } = request;
    logInfo('[Daemon] AddMarketplace method called', {
      sessionId: params.sessionId,
      type: params.source.source,
    });
    const parsedSource = MarketplaceSourceSchema.safeParse(params.source);
    if (!parsedSource.success) {
      return DaemonAddMarketplaceResultSchema.parse({
        success: false,
        error: 'Invalid marketplace source.',
      });
    }
    const mgr = PluginMarketplaceManager.getInstance();
    const workingDirectory = this.droidRegistry.getSessionState(
      params.sessionId
    )?.cwd;
    const isLocalSource = parsedSource.data.source === 'local';
    let result: Awaited<ReturnType<typeof mgr.addMarketplace>>;
    try {
      result = await mgr.addMarketplace(parsedSource.data, {
        workingDirectory,
      });
    } catch (error) {
      logException(
        // A local source's message and stack quote the user's filesystem
        // path, so telemetry gets a classification instead of either.
        isLocalSource
          ? toClassifiedError(error, 'Adding a local marketplace failed')
          : toRedactedGitError(error),
        '[Daemon] AddMarketplace failed',
        { sessionId: params.sessionId }
      );
      result = {
        success: false,
        error:
          'Could not add the marketplace. Check that the source exists and that you can access it.',
      };
    }
    // The policy denial carries no path and is the only actionable cause, so
    // it survives the local-path redaction below.
    const safeResult =
      isLocalSource &&
      !result.success &&
      result.reason !== PluginFailureReason.OrgPolicyDenied
        ? {
            ...result,
            error:
              'Could not add the local marketplace. Check that the path exists and that you can read it.',
          }
        : result;
    logInfo('[Daemon] AddMarketplace completed', {
      sessionId: params.sessionId,
      success: safeResult.success,
      type: parsedSource.data.source,
    });
    return DaemonAddMarketplaceResultSchema.parse(safeResult);
  }

  private async handleRemoveMarketplace(
    request: DaemonRemoveMarketplaceRequest
  ): Promise<DaemonRemoveMarketplaceResult> {
    const { params } = request;
    logInfo('[Daemon] RemoveMarketplace method called', {
      sessionId: params.sessionId,
    });
    const cwd = this.droidRegistry.getSessionState(params.sessionId)?.cwd;
    if (!cwd) {
      return DaemonRemoveMarketplaceResultSchema.parse({
        success: false,
        error:
          'Session working directory is unavailable; no changes were made.',
      });
    }
    const mgr = PluginMarketplaceManager.getInstance().forWorkingDirectory(cwd);
    const result = await mgr.removeMarketplace(params.name);
    logInfo('[Daemon] RemoveMarketplace completed', {
      sessionId: params.sessionId,
      success: result.success,
    });
    return DaemonRemoveMarketplaceResultSchema.parse(result);
  }

  private async handleUpdateMarketplace(
    request: DaemonUpdateMarketplaceRequest
  ): Promise<DaemonUpdateMarketplaceResult> {
    const { params } = request;
    logInfo('[Daemon] UpdateMarketplace method called', {
      sessionId: params.sessionId,
    });
    const mgr = PluginMarketplaceManager.getInstance();
    const raw = await mgr.updateMarketplace(params.name);
    const results = raw.map((r) => ({
      name: r.name ?? '',
      success: r.success,
      error: r.error,
    }));
    logInfo('[Daemon] UpdateMarketplace completed', {
      sessionId: params.sessionId,
      count: results.length,
    });
    return DaemonUpdateMarketplaceResultSchema.parse({ results });
  }

  private async handleSubmitBugReport(
    request: DaemonSubmitBugReportRequest
  ): Promise<DaemonSubmitBugReportResult> {
    logInfo('[Daemon] Droid SubmitBugReport method called');

    const { params: typedParams } = request;
    const client = this.droidRegistry.getDroidClient(typedParams.sessionId);

    if (!client) {
      throw new MetaError('No active session found for ID', {
        sessionId: typedParams.sessionId,
      });
    }

    // Forward to CLI via droid client
    const response = await client.submitBugReport(
      typedParams.userComment,
      typedParams.clientLogs,
      typedParams.source,
      typedParams.tuiLogs
    );

    if (response.error) {
      throw new MetaError('Failed to submit bug report', {
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }

    return DaemonSubmitBugReportResultSchema.parse(response.result);
  }

  private async handleListAutomations(
    request: DaemonListAutomationsRequest
  ): Promise<DaemonListAutomationsResult> {
    logInfo('[Daemon] Droid ListAutomations method called');

    // Evaluate pending setups before local discovery so the evaluation's
    // identity stamp (backend UUID into memory/state.json) lands before the
    // listing reads it, and completed scaffolds retire their marker instead
    // of being double-reported.
    let pendingSetups: AutomationPendingSetup[] = [];
    try {
      pendingSetups = this.automationSyncService
        .evaluatePendingSetups()
        .map((pending) => ({
          automationUuid: pending.automationUuid,
          sessionId: pending.sessionId,
          state: pending.state,
          startedAt: pending.startedAt,
        }));
    } catch (error) {
      logWarn('[Daemon] Failed to evaluate pending automation setups', {
        cause: error,
      });
    }

    const [localAutomations, computerAutomations] = await Promise.all([
      this.resolveLocalAutomationList(request),
      DroidRequestHandler.resolveComputerAutomationList(),
    ]);

    // Dedupe local vs computer by uuid / id. A local automation whose
    // HEARTBEAT.md contains `id: <uuid>` is the same logical automation as
    // a computer automation returned with `id === <uuid>` (they were synced).
    // Local wins because it reflects filesystem state (including the latest
    // run metadata persisted via state.json).
    const seen = new Set<string>();
    for (const a of localAutomations) {
      if (a.uuid) seen.add(a.uuid);
      seen.add(a.id);
    }
    const dedupedComputer = computerAutomations.filter((a) => !seen.has(a.id));

    return {
      automations: [...localAutomations, ...dedupedComputer],
      ...(pendingSetups.length > 0 && { pendingSetups }),
    };
  }

  private async resolveLocalAutomationList(
    request: DaemonListAutomationsRequest
  ): Promise<DaemonListAutomationsResult['automations']> {
    const { listAutomations } = await import('../../automations/control-plane');
    const basePath = resolveBasePathOrCwd(request.params.basePath);
    // The control-plane backfills lastRunAt from memory/state.json, so the
    // result can be mapped to wire entries directly.
    const result = await listAutomations(basePath);

    const automations: DaemonListAutomationsResult['automations'] =
      await Promise.all(
        (result.automations ?? []).map(async (a) => {
          let prompt: string | undefined;
          try {
            const heartbeatPath = path.join(a.path, AUTOMATION_HEARTBEAT_FILE);
            const raw = await fs.promises.readFile(heartbeatPath, 'utf-8');
            prompt = parseFrontmatter(raw).body.trim();
          } catch (err) {
            logWarn('[Daemon] Failed to read automation prompt', {
              cause: err,
            });
          }
          return {
            id: a.id,
            uuid: a.config.id,
            name: a.config.name,
            description: a.config.description ?? undefined,
            prompt,
            status: a.status,
            schedule: a.config.schedule?.cadence,
            model: a.config.model ?? undefined,
            reasoningEffort: a.config.reasoningEffort ?? undefined,
            workingDirectory: a.config.workingDirectory ?? undefined,
            targetSessionId: a.config.targetSessionId ?? undefined,
            tags: a.config.tags,
            nextRunAt: a.nextRunAt,
            lastRunAt: a.lastRunAt ?? undefined,
            lastRunStatus: a.lastRunStatus ?? undefined,
            isValid: true,
            path: a.path,
            templateId: a.config.templateId ?? undefined,
            privacyLevel: a.config.privacyLevel ?? undefined,
            sessionPrivacy: a.config.sessionPrivacy ?? undefined,
            createdBy: a.config.createdBy ?? undefined,
            forkedFrom: a.config.forkedFrom ?? undefined,
            workstreamId: a.config.workstreamId ?? undefined,
            // Stamp the owning machine so the client can classify locality from
            // the source of truth rather than `computerId` presence (which a
            // BYOM-registered local machine also sets on local automations).
            machineId: this.machineId,
            // A valid local entry means the scaffold exists on disk, which is
            // the same signal the sync payload reports as setup complete.
            // Without it, clients backfill `setupState` from their cached
            // backend copy, and a copy still reading `creating` (fetched
            // before the completing sync landed) disables Run/Edit/Pause on a
            // finished automation until the next refetch.
            setupState: AutomationSetupState.Complete,
          };
        })
      );

    // Include invalid automations if present
    if (result.invalidAutomations) {
      for (const inv of result.invalidAutomations) {
        automations.push({
          id: inv.id,
          // Discovery resolves no id for a HEARTBEAT.md it cannot parse, and
          // the entry has to stay addressable to be repaired.
          uuid: readAutomationStateId(inv.path),
          name: inv.id,
          status: 'invalid',
          isValid: false,
          path: inv.path,
          machineId: this.machineId,
        });
      }
    }

    return automations;
  }

  private static async resolveComputerAutomationList(): Promise<
    DaemonListAutomationsResult['automations']
  > {
    const apiClient = getApiClient();
    // Computer automations live on the backend, which airgap cannot reach.
    if (!apiClient || apiClient.getRuntimeAuthConfig().airgapEnabled) {
      return [];
    }

    // No trigger opt-ins here: this projection carries no trigger type, so a
    // webhook or chained record would render as a schedule with a blank
    // cron. Clients read those over HTTP with the opt-in flags instead.
    const response = await apiClient.get<unknown>('/api/v0/automations');
    const list = BackendAutomationListResponseSchema.safeParse(response.data);
    if (!list.success) {
      throw new MetaError(
        'Automation list response did not match the contract',
        {
          statusCode: response.status,
          data: {
            issues: redactedZodIssues(list.error),
          },
        }
      );
    }
    const entries = list.data.automations.flatMap((value) => {
      const entry = BackendAutomationListEntrySchema.safeParse(value);
      return entry.success ? [entry.data] : [];
    });
    const skippedCount = list.data.automations.length - entries.length;
    if (skippedCount > 0) {
      logWarn('[Daemon] Skipped unreadable automation list entries', {
        skippedCount,
      });
    }
    // Firestore persists optional fields as `null` even though our zod schemas
    // declare them as `.optional()` (which only accepts `undefined`). Coerce
    // `null` -> `undefined` so the daemon response survives strict validation
    // on the client side.
    return entries.map((a) => ({
      id: a.id,
      // Backend entries are keyed by their Firestore doc id; expose it as
      // `uuid` too, matching local entries (whose uuid comes from
      // frontmatter), so clients keep the backend identity for soft-delete
      // and PATCH targeting instead of misclassifying these rows as
      // daemon-only.
      uuid: a.id,
      name: a.name,
      description: a.description ?? undefined,
      prompt: a.prompt ?? undefined,
      status: a.status,
      schedule: a.schedule ?? undefined,
      model: a.model ?? undefined,
      reasoningEffort: a.reasoningEffort ?? undefined,
      tags: a.tags ?? undefined,
      isValid: true,
      path: '',
      computerId: a.computerId ?? undefined,
      executionTemplateId: a.executionTemplateId ?? undefined,
      executionTemplateName: a.executionTemplateName ?? undefined,
      templateId: a.templateId ?? undefined,
      privacyLevel: a.privacyLevel ?? undefined,
      sessionPrivacy: a.triggerConfig?.sessionPrivacy ?? undefined,
      targetSessionId: a.targetSessionId ?? undefined,
      createdBy: a.createdBy ?? undefined,
      lastRunAt: a.lastRunAt ?? undefined,
      lastRunStatus: a.lastRunStatus ?? undefined,
      machineId: a.machineId ?? a.computerId ?? undefined,
      hostId: a.hostId ?? undefined,
      setupState: a.setupState ?? undefined,
    }));
  }

  /**
   * Extract the automation directory name from request params.
   */
  private getAutomationDirName(params: {
    automationId: string;
    automationDirName?: string;
  }): string {
    return sanitizeDirName(params.automationDirName ?? params.automationId);
  }

  private async handleRunAutomation(
    request: DaemonRunAutomationRequest
  ): Promise<DaemonRunAutomationResult> {
    const resolved = request.params.computerId
      ? await this.resolveComputerAutomation({
          ...request.params,
          computerId: request.params.computerId,
        })
      : await this.resolveLocalAutomation(request.params);
    return await applyAutomationModelFallback(resolved);
  }

  /**
   * Resolve automation metadata from the backend API for computer automations.
   */
  private async resolveComputerAutomation({
    automationId,
    computerId,
    basePath,
    skills,
    memoryFiles,
    executionTemplateBacked,
  }: DaemonRunAutomationRequest['params'] & {
    computerId: string;
  }): Promise<DaemonRunAutomationResult> {
    logInfo('[Daemon] Resolving computer automation from backend', {
      automationId,
      computerId,
    });

    const apiClient = getApiClient();
    if (!apiClient) {
      throw new MetaError('Daemon API client not initialized', {
        automationId,
      });
    }

    const { AutomationSchema } =
      await import('@factory/common/api/v0/automations');
    // Chained targets are hidden from clients that do not opt in; this
    // daemon parses the current schema, and a user may still run one by hand.
    const response = await apiClient.get<unknown>(
      `/api/v0/automations/${encodeURIComponent(automationId)}?includeAutomationTriggers=true`
    );
    const parsed = AutomationSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new MetaError(
        'Computer automation response did not match the contract',
        {
          automationId,
          statusCode: response.status,
          data: { issues: redactedZodIssues(parsed.error) },
        }
      );
    }
    const automation = parsed.data;
    const backendWorkstreamId = getAutomationWorkstreamId(automation);

    if (!automation.prompt) {
      throw new MetaError('Computer automation has no prompt', {
        automationId,
      });
    }
    // A remote shared-session automation's runs are delivered by Factory into
    // its target session, never run here. A run request for one comes from a
    // backend without target support; running it, or rebuilding a scaffold
    // for it, would start a new session and give this host files that sync
    // the automation back as a local one without its target.
    if (automation.targetSessionId) {
      throw new MetaError(
        'Shared-session automation runs are delivered into the target session, not run on this computer',
        { automationId, computerId }
      );
    }

    // When the run is dispatched to the computer that actually hosts the
    // automation, its files live on this machine's filesystem. Resolve the
    // local automation directory so the session runs inside it instead of `/`,
    // which would let the agent's relative scaffold paths leak into the root.
    //
    // Computer automations are always user-level: only home-dir automations are
    // synced to the backend (the sync service scans `homeDir` only, which skips
    // project-level `.factory/automations/` discovery), and every computer
    // automation is sourced from that backend list. User-level automations are
    // discovered regardless of `basePath`, so this resolves a hosted automation
    // even when no project root is supplied. The `/` fallback therefore only
    // fires for a pure proxy daemon that does not have the files on disk at all
    // — a case no project-root search could fix.
    // The dispatch's word on whether the Computer is discarded after the
    // run (see the mark below); a marked dispatch runs in its scaffold or
    // not at all, only an unmarked one goes on to the root fallback.
    const marked = executionTemplateBacked === true;
    let hosted = await this.discoverAutomationById(automation.id, basePath);
    if (!hosted) {
      let rebuildFailure: unknown;
      // Run-time ensure: the computer's own files are the source of truth, but
      // when they are missing (e.g. the machine was re-provisioned) rebuild the
      // scaffold from the Firestore backup so the run has files to read. This
      // only fires when nothing is on disk, so existing computer files always
      // win and the two sources do not drift.
      try {
        const { chooseAutomationDirName, createAutomationScaffold } =
          await import('../../automations/automation-loader');
        // Computer automations are user-level, so mirror the user-automations
        // directory resolution used by create (home dir + configured factory
        // dir) instead of the daemon cwd.
        const usesUserAutomationDirectory = basePath === undefined;
        const scaffoldBasePath = usesUserAutomationDirectory
          ? getFactoryHome()
          : resolveBasePathOrCwd(basePath);
        const scaffoldFactoryDirName = usesUserAutomationDirectory
          ? getFactoryDirName()
          : undefined;
        const scaffold = {
          uuid: automation.id,
          name: automation.name,
          ...(automation.description
            ? { description: automation.description }
            : {}),
          schedule: automation.schedule,
          ...(automation.model ? { model: automation.model } : {}),
          ...(automation.reasoningEffort
            ? { reasoningEffort: automation.reasoningEffort }
            : {}),
          instructions: automation.prompt,
          ...(backendWorkstreamId ? { workstreamId: backendWorkstreamId } : {}),
          // Preserve the backup's session privacy so a rebuilt scaffold
          // keeps the user's Team setting instead of silently reverting to
          // private on the next sync.
          ...(automation.triggerConfig?.sessionPrivacy
            ? { sessionPrivacy: automation.triggerConfig.sessionPrivacy }
            : {}),
          // Same hazard as the session privacy above, and the reason AUT-2041
          // leaked automations nobody could see: the sync sends the file's
          // `tags ?? []` and maps an absent `privacyLevel` to
          // `FieldValue.delete()`, so a rebuild that omits them does not leave
          // the backend's values alone -- it erases them.
          ...(automation.tags && automation.tags.length > 0
            ? { tags: automation.tags }
            : {}),
          ...(automation.privacyLevel
            ? { privacyLevel: automation.privacyLevel }
            : {}),
          basePath: scaffoldBasePath,
          ...(scaffoldFactoryDirName
            ? { factoryDirName: scaffoldFactoryDirName }
            : {}),
          // Skills carried on the run request (the automation's mirrored
          // content, or its fork source's) so a rebuilt scaffold is not
          // missing the skills the prompt depends on.
          ...(skills && skills.length > 0 ? { skills } : {}),
          ...(memoryFiles && memoryFiles.length > 0 ? { memoryFiles } : {}),
          // The mark goes in before the scaffold can be discovered (see
          // below for what it means); the restored state.json carries the
          // previous run's, which a sync in between would act on.
          hostedOnExecutionTemplate: marked,
        };
        await createAutomationScaffold({
          ...scaffold,
          id: chooseAutomationDirName({
            basePath: scaffoldBasePath,
            ...(scaffoldFactoryDirName
              ? { factoryDirName: scaffoldFactoryDirName }
              : {}),
            name: automation.name,
            automationId: automation.id,
            unidentifiedHolder: 'possibly-own',
          }),
        });
        hosted = await this.discoverAutomationById(automation.id, basePath);
        logInfo('[Daemon] Rebuilt missing computer automation scaffold', {
          automationId: automation.id,
        });
      } catch (cause) {
        rebuildFailure = cause;
        // Two dispatches of one missing automation can both find nothing
        // and build; the second's rename into place finds the first's
        // scaffold published and is refused as one that exists. That
        // scaffold is the one to run in, so discovery runs once more before
        // the root fallback is taken.
        hosted = await this.discoverAutomationById(automation.id, basePath);
        if (hosted) {
          logInfo(
            '[Daemon] Computer automation scaffold was built by a concurrent dispatch',
            { automationId: automation.id }
          );
        } else if (!marked) {
          // The unmarked dispatch's only record of the failure, since it
          // runs on in the root fallback; a marked one is refused below with
          // the same classification in its error's metadata, and logging it
          // here too would report one failure twice.
          logWarn(
            '[Daemon] Failed to rebuild missing computer automation scaffold',
            { automationId: automation.id, ...classifyRebuildFailure(cause) }
          );
        }
      }
      if (!hosted && marked) {
        // A marked dispatch runs in its scaffold or not at all: the root
        // fallback below has neither the restored content nor the mark that
        // routes the run's edits of the cloud-owned sections. So any failure
        // of the rebuild (a restored state file that cannot take the mark,
        // the disk refusing a write) fails the dispatch, and so does a
        // rebuilt scaffold that discovery then did not find (a read error it
        // swallows). The rebuild's failure, when there is one, goes into the
        // metadata by name and code alone: its message and stack name paths
        // on this machine (the mirrored skill files, the directory named
        // after the automation), which the telemetry scrubber redacts only
        // under a home directory.
        throw new MetaError(
          'Automation scaffold for a cloud-owned run could not be rebuilt or found after its rebuild; the dispatch is refused rather than run without it',
          {
            automationId: automation.id,
            ...(rebuildFailure === undefined
              ? {}
              : classifyRebuildFailure(rebuildFailure)),
          }
        );
      }
    }
    // The scaffold always lives at the automation directory. When the
    // automation configures an explicit `workingDirectory`, the run executes
    // there instead, and we prepend the scaffold-location reminder so the
    // agent's relative scaffold paths still resolve under the automation dir.
    if (hosted) {
      // Durable linkage wins over legacy tags; recovered scaffolds may not
      // have a local field yet. Persist it for subsequent scheduled runs.
      const localWorkstreamId = getAutomationWorkstreamId({
        workstreamId: hosted.config.workstreamId,
      });
      const workstreamId = getAutomationWorkstreamId({
        workstreamId: localWorkstreamId ?? backendWorkstreamId,
        tags: hosted.config.tags,
      });
      if (!localWorkstreamId && workstreamId) {
        writeAutomationState(hosted.path, { workstreamId });
      }
      // Only the backend's explicit word marks the scaffold: the mark routes
      // the run's edits of `memory/` and `skills/` to the backend and makes
      // the run end upload only the daemon-owned memory files and no
      // skills, and a backend that does not send the field has neither the
      // edit endpoints nor the upload route that honours the mark. Inferring
      // the mark from hydrated content or from the record's execution
      // template would, against such a backend, fail every edit and drop
      // the run's changes from the upload. The mark is set from every
      // dispatch, so a `true` restored from an earlier flagged run's upload
      // is cleared when this dispatch does not say so. (A scaffold rebuilt
      // above already carries it; this is for the one that was on disk.)
      // The mark is written on its own rather than merged as bookkeeping,
      // since a state file one malformed field makes unreadable as state
      // would otherwise keep the routing this dispatch did not ask for. A
      // mark that cannot be saved (the state file is not a JSON object)
      // fails the dispatch: a run started without it would edit the
      // cloud-owned sections on this disk, and the upload would not carry
      // the edits.
      if (!setAutomationStateTemplateMark(hosted.path, marked)) {
        throw new MetaError(
          'Automation scaffold could not record its template mark: its state file is unreadable, and the dispatch is refused rather than run unmarked',
          { automationId }
        );
      }
      // The computer's own HEARTBEAT.md is the source of truth for the prompt,
      // model and name. The Firestore record is only the backup consumed by the
      // run-time ensure above, so reading the file here keeps the run aligned
      // with whatever the agent has evolved locally and prevents drift.
      const runContext = await resolveAutomationRunContext(hosted);
      // A discovered automation should always have a readable HEARTBEAT.md, but
      // if the read fails (race with a delete, permissions) fall back to the
      // Firestore backup prompt rather than failing the whole run.
      let fileBody = '';
      try {
        fileBody = await this.readAutomationPromptBody(hosted.path);
      } catch (cause) {
        logWarn(
          '[Daemon] Automation failed to read hosted HEARTBEAT.md; using backup prompt',
          { automationId: automation.id, cause }
        );
      }
      return {
        prompt: `${runContext.scaffoldReminder}${fileBody || automation.prompt}`,
        automationName: hosted.config.name,
        automationId: hosted.config.id ?? hosted.id,
        workstreamId,
        ...(hosted.config.templateId
          ? { templateId: hosted.config.templateId }
          : {}),
        cwd: runContext.cwd,
        ...(hosted.config.model ? { model: hosted.config.model } : {}),
        ...(hosted.config.reasoningEffort
          ? { reasoningEffort: hosted.config.reasoningEffort }
          : {}),
        ...(hosted.config.sessionPrivacy
          ? { sessionPrivacy: hosted.config.sessionPrivacy }
          : {}),
        computerId,
        ...(runContext.scaffoldReminder
          ? { scaffoldReminder: runContext.scaffoldReminder }
          : {}),
      };
    }

    // Fallback: the computer's files are unavailable (discovery and the
    // run-time ensure both failed). Use the Firestore backup so the run can
    // still proceed, running in root.
    logWarn('[Daemon] Computer automation not found locally; running in root', {
      automationId: automation.id,
    });
    return {
      prompt: automation.prompt,
      automationName: automation.name,
      automationId: automation.id,
      workstreamId: backendWorkstreamId,
      ...(automation.templateId ? { templateId: automation.templateId } : {}),
      cwd: '/',
      ...(automation.model ? { model: automation.model } : {}),
      ...(automation.reasoningEffort
        ? { reasoningEffort: automation.reasoningEffort }
        : {}),
      ...(automation.triggerConfig?.sessionPrivacy
        ? { sessionPrivacy: automation.triggerConfig.sessionPrivacy }
        : {}),
      computerId,
    };
  }

  /**
   * Read the prompt body (everything after the YAML frontmatter) from an
   * automation's HEARTBEAT.md. Shared by the local and computer run-resolution
   * paths so both read the on-disk prompt identically.
   */
  private async readAutomationPromptBody(
    automationPath: string
  ): Promise<string> {
    const fsModule = await import('fs');
    const pathModule = await import('path');
    const heartbeatPath = pathModule.join(
      automationPath,
      AUTOMATION_HEARTBEAT_FILE
    );
    const content = await fsModule.promises.readFile(heartbeatPath, 'utf-8');
    const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
    const match = frontmatterRegex.exec(content);
    return (match ? content.substring(match[0].length) : content).trim();
  }

  /**
   * Discover an automation on the local filesystem by its UUID or directory
   * name, or by UUID alone with `cloudIdOnly`: the id a backend caller holds
   * is the record's, stamped into the directory's `memory/state.json`
   * (`config.id`), and a directory merely named like another automation's
   * id must not answer for it. Returns the descriptor when the automation is
   * hosted here, or undefined when discovery ran and found no match;
   * `degraded` says discovery could not read every automation directory, so
   * a miss is not proof of absence. Unlike {@link discoverAutomationById},
   * this propagates discovery errors so callers can distinguish "no local
   * file" from "could not read the filesystem".
   */
  private async findHostedAutomationById(
    automationId: string,
    options: { basePath?: string; cloudIdOnly?: boolean } = {}
  ): Promise<{
    automation: ValidAutomationDescriptor | undefined;
    degraded: boolean;
  }> {
    const { discoverAllAutomations } =
      await import('@factory/droid-core/automations');
    const discovery = await discoverAllAutomations(
      resolveBasePathOrCwd(options.basePath)
    );
    return {
      automation: discovery.automations.find(
        (a): a is ValidAutomationDescriptor =>
          a.isValid &&
          Boolean(a.path) &&
          (a.config.id === automationId ||
            (!options.cloudIdOnly && a.id === automationId))
      ),
      degraded: discovery.degraded === true,
    };
  }

  /**
   * Best-effort discovery of an automation on the local filesystem by its
   * UUID or directory name. Returns the discovered descriptor when the
   * automation is hosted on this machine, or undefined when it cannot be
   * discovered locally (including when discovery itself fails).
   */
  private async discoverAutomationById(
    automationId: string,
    basePath?: string
  ): Promise<ValidAutomationDescriptor | undefined> {
    try {
      return (await this.findHostedAutomationById(automationId, { basePath }))
        .automation;
    } catch (error) {
      logWarn('[Daemon] Failed to discover automation locally', {
        automationId,
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Resolve automation metadata from local HEARTBEAT.md filesystem.
   */
  private async resolveLocalAutomation(
    params: DaemonRunAutomationRequest['params']
  ): Promise<DaemonRunAutomationResult> {
    const automationDirName = this.getAutomationDirName(params);
    logInfo('[Daemon] Resolving local automation from filesystem', {
      automationId: automationDirName,
    });

    const { discoverAllAutomations } =
      await import('@factory/droid-core/automations');
    const basePath = resolveBasePathOrCwd(params.basePath);
    const discovery = await discoverAllAutomations(basePath);

    const automation = discovery.automations.find(
      (a) => a.id === automationDirName || a.config?.id === automationDirName
    );

    if (!automation || !automation.isValid) {
      throw new MetaError('Automation not found or invalid', {
        automationId: automationDirName,
      });
    }
    validateAutomationPath(automation.path, basePath);
    // A session is started on it here, to run it or to edit it, only once
    // this machine knows it owns it: a copy here never runs, and a folder
    // shared with the owner is opened there.
    await this.assertOwnedHere(automation, automationDirName);

    const prompt = await this.readAutomationPromptBody(automation.path);

    if (!prompt) {
      throw new MetaError('Automation HEARTBEAT.md has no prompt content', {
        automationId: automationDirName,
      });
    }
    // Honor a configured workingDirectory (run from the project), prepending
    // the scaffold-location reminder so relative scaffold paths still resolve
    // under the automation directory. Defaults to the scaffold dir otherwise.
    const [runContext] = await Promise.all([
      resolveAutomationRunContext(automation),
      ensureAutomationVisualFile(automation.path, automation.config.name),
    ]);

    const resolvedAutomationId = automation.config.id ?? automation.id;
    const brandReminder = await buildAutomationRunVisualReminder({
      automation,
      callsite: 'resolveLocalAutomation',
    });

    return {
      prompt: `${runContext.scaffoldReminder}${brandReminder}\n${prompt}`,
      automationName: automation.config.name,
      automationId: resolvedAutomationId,
      workstreamId: getAutomationWorkstreamId(automation.config),
      ...(automation.config.templateId
        ? { templateId: automation.config.templateId }
        : {}),
      cwd: runContext.cwd,
      model: automation.config.model,
      ...(automation.config.reasoningEffort
        ? { reasoningEffort: automation.config.reasoningEffort }
        : {}),
      ...(automation.config.sessionPrivacy
        ? { sessionPrivacy: automation.config.sessionPrivacy }
        : {}),
      ...(runContext.scaffoldReminder
        ? { scaffoldReminder: runContext.scaffoldReminder }
        : {}),
    };
  }

  /**
   * Fire-and-forget push of an automation's on-disk state to the backend so
   * other surfaces see a config/status mutation immediately instead of waiting
   * out the periodic sync interval. Shared by the edit, rename, pause, and
   * resume handlers.
   */
  private pushAutomationFileSync(automation: {
    id: string;
    path: string;
    config?: { id?: string } | null;
  }): void {
    this.automationSyncService.syncAutomation({
      automationId: automation.id,
      automationPath: automation.path,
      ...(automation.config?.id
        ? { automationUuid: automation.config.id }
        : {}),
      outcome: { kind: 'none' },
      syncRequiresCompleteStructure: true,
    });
  }

  /**
   * Start a run of an automation hosted on this machine on behalf of a
   * remote caller (the backend run endpoint, connected as the automation's
   * owner). The daemon owns the run exactly as it owns a scheduled dispatch:
   * same session setup, outcome tracking, and run-duration cap; only the
   * trigger source differs. Refusals come back as results rather than
   * JSON-RPC errors so the caller can tell "not hosted here" apart from a
   * transport failure.
   *
   * The caller's connection is the run's identity: the spawned droid inherits
   * its credentials, so the caller must keep them valid for the run's
   * lifetime, not just for this request.
   */
  private async handleDispatchAutomationRun(
    context: IAuthedDaemonConnection,
    request: DaemonDispatchAutomationRunRequest
  ): Promise<DaemonDispatchAutomationRunResult> {
    const {
      automationId,
      triggerSource = 'manual',
      sourceAutomationId,
      sourceRunId,
      triggerContext,
      sourceAutomationName,
      reservationId,
    } = request.params;
    logInfo('[Daemon] Droid DispatchAutomationRun method called', {
      automationId,
    });

    // A chain dispatch without both lineage ids would start a run nobody can
    // attribute, so it is refused rather than downgraded to a manual run.
    const chainSource: AutomationChainSource | undefined =
      triggerSource === 'automation' && sourceAutomationId && sourceRunId
        ? { sourceAutomationId, sourceRunId }
        : undefined;
    if (triggerSource === 'automation' && !chainSource) {
      return {
        success: false,
        error: {
          code: 'dispatch_failed',
          message: 'Chain dispatch requires sourceAutomationId and sourceRunId',
        },
      };
    }

    const basePath = resolveBasePathOrCwd(request.params.basePath);
    const { automation } = await this.findHostedAutomationById(automationId, {
      basePath,
    });
    if (!automation) {
      return {
        success: false,
        error: {
          code: 'not_found',
          message: 'Automation is not hosted on this machine',
        },
      };
    }
    // Another machine owns it (the sync's ownership answer), so it runs there
    // and not here, whoever asks: refused like an automation this machine
    // does not host, under the message newer backends tell apart.
    const ownedByAnotherHost: DaemonDispatchAutomationRunResult = {
      success: false,
      error: {
        code: 'not_found',
        message: AUTOMATION_OWNED_BY_ANOTHER_HOST_MESSAGE,
      },
    };
    if (
      this.automationSyncService.isOwnedByAnotherHost(
        automation.config.id ?? automation.id
      )
    ) {
      logInfo(
        '[Daemon] Refused to dispatch an automation another machine owns',
        {
          automationId,
        }
      );
      return ownedByAnotherHost;
    }

    try {
      const { sessionId } = await this.dispatchAutomationRun({
        automationId: automation.id,
        context,
        basePath,
        triggerSource,
        chainSource,
        ...(reservationId !== undefined ? { reservationId } : {}),
        // Only a chain dispatch carries either; a manual run has no source.
        ...(chainSource &&
        (triggerContext !== undefined || sourceAutomationName !== undefined)
          ? {
              upstreamContext: {
                ...(triggerContext !== undefined ? { triggerContext } : {}),
                ...(sourceAutomationName !== undefined
                  ? { sourceAutomationName }
                  : {}),
              },
            }
          : {}),
      });
      return { success: true, sessionId };
    } catch (error) {
      // The run start checks ownership again (`dispatchAutomationRun`), and
      // its refusal answers like the check above.
      if (
        error instanceof MetaError &&
        error.message === AUTOMATION_OWNED_BY_ANOTHER_HOST_MESSAGE
      ) {
        return ownedByAnotherHost;
      }
      logWarn('[Daemon] Automation remote-triggered dispatch failed', {
        automationId,
        cause: error,
      });
      return {
        success: false,
        error: {
          code: 'dispatch_failed',
          message:
            getAutomationRunFailureDetail(error) ??
            'Automation dispatch failed',
        },
      };
    }
  }

  private async handlePauseAutomation(
    request: DaemonPauseAutomationRequest
  ): Promise<DaemonPauseAutomationResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid PauseAutomation method called', {
      automationId: automationDirName,
    });

    const { pauseAutomation } = await import('../../automations/control-plane');
    const basePath = resolveBasePathOrCwd(request.params.basePath);
    const result = await pauseAutomation({ id: automationDirName }, basePath);

    if (!result.success) {
      return {
        success: false,
        automationId: automationDirName,
        status: '',
        error: result.error?.message ?? 'Failed to pause automation',
      };
    }

    // Push the frontmatter-derived status to the backend immediately so other
    // surfaces don't wait out the periodic sync interval to see the automation
    // as paused.
    if (result.automation) {
      this.pushAutomationFileSync(result.automation);
    }

    return {
      success: true,
      automationId: automationDirName,
      status: result.automation?.status ?? 'paused',
    };
  }

  private async handleResumeAutomation(
    request: DaemonResumeAutomationRequest
  ): Promise<DaemonResumeAutomationResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid ResumeAutomation method called', {
      automationId: automationDirName,
    });

    const { resumeAutomation } =
      await import('../../automations/control-plane');
    const basePath = resolveBasePathOrCwd(request.params.basePath);
    const result = await resumeAutomation({ id: automationDirName }, basePath);

    if (!result.success) {
      return {
        success: false,
        automationId: automationDirName,
        status: '',
        error: result.error?.message ?? 'Failed to resume automation',
      };
    }

    // Mirror the pause handler: back the resumed status up to the backend
    // right away instead of waiting for the periodic sync.
    if (result.automation) {
      this.pushAutomationFileSync(result.automation);
    }

    return {
      success: true,
      automationId: automationDirName,
      status: result.automation?.status ?? 'active',
    };
  }

  private async handleGetAutomationHistory(
    request: DaemonGetAutomationHistoryRequest
  ): Promise<DaemonGetAutomationHistoryResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid GetAutomationHistory method called', {
      automationId: automationDirName,
    });

    const automationId = automationDirName;
    const limit = request.params.limit ?? 50;
    const offset = request.params.offset ?? 0;

    const basePath = resolveBasePathOrCwd(request.params.basePath);
    const { runs, totalCount } = await getPersistedLocalAutomationHistory({
      automationId,
      basePath,
      limit,
      offset,
    });

    return {
      automationId,
      runs,
      totalCount,
    };
  }

  private async handleGetAutomationVisual(
    request: DaemonGetAutomationVisualRequest
  ): Promise<DaemonGetAutomationVisualResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid GetAutomationVisual method called', {
      automationId: automationDirName,
    });

    const { discoverAllAutomations } =
      await import('@factory/droid-core/automations');
    const basePath = resolveBasePathOrCwd(request.params.basePath);
    const discovery = await discoverAllAutomations(basePath);

    const automation = discovery.automations.find(
      (a) => a.id === automationDirName || a.config?.id === automationDirName
    );

    if (!automation || !automation.isValid) {
      return {
        automationId: automationDirName,
        exists: false,
      };
    }
    validateAutomationPath(automation.path, basePath);

    const fsModule = await import('fs');
    const pathModule = await import('path');

    const sessionId = request.params.sessionId;

    if (sessionId) {
      // Per-run visual: try local visuals/<sessionId>.html first.
      // Validate the sessionId is a UUID and defensively resolve the path
      // so a caller cannot escape the visuals/ directory via traversal
      // sequences (`..`, absolute paths, path separators).
      if (!UUID_PATTERN.test(sessionId)) {
        return {
          automationId: automationDirName,
          exists: false,
        };
      }
      const visualsDir = pathModule.resolve(automation.path, 'visuals');
      const localVisualPath = pathModule.resolve(
        visualsDir,
        `${sessionId}.html`
      );
      if (!localVisualPath.startsWith(`${visualsDir}${pathModule.sep}`)) {
        return {
          automationId: automationDirName,
          exists: false,
        };
      }

      try {
        const content = await fsModule.promises.readFile(
          localVisualPath,
          'utf-8'
        );
        return {
          automationId: automationDirName,
          exists: true,
          content,
        };
      } catch (localReadError) {
        logWarn('[Daemon] Local visual not found, falling back to S3', {
          cause: localReadError,
        });
        try {
          const apiClient = getApiClient();
          const automationUuid = automation.config?.id;
          if (
            apiClient &&
            automationUuid &&
            (await getAuthToken(this.runtimeAuthConfig))
          ) {
            const response = await apiClient.get<{ url: string | null }>(
              `/api/automations/${encodeURIComponent(automationUuid)}/visual?sessionId=${sessionId}`
            );
            if (response.data.url) {
              return {
                automationId: automationDirName,
                exists: true,
                s3Url: response.data.url,
              };
            }
          }
        } catch (s3Error) {
          logWarn('[Daemon] S3 visual fallback failed', {
            cause: s3Error,
          });
        }
        return {
          automationId: automationDirName,
          exists: false,
        };
      }
    }

    const visualPath = pathModule.join(automation.path, AUTOMATION_VISUAL_FILE);

    try {
      const content = await fsModule.promises.readFile(visualPath, 'utf-8');
      const stats = await fsModule.promises.stat(visualPath);
      const isStale = Date.now() - stats.mtimeMs > 24 * 60 * 60 * 1000; // > 24h old

      return {
        automationId: automationDirName,
        exists: true,
        content,
        isStale,
      };
    } catch (err) {
      logWarn('[Daemon] Failed to read automation heartbeat', { cause: err });
      return {
        automationId: automationDirName,
        exists: false,
      };
    }
  }

  private async handleCreateAutomation(
    request: DaemonCreateAutomationRequest
  ): Promise<DaemonCreateAutomationResult> {
    logInfo('[Daemon] Droid CreateAutomation method called', {
      automationId: request.params.id,
    });

    const { createAutomation } =
      await import('../../automations/control-plane');
    // No basePath means a user-level automation: create it in the
    // environment-aware user automations directory (the same location user
    // discovery and the in-process TUI runtime use), not the daemon's cwd.
    const usesUserAutomationDirectory = request.params.basePath === undefined;
    const basePath = usesUserAutomationDirectory
      ? getFactoryHome()
      : resolveBasePathOrCwd(request.params.basePath);
    const result = await createAutomation(
      {
        id: request.params.id,
        uuid: request.params.uuid,
        name: request.params.name,
        description: request.params.description,
        instructions: request.params.instructions,
        schedule: request.params.schedule,
        model: request.params.model,
        reasoningEffort: request.params.reasoningEffort,
        visualDescription: request.params.visualDescription,
        memoryStrategy: request.params.memoryStrategy,
        skipFirstRun: request.params.skipFirstRun,
        paused: request.params.paused,
        workstreamId: request.params.workstreamId,
        creationSource: request.params.creationSource,
        creationSessionId: request.params.creationSessionId,
        skills: request.params.skills,
        sessionPrivacy: request.params.sessionPrivacy,
        tags: request.params.tags,
        privacyLevel: request.params.privacyLevel,
        targetSessionId: request.params.targetSessionId,
      },
      basePath,
      usesUserAutomationDirectory ? getFactoryDirName() : undefined
    );

    if (!result.success) {
      return {
        success: false,
        error: result.error?.message ?? 'Failed to create automation',
      };
    }

    return {
      success: true,
      automationId: request.params.id,
    };
  }

  private async handleUpdateAutomationModel(
    request: DaemonUpdateAutomationModelRequest
  ): Promise<DaemonUpdateAutomationModelResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid UpdateAutomationModel method called', {
      automationId: automationDirName,
      modelId: request.params.model ?? undefined,
    });
    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const { mutateAutomationHeartbeat } =
        await import('../../automations/automation-loader');
      const basePath = resolveBasePathOrCwd(request.params.basePath);
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) => a.id === automationDirName || a.config?.id === automationDirName
      );
      if (!automation) {
        return { success: false, error: 'Automation not found' };
      }
      validateAutomationPath(automation.path, basePath);
      await mutateAutomationHeartbeat(automation.path, {
        mutateFrontmatter: (frontmatter) => {
          frontmatter.model =
            request.params.model === null ? undefined : request.params.model;
        },
      });
      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to update automation model', { cause: error });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private async handleUpdateAutomationPrivacy(
    request: DaemonUpdateAutomationPrivacyRequest
  ): Promise<DaemonUpdateAutomationPrivacyResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid UpdateAutomationPrivacy method called', {
      automationId: automationDirName,
    });
    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const { mutateAutomationHeartbeat } =
        await import('../../automations/automation-loader');
      const basePath = resolveBasePathOrCwd(request.params.basePath);
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) => a.id === automationDirName || a.config?.id === automationDirName
      );
      if (!automation) {
        return { success: false, error: 'Automation not found' };
      }
      validateAutomationPath(automation.path, basePath);
      await mutateAutomationHeartbeat(automation.path, {
        mutateFrontmatter: (frontmatter) => {
          // Write the explicit value rather than deleting the key on
          // "private": the daemon sync forwards the frontmatter value, and a
          // deleted key made the sync omit it, leaving a stale visibility in
          // Firestore. The frontend omits `createdBy` on "private", which
          // clears the "shared by" stamp. Mirrors the schedule edit page.
          frontmatter.privacyLevel = request.params.privacyLevel;
          frontmatter.createdBy = request.params.createdBy;
          // Only stamp when the caller supplied a value: an older client (or
          // any caller that only means to change record visibility) must not
          // clear a run-session privacy the file already carries.
          if (request.params.sessionPrivacy !== undefined) {
            frontmatter.sessionPrivacy = request.params.sessionPrivacy;
          }
        },
      });
      this.pushAutomationFileSync(automation);
      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to update automation privacy', { cause: error });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private async handleUpdateAutomationPrompt(
    request: DaemonUpdateAutomationPromptRequest
  ): Promise<DaemonUpdateAutomationPromptResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid UpdateAutomationPrompt method called', {
      automationId: automationDirName,
    });
    const prompt = request.params.prompt.trim();
    if (!prompt) {
      return { success: false, error: 'Prompt cannot be empty' };
    }

    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const { mutateAutomationHeartbeat } =
        await import('../../automations/automation-loader');
      const basePath = resolveBasePathOrCwd(request.params.basePath);
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) => a.id === automationDirName || a.config?.id === automationDirName
      );
      if (!automation) {
        return { success: false, error: 'Automation not found' };
      }
      validateAutomationPath(automation.path, basePath);
      await mutateAutomationHeartbeat(automation.path, {
        body: prompt,
        rejectSymlink: true,
      });
      this.pushAutomationFileSync(automation);
      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to update automation prompt', { cause: error });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private async handleUpdateAutomationSchedule(
    request: DaemonUpdateAutomationScheduleRequest
  ): Promise<DaemonUpdateAutomationScheduleResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid UpdateAutomationSchedule method called', {
      automationId: automationDirName,
    });

    const { normalizeAutomationScheduleInput } =
      await import('@factory/common/api/v0/automations');
    const normalizedSchedule = normalizeAutomationScheduleInput(
      request.params.schedule
    );
    if (!normalizedSchedule) {
      return {
        success: false,
        error:
          'Invalid schedule. Enter a schedule like "every Monday at 9am PST" or a 5-part cron expression.',
      };
    }

    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const { mutateAutomationHeartbeat } =
        await import('../../automations/automation-loader');
      const basePath = resolveBasePathOrCwd(request.params.basePath);
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) =>
          a.config?.id === request.params.automationId ||
          a.id === request.params.automationId ||
          a.id === automationDirName
      );
      if (!automation) {
        return { success: false, error: 'Automation not found' };
      }
      validateAutomationPath(automation.path, basePath);
      await mutateAutomationHeartbeat(automation.path, {
        rejectSymlink: true,
        mutateFrontmatter: (frontmatter) => {
          frontmatter.schedule = normalizedSchedule;
        },
      });
      this.pushAutomationFileSync(automation);
      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to update automation schedule', {
        cause: error,
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private async handleRenameAutomation(
    request: DaemonRenameAutomationRequest
  ): Promise<DaemonRenameAutomationResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid RenameAutomation method called', {
      automationId: automationDirName,
    });
    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const { mutateAutomationHeartbeat } =
        await import('../../automations/automation-loader');
      const basePath = resolveBasePathOrCwd(request.params.basePath);
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) => a.id === automationDirName || a.config?.id === automationDirName
      );
      if (!automation) {
        return { success: false, error: 'Automation not found' };
      }
      validateAutomationPath(automation.path, basePath);
      await mutateAutomationHeartbeat(automation.path, {
        mutateFrontmatter: (frontmatter) => {
          frontmatter.name = request.params.newName;
        },
      });
      this.pushAutomationFileSync(automation);
      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to rename automation', { cause: error });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private async handleDeleteAutomation(
    request: DaemonDeleteAutomationRequest
  ): Promise<DaemonDeleteAutomationResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid DeleteAutomation method called', {
      automationId: automationDirName,
    });
    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const fsModule = await import('fs');
      const basePath = resolveBasePathOrCwd(request.params.basePath);
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) => a.id === automationDirName || a.config?.id === automationDirName
      );
      if (!automation) {
        return { success: false, error: 'Automation not found' };
      }
      validateAutomationPath(automation.path, basePath);
      await fsModule.promises.rm(automation.path, {
        recursive: true,
        force: true,
      });
      // Files-first: the cloud record is only tombstoned once the on-disk
      // removal above succeeded, so a failed local delete never orphans files
      // that a later sync would resurrect.
      await this.softDeleteCloudAutomationRecord(
        automation.config?.id ?? automation.id
      );
      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to delete automation', { cause: error });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Best-effort propagation of a local automation delete to its cloud record.
   * Without it the Firestore doc stays `Active` after its files are gone,
   * goes permanently overdue, and feeds the missed-run alert watchdog
   * (AUT-1939). The id must be the durable one (`config.id`, the same
   * derivation the sync payload uses for the doc id), falling back to the
   * directory name for docs that predate durable ids.
   *
   * Never throws: the files are already gone, so failing the local delete
   * would strand the caller with nothing left to retry against. A 404 means
   * the doc never existed (the automation never synced); an already
   * tombstoned doc is not a 404 — the delete route is idempotent and re-runs
   * its content cleanup. Both outcomes satisfy the goal.
   */
  private async softDeleteCloudAutomationRecord(
    automationId: string
  ): Promise<void> {
    const apiClient = getApiClient();
    if (!apiClient) {
      logWarn(
        '[Daemon] Skipping cloud automation delete: API client not initialized',
        { automationId }
      );
      return;
    }
    try {
      await apiClient.delete(
        `/api/v0/automations/${encodeURIComponent(automationId)}`
      );
      logInfo('[Daemon] Deleted cloud automation record', {
        automationId,
      });
    } catch (error) {
      if (getApiErrorStatusCode(error) === 404) {
        // No live doc — already consistent.
        return;
      }
      logWarn('[Daemon] Failed to delete cloud automation record', {
        automationId,
        cause: error,
      });
    }
  }

  private async handleForkAutomation(
    request: DaemonForkAutomationRequest
  ): Promise<DaemonForkAutomationResult> {
    logInfo('[Daemon] Droid ForkAutomation method called', {
      automationId: request.params.automationId,
    });
    try {
      const fsModule = await import('fs');
      const pathModule = await import('path');
      const yaml = await import('js-yaml');
      // Resolve from the machine's factory home like handleCreateAutomation.
      // The daemon's cwd is not a project root (often `/`, which is read-only
      // on macOS), and a cwd-relative `.factory/automations/` is a location
      // that automation discovery, scheduling, and sync never scan -- forks
      // written there either fail outright or exist but stay invisible.
      // The fork's id was minted by the backend for this request, so a folder
      // already at the chosen name is never the fork's own. This write does
      // not refuse an existing folder, so it checks before writing rather than
      // overwrite another automation's HEARTBEAT.md.
      const { chooseAutomationDirName } =
        await import('../../automations/automation-loader');
      const automationsDir = resolveCreateAutomationPath(
        chooseAutomationDirName({
          basePath: getFactoryHome(),
          factoryDirName: getFactoryDirName(),
          name: request.params.localDirName,
          automationId: request.params.automationId,
          unidentifiedHolder: 'foreign',
        }),
        request.params.automationId
      );
      if (fsModule.existsSync(automationsDir)) {
        logWarn(
          '[Daemon] Fork automation folder and its id-suffixed folder are both taken',
          { automationId: request.params.automationId }
        );
        return {
          success: false,
          error:
            'Automation already exists, and its id-suffixed folder is taken too',
        };
      }
      await fsModule.promises.mkdir(automationsDir, { recursive: true });
      const heartbeatMetadata: Record<string, unknown> = {
        id: request.params.automationId,
        name: request.params.name,
        schedule: request.params.schedule,
        forkedFrom: request.params.forkedFrom,
        // The daemon knows this scaffold is a fork, so stamp the creation
        // source directly; the sync's doc-create picks it up from frontmatter.
        creationSource: AutomationCreationSource.Fork,
      };
      if (request.params.description) {
        heartbeatMetadata.description = request.params.description;
      }
      if (request.params.tags) {
        heartbeatMetadata.tags = request.params.tags;
      }
      if (request.params.model) {
        heartbeatMetadata.model = request.params.model;
      }
      if (request.params.reasoningEffort) {
        heartbeatMetadata.reasoningEffort = request.params.reasoningEffort;
      }
      const frontmatter = yaml
        .dump(heartbeatMetadata, { lineWidth: -1 })
        .trimEnd();
      const heartbeatContent = `---\n${frontmatter}\n---\n\n${request.params.prompt}\n`;
      await fsModule.promises.writeFile(
        pathModule.default.join(automationsDir, 'HEARTBEAT.md'),
        heartbeatContent,
        'utf-8'
      );
      if (request.params.skills && request.params.skills.length > 0) {
        const { writeAutomationSkills } =
          await import('../../automations/automation-loader');
        await writeAutomationSkills(automationsDir, request.params.skills);
      }
      return {
        success: true,
        automationId: pathModule.default.basename(automationsDir),
      };
    } catch (error) {
      logWarn('[Daemon] Failed to fork automation', { cause: error });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Push a backend (Firestore) automation edit onto this machine's on-disk
   * HEARTBEAT.md. The backend calls this synchronously after a UI edit (which
   * requires an active connection to this computer) so the file (the per-run
   * source of truth) reflects the edit immediately and does not drift from
   * Firestore. Returns success: false when the automation is not hosted here.
   */
  private async handleApplyAutomationConfig(
    request: DaemonApplyAutomationConfigRequest
  ): Promise<DaemonApplyAutomationConfigResult> {
    let hosted: ValidAutomationDescriptor | undefined;
    try {
      hosted = (
        await this.findHostedAutomationById(request.params.automationId, {
          basePath: request.params.basePath,
        })
      ).automation;
    } catch (error) {
      // Discovery itself failed (filesystem/IO error), which is distinct from
      // "no local file here". Surface a hard failure so the backend does not
      // persist Firestore-only and let a live on-disk file drift.
      logWarn('[Daemon] Automation discovery failed during apply', {
        cause: error,
      });
      return {
        success: false,
        reason: 'discovery-failed',
        error:
          error instanceof Error
            ? error.message
            : 'Automation discovery failed',
      };
    }
    if (!hosted) {
      return {
        success: false,
        reason: 'local-file-unavailable',
        error: 'Automation not found on this machine',
      };
    }
    try {
      const { reconcileAutomationHeartbeat } =
        await import('../../automations/automation-loader');
      await reconcileAutomationHeartbeat(hosted.path, {
        name: request.params.name,
        description: request.params.description,
        schedule: request.params.schedule,
        model: request.params.model,
        reasoningEffort: request.params.reasoningEffort,
        prompt: request.params.prompt,
        tags: request.params.tags,
        privacyLevel: request.params.privacyLevel,
        sessionPrivacy: request.params.sessionPrivacy,
        paused: request.params.paused,
        workingDirectory: request.params.workingDirectory,
        workstreamId: request.params.workstreamId,
      });
      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to apply automation config', { cause: error });
      return {
        success: false,
        reason: 'apply-failed',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * The automation a content RPC (memory, skills, file, run outcome) names,
   * resolved on this machine by its cloud record id alone; a refusal in the
   * result shape every such RPC shares, so the backend tells "not hosted
   * here" from "could not look".
   *
   * The directory slug is never a match (`cloudIdOnly`): these RPCs serve
   * any org member the backend admits to the record, and a record stamped
   * with another automation's slug must not reach that automation's files.
   *
   * Should two directories record one id (a scaffold copied with its
   * state), the project one comes first, as it does for every other lookup.
   *
   * A discovery that could not read every automation directory
   * (`degraded`) and found no match is a failed look, not a missing
   * automation. The backend refuses either with 424 and changes no record
   * of its own (only a host that holds the automation but no record of the
   * run, `not_found`, leaves the backend record as the one to change); but
   * `automation_not_found` tells the caller this computer does not hold the
   * automation's files, which an unreadable host cannot vouch for, while
   * `discovery_failed` sends them to droid's log on that computer, where
   * the cause is.
   */
  private async resolveAutomationForContentRpc(automationId: string): Promise<
    | { automationPath: string }
    | {
        error: {
          code: 'automation_not_found' | 'discovery_failed';
          message: string;
        };
      }
  > {
    const discoveryFailed = (message: string) =>
      ({ error: { code: 'discovery_failed', message } }) as const;
    let found: Awaited<ReturnType<typeof this.findHostedAutomationById>>;
    try {
      found = await this.findHostedAutomationById(automationId, {
        cloudIdOnly: true,
      });
    } catch (error) {
      logWarn('[Daemon] Automation discovery failed during content RPC', {
        cause: error,
      });
      return discoveryFailed(
        error instanceof Error ? error.message : 'Automation discovery failed'
      );
    }
    if (found.automation) {
      return { automationPath: found.automation.path };
    }
    if (found.degraded) {
      logWarn('[Daemon] Automation discovery was degraded during content RPC', {
        automationId,
      });
      return discoveryFailed(
        'Some automation directories on this machine could not be read'
      );
    }
    return {
      error: {
        code: 'automation_not_found',
        message: 'Automation not found on this machine',
      },
    };
  }

  /**
   * Serve one content RPC against the automation `automationId` names:
   * {@link resolveAutomationForContentRpc}, then `serve` on the directory it
   * found. Every content RPC goes through here, so each resolves by cloud
   * id alone by construction, and each is hidden while the file tooling's
   * flag is off: the backend's content routes answer not found then, and
   * this daemon answers any client that can authenticate to it, so it
   * answers as a host that holds no files for the caller, before looking.
   */
  private async serveHostedAutomation<T>(
    automationId: string,
    serve: (automationPath: string) => T | Promise<T>
  ): Promise<
    | T
    | {
        success: false;
        error: {
          code: 'automation_not_found' | 'discovery_failed';
          message: string;
        };
      }
  > {
    if (!getFlag(FactoryFeatureFlags.AutomationMemoryTools)) {
      logWarn('[Daemon] Content RPC refused: automation file tools are off', {
        automationId,
        featureFlag: FactoryFeatureFlags.AutomationMemoryTools.statsigName,
      });
      return {
        success: false,
        error: {
          code: 'automation_not_found',
          message: 'Automation not found on this machine',
        },
      };
    }
    const resolved = await this.resolveAutomationForContentRpc(automationId);
    if ('error' in resolved) {
      return { success: false, error: resolved.error };
    }
    return await serve(resolved.automationPath);
  }

  private handleAutomationMemoryList(
    request: DaemonAutomationMemoryListRequest
  ): Promise<DaemonAutomationMemoryListResult> {
    return this.serveHostedAutomation(
      request.params.automationId,
      serveAutomationMemoryList
    );
  }

  private handleAutomationMemoryRead(
    request: DaemonAutomationMemoryReadRequest
  ): Promise<DaemonAutomationMemoryReadResult> {
    return this.serveHostedAutomation(
      request.params.automationId,
      (automationPath) =>
        serveAutomationMemoryRead(automationPath, request.params.path)
    );
  }

  private handleAutomationMemoryEdit(
    request: DaemonAutomationMemoryEditRequest
  ): Promise<DaemonAutomationMemoryEditResult> {
    return this.serveHostedAutomation(
      request.params.automationId,
      (automationPath) =>
        serveAutomationMemoryEdit(automationPath, request.params)
    );
  }

  private handleAutomationRunOutcomeSet(
    request: DaemonAutomationRunOutcomeSetRequest
  ): Promise<DaemonAutomationRunOutcomeSetResult> {
    return this.serveHostedAutomation(
      request.params.automationId,
      (automationPath) =>
        serveAutomationRunOutcomeSet(automationPath, request.params)
    );
  }

  private handleAutomationSkillsList(
    request: DaemonAutomationSkillsListRequest
  ): Promise<DaemonAutomationSkillsListResult> {
    return this.serveHostedAutomation(
      request.params.automationId,
      serveAutomationSkillsList
    );
  }

  private handleAutomationFileRead(
    request: DaemonAutomationFileReadRequest
  ): Promise<DaemonAutomationFileReadResult> {
    return this.serveHostedAutomation(
      request.params.automationId,
      (automationPath) =>
        serveAutomationFileRead(automationPath, request.params.path)
    );
  }

  private handleAutomationFileEdit(
    request: DaemonAutomationFileEditRequest
  ): Promise<DaemonAutomationFileEditResult> {
    return this.serveHostedAutomation(
      request.params.automationId,
      (automationPath) =>
        serveAutomationFileEdit(automationPath, request.params)
    );
  }

  /**
   * Unified edit of a local automation's HEARTBEAT.md from the redesigned
   * schedule edit page. Normalizes/validates the schedule, rewrites all editable
   * frontmatter fields (including `workingDirectory`) plus the prompt body, then
   * triggers a file->Firestore sync so the cloud record converges.
   */
  private async handleUpdateAutomation(
    request: DaemonUpdateAutomationRequest
  ): Promise<DaemonUpdateAutomationResult> {
    const automationDirName = this.getAutomationDirName(request.params);
    logInfo('[Daemon] Droid UpdateAutomation method called', {
      automationId: automationDirName,
    });

    const { normalizeAutomationScheduleInput } =
      await import('@factory/common/api/v0/automations');
    const normalizedSchedule = normalizeAutomationScheduleInput(
      request.params.schedule
    );
    if (!normalizedSchedule) {
      return {
        success: false,
        error:
          'Invalid schedule. Enter a schedule like "every Monday at 9am PST" or a 5-part cron expression.',
      };
    }

    try {
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const { reconcileAutomationHeartbeat } =
        await import('../../automations/automation-loader');
      const basePath = resolveBasePathOrCwd(request.params.basePath);
      const discovery = await discoverAllAutomations(basePath);
      const automation = discovery.automations.find(
        (a) =>
          a.config?.id === request.params.automationId ||
          a.id === request.params.automationId ||
          a.id === automationDirName
      );
      if (!automation) {
        return { success: false, error: 'Automation not found' };
      }
      validateAutomationPath(automation.path, basePath);
      await reconcileAutomationHeartbeat(automation.path, {
        name: request.params.name,
        description: request.params.description,
        schedule: normalizedSchedule,
        model: request.params.model,
        reasoningEffort: request.params.reasoningEffort,
        prompt: request.params.prompt,
        tags: request.params.tags,
        privacyLevel: request.params.privacyLevel,
        sessionPrivacy: request.params.sessionPrivacy,
        paused: request.params.paused,
        workingDirectory: request.params.workingDirectory,
        workstreamId: request.params.workstreamId,
      });
      this.automationSyncService.syncAutomation({
        automationId: automation.id,
        automationPath: automation.path,
        ...(automation.config?.id
          ? { automationUuid: automation.config.id }
          : {}),
        outcome: { kind: 'none' },
        syncRequiresCompleteStructure: true,
      });
      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to update automation', { cause: error });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private async handleCreateSessionGoal(
    context: IAuthedDaemonConnection,
    request: DaemonCreateSessionGoalRequest
  ): Promise<DaemonCreateSessionGoalResult> {
    const { sessionId, prompt, maxContinuations, messageId } = request.params;
    if (!canMachineScheduleCrons(this.machineType)) {
      throw new MetaError('Goals are unavailable in workspace sandboxes.', {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        reason: DaemonCronAdmissionFailureReason.WorkspaceSandbox,
      });
    }
    if (!this.droidRegistry.reachesSessionGoal(context, sessionId)) {
      throw new MetaError('A goal is set from its own session.', {
        code: JsonRpcErrorCode.INVALID_REQUEST,
      });
    }
    this.assertGoalCanBeSet(sessionId);
    const goal = await this.sessionGoals.create(sessionId, {
      prompt,
      maxContinuations,
      setIn: messageId,
    });
    return { goal };
  }

  /**
   * Refuses a goal the session cannot be given as things stand. Any of it
   * can stop holding while a worker answers.
   */
  private assertGoalCanBeSet(sessionId: string): void {
    // A goal acts on the end of a turn, which reaches this daemon only from
    // a worker registered here, and lasts only while one is.
    if (
      !this.droidRegistry.getDroidClient(sessionId) ||
      this.droidRegistry.isSessionClosing(sessionId)
    ) {
      throw new MetaError(
        'Goals are unavailable here: this host does not run the session, so it never sees its agent finish a turn.',
        { code: JsonRpcErrorCode.INVALID_REQUEST }
      );
    }
    // Hosts that share a Computer's sessions each run a worker of their
    // own for one, and exactly one of them owns the session's loops. A goal
    // set on any other would run beside the owner's, out of reach of a
    // Stop there.
    if (this.droidRegistry.isSessionHostedElsewhere(sessionId)) {
      throw new MetaError(
        "Goals are unavailable here: another host on this computer owns this session's loops. Set the goal in the session as that host runs it.",
        { code: JsonRpcErrorCode.INVALID_REQUEST }
      );
    }
    // An archive leaves the turn that is running to finish, and its agent
    // can still call. The settings file says so first: the archive writes
    // it before it ends the session's goal, and marks the registry only
    // after waiting for the session index.
    if (DroidRequestHandler.isSessionArchived(sessionId)) {
      throw new MetaError(
        'No goal was set: this session is archived. Tell the user it was not set, and that they can restore the session and ask again.',
        { code: JsonRpcErrorCode.INVALID_REQUEST }
      );
    }
  }

  private async handleCancelSessionGoal(
    context: IAuthedDaemonConnection,
    request: DaemonCancelSessionGoalRequest
  ): Promise<DaemonCancelSessionGoalResult> {
    const { sessionId, goalId } = request.params;
    // Only the id of the session's goal ends it: any other names a goal
    // that is over already, and nothing of the session's is touched.
    if (!this.droidRegistry.reachesSessionGoal(context, sessionId)) {
      return { cancelled: false };
    }
    return { cancelled: await this.sessionGoals.cancel(sessionId, goalId) };
  }

  private handleListCrons(
    context: IAuthedDaemonConnection,
    request: DaemonListCronsRequest
  ): DaemonListCronsResult {
    const { sessionId } = request.params;
    // A session's goal is listed with its timers, to a caller that reaches it.
    const goal =
      sessionId !== undefined &&
      this.droidRegistry.reachesSessionGoal(context, sessionId)
        ? this.sessionGoals.get(sessionId)
        : undefined;
    return {
      crons: this.cronRegistry.listCrons(request.params),
      ...(goal && { goal }),
    };
  }

  private async handleCreateCron(
    request: DaemonCreateCronRequest
  ): Promise<DaemonCreateCronResult> {
    if (!canMachineScheduleCrons(this.machineType)) {
      throw new MetaError(
        'Loops are unavailable in workspace sandboxes because they cannot be woken for scheduled runs.',
        {
          code: JsonRpcErrorCode.INVALID_REQUEST,
          reason: DaemonCronAdmissionFailureReason.WorkspaceSandbox,
        }
      );
    }
    const created = this.cronRegistry.createCron(request.params);
    this.cronRuntime.sync();
    const cron = this.cronRegistry.getCron(created.id) ?? created;
    if (request.params.runImmediately) {
      void this.cronRuntime.fireNow(created.id).catch((error) => {
        logException(error, '[Daemon] Failed to fire cron immediately', {
          externalId: created.id,
        });
      });
    }
    return { cron };
  }

  private handleUpdateCron(
    request: DaemonUpdateCronRequest
  ): DaemonUpdateCronResult {
    const { cronId, status, schedule, payload } = request.params;
    const existing = this.cronRegistry.getCron(cronId);
    const payloadPatch =
      payload && existing
        ? {
            payload: {
              ...existing.payload,
              ...(payload.prompt ? { prompt: payload.prompt } : {}),
            },
          }
        : {};
    // A new schedule or a resume from paused drops the stale anchors so the
    // runtime registers against the next future boundary instead of judging
    // the new schedule by a boundary that belonged to the old one or passed
    // while paused.
    const resumedSchedule =
      existing !== null && status === 'active' && existing.status === 'paused'
        ? existing.schedule
        : undefined;
    const reanchored = schedule ?? resumedSchedule;
    const schedulePatch = reanchored
      ? {
          ...reanchored,
          timezone: 'UTC' as const,
          nextRunAt: undefined,
          firstFireGuardUntil: undefined,
        }
      : undefined;
    // Resuming, rescheduling, or editing a loop is the user deciding it should
    // keep going, so its lifetime starts over; a pause is not, and the runtime
    // never renews on a fire.
    const touched =
      status === 'active' || schedule !== undefined || payload !== undefined;
    const expiresAt =
      existing && touched
        ? this.cronRegistry.sessionCronExpiresAt({
            source: existing.source,
            schedule: schedule ?? existing.schedule,
          })
        : undefined;
    const cron = this.cronRegistry.updateCron(cronId, {
      ...(status ? { status } : {}),
      ...(schedulePatch ? { schedule: schedulePatch } : {}),
      ...payloadPatch,
      ...(expiresAt ? { expiresAt } : {}),
    });
    this.cronRuntime.sync();
    return {
      cron: cron ? (this.cronRegistry.getCron(cron.id) ?? cron) : null,
    };
  }

  private handleDeleteCron(
    request: DaemonDeleteCronRequest
  ): DaemonDeleteCronResult {
    const deleted = this.cronRegistry.deleteCron(
      request.params.cronId,
      request.params.sessionId
    );
    this.cronRuntime.sync();
    return { deleted };
  }

  private static worktreeCreationOperation({
    baseBranch,
    baseOriginPull,
    branchMode,
    sessionId,
    worktreeInfo,
  }: {
    baseBranch: string | undefined;
    baseOriginPull: FetchedWorktreeBase | undefined;
    branchMode: WorktreeBranchMode;
    sessionId: string;
    worktreeInfo: WorktreeSessionInfo;
  }): QueuedLaunchOperation {
    const identity = getSessionLaunchOperationIdentity(
      'worktree-creation',
      sessionId
    );
    const copiedFrom = DroidRequestHandler.copiedBaseRef(
      worktreeInfo,
      baseBranch,
      baseOriginPull
    );
    const branchDetail =
      branchMode === WorktreeBranchMode.Existing && worktreeInfo.branch
        ? `Using existing branch ${worktreeInfo.branch}`
        : copiedFrom
          ? `Created branch ${worktreeInfo.branch} from ${copiedFrom}`
          : `Created branch ${worktreeInfo.branch}`;
    return {
      sessionId,
      ...identity,
      command:
        worktreeInfo.creationCommand ??
        formatShellCommand(['git', 'worktree', 'add', worktreeInfo.path]),
      summary: 'Create worktree',
      output: [`Worktree created at ${worktreeInfo.path}`, branchDetail].join(
        '\n'
      ),
      agentNotice: DroidRequestHandler.worktreeCreationNotice(
        worktreeInfo,
        baseBranch,
        baseOriginPull
      ),
    };
  }

  /**
   * Whether this launch cut the checkout's branch as a copy of the base rather
   * than checking the base branch out. Only a copy started from the origin
   * state the launch fetched, and only a copy is guaranteed to have no
   * counterpart on origin of its own; a checkout sitting on the base branch
   * still has that branch's own pull ahead of it. An unnamed branch (a
   * detached checkout) is not read as a copy: nothing says the pull is
   * settled, so it is left to the first turn.
   */
  private static cutBranchCopy(
    worktreeInfo: WorktreeSessionInfo | undefined,
    baseBranch: string | undefined
  ): boolean {
    return Boolean(
      baseBranch && worktreeInfo?.branch && worktreeInfo.branch !== baseBranch
    );
  }

  /**
   * What the checkout's branch was copied from, named as the ref the copy was
   * really cut from: the remote-tracking ref (`origin/main`) when this launch
   * fetched the base from origin first, and the local base branch otherwise.
   * That distinction is the whole report of a launch's pull from origin for a
   * copy — the copy starts from origin state, so there is no separate pull
   * step to show — and it is what keeps the card and the agent from crediting
   * a local branch the copy did not come from.
   *
   * Undefined when nothing was copied: a worktree that checked the base branch
   * out is named by that branch instead.
   */
  private static copiedBaseRef(
    worktreeInfo: WorktreeSessionInfo,
    baseBranch: string | undefined,
    baseOriginPull: FetchedWorktreeBase | undefined
  ): string | undefined {
    if (!DroidRequestHandler.cutBranchCopy(worktreeInfo, baseBranch)) {
      return undefined;
    }
    return baseOriginPull?.remoteRef ?? baseBranch;
  }

  /**
   * What the agent is told about the checkout it woke up in. Its cwd is the
   * only evidence a worktree session differs from an ordinary one, and
   * nothing names the branch the checkout was copied from, so both are stated
   * here rather than left to be inferred from a path shape.
   */
  private static worktreeCreationNotice(
    worktreeInfo: WorktreeSessionInfo,
    baseBranch: string | undefined,
    baseOriginPull: FetchedWorktreeBase | undefined
  ): QueuedLaunchOperation['agentNotice'] {
    const copiedFrom = DroidRequestHandler.copiedBaseRef(
      worktreeInfo,
      baseBranch,
      baseOriginPull
    );
    return {
      instruction:
        'This session runs in a git worktree: a checkout of the repository separate from the one the user started it from, with a working tree of its own. The user can see the worktree creation command but not this notice. Work in this checkout, and read the paths below as the ones your edits, commands, and commits apply to.',
      detail: [
        `Working directory: ${worktreeInfo.path}`,
        worktreeInfo.branch
          ? copiedFrom
            ? // The base is named only when the checkout cut a copy of it: a
              // worktree on an existing branch copied nothing.
              `Branch: ${worktreeInfo.branch}, copied from ${copiedFrom}`
            : `Branch: ${worktreeInfo.branch}`
          : undefined,
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  /**
   * What the agent is told when the daemon renames the branch its checkout is
   * on. The creation notice above named the branch the checkout was cut with,
   * and after a rename that name is gone: nothing else the agent can see says
   * so, so it would go on naming it in commits, pushes, and pull requests.
   */
  private static worktreeBranchRenameNotice(rename: {
    branch: string;
    previousBranch: string;
  }): NonNullable<QueuedLaunchOperation['agentNotice']> {
    return {
      instruction:
        'The branch this session works on has been renamed, now that the session has a title to name it after. Droid made the rename rather than the user, who can see the new name in the UI but not this notice. Read the name below as the one your commits, pushes, and pull requests apply to: it replaces the branch named earlier in this session, which no longer exists.',
      detail: `Branch: ${rename.branch}, renamed from ${rename.previousBranch}`,
    };
  }

  private emitOptimisticLaunchOperation(
    operation: QueuedLaunchOperation
  ): void {
    try {
      this.droidRegistry.broadcastOptimisticMessage({
        sessionId: operation.sessionId,
        requestId: operation.requestId,
        messages: [
          buildUserOnlyExecuteToolUseMessage({
            command: operation.command,
            createdAt: Date.now(),
            requestId: operation.requestId,
            summary: operation.summary,
          }),
        ],
        leadingOrder: operation.leadingOrder,
      });
    } catch (error) {
      logWarn('[Daemon] Could not report launch activity', {
        cause: error,
      });
    }
  }

  private emitLaunchOperationResult(operation: QueuedLaunchOperation): void {
    try {
      this.droidRegistry.broadcastOptimisticMessage({
        sessionId: operation.sessionId,
        requestId: operation.requestId,
        messages: DroidRequestHandler.buildLaunchOperationMessages(operation),
        leadingOrder: operation.leadingOrder,
      });
    } catch (error) {
      logWarn('[Daemon] Could not report launch result', {
        cause: error,
      });
    }
  }

  private reportWorktreeOperationProgress({
    baseBranch,
    baseOriginPull,
    branchMode,
    event,
    sessionId,
  }: {
    baseBranch: string | undefined;
    baseOriginPull: FetchedWorktreeBase | undefined;
    branchMode: WorktreeBranchMode;
    event: PrepareWorktreeProgressEvent;
    sessionId: string;
  }): void {
    switch (event.type) {
      case 'worktree-created':
        this.emitLaunchOperationResult(
          DroidRequestHandler.worktreeCreationOperation({
            sessionId,
            worktreeInfo: event.worktreeInfo,
            baseBranch,
            baseOriginPull,
            branchMode,
          })
        );
        break;
      case 'setup-script-started':
        this.emitOptimisticLaunchOperation(
          DroidRequestHandler.worktreeSetupScriptOperation(sessionId, event.run)
        );
        break;
      case 'setup-script-finished':
        this.emitLaunchOperationResult(
          DroidRequestHandler.worktreeSetupScriptOperation(sessionId, event.run)
        );
        break;
      default: {
        const exhaustiveCheck: never = event;
        return exhaustiveCheck;
      }
    }
  }

  /**
   * What the agent is told about a failed setup script. The user sees the
   * failed Execute result; the agent does not, so the failure is restated
   * rather than left to be discovered mid-task.
   */
  private static worktreeSetupFailureNotice(
    run: WorktreeSetupRunInfo
  ): QueuedLaunchOperation['agentNotice'] {
    if (!DroidRequestHandler.didSetupScriptFail(run)) {
      return undefined;
    }
    return {
      instruction:
        'This session runs in a new worktree whose setup script failed, so the checkout may be missing dependencies, tooling, or services that script installs. The user can see the failed Execute result but not this notice. Before you start on the request that follows, tell them the setup script failed and what it reported, and say whether you can work around it. The profile the script comes from is named below: read it if you need the script itself to work out what went wrong.',
      detail: [
        run.failureMessage ??
          `The setup script exited with code ${run.exitCode ?? -1}.`,
        // The script is a field of the profile rather than a file of its own,
        // so the profile is what the agent has to open to read or fix it.
        run.profilePath
          ? `It is the \`script\` field of the setup profile at ${run.profilePath}.`
          : undefined,
        run.output,
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  private static worktreeSetupScriptOperation(
    sessionId: string,
    run: WorktreeSetupRunInfo
  ): QueuedLaunchOperation {
    const identity = getSessionLaunchOperationIdentity(
      'worktree-setup-script',
      sessionId
    );
    const isError = DroidRequestHandler.didSetupScriptFail(run);
    const output =
      run.output ??
      run.failureMessage ??
      (run.exitCode === undefined
        ? undefined
        : `Process exited with code ${run.exitCode}`);
    return {
      sessionId,
      ...identity,
      command: run.script,
      summary: run.profileName
        ? `Run worktree setup script: ${run.profileName}`
        : 'Run worktree setup script',
      ...(output ? { output } : {}),
      ...(isError ? { isError: true } : {}),
    };
  }

  /**
   * A script that was killed before it could exit reports no exit code and no
   * output, so a missing failure message is the only evidence it succeeded.
   */
  private static didSetupScriptFail(run: WorktreeSetupRunInfo): boolean {
    return (
      run.failureMessage !== undefined ||
      (run.exitCode !== undefined && run.exitCode !== 0)
    );
  }

  private static buildLaunchOperationMessages(
    operation: QueuedLaunchOperation
  ): AppendMessagesParams['messages'] {
    const createdAt = Date.now();
    return [
      buildUserOnlyExecuteToolUseMessage({
        command: operation.command,
        createdAt,
        requestId: operation.requestId,
        summary: operation.summary,
      }),
      buildUserOnlyExecuteToolResultMessage({
        createdAt,
        isError: operation.isError,
        output: operation.output,
        requestId: operation.requestId,
      }),
    ];
  }

  private static async recordLaunchOperation(
    client: DroidClient,
    operation: QueuedLaunchOperation
  ): Promise<void> {
    try {
      await client.appendMessages(
        {
          messages: DroidRequestHandler.buildLaunchOperationMessages(operation),
        },
        operation.requestId
      );
    } catch (error) {
      logWarn('[Daemon] Could not record launch activity', {
        cause: error,
      });
    }
  }

  private static readonly gitProviders = new GitProviderCache(
    (command, cwd, options) =>
      GitProcess.runProcessWithStderr(command, cwd, options)
  );

  private static readonly pullRequestStatuses = new PullRequestStatusCache(
    (command, cwd, options) =>
      GitProcess.runProcessWithStderr(command, cwd, options),
    DroidRequestHandler.gitProviders
  );

  /**
   * The origin URL and default branch behind PR lookups, by checkout. Both
   * rarely change, so they outlive the sidebar and panel polls instead of
   * costing git processes on every one. A linked worktree can set its own
   * origin (`extensions.worktreeConfig`), so worktrees of one repository do
   * not share an answer.
   */
  private readonly checkoutRemotes = new BoundedExpiringMap<
    Promise<{ url: string | null; defaultBranch: string | undefined }>
  >(200);

  /**
   * Resolves the pull/merge request status for each requested subject. This is
   * the only request that spends network time on the provider CLI, so the diff
   * path stays local and the client decides when a fresh answer is worth it.
   */
  private async handleResolvePullRequestStatuses(
    request: DaemonResolvePullRequestStatusesRequest,
    options: { isSharedSessionMember: boolean }
  ): Promise<DaemonResolvePullRequestStatusesResult> {
    return {
      statuses: await Promise.all(
        request.params.lookups.map(
          async (lookup) => await this.resolvePullRequestLookup(lookup, options)
        )
      ),
    };
  }

  private async handleGetCheckoutMetadata(
    context: IAuthedDaemonConnection,
    request: DaemonGetCheckoutMetadataRequest
  ): Promise<DaemonGetCheckoutMetadataResult> {
    const { directories, subscriptionId, includePullRequest } = request.params;
    const worktreesRoot = await WorktreeLifecycleManager.resolveWorktreesRoot();
    const roots = new Map(
      [...new Set(directories)].map((cwd) => [
        cwd,
        resolveCheckoutRoot(cwd, worktreesRoot, {
          retryUnresolvedAfterMs: CHECKOUT_METADATA.unresolvedRootRetryMs,
        }),
      ])
    );
    const checkoutPaths = [
      ...new Set(
        [...roots.values()].filter((root): root is string => Boolean(root))
      ),
    ];
    await this.worktreeBranches.observe(
      `${context.connectionId}:${subscriptionId}`,
      checkoutPaths,
      { includePullRequest, isOpen: () => context.isOpen() }
    );
    DroidRequestHandler.pullRequestStatuses.pruneCheckoutQueue();
    const heads = await this.worktreeBranches.resolveHeads(checkoutPaths);
    const checkouts: DaemonGetCheckoutMetadataResult['checkouts'] = [];
    // Bound concurrency; cached/in-flight provider answers are shared across requests.
    for (
      let index = 0;
      index < checkoutPaths.length;
      index += CHECKOUT_METADATA.concurrency
    ) {
      const batch = await Promise.all(
        checkoutPaths
          .slice(index, index + CHECKOUT_METADATA.concurrency)
          .map(async (checkoutPath) => {
            const head = heads.get(checkoutPath);
            const branch = head?.branch;
            let pullRequest;
            let remoteIdentity;
            let pullRequestPending = false;
            if (includePullRequest && branch) {
              const remote = await this.resolveCheckoutRemote(checkoutPath);
              const params = {
                cwd: checkoutPath,
                branch,
                remoteUrl: remote.url,
              };
              remoteIdentity = crypto
                .createHash('sha256')
                .update(remote.url ?? '')
                .digest('hex');
              // Release PRs are opened from the default branch, so a lookup by
              // head branch would label every default-branch checkout with one.
              pullRequest =
                branch === remote.defaultBranch
                  ? { state: 'none' as const }
                  : DroidRequestHandler.pullRequestStatuses.readCheckout(
                      params
                    );
              if (!pullRequest) {
                pullRequestPending = true;
                // Sidebar labels must not wait for a network-bound provider process.
                void DroidRequestHandler.pullRequestStatuses.resolveCheckout({
                  ...params,
                  resolveEnvironment: () => this.getScmLaunchEnvironment(),
                  isRequested: () =>
                    this.worktreeBranches.hasPullRequestDemand(checkoutPath),
                });
              }
            }
            return {
              checkoutPath,
              branch,
              branchKnown: head?.branchKnown ?? false,
              detachedSha: head?.detachedSha,
              observedAt: Date.now(),
              remoteIdentity,
              pullRequest,
              pullRequestPending,
            };
          })
      );
      for (const [cwd, root] of roots) {
        const metadata = batch.find((entry) => entry.checkoutPath === root);
        if (metadata) checkouts.push({ cwd, ...metadata });
      }
    }
    for (const [cwd, root] of roots) {
      if (!root)
        checkouts.push({ cwd, branchKnown: false, observedAt: Date.now() });
    }
    return { checkouts };
  }

  private resolveCheckoutRemote(
    checkoutPath: string,
    { refresh = false }: { refresh?: boolean } = {}
  ): Promise<{ url: string | null; defaultBranch: string | undefined }> {
    if (refresh) this.checkoutRemotes.delete(checkoutPath);
    let lookup = this.checkoutRemotes.get(checkoutPath);
    if (!lookup) {
      // Neither command rejects, so a cached lookup cannot fail every poll
      // until it expires.
      lookup = Promise.all([
        GitProcess.runGitCommand(['remote', 'get-url', 'origin'], checkoutPath),
        DroidRequestHandler.readReleaseBranch(checkoutPath),
      ]).then(([url, defaultBranch]) => ({ url, defaultBranch }));
      this.checkoutRemotes.set(
        checkoutPath,
        lookup,
        Date.now() + CHECKOUT_METADATA.remoteTtlMs
      );
    }
    return lookup;
  }

  /**
   * The branch release PRs are opened from: the remote's published default,
   * even when it is not checked out here, or a conventional trunk only when
   * the remote publishes no `origin/HEAD`. Never rejects.
   */
  private static readReleaseBranch(
    checkoutPath: string
  ): Promise<string | undefined> {
    return getRemoteDefaultBranch(checkoutPath)
      .then((branch) => branch ?? getDefaultBranch(checkoutPath))
      .catch(() => undefined);
  }

  private async resolvePullRequestLookup(
    lookup: DaemonPullRequestLookup,
    { isSharedSessionMember }: { isSharedSessionMember: boolean }
  ): Promise<DaemonPullRequestStatusResult> {
    const { invalidate = false, reason, subject } = lookup;
    const unresolved = {
      subject,
      branch: null,
      status: null,
      resolvedAt: Date.now(),
      staleAfterMs: 0,
    };
    // A URL can name any repository the account's SCM credentials reach, not
    // only the session's. A member's client reads those requests through the
    // backend, as the member, when the daemon leaves them unanswered.
    if (
      isSharedSessionMember &&
      subject.kind === DaemonPullRequestSubjectKind.Url
    )
      return unresolved;

    const { sessionId } = subject;
    let cwd: string | undefined;
    try {
      // An idle session leaves the registry while its page stays open, so its
      // persisted directory stands in for the live one.
      cwd = await this.resolveSessionFolderWithoutLoading(
        sessionId,
        subject.cwd
      );
    } catch (error) {
      logWarn('[Daemon] Could not resolve a pull request lookup directory', {
        sessionId,
        errorName: getErrorName(error),
      });
      return unresolved;
    }
    if (!cwd) return unresolved;

    // Every session and window on a checkout shares its answer.
    const checkoutPath = resolveCheckoutRoot(cwd) ?? cwd;
    // A branch invalidation can follow a change to the remote or its default
    // branch, such as a push that set them, so it reads both again too. URL
    // lookups only need the remote's provider, so they leave that to the
    // request's branch lookup instead of rereading it once each.
    const remote = await this.resolveCheckoutRemote(checkoutPath, {
      refresh:
        invalidate && subject.kind === DaemonPullRequestSubjectKind.Branch,
    });
    const toResult = (
      branch: string | null,
      { record, resolvedAt, staleAfterMs }: PullRequestRecordEntry
    ): DaemonPullRequestStatusResult => {
      const status = projectPullRequestStatus(record);
      logInfo('[Daemon] ResolvePullRequestStatuses resolved a subject', {
        sessionId,
        reason: reason ?? 'unspecified',
        state: status.state,
      });
      return {
        subject,
        branch,
        status,
        record,
        resolvedAt,
        staleAfterMs,
        provider:
          record.provider ??
          DroidRequestHandler.gitProviders.read(remote.url)?.provider,
        remoteUrl: redactRemoteUrl(remote.url),
      };
    };

    if (subject.kind === DaemonPullRequestSubjectKind.Url) {
      return toResult(
        null,
        await DroidRequestHandler.pullRequestStatuses.resolveUrl({
          cwd: checkoutPath,
          invalidate,
          remoteUrl: remote.url,
          url: subject.url,
          resolveEnvironment: () => this.getScmLaunchEnvironment(),
        })
      );
    }

    // The branch comes from git rather than the caller so the answer always
    // describes what is checked out right now. A detached HEAD has no branch to
    // look up a request for.
    const branch = await GitProcess.runGitCommand(
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      cwd
    );
    if (!branch || branch === 'HEAD') return unresolved;

    // Release PRs are opened from the default branch, so a lookup by head
    // branch would label every default-branch checkout with one.
    if (branch === remote.defaultBranch) {
      // No lookup establishes an enterprise host's provider here, and the
      // client needs it to offer opening a request from this branch.
      await DroidRequestHandler.pullRequestStatuses.resolveRemote({
        cwd: checkoutPath,
        remoteUrl: remote.url,
        resolveEnvironment: () => this.getScmLaunchEnvironment(),
      });
      return {
        ...toResult(branch, {
          record: { state: DaemonPullRequestState.None },
          resolvedAt: Date.now(),
          staleAfterMs: CHECKOUT_METADATA.remoteTtlMs,
        }),
        isDefaultBranch: true,
      };
    }

    const entry = await DroidRequestHandler.pullRequestStatuses.resolve({
      cwd: checkoutPath,
      branch,
      remoteUrl: remote.url,
      resolveEnvironment: () => this.getScmLaunchEnvironment(),
      invalidate,
    });
    return { ...toResult(branch, entry), isDefaultBranch: false };
  }

  /**
   * Runs a git command that writes the index, retrying while another process
   * holds `.git/index.lock` (the CLI's `git status` prefetch, an agent's shell
   * command, the user's own terminal, editors).
   */
  private static async runMutatingGitCommand(
    args: string[],
    cwd: string,
    options?: GitCommandOptions
  ): Promise<ProcessResult> {
    return await retryOnGitIndexLock(args, () =>
      options === undefined
        ? GitProcess.runGitCommandWithStderr(args, cwd)
        : GitProcess.runGitCommandWithStderr(args, cwd, undefined, options)
    );
  }

  private async handleListGitBranches(
    request: DaemonListGitBranchesRequest
  ): Promise<DaemonListGitBranchesResult> {
    const validation = await validateWorkingDirectory(request.params.cwd);
    if (!validation.isValid) {
      return {
        isGitRepository: false,
        branches: [],
        currentBranch: null,
      };
    }

    const cwd = validation.resolvedPath ?? request.params.cwd;
    const gitDir = await GitProcess.runGitCommand(
      ['rev-parse', '--git-dir'],
      cwd
    );
    if (!gitDir) {
      return {
        isGitRepository: false,
        branches: [],
        currentBranch: null,
      };
    }

    const [branchesOutput, currentBranch, remoteDefaultBranch, worktrees] =
      await Promise.all([
        GitProcess.runGitCommand(
          ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
          cwd
        ),
        GitProcess.runGitCommand(['branch', '--show-current'], cwd),
        getRemoteDefaultBranch(cwd),
        listWorktrees(cwd),
      ]);
    const branches = (branchesOutput ?? '')
      .split('\n')
      .map((branch) => branch.trim())
      .filter(Boolean);
    // `branch --show-current` prints nothing on a detached HEAD, and an unborn
    // branch still prints its name, so only a detached HEAD asks for the commit.
    const detachedHeadCommit = currentBranch
      ? null
      : await GitProcess.runGitCommand(['rev-parse', '--short', 'HEAD'], cwd);
    const localBranches = new Set(branches);
    const originBranchState =
      request.params.includeOriginBranches === true
        ? this.getCachedOriginBranches(cwd)
        : { branches: [], pending: false };
    const originBranches = originBranchState.branches.filter(
      (branch) => !localBranches.has(branch)
    );
    // Picked from the list just read, so it is a branch that exists here by
    // construction — no ref lookup per candidate, and nothing left to re-check.
    const defaultBranch = pickDefaultBranch(branches, remoteDefaultBranch);
    const normalizedCwd = normalizeWorktreePath(
      resolveCheckoutRoot(cwd) ?? cwd
    );
    const hasOccupiedLinkedWorktree = worktrees.some(
      (worktree) =>
        worktree.branch?.startsWith('refs/heads/') &&
        normalizeWorktreePath(worktree.path) !== normalizedCwd
    );
    const resolveManagedWorktreeConflicts = hasOccupiedLinkedWorktree;
    let indexedSessions: SessionIndexEntry[] = [];
    let liveSessions: ReturnType<
      typeof this.droidRegistry.getAllSessionsWithStates
    > = [];
    if (resolveManagedWorktreeConflicts) {
      try {
        indexedSessions = await sessionIndexCache.getAll();
      } catch (error) {
        logWarn(
          '[Daemon] Failed to resolve managed worktrees while listing branches',
          {
            errorName: getErrorName(error),
          }
        );
      }
      liveSessions = this.droidRegistry.getAllSessionsWithStates();
    }
    const checkedOutBranches = worktrees.flatMap((worktree) => {
      if (!worktree.branch?.startsWith('refs/heads/')) {
        return [];
      }
      const isCurrentWorktree =
        normalizeWorktreePath(worktree.path) === normalizedCwd;
      const managedWorktreeConflict =
        isCurrentWorktree || !resolveManagedWorktreeConflicts
          ? undefined
          : this.worktrees.resolveManagedWorktreeConflict({
              indexedSessions,
              liveSessions,
              worktreePath: worktree.path,
            });
      return [
        {
          branch: normalizeBranchName(worktree.branch),
          path: worktree.path,
          ...(managedWorktreeConflict
            ? { conflict: managedWorktreeConflict }
            : {}),
        },
      ];
    });

    return {
      isGitRepository: true,
      branches: [
        ...(defaultBranch
          ? [
              defaultBranch,
              ...branches.filter((branch) => branch !== defaultBranch),
            ]
          : branches),
        ...originBranches,
      ],
      originBranches,
      ...(originBranchState.pending ? { originBranchesPending: true } : {}),
      currentBranch: currentBranch || null,
      ...(detachedHeadCommit ? { detachedHeadCommit } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
      ...(checkedOutBranches.length > 0 ? { checkedOutBranches } : {}),
    };
  }

  /**
   * Reads the last fetched origin branch list and starts a refresh without
   * awaiting it. A caller polls only while `pending` is true, so local branch
   * discovery never waits on network I/O.
   */
  private getCachedOriginBranches(cwd: string): {
    branches: string[];
    pending: boolean;
  } {
    const cacheKey = resolveRepoRoot(cwd) ?? cwd;
    const cached = this.originBranchCache.get(cacheKey);
    if (
      (cached === undefined ||
        Date.now() - cached.refreshedAt >= ORIGIN_BRANCH_CACHE_TTL_MS) &&
      !this.originBranchFetches.has(cacheKey)
    ) {
      const refresh = this.refreshOriginBranches(
        cwd,
        cacheKey,
        cached?.branches ?? []
      )
        .catch((error) => {
          // Remote discovery is advisory. The branch picker keeps its local
          // result when origin is unavailable.
          logWarn('[Daemon] Failed to refresh origin branches', {
            type: 'git_branch_list',
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
          // Keep the last complete answer visible while origin is temporarily
          // unavailable. Re-stamping it also prevents every branch-list poll
          // from immediately retrying the same failed network request.
          this.writeOriginBranchCache(cacheKey, cached?.branches ?? []);
        })
        .finally(() => {
          if (this.originBranchFetches.get(cacheKey) === refresh) {
            this.originBranchFetches.delete(cacheKey);
          }
        });
      this.originBranchFetches.set(cacheKey, refresh);
    }

    return {
      branches: cached?.branches ?? [],
      pending: this.originBranchFetches.has(cacheKey),
    };
  }

  private async refreshOriginBranches(
    cwd: string,
    cacheKey: string,
    fallbackBranches: string[]
  ): Promise<void> {
    const fetchResult = await GitProcess.runGitCommandWithStderr(
      ['ls-remote', '--heads', 'origin'],
      cwd,
      undefined,
      { nonInteractive: true, timeoutMs: GIT_NETWORK_TIMEOUT_MS }
    );
    if (fetchResult.exitCode !== 0) {
      this.writeOriginBranchCache(cacheKey, fallbackBranches);
      return;
    }

    const branches = fetchResult.stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/, 2)[1])
      .filter((ref): ref is string => ref?.startsWith('refs/heads/') === true)
      .map((ref) => ref.slice('refs/heads/'.length));
    this.writeOriginBranchCache(cacheKey, branches);
  }

  private writeOriginBranchCache(cacheKey: string, branches: string[]): void {
    this.originBranchCache.set(cacheKey, {
      branches,
      refreshedAt: Date.now(),
    });
  }

  /** Line totals of `git diff --numstat` output, ignoring binary (`-`) rows. */
  private static sumDiffNumstat(numstat: string | null): {
    additions: number;
    deletions: number;
  } {
    let additions = 0;
    let deletions = 0;
    for (const line of numstat?.split('\n') ?? []) {
      const [added = 0, deleted = 0] = line
        .split('\t')
        .map((value) => Number.parseInt(value, 10) || 0);
      additions += added;
      deletions += deleted;
    }
    return { additions, deletions };
  }

  private static async getWorkingTreeStats(cwd: string): Promise<{
    changedFiles: number;
    additions: number;
    deletions: number;
    untrackedFiles: number;
  }> {
    const [status, numstat] = await Promise.all([
      GitProcess.runGitCommand(['status', '--porcelain'], cwd),
      GitProcess.runGitCommand(['diff', 'HEAD', '--numstat'], cwd),
    ]);

    const statusLines = status?.split('\n').filter(Boolean) ?? [];
    const untrackedLines = statusLines.filter((line) => line.startsWith('??'));

    return {
      // Counted alongside the numstat totals above, which only see tracked
      // files, so untracked files stay in their own count instead of being
      // reported twice.
      changedFiles: statusLines.length - untrackedLines.length,
      ...DroidRequestHandler.sumDiffNumstat(numstat),
      untrackedFiles: untrackedLines.length,
    };
  }

  /** Read deletion stats using cleanup's setup-output exclusions. */
  private static async getWorktreeDeletionStats(worktreePath: string): Promise<{
    changedFiles: number;
    additions: number;
    deletions: number;
    untrackedFiles: number;
  }> {
    const [workState, numstat] = await Promise.all([
      getWorktreeUserWorkState(worktreePath),
      GitProcess.runGitCommand(['diff', 'HEAD', '--numstat'], worktreePath),
    ]);

    return {
      changedFiles: workState.tracked.length,
      ...DroidRequestHandler.sumDiffNumstat(numstat),
      untrackedFiles: workState.userUntracked.length,
    };
  }

  private async handleCheckoutGitBranch(
    request: DaemonCheckoutGitBranchRequest
  ): Promise<DaemonCheckoutGitBranchResult> {
    const { branch, create, createFromOrigin, resolution } = request.params;
    const validatedBranch = validateGitRef(branch, 'branch');
    const validation = await validateWorkingDirectory(request.params.cwd);
    if (!validation.isValid) {
      throw new InvalidSessionCwdError(
        request.params.cwd,
        validation.error ?? 'Invalid working directory'
      );
    }

    const cwd = validation.resolvedPath ?? request.params.cwd;
    const gitDir = await GitProcess.runGitCommand(
      ['rev-parse', '--git-dir'],
      cwd
    );
    if (!gitDir) {
      throw new MetaError('This working directory is not a Git repository');
    }

    if (create && createFromOrigin) {
      throw new MetaError(
        'A branch cannot be created from HEAD and origin at the same time'
      );
    }

    if (create) {
      const refValidation = await GitProcess.runGitCommandWithStderr(
        ['check-ref-format', '--branch', validatedBranch],
        cwd
      );
      if (refValidation.exitCode !== 0) {
        throw new MetaError(
          refValidation.stderr || `Invalid branch name: ${validatedBranch}`
        );
      }
    } else if (createFromOrigin) {
      const fetchStatus = await DroidRequestHandler.fetchRemoteBranchStatus(
        { remote: 'origin', remoteBranch: validatedBranch },
        cwd
      );
      if (fetchStatus === 'unreachable') {
        throw new MetaError('Could not reach origin', {
          branch: validatedBranch,
        });
      }
      if (fetchStatus === 'no_remote') {
        throw new MetaError('Origin branch not found', {
          branch: validatedBranch,
        });
      }
      const remoteBranch = await GitProcess.runGitCommand(
        ['show-ref', '--verify', `refs/remotes/origin/${validatedBranch}`],
        cwd
      );
      if (!remoteBranch) {
        throw new MetaError('Origin branch not found', {
          branch: validatedBranch,
        });
      }
    } else {
      const existingBranch = await GitProcess.runGitCommand(
        ['show-ref', '--verify', `refs/heads/${validatedBranch}`],
        cwd
      );
      if (!existingBranch) {
        throw new MetaError('Branch not found', {
          branch: validatedBranch,
        });
      }
    }

    const resolveManagedWorktreeConflicts = !create;
    if (resolveManagedWorktreeConflicts && resolution !== undefined) {
      const managedWorktreeConflict =
        await this.resolveManagedWorktreeBranchConflict({
          branch: validatedBranch,
          cwd,
        });
      if (managedWorktreeConflict) {
        throw new ManagedWorktreeBranchConflictError(managedWorktreeConflict);
      }
    }

    if (resolution === 'stash') {
      const stashResult = await DroidRequestHandler.runMutatingGitCommand(
        [
          'stash',
          'push',
          '--include-untracked',
          '-m',
          `Factory: switch to ${validatedBranch}`,
        ],
        cwd
      );
      if (stashResult.exitCode !== 0) {
        throw new MetaError(stashResult.stderr || 'Failed to stash changes');
      }
    } else if (resolution === 'commit') {
      const currentBranch =
        (await GitProcess.runGitCommand(['branch', '--show-current'], cwd)) ||
        'HEAD';
      const addResult = await DroidRequestHandler.runMutatingGitCommand(
        ['add', '-A'],
        cwd
      );
      if (addResult.exitCode !== 0) {
        throw new MetaError(addResult.stderr || 'Failed to stage changes');
      }

      const message = `WIP - preserved changes from switching from ${currentBranch} to ${validatedBranch}`;
      const commitResult = await DroidRequestHandler.runMutatingGitCommand(
        ['commit', '-m', message],
        cwd
      );
      if (commitResult.exitCode !== 0) {
        throw new MetaError(commitResult.stderr || 'Failed to commit changes');
      }
    }

    const checkoutArgs = create
      ? ['checkout', '-b', validatedBranch]
      : createFromOrigin
        ? [
            'checkout',
            '-b',
            validatedBranch,
            '--track',
            `origin/${validatedBranch}`,
          ]
        : ['checkout', validatedBranch];
    let checkoutResult = await DroidRequestHandler.runMutatingGitCommand(
      checkoutArgs,
      cwd
    );
    if (
      createFromOrigin &&
      checkoutResult.exitCode !== 0 &&
      isUnmappedTrackingStartPointError(checkoutResult.stderr)
    ) {
      // A shallow clone maps only the branch it cloned, so the fetch above
      // made the remote-tracking ref but not an upstream Git will accept.
      logWarn(
        '[Daemon] Adding missing fetch mapping before retrying checkout',
        { type: 'git_branch_checkout' }
      );
      await addRemoteBranchFetchMapping(cwd, 'origin', validatedBranch);
      checkoutResult = await DroidRequestHandler.runMutatingGitCommand(
        checkoutArgs,
        cwd
      );
    }
    if (checkoutResult.exitCode !== 0) {
      if (
        resolution === undefined &&
        CHECKOUT_BLOCKED_BY_LOCAL_CHANGES_PATTERN.test(checkoutResult.stderr)
      ) {
        const stats = await DroidRequestHandler.getWorkingTreeStats(cwd);
        // Both resolutions always take untracked files along, so the count is
        // reported whenever any exist rather than only when they block checkout.
        return {
          status: 'needs_resolution',
          message: checkoutResult.stderr,
          ...stats,
        };
      }

      if (resolveManagedWorktreeConflicts) {
        const managedWorktreeConflict =
          await this.resolveManagedWorktreeBranchConflict({
            branch: validatedBranch,
            cwd,
          });
        if (managedWorktreeConflict) {
          throw new ManagedWorktreeBranchConflictError(managedWorktreeConflict);
        }
      }

      throw new MetaError(
        checkoutResult.stderr ||
          `Failed to check out branch: ${validatedBranch}`
      );
    }

    // Every client showing this checkout as a project is naming the branch it
    // just left, including the one that asked for the switch: its own session
    // list is not refetched by a checkout.
    await this.worktreeBranches.refresh(cwd);

    return {
      status: 'checked_out',
      currentBranch: validatedBranch,
    };
  }

  private async resolveManagedWorktreeBranchConflict({
    branch,
    cwd,
  }: {
    branch: string;
    cwd: string;
  }): Promise<DaemonCheckoutGitBranchConflictData | undefined> {
    try {
      const normalizedCwd = normalizeWorktreePath(
        resolveCheckoutRoot(cwd) ?? cwd
      );
      const occupiedWorktree = (await listWorktrees(cwd)).find(
        (worktree) =>
          worktree.branch === `refs/heads/${branch}` &&
          normalizeWorktreePath(worktree.path) !== normalizedCwd
      );
      if (!occupiedWorktree) {
        return undefined;
      }

      return this.worktrees.resolveManagedWorktreeConflict({
        indexedSessions: await sessionIndexCache.getAll(),
        worktreePath: occupiedWorktree.path,
      });
    } catch (error) {
      logWarn('[Daemon] Failed to resolve a managed worktree branch conflict', {
        errorName: getErrorName(error),
      });
      return undefined;
    }
  }

  /**
   * Resolves what a branch actually tracks, so a branch whose upstream is
   * `origin/dev` or lives on a non-`origin` remote is compared against (and
   * pulled from) the ref the user configured rather than a same-named guess.
   *
   * Falls back to `origin/<branch>` when the branch has no upstream, which is
   * the common case for a branch that was just created locally.
   */
  private static async resolveBranchUpstream(
    branch: string,
    cwd: string
  ): Promise<GitBranchUpstream> {
    const [remote, mergeRef] = await Promise.all([
      GitProcess.runGitCommand(
        ['config', '--get', `branch.${branch}.remote`],
        cwd
      ),
      GitProcess.runGitCommand(
        ['config', '--get', `branch.${branch}.merge`],
        cwd
      ),
    ]);

    if (!remote || !mergeRef?.startsWith('refs/heads/')) {
      return { remote: 'origin', remoteBranch: branch };
    }

    // Config is user-writable, so it gets the same ref validation as anything
    // that arrives over the wire before it reaches a git argument.
    try {
      return {
        remote: validateGitRef(remote, 'remote'),
        remoteBranch: validateGitRef(
          mergeRef.slice('refs/heads/'.length),
          'branch'
        ),
      };
    } catch (error) {
      logWarn('[Daemon] Ignoring an unusable branch upstream', {
        type: 'git_branch_divergence',
        cause: error,
      });
      return { remote: 'origin', remoteBranch: branch };
    }
  }

  /**
   * Refreshes `refs/remotes/<remote>/<branch>` without touching any other ref.
   * `--no-write-fetch-head` keeps the fetch out of FETCH_HEAD so it cannot
   * disturb a concurrent merge/pull the user is running by hand.
   *
   * Runs under the session-start deadline, ORIGIN_PULL_FETCH_TIMEOUT_MS: the
   * base a new worktree is cut from can be days behind origin.
   *
   * Returns false when the remote has no such branch, when there is no such
   * remote, and when the remote could not be reached at all; callers that need
   * to tell those apart should use `fetchRemoteBranchStatus`.
   */
  private static async fetchRemoteBranch(
    upstream: GitBranchUpstream,
    cwd: string
  ): Promise<boolean> {
    return (
      DroidRequestHandler.remoteBranchFetchStatus(
        await DroidRequestHandler.runRemoteBranchFetch(
          upstream,
          cwd,
          ORIGIN_PULL_FETCH_TIMEOUT_MS
        )
      ) === 'fetched'
    );
  }

  private static async fetchRemoteBranchStatus(
    upstream: GitBranchUpstream,
    cwd: string
  ): Promise<RemoteBranchFetchStatus> {
    return DroidRequestHandler.remoteBranchFetchStatus(
      await DroidRequestHandler.runRemoteBranchFetch(
        upstream,
        cwd,
        GIT_NETWORK_TIMEOUT_MS
      )
    );
  }

  private static runRemoteBranchFetch(
    { remote, remoteBranch }: GitBranchUpstream,
    cwd: string,
    timeoutMs: number
  ): Promise<ProcessResult> {
    return GitProcess.runGitCommandWithStderr(
      [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '-q',
        remote,
        `+refs/heads/${remoteBranch}:refs/remotes/${remote}/${remoteBranch}`,
      ],
      cwd,
      undefined,
      { nonInteractive: true, timeoutMs }
    );
  }

  private static remoteBranchFetchStatus(
    result: ProcessResult
  ): RemoteBranchFetchStatus {
    if (result.exitCode === 0) {
      return 'fetched';
    }

    // git exits 128 both for "there is nothing there to fetch" and for
    // transport failures, so the message is the only signal for which one
    // happened. `couldn't find remote ref` is a reachable remote without the
    // branch; `does not appear to be a git repository` is what an unconfigured
    // or deleted remote yields. Everything else — an unresolvable host, a
    // refused key, a timeout — is a remote we could not reach. `Could not read
    // from remote repository` cannot be used to tell them apart, because git
    // prints it for both.
    return /couldn't find remote ref|does not appear to be a git repository|no such remote/i.test(
      result.stderr
    )
      ? 'no_remote'
      : 'unreachable';
  }

  /**
   * Refreshes the remote-tracking ref of the branch a new worktree will be
   * based on. A branch copy uses that ref only when it contains every local
   * commit; otherwise it starts from the selected local branch so pulling
   * cannot discard unpublished work. An origin-only selection always uses the
   * fetched ref because no local branch exists to preserve.
   *
   * Returns undefined when the base has no reachable remote counterpart or
   * when its local branch has unique commits. Both are standing conditions
   * of the checkout, not something this launch did, so the skip is silent.
   */
  private static async fetchWorktreeBaseFromOrigin(
    cwd: string,
    baseBranch: string,
    { forceRemote = false }: { forceRemote?: boolean } = {}
  ): Promise<FetchedWorktreeBase | undefined> {
    const upstream = await DroidRequestHandler.resolveBranchUpstream(
      baseBranch,
      cwd
    );
    if (!(await DroidRequestHandler.fetchRemoteBranch(upstream, cwd))) {
      return undefined;
    }
    const remoteRef = `${upstream.remote}/${upstream.remoteBranch}`;
    if (!forceRemote) {
      const localRef = `refs/heads/${baseBranch}`;
      const localBranchExists = await GitProcess.runGitCommand(
        ['rev-parse', '--verify', localRef],
        cwd
      );
      if (localBranchExists) {
        const localOnlyCommitCount = await GitProcess.countCommits({
          cwd,
          fromRef: `refs/remotes/${remoteRef}`,
          toRef: localRef,
        });
        if (localOnlyCommitCount === undefined || localOnlyCommitCount > 0) {
          return undefined;
        }
      }
    }
    return { startRef: `refs/remotes/${remoteRef}`, remoteRef };
  }

  /**
   * Pulls the checked-out branch from its upstream before a turn starts.
   *
   * Returns the outcome of a pull that was attempted — carrying the git
   * output when it failed, so the caller can hand the failure to the agent —
   * and undefined when there was nothing to pull (not a repo, detached HEAD,
   * no remote ref).
   *
   * Only a pull that was attempted is worth a word to the user, and only one
   * that failed is worth a word to the agent. Everything in that last group is
   * a standing condition of the checkout rather than something that went
   * wrong on this turn, the branch dropdown's origin indicator already reports
   * it, and with the setting left on it would otherwise repeat itself at the
   * head of every session. A remote that could not be reached, or not within
   * the fetch's deadline, is a failure: the session was asked to start from
   * origin's state and is starting without it.
   *
   * The fetch runs first under its own, longer deadline, so a slow remote is
   * stopped before the checkout is touched. The pull that follows has nothing
   * left to download.
   *
   * `onPullStarted` fires once the fetch has found a counterpart on origin and
   * the checkout is about to be updated, which is the first moment a running
   * card is true.
   */
  private static async pullBranchFromOrigin(
    cwd: string,
    {
      onPullStarted,
      skipFetch = false,
    }: {
      onPullStarted?: (command: string) => void;
      skipFetch?: boolean;
    } = {}
  ): Promise<OriginPullOutcome | undefined> {
    const gitDir = await GitProcess.runGitCommand(
      ['rev-parse', '--git-dir'],
      cwd
    );
    if (!gitDir) {
      return undefined;
    }

    const branch = await GitProcess.runGitCommand(
      ['branch', '--show-current'],
      cwd
    );
    if (!branch) {
      return undefined;
    }

    const upstream = await DroidRequestHandler.resolveBranchUpstream(
      branch,
      cwd
    );
    const command = formatShellCommand([
      'git',
      'pull',
      upstream.remote,
      upstream.remoteBranch,
    ]);
    const startedAt = Date.now();

    if (!skipFetch) {
      const fetch = await DroidRequestHandler.runRemoteBranchFetch(
        upstream,
        cwd,
        ORIGIN_PULL_FETCH_TIMEOUT_MS
      );
      const fetchStatus = DroidRequestHandler.remoteBranchFetchStatus(fetch);
      if (fetchStatus === 'no_remote') {
        return undefined;
      }
      if (fetchStatus === 'unreachable') {
        return DroidRequestHandler.originPullFailure({
          command,
          result: fetch,
          startedAt,
          step: 'fetch',
        });
      }
    }

    onPullStarted?.(command);

    // Counted against the freshly fetched ref before the pull moves HEAD, so
    // the number is what the pull is about to bring in.
    const commitCount = await GitProcess.countCommits({
      cwd,
      fromRef: 'HEAD',
      toRef: `refs/remotes/${upstream.remote}/${upstream.remoteBranch}`,
    });

    // Named by remote and branch rather than by the ref the fetch refreshed:
    // only then does a rebasing pull find its fork point, so commits a force
    // push removed from the remote are not replayed onto the branch.
    const update = await DroidRequestHandler.runMutatingGitCommand(
      ['pull', upstream.remote, upstream.remoteBranch],
      cwd,
      { nonInteractive: true, timeoutMs: ORIGIN_PULL_UPDATE_TIMEOUT_MS }
    );
    if (update.exitCode !== 0) {
      return DroidRequestHandler.originPullFailure({
        command,
        result: update,
        startedAt,
        step: 'update',
      });
    }

    logInfo('[Daemon] Pulled from origin', {
      type: 'git_pull_on_session_start',
      durationMs: Date.now() - startedAt,
    });
    return {
      command,
      ...(commitCount !== undefined ? { commitCount } : {}),
    };
  }

  /**
   * The outcome of a session-start pull that did not finish. Logged without
   * git's output, which names branches and hosts; the output goes only to the
   * transcript and the agent.
   */
  private static originPullFailure({
    command,
    result,
    startedAt,
    step,
  }: {
    command: string;
    result: ProcessResult;
    startedAt: number;
    step: 'fetch' | 'update';
  }): OriginPullOutcome {
    logWarn('[Daemon] Pull from origin failed', {
      type: 'git_pull_on_session_start',
      step,
      outcome: result.timedOut ? 'timed_out' : 'failed',
      exitCode: result.exitCode,
      durationMs: Date.now() - startedAt,
    });

    if (result.timedOut) {
      return {
        command,
        failure:
          step === 'fetch'
            ? `\`${command}\` was stopped after fetching from origin for ${ORIGIN_PULL_FETCH_TIMEOUT_MS / 1000} seconds. The checkout was not changed, so this session started without the latest changes from origin.`
            : `\`${command}\` was stopped after updating the checkout for ${ORIGIN_PULL_UPDATE_TIMEOUT_MS / 1000} seconds, so the update may be incomplete. Check \`git status\` before relying on the checkout.`,
      };
    }

    // Remote URLs in git's output can carry a token (*************************
    // and this text is handed to the model verbatim. A conflicted pull lists
    // its conflicts on stdout, after the fetch summary on stderr.
    const output = scrubSecrets(
      [result.stderr, result.stdout].filter(Boolean).join('\n') ||
        'git produced no output.'
    );
    const summary =
      step === 'fetch'
        ? `\`${command}\` could not fetch from origin while starting this session (exit code ${result.exitCode}). The checkout was not changed.`
        : `\`${command}\` failed while starting this session (exit code ${result.exitCode}).`;
    const failure = [
      summary,
      output.length > ORIGIN_PULL_OUTPUT_LIMIT
        ? `${output.slice(0, ORIGIN_PULL_OUTPUT_LIMIT)}\n… [git output truncated]`
        : output,
    ].join('\n\n');
    return { command, failure };
  }

  private static originPullOperation({
    command,
    outcome,
    sessionId,
  }: {
    command: string;
    outcome?: OriginPullOutcome;
    sessionId: string;
  }): QueuedLaunchOperation {
    const identity = getSessionLaunchOperationIdentity(
      'origin-pull',
      sessionId
    );
    const agentNotice =
      outcome?.failure === undefined
        ? undefined
        : originPullFailureNotice(outcome.failure);
    const output =
      outcome?.failure ??
      (outcome?.commitCount === undefined
        ? undefined
        : outcome.commitCount === 0
          ? 'Local branch was already in sync with origin'
          : `Pulled ${outcome.commitCount} ${
              outcome.commitCount === 1 ? 'commit' : 'commits'
            } from origin`);
    return {
      sessionId,
      ...identity,
      command,
      summary: 'Pull latest changes from origin',
      ...(output ? { output } : {}),
      ...(outcome?.failure ? { isError: true } : {}),
      ...(agentNotice ? { agentNotice } : {}),
    };
  }

  /**
   * Hands the agent one thing the daemon did to its session, as its own
   * LLM-only message. The user sees it as an Execute result or as a branch
   * line the daemon moved; the agent does not, so anything it must account for
   * restated here. Prepending this to the user's text instead would erase
   * their prompt from the transcript: both the CLI and the frontend drop a
   * whole text block that carries a `<system-reminder>`, not just the tagged
   * part.
   *
   * Best-effort, like the events it reports: a notice that cannot be delivered
   * must not fail the launch or the rename it describes.
   */
  private static async sendAgentNotice(
    client: DroidClient,
    notice: NonNullable<QueuedLaunchOperation['agentNotice']>,
    logMetadata: {
      type: string;
      sessionId?: string;
    }
  ): Promise<void> {
    try {
      await client.addUserMessage({
        text: formatAgentNotice(notice),
        skipAgentLoop: true,
        visibility: MessageVisibility.LLMOnly,
      });
    } catch (error) {
      logWarn('[Daemon] Could not hand a notice to the agent', {
        ...logMetadata,
        errorName: getErrorName(error),
      });
    }
  }

  /**
   * The ledger can name a child before its transcript exists, or one another
   * organization owns, so each is listed only if a history read would answer
   * for it. One child at a time, so a long ledger never holds a transcript
   * open per child.
   */
  private async handleListSubagentSessionIds(
    request: DaemonListSubagentSessionIdsRequest,
    orgVisibility: ActiveOrgVisibility
  ): Promise<DaemonListSubagentSessionIdsResult> {
    const sessionIds: string[] = [];
    for (const id of await this.listSubagentSessionIds(
      request.params.sessionId
    )) {
      if (
        await DroidRequestHandler.isSessionHistoryReadable(orgVisibility, id)
      ) {
        sessionIds.push(id);
      }
    }
    return { sessionIds };
  }

  /**
   * Synchronous on purpose: admission orders an id's requests only until each
   * is admitted, and this method has no lane, so an await here would let a
   * release that arrived after this observe run first and remove nothing,
   * leaving the connection enrolled with its SDK slot free. Every disk read is
   * in admission. Reading the registry and inserting in one step means a
   * worker that ends meanwhile either ends this observation with its notice
   * or is already gone and refuses it. A connection the daemon opened for a
   * worker is refused: it receives only a filtered subset of the session's
   * frames, which observation would widen.
   */
  private handleObserveSession(
    context: IAuthedDaemonConnection,
    request: DaemonObserveSessionRequest
  ): DaemonObserveSessionResult {
    const { sessionId, observe } = request.params;
    if (!observe) {
      this.droidRegistry.unobserveSession(sessionId, context);
      return { observing: false };
    }
    if (context.sourceSessionId !== undefined) {
      throw new MetaError('Only a client connection can observe a session', {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        sessionId,
      });
    }
    return {
      observing: this.droidRegistry.observeSession(sessionId, context),
    };
  }

  /**
   * An agent with a session on this machine goes by that session's title,
   * where a person's rename lands. The orchestrator's record has a rename on
   * another machine once the client that made it records it here, or the
   * orchestrator learns of it.
   */
  private async handleGetMissionAgentRoster(
    request: DaemonGetMissionAgentRosterRequest
  ): Promise<DaemonGetMissionAgentRosterResult> {
    const records = readMissionAgentRoster(request.params.sessionId);
    const localTitles = new Map<string, string>();
    if (records.size > 0) {
      try {
        for (const session of await sessionIndexCache.getAll()) {
          const title = session.title?.trim();
          if (title && records.has(session.sessionId)) {
            localTitles.set(session.sessionId, title);
          }
        }
      } catch (error) {
        logWarn('[Daemon] Could not read local titles for the agent roster', {
          errorName: getErrorName(error),
        });
      }
    }
    return {
      agents: [...records].map(([sessionId, { title }]) => ({
        sessionId,
        title: localTitles.get(sessionId) ?? title,
      })),
    };
  }

  /**
   * A person renamed one of the mission's agents on the agent's own machine;
   * the client that renamed it tells the orchestrator's machine here.
   */
  private handleRecordMissionAgentTitle({
    params,
  }: DaemonRecordMissionAgentTitleRequest): DaemonRecordMissionAgentTitleResult {
    return {
      recorded: recordMissionAgentUserTitle({
        missionId: params.sessionId,
        agentSessionId: params.agentSessionId,
        title: params.title,
      }),
    };
  }

  private async handleGetFolderStarterSignals(
    request: DaemonGetFolderStarterSignalsRequest
  ): Promise<DaemonGetFolderStarterSignalsResult> {
    const validation = await validateWorkingDirectory(request.params.cwd);
    if (!validation.isValid) {
      return { isGitRepository: false };
    }
    return await collectFolderStarterSignals({
      cwd: validation.resolvedPath ?? request.params.cwd,
      runGitCommand: (args, cwd, maxOutputSize) =>
        GitProcess.runGitCommand(args, cwd, maxOutputSize),
      getDefaultBranch,
    });
  }

  /**
   * Current clients no longer call this. Older client builds still do, and
   * they hide their origin sync controls entirely when it answers
   * METHOD_NOT_FOUND, so it stays until those builds age out.
   */
  private async handleGetGitBranchDivergence(
    request: DaemonGetGitBranchDivergenceRequest
  ): Promise<DaemonGetGitBranchDivergenceResult> {
    const validatedBranch = validateGitRef(request.params.branch, 'branch');
    const validation = await validateWorkingDirectory(request.params.cwd);
    if (!validation.isValid) {
      return { status: 'no_remote' };
    }

    const cwd = validation.resolvedPath ?? request.params.cwd;
    const gitDir = await GitProcess.runGitCommand(
      ['rev-parse', '--git-dir'],
      cwd
    );
    if (!gitDir) {
      return { status: 'no_remote' };
    }

    const upstream = await DroidRequestHandler.resolveBranchUpstream(
      validatedBranch,
      cwd
    );
    const fetched = await DroidRequestHandler.fetchRemoteBranchStatus(
      upstream,
      cwd
    );
    if (fetched !== 'fetched') {
      // "Couldn't reach the remote" is a different thing to tell the user than
      // "this branch isn't on the remote", so the two are not collapsed.
      return { status: fetched === 'no_remote' ? 'no_remote' : 'unavailable' };
    }

    const counts = await GitProcess.runGitCommand(
      [
        'rev-list',
        '--left-right',
        '--count',
        `refs/remotes/${upstream.remote}/${upstream.remoteBranch}...refs/heads/${validatedBranch}`,
      ],
      cwd
    );
    // `--left-right --count` prints "<left>\t<right>": left is remote-only
    // (behind), right is local-only (ahead).
    const [behind, ahead] = (counts ?? '').split(/\s+/);
    if (behind === undefined || ahead === undefined) {
      return { status: 'unavailable' };
    }
    const behindCount = Number.parseInt(behind, 10);
    const aheadCount = Number.parseInt(ahead, 10);
    if (!Number.isInteger(behindCount) || !Number.isInteger(aheadCount)) {
      return { status: 'unavailable' };
    }

    return { status: 'tracked', ahead: aheadCount, behind: behindCount };
  }

  /**
   * The branch `origin/HEAD` names, or undefined when the remote publishes none
   * or it cannot be read. Never rejects: a diff falls back to a known trunk.
   */
  private static async readRemoteDefaultBranch(
    cwd: string
  ): Promise<string | undefined> {
    try {
      return await getRemoteDefaultBranch(cwd);
    } catch (error) {
      // An absent origin/HEAD resolves to undefined; only a git failure lands
      // here, which would otherwise look like a remote that publishes no
      // default. The kind alone, because git's message quotes its stderr.
      logWarn('[Daemon] Remote default branch lookup failed', {
        reason: getErrorKind(error),
      });
      return undefined;
    }
  }

  /**
   * Determines the base branch for diff comparison using local refs only.
   * Falls back through: origin/HEAD -> origin/dev -> origin/main -> origin/master -> dev -> main -> master -> HEAD~10
   *
   * `existsOnRemote` travels with the ref because a base that only exists
   * locally cannot be the base of a pull request. `defaultBranch` is a
   * `getRemoteDefaultBranch` read the caller already started, if any.
   */
  private static async determineBaseBranch(
    cwd: string,
    defaultBranch?: Promise<string | undefined>
  ): Promise<{ baseBranch: string; existsOnRemote: boolean } | null> {
    const gitDir = await GitProcess.runGitCommand(
      ['rev-parse', '--git-dir'],
      cwd
    );
    if (!gitDir) {
      return null;
    }

    // The trunk the remote publishes outranks any guess at its name, which
    // would pick a stale origin/main over a default named origin/develop. It
    // is verified like the guesses: origin/HEAD outlives the branch it names.
    const remoteDefault = await (defaultBranch ??
      DroidRequestHandler.readRemoteDefaultBranch(cwd));

    const baseBranches = ['dev', 'main', 'master'];

    // Prefer remote tracking branches (more up-to-date than local)
    for (const branch of remoteDefault
      ? [remoteDefault, ...baseBranches]
      : baseBranches) {
      const remoteResult = await GitProcess.runGitCommand(
        ['rev-parse', '--verify', `refs/remotes/origin/${branch}`],
        cwd
      );
      if (remoteResult) {
        return { baseBranch: `origin/${branch}`, existsOnRemote: true };
      }
    }

    // Fall back to local branches
    for (const branch of baseBranches) {
      const result = await GitProcess.runGitCommand(
        ['rev-parse', '--verify', `refs/heads/${branch}`],
        cwd
      );
      if (result) {
        return { baseBranch: branch, existsOnRemote: false };
      }
    }

    return { baseBranch: 'HEAD~10', existsOnRemote: false };
  }

  /**
   * The base branch a diff is taken against: the branch the client pinned when
   * that branch resolves, and the inferred trunk otherwise. Hunk expansion has
   * to reach the same answer as the diff it expands, so both go through here.
   */
  private static async resolveDiffBaseBranch({
    cwd,
    defaultBranch,
    requestedBaseBranch,
  }: {
    cwd: string;
    defaultBranch?: Promise<string | undefined>;
    requestedBaseBranch: string | undefined;
  }): Promise<{ baseBranch: string; existsOnRemote: boolean } | null> {
    if (!requestedBaseBranch) {
      return await DroidRequestHandler.determineBaseBranch(cwd, defaultBranch);
    }

    const requestedBase = validateGitRef(
      requestedBaseBranch.replace(/^origin\//, ''),
      'baseBranch'
    );

    const originRef = `origin/${requestedBase}`;
    const verified = await GitProcess.runGitCommand(
      ['rev-parse', '--verify', `refs/remotes/${originRef}`],
      cwd
    );
    if (verified) {
      return { baseBranch: originRef, existsOnRemote: true };
    }

    const localVerified = await GitProcess.runGitCommand(
      ['rev-parse', '--verify', `refs/heads/${requestedBase}`],
      cwd
    );
    return localVerified
      ? { baseBranch: requestedBase, existsOnRemote: false }
      : await DroidRequestHandler.determineBaseBranch(cwd, defaultBranch);
  }

  private static createUnavailableGitDiffResult(
    unavailableReason: DaemonGetGitDiffUnavailableReason,
    unavailableMessage: string
  ): DaemonGetGitDiffResult {
    return {
      success: false,
      unavailableReason,
      unavailableMessage,
    };
  }

  private static recordGitDiffUnavailable(
    sessionId: string,
    reason: DaemonGetGitDiffUnavailableReason,
    startTime: number
  ): void {
    Metrics.addToCounter(Metric.DIFF_VIEWER_GET_GIT_DIFF_UNAVAILABLE_COUNT, 1, {
      sessionId,
      reason,
    });
    Metrics.recordHistogram(
      Metric.DIFF_VIEWER_GET_GIT_DIFF_LATENCY,
      Date.now() - startTime,
      {
        sessionId,
        reason,
        fileCount: 0,
      }
    );
  }

  private async handleInspectMissionReadiness(
    request: DaemonInspectMissionReadinessRequest
  ): Promise<DaemonInspectMissionReadinessResult> {
    const { cwd } = request.params;

    const validation = await validateWorkingDirectory(cwd);
    if (!validation.isValid) {
      return {
        isGitRepo: false,
        hasRemote: false,
        remoteUrl: null,
        isEmpty: true,
      };
    }

    const dir = validation.resolvedPath ?? cwd;
    const warningShownFolders = await readMissionReadinessWarningShownFolders();
    const warningShown = warningShownFolders.has(dir);

    const inspection = await inspectMissionRepo(dir, {
      runGitCommand: (args, gitCwd) => GitProcess.runGitCommand(args, gitCwd),
      readDirectory: (readCwd) => fs.promises.readdir(readCwd),
    });
    const createResult = (
      warning: DaemonInspectMissionReadinessResult['warning']
    ): DaemonInspectMissionReadinessResult => ({
      isGitRepo: inspection.isGitRepo,
      hasRemote: inspection.hasRemote,
      remoteUrl: inspection.repoUrl ?? null,
      isEmpty: inspection.isEmpty,
      ...(warning ? { warning } : {}),
    });

    let warning: DaemonInspectMissionReadinessResult['warning'];
    if (!warningShown) {
      let level: ReadinessLevel | undefined;
      if (inspection.repoUrl) {
        const lookup = await fetchMissionReadinessLevel(inspection.repoUrl);
        if (!lookup.ok) {
          return createResult(warning);
        }
        level = lookup.level;
      }

      const state = evaluateMissionReadinessGate(inspection, level);
      if (state !== MissionReadinessGateState.Ok) {
        warning = {
          state,
          ...(level !== undefined ? { level } : {}),
          ...(inspection.repoUrl ? { repoUrl: inspection.repoUrl } : {}),
        };
      }
    }

    return createResult(warning);
  }

  /**
   * Records that the user explicitly proceeded past the readiness warning for
   * this folder. Inspection keeps returning the warning until this is called.
   */
  private async handleAcknowledgeMissionReadinessWarning(
    request: DaemonAcknowledgeMissionReadinessWarningRequest
  ): Promise<DaemonAcknowledgeMissionReadinessWarningResult> {
    const { cwd } = request.params;
    const validation = await validateWorkingDirectory(cwd);
    const dir = validation.resolvedPath ?? cwd;
    await recordMissionReadinessWarningShown(dir);
    return {};
  }

  /**
   * Diff reads under way, oldest first, keyed by everything that shapes their
   * answer.
   */
  private static readonly inFlightGitDiffReads = new Map<
    string,
    { read: Promise<DaemonGetGitDiffResult>; startedAtMs: number }[]
  >();

  /**
   * Joins an identical read already under way instead of starting another. A
   * client that gave up waiting asks again while git is still working on its
   * first request, and this hands it that answer rather than a second set of
   * git processes over the same checkout. See GIT_DIFF_READ_JOIN_AGE_MS for
   * which reads count.
   */
  private static async shareGitDiffRead({
    key,
    sessionId,
    startRead,
  }: {
    key: string;
    sessionId: string;
    startRead: () => Promise<DaemonGetGitDiffResult>;
  }): Promise<DaemonGetGitDiffResult> {
    const reads = DroidRequestHandler.inFlightGitDiffReads;
    const now = Date.now();
    const inFlight = reads.get(key) ?? [];
    // The oldest is the one a caller that gave up has waited on longest.
    const joinable = inFlight.find(
      ({ startedAtMs }) =>
        now - startedAtMs >= GIT_DIFF_READ_JOIN_AGE_MS.min &&
        now - startedAtMs < GIT_DIFF_READ_JOIN_AGE_MS.max
    );
    if (joinable) {
      logInfo('[Daemon] GetGitDiff joined a read in flight', { sessionId });
      return await joinable.read;
    }

    const entry = { read: startRead(), startedAtMs: now };
    reads.set(key, [...inFlight, entry]);
    try {
      return await entry.read;
    } finally {
      const remaining = (reads.get(key) ?? []).filter(
        (other) => other !== entry
      );
      if (remaining.length > 0) {
        reads.set(key, remaining);
      } else {
        reads.delete(key);
      }
    }
  }

  private async handleGetGitDiff(
    request: DaemonGetGitDiffRequest,
    scope: WorkspaceAccessScope
  ): Promise<DaemonGetGitDiffResult> {
    const { sessionId, baseBranch: requestedBaseBranch } = request.params;
    const statsOnly = Boolean(request.params.statsOnly);
    const startTime = Date.now();
    Metrics.addToCounter(Metric.DIFF_VIEWER_GET_GIT_DIFF_COUNT, 1, {
      sessionId,
    });

    logInfo('[Daemon] GetGitDiff received', { sessionId });

    const sessionState = this.droidRegistry.getSessionState(sessionId);
    const sessionCwd =
      request.params.cwd !== undefined
        ? await this.resolveSessionFolderWithoutLoading(
            sessionId,
            request.params.cwd
          )
        : sessionState?.cwd;
    if (!sessionCwd) {
      const reason = DaemonGetGitDiffUnavailableReason.MissingSessionCwd;
      DroidRequestHandler.recordGitDiffUnavailable(
        sessionId,
        reason,
        startTime
      );
      return DroidRequestHandler.createUnavailableGitDiffResult(
        reason,
        'Session is not ready or does not have a working directory.'
      );
    }
    await DroidRequestHandler.refuseViewerHomeFolderRead({
      sessionId,
      folder: expandTilde(sessionCwd),
      scope,
    });

    logInfo('[Daemon] GetGitDiff executing', { sessionId });

    const gitVersion = await GitProcess.runGitCommand(
      ['--version'],
      sessionCwd
    );
    if (!gitVersion) {
      const reason = DaemonGetGitDiffUnavailableReason.GitNotAvailable;
      DroidRequestHandler.recordGitDiffUnavailable(
        sessionId,
        reason,
        startTime
      );
      return DroidRequestHandler.createUnavailableGitDiffResult(
        reason,
        'Git is not available in this session environment.'
      );
    }

    const gitDir = await GitProcess.runGitCommand(
      ['rev-parse', '--git-dir'],
      sessionCwd
    );
    if (!gitDir) {
      const reason = DaemonGetGitDiffUnavailableReason.NotGitRepository;
      DroidRequestHandler.recordGitDiffUnavailable(
        sessionId,
        reason,
        startTime
      );
      return DroidRequestHandler.createUnavailableGitDiffResult(
        reason,
        'This session working directory is not a Git repository.'
      );
    }

    const [branchRaw, headCommitSha] = await Promise.all([
      GitProcess.runGitCommand(
        ['rev-parse', '--abbrev-ref', 'HEAD'],
        sessionCwd
      ),
      GitProcess.runGitCommand(['rev-parse', 'HEAD'], sessionCwd),
    ]);

    // `rev-parse --abbrev-ref HEAD` answers with the literal `HEAD` exactly when
    // no branch is checked out, so clients never have to infer it from `branch`.
    const isDetachedHead = !branchRaw || branchRaw === 'HEAD';

    let branch: string;
    if (!isDetachedHead) {
      branch = branchRaw;
    } else {
      const sha = await GitProcess.runGitCommand(
        ['rev-parse', '--short', 'HEAD'],
        sessionCwd
      );
      branch = sha || 'HEAD';
    }

    const readInputs = {
      branch,
      // A viewer reads the session's folder, not the rest of the repository
      // it may sit in. Part of the key, so a viewer and a member who reads
      // the repository never share one read.
      confineToSessionCwd: scope.isSharedSessionViewer,
      gitVersion,
      headCommitSha,
      isDetachedHead,
      requestedBaseBranch,
      sessionCwd,
      statsOnly,
    };
    const result = await DroidRequestHandler.shareGitDiffRead({
      // A checkout or commit moves the key, so a request made after either is
      // never answered by a read that started before it.
      key: JSON.stringify(readInputs),
      sessionId,
      startRead: async () =>
        await this.readGitDiff({
          ...readInputs,
          capturedAtMs: startTime,
          sessionId,
        }),
    });

    if (!result.success) {
      DroidRequestHandler.recordGitDiffUnavailable(
        sessionId,
        result.unavailableReason,
        startTime
      );
      return result;
    }

    const { data } = result;
    logInfo('[Daemon] GetGitDiff completed', {
      sessionId,
      fileCount: data.files.length,
      // eslint-disable-next-line factory/no-nested-log-metadata -- git diff-stat snapshot consumed as a unit by the diff-viewer dashboard
      value: {
        additions: data.totalAdditions,
        deletions: data.totalDeletions,
        commits: data.commits.length,
        committedFileCount: data.committedFiles.length,
        committedDiffSize: data.committedDiff.length,
        diffSize: data.diff.length,
        localFileCount: data.localFiles.length,
        localDiffSize: data.localDiff.length,
        unstagedFileCount: data.unstagedFiles.length,
        unstagedDiffSize: data.unstagedDiff.length,
      },
    });

    const latency = Date.now() - startTime;
    Metrics.addToCounter(Metric.DIFF_VIEWER_GET_GIT_DIFF_SUCCESS_COUNT, 1, {
      sessionId,
      fileCount: data.files.length,
      diffSize: data.diff.length,
    });
    Metrics.recordHistogram(Metric.DIFF_VIEWER_GET_GIT_DIFF_LATENCY, latency, {
      sessionId,
      fileCount: data.files.length,
    });

    return result;
  }

  private async readGitDiff({
    branch,
    capturedAtMs,
    confineToSessionCwd,
    gitVersion,
    headCommitSha,
    isDetachedHead,
    requestedBaseBranch,
    sessionCwd,
    sessionId,
    statsOnly,
  }: {
    branch: string;
    capturedAtMs: number;
    confineToSessionCwd: boolean;
    gitVersion: string;
    headCommitSha: string | null;
    isDetachedHead: boolean;
    requestedBaseBranch: string | undefined;
    sessionCwd: string;
    sessionId: string;
    statsOnly: boolean;
  }): Promise<DaemonGetGitDiffResult> {
    const checkoutPath = resolveCheckoutRoot(sessionCwd) ?? sessionCwd;
    const defaultBranchRead =
      DroidRequestHandler.readRemoteDefaultBranch(sessionCwd);
    const [remoteUrl, defaultBranch, knownRemote, base, fsmonitor] =
      await Promise.all([
        GitProcess.runGitCommand(['remote', 'get-url', 'origin'], sessionCwd),
        defaultBranchRead,
        this.resolveCheckoutRemote(checkoutPath),
        DroidRequestHandler.resolveDiffBaseBranch({
          cwd: sessionCwd,
          defaultBranch: defaultBranchRead,
          requestedBaseBranch,
        }),
        readFsmonitorConfig({
          cwd: sessionCwd,
          gitVersion,
          runGitCommand: GitProcess.runGitCommand,
        }),
      ]);
    // Diffs read origin fresh, so a repointed origin also reaches status
    // lookups, which key the answers this diff reads by the checkout's remote.
    const checkoutRemote =
      knownRemote.url === remoteUrl
        ? knownRemote
        : await this.resolveCheckoutRemote(checkoutPath, { refresh: true });

    const baseBranch = base?.baseBranch ?? null;
    if (!baseBranch) {
      return DroidRequestHandler.createUnavailableGitDiffResult(
        DaemonGetGitDiffUnavailableReason.NotGitRepository,
        'This session working directory is not a Git repository.'
      );
    }

    logInfo('[Daemon] GetGitDiff using base branch', {
      sessionId,
      // Ties a read that never completes to the fsmonitor behind it.
      state: fsmonitor.state,
    });

    const diffData = await buildGitDiffData({
      baseBranch,
      confineToCwd: confineToSessionCwd,
      cwd: sessionCwd,
      fsmonitor: fsmonitor.state,
      gitVersion,
      maxDiffSize: MAX_DIFF_SIZE,
      runGitCommand: GitProcess.runGitCommand,
      runGitCommandWithStderr: GitProcess.runGitCommandWithStderr,
      statsOnly,
    });
    const {
      committedDiff,
      committedFiles,
      committedTotalAdditions,
      committedTotalDeletions,
      commits,
      diff,
      files,
      localDiff,
      localFiles,
      localTotalAdditions,
      localTotalDeletions,
      totalAdditions,
      totalDeletions,
      unstagedDiff,
      unstagedFiles,
      unstagedTotalAdditions,
      unstagedTotalDeletions,
      untrackedListing,
    } = diffData;
    logInfo('[Daemon] GetGitDiff listed untracked files', {
      sessionId,
      count: untrackedListing.count,
      durationMs: untrackedListing.durationMs,
      reason: untrackedListing.reason,
      source: untrackedListing.source,
    });

    const pushableCommitCount = !isDetachedHead
      ? await GitProcess.countPushableCommits({
          baseBranch,
          confineToCwd: confineToSessionCwd,
          cwd: sessionCwd,
          upstreamBranch: diffData.refs.upstreamBranch,
        })
      : undefined;
    // Diffs report the last resolved answer and never trigger a lookup of their
    // own; `resolvePullRequestStatuses` owns the network path.
    const cachedPullRequest = !isDetachedHead
      ? DroidRequestHandler.pullRequestStatuses.read({
          cwd: checkoutPath,
          branch,
          remoteUrl,
        })
      : undefined;
    // A branch that became the default keeps its earlier answer until it
    // expires, but status lookups exclude the default branch, so diffs do too.
    const pullRequestRecord =
      cachedPullRequest && branch !== checkoutRemote.defaultBranch
        ? cachedPullRequest.record
        : undefined;
    const pullRequestStatus =
      pullRequestRecord && projectPullRequestStatus(pullRequestRecord);
    // Reading rather than resolving, for the same reason: an enterprise host
    // is reported once a lookup has established which provider serves it.
    const pullRequestProvider =
      DroidRequestHandler.gitProviders.read(remoteUrl)?.provider;

    return {
      success: true,
      data: {
        diff,
        branch,
        baseBranch,
        files,
        totalAdditions,
        totalDeletions,
        remoteUrl: redactRemoteUrl(remoteUrl),
        commits,
        committedDiff,
        committedFiles,
        committedTotalAdditions,
        committedTotalDeletions,
        localDiff,
        localFiles,
        localTotalAdditions,
        localTotalDeletions,
        unstagedDiff,
        unstagedFiles,
        unstagedTotalAdditions,
        unstagedTotalDeletions,
        pushableCommitCount,
        isDetachedHead,
        ...(defaultBranch ? { defaultBranch } : {}),
        baseBranchExistsOnRemote: base?.existsOnRemote ?? false,
        pullRequestStatus,
        pullRequestProvider,
        // Stamped so hunk expansion can tell whether the file or HEAD moved
        // after these hunks were cut. Both are read on the daemon's clock and
        // in the daemon's repository, so a client only echoes them back.
        capturedAtMs,
        ...(headCommitSha ? { headCommitSha } : {}),
        branchBaseCommitSha: diffData.refs.branchMergeBase,
        localBaseCommitSha: diffData.refs.localDiffRef,
      },
    };
  }

  private async handleGitPush(
    request: DaemonGitPushRequest
  ): Promise<DaemonGitPushResult> {
    const { sessionId } = request.params;
    logInfo('[Daemon] GitPush received', { sessionId });

    const sessionState = this.droidRegistry.getSessionState(sessionId);
    if (!sessionState?.cwd) {
      throw new MetaError('Session not found or has no working directory', {
        sessionId,
      });
    }

    const sessionCwd = sessionState.cwd;

    const branch = await GitProcess.runGitCommand(
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      sessionCwd
    );
    if (!branch) {
      throw new MetaError('Failed to get current branch name', { sessionId });
    }

    const { exitCode, stderr } = await GitProcess.runGitCommandWithStderr(
      ['push', '-u', 'origin', branch],
      sessionCwd
    );

    if (exitCode !== 0) {
      throw new MetaError('Failed to push branch to remote', {
        sessionId,
        value: { branch, exitCode, stderr },
      });
    }

    logInfo('[Daemon] GitPush completed', {
      sessionId,
      branch,
    });

    return { success: true };
  }

  private async handleGitCommit(
    request: DaemonGitCommitRequest
  ): Promise<DaemonGitCommitResult> {
    const { sessionId, message } = request.params;
    logInfo('[Daemon] GitCommit received', { sessionId });

    const sessionState = this.droidRegistry.getSessionState(sessionId);
    if (!sessionState?.cwd) {
      throw new MetaError('Session not found or has no working directory', {
        sessionId,
      });
    }

    const sessionCwd = sessionState.cwd;

    // Stage all changes
    const { exitCode: addExitCode, stderr: addStderr } =
      await DroidRequestHandler.runMutatingGitCommand(
        ['add', '-A'],
        sessionCwd
      );

    if (addExitCode !== 0) {
      throw new MetaError('Failed to stage changes', {
        sessionId,
        value: { exitCode: addExitCode, stderr: addStderr },
      });
    }

    // Commit with the provided message
    const { exitCode: commitExitCode, stderr: commitStderr } =
      await DroidRequestHandler.runMutatingGitCommand(
        ['commit', '-m', message],
        sessionCwd
      );

    if (commitExitCode !== 0) {
      throw new MetaError('Failed to commit changes', {
        sessionId,
        value: { exitCode: commitExitCode, stderr: commitStderr },
      });
    }

    logInfo('[Daemon] GitCommit completed', {
      sessionId,
      message,
    });

    return { success: true };
  }

  private async handleCreatePR(
    request: DaemonCreatePRRequest
  ): Promise<DaemonCreatePRResult> {
    const { sessionId, title, body, baseBranch, draft } = request.params;
    const createPRStartTime = Date.now();
    Metrics.addToCounter(Metric.DIFF_VIEWER_CREATE_PR_COUNT, 1, { sessionId });
    logInfo('[Daemon] CreatePR received', { sessionId });

    const sessionState = this.droidRegistry.getSessionState(sessionId);
    if (!sessionState?.cwd) {
      throw new MetaError('Session not found or has no working directory', {
        sessionId,
      });
    }

    const sessionCwd = sessionState.cwd;

    // Sanitize user-controlled inputs to prevent argument injection (CWE-88)
    const sanitizedTitle = validateCLIValue(title, 'title');
    const sanitizedBody = validateCLIValue(body ?? '', 'body');
    // Strip origin/ prefix from baseBranch since gh CLI expects bare branch names
    const normalizedBaseBranch = validateGitRef(
      baseBranch.replace(/^origin\//, ''),
      'baseBranch'
    );

    const args = [
      'pr',
      'create',
      '--title',
      sanitizedTitle,
      '--body',
      sanitizedBody,
      '--base',
      normalizedBaseBranch,
    ];

    if (draft) {
      args.push('--draft');
    }

    try {
      const workload = wrapWorkloadCommand('gh', args);
      const proc = Bun.spawn([workload.command, ...workload.args], {
        cwd: sessionCwd,
        env: await this.getScmLaunchEnvironment(),
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);

      await proc.exited;

      if (proc.exitCode !== 0) {
        throw new MetaError('gh pr create failed', {
          sessionId,
          value: { exitCode: proc.exitCode, stderr: stderr.trim() },
        });
      }

      const prUrl = stdout
        .split('\n')
        .map((line) => line.trim())
        .find(
          (line) => line.startsWith('https://') || line.startsWith('http://')
        );

      if (!prUrl) {
        throw new MetaError('gh pr create returned no PR URL', {
          sessionId,
          value: { stdout: stdout.trim(), stderr: stderr.trim() },
        });
      }

      const prNumberMatch = prUrl.match(/\/pull\/(\d+)(?:$|[/?#])/);
      if (!prNumberMatch) {
        throw new MetaError('Unable to parse PR number from gh output', {
          sessionId,
          value: { prUrl },
        });
      }

      const prNumber = Number(prNumberMatch[1]);

      logInfo('[Daemon] CreatePR completed', {
        sessionId,
        prNumber,
        url: prUrl,
      });

      Metrics.addToCounter(Metric.DIFF_VIEWER_CREATE_PR_SUCCESS_COUNT, 1, {
        sessionId,
      });
      Metrics.recordHistogram(
        Metric.DIFF_VIEWER_CREATE_PR_LATENCY,
        Date.now() - createPRStartTime,
        { sessionId }
      );

      return {
        number: prNumber,
        title,
        url: prUrl,
        state: 'open',
        draft: draft ?? false,
      };
    } catch (error) {
      if (error instanceof MetaError) throw error;
      throw new MetaError('Failed to create pull request', {
        sessionId,
        cause: error,
      });
    }
  }

  // ============================================================
  // Generate Semantic Diff (Agent Flow)
  // ============================================================

  private static readonly SEMANTIC_DIFF_MAX_DIFF_SIZE = 150000;

  private static readonly SEMANTIC_DIFF_AGENT_TIMEOUT_MS = 180000;

  private async handleGenerateSemanticDiff(
    context: IAuthedDaemonConnection,
    request: DaemonGenerateSemanticDiffRequest
  ): Promise<DaemonGenerateSemanticDiffResult> {
    const sessionId = crypto.randomUUID();
    return await this.droidRegistry.hostingSession(sessionId, () =>
      this.generateSemanticDiff(context, request, sessionId)
    );
  }

  /** Runs the one-turn session `sessionId` that writes the semantic diff. */
  private async generateSemanticDiff(
    context: IAuthedDaemonConnection,
    request: DaemonGenerateSemanticDiffRequest,
    sessionId: string
  ): Promise<DaemonGenerateSemanticDiffResult> {
    const { params } = request;
    const parentSessionId = params.sessionId;
    const semanticDiffStartTime = Date.now();
    Metrics.addToCounter(Metric.DIFF_VIEWER_SEMANTIC_DIFF_GENERATE_COUNT, 1, {
      sessionId: parentSessionId,
      diffSize: params.diff.length,
    });

    const parentState = this.droidRegistry.getSessionState(parentSessionId);
    const cwd = parentState?.cwd;
    if (!cwd) {
      throw new MetaError(
        'Parent session not found or has no working directory',
        { sessionId: parentSessionId }
      );
    }

    const modelId = params.modelId;

    const maxDiffSize = DroidRequestHandler.SEMANTIC_DIFF_MAX_DIFF_SIZE;
    let truncated = false;
    let truncatedDiff = params.diff;
    if (params.diff.length > maxDiffSize) {
      truncatedDiff = params.diff.slice(0, maxDiffSize);
      truncated = true;
      Metrics.addToCounter(
        Metric.DIFF_VIEWER_SEMANTIC_DIFF_TRUNCATED_COUNT,
        1,
        { sessionId: parentSessionId, diffSize: params.diff.length }
      );
      logInfo('[Daemon] Semantic diff truncated due to size', {
        limit: maxDiffSize,
        originalSize: params.diff.length,
      });
    }

    // Truncate unstagedDiff with remaining budget
    let truncatedUnstagedDiff = '';
    const unstagedDiff = params.unstagedDiff;
    if (typeof unstagedDiff === 'string' && unstagedDiff.trim()) {
      const remainingBudget = Math.max(0, maxDiffSize - truncatedDiff.length);
      if (remainingBudget > 0) {
        if (unstagedDiff.length > remainingBudget) {
          truncatedUnstagedDiff = unstagedDiff.slice(0, remainingBudget);
          truncated = true;
          logInfo(
            '[Daemon] Semantic diff unstaged diff truncated due to size',
            {
              budget: remainingBudget,
              size: unstagedDiff.length,
            }
          );
        } else {
          truncatedUnstagedDiff = unstagedDiff;
        }
      } else {
        truncated = true;
        logInfo(
          '[Daemon] Semantic diff unstaged diff skipped, no remaining budget',
          {}
        );
      }
    }

    const { generateSemanticDiffPrompt } =
      await import('./semantic-diff-prompt');
    const basePrompt = generateSemanticDiffPrompt(
      params.baseBranch,
      params.currentBranch
    );
    const truncationNote = truncated
      ? '\n\nNOTE: The diff was truncated due to size. Focus on the changes shown.'
      : '';
    const unstagedSection = truncatedUnstagedDiff
      ? `\n\n<unstaged_changes>\nThe following changes are uncommitted (unstaged) working tree changes. Include them in your analysis but tag their diff blocks with "(unstaged)" next to the file name.\n\n${truncatedUnstagedDiff}\n</unstaged_changes>`
      : '';
    const fullPrompt = `${basePrompt}\n\n<git_diff>\n${truncatedDiff}\n</git_diff>${unstagedSection}${truncationNote}`;

    const semanticDiffTags = [{ name: 'semantic-diff' }];
    const transport = this.createAgentTransport(
      await this.buildAgentLaunch({
        cwd,
        context,
        sourceSessionId: sessionId,
        skipPermissionsUnsafe: true,
        extraEnv: { DROID_DISABLE_SOUNDS: 'true' },
      })
    );
    const client = this.createDroidClient({ transport });

    let endStartup: (() => Promise<void>) | undefined;
    try {
      endStartup = await this.admitAgentStart(
        cwd,
        client,
        SessionStartKind.Other
      );
      await this.connectDroidTransport({
        transport,
        context,
        sourceSessionId: sessionId,
      });

      const response = await client.initializeSession({
        machineId: LOCAL_MACHINE_ID,
        sessionId,
        heldBySender: this.droidRegistry.heldBySender,
        cwd,
        skipPermissionsUnsafe: true,
        ...(modelId ? { modelId } : {}),
        tags: semanticDiffTags,
      });

      if (response.error) {
        throw new MetaError('Failed to initialize semantic diff session', {
          code: response.error.code,
          message: response.error.message,
        });
      }

      const result = InitializeSessionResultSchema.parse(response.result);
      const actualSessionId = result.sessionId;

      const agentContent = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(
            new MetaError('Semantic diff agent timed out', {
              sessionId: actualSessionId,
            })
          );
        }, DroidRequestHandler.SEMANTIC_DIFF_AGENT_TIMEOUT_MS);

        let assistantText = '';

        const notificationHandler = (event: SessionNotificationEvent) => {
          const { notification } = event.params;

          if (
            notification.type === SessionNotificationType.ASSISTANT_TEXT_DELTA
          ) {
            assistantText += notification.textDelta;
          }

          if (
            notification.type ===
            SessionNotificationType.DROID_WORKING_STATE_CHANGED
          ) {
            if (notification.newState === DroidWorkingState.Idle) {
              clearTimeout(timeout);
              client.off(
                DroidClientEvent.SESSION_NOTIFICATION,
                notificationHandler
              );
              resolve(assistantText);
            }
          }

          if (notification.type === SessionNotificationType.ERROR) {
            clearTimeout(timeout);
            client.off(
              DroidClientEvent.SESSION_NOTIFICATION,
              notificationHandler
            );
            reject(
              new MetaError(
                'Semantic diff agent error',
                // A hook stop's message is its author's reason, kept out of logs.
                notification.error?.name === 'HookStopError'
                  ? { errorName: 'HookStopError' }
                  : { message: notification.message }
              )
            );
          }
        };

        client.on(DroidClientEvent.SESSION_NOTIFICATION, notificationHandler);

        // NOTE: The agent runs with full tool access. Tool restrictions are enforced
        // via the system reminder prompt only. The CLI's initializeSession API does
        // not currently support a restrictive tool allowlist.
        const systemReminder = [
          SYSTEM_REMINDER_START,
          'You are generating a semantic diff summary. This is a non-interactive execution.',
          'Do NOT use the AskUser tool. The user is not present and cannot respond.',
          'Do NOT use any file editing or execution tools. Only analyze the diff and produce markdown output.',
          'Respond with ONLY the semantic diff markdown content, nothing else.',
          SYSTEM_REMINDER_END,
        ].join('\n');

        client
          .addUserMessage({
            text: `${systemReminder}\n${fullPrompt}`,
          })
          .catch((err: unknown) => {
            clearTimeout(timeout);
            client.off(
              DroidClientEvent.SESSION_NOTIFICATION,
              notificationHandler
            );
            reject(err);
          });
      });

      if (!agentContent.trim()) {
        throw new MetaError('Semantic diff agent returned empty content', {
          sessionId: actualSessionId,
        });
      }

      logInfo('[Daemon] Semantic diff agent generation completed', {
        sessionId: actualSessionId,
        baseSessionId: parentSessionId,
        length: agentContent.length,
        truncated,
      });

      Metrics.addToCounter(
        Metric.DIFF_VIEWER_SEMANTIC_DIFF_GENERATE_SUCCESS_COUNT,
        1,
        { sessionId: parentSessionId }
      );
      Metrics.recordHistogram(
        Metric.DIFF_VIEWER_SEMANTIC_DIFF_GENERATE_LATENCY,
        Date.now() - semanticDiffStartTime,
        { sessionId: parentSessionId, diffSize: params.diff.length }
      );

      return {
        content: agentContent,
        truncated,
        sessionId: actualSessionId,
      };
    } catch (error) {
      throw error instanceof MetaError
        ? error
        : new MetaError('Failed to generate semantic diff', {
            cause: error,
          });
    } finally {
      await endStartup?.();
    }
  }

  // ============================================================
  // Generate Pull Request Layer Manifest (Agent Flow)
  // ============================================================

  /**
   * @deprecated The PR review page no longer starts walkthrough runs; CI
   * generates walkthroughs with the `pull-request-layer-manifest` skill. Kept
   * for older clients until telemetry shows no remaining callers.
   */
  private async handleStartPullRequestLayerManifestGeneration(
    context: IAuthedDaemonConnection,
    request: DaemonStartPullRequestLayerManifestGenerationRequest
  ): Promise<DaemonStartPullRequestLayerManifestGenerationResult> {
    return await this.droidRegistry.hostingSession(
      request.params.sessionId,
      () =>
        startPullRequestLayerManifestGeneration({
          params: request.params,
          connection: context,
          registry: this.droidRegistry,
          createTransport: async (cwd) =>
            this.createAgentTransport(
              await this.buildAgentLaunch({
                cwd,
                context,
                sourceSessionId: request.params.sessionId,
                extraEnv: { DROID_DISABLE_SOUNDS: 'true' },
              })
            ),
          admitStart: (cwd, client) =>
            this.admitAgentStart(cwd, client, SessionStartKind.Other),
          connectTransport: (transport, sourceSessionId) =>
            this.connectDroidTransport({ transport, context, sourceSessionId }),
          setupEventForwarding: (client, sessionId) =>
            this.setupEventForwarding(client, sessionId),
        })
    );
  }

  // ============================================================
  // Semantic Diff Cache
  // ============================================================

  private static readonly SEMANTIC_DIFFS_DIR_NAME = 'semantic_diffs';

  private static sanitizeBranchName(branch: string): string {
    return branch
      .replace(/[/\\:*?"<>|]/g, '-')
      .replace(/\.\./g, '__')
      .replace(/^\./, '_')
      .replace(/\.$/, '_')
      .replace(/-+/g, '-')
      .replace(/^-/, '')
      .replace(/-$/, '');
  }

  private static getSemanticDiffCachePath(
    currentBranch: string,
    baseBranch: string
  ): string {
    const sanitizedCurrent =
      DroidRequestHandler.sanitizeBranchName(currentBranch);
    const sanitizedBase = DroidRequestHandler.sanitizeBranchName(baseBranch);
    return path.join(
      getFactoryHome(),
      getFactoryDirName(),
      DroidRequestHandler.SEMANTIC_DIFFS_DIR_NAME,
      sanitizedCurrent,
      `${sanitizedBase}.json`
    );
  }

  private static handleGetSemanticDiffCache(
    request: DaemonGetSemanticDiffCacheRequest
  ): DaemonGetSemanticDiffCacheResult {
    const { currentBranch, baseBranch } = request.params;

    const cachePath = DroidRequestHandler.getSemanticDiffCachePath(
      currentBranch,
      baseBranch
    );

    try {
      if (!fs.existsSync(cachePath)) {
        Metrics.addToCounter(
          Metric.DIFF_VIEWER_SEMANTIC_DIFF_CACHE_MISS_COUNT,
          1
        );
        return { content: null, commitHash: null, truncated: false };
      }

      const raw = fs.readFileSync(cachePath, 'utf-8');
      const data = DaemonGetSemanticDiffCacheResultSchema.parse(
        JSON.parse(raw)
      );

      if (data.content) {
        Metrics.addToCounter(
          Metric.DIFF_VIEWER_SEMANTIC_DIFF_CACHE_HIT_COUNT,
          1
        );
      } else {
        Metrics.addToCounter(
          Metric.DIFF_VIEWER_SEMANTIC_DIFF_CACHE_MISS_COUNT,
          1
        );
      }

      return {
        content: data.content,
        commitHash: data.commitHash,
        truncated: data.truncated ?? false,
      };
    } catch (error) {
      Metrics.addToCounter(
        Metric.DIFF_VIEWER_SEMANTIC_DIFF_CACHE_MISS_COUNT,
        1
      );
      logWarn('[Daemon] Failed to read semantic diff cache', {
        branch: currentBranch,
        baseBranch,
        error: error instanceof Error ? error.message : String(error),
      });
      return { content: null, commitHash: null, truncated: false };
    }
  }

  private static handleSaveSemanticDiffCache(
    request: DaemonSaveSemanticDiffCacheRequest
  ): DaemonSaveSemanticDiffCacheResult {
    const { currentBranch, baseBranch, commitHash, content, truncated } =
      request.params;

    const cachePath = DroidRequestHandler.getSemanticDiffCachePath(
      currentBranch,
      baseBranch
    );

    try {
      const dir = path.dirname(cachePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const data = {
        content,
        commitHash,
        truncated,
        generatedAt: new Date().toISOString(),
      };

      fs.writeFileSync(cachePath, JSON.stringify(data), 'utf-8');

      logInfo('[Daemon] Saved semantic diff cache', {
        branch: currentBranch,
        baseBranch,
        commitSha: commitHash,
        length: content.length,
      });

      return { success: true };
    } catch (error) {
      logWarn('[Daemon] Failed to save semantic diff cache', {
        branch: currentBranch,
        baseBranch,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false };
    }
  }

  /** Returns the auth token used by the localhost port proxy. */
  private static handleGetProxyToken(): DaemonGetProxyTokenResult {
    return { token: getOrCreateDaemonProxyToken() };
  }

  private static assertTransferSizeWithinCap(
    sessionId: string,
    size: number
  ): void {
    const sizeCapError = DroidRequestHandler.createTransferSizeCapError(
      sessionId,
      size
    );
    if (sizeCapError) {
      throw sizeCapError;
    }
  }

  private static createTransferSizeCapError(
    sessionId: string,
    size: number
  ): MetaError | undefined {
    if (size <= MAX_FILE_TRANSFER_BYTES) {
      return undefined;
    }

    return new MetaError('File exceeds 2 GiB transfer size cap', {
      sessionId,
      size,
    });
  }

  private static parseContentLength(response: Response): number | undefined {
    const contentLength = response.headers.get('content-length');
    if (contentLength === null) {
      return undefined;
    }

    const parsedContentLength = Number(contentLength);
    if (
      !Number.isFinite(parsedContentLength) ||
      !Number.isInteger(parsedContentLength) ||
      parsedContentLength < 0
    ) {
      return undefined;
    }

    return parsedContentLength;
  }

  private static assertExpectedContentLengthMatches({
    sessionId,
    expectedContentLength,
    actualContentLength,
  }: {
    sessionId: string;
    expectedContentLength: number | undefined;
    actualContentLength: number;
  }): void {
    if (
      expectedContentLength !== undefined &&
      actualContentLength !== expectedContentLength
    ) {
      throw new MetaError('Downloaded file size mismatch', {
        sessionId,
        size: actualContentLength,
      });
    }
  }

  /**
   * Refuses a shared session's viewer every read of the session's folder
   * when that folder is the daemon user's home or holds it: the account's
   * credentials are kept there, and a viewer has no say in where the session
   * runs. A session in a folder below home is read as any other. Each method
   * that answers with the folder's file names or contents calls this before
   * it reads anything, so the refusal never depends on what is there.
   */
  private static async refuseViewerHomeFolderRead({
    sessionId,
    folder,
    scope,
  }: {
    sessionId: string;
    folder: string;
    scope: WorkspaceAccessScope;
  }): Promise<void> {
    if (!scope.isSharedSessionViewer) return;
    const canonicalFolder = await DroidRequestHandler.realSessionFolder(
      sessionId,
      folder
    );
    // The daemon keeps its own credentials under its Factory home, which an
    // override moves away from the user's.
    if (
      await holdsAnyDirectory(canonicalFolder, [os.homedir(), getFactoryHome()])
    ) {
      throw new SharedSessionViewerRefusalError(
        SharedSessionViewerRefusal.SessionFolderIsHome,
        sessionId
      );
    }
  }

  private async resolveCanonicalSessionCwd(
    sessionId: string,
    actionDescription: string,
    requestCwd?: string
  ): Promise<string> {
    const cwd = await this.resolveSessionFolderWithoutLoading(
      sessionId,
      requestCwd
    );
    if (!cwd) {
      throw new MetaError(`Cannot ${actionDescription} without session cwd`, {
        sessionId,
      });
    }
    // Explicit overrides have already been canonicalized by validation.
    if (requestCwd !== undefined) return cwd;

    return await DroidRequestHandler.realSessionFolder(sessionId, cwd);
  }

  private static async realSessionFolder(
    sessionId: string,
    folder: string
  ): Promise<string> {
    try {
      return await fs.promises.realpath(folder);
    } catch (error) {
      throw new MetaError('Failed to resolve session cwd', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }
  }

  /**
   * The folder an unloaded session runs in on disk. A persisted cwd keeps the
   * `~` it was saved with, so lookups inside the folder go through here
   * instead of expanding it themselves. load_session reads the stored spelling
   * so a missing folder is reported as written.
   */
  private async resolveSessionFolderWithoutLoading(
    sessionId: string,
    requestCwd?: string
  ): Promise<string | undefined> {
    const cwd = await this.resolveSessionCwdWithoutLoading(
      sessionId,
      requestCwd
    );
    return cwd === undefined ? undefined : expandTilde(cwd);
  }

  private async resolveSessionCwdWithoutLoading(
    sessionId: string,
    requestCwd?: string
  ): Promise<string | undefined> {
    if (requestCwd !== undefined) {
      if (!(await this.resolveSessionCwdWithoutLoading(sessionId))) {
        throw new SessionNotFoundError(sessionId);
      }
      const validation = await validateWorkingDirectory(requestCwd);
      if (!validation.isValid || !validation.resolvedPath) {
        throw new InvalidSessionCwdError(
          requestCwd,
          validation.error ?? 'Invalid working directory'
        );
      }
      return validation.resolvedPath;
    }

    const activeCwd = this.droidRegistry.getSessionState(sessionId)?.cwd;
    if (activeCwd) return activeCwd;
    return DroidRequestHandler.readSessionCwdFromDisk(sessionId);
  }

  /** The cwd the transcript's first line records, latest first, as saved. */
  private static async readSessionCwdFromDisk(
    sessionId: string
  ): Promise<string | undefined> {
    const sessionPath = findSessionFilePath({
      factoryHome: getFactoryHome(),
      factoryDirName: getFactoryDirName(),
      sessionId,
    });
    if (!sessionPath) return undefined;

    try {
      const firstLine = await readFirstJsonlLine(sessionPath, {
        chunkSize: 4096,
        maxBytes: SESSION_SUMMARY_MAX_BYTES,
      });
      if (!firstLine) return undefined;
      const parsed = SessionSummaryEventSchema.safeParse(JSON.parse(firstLine));
      return parsed.success
        ? (parsed.data.lastCwd ?? parsed.data.cwd)
        : undefined;
    } catch (error) {
      logWarn('[Daemon] Failed to resolve session cwd from disk', {
        sessionId,
        cause: safeErrorCause(error),
      });
      return undefined;
    }
  }

  private async resolveWorkspaceFileTarget({
    sessionId,
    filePath,
    canonicalCwd,
    outsideCwdMessage,
    allowAbsoluteOutsideCwd = false,
  }: {
    sessionId: string;
    filePath: string;
    canonicalCwd: string;
    outsideCwdMessage: string;
    /**
     * Absolute paths are an explicit user choice (e.g. a chat file card for a
     * file the agent touched elsewhere), so they may resolve outside the cwd.
     * Relative paths stay contained so `..` and symlinks cannot escape.
     */
    allowAbsoluteOutsideCwd?: boolean;
  }): Promise<string> {
    const isAbsoluteInput = path.isAbsolute(filePath);
    const candidatePath = isAbsoluteInput
      ? filePath
      : path.resolve(canonicalCwd, filePath);

    let canonicalTarget: string;
    try {
      canonicalTarget = await fs.promises.realpath(candidatePath);
    } catch (error) {
      throw new MetaError('Failed to stat file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    if (isAbsoluteInput && allowAbsoluteOutsideCwd) return canonicalTarget;

    assertCanonicalPathInsideCwd({
      sessionId,
      canonicalCwd,
      canonicalTarget,
      outsideCwdMessage,
    });

    return canonicalTarget;
  }

  private async statWorkspaceFile(
    sessionId: string,
    canonicalTarget: string
  ): Promise<fs.Stats> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(canonicalTarget);
    } catch (error) {
      throw new MetaError('Failed to stat file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    if (!stat.isFile()) {
      throw new MetaError('Path is not a file', {
        sessionId,
      });
    }

    return stat;
  }

  private resolveWorkspaceDestinationTarget({
    sessionId,
    destPath,
    canonicalCwd,
  }: {
    sessionId: string;
    destPath: string;
    canonicalCwd: string;
  }): { targetPath: string; parentPath: string; writtenPath: string } {
    const pathSegments = destPath.split('/');
    if (
      !destPath.trim() ||
      pathSegments.some((segment) => !segment.trim() || segment === '.') ||
      destPath.includes('\\') ||
      destPath.includes('..') ||
      path.isAbsolute(destPath) ||
      path.win32.isAbsolute(destPath) ||
      path.posix.isAbsolute(destPath)
    ) {
      throw new MetaError(
        'destPath must be a relative workspace path without traversal segments',
        {
          sessionId,
        }
      );
    }

    const targetPath = path.resolve(canonicalCwd, destPath);
    assertCanonicalPathInsideCwd({
      sessionId,
      canonicalCwd,
      canonicalTarget: targetPath,
      outsideCwdMessage: 'Refusing to write file outside session cwd',
    });
    return {
      targetPath,
      parentPath: path.dirname(targetPath),
      writtenPath: path.relative(canonicalCwd, targetPath),
    };
  }

  private async ensureDestinationParentInsideCwd({
    sessionId,
    canonicalCwd,
    parentPath,
  }: {
    sessionId: string;
    canonicalCwd: string;
    parentPath: string;
  }): Promise<void> {
    const canonicalParent = await fs.promises
      .realpath(parentPath)
      .catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          return undefined;
        }
        throw new MetaError('Failed to resolve destination parent', {
          sessionId,
          cause: safeErrorCause(error),
        });
      });

    if (!canonicalParent) {
      const nextParent = path.dirname(parentPath);
      if (nextParent === parentPath) {
        throw new MetaError('Failed to resolve destination parent', {
          sessionId,
        });
      }
      await this.ensureDestinationParentInsideCwd({
        sessionId,
        canonicalCwd,
        parentPath: nextParent,
      });
      await fs.promises.mkdir(parentPath).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'EEXIST') {
          return;
        }
        throw new MetaError('Failed to create destination parent', {
          sessionId,
          cause: safeErrorCause(error),
        });
      });
      const createdCanonicalParent = await fs.promises
        .realpath(parentPath)
        .catch((error: unknown) => {
          throw new MetaError('Failed to resolve destination parent', {
            sessionId,
            cause: safeErrorCause(error),
          });
        });
      assertCanonicalPathInsideCwd({
        sessionId,
        canonicalCwd,
        canonicalTarget: createdCanonicalParent,
        outsideCwdMessage: 'Refusing to write file outside session cwd',
      });
      return;
    }

    assertCanonicalPathInsideCwd({
      sessionId,
      canonicalCwd,
      canonicalTarget: canonicalParent,
      outsideCwdMessage: 'Refusing to write file outside session cwd',
    });
  }

  private async openWorkspaceDestinationFile({
    sessionId,
    canonicalCwd,
    targetPath,
  }: {
    sessionId: string;
    canonicalCwd: string;
    targetPath: string;
  }): Promise<{
    canonicalTarget: string;
    fileHandle: fs.promises.FileHandle;
    openedStat: fs.Stats;
  }> {
    let canonicalTarget: string | undefined;
    let fileHandle: fs.promises.FileHandle | undefined;
    let openedStat: fs.Stats | undefined;
    try {
      const noFollowFlag = getOpenNoFollowFlag();
      const flags =
        fs.constants.O_WRONLY +
        fs.constants.O_CREAT +
        fs.constants.O_EXCL +
        noFollowFlag;
      fileHandle = await fs.promises.open(targetPath, flags, 0o600);
      openedStat = await fileHandle.stat();
      canonicalTarget = await fs.promises.realpath(targetPath);
      assertCanonicalPathInsideCwd({
        sessionId,
        canonicalCwd,
        canonicalTarget,
        outsideCwdMessage: 'Refusing to write file outside session cwd',
      });
      if (!openedStat.isFile()) {
        throw new MetaError('Path is not a file', {
          sessionId,
        });
      }
      return { canonicalTarget, fileHandle, openedStat };
    } catch (error) {
      if (canonicalTarget && openedStat) {
        await DroidRequestHandler.removeDestinationFileByIdentity({
          canonicalTarget,
          expectedStat: openedStat,
        });
      }
      await fileHandle?.close().catch(() => undefined);
      if (isErrnoException(error) && error.code === 'EEXIST') {
        throw new MetaError('Refusing to overwrite existing cwd file', {
          sessionId,
          code: JsonRpcErrorCode.CONFLICT,
        });
      }
      if (error instanceof MetaError) {
        throw error;
      }
      throw new MetaError('Failed to open destination file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }
  }

  private static async removeDestinationFileByIdentity({
    canonicalTarget,
    expectedStat,
  }: {
    canonicalTarget: string;
    expectedStat: fs.Stats;
  }): Promise<void> {
    const currentStat = await fs.promises
      .lstat(canonicalTarget)
      .catch(() => undefined);
    if (
      !currentStat ||
      currentStat.dev !== expectedStat.dev ||
      currentStat.ino !== expectedStat.ino
    ) {
      return;
    }
    await fs.promises
      .rm(canonicalTarget, { force: true })
      .catch(() => undefined);
  }

  private static createTransferByteCountingTransform({
    sessionId,
    onBytes,
  }: {
    sessionId: string;
    onBytes: (byteLength: number) => void;
  }): Transform {
    let byteLength = 0;
    return new Transform({
      transform(
        chunk: Buffer | Uint8Array | string,
        _encoding: string,
        callback: TransformCallback
      ) {
        const chunkByteLength =
          typeof chunk === 'string'
            ? Buffer.byteLength(chunk)
            : chunk.byteLength;
        byteLength += chunkByteLength;
        const sizeCapError = DroidRequestHandler.createTransferSizeCapError(
          sessionId,
          byteLength
        );
        if (sizeCapError) {
          callback(sizeCapError);
          return;
        }
        onBytes(chunkByteLength);
        callback(null, chunk);
      },
    });
  }

  private static async openStableWorkspaceFileForTransfer({
    sessionId,
    filePath,
    expectedStat,
  }: {
    sessionId: string;
    filePath: string;
    expectedStat: fs.Stats;
  }): Promise<{
    contentLength: number;
    fileHandle: fs.promises.FileHandle;
  }> {
    let fileHandle: fs.promises.FileHandle | undefined;
    try {
      const noFollowFlag = getOpenNoFollowFlag();
      const flags = fs.constants.O_RDONLY + noFollowFlag;
      fileHandle = await fs.promises.open(filePath, flags);
      const openedStat = await fileHandle.stat();
      if (!openedStat.isFile()) {
        throw new MetaError('Path is not a file', {
          sessionId,
        });
      }
      if (
        openedStat.dev !== expectedStat.dev ||
        openedStat.ino !== expectedStat.ino ||
        openedStat.size !== expectedStat.size
      ) {
        throw new MetaError('Cwd file changed before transfer', {
          sessionId,
        });
      }
      DroidRequestHandler.assertTransferSizeWithinCap(
        sessionId,
        openedStat.size
      );
      return {
        contentLength: openedStat.size,
        fileHandle,
      };
    } catch (error) {
      await fileHandle?.close().catch(() => undefined);
      if (error instanceof MetaError) {
        throw error;
      }
      throw new MetaError('Failed to open cwd file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }
  }

  /**
   * Whether this resolved workspace path is a session transcript: a `.jsonl`
   * file under this factory home's sessions directory, which is where the CLI
   * keeps every transcript (the global, per-project and `btw/` layouts all sit
   * under it).
   *
   * Identity, not content: a transcript is a session's file for as long as it
   * exists, while a byte pattern would also refuse ordinary workspace files
   * that quote a summary, and would miss a transcript whose summary sits deep
   * in the file. When the sessions directory cannot be resolved, no identity
   * can be proven, so the editor keeps its behavior from before this guard.
   */
  private static isSessionTranscriptPath(filePath: string): boolean {
    if (path.extname(filePath) !== '.jsonl') return false;
    let canonicalSessionsDir: string;
    try {
      canonicalSessionsDir = fs.realpathSync(
        path.join(getFactoryHome(), getFactoryDirName(), 'sessions')
      );
    } catch (error) {
      logWarn('[Daemon] Failed to resolve the sessions directory', {
        cause: safeErrorCause(error),
      });
      return false;
    }
    return !isPathOutsideCwd(canonicalSessionsDir, filePath);
  }

  private static async openStableWorkspaceFileForWrite({
    sessionId,
    filePath,
    expectedStat,
  }: {
    sessionId: string;
    filePath: string;
    expectedStat: fs.Stats;
  }): Promise<fs.promises.FileHandle> {
    let fileHandle: fs.promises.FileHandle | undefined;
    try {
      const noFollowFlag = getOpenNoFollowFlag();
      const flags = fs.constants.O_RDWR + noFollowFlag;
      fileHandle = await fs.promises.open(filePath, flags);
      const openedStat = await fileHandle.stat();
      if (
        !openedStat.isFile() ||
        openedStat.dev !== expectedStat.dev ||
        openedStat.ino !== expectedStat.ino ||
        openedStat.size !== expectedStat.size
      ) {
        throw new MetaError('Workspace file changed before write', {
          sessionId,
        });
      }
      return fileHandle;
    } catch (error) {
      await fileHandle?.close().catch(() => undefined);
      if (error instanceof MetaError) {
        throw error;
      }
      throw new MetaError('Failed to open workspace file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }
  }

  private static async *readResponseBodyChunks(
    body: ReadableStream<Uint8Array>
  ): AsyncGenerator<Uint8Array> {
    const reader = body.getReader();
    let completed = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          return;
        }
        if (value) yield value;
      }
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }
  }

  private static async streamTransferResponseToFile({
    sessionId,
    response,
    fileHandle,
  }: {
    sessionId: string;
    response: Response;
    fileHandle: fs.promises.FileHandle;
  }): Promise<number> {
    if (!response.body) {
      return 0;
    }

    let byteLength = 0;
    await pipeline(
      Readable.from(DroidRequestHandler.readResponseBodyChunks(response.body)),
      DroidRequestHandler.createTransferByteCountingTransform({
        sessionId,
        onBytes: (chunkByteLength) => {
          byteLength += chunkByteLength;
        },
      }),
      fileHandle.createWriteStream({ autoClose: true })
    );

    return byteLength;
  }

  private static async streamFileToPutUrl({
    sessionId,
    url,
    filePath,
    contentType,
    expectedStat,
  }: {
    sessionId: string;
    url: URL;
    filePath: string;
    contentType: string;
    expectedStat: fs.Stats;
  }): Promise<number> {
    const client =
      url.protocol === 'https:'
        ? https
        : url.protocol === 'http:'
          ? http
          : undefined;
    if (!client) {
      throw new MetaError('Only HTTP(S) file transfers are supported', {
        sessionId,
      });
    }

    const { contentLength, fileHandle } =
      await DroidRequestHandler.openStableWorkspaceFileForTransfer({
        sessionId,
        filePath,
        expectedStat,
      });

    try {
      return await new Promise<number>((resolve, reject) => {
        const { clear, signal } =
          DroidRequestHandler.createFileTransferTimeoutSignal();
        let byteLength = 0;
        let settled = false;
        const settle = (error?: unknown, statusCode?: number) => {
          if (settled) return;
          settled = true;
          clear();
          if (error) {
            reject(error);
            return;
          }
          resolve(statusCode ?? 0);
        };

        const request = client.request(
          url,
          {
            method: 'PUT',
            signal,
            headers: {
              'content-length': String(contentLength),
              'content-type': contentType,
            },
          },
          (response) => {
            response.on('error', (error) => settle(error));
            response.resume();
            response.on('end', () => settle(undefined, response.statusCode));
          }
        );
        request.on('error', (error) => settle(error));

        const source =
          contentLength === 0
            ? Readable.from([])
            : fileHandle.createReadStream({
                start: 0,
                end: contentLength - 1,
                autoClose: false,
              });
        pipeline(
          source,
          DroidRequestHandler.createTransferByteCountingTransform({
            sessionId,
            onBytes: (chunkByteLength) => {
              byteLength += chunkByteLength;
            },
          }),
          request
        )
          .then(() => {
            if (byteLength !== contentLength) {
              const error = new MetaError('Uploaded file size mismatch', {
                sessionId,
                size: byteLength,
              });
              request.destroy(error);
              settle(error);
            }
          })
          .catch((error) => {
            request.destroy(error instanceof Error ? error : undefined);
            settle(error);
          });
      });
    } finally {
      await fileHandle.close().catch(() => undefined);
    }
  }

  private static createFileTransferTimeoutSignal(): {
    clear: () => void;
    signal: AbortSignal;
  } {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort(new Error('File transfer timed out'));
    }, FILE_TRANSFER_REQUEST_TIMEOUT_MS);
    timeout.unref?.();
    return {
      clear: () => clearTimeout(timeout),
      signal: controller.signal,
    };
  }

  private static parseAllowedFileTransferUrl(
    sessionId: string,
    url: string
  ): URL {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch (error) {
      throw new MetaError('Invalid file transfer URL', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    if (!isAllowedFileTransferUrl(parsedUrl)) {
      throw new MetaError('File transfer URL is not an approved S3 endpoint', {
        sessionId,
      });
    }

    return parsedUrl;
  }

  /**
   * The local shared folder of the workstream `sessionId` orchestrates, for
   * the shared folder methods. Refused for a shared-session member, for any
   * session that is not an orchestrator, and for a workstream whose folder is
   * on Prem or not created yet.
   */
  private async resolveLocalSharedFolder(
    context: IAuthedDaemonConnection,
    sessionId: string
  ): Promise<string> {
    if (getSharedSessionScope(context.user)) {
      throw refuseSharedFolderRequest(
        "Only the workstream's owner can change its shared folder",
        DaemonSharedFolderRefusalReason.NotOwner,
        sessionId
      );
    }
    let folderPath: string | undefined;
    try {
      folderPath = this.getLocalSharedFolderPath(sessionId);
    } catch (error) {
      throw new MetaError('Failed to resolve the shared folder', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }
    if (!folderPath) {
      throw refuseSharedFolderRequest(
        'This session is not a workstream orchestrator with a local shared folder',
        DaemonSharedFolderRefusalReason.NoLocalFolder,
        sessionId
      );
    }
    return folderPath;
  }

  /**
   * The shared folder the workstream `sessionId` orchestrates keeps on this
   * machine; undefined for any other session, and while the folder is on Prem
   * or not created yet.
   */
  private getLocalSharedFolderPath(sessionId: string): string | undefined {
    const tags = this.getSessionTags(sessionId);
    if (!isOwnMissionV2Orchestrator(sessionId, tags)) return undefined;
    const folder = resolveWorkstreamSharedFolderSync({
      orchestratorSessionId: sessionId,
      spaceId: getMissionV2SpaceId(tags),
    });
    return folder.kind === 'local' ? folder.path : undefined;
  }

  /** {@link getLocalSharedFolderPath}, with a failure to resolve the folder logged and answered as no folder. */
  private findLocalSharedFolderPath(sessionId: string): string | undefined {
    try {
      return this.getLocalSharedFolderPath(sessionId);
    } catch (error) {
      logWarn('[Daemon] Failed to resolve a workstream shared folder', {
        sessionId,
        cause: safeErrorCause(error),
      });
      return undefined;
    }
  }

  /** Whether `candidatePath` is inside the local shared folder `sessionId` orchestrates. */
  private async isInLocalSharedFolder(
    sessionId: string,
    candidatePath: string
  ): Promise<boolean> {
    const folder = this.findLocalSharedFolderPath(sessionId);
    if (!folder) return false;
    const realFolder = await fs.promises.realpath(folder).catch(() => folder);
    return [folder, realFolder].some(
      (root) => !isPathOutsideCwd(root, candidatePath)
    );
  }

  /**
   * Reads the contents of a workspace file for renderer-side preview.
   * Relative inputs are resolved against the session cwd. Absolute inputs are
   * read directly, matching the file access model used by Droid tools. Caps
   * reads at 15 MB.
   */
  private async handleGetWorkspaceFileContent(
    request: DaemonGetWorkspaceFileContentRequest,
    scope: WorkspaceAccessScope
  ): Promise<DaemonGetWorkspaceFileContentResult> {
    const { isSharedSessionMember } = scope;
    const { sessionId, filePath, metadataOnly, allowDirectory } =
      request.params;
    // A viewer's request reads the session's folder once, for the refusal
    // and for the read: the session can move to another folder in between.
    let viewerCwd: string | undefined;
    if (scope.isSharedSessionViewer) {
      viewerCwd = await this.resolveCanonicalSessionCwd(
        sessionId,
        'read workspace file'
      );
      // Before the path is looked at, so a viewer is answered the same for a
      // file that is there and one that is not.
      await DroidRequestHandler.refuseViewerHomeFolderRead({
        sessionId,
        folder: viewerCwd,
        scope,
      });
    }
    const trimmedPath = filePath.trim();
    // Workspace paths and cwds are user-generated content and must stay
    // out of telemetry per packages/logging/src/metadata/types.ts. We
    // only attach sessionId / cause / size to errors thrown from here.
    if (!trimmedPath) {
      throw new MetaError('filePath is required', { sessionId });
    }

    let candidatePath: string;
    if (request.params.cwd === undefined && path.isAbsolute(trimmedPath)) {
      candidatePath = trimmedPath;
    } else {
      const canonicalCwd =
        viewerCwd ??
        (await this.resolveCanonicalSessionCwd(
          sessionId,
          'read workspace file',
          request.params.cwd
        ));
      candidatePath = path.resolve(canonicalCwd, trimmedPath);
    }

    let canonicalTarget: string;
    try {
      canonicalTarget = await fs.promises.realpath(candidatePath);
    } catch (error) {
      if (
        isErrnoException(error) &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR') &&
        !isSharedSessionMember &&
        (await this.isInLocalSharedFolder(sessionId, candidatePath))
      ) {
        // Typed, so a client tells a missing file from a failed read without
        // listing the folder.
        throw refuseSharedFolderRequest(
          'No such file in the shared folder',
          DaemonSharedFolderRefusalReason.NotFound,
          sessionId
        );
      }
      throw new MetaError('Failed to stat file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    if (isSharedSessionMember) {
      assertCanonicalPathInsideCwd({
        sessionId,
        canonicalCwd:
          viewerCwd ??
          (await this.resolveCanonicalSessionCwd(
            sessionId,
            'read workspace file'
          )),
        canonicalTarget,
        outsideCwdMessage:
          'Shared session members can only read inside the session working directory',
      });
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(canonicalTarget);
    } catch (error) {
      throw new MetaError('Failed to stat file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    // Directories only ever answer an explicit metadata existence check, and
    // only inside the session cwd: scoped listings reject a folder whose real
    // path escapes it (a symlink to an outside directory), so the Files tree
    // could not show it.
    let isDirectory = false;
    if (metadataOnly && allowDirectory && stat.isDirectory()) {
      const canonicalCwd =
        viewerCwd ??
        (await this.resolveCanonicalSessionCwd(
          sessionId,
          'read workspace file',
          request.params.cwd
        ));
      isDirectory = !isPathOutsideCwd(canonicalCwd, canonicalTarget);
    }
    if (!stat.isFile() && !isDirectory) {
      throw new MetaError('Path is not a file', {
        sessionId,
      });
    }

    if (metadataOnly) {
      return {
        content: '',
        byteLength: isDirectory ? 0 : stat.size,
        encoding: 'utf8',
        ...(isDirectory
          ? { isDirectory: true }
          : {
              mimeType: this.detectPreviewMimeType(canonicalTarget),
              modifiedAtMs: getModifiedAtMs(stat),
            }),
      };
    }

    if (stat.size > DAEMON_WORKSPACE_FILE_READ_MAX_BYTES) {
      if (
        !isSharedSessionMember &&
        (await this.isInLocalSharedFolder(sessionId, canonicalTarget))
      ) {
        throw refuseSharedFolderRequest(
          'The file is larger than 15 MB',
          DaemonSharedFolderRefusalReason.TooLarge,
          sessionId
        );
      }
      throw new MetaError('File exceeds 15MB preview cap', {
        sessionId,
        size: stat.size,
      });
    }

    let buffer: Buffer;
    let modifiedAtMs: number;
    try {
      const fileHandle = await fs.promises.open(canonicalTarget, 'r');
      try {
        // Taken before the bytes, so a change made during the read leaves
        // the older version, and a write based on it is refused.
        modifiedAtMs = getModifiedAtMs(await fileHandle.stat());
        buffer = await fileHandle.readFile();
      } finally {
        await fileHandle.close().catch(() => undefined);
      }
    } catch (error) {
      throw new MetaError('Failed to read file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }
    const encoding = request.params.encoding ?? 'utf8';
    const mimeType = this.detectPreviewMimeType(canonicalTarget);

    if (encoding === 'base64') {
      return {
        content: buffer.toString('base64'),
        byteLength: buffer.byteLength,
        encoding: 'base64',
        mimeType,
        fingerprint: fingerprintFileBytes(buffer),
        modifiedAtMs,
      };
    }

    if (this.isProbablyBinaryBuffer(buffer)) {
      return {
        content: '',
        byteLength: buffer.byteLength,
        encoding: 'utf8',
        mimeType,
        isBinary: true,
        modifiedAtMs,
      };
    }

    return {
      content: buffer.toString('utf-8'),
      byteLength: buffer.byteLength,
      encoding: 'utf8',
      mimeType,
      fingerprint: fingerprintFileBytes(buffer),
      modifiedAtMs,
    };
  }

  /**
   * Reads an image or video an agent message in the session embeds, for the
   * transcript. Owners and members are held to the same rules, and a member
   * may read outside the session's working directory, since only what an
   * agent chose to show is readable.
   */
  private async handleGetTranscriptMedia(
    request: DaemonGetTranscriptMediaRequest
  ): Promise<DaemonGetTranscriptMediaResult> {
    const { sessionId, filePath } = request.params;
    return await readTranscriptMedia({
      sessionId,
      filePath,
      getEmbeddedPaths: async () => {
        const sessionPath = findSessionFilePath({
          factoryHome: getFactoryHome(),
          factoryDirName: getFactoryDirName(),
          sessionId,
        });
        return sessionPath
          ? ((await readSessionMediaPaths({ sessionId, sessionPath })) ?? [])
          : [];
      },
    });
  }

  /**
   * Overwrites an existing workspace text file with new UTF-8 contents for
   * the client-side file editor. Relative paths are confined to the request
   * cwd (or session cwd when omitted); absolute paths are written directly,
   * matching reads. Writes only replace existing files and refuse binary
   * targets. An optional `baseFingerprint` makes the write conditional: when
   * the file on disk no longer hashes to it, the request fails with a
   * CONFLICT the client resolves by reloading, never by silently clobbering.
   */
  private async handleWriteWorkspaceFileContent(
    request: DaemonWriteWorkspaceFileContentRequest,
    { isSharedSessionMember }: WorkspaceAccessScope
  ): Promise<DaemonWriteWorkspaceFileContentResult> {
    const { sessionId, filePath, content, baseFingerprint } = request.params;
    const trimmedPath = filePath.trim();
    // Workspace paths and file contents are user-generated content and must
    // stay out of telemetry per packages/logging/src/metadata/types.ts. Only
    // sessionId / cause / size may be attached to errors thrown from here.
    if (!trimmedPath) {
      throw new MetaError('filePath is required', { sessionId });
    }

    // Writes are capped at the read limit so a written file can be read back.
    const contentBuffer = Buffer.from(content, 'utf-8');
    if (contentBuffer.byteLength > DAEMON_WORKSPACE_FILE_READ_MAX_BYTES) {
      throw new MetaError('File content exceeds 15MB write cap', {
        sessionId,
        size: contentBuffer.byteLength,
      });
    }

    const canonicalCwd = await this.resolveCanonicalSessionCwd(
      sessionId,
      'write workspace file',
      request.params.cwd
    );
    const canonicalTarget = await this.resolveWorkspaceFileTarget({
      sessionId,
      filePath: trimmedPath,
      canonicalCwd,
      outsideCwdMessage: 'Refusing to write file outside session cwd',
      allowAbsoluteOutsideCwd: !isSharedSessionMember,
    });
    // Git runs config such as core.fsmonitor as commands on the next diff, so
    // a member editing Git metadata could run code without an agent turn.
    if (
      isSharedSessionMember &&
      path
        .relative(canonicalCwd, canonicalTarget)
        .split(path.sep)
        .some((segment) => segment.toLowerCase() === '.git')
    ) {
      throw new MetaError('Shared session members cannot edit Git metadata', {
        sessionId,
      });
    }
    const stat = await this.statWorkspaceFile(sessionId, canonicalTarget);
    if (stat.size > DAEMON_WORKSPACE_FILE_READ_MAX_BYTES) {
      throw new MetaError('File exceeds 15MB write cap', {
        sessionId,
        size: stat.size,
      });
    }

    const fileHandle =
      await DroidRequestHandler.openStableWorkspaceFileForWrite({
        sessionId,
        filePath: canonicalTarget,
        expectedStat: stat,
      });
    try {
      let currentBuffer: Buffer;
      try {
        currentBuffer = await fileHandle.readFile();
      } catch (error) {
        throw new MetaError('Failed to read file', {
          sessionId,
          cause: safeErrorCause(error),
        });
      }

      if (this.isProbablyBinaryBuffer(currentBuffer)) {
        throw new MetaError('Refusing to overwrite binary file', {
          sessionId,
        });
      }

      // Transcripts are append-only under `.events.lock`, and the message
      // index keep in the CLI trusts that nothing else rewrites their bytes;
      // this editor is the only in-product writer that would.
      if (DroidRequestHandler.isSessionTranscriptPath(canonicalTarget)) {
        throw new MetaError(
          'Session transcripts are append-only and cannot be rewritten through the file editor',
          { sessionId }
        );
      }

      if (
        baseFingerprint !== undefined &&
        fingerprintFileBytes(currentBuffer) !== baseFingerprint
      ) {
        throw new MetaError('File changed since the edit started', {
          sessionId,
          code: JsonRpcErrorCode.CONFLICT,
        });
      }

      await writeFully(fileHandle, contentBuffer);
      await fileHandle.truncate(contentBuffer.byteLength);
    } catch (error) {
      if (error instanceof MetaError) {
        throw error;
      }
      throw new MetaError('Failed to write file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    } finally {
      await fileHandle.close().catch(() => undefined);
    }

    return {
      byteLength: contentBuffer.byteLength,
      fingerprint: fingerprintFileBytes(contentBuffer),
    };
  }

  private async handleGetGitDiffFileContents(
    request: DaemonGetGitDiffFileContentsRequest,
    scope: WorkspaceAccessScope
  ): Promise<DaemonGetGitDiffFileContentsResult> {
    const sessionCwd = await this.resolveCanonicalSessionCwd(
      request.params.sessionId,
      'read git diff file contents',
      request.params.cwd
    );
    await DroidRequestHandler.refuseViewerHomeFolderRead({
      sessionId: request.params.sessionId,
      folder: sessionCwd,
      scope,
    });
    const base = await DroidRequestHandler.resolveDiffBaseBranch({
      cwd: sessionCwd,
      requestedBaseBranch: request.params.baseBranch,
    });
    if (!base) {
      throw new MetaError('Session working directory is not a Git repository', {
        sessionId: request.params.sessionId,
      });
    }
    return await GitDiffFileContentsReader.read({
      params: request.params,
      sessionCwd,
      // A viewer reads the session's folder, not the rest of the repository
      // it may sit in.
      confineToSessionCwd: scope.isSharedSessionViewer,
      baseBranch: base.baseBranch,
      runGitCommand: GitProcess.runGitCommand,
    });
  }

  private async handlePushCwdFileToUrl(
    request: DaemonPushCwdFileToUrlRequest
  ): Promise<DaemonPushCwdFileToUrlResult> {
    const { sessionId, filePath, presignedPutUrl, contentType } =
      request.params;
    const trimmedPath = filePath.trim();
    if (!trimmedPath) {
      throw new MetaError('filePath is required', { sessionId });
    }

    const canonicalCwd = await this.resolveCanonicalSessionCwd(
      sessionId,
      'push cwd file',
      request.params.cwd
    );
    const canonicalTarget = await this.resolveWorkspaceFileTarget({
      sessionId,
      filePath: trimmedPath,
      canonicalCwd,
      outsideCwdMessage: 'Refusing to push file outside session cwd',
      allowAbsoluteOutsideCwd: true,
    });
    const stat = await this.statWorkspaceFile(sessionId, canonicalTarget);

    if (stat.size > MAX_FILE_TRANSFER_BYTES) {
      throw new MetaError('File exceeds 2 GiB transfer size cap', {
        sessionId,
        size: stat.size,
      });
    }

    const parsedPutUrl = DroidRequestHandler.parseAllowedFileTransferUrl(
      sessionId,
      presignedPutUrl
    );

    let statusCode: number;
    try {
      statusCode = await DroidRequestHandler.streamFileToPutUrl({
        sessionId,
        url: parsedPutUrl,
        filePath: canonicalTarget,
        contentType: contentType ?? 'application/octet-stream',
        expectedStat: stat,
      });
    } catch (error) {
      if (error instanceof MetaError) {
        throw error;
      }
      throw new MetaError('Failed to upload cwd file to S3', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    if (statusCode < 200 || statusCode >= 300) {
      throw new MetaError('Failed to upload cwd file to S3', {
        sessionId,
        cause: new MetaError('S3 PUT failed', { statusCode }),
      });
    }

    return { byteLength: stat.size };
  }

  private async handlePullUrlToCwdFile(
    request: DaemonPullUrlToCwdFileRequest
  ): Promise<DaemonPullUrlToCwdFileResult> {
    const { sessionId, presignedGetUrl, destPath, expectedContentLength } =
      request.params;

    const canonicalCwd = await this.resolveCanonicalSessionCwd(
      sessionId,
      'pull URL to cwd file'
    );
    const { targetPath, parentPath, writtenPath } =
      this.resolveWorkspaceDestinationTarget({
        sessionId,
        destPath,
        canonicalCwd,
      });
    const parsedGetUrl = DroidRequestHandler.parseAllowedFileTransferUrl(
      sessionId,
      presignedGetUrl
    );
    await this.ensureDestinationParentInsideCwd({
      sessionId,
      canonicalCwd,
      parentPath,
    });
    const { canonicalTarget, fileHandle, openedStat } =
      await this.openWorkspaceDestinationFile({
        sessionId,
        canonicalCwd,
        targetPath,
      });

    const cleanupDestination = async () => {
      await fileHandle.close().catch(() => undefined);
      await DroidRequestHandler.removeDestinationFileByIdentity({
        canonicalTarget,
        expectedStat: openedStat,
      });
    };

    const { clear, signal } =
      DroidRequestHandler.createFileTransferTimeoutSignal();
    try {
      let response: Response;
      try {
        response = await fetch(parsedGetUrl.toString(), {
          method: 'GET',
          redirect: 'error',
          signal,
        });
      } catch (error) {
        await cleanupDestination();
        throw new MetaError('Failed to download cwd file from S3', {
          sessionId,
          cause: safeErrorCause(error),
        });
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        await cleanupDestination();
        throw new MetaError('Failed to download cwd file from S3', {
          sessionId,
          cause: new Error('S3 GET failed'),
        });
      }

      const declaredContentLength =
        DroidRequestHandler.parseContentLength(response);
      if (declaredContentLength !== undefined) {
        try {
          DroidRequestHandler.assertTransferSizeWithinCap(
            sessionId,
            declaredContentLength
          );
          DroidRequestHandler.assertExpectedContentLengthMatches({
            sessionId,
            expectedContentLength,
            actualContentLength: declaredContentLength,
          });
        } catch (error) {
          await response.body?.cancel().catch(() => undefined);
          await cleanupDestination();
          throw error;
        }
      }

      let byteLength: number;
      try {
        byteLength = await DroidRequestHandler.streamTransferResponseToFile({
          sessionId,
          response,
          fileHandle,
        });
      } catch (error) {
        await cleanupDestination();
        if (error instanceof MetaError) {
          throw error;
        }
        throw new MetaError('Failed to write cwd file', {
          sessionId,
          cause: safeErrorCause(error),
        });
      }
      try {
        DroidRequestHandler.assertExpectedContentLengthMatches({
          sessionId,
          expectedContentLength,
          actualContentLength: byteLength,
        });
      } catch (error) {
        await cleanupDestination();
        throw error;
      }

      await fileHandle.close().catch(() => undefined);
      return { byteLength, writtenPath };
    } finally {
      clear();
    }
  }

  private detectPreviewMimeType(filePath: string): string | undefined {
    const ext = path.extname(filePath).toLowerCase();
    return PREVIEW_MIME_BY_EXTENSION[ext];
  }

  private isProbablyBinaryBuffer(buffer: Buffer): boolean {
    // A NUL byte in the leading sample is a reliable signal that the file is
    // binary rather than UTF-8 text. We only inspect the start to stay cheap
    // on large files.
    const sampleLength = Math.min(buffer.byteLength, 8000);
    for (let i = 0; i < sampleLength; i++) {
      if (buffer[i] === 0) return true;
    }
    return false;
  }

  private async handleGetRewindInfo(
    context: IAuthedDaemonConnection,
    request: DaemonGetRewindInfoRequest
  ): Promise<DaemonGetRewindInfoResult> {
    const { sessionId, messageId } = request.params;
    logInfo('[Daemon] GetRewindInfo received', { sessionId, messageId });

    const client = await this.connectedTargetSessionClient(context, sessionId);
    const response = await client.getRewindInfo({ messageId });
    if (response.error) {
      throw new MetaError('Failed to get rewind info', {
        code: response.error.code,
        message: response.error.message,
      });
    }

    return DaemonGetRewindInfoResultSchema.parse(response.result);
  }

  private async handleExecuteRewind(
    request: DaemonExecuteRewindRequest
  ): Promise<DaemonExecuteRewindResult> {
    const { sessionId, messageId, filesToRestore, filesToDelete, forkTitle } =
      request.params;
    logInfo('[Daemon] ExecuteRewind received', { sessionId, messageId });

    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) {
      throw new MetaError('No active session found for ID', { sessionId });
    }

    const response = await client.executeRewind({
      messageId,
      filesToRestore,
      filesToDelete,
      forkTitle,
    });
    if (response.error) {
      throw new ForwardedDroidRpcError('Failed to execute rewind', {
        code: response.error.code,
        droidMessage: response.error.message,
        sessionId,
        data: response.error.data,
      });
    }

    return DaemonExecuteRewindResultSchema.parse(response.result);
  }

  private async handleCompactSession(
    request: DaemonCompactSessionRequest
  ): Promise<DaemonCompactSessionResult> {
    const { sessionId, customInstructions, mode } = request.params;
    logInfo('[Daemon] CompactSession received', { sessionId });

    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) {
      throw new MetaError('No active session found for ID', { sessionId });
    }

    const response = await client.compactSession({ customInstructions, mode });
    if (response.error) {
      // The droid's own text (busy turn, summarizer failure) is the only
      // actionable signal for the user; the generic wrapper hides it.
      throw new ForwardedDroidRpcError('Failed to compact session', {
        code:
          resolveJsonRpcErrorCode(response.error.code) ??
          JsonRpcErrorCode.INTERNAL_ERROR,
        droidMessage: response.error.message,
        sessionId,
        data: response.error.data,
      });
    }

    return DaemonCompactSessionResultSchema.parse(response.result);
  }

  private async handleForkSession(
    context: IAuthedDaemonConnection,
    request: DaemonForkSessionRequest
  ): Promise<DaemonForkSessionResult> {
    const { sessionId, title } = request.params;
    // A member forks only to ask a side question, so its fork is always a
    // read-only side chat listed only to that member, whatever tags it asked
    // for.
    const tags = getSharedSessionScope(context.user)
      ? getMemberSideChatForkTags(context.user, request.params.tags)
      : request.params.tags;
    logInfo('[Daemon] ForkSession received', { sessionId });

    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) {
      throw new MetaError('No active session found for ID', { sessionId });
    }

    const forkParams = title || tags ? { title, tags } : undefined;
    const response = await client.forkSession(forkParams);
    if (response.error) {
      throw new ForwardedDroidRpcError('Failed to fork session', {
        code: response.error.code,
        droidMessage: response.error.message,
        sessionId,
        data: response.error.data,
      });
    }

    const result = DaemonForkSessionResultSchema.parse(response.result);

    // Mirror the fork's on-disk tags into the in-memory registry so
    // listOpenedSessions filtering (e.g. btw-fork exclusion) works
    // before any updateSessionSettings RPC is issued for the new
    // session.
    if (tags && tags.length > 0) {
      this.droidRegistry.setSessionTags(result.newSessionId, tags);
    }

    return result;
  }

  /**
   * Checks whether a session can be copied, for the only user who may send
   * the copy.
   */
  private async handleCheckSessionCopy(
    context: IAuthedDaemonConnection,
    request: DaemonCheckSessionCopyRequest
  ): Promise<DaemonCheckSessionCopyResult> {
    this.assertOwnUserSendsSessions(context);
    return await this.sessionSender.check(request.params);
  }

  /**
   * Copies a session to an agent profile's Computer. Only the daemon's own
   * user may: the copy is reserved with this daemon's credential, which an
   * act-as operator or a member must not spend.
   */
  private async handleSendSession(
    context: IAuthedDaemonConnection,
    request: DaemonSendSessionRequest
  ): Promise<DaemonSendSessionResult> {
    this.assertOwnUserSendsSessions(context);
    const settings = DroidRequestHandler.readCurrentSessionSettings(
      request.params.sessionId
    );
    return await this.sessionSender.send(request.params, {
      openSummarySource: () =>
        this.sessionSummarySource(context, request.params.sessionId),
      ...(settings?.model && {
        modelPick: {
          model: settings.model,
          ...(settings.reasoningEffort && {
            reasoningEffort: settings.reasoningEffort,
          }),
        },
      }),
    });
  }

  private assertOwnUserSendsSessions(context: IAuthedDaemonConnection): void {
    if (context.user.operator) {
      throw new MetaError(
        "Only this Computer's own user can send its sessions to another Computer"
      );
    }
  }

  /**
   * The Droid running `sessionId`, opened like a delivery target when it is
   * not already open. A request it refuses rejects with
   * {@link ForwardedDroidRpcError}, carrying its JSON-RPC code.
   */
  private async sessionSummarySource(
    context: IAuthedDaemonConnection,
    sessionId: string
  ): Promise<SessionSummarySource> {
    const client = await this.connectedTargetSessionClient(context, sessionId);
    const refused = (
      message: string,
      error: { code: number; message: string }
    ) =>
      new ForwardedDroidRpcError(message, {
        code:
          resolveJsonRpcErrorCode(error.code) ??
          JsonRpcErrorCode.INTERNAL_ERROR,
        droidMessage: error.message,
        sessionId,
      });
    return {
      getHandoffSummary: async () => {
        const response = await client.getHandoffSummary();
        if (response.error) {
          throw refused('Failed to summarize the session', response.error);
        }
        return GetHandoffSummaryResultSchema.parse(response.result);
      },
      summarizeForMembers: async (params) => {
        const response = await client.summarizeForMembers(params);
        if (response.error) {
          throw refused(
            'Failed to summarize the session for members',
            response.error
          );
        }
        return SummarizeForMembersResultSchema.parse(response.result);
      },
    };
  }

  /**
   * Sends `connection` the latest progress of each copy this daemon is
   * sending or recently sent. Member connections never see copies, as they
   * never see broadcasts that name no session of theirs.
   */
  replaySessionTransferProgress(connection: IAuthedDaemonConnection): void {
    if (getSharedSessionScope(connection.user)) return;
    this.sessionSender.replay((message) => connection.sendMessage(message));
  }

  /**
   * Stages one piece of a session another daemon is copying here, for the
   * session a `create` grant reserved; the last piece starts it. Pieces may
   * only arrive for a session that does not exist yet, so an existing
   * session is never rewritten through this path. The session starts the
   * way a member's initialize does, with the grant's settings and the
   * transcript and code it was sent.
   */
  private async handleImportSession(
    context: IAuthedDaemonConnection,
    request: DaemonImportSessionRequest,
    sharedSession: DaemonSharedSessionScope | undefined
  ): Promise<DaemonImportSessionResult> {
    const { sessionId, title } = request.params;
    // Only a copy's create grant may import, so the session it starts is
    // always restricted to what a member may set.
    if (
      !sharedSession ||
      sharedSession.mode !== SharedSessionGrantMode.Create
    ) {
      throw new SessionNotFoundError(sessionId);
    }
    if (
      this.sessionLoads.pendingInitialize(sessionId) ||
      this.hasLocalSession(sessionId)
    ) {
      throw new SharedSessionAlreadyExistsError(sessionId);
    }
    const imported = this.sessionImports.stagePiece(
      request.params,
      connectionPrincipal(context)
    );
    if (!imported) return {};
    this.assertSharedSessionInitializeAllowed(sharedSession);
    const admission = admitSharedSessionRequest({
      scope: sharedSession,
      user: context.user,
      method: DaemonDroidMethod.INITIALIZE_SESSION,
      params: {
        machineId: this.machineId,
        cwd: '~',
        sessionId,
        // The daemon never forwards an initialize's token to the session.
        token: '',
        ...(title !== undefined && { title }),
      },
      getSessionTags: () => undefined,
    });
    if (!admission.admitted) throw new SessionNotFoundError(sessionId);
    const initializeRequest = DaemonInitializeSessionRequestSchema.parse({
      ...request,
      method: DaemonDroidMethod.INITIALIZE_SESSION,
      params: admission.params,
    });
    await this.handleInitializeSession(context, initializeRequest, imported);
    return {};
  }

  private async handleWarmupCache(
    request: DaemonWarmupCacheRequest
  ): Promise<Record<string, never>> {
    const { sessionId } = request.params;
    logInfo('[Daemon] Ignoring deprecated WarmupCache request', { sessionId });

    return {};
  }

  /**
   * Asks the session's worker and relays its answer, which the worker client
   * has already parsed; parsing it again here would only turn a reply the
   * caller can read into a failed request. A worker's error keeps its code
   * under `failure`.
   */
  private async askSessionWorker<Result>(
    context: IAuthedDaemonConnection,
    sessionId: string,
    ask: (
      client: DroidClient
    ) => Promise<
      { error: { code: number; message: string } } | { result: Result }
    >,
    failure: string
  ): Promise<Result> {
    const client = await this.connectedTargetSessionClient(context, sessionId);
    const response = await ask(client);
    if ('error' in response) {
      throw new ForwardedDroidRpcError(failure, {
        code: response.error.code,
        droidMessage: response.error.message,
        sessionId,
      });
    }

    return response.result;
  }

  private async handleGetContextBreakdown(
    context: IAuthedDaemonConnection,
    request: DaemonGetContextBreakdownRequest
  ): Promise<DaemonGetContextBreakdownResult> {
    const { sessionId } = request.params;
    logInfo('[Daemon] GetContextBreakdown received', { sessionId });

    return await this.askSessionWorker<DaemonGetContextBreakdownResult>(
      context,
      sessionId,
      (client) => client.getContextBreakdown(),
      'Failed to get context breakdown'
    );
  }

  private async handleGetContextStats(
    context: IAuthedDaemonConnection,
    request: DaemonGetContextStatsRequest
  ): Promise<DaemonGetContextStatsResult> {
    const { sessionId } = request.params;
    logInfo('[Daemon] GetContextStats received', { sessionId });

    return await this.askSessionWorker<DaemonGetContextStatsResult>(
      context,
      sessionId,
      (client) => client.getContextStats(),
      'Failed to get context stats'
    );
  }

  private async handleListTools(
    context: IAuthedDaemonConnection,
    request: DaemonListToolsRequest
  ): Promise<DaemonListToolsResult> {
    const { sessionId, ...params } = request.params;
    logInfo('[Daemon] ListTools received', { sessionId });

    return await this.askSessionWorker<DaemonListToolsResult>(
      context,
      sessionId,
      (client) => client.listTools(params),
      'Failed to list tools'
    );
  }

  private async handleKillBackgroundProcess(
    request: DaemonKillBackgroundProcessRequest
  ): Promise<DaemonKillBackgroundProcessResult> {
    const { sessionId, processId } = request.params;
    logInfo('[Daemon] KillBackgroundProcess received', { sessionId });

    const client = this.droidRegistry.getDroidClient(sessionId);
    // Without a worker the session has no running process to stop.
    if (!client) return { killed: false };

    const response = await client.killBackgroundProcess(processId);
    if (response.error) {
      throw new MetaError('Failed to kill background process', {
        code: response.error.code,
        message: response.error.message,
      });
    }

    return KillBackgroundProcessResultSchema.parse(response.result);
  }

  private async handleClearAttentionRequest(
    request: DaemonClearAttentionRequestRequest
  ): Promise<DaemonClearAttentionRequestResult> {
    const { sessionId, requestId } = request.params;
    logInfo('[Daemon] ClearAttentionRequest received', { sessionId });

    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) {
      throw new SessionNotFoundError(sessionId);
    }

    const response = await client.clearAttentionRequest({ requestId });
    if (response.error) {
      throw new MetaError('Failed to clear attention request', {
        code: response.error.code,
        message: response.error.message,
      });
    }

    return ClearAttentionRequestResultSchema.parse(response.result);
  }

  private async handleMessageReaction(
    context: IAuthedDaemonConnection,
    request:
      | DaemonAddMessageReactionRequest
      | DaemonRemoveMessageReactionRequest
  ): Promise<DaemonMessageReactionResult> {
    const { sessionId, messageId, emoji } = request.params;
    const author = getConnectionPerson(context, sessionId);
    if (!author) {
      throw new MetaError('Only a person can react to messages', {
        sessionId,
      });
    }
    logInfo('[Daemon] Droid MessageReaction method called', {
      sessionId,
      method: request.method,
    });

    const client = this.droidRegistry.getDroidClient(sessionId);
    if (!client) {
      throw new SessionNotFoundError(sessionId);
    }
    const params = { messageId, emoji, author };
    let response;
    try {
      response =
        request.method === DaemonDroidMethod.ADD_MESSAGE_REACTION
          ? await client.addMessageReaction(params)
          : await client.removeMessageReaction(params);
    } catch (error) {
      rethrowCodedDroidProtocolError(
        error,
        'Failed to change message reaction',
        sessionId
      );
      throw error;
    }
    return MessageReactionResultSchema.parse(response.result);
  }

  // ============================================================
  // Worktree Setup Profiles
  // ============================================================

  private async handleListWorktreeSetupProfiles(
    request: DaemonListWorktreeSetupProfilesRequest
  ): Promise<DaemonListWorktreeSetupProfilesResult> {
    const { cwd } = request.params;
    return await listProfiles({ cwd });
  }

  private async handleSaveWorktreeSetupProfile(
    request: DaemonSaveWorktreeSetupProfileRequest
  ): Promise<DaemonSaveWorktreeSetupProfileResult> {
    const { cwd, name, script, initialPrompt, cleanupScript, profileId } =
      request.params;

    const profile = saveProfile(
      { cwd },
      { name, script, profileId, initialPrompt, cleanupScript }
    );

    return { profile };
  }

  private async handleDeleteWorktreeSetupProfile(
    request: DaemonDeleteWorktreeSetupProfileRequest
  ): Promise<DaemonDeleteWorktreeSetupProfileResult> {
    const { cwd, profileId } = request.params;

    const success = deleteProfile({ cwd }, profileId);

    return { success };
  }

  // ============================================================
  // Worktree Lifecycle
  // ============================================================

  private async handleListManagedWorktrees(
    request: DaemonListManagedWorktreesRequest
  ): Promise<DaemonListManagedWorktreesResult> {
    return this.worktrees.listManagedWorktrees(request.params);
  }

  /**
   * Tear down one worktree end to end: run the cleanup prompt and script of the
   * setup profile it was created with, close its sessions, remove the worktree
   * directory and its git admin files, archive those sessions, and optionally
   * delete the branch locally and on the remote.
   *
   * The archive follows the removal so that the archive broadcast, and the
   * response after it, only ever report a checkout that is already off its
   * path and out of git's worktree list. In order: the removal, the archive
   * and its broadcast (which drops the checkout's rows on every client), the
   * branch deletion, a wait for the checkout's files, the response. A client
   * showing the deletion in progress can therefore stop when this responds.
   *
   * The files are deleted in the background, and the wait is there so that
   * `warnings` can name where files that were not deleted are left, or, once
   * the request is `WORKTREE_DELETION_ANSWER_WAIT_MS` old, where they are
   * still being deleted. The daemon holds nothing for it: the removal slot
   * and the teardown's entry are released at the removal. What waits is the
   * client's request, and whatever the client does on its answer.
   *
   * This request only ever carries a deletion the user asked for, so the
   * checkout goes whatever uncommitted work it holds and whichever lifecycle
   * it was created with. `persistent` and a dirty working tree are what the
   * *automatic* passes (the auto-delete limit and crash recovery) respect;
   * neither may outvote the user here, because this is the only affordance
   * they have for removing a checkout: its sessions are closed and archived
   * with it, the ones still open included. What does outvote them is a
   * Droid process in the checkout that this daemon does not host one of
   * those sessions in: the request answers `in_use` and nothing is closed.
   *
   * Removal can still fail on the filesystem, which `preservedReason` reports
   * along with the skipped branch deletion, because git refuses to delete a
   * branch that is still checked out. Such a request archives nothing: the
   * checkout the sessions point at is still there, and keeping them is what
   * lets the user retry.
   */
  private async handleCleanupWorktree(
    context: IAuthedDaemonConnection,
    request: DaemonCleanupWorktreeRequest
  ): Promise<DaemonCleanupWorktreeResult> {
    const { worktreePath, deleteLocalBranch, deleteRemoteBranch } =
      request.params;
    // The request's age bounds the wait for the files below, so it is read
    // from the clock that a change of the system time does not move.
    const startedAt = performance.now();

    logInfo('[Daemon] CleanupWorktree received');

    const warnings: string[] = [];
    const sessions = (await sessionIndexCache.getAll()).map((session) => ({
      ...session,
    }));
    const worktreeInfo = this.worktrees.resolveRecordedWorktreeInfo(
      worktreePath,
      sessions
    );
    if (!worktreeInfo) {
      throw new MetaError('Path is not a Factory-managed worktree', {
        code: JsonRpcErrorCode.INVALID_PARAMS,
      });
    }

    const {
      archivedSessionIds: archivedByTeardown,
      cleanupResult: { removed, reason, deletion },
    } = await this.worktrees.teardown(
      context,
      worktreeInfo,
      sessions,
      warnings,
      { force: true }
    );
    // The teardown asks whose checkout it is before it closes or runs
    // anything, so this refusal has touched nothing.
    if (reason === 'not_created_by_factory') {
      throw new MetaError('Path is not a Factory-managed worktree', {
        code: JsonRpcErrorCode.INVALID_PARAMS,
      });
    }
    const preservedReason: DaemonWorktreePreservedReason | undefined =
      reason === 'uncommitted_changes' ||
      reason === 'removal_failed' ||
      reason === 'in_use'
        ? reason
        : undefined;

    const wantsBranchDeletion = Boolean(
      deleteLocalBranch || deleteRemoteBranch
    );
    let localBranchDeleted = false;
    let remoteBranchDeleted = false;
    if (wantsBranchDeletion && worktreeInfo.branch.length === 0) {
      warnings.push(
        'Branch deletion skipped: the worktree has no branch checked out.'
      );
    } else if (wantsBranchDeletion && !removed) {
      warnings.push(
        'Branch deletion skipped: the worktree directory still exists.'
      );
    } else if (wantsBranchDeletion) {
      ({ localBranchDeleted, remoteBranchDeleted } =
        await WorktreeLifecycleManager.deleteBranches(worktreeInfo, {
          deleteLocalBranch: deleteLocalBranch ?? false,
          deleteRemoteBranch: deleteRemoteBranch ?? false,
          warnings,
        }));
    }

    // Only while the request is younger than the wait, so the answer never
    // waits out a deletion that is slow, queued behind others or stuck, and
    // the files never hold back an answer the teardown or the branch
    // deletion already made that late. `ended` never rejects: only the
    // deadline is caught.
    const filesLeft =
      deletion &&
      (await withTimeout(
        deletion.ended,
        Math.max(
          0,
          startedAt + WORKTREE_DELETION_ANSWER_WAIT_MS - performance.now()
        )
      ).catch(() => undefined));

    // This handler awaits nothing more, so the answer is made from what is
    // there now, after the waits. A client archives the sessions the answer
    // names, and the teardown archived them before the branch deletion and
    // the wait above: one whose settings now read as restored is not named,
    // so the answer does not undo it. Settings that cannot be read restore
    // nothing.
    const archivedSessionIds = archivedByTeardown.filter((sessionId) => {
      const settingsPath =
        DroidRequestHandler.getSessionSettingsPath(sessionId);
      const settings =
        settingsPath === null
          ? null
          : DroidRequestHandler.readSessionSettings(settingsPath);
      return settings === null || settings.archivedAt !== undefined;
    });

    // The entry is read last: a sweep can still delete what is left in it.
    if (deletion !== undefined) {
      if (filesLeft === undefined) {
        warnings.push(
          `Files are still being deleted at ${deletion.entryPath}.`
        );
      } else if (filesLeft()) {
        warnings.push(
          `Files that were not deleted are left at ${deletion.entryPath}.`
        );
      }
    }

    logInfo('[Daemon] CleanupWorktree completed', {
      count: archivedSessionIds.length,
      durationMs: Math.round(performance.now() - startedAt),
      state: removed ? 'removed' : 'preserved',
      ...(preservedReason ? { reason: preservedReason } : {}),
    });

    return {
      worktreePath: worktreeInfo.path,
      ...(worktreeInfo.branch.length > 0
        ? { branch: worktreeInfo.branch }
        : {}),
      archivedSessionIds,
      worktreeRemoved: removed,
      ...(preservedReason ? { preservedReason } : {}),
      localBranchDeleted,
      remoteBranchDeleted,
      warnings,
    };
  }

  /** Maximum wait for each remote probe before using cached refs. */
  private static readonly WORKTREE_REMOTE_TIMEOUT_MS = 5_000;

  /** Fetch exactly the tracked branch and classify its remote state. */
  private static async probeRemoteWorktreeBranch(
    cwd: string,
    branch: string,
    remote: string,
    remoteUrl: string | null
  ): Promise<'exists' | 'missing' | 'unreachable' | 'no-remote'> {
    // A repository with no matching remote cannot answer the question, and
    // the failed fetch's stderr does not say `couldn't find remote ref`, so
    // without this check every inspection of such a repository reads as an
    // unreachable remote and reports permanently stale counts.
    if (!remoteUrl) {
      return 'no-remote';
    }
    const result = await GitProcess.runProcessWithStderr(
      [
        'git',
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--quiet',
        remote,
        `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
      ],
      cwd,
      {
        nonInteractive: true,
        timeoutMs: DroidRequestHandler.WORKTREE_REMOTE_TIMEOUT_MS,
      }
    );
    if (result.exitCode === 0) return 'exists';
    return result.stderr.includes("couldn't find remote ref")
      ? 'missing'
      : 'unreachable';
  }

  /** Normalize provider-specific pull request states. */
  private static readonly WORKTREE_PULL_REQUEST_STATES: Record<
    string,
    DaemonWorktreeBranchPullRequest['state']
  > = {
    open: 'open',
    opened: 'open',
    merged: 'merged',
    closed: 'closed',
    locked: 'closed',
  };

  /** Return the most relevant pull request, or nothing when lookup cannot answer. */
  private static async lookUpWorktreeBranchPullRequest(
    cwd: string,
    branch: string,
    remoteName: string,
    {
      remoteUrl: knownRemoteUrl,
      states = 'all',
      includeHeadSha = false,
      resolveEnvironment,
    }: {
      remoteUrl?: string;
      states?: 'open' | 'all';
      /** Attach the request's head commit, which never goes to a client. */
      includeHeadSha?: boolean;
      resolveEnvironment?: () => Promise<Record<string, string>>;
    } = {}
  ): Promise<BranchPullRequestLookup | undefined> {
    const remoteUrl =
      knownRemoteUrl ??
      (await GitProcess.runGitCommand(['remote', 'get-url', remoteName], cwd));
    const remote =
      DroidRequestHandler.gitProviders.read(remoteUrl) ??
      (await DroidRequestHandler.gitProviders.resolve({
        cwd,
        remoteUrl,
        resolveEnvironment,
      }));
    if (!remote) return undefined;

    try {
      // A missing `gh`/`glab` fails the spawn, which reads as an unanswered
      // question rather than as a branch without a request.
      const result = await GitProcess.runProcessWithStderr(
        getPullRequestLookupCommand({
          branch,
          provider: remote.provider,
          includeTitle: states === 'all',
          includeHeadSha,
          states,
        }),
        cwd,
        {
          maxStdoutSize: 64 * 1024,
          timeoutMs: DroidRequestHandler.WORKTREE_REMOTE_TIMEOUT_MS,
          ...(resolveEnvironment ? { env: await resolveEnvironment() } : {}),
        }
      );
      if (result.exitCode !== 0) return undefined;

      const requests = parsePullRequestLookupList(result.stdout, remote);
      if (!requests) return undefined;

      for (const state of ['open', 'merged', 'closed'] as const) {
        const match = requests.find(
          (request) =>
            DroidRequestHandler.WORKTREE_PULL_REQUEST_STATES[
              request.state.toLowerCase()
            ] === state
        );
        if (!match) continue;

        const url = match.url
          ? validatePullRequestUrl(match.url, remote, remoteUrl)
          : null;
        const title = normalizePullRequestTitle(match.title);
        return {
          state,
          ...(url ? { url } : {}),
          ...(title ? { title } : {}),
          ...(includeHeadSha && match.headSha
            ? { headSha: match.headSha }
            : {}),
        };
      }
      return undefined;
    } catch (error) {
      logWarn('[Daemon] Worktree deletion pull request lookup failed', {
        errorName: getErrorName(error),
      });
      return undefined;
    }
  }

  /** Maximum wait for the user's pinned sessions before cleanup proceeds without them. */
  private static readonly PINNED_SESSIONS_LOOKUP_TIMEOUT_MS = 5_000;

  /**
   * The ids of the sessions the user pinned in `organizationId`, from the
   * backend that stores pins, or nothing when lookup cannot answer. The
   * organization is named explicitly because the backend keeps pins per
   * organization, and the daemon's active one need not be the connection's.
   */
  private static async lookUpPinnedSessionIds(
    organizationId: string
  ): Promise<ReadonlySet<string> | undefined> {
    const apiClient = getApiClient();
    if (!apiClient) {
      return undefined;
    }
    const runtimeAuthConfig = apiClient.getRuntimeAuthConfig();
    // Pinning is unavailable in airgap mode, so nothing can be pinned.
    if (runtimeAuthConfig.airgapEnabled) {
      return new Set();
    }
    try {
      // The backend keeps pins for people only, so a service account, which
      // it would refuse here, has none.
      const daemonUser = await getAuthedUser(runtimeAuthConfig);
      if (daemonUser?.principalKind === 'service') {
        return new Set();
      }
      const response = await apiClient.request<unknown>(
        '/api/sessions/pinned',
        {
          method: 'GET',
          headers: { [ACTIVE_ORGANIZATION_HEADER]: organizationId },
          signal: AbortSignal.timeout(
            DroidRequestHandler.PINNED_SESSIONS_LOOKUP_TIMEOUT_MS
          ),
        }
      );
      const parsed = CloudSyncPinnedSessionsResponseSchema.safeParse(
        response.data
      );
      if (!parsed.success) {
        logWarn('[Daemon] Worktree pinned session lookup was malformed', {
          reason: 'invalid_response',
        });
        return undefined;
      }
      return new Set(parsed.data.sessionIds);
    } catch (error) {
      logWarn('[Daemon] Worktree pinned session lookup failed', {
        errorName: getErrorName(error),
      });
      return undefined;
    }
  }

  /** The ref that resolves, preferring the remote's copy of the branch. */
  private static async resolveComparisonRef(
    cwd: string,
    branch: string,
    remote: string
  ): Promise<string | undefined> {
    for (const ref of [`refs/remotes/${remote}/${branch}`, branch]) {
      const resolved = await GitProcess.runGitCommand(
        ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
        cwd
      );
      if (resolved) return ref;
    }
    return undefined;
  }

  /** Inspect local work and tracked-remote state before confirmed deletion. */
  private async handleInspectWorktreeDeletion(
    request: DaemonInspectWorktreeDeletionRequest
  ): Promise<DaemonInspectWorktreeDeletionResult> {
    const startedAt = Date.now();
    const { worktreePath } = request.params;

    const worktreeInfo = await getExistingWorktreeSessionInfo(worktreePath);
    if (!worktreeInfo) {
      throw new MetaError('Path is not a git worktree', {
        path: worktreePath,
        code: JsonRpcErrorCode.INVALID_PARAMS,
      });
    }

    const branch =
      worktreeInfo.branch.length > 0 ? worktreeInfo.branch : undefined;
    const remote = branch
      ? await resolveBranchRemote(worktreeInfo.repoRoot, branch)
      : 'origin';
    const remoteUrl = branch
      ? await GitProcess.runGitCommand(
          ['remote', 'get-url', remote],
          worktreeInfo.path
        )
      : null;
    // The dialog is waiting on all of it, so the local numbers and both
    // remote probes run at once instead of one after another.
    const [stats, defaultBranch, remoteBranch, pullRequest] = await Promise.all(
      [
        DroidRequestHandler.getWorktreeDeletionStats(worktreeInfo.path),
        getDefaultBranch(worktreeInfo.path),
        branch
          ? DroidRequestHandler.probeRemoteWorktreeBranch(
              worktreeInfo.path,
              branch,
              remote,
              remoteUrl
            )
          : undefined,
        branch
          ? DroidRequestHandler.lookUpWorktreeBranchPullRequest(
              worktreeInfo.path,
              branch,
              remote,
              {
                ...(remoteUrl ? { remoteUrl } : {}),
                resolveEnvironment: () => this.getScmLaunchEnvironment(),
              }
            )
          : undefined,
      ]
    );

    const base = {
      worktreePath: worktreeInfo.path,
      ...(branch ? { branch } : {}),
      changedFiles: stats.changedFiles,
      additions: stats.additions,
      deletions: stats.deletions,
      untrackedFiles: stats.untrackedFiles,
    };
    if (!branch) {
      // Commits on a detached HEAD are the one thing a removal makes truly
      // unreachable — every other commit survives on its branch ref in the
      // main repository — so the count still runs: the commits since the one
      // the setup snapshot recorded that no remote has, or failing that, every
      // commit no remote has.
      const detachedOnlyCommits = await countWorktreeLocalCommits({
        worktreePath: worktreeInfo.path,
      });
      return {
        ...base,
        ...(detachedOnlyCommits === undefined
          ? {}
          : { localOnlyCommits: detachedOnlyCommits }),
        hasRemoteBranch: false,
        remoteRefsStale: false,
      };
    }

    // A remote that could not be reached leaves the branch's existence and
    // its unpushed count resting on whatever this machine last fetched.
    const remoteRefsStale = remoteBranch === 'unreachable';
    const hasRemoteBranch =
      remoteBranch === 'exists' ||
      (remoteRefsStale &&
        Boolean(
          await GitProcess.runGitCommand(
            [
              'rev-parse',
              '--verify',
              '--quiet',
              `refs/remotes/${remote}/${branch}`,
            ],
            worktreeInfo.path
          )
        ));
    const baseRef = defaultBranch
      ? await DroidRequestHandler.resolveComparisonRef(
          worktreeInfo.path,
          defaultBranch,
          remote
        )
      : undefined;

    // The reference for what only exists in this checkout is the commit its
    // setup snapshot recorded, not the default branch: a worktree branch is cut
    // from a base at creation, so a count against the default branch reports
    // the commits it was copied with as work this deletion would take.
    const localOnlyCommits = await countWorktreeLocalCommits({
      worktreePath: worktreeInfo.path,
      ...(hasRemoteBranch
        ? { upstreamRef: `refs/remotes/${remote}/${branch}` }
        : {}),
      ...(baseRef ? { baseRef } : {}),
    });

    logInfo('[Daemon] InspectWorktreeDeletion answered', {
      durationMs: Date.now() - startedAt,
      // How the branch probe resolved, and which request state the provider
      // CLI reported; between them the whole remote wait is accounted for.
      outcome: remoteBranch ?? 'skipped',
      state: pullRequest?.state ?? 'none',
    });

    return {
      ...base,
      ...(localOnlyCommits === undefined ? {} : { localOnlyCommits }),
      ...(pullRequest ? { pullRequest } : {}),
      hasRemoteBranch,
      remoteRefsStale,
    };
  }
}
