/**
 * JsonRpcStreamingExecRunner
 *
 * Uses shared infrastructure:
 * - SessionController for settings management
 * - JsonRpcProtocolAdapter for notification emission
 * - AgentEventBus for event forwarding
 */
import * as fs from 'fs/promises';
import * as path from 'path';

import { ROOT_CONTEXT, context as otelContext } from '@opentelemetry/api';

import {
  AmbientMode,
  AmbientSurface,
  DYNAMIC_CONFIG_SCHEMAS,
  MULTIPLAYER_AMBIENT_MODE,
} from '@factory/common/feature-flags';
import {
  COMPACTION_NOTICE_MESSAGE_ID_PREFIX,
  MissionV2SessionKind,
  SESSION_TAG_BTW_FORK,
  convertMessageEventToFactoryDroidMessage,
  type MissionV2SessionTagMetadata,
} from '@factory/common/session';
import { ClientType, DroidMode, DroidSubMode } from '@factory/common/shared';
import { SessionInUseError } from '@factory/daemon-core/session-host-admission';
import {
  DaemonClient,
  DroidEvent,
  type PendingPermission,
} from '@factory/daemon-sdk';
import { LLMError } from '@factory/droid-core/llms/errors';
import {
  LOCAL_MACHINE_ID,
  DAEMON_CONFIG_PULL_STARTUP_WAIT_MS,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  AgentTurnOutcomeSchema,
  ClientRequestSchema,
  DecompSessionType,
  DroidServerMethod,
  DroidWorkingState,
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
  QueuePlacement,
  ResolveQueuedUserMessageAction,
  SessionNotificationType,
  ToolConfirmationOutcome,
  type ClientRequest,
  type InitializeSessionRequest,
  type InitializeSessionResult,
  type LoadSessionPageRequest,
  type LoadSessionRequest,
  type LoadSessionResult,
  type AddUserMessageRequest,
  type AppendMessagesRequest,
  type ResolveQueuedUserMessageRequest,
  type ClearAttentionRequestRequest,
  type CloseSessionRequest,
  type InterruptSessionRequest,
  type KillWorkerSessionRequest,
  type UpdateSessionSettingsRequest,
  type ChangeWorkingDirectoryRequest,
  type ToggleMcpServerRequest,
  type AuthenticateMcpServerRequest,
  type ClearMcpAuthRequest,
  type AddMcpServerRequest,
  type RemoveMcpServerRequest,
  type ListModelsRequest,
  type ListMcpRegistryRequest,
  type ListMcpToolsRequest,
  type ListToolsRequest,
  type ListMcpServersRequest,
  type ToggleMcpToolRequest,
  type CancelMcpAuthRequest,
  type SubmitMcpAuthCodeRequest,
  type SubmitMcpAuthErrorRequest,
  type ListSkillsRequest,
  type SetSkillDisabledRequest,
  type ListCommandsRequest,
  type GetContextStatsRequest,
  type GetContextBreakdownRequest,
  type SubmitBugReportRequest,
  type GetRewindInfoRequest,
  type ExecuteRewindRequest,
  type CompactSessionRequest,
  type GetHandoffSummaryRequest,
  type SummarizeForMembersRequest,
  type ForkSessionRequest,
  type RenameSessionRequest,
  type WarmupCacheRequest,
  type KillBackgroundProcessRequest,
  type AddMessageReactionRequest,
  type RemoveMessageReactionRequest,
  type SandboxStatus,
  type AvailableModelConfig,
  type QueuedMessageSnapshotItem,
  InterruptReason,
  ProgressLogEntryType,
  SessionTitleUpdateType,
  WorkerFailureReason,
  AgentTurnStopReason,
  buildQueuedMessageHandBackNotices,
  SESSION_INIT_TIMEOUT,
} from '@factory/droid-sdk-core/protocol/droid';
import { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';
import {
  SESSION_TAG_REWIND,
  SESSION_TAG_REWIND_SOURCE_METADATA_KEY,
  SessionOrigin,
  SessionPlatform,
  SystemPromptConfigSchema,
} from '@factory/droid-sdk-core/protocol/session';
import {
  Base64ImageSource,
  buildAgentMentionRoster,
  type ContentBlock,
  type DocumentSource,
  type FactoryDroidMessage,
  MAX_MESSAGE_REACTION_EMOJI,
  type MessageAuthor,
  MessageContentBlockType,
  type MentionableMember,
  type MessageMention,
  type MessageReaction,
  MessageReactionAction,
  MessageRole,
  MessageVisibility,
  sanitizeMessageMentions,
  systemNoticeMarker,
  WORK_UPDATE_SENDER_KIND,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyMode,
  JsonRpcError,
  JsonRpcErrorCode,
  type JsonRpcMessage,
  DroidInteractionMode,
  ExecOutputFormat as OutputFormat,
  type ClientRequestAttribution,
  JsonRpcBaseResponseSchema,
  type TraceContextMeta,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  formatQueuedAskUserRecord,
  getAskUserAnswerMessageId,
  getAskUserReceiptMessageId,
  isSharedCopyMarkerMessageId,
  mergeAdditionalToolIds,
  parseAskUserAnswerMessageId,
  QueuedAskUserResolution,
  type QueuedAskUserRecord,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  logException,
  logInfo,
  logWarn,
  Metrics,
  runWithAttribution,
} from '@factory/logging';
import {
  AuthenticationError,
  MetaError,
  ToolAbortError,
} from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  OtelTracing,
  SessionLoadPhase,
  SpanName,
  SpanAttribute,
} from '@factory/logging/tracing';
import { fetchFeatureFlags } from '@factory/runtime/feature-flags';
import { CheckoutRemovalInProgressError } from '@factory/runtime/git';
import { validateSessionId } from '@factory/runtime/session-paths';
import {
  ORG_SETTINGS_SHARED_CACHE_TTL_MS,
  waitForCloudOperation,
} from '@factory/runtime/settings';
import { resolveInteractionSettingsWithLegacyFallback } from '@factory/utils';
import {
  AMBIENT_HELD_NOTICE_TEXT,
  AMBIENT_HELD_REMINDER_TEXT,
  AmbientVerdict,
  getAmbientHeldNoticeId,
  parseAmbientHeldNoticeId,
  WORKSTREAM_DEADLINE_REMINDER_TEXT,
} from '@factory/utils/ambient';
import {
  getAllowedAutonomyLevels,
  hasDecoupledInteractionSettings,
} from '@factory/utils/autonomy';
import { assertNever } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import { FUSION_PRESET, isDroidCoreModel } from '@factory/utils/llm';
import {
  isSettingChangeNoticeMessageId,
  projectProgressUpdatesAsText,
} from '@factory/utils/messages';
import { MissionMachineEditError } from '@factory/utils/mission';
import { tryExtractSessionId } from '@factory/utils/protocol';
import {
  getMissionV2SessionTagMetadata,
  getSubagentCallingMetadata,
  hasAutomationSessionTag,
  hasBtwForkSessionTag,
  hasMissionV2SessionTag,
  hasRemoteDelegationsSessionTag,
  hasSubagentSessionTag,
  isAutomationRunSession,
  isBackgroundCompletionTurnMessageId,
  isImportedMessageId,
  isSessionCloudSyncExcluded,
  missionV2AgentModelSettingsPatch,
  sanitizeChatReplyTo,
  sanitizeManualSessionTitle,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
} from '@factory/utils/session';
import { sleep } from '@factory/utils/time';

import {
  JsonRpcProtocolAdapter,
  sessionBackgroundProcesses,
} from '@/adapters/JsonRpcProtocolAdapter';
import { PermissionRequestHandler } from '@/agent/PermissionRequestHandler';
import {
  execSelectionMayIncludeConnectorTools,
  getToolsOfferedAtStart,
  isToolNameRefusedInSideChat,
  prepareSessionTurnContext,
  sessionToolPredicate,
} from '@/agent/tools';
import type {
  ApprovedSpecNewSessionPayload,
  PermissionResponse,
  ToolConfirmationBatch,
} from '@/agent/types';
import {
  getAttributedClientType,
  getClientRequestAttribution,
  resolveIngressAttribution,
} from '@/api/config';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import {
  isLeadingPromptCommandInRegistry,
  isLeadingPromptCommandRegistered,
  refreshDeferredPromptCommands,
  resolveDeferredPromptFromRawText,
} from '@/commands/deferredPromptResolution';
import { markRegistryServersByPolicy } from '@/commands/mcp/registry/catalog';
import {
  isRegistryServedByPrem,
  loadRegistryServers,
} from '@/commands/mcp/registry/servers';
import { isSlashCommandInput } from '@/commands/parseCommandText';
import {
  createExecAllowedToolIdsProvider,
  resolveToolSelection,
} from '@/commands/resolveToolSelection';
import { INJECTED_SUMMARY_MESSAGE_ID_PREFIX } from '@/constants/constants';
import {
  SessionController,
  cloneLiveSessionMessages,
  getSessionController,
  readSessionForReply,
  resetSessionController,
  type LoadedSessionResult,
  type SessionSettings,
} from '@/controllers/SessionController';
import {
  findPossibleTurnModelWindowOverflow,
  formatUserMessageTooLargeNotice,
} from '@/core/AgentLoop';
import { StoppedPromptDisposition } from '@/core/enums';
import {
  SubmittedMessageNotSavedError,
  SubmittedPromptRefusedError,
  type SubmittedMessageRefusedError,
} from '@/core/errors';
import {
  lateToolCatalogTurnId,
  takeLateToolCatalogWake,
} from '@/core/lateToolCatalogWake';
import {
  beginSessionCompression,
  endSessionCompression,
} from '@/core/sessionCompress';
import type {
  LateToolCatalogWakeTurn,
  PromptSubmitDecision,
} from '@/core/types';
import {
  buildUserMessageContentWithAttachedImageReminder,
  userMessageContentText,
  withUserMessageText,
} from '@/core/userMessageInjection';
import {
  mayRefusePrompt,
  runUserPromptSubmitHooks,
  stoppedPromptDisposition,
} from '@/core/userPromptSubmit';
import { startJsonRpcHostMcpInitialization } from '@/entrypoints/exec/mcpStartup';
import { getMcpBlockingLoadTimeoutMs } from '@/environment';
import {
  AgentEvent,
  agentEventBus,
  subscribeToMultipleAgentEvents,
} from '@/events/AgentEventBus';
import {
  MissingApproverSource,
  OwedCompletionDrainAbandonReason,
  StableTurnAdmission,
  TurnPhase,
  WorkerShutdownMode,
} from '@/exec/enums';
import {
  convertAttachmentsToBase64Images,
  convertBase64ImagesToStoredAttachments,
  getImageMediaTypeFromPath,
} from '@/exec/imageAttachments';
import {
  buildMcpStatusNotification,
  buildMcpStatusWarning,
  buildMcpToolList,
  isMcpStatusSettled,
  setupMcpStatusListeners,
} from '@/exec/mcpStatusHandler';
import { OrgPolicyAdmission } from '@/exec/orgPolicyAdmission';
import {
  countOwedBackgroundWork,
  createOwedWorkSettlement,
  createOwedWorkSources,
  createTurnArrivalSignal,
  deliverUpdateStopExecuteCompletions,
  getOneShotCompletionOutcomeTimeoutMs,
  reportedActivity,
} from '@/exec/owedWork';
import { resolveTurnSystemPrompt } from '@/exec/sessionSystemPrompt';
import {
  emitAgentTurnCompletedNotification,
  getMainTurnExitCode,
  resolveResumedTurnId,
  resumeAgentWithSession,
  runAgentWithSession,
  waitForOwedWorkAfterMainTurn,
} from '@/exec/sharedAgentRunner';
import { onStopSignal } from '@/exec/turnStopLatch';
import type {
  JsonRpcStreamingExecRunnerOptions,
  McpStatusListenerHandle,
  McpStatusWarning,
  OneShotJsonRpcExecParams,
  OpenedTurn,
  OwedWorkTurnQueue,
  OwedWorkTurnResult,
  ProcessStop,
  ProcessStopCause,
  TurnOutcome,
  TurnCompletion,
} from '@/exec/types';
import { JsonRpcWireCloseReason } from '@/exec/wire/enums';
import { failureResponse, StdioWire } from '@/exec/wire/StdioWire';
import type { JsonRpcWire, JsonRpcWireCloseEvent } from '@/exec/wire/types';
import { WorkerLifecycle } from '@/exec/workerLifecycle';
import { IdeConnectionStatus } from '@/hooks/enums';
import { HookStopError } from '@/hooks/errors';
import { createDetachedSpecHandoffSession } from '@/hooks/spec-mode/createSpecImplementationSession';
import type { IdeContextState } from '@/hooks/types';
import { getI18n, loadUserLocale } from '@/i18n';
import { flushCustomModelUsage } from '@/llm-proxy/customModelUsage';
import type { McpToolListRejection } from '@/mcp/enums';
import { exactSelector, parseMcpToolSelector } from '@/mcp/utils';
import {
  getAvailableModelsForResponse,
  listModels as listAvailableModels,
} from '@/models/availability';
import { resolveIfFactoryRouterOrFallback } from '@/models/factoryRouterAvailability';
import {
  assertFusionContextEligible,
  assertFusionLeadModel,
  assertFusionSessionEligible,
} from '@/models/fusion';
import { isFusionContextSession } from '@/models/fusionSidekick';
import { getScriptOracle } from '@/repl/scriptOracle';
import { isScriptNotificationOf } from '@/repl/ScriptRunPolicy';
import {
  getParentDeliveryEligibleTaskInvocationIds,
  getScriptRunsIfStarted,
} from '@/repl/ScriptRuns';
import { resolveToolExecutionMode } from '@/repl/toolExecutionMode';
import {
  bindAgentRuntimeScope,
  getAgentEnvironmentVariable,
  getAgentProcessHost,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getAgentMcpSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { AgentCrashSignal, AgentProcessHostKind } from '@/runtime/agent/enums';
import { OrgPolicyUnconfirmedError } from '@/runtime/agent/errors';
import type { AgentProcessHost } from '@/runtime/agent/types';
import {
  HACKBOT_AIRGAP_PROFILE,
  isHackbotAirgapSession,
  resolveAirgapRestrictToolIds,
} from '@/sandbox/hackbotAirgap';
import {
  createAppAmbientModelCall,
  evaluateAppAmbientGate,
  readAppAmbientConfig,
} from '@/services/ambient/appAmbientGate';
import { AppAmbientSessionKind } from '@/services/ambient/enums';
import {
  createWorkstreamWakeGate,
  getWorkstreamWakeDeadlineMessageId,
  isAgentTurnFailedNotice,
  isHeldTopLevelAgentNotice,
  isWatchedByTopLevelSession,
  isWorkstreamWakeCandidate,
  type WorkstreamWakeGate,
} from '@/services/ambient/workstreamWakeGate';
import {
  historyShowsQueuedAskUserSets,
  isQueuedAskUserMessageId,
  isQueuedAskUserOffered,
  isQueuedAskUserSetResolved,
  readQueuedAskUserCalls,
  recordNonBlockingAskUserDeclaration,
  recordPendingQueuedAskUserSets,
} from '@/services/askUser/queuedAskUser';
import type { QueuedAskUserResponse } from '@/services/askUser/types';
import {
  emitQueuedAskUserRequest,
  getPendingQueuedAskUserSet,
  getPendingQueuedAskUserSets,
  markQueuedAskUserSetSubmitted,
  retainQueuedAskUserSession,
} from '@/services/AskUserAnswerStore';
import {
  clearAttentionRequest,
  getAttentionRequests,
  loadAttentionRequests,
} from '@/services/attentionRequests';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import {
  BTW_FORK_COPY_BOUNDARY,
  BTW_FORK_SESSION_OPTIONS,
} from '@/services/btw/constants';
import { getChatSettingsCatalogService } from '@/services/ChatSettingsCatalogService';
import { getContextStats } from '@/services/contextStats';
import {
  getConversationStateManager,
  getResumablePendingToolItems,
} from '@/services/ConversationStateManager';
import { SessionTurnHostReleasedError } from '@/services/daemon/errors';
import {
  enterSession,
  noteSessionHeldBySender,
} from '@/services/daemon/sessionHostExclusion';
import {
  consumeCancelledSessionTurnDelivery,
  registerLocalSessionTurnHost,
} from '@/services/daemon/sessionTurnDelivery';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { SessionTurnMessage } from '@/services/daemon/types';
import {
  isSideChatSession,
  shouldAutoRejectPermissionRequest,
} from '@/services/delegatedSession/detection';
import { maybeAutoRejectDelegatedPermission } from '@/services/delegatedSession/permissionGate';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { ProcessCleanupTrigger } from '@/services/enums';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { SessionHookConfigWatch } from '@/services/hookConfigChanges';
import { getHookService } from '@/services/HookService';
import {
  getAgentIdeClient,
  getAgentIdeState,
  IdeContextManager,
} from '@/services/IdeContextManager';
import { clearChatPrefixSnapshotCapturedBy } from '@/services/local-signals/chatPrefixCacheContext';
import {
  McpReadinessHoldReason,
  McpServiceEventType,
} from '@/services/mcp/enums';
import { getMcpService } from '@/services/mcp/McpService';
import type {
  McpAuthCompletedInfo,
  McpAuthRequiredInfo,
  McpServerToolsUnavailableInfo,
} from '@/services/mcp/types';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { pauseMissionRunner } from '@/services/mission/missionRunnerOperations';
import { isWorkstreamDocCollabM2Enabled } from '@/services/mission/missionV2Access';
import { findLatestMissionMachinesNoticeKey } from '@/services/mission/prompts';
import {
  getDecompSessionTypeFromTags,
  getMissionSessionTagMetadata,
  isDelegatedTurnExitSession,
  isMissionWorkerSession,
  upsertMissionSessionTag,
} from '@/services/mission/sessionTags';
import { readMissionAgentModelSettings } from '@/services/mission-v2/agents';
import {
  getHackbotHeadlessBasePrompt,
  isHackbotSession,
} from '@/services/mission-v2/profile';
import { SPEC_MODE_REFUSED_MESSAGE } from '@/services/mission-v2/constants';
import { editMissionMachines } from '@/services/mission-v2/machines';
import { getMessageReminders } from '@/services/mission-v2/messages';
import {
  getMissionMachineRemovalEnforcer,
  isMachineRemovalEdit,
  wakeOrchestratorForMachineRemoval,
} from '@/services/mission-v2/removal';
import { refusesSpecMode } from '@/services/mission-v2/session';
import { abortActiveModelInit, initModel } from '@/services/modelInit';
import { processTracker } from '@/services/ProcessTracker';
import {
  releaseAllIdlePromptCachePrefixes,
  releaseIdlePromptCachePrefix,
} from '@/services/promptCacheLifetime';
import {
  getRemoteDelegationLifecycleTag,
  getRemoteDelegationService,
  toRemoteDelegationUserMessageEvent,
} from '@/services/RemoteDelegationService';
import { getSandboxService } from '@/services/SandboxService';
import { getSessionService } from '@/services/SessionService';
import { readLastTranscriptRecordSync } from '@/services/sessionTranscriptEvents';
import { getSettingsService } from '@/services/SettingsService';
import { getSkillsManagerService } from '@/services/SkillsManagerService';
import {
  getFileSnapshotService,
  recordedEntry,
} from '@/services/snapshots/FileSnapshotService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import {
  getLoadSessionInvocationSummaries,
  getUnfinishedTaskInvocationsForParent,
} from '@/services/task-invocations/taskInvocationStore';
import { getTerminalService } from '@/services/TerminalService';
import type { ForkSessionOptions } from '@/services/types';
import { recordPreTurnStep } from '@/telemetry/agent/AgentTelemetry';
import {
  AgentTurnEnding,
  type AgentWaitKind,
  PreTurnStep,
  PreTurnStepOutcome,
} from '@/telemetry/agent/enums';
import { getOpenAgentWaitKind } from '@/telemetry/agent/turnLatency';
import type { AgentTurnExit } from '@/telemetry/agent/types';
import {
  QueuedAskUserMetricOutcome,
  QueuedAskUserPendingPhase,
} from '@/telemetry/enums';
import { recordQueuedAskUserResolved } from '@/telemetry/queuedAskUserMetrics';
import { getCliExecTraceContext } from '@/telemetry/system/CliExecTrace';
import { connectorToolRegistryEvents } from '@/tools/executors/client/connectors/connector-tool-registry';
import {
  connectorToolsTurnWait,
  prepareConnectorToolsForTurn,
} from '@/tools/executors/client/connectors/connector-tools-selection';
import { CONNECTOR_TOOLS_CHANGED } from '@/tools/executors/client/connectors/constants';
import { ConnectorCatalogWaitOutcome } from '@/tools/executors/client/connectors/enums';
import type { ConnectorCatalogTurnResolution } from '@/tools/executors/client/connectors/types';
import { configureStructuredOutputTool } from '@/tools/structuredOutput';
import type {
  ImageAttachment,
  QueuedUserMessageRunParams,
  UserMessageContentBlock,
} from '@/types/types';
import {
  classifyAgentTurnCompletionReason,
  classifyAgentTurnUsageLimit,
  getInternalErrorData,
  isSuccessfulTurnCompletionReason,
} from '@/utils/agentTurnCompletion';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import {
  hasPendingStandardRestore,
  isStandardPoolModel,
  recordStandardModelsToRestore,
} from '@/utils/droidCoreOverageRouting';
import { PreloadToolIdsRefusal, ShutdownTrigger } from '@/utils/enums';
import {
  FusionSelectionError,
  PreloadToolIdsError,
  RequestRefusedError,
  SessionNotFoundError,
} from '@/utils/errors';
import { compressImageForLLM } from '@/utils/images/compressForLLM';
import { initializeCliHostIdentity } from '@/utils/initializeCliHostIdentity';
import { loadMissionStateWithDetails } from '@/utils/loadMissionState';
import { HarnessReminder } from '@/utils/messages/enums';
import {
  persistLlmOnlyReminder,
  persistSystem,
  showUnstoredSystemNotice,
} from '@/utils/messages/persistSystem';
import {
  getClientSessionSnapshotWindow,
  isPromptOwnedRowId,
  resolveQueuePlacement,
} from '@/utils/messageUtils';
import {
  getModelPolicyRejectionMessage,
  resolveRequestedModelId,
} from '@/utils/modelResolution';
import {
  getDeprecatedModelNotice,
  getExpensiveModelNotice,
  isMessageText,
  resolveActiveModel,
} from '@/utils/modelUtils';
import {
  changeSessionWorkingDirectory,
  resolveWorkingDirectoryPath,
} from '@/utils/sessionCwd';
import {
  hasExplicitForkTitle,
  resolveForkSessionTitle,
} from '@/utils/sessionFork';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import {
  getCliRuntimeMetricLabels,
  recordRuntimeLatency,
} from '@/utils/startupLatency';
import { restartSystemInfoPrefetch } from '@/utils/systemInfo';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { buildToolCatalogResponse } from '@/utils/toolCatalog';
import type { SystemNoticeVisibility } from '@/utils/types';
import { generateUUID } from '@/utils/uuid';

import type { RemoteDelegationUserMessageEvent } from '@factory/common/api/remote-delegations';
import type { McpServerConfig } from '@factory/common/settings';
import type {
  MissionV2AgentModelSettings,
  SessionLocation,
} from '@factory/droid-sdk-core/protocol/session';
import type { QueuedAskUserSet } from '@factory/utils/askUser';
import type { Context } from '@opentelemetry/api';
import type { ZodError } from 'zod';

const E2E_CRASH_DELEGATED_WORKER_ON_PROMPT_ENV =
  'FACTORY_E2E_CRASH_DELEGATED_WORKER_ON_PROMPT';
const E2E_CRASH_DELEGATED_WORKER_SIGNAL_ENV =
  'FACTORY_E2E_CRASH_DELEGATED_WORKER_SIGNAL';
const E2E_DELEGATED_WORKER_PID_FILE_ENV =
  'FACTORY_E2E_DELEGATED_WORKER_PID_FILE';
const E2E_RECORD_PRIMARY_RUNNER_PID_ENV =
  'FACTORY_E2E_RECORD_PRIMARY_RUNNER_PID';
const E2E_DELEGATED_WORKER_RELEASE_FILE_ENV =
  'FACTORY_E2E_DELEGATED_WORKER_RELEASE_FILE';

/**
 * JSON-RPC streaming exec runner
 *
 * Uses shared infrastructure for unified behavior across modes.
 */

/**
 * Get resource files in a skill folder (excludes SKILL.md)
 */
async function getSkillResources(
  skillFilePath: string
): Promise<Array<{ name: string; path: string; type: 'reference' | 'asset' }>> {
  if (skillFilePath.startsWith('builtin:')) {
    return [];
  }

  try {
    const skillDir = path.dirname(skillFilePath);
    const entries = await fs.readdir(skillDir, { withFileTypes: true });

    const resources: Array<{
      name: string;
      path: string;
      type: 'reference' | 'asset';
    }> = [];

    for (const entry of entries) {
      // Skip SKILL.md and hidden files
      if (entry.name === 'SKILL.md' || entry.name.startsWith('.')) {
        continue;
      }

      // Only include files, not subdirectories
      if (entry.isFile()) {
        const filePath = path.join(skillDir, entry.name);
        const isMarkdown = entry.name.endsWith('.md');

        resources.push({
          name: entry.name,
          path: filePath,
          type: isMarkdown ? 'reference' : 'asset',
        });
      }
    }

    return resources;
  } catch {
    // If we can't read the directory (e.g., builtin skills), return empty
    return [];
  }
}

function normalizeProtocolMcpOAuthTokenEndpointAuthMethod(
  method: string | undefined
): McpOAuthTokenEndpointAuthMethod | undefined {
  switch (method) {
    case McpOAuthTokenEndpointAuthMethod.ClientSecretBasic:
      return McpOAuthTokenEndpointAuthMethod.ClientSecretBasic;
    case McpOAuthTokenEndpointAuthMethod.ClientSecretPost:
      return McpOAuthTokenEndpointAuthMethod.ClientSecretPost;
    case McpOAuthTokenEndpointAuthMethod.None:
      return McpOAuthTokenEndpointAuthMethod.None;
    case undefined:
      return undefined;
    default:
      return undefined;
  }
}

function normalizeProtocolMcpOAuthConfig(
  oauth:
    | false
    | {
        scopes?: string[];
        authorizationServerIssuer?: string;
        clientMetadataUrl?: string;
        clientId?: string;
        clientSecret?: string;
        callbackPort?: number;
        useLocalhostCallback?: boolean;
        tokenEndpointAuthMethod?: string;
      }
    | undefined
): Extract<McpServerConfig, { type: 'http' | 'sse' }>['oauth'] {
  if (!oauth) {
    return oauth;
  }

  return {
    ...oauth,
    tokenEndpointAuthMethod: normalizeProtocolMcpOAuthTokenEndpointAuthMethod(
      oauth.tokenEndpointAuthMethod
    ),
  };
}

/**
 * Convert JSON-RPC mcpServers array to the Record<string, McpServerConfig>
 * format expected by McpService, then merge with filesystem-managed configs.
 * Filesystem configs take precedence on name collision.
 */
function mergeJsonRpcMcpConfigs(
  jsonRpcServers: NonNullable<InitializeSessionRequest['params']['mcpServers']>,
  filesystemConfigs: Record<string, McpServerConfig>
): Record<string, McpServerConfig> {
  const merged: Record<string, McpServerConfig> = Object.create(null) as Record<
    string,
    McpServerConfig
  >;

  // First, add all SDK-provided servers (these can be overridden)
  for (const server of jsonRpcServers) {
    if ('command' in server) {
      // Stdio transport (no type field)
      merged[server.name] = {
        type: 'stdio',
        command: server.command,
        args: server.args,
        env:
          server.env && Object.keys(server.env).length > 0
            ? server.env
            : undefined,
        disabled: false,
      };
    } else {
      // Remote HTTP or SSE transport
      const headersRecord: Record<string, string> = Object.create(
        null
      ) as Record<string, string>;
      for (const header of server.headers) {
        headersRecord[header.name] = header.value;
      }

      merged[server.name] = {
        type: server.type,
        url: server.url,
        headers:
          Object.keys(headersRecord).length > 0 ? headersRecord : undefined,
        oauth: normalizeProtocolMcpOAuthConfig(server.oauth),
        disabled: false,
      };
    }
  }

  // Then, overlay filesystem configs (these take precedence)
  for (const [name, config] of Object.entries(filesystemConfigs)) {
    if (name in merged) {
      logInfo(
        '[Daemon] JSON-RPC filesystem MCP config takes precedence over SDK config',
        { name }
      );
    }
    merged[name] = config;
  }

  return merged;
}

/**
 * Built-in rows carry organization policy marks such as disabled reasoning
 * levels, and the same policy steps Auto Model's routed pick, which the push
 * carries with the list. Both are compared: a policy change, a lift included,
 * must reach remote pickers and labels, and an unchanged one must not be
 * pushed again.
 */
function getAvailableModelsKey(
  models: readonly AvailableModelConfig[]
): string {
  return JSON.stringify([
    models,
    getSessionService().getRoutedModelSelection() ?? null,
  ]);
}

/**
 * Items on the runner's request queue. ADD_USER_MESSAGE requests carry a
 * full JSON-RPC request; `resume_pending_tools` is a synthetic marker
 * pushed by handleLoadSession so resume runs through the same serial state
 * machine as user messages.
 */
const ONE_SHOT_COMPLETION_OUTCOME_POLL_INTERVAL_MS = 250;
const RECENT_STABLE_TURN_ID_LIMIT = 256;

/**
 * How many automation events may wait on one session's queue. Each waits in
 * this worker's memory: at the webhook receiver's largest body (200 KiB),
 * with one character outside Latin-1 so its text is stored two bytes a
 * character, one holds about 412 KB of heap, so a full session holds about
 * 6.6 MB (measured with the runner's own queue at 1, 8, 16 and 32 waiting
 * events; linear). A hand-over past it is refused, and its producer sends
 * it again once the queue drains.
 */
const MAX_WAITING_SESSION_EVENTS = 16;

/**
 * Provider tool-call ids name background completions and repeat across the
 * sessions one runner hosts, so a completed stable turn is keyed by session.
 */
function stableTurnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

/** An add_user_message request with the turn ID it runs under. */
type TurnAddUserMessageRequest = Omit<AddUserMessageRequest, 'params'> & {
  params: AddUserMessageRequest['params'] & { messageId: string };
  /**
   * Set only by this process's turn host for a tool-catalog wake. Requests
   * parsed off the wire never carry it, so no client-chosen message id can
   * run as a wake.
   */
  lateToolCatalogWake?: LateToolCatalogWakeTurn;
};

/**
 * What admitted a stable turn ID, declared once for the admission and the
 * queued item that share it: a client's add_user_message, or the daemon's
 * hand-over of an automation's event, which no client queued.
 */
type TurnIngress =
  | {
      kind: 'message';
      /**
       * The session this copy of an owed completion is owed to (see owedTo),
       * when its producer, running in another process, forwarded it through
       * the daemon; undefined for any other message. The copy has no
       * delivery for a host release to reject, so it leaves the queue when
       * another session is initialized or loaded (see retainQueuedSession).
       */
      owedTo: string | undefined;
    }
  // An automation's event the daemon handed over (admit_session_event), for
  // the session it names. Drains and executes like a message, but nobody
  // typed it: user queue surfaces never see it, no client is answered or
  // handed it back, and a Stop, a close, a shutdown or a load of another
  // session drops it with nothing recorded under its id, so its producer
  // can deliver it again.
  | { kind: 'session_event'; sessionId: string };

/**
 * One admission of a stable turn ID: the turn item as admitQueuedTurn took
 * it, carried on the queued copy's request to every release. A release
 * compares this object, never its request ID: a session-turn delivery uses
 * the message ID as its request ID, so another session's admission of the
 * same turn ID can carry an equal request ID.
 */
type TurnAdmission = TurnIngress & {
  /** The request as admitted, which a refusal hands back. */
  readonly request: TurnAddUserMessageRequest;
};

type AcceptedAddUserMessageRequest = TurnAddUserMessageRequest & {
  /** Set when admitQueuedTurn admits the request; see TurnAdmission. */
  admission?: TurnAdmission;
};

/**
 * The params the worker reads for a message it accepts. A message that
 * carries `content` has one text, the text of that content: the model is
 * given `content`, so the `text` sent beside it is dropped here, before a
 * hook, a slash command, or a queue surface could read words the model
 * never gets. Its mentions are sanitized against that text here too, and
 * the ids it replies to, so every path that stores the message stores the
 * same lists.
 */
function acceptedUserMessageParams(
  params: AcceptedAddUserMessageRequest['params']
): AcceptedAddUserMessageRequest['params'] {
  const accepted = params.content
    ? { ...params, text: userMessageContentText(params.content) }
    : params;
  const { mentions: sentMentions, replyTo: sentReplyTo, ...rest } = accepted;
  const mentions =
    sentMentions === undefined
      ? undefined
      : sanitizeMessageMentions(sentMentions, accepted.text);
  const replyTo = sanitizeChatReplyTo(sentReplyTo);
  return {
    ...rest,
    ...(mentions ? { mentions } : {}),
    ...(replyTo ? { replyTo } : {}),
  };
}

/**
 * One physical run: a queued message's turn, a resumed or nudge turn, or a
 * spec handoff's in-place run. Its completion owner captured the run's
 * session and turn as it opened, and its outcome settles exactly
 * `requests`: the queued message's own, then what the run's loop took from
 * the queue (steering and end-of-loop messages, run inside it or held by
 * ambient mode).
 */
interface PhysicalRun {
  readonly requests: AcceptedAddUserMessageRequest[];
  /** Unset until the shared runner opens the run, as is `sessionId`. */
  complete?: (stopReason: AgentTurnStopReason) => Promise<void>;
  /** The session the run's turn runs in, which a load can stop being current. */
  sessionId?: string;
}

type DeferredPromptNotice = {
  content: string;
  visibility: SystemNoticeVisibility;
};

type ResolvedUserMessage = {
  params: AcceptedAddUserMessageRequest['params'];
  /** Set for a state-only command, whose notices follow its stored message. */
  publishSystemMessages?: () => void;
};

/**
 * How often the pre-turn readiness gate re-reads MCP status and the
 * connector memo while a leg holds the turn.
 */
const MCP_READINESS_POLL_INTERVAL_MS = 250;

/** How long a turn waits on an idle org re-pull still in flight. */
const TURN_ORG_SETTINGS_REFRESH_JOIN_WAIT_MS = 500;

/**
 * After its first idle re-pull, an idle session re-pulls org settings this
 * often, so open but unused sessions add little steady managed-settings load.
 */
const IDLE_ORG_SETTINGS_REFRESH_INTERVAL_MS = 10 * 60_000;

/**
 * Resolves as soon as `settled` resolves or once `ms` elapse, whichever comes
 * first; a rejection of `settled` propagates. The timer is cleared when the
 * promise wins and never holds the process open on its own.
 */
async function settleWithin(
  settled: Promise<unknown> | null,
  ms: number
): Promise<void> {
  if (!settled) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  try {
    await Promise.race([settled, cap]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The session a delegated turn started under. The generation is the
 * SessionService's count of active-session changes, so it tells a session
 * that was replaced and then loaded back apart from one that was never
 * replaced; the id alone cannot.
 */
type TurnSession = {
  sessionId: string;
  generation: number;
  /** The user turn the delegated finish belongs to; absent on an ambient hold, which runs no turn. */
  turnId?: string;
};

/** A prompt refused before its turn opens: its session belongs to an organization the active one may not see. */
type OrganizationRefusal = {
  refusal: SubmittedMessageNotSavedError;
  /** The session the prompt was taken in, which a delegated finish reads. */
  turnSession: TurnSession;
};

/**
 * What became of a prompt at its admission: refused for its session's
 * organization, which no hook decides, or its prompt-submit decision.
 */
type PromptAdmission =
  | PromptSubmitDecision
  | ({ kind: 'refused' } & OrganizationRefusal);

/** What the pre-turn window hands to the agent turn. */
type PreparedUserTurn = {
  /** The current session read after image preparation and before file processing: the one the files and the turn persist to. */
  sessionId: string;
  /** The session generation read together with `sessionId`. */
  generation: number;
  /** The message's text and content, as its prompt-submit hooks read them. */
  prompt: string;
  content: UserMessageContentBlock[] | undefined;
  /** The message's mentions that `prompt` still has. */
  mentions: MessageMention[] | undefined;
  hookContext: string | undefined;
  compressedImages: Base64ImageSource[];
  processedFiles: Awaited<
    ReturnType<SessionController['processFileAttachments']>
  >;
};

function logUnpreparedAttachments(error: unknown): Error {
  const cause =
    error instanceof Error
      ? error
      : new MetaError('Queued message attachments could not be prepared', {
          cause: error,
        });
  logWarn('[Daemon] JSON-RPC could not prepare queued message attachments', {
    cause,
  });
  return cause;
}

function persistNotices(notices: readonly DeferredPromptNotice[]): void {
  for (const notice of notices) {
    persistSystem(
      (action) => getConversationStateManager().updateAction(action),
      notice.content,
      notice.visibility
    );
  }
}

/**
 * Hands a stored prompt to surface sync under the delegation of the session
 * that stored it, which a session loaded since then does not share. Whether
 * it leaves the machine is the delegation service's call.
 */
function mirrorStoredPrompt(
  sessionId: string,
  event: RemoteDelegationUserMessageEvent
): void {
  const tags = getSessionService().getSessionTags(sessionId);
  const tag = getRemoteDelegationLifecycleTag(tags);
  if (!tag || isSessionCloudSyncExcluded(tags)) {
    return;
  }
  void getRemoteDelegationService().postUserMessage({ sessionId, tag }, event);
}

/**
 * One in-process background completion delivery. A waiterOnly delivery queued
 * nothing: the same turn was already admitted through add_user_message, and
 * the delivery only waits for that turn's outcome.
 */
type CompletionDelivery = {
  readonly messageId: string;
  readonly promise: Promise<void>;
  readonly settle: (error?: Error) => void;
  readonly waiterOnly: boolean;
  /**
   * The session the turn is owed to (see owedTo); undefined for a wake, a
   * reminder, or a notice.
   */
  readonly owedTo: string | undefined;
};

// Every queued item carries the caller it was captured with (undefined is
// unknown), resolved once when it was produced; draining never re-resolves.
type QueuedItem = {
  requestAttribution: ClientRequestAttribution | undefined;
} & (
  | ({ request: AcceptedAddUserMessageRequest } & TurnIngress)
  // Runner-internal owed background work. Drains and executes like a
  // message, but user queue surfaces (load_session.queuedMessages,
  // RESOLVE_QUEUED_USER_MESSAGE) key on kind 'message' and must never see
  // it: deleting the queued copy would strand its pending delivery, whose
  // settle loop deliberately has no deadline. The copy carries the delivery
  // that queued it: a release can settle that delivery and the injector can
  // redeliver the id while a turn still holds this copy.
  | {
      kind: 'background_completion';
      request: AcceptedAddUserMessageRequest;
      delivery: CompletionDelivery;
    }
  // The record of the user's answers to (or dismissal of) a queued AskUser
  // set, owned by the session that asked it. Drains and executes like a
  // message; user queue surfaces never see it.
  | {
      kind: 'ask_user_record';
      request: AcceptedAddUserMessageRequest;
      sessionId: string;
    }
  | { kind: 'resume_pending_tools' }
  | {
      kind: 'mission_handoff_nudge';
      // The session the nudge belongs to; the nudge is dropped if that session's
      // delegated exit was withdrawn before the nudge's turn starts.
      turnSession: TurnSession;
    }
);

type AskUserRecordItem = Extract<QueuedItem, { kind: 'ask_user_record' }>;

/** A record its receipt saved, kept until the record is in the transcript. */
type ReceiptedQueuedAskUserRecord = {
  sessionId: string;
  record: QueuedAskUserRecord;
  requestAttribution: ClientRequestAttribution | undefined;
  respondedBy: MessageAuthor | undefined;
  retried: boolean;
};

type BackgroundCompletionItem = Extract<
  QueuedItem,
  { kind: 'background_completion' }
>;

/** A queued item a running turn can fold in as one of its user messages. */
type DrainableQueuedItem = Extract<
  QueuedItem,
  {
    kind:
      | 'message'
      | 'background_completion'
      | 'ask_user_record'
      | 'session_event';
  }
>;

function isDrainableQueuedItem(item: QueuedItem): item is DrainableQueuedItem {
  return (
    item.kind === 'message' ||
    item.kind === 'background_completion' ||
    item.kind === 'ask_user_record' ||
    item.kind === 'session_event'
  );
}

/** A queued item that holds a {@link TurnAdmission} for its stable id. */
type TurnItem = Extract<QueuedItem, { kind: 'message' | 'session_event' }>;

function isTurnItem(item: QueuedItem): item is TurnItem {
  return item.kind === 'message' || item.kind === 'session_event';
}

/**
 * Whether an admission holds its id against a delivery for `sessionId`. A
 * client's message holds it in whichever session is current. An event holds
 * it only in the session it was handed over for: the same delivery handed
 * over for another session is another event, taken on its own.
 */
function holdsIdIn(
  admission: TurnAdmission,
  sessionId: string | null
): boolean {
  return (
    admission.kind !== 'session_event' || admission.sessionId === sessionId
  );
}

/**
 * The session a queued item is owed to as a background completion, whichever
 * deliverer queued it: the one current when this host admitted it. Undefined
 * for anything else. Admission decides it once, and nothing later reads the
 * turn's id for it. An owed completion is not the user's steering: a Stop
 * leaves it queued for the turn that follows, because an outcome a stopped
 * turn stamped under its id would tell its producer it was delivered
 * although no model step read it. It runs only in the session it is owed to.
 */
function owedTo(item: DrainableQueuedItem): string | undefined {
  if (item.kind === 'background_completion') return item.delivery.owedTo;
  return item.kind === 'message' ? item.owedTo : undefined;
}

/**
 * The one session a queued item may run in: an owed completion's owner, or
 * the session an automation's event was handed over for. Undefined for an
 * item whichever session is current runs. A bound item that leaves the queue
 * before a turn takes it is withdrawn with nothing recorded under its id, so
 * its producer can deliver it again.
 */
function boundTo(item: DrainableQueuedItem): string | undefined {
  return item.kind === 'session_event' ? item.sessionId : owedTo(item);
}

/**
 * Whether a queued item is the user's steering, which a Stop hands back to the
 * user: a message that runs a model step and is owed to no session.
 */
function isUserSteering(item: DrainableQueuedItem): boolean {
  return !item.request.params.skipAgentLoop && owedTo(item) === undefined;
}

/** Whether a queued item runs only in a session other than this one. */
function isBoundElsewhere(
  item: DrainableQueuedItem,
  sessionId: string | null
): boolean {
  const owner = boundTo(item);
  return owner !== undefined && owner !== sessionId;
}

/**
 * Whether a failed turn gets a JSON-RPC error response, and a vetoed one its
 * text handed back. Only a client's own add_user_message has a request to
 * answer: a synthetic completion or a queued AskUser record has none, so a
 * reply for its id would hand the paired client a response to a request it
 * never sent, or the completion's text as a draft the user never wrote.
 * Decided from the item the queue processor holds, not the delivery map: a
 * release settles and drops a completion's entry while its turn can still
 * fail or be vetoed.
 */
function answersClient(item: DrainableQueuedItem | null): boolean {
  return item === null || item.kind === 'message';
}

/**
 * System and LLM-only turns (background Task/Execute completions, Script
 * results) embed subagent or command output, which can mention `/name` in
 * prose; this shouldn't activate the command. A /btw side chat takes its
 * question literally, because resolving runs executable custom commands and
 * expands skills before its read-only tool gate applies. A workstream agent's
 * message reports to its orchestrator or to another agent, so a `/name` in it
 * is a mention; an orchestrator's message and a Task prompt, which has no
 * sender, instruct the session that receives them and still resolve.
 * Nobody typed an AskUser record or an automation's event as a prompt: none
 * of either is a command.
 */
function resolvesDeferredPrompts(
  params: AcceptedAddUserMessageRequest['params'],
  kind: DrainableQueuedItem['kind'] | undefined
): boolean {
  return !(
    params.skipAgentLoop ||
    params.role === MessageRole.System ||
    params.visibility === MessageVisibility.LLMOnly ||
    params.sender?.kind === MissionV2SessionKind.Agent ||
    kind === 'ask_user_record' ||
    kind === 'session_event' ||
    isSideChatSession()
  );
}

type SessionTurnHostRegistration = {
  readonly sessionId: string;
  readonly unregister: ReturnType<typeof registerLocalSessionTurnHost>;
};

/**
 * Maximum number of in-process nudge turns a delegated mission worker gets to
 * submit its handoff before the runner records a structured
 * `worker_exited_without_handoff` failure and exits. Bounded so a model that
 * never calls end_feature_run cannot loop forever on nudges (AC-902).
 */
const MAX_MISSION_HANDOFF_NUDGES = 1;

/**
 * Synthetic prompt injected when a delegated mission worker ends its turn
 * without calling end_feature_run. Runs in the same process with the full
 * conversation still in context, so this retry is far cheaper than letting
 * the orchestrator respawn a fresh worker for the feature.
 */
const MISSION_HANDOFF_NUDGE_PROMPT = `<system>
You ended your turn without calling end_feature_run, so the mission has no record of what you did and the orchestrator will treat this session as failed.

Call end_feature_run NOW with an honest handoff:
- successState: "success" only if all validators passed; otherwise "partial" or "failure"
- handoff.salientSummary: 1-4 sentences describing what actually happened
- handoff.whatWasLeftUndone / handoff.discoveredIssues: report anything incomplete

Do not do any other work first. This is your final turn.
</system>`;

/**
 * How a pre-turn readiness gate leg ended, what last held it, and the status
 * read it ended on (undefined when that read threw).
 */
interface McpReadinessGateResult {
  outcome:
    | 'released'
    | 'timed_out'
    | 'interrupted'
    | 'start_failed'
    | 'status_unavailable';
  lastHold: McpReadinessHoldReason | undefined;
  notification:
    | Awaited<ReturnType<typeof buildMcpStatusNotification>>
    | undefined;
  /** Still held at the deadline, whatever the outcome reports. */
  timedOut: boolean;
}

/**
 * Whether the first turn's joined waits let it start, and what its MCP gate
 * found wrong. A turn they refused carries nothing on.
 */
type FirstTurnReadiness =
  | { admitted: false }
  | { admitted: true; mcpStatusWarning: McpStatusWarning | undefined };

/** How a readiness gate's outcome settles the turn's `mcp_readiness` wait. */
function mcpReadinessStepOutcome(
  outcome: McpReadinessGateResult['outcome']
): PreTurnStepOutcome {
  switch (outcome) {
    case 'released':
      return PreTurnStepOutcome.Released;
    case 'timed_out':
      return PreTurnStepOutcome.TimedOut;
    case 'interrupted':
      return PreTurnStepOutcome.Cancelled;
    case 'start_failed':
    case 'status_unavailable':
      return PreTurnStepOutcome.Degraded;
    default:
      return assertNever(outcome);
  }
}

/**
 * How long a turn an exit stops gets to settle and emit its own
 * `agent_turn_completed` before the exit completes it: the stop and the
 * settle share this bound, so a stuck turn can't stall exit. A signal-driven
 * exit stops the turn once its `tool-processes` shutdown hook has killed the
 * active tool, and a graceful shutdown stops it at its deadline.
 */
const TURN_COMPLETION_SETTLE_TIMEOUT_MS = 5000;

/**
 * How long an owner-requested stop waits for the interrupted turn to record
 * its cancellation before the transcript freezes. An interrupted turn
 * settles as soon as its tools honor the abort; one still running after
 * this is stuck in a tool that ignores it, and freezing leaves that tool to
 * re-run on resume instead of holding the worker's exit for the full
 * settle cap.
 */
const OWNER_REQUESTED_STOP_SETTLE_TIMEOUT_MS = 1000;

/**
 * How long a compact sent after a stop waits for the interrupted turn to
 * unwind. Interactive interrupts acknowledge before the turn finishes
 * cancelling, so a compact issued right after Stop would otherwise hit the
 * busy guard; a turn still running after this is stuck and stays rejected.
 */
const INTERRUPTED_TURN_RELEASE_TIMEOUT_MS = 5000;

/**
 * How long the queue holds its next item for a stop that has not answered.
 * Pausing the mission, or in a delegated session cleaning up the stopped
 * turn, is all a stop waits for; one still unanswered after this is wedged
 * and no longer holds the queue.
 */
const UNANSWERED_STOP_HOLD_TIMEOUT_MS = 5000;

/**
 * Coordinator budget for the flush hook: the settle wait above plus room to
 * emit the fallback completion (durable outcome persistence retries) and
 * flush stdout. With the same budget as the settle wait, an unsettled turn
 * would burn the whole allowance waiting and the coordinator would abandon
 * the hook before the notification ever reached stdout.
 */
const TURN_COMPLETION_FLUSH_HOOK_TIMEOUT_MS =
  TURN_COMPLETION_SETTLE_TIMEOUT_MS + 5000;

/**
 * Whether a client-supplied message id lies in a namespace only the CLI
 * writes, which the JSON-RPC methods that write a client's messages
 * (`add_user_message`, `append_messages`) refuse. Readers trust a row under
 * one as CLI-authored: a queued AskUser record or receipt resolves a set and
 * reaches the model as the user's answers, a prompt-owned row is that
 * prompt's model input to forks, compaction, and retries, a standalone
 * system reminder is trusted reminder state, an injected summary is the
 * request's summary boundary, and a shared copy marker's row shows as the
 * sharer's divider and is dropped when the session is copied again, a
 * setting change notice shows as a caption, and an imported row is another
 * tool's history that rewind, fork and compaction will not cut at.
 */
function isReservedClientMessageId(id: string): boolean {
  return (
    isQueuedAskUserMessageId(id) ||
    isPromptOwnedRowId(id) ||
    id.startsWith(SYSTEM_REMINDER_MESSAGE_ID_PREFIX) ||
    id.startsWith(INJECTED_SUMMARY_MESSAGE_ID_PREFIX) ||
    id.startsWith(COMPACTION_NOTICE_MESSAGE_ID_PREFIX) ||
    isSharedCopyMarkerMessageId(id) ||
    isSettingChangeNoticeMessageId(id) ||
    isImportedMessageId(id) ||
    parseAmbientHeldNoticeId(id) !== undefined
  );
}

function requestsSpecMode(
  settings: Parameters<typeof resolveInteractionSettingsWithLegacyFallback>[0]
): boolean {
  return (
    resolveInteractionSettingsWithLegacyFallback(settings, undefined)
      .interactionMode === DroidInteractionMode.Spec
  );
}

export class JsonRpcStreamingExecRunner {
  private persistUserOnlyNoticeIfNotLast(message: string): void {
    const conversationStateManager = getConversationStateManager();
    if (isMessageText(conversationStateManager.getLastMessage(), message)) {
      return;
    }
    persistSystem(
      (action) => conversationStateManager.updateAction(action),
      message,
      MessageVisibility.UserOnly
    );
  }

  private initModelWithCredentialNotice(modelId: string): void {
    initModel(modelId, {
      onCredentialFailure: (error) => {
        if (resolveActiveModel(getSessionService()) !== modelId) {
          return;
        }
        // The transcript is a local surface: render the diagnostic that may
        // name the configured AWS profile, not the telemetry-safe `message`.
        this.persistUserOnlyNoticeIfNotLast(
          LLMError.getLocalDiagnosticMessage(error)
        );
      },
    });
  }

  private sessionController: SessionController;

  private protocolAdapter: JsonRpcProtocolAdapter;

  private readonly wire: JsonRpcWire;

  private readonly processHost: AgentProcessHost;

  /** Whether process-wide singletons (IDE link, telemetry mode, ...) are ours. */
  private readonly ownsProcess: boolean;

  private permissionHandler: PermissionRequestHandler;

  // Single state machine for both user messages and post-load_session
  // auto-resumes. Using a union here avoids a parallel "fire-and-forget +
  // isAgentLoopInProgress" path and the TOCTOU window it implied.
  private messageQueue: QueuedItem[] = [];

  private queuedMessagesNotificationScheduled = false;

  private lastQueuedMessagesKey: string | undefined;

  /**
   * Settles once a model or effort picked in a mission agent's own chat has
   * recorded the mission's agent settings as taken up.
   */
  private missionAgentPickRecord: Promise<void> | undefined;

  /**
   * Number of handoff nudge turns already granted to this delegated mission
   * worker (see MAX_MISSION_HANDOFF_NUDGES).
   */
  private missionHandoffNudgeCount = 0;

  /** Stable turn ID to its admission, which survives queue drain until commit. */
  private readonly admittedTurnRequests = new Map<string, TurnAdmission>();

  /**
   * The runs still owed their completion, each opened inside the one before
   * it.
   */
  private liveRuns: PhysicalRun[] = [];

  /** Stable turn keys (see stableTurnKey) with a durable outcome, oldest first. */
  private readonly completedStableTurnIds = new Set<string>();

  private admittedTurnReconciliation: Promise<void> | null = null;

  private admittedTurnReconciliationRequested = false;

  private isProcessing = false;

  private isClosing = false;

  /** Settles when the running processRequestQueue drain clears isProcessing. */
  private requestQueueSettledPromise: Promise<void> = Promise.resolve();

  /**
   * Reserved behind a stopped turn and held until release. Stop, close,
   * worker-kill, owner loss and the process's exit abort it; close, shutdown
   * and that exit await it.
   */
  private activeCompaction:
    | { controller: AbortController; settled: Promise<void> }
    | undefined;

  /**
   * The item the queue processor is currently running. takeNextQueuedItem-
   * ForProcessing splices the item out of messageQueue, so queue inspection
   * alone cannot dedupe a marker that is mid-processing; the processor
   * tracks it here instead. Cleared by the processor loop's finally, which
   * is the single clearing site for queued-or-running dedupe.
   */
  private activeQueueItem: QueuedItem | null = null;

  /**
   * A delegated turn that finished with work still queued hands its exit to
   * the queue processor, which finishes it once the queue runs dry without
   * another turn having finished in between. `handoffDecided` records that the
   * mission handoff guard already ran for this finish, so the replay commits
   * the exit instead of writing the same no-handoff record twice.
   */
  private deferredDelegatedTurn:
    | (TurnSession & {
        turnError: unknown;
        handoffDecided: boolean;
        requestAttribution: ClientRequestAttribution | undefined;
      })
    | null = null;

  // Records whose receipt this process wrote or restored, by tool call id,
  // until the record is in the transcript. `retried` marks the one retry a
  // failed record gets before it waits for the session's next load.
  private readonly receiptedQueuedAskUserRecords = new Map<
    string,
    ReceiptedQueuedAskUserRecord
  >();

  // The session whose transcript this process read for queued AskUser state
  // since it last became current, and the receipt failure count when the
  // read began. Until another receipt fails, the store and the receipted
  // records hold that state, so a reload asks from them instead of reading
  // the whole transcript again.
  private queuedAskUserRestored:
    | { sessionId: string; receiptFailures: number }
    | undefined;

  // A failed receipt append may still have written the receipt, which only
  // the transcript can tell.
  private queuedAskUserReceiptFailures = 0;

  // Sets whose answer or dismissal telemetry counted, by tool call id, to
  // their session: a set asked again after a lost record is answered again.
  private readonly countedQueuedAskUserResolutions = new Map<string, string>();

  // The session whose pending queued sets were sampled as the worker let go of
  // it: close_session is followed by the transport close.
  private sessionClosePendingSampledFor: string | undefined;

  private readonly workerLifecycle = new WorkerLifecycle();

  // Gate load_session behind in-flight initialize_session for the same ID.
  private initializingSessions = new Map<string, Promise<void>>();

  private wireLineUnsubscribe: (() => void) | undefined;

  private wireCloseUnsubscribe: (() => void) | undefined;

  private resolveRun: (() => void) | undefined;

  /**
   * Stops what the current request runs: its prompt-submit hooks, then its
   * agent loop.
   */
  private interruptAgent: ((reason: InterruptReason) => Promise<void>) | null =
    null;

  /**
   * The cause of the first stop of the queue item running when it arrived, or
   * of a one-shot exec's main turn, from the run's start until that turn
   * completes. The item's or the main turn's end clears it, so no later item
   * is stopped by it. A later stop of the same item keeps the first cause, so
   * the turn's completion reason and its transcript name the same cause.
   */
  private interruptReason: InterruptReason | undefined;

  private isAgentLoopInProgress = false;

  private activeTurnSettledPromise: Promise<void> | null = null;

  /** The machine-removal wake owed once its running turn settles. */
  private machineRemovalWakeAfterTurn:
    | {
        turnSettled: Promise<void>;
        before: MissionV2SessionTagMetadata;
        after: MissionV2SessionTagMetadata;
        /** Who made each edit since `before`. */
        editors: (MentionableMember | undefined)[];
        announcedAtEdit: string | undefined;
      }
    | undefined;

  private activeTurnSettledResolve: (() => void) | null = null;

  /** The orchestrator wake gate of the session this worker hosts, once one is needed. */
  private workstreamWake:
    | { sessionId: string; gate: WorkstreamWakeGate }
    | undefined;

  /**
   * This process is the live host of its paired-mode session, so background
   * Task completions owed to the session must be delivered here rather than
   * through the daemon client (which would load a second host for the same
   * session and race this process's transcript writes). Registered on
   * initialize/load, released on close/shutdown.
   */
  private sessionTurnHostRegistration: SessionTurnHostRegistration | null =
    null;

  /**
   * In-flight in-process background completion deliveries, keyed by the
   * completion turn's messageId, in paired and one-shot mode alike. Entries
   * dedupe redelivery attempts and leave the map exactly when they settle:
   * once the completion turn's durable outcome is persisted, or when the
   * delivery is withdrawn, rejected, or abandoned.
   */
  private readonly pendingCompletionDeliveries = new Map<
    string,
    CompletionDelivery
  >();

  /**
   * Set while a one-shot exec's main turn runs (see
   * hostOneShotCompletionTurns): a queued completion waits for that turn or
   * the exit drain instead of kicking the queue.
   */
  private completionQueueKicksDeferred = false;

  /**
   * Deliveries refused while this process still hosts the session, so a
   * producer's retry fails here instead of reaching the daemon client: all of
   * them once a one-shot exec tore down, or one id whose exit hold gave up.
   */
  private completionDeliveryRefusal: Error | undefined;

  private readonly refusedCompletionDeliveries = new Map<string, Error>();

  /**
   * The stop in flight that found something running. It settles when that
   * stop has answered and never rejects. A stop sent again meanwhile joins
   * it, and the queue starts nothing until it settles or has had its hold.
   */
  private activeInterruptPromise: Promise<void> | null = null;

  /**
   * A client asked for a stop (interrupt_session, or close_session while a
   * turn runs) of the latest turn, or of a delegated session since that turn
   * started. It records that the stop was asked for, not that the turn ends
   * Cancelled: the completion reads `interruptReason`. Stops the runner
   * makes itself (a missing approver, a worker kill, a latched stop replayed
   * to a new handler, its own shutdown) do not set it. `interruptReason`
   * ends with its queue item; this outlives it, for the steps after a
   * stopped turn: a delegated session's exit, and a compaction that waits
   * for the stopped turn to unwind.
   */
  private stopRequestedSinceTurnStart = false;

  private didReceiveProcessExitSignal = false;

  /**
   * The first close of this runner's wire, named by the signal that closed
   * it. A one-shot run has no wire handlers, so the shutdown coordinator
   * names its signal.
   */
  private processStopCause: ProcessStopCause | undefined;

  /**
   * The daemon's shutdown stop was the first stop of the turn now running,
   * ahead of any wire close. It ends with that turn's `interruptReason`.
   */
  private daemonShutdownStoppedTurn = false;

  /** The graceful shutdown's deadline passed with its work still pending. */
  private shutdownTimedOut = false;

  /**
   * What the turn's first process stop found it waiting on, `kind` absent
   * when no wait was open. Read then, because the stop settles the wait
   * before the turn's record is written. It ends with that turn's stop latch.
   */
  private processStopWait: { kind: AgentWaitKind | undefined } | undefined;

  /**
   * Latched when the turn needed an answer (tool permission or AskUser) that
   * one-shot mode structurally cannot obtain. Turns the terminal reason into
   * `NoApproverAvailable` so the caller can tell "asked into the void" apart
   * from a real rejection or a model error. Holds the first such request.
   */
  private missingApproverSource: MissingApproverSource | undefined;

  /** Terminal reason of the most recent turn, used to derive the exit code. */
  private lastTurnCompletionReason: AgentTurnCompletionReason | undefined;

  /**
   * The first unsuccessful reason a turn ended on since a one-shot
   * completion turn's result was last read, so each failure is reported once.
   */
  private turnFailureSinceLastCheck: AgentTurnCompletionReason | undefined;

  /**
   * Servers whose unavailable-tools notice this session has already
   * persisted, so the session-establishment replay cannot duplicate a notice
   * the live listener (or an earlier replay) delivered. Per-session: cleared
   * on initialize_session and load_session.
   */
  private noticedToolsUnavailableServers = new Set<string>();

  // When enabled, every agent turn waits for MCP servers to reach a settled
  // status (bounded) before the LLM request starts, so MCP tools are available
  // from turn one. Callers whose first turn auto-submits (automation runs,
  // delegation autorun) opt in per-session via the initialize_session
  // `blockOnStartupLoad` param; users opt in via settings.json
  // (general.blockOnStartupLoad). The param is kept with the session it was
  // given for: loading that session again keeps it, and a turn in any other
  // session defers to settings, as does a session initialized without it.
  private startupLoadOverride:
    | { sessionId: string; block: boolean }
    | undefined;

  private configPullSettledSessionId: string | undefined;

  private configPullWait: AbortController | undefined;

  // Stop, session replacement and shutdown cancel the current pre-turn wait.
  private preTurnWait: AbortController | undefined;

  private isUnattendedConfigSession(): boolean {
    const session = getSessionService();
    const tags = session.getCurrentSessionTags();
    if (hasAutomationSessionTag(tags)) return isAutomationRunSession(tags);
    return session.getCurrentSessionOrigin() === SessionOrigin.Automation;
  }

  private needsConfigPullBeforeTurn(): boolean {
    const sessionId = this.sessionController.getSessionId();
    return Boolean(
      sessionId &&
      this.configPullSettledSessionId !== sessionId &&
      this.isUnattendedConfigSession()
    );
  }

  /**
   * Startup Pull may still be installing the skill or command a prompt opens
   * with. Until a join completes in this session, a prompt that resolution
   * would expand and that opens with an unregistered command may need one.
   * Only a hosting daemon has a startup Pull to join; an embedded core would
   * start one.
   */
  private mayNeedConfigPullForCommand(
    params: AcceptedAddUserMessageRequest['params'],
    kind: DrainableQueuedItem['kind'] | undefined
  ): boolean {
    const sessionId = this.sessionController.getSessionId();
    return Boolean(
      sessionId &&
      this.configPullSettledSessionId !== sessionId &&
      resolvesDeferredPrompts(params, kind) &&
      getTuiDaemonAdapter().reachesHostingDaemon() &&
      isSlashCommandInput(params.text.trim())
    );
  }

  private async needsConfigPullForCommand(
    params: AcceptedAddUserMessageRequest['params'],
    kind: DrainableQueuedItem['kind'] | undefined
  ): Promise<boolean> {
    return (
      this.mayNeedConfigPullForCommand(params, kind) &&
      !(await isLeadingPromptCommandRegistered(params.text))
    );
  }

  /**
   * Queued prompts that must run as their own turn so they join startup Pull
   * before resolving; a running turn's drain would resolve them against the
   * commands registered before Pull.
   */
  private async takeConfigPullHolds(): Promise<ReadonlySet<string>> {
    const candidates = this.messageQueue.filter(
      (item): item is Extract<QueuedItem, { kind: 'message' }> =>
        item.kind === 'message' &&
        this.mayNeedConfigPullForCommand(item.request.params, item.kind)
    );
    const held = new Set<string>();
    for (const { request } of candidates) {
      if (!(await isLeadingPromptCommandRegistered(request.params.text)))
        held.add(request.id);
    }
    return held;
  }

  /** Independent waits start together; MCP rechecks after config without a new budget. */
  private async awaitFirstTurnReadiness(
    turnId: string,
    catalogTurnId = turnId,
    /**
     * What a cancelled wait's completion answers: a queued message's own
     * request.
     */
    requests: readonly AcceptedAddUserMessageRequest[] = [],
    { refreshCommands = false }: { refreshCommands?: boolean } = {}
  ): Promise<FirstTurnReadiness> {
    const sessionId = this.sessionController.getSessionId();
    const cancelled = new AbortController();
    const configuration = this.awaitConfigPullBeforeTurn(turnId, {
      refreshCommands,
    }).then((admitted) => {
      if (!admitted) cancelled.abort();
      return admitted;
    });
    const [admitted, mcpStatusWarning] = await Promise.all([
      configuration,
      this.awaitMcpReadinessBeforeAgentTurnIfEnabled(turnId, catalogTurnId, {
        configuration,
        signal: cancelled.signal,
      }),
    ]);
    const canProceed =
      admitted &&
      !this.isReadinessGateReleased() &&
      this.sessionController.getSessionId() === sessionId;
    if (!canProceed && sessionId) {
      // An owed completion's sender waits on the cancelled outcome below.
      const item = this.activeQueuedItem(turnId);
      if (item?.kind === 'session_event') {
        this.withdrawUnreadItem(item);
        return { admitted: false };
      }
      // A stop during the wait treats each prompt as any pre-turn stop does.
      if (
        !this.workerLifecycle.isShuttingDown &&
        this.sessionController.getSessionId() === sessionId
      ) {
        for (const request of requests) {
          if (
            stoppedPromptDisposition(request.params) ===
              StoppedPromptDisposition.HandBack &&
            answersClient(this.activeQueuedItem(request.params.messageId))
          )
            this.handBackAdmittedRequest(request);
        }
      }
      // The client is already busy, but no loop started to emit its terminal
      // state transition. As for state-only commands, publish the resting
      // state.
      if (this.sessionController.getSessionId() === sessionId) {
        this.sessionController.setWorkingState(
          DroidWorkingState.StreamingAssistantMessage,
          { synthetic: true }
        );
      }
      await emitAgentTurnCompletedNotification({
        sessionId,
        turnId,
        unstarted: true,
        reason: AgentTurnCompletionReason.Cancelled,
        callbacks: {
          getTurnCompletion: (defaultReason) =>
            this.getTurnCompletion(defaultReason),
          onTurnOutcome: (outcome) => this.settleAdmissions(requests, outcome),
        },
      });
      if (this.sessionController.getSessionId() === sessionId) {
        this.commitRestingWorkingState();
      }
    }
    return canProceed
      ? { admitted: true, mcpStatusWarning }
      : { admitted: false };
  }

  /**
   * Initialization stays responsive. An unattended session's first turn, and
   * an interactive prompt opening with an unregistered command, join startup
   * Pull until one join completes in the session.
   */
  private async awaitConfigPullBeforeTurn(
    turnId: string,
    { refreshCommands }: { refreshCommands: boolean }
  ): Promise<boolean> {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId || this.configPullSettledSessionId === sessionId)
      return true;
    if (this.isReadinessGateReleased()) return false;
    const controller = new AbortController();
    this.configPullWait = controller;
    const timeout = new AbortController();
    const deadline = performance.now() + DAEMON_CONFIG_PULL_STARTUP_WAIT_MS;
    const timer = setTimeout(
      () => timeout.abort(),
      DAEMON_CONFIG_PULL_STARTUP_WAIT_MS
    );
    const signal = AbortSignal.any([controller.signal, timeout.signal]);
    let ready: boolean | undefined = false;
    let cancelled = false;
    let refreshNeeded = false;
    let refreshOutcome: PreTurnStepOutcome | undefined;
    const isCurrent = () =>
      !controller.signal.aborted &&
      !this.isReadinessGateReleased() &&
      this.sessionController.getSessionId() === sessionId;
    const stepOutcome = (complete: boolean) => {
      if (!isCurrent()) return PreTurnStepOutcome.Cancelled;
      if (complete) return PreTurnStepOutcome.Released;
      return timeout.signal.aborted || performance.now() >= deadline
        ? PreTurnStepOutcome.TimedOut
        : PreTurnStepOutcome.Degraded;
    };
    const keys = (outcome: PreTurnStepOutcome | undefined) => ({
      sessionId,
      turnId,
      outcome,
    });
    try {
      await recordPreTurnStep({
        step: PreTurnStep.ConfigPull,
        run: async () => {
          try {
            const daemon = await waitForCloudOperation(
              getTuiDaemonAdapter().ensureConnectedAndGetController(),
              signal
            );
            signal.throwIfAborted();
            const result = await waitForCloudOperation(
              daemon.waitForConfigPull(
                Math.max(1, Math.ceil(deadline - performance.now())),
                signal
              ),
              signal
            );
            ready = result.ready;
            refreshNeeded = true;
          } catch (error) {
            if (DaemonClient.isUnsupportedMethodFailure(error)) {
              // A peer without the RPC cannot attest to Pull's outcome.
              ready = undefined;
              refreshNeeded = true;
            } else if (!controller.signal.aborted) {
              logWarn(
                '[Daemon] Configuration first-turn readiness did not complete',
                {
                  sessionId,
                  errorName: error instanceof Error ? error.name : typeof error,
                }
              );
            }
          }
          return stepOutcome(ready === true);
        },
        labelsOf: keys,
      });
      if (refreshNeeded && isCurrent() && !signal.aborted) {
        refreshOutcome = await recordPreTurnStep({
          step: PreTurnStep.ConfigRefresh,
          run: async () => {
            let refreshed = false;
            try {
              await waitForCloudOperation(
                getSettingsService().refreshFromSettingsManager({
                  scope: 'local',
                }),
                signal
              );
              await waitForCloudOperation(
                restartSystemInfoPrefetch(signal),
                signal
              );
              // The registry was built before Pull, and resolution waits only
              // on the generation this refresh starts.
              if (refreshCommands)
                await waitForCloudOperation(
                  refreshDeferredPromptCommands(),
                  signal
                );
              refreshed = true;
            } catch (error) {
              if (!controller.signal.aborted) {
                logWarn(
                  '[Daemon] Configuration local context refresh did not complete',
                  {
                    sessionId,
                    errorName:
                      error instanceof Error ? error.name : typeof error,
                  }
                );
              }
            }
            return stepOutcome(refreshed);
          },
          labelsOf: keys,
        });
      }
    } finally {
      clearTimeout(timer);
      cancelled = controller.signal.aborted;
      controller.abort();
      if (this.configPullWait === controller) this.configPullWait = undefined;
    }
    if (
      cancelled ||
      this.isReadinessGateReleased() ||
      this.sessionController.getSessionId() !== sessionId
    )
      return false;
    this.configPullSettledSessionId = sessionId;
    // Initialization may have prefetched AGENTS.md before Pull installed it.
    getSessionService().markSystemInfoRefreshNeeded();
    const warning =
      ready === false
        ? 'Warning: Personal configuration did not finish loading. Continuing with the available configuration; some skills or plugins may be missing.'
        : refreshOutcome !== PreTurnStepOutcome.Released
          ? 'Warning: Personal configuration could not be refreshed for this turn. Continuing with the available configuration.'
          : undefined;
    if (warning)
      persistSystem(
        (action) => getConversationStateManager().updateAction(action),
        warning,
        MessageVisibility.UserOnly
      );
    return true;
  }

  private isBlockOnStartupLoadEnabled(): boolean {
    const override = this.startupLoadOverride;
    return override?.sessionId === this.sessionController.getSessionId()
      ? override.block
      : getSettingsService().getBlockOnStartupLoad();
  }

  private isEndOfLoopMessage(item: QueuedItem): boolean {
    return (
      item.kind === 'message' &&
      resolveQueuePlacement(item.request.params.queuePlacement) ===
        QueuePlacement.EndOfLoop
    );
  }

  private isProcessableQueuedItem(item: QueuedItem): boolean {
    return !this.isEndOfLoopMessage(item);
  }

  /**
   * A prompt that carries an output format starts a turn of its own. The
   * format is the turn's: a turn already running answers to the format of the
   * prompt that started it, and would answer this one without its own.
   */
  private startsOwnTurn(request: AcceptedAddUserMessageRequest): boolean {
    return request.params.outputFormat !== undefined;
  }

  private takeQueuedItem(
    predicate: (item: QueuedItem) => boolean
  ): QueuedItem | null {
    const itemIndex = this.messageQueue.findIndex(predicate);
    if (itemIndex === -1) {
      return null;
    }

    const [item] = this.messageQueue.splice(itemIndex, 1);
    this.scheduleQueuedMessagesNotification();
    return item ?? null;
  }

  /**
   * Sends the session's clients the user prompts still queued once the
   * current synchronous queue edit finishes, so a prompt that is taken out
   * and put back (a placement change) is reported once, in its new place.
   */
  private scheduleQueuedMessagesNotification(): void {
    if (this.queuedMessagesNotificationScheduled) return;
    this.queuedMessagesNotificationScheduled = true;
    queueMicrotask(() => {
      this.queuedMessagesNotificationScheduled = false;
      this.emitQueuedMessagesChanged();
    });
  }

  private emitQueuedMessagesChanged(): void {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) return;
    const messages = this.getQueuedMessagesSnapshot();
    const key = JSON.stringify({ sessionId, messages });
    if (key === this.lastQueuedMessagesKey) return;
    this.lastQueuedMessagesKey = key;
    agentEventBus.emit(AgentEvent.ProjectNotification, {
      notification: {
        type: SessionNotificationType.QUEUED_MESSAGES_CHANGED,
        messages,
      },
    });
  }

  private getQueuedMessagesSnapshot(): QueuedMessageSnapshotItem[] {
    // Execution order: every end-of-turn prompt runs before any end-of-loop one.
    const executionOrder = [
      ...this.messageQueue.filter((item) => !this.isEndOfLoopMessage(item)),
      ...this.messageQueue.filter((item) => this.isEndOfLoopMessage(item)),
    ];
    return executionOrder.flatMap((item) => {
      if (
        item.kind !== 'message' ||
        item.request.params.sender !== undefined ||
        item.request.params.skipAgentLoop ||
        (item.request.params.role ?? MessageRole.User) !== MessageRole.User ||
        (item.request.params.visibility ?? MessageVisibility.Both) !==
          MessageVisibility.Both
      ) {
        return [];
      }
      const { params } = item.request;
      const author = params.author && {
        userId: params.author.userId,
        ...(params.author.name && { name: params.author.name }),
        ...(params.author.source && { source: params.author.source }),
      };
      return [
        {
          requestId: item.request.id,
          queuePlacement: resolveQueuePlacement(params.queuePlacement),
          ...(author && { author }),
          text: params.text,
          imageCount:
            (params.images?.length ?? 0) +
            (params.imagePaths?.length ?? 0) +
            (params.content?.filter((block) => block.type === 'image').length ??
              0),
          fileCount: params.files?.length ?? 0,
        },
      ];
    });
  }

  private takeQueuedMessage(
    predicate: (request: AcceptedAddUserMessageRequest) => boolean
  ): Extract<QueuedItem, { kind: 'message' }> | null {
    const item = this.takeQueuedItem(
      (queuedItem) =>
        queuedItem.kind === 'message' && predicate(queuedItem.request)
    );
    return item?.kind === 'message' ? item : null;
  }

  private drainQueuedMessagesMatching(
    predicate: (item: DrainableQueuedItem) => boolean
  ): DrainableQueuedItem[] {
    const drainedMessages: DrainableQueuedItem[] = [];
    const remainingQueue: QueuedItem[] = [];

    for (const item of this.messageQueue) {
      // Background completions and AskUser records drain alongside user
      // messages so a live turn coalesces them; they are excluded only from
      // user queue surfaces.
      if (isDrainableQueuedItem(item) && predicate(item)) {
        drainedMessages.push(item);
      } else {
        remainingQueue.push(item);
      }
    }

    this.messageQueue = remainingQueue;
    this.scheduleQueuedMessagesNotification();
    return drainedMessages;
  }

  /**
   * Take the user's steering out of the queue on interrupt. Owed background
   * completions, whichever deliverer queued them, and persist-only messages
   * stay queued for the turn that follows the stop.
   */
  private drainInterruptibleQueuedMessages(): DrainableQueuedItem[] {
    const drainedMessages = this.drainQueuedMessagesMatching(isUserSteering);
    this.messageQueue = this.messageQueue.filter(
      (item) =>
        item.kind === 'message' ||
        item.kind === 'ask_user_record' ||
        item.kind === 'background_completion'
    );
    return drainedMessages;
  }

  private async compressBase64ImagesForLLM(
    images?: Base64ImageSource[]
  ): Promise<Base64ImageSource[]> {
    if (!images?.length) {
      return [];
    }

    logInfo('[Daemon] JSON-RPC compressing images for LLM', {
      count: images.length,
    });

    return Promise.all(
      images.map(async (image) => {
        const buffer = Buffer.from(image.data, 'base64');
        const compressed = await compressImageForLLM(buffer, image.mediaType);
        return {
          type: 'base64' as const,
          data: compressed.buffer.toString('base64'),
          mediaType: compressed.contentType as Base64ImageSource['mediaType'],
        };
      })
    );
  }

  private async loadImagePathsForLLM(
    imagePaths?: string[]
  ): Promise<Base64ImageSource[]> {
    if (!imagePaths?.length) {
      return [];
    }

    logInfo('[Daemon] JSON-RPC loading image paths for LLM', {
      count: imagePaths.length,
    });

    return Promise.all(
      imagePaths.map(async (imagePath) => {
        const buffer = await fs.readFile(imagePath);
        const compressed = await compressImageForLLM(
          buffer,
          getImageMediaTypeFromPath(imagePath)
        );
        return {
          type: 'base64' as const,
          data: compressed.buffer.toString('base64'),
          mediaType: compressed.contentType as Base64ImageSource['mediaType'],
        };
      })
    );
  }

  private async getImagesForLLM(params: {
    images?: Base64ImageSource[];
    imagePaths?: string[];
  }): Promise<Base64ImageSource[]> {
    const [compressedImages, pathImages] = await Promise.all([
      this.compressBase64ImagesForLLM(params.images),
      this.loadImagePathsForLLM(params.imagePaths),
    ]);
    return [...compressedImages, ...pathImages];
  }

  private takeNextQueuedItemForProcessing(): QueuedItem | null {
    if (this.isClosing) return null;
    const processableItem = this.takeQueuedItem((item) =>
      this.isProcessableQueuedItem(item)
    );
    if (processableItem) {
      return processableItem;
    }

    const item = this.takeQueuedItem((queuedItem) =>
      this.isEndOfLoopMessage(queuedItem)
    );
    if (!item || item.kind !== 'message') {
      return item ?? null;
    }

    const { queuePlacement: _queuePlacement, ...params } = item.request.params;
    return { ...item, request: { ...item.request, params } };
  }

  /** Prepare a queued item as one of a turn's user messages. */
  private async toDrainedQueuedUserMessage(
    item: DrainableQueuedItem
  ): Promise<QueuedUserMessageRunParams | null> {
    const req = item.request;
    const resolved = await this.resolveDeferredUserMessageParams(
      req,
      item.kind
    );
    if (!resolved) {
      return null;
    }
    // Mid-turn, a state-only command has already taken effect; its text would
    // only confuse the running turn, so it is stored for the user alone.
    if (resolved.params.skipAgentLoop && !req.params.skipAgentLoop) {
      await this.persistStateOnlyMessage(
        {
          ...req,
          params: {
            ...resolved.params,
            visibility: MessageVisibility.UserOnly,
          },
        },
        resolved.publishSystemMessages
      );
      return null;
    }

    const { queuePlacement, images, imagePaths, files, ...params } =
      resolved.params;
    try {
      return {
        ...params,
        ...(await this.prepareQueuedAttachments({ images, imagePaths, files })),
        requestId: req.id,
        asSent: { text: req.params.text, queuePlacement },
        ...(req.lateToolCatalogWake
          ? { lateToolCatalogWake: req.lateToolCatalogWake }
          : {}),
        ...(item.kind === 'session_event' && { literalText: true }),
        ...((item.kind === 'session_event' ||
          item.kind === 'ask_user_record') && {
          boundSessionId: item.sessionId,
        }),
      };
    } catch (error) {
      this.handBackUnpreparedQueuedMessage(item, error);
      return null;
    }
  }

  /**
   * Compresses a message's images and processes its files the way a turn
   * does, for a message that does not go through `prepareUserTurn`.
   */
  private async prepareQueuedAttachments({
    images,
    imagePaths,
    files,
  }: Pick<
    AcceptedAddUserMessageRequest['params'],
    'images' | 'imagePaths' | 'files'
  >): Promise<{ images: ImageAttachment[]; files?: DocumentSource[] }> {
    const sessionId = this.sessionController.getSessionId();
    const processedFiles = sessionId
      ? await this.sessionController.processFileAttachments(sessionId, files)
      : files;
    const compressedImages = await this.getImagesForLLM({ images, imagePaths });
    return {
      images: await convertBase64ImagesToStoredAttachments(compressedImages),
      files: processedFiles,
    };
  }

  /**
   * A queued message whose attachments cannot be prepared fails alone. Thrown
   * into the drain, it would end the turn that drained it. A synthetic
   * completion's failure settles the delivery that queued it, so the
   * injector's retry owns it; whatever the id's entry holds now (a client's
   * resent copy, or the injector's redelivery after a release) has not
   * failed. A client's message is handed back with the failure as a
   * user-only notice.
   */
  private handBackUnpreparedQueuedMessage(
    item: DrainableQueuedItem,
    error: unknown
  ): void {
    if (item.kind === 'background_completion') {
      this.settleCompletionDelivery(
        item.delivery,
        logUnpreparedAttachments(error)
      );
      return;
    }
    this.handBackUnpreparedMessage(item.request, error);
  }

  private handBackUnpreparedMessage(
    request: AcceptedAddUserMessageRequest,
    error: unknown
  ): void {
    const cause = logUnpreparedAttachments(error);
    this.refuseAdmittedRequest(
      request,
      getI18n().t('errors:agent.queuedMessageAttachmentsFailed', {
        message: cause.message,
      })
    );
  }

  /**
   * Tell the user why a request will not run, then hand it back. The notice
   * names no request: clients read a request-correlated message as that
   * request's prompt confirmed and would drop the prompt being handed back.
   */
  private refuseAdmittedRequest(
    request: AcceptedAddUserMessageRequest,
    notice: string
  ): void {
    persistSystem(
      (action) => getConversationStateManager().updateAction(action),
      notice,
      MessageVisibility.UserOnly
    );
    this.handBackAdmittedRequest(request, notice);
  }

  /**
   * Hand one queued message back to the client unsent; the turn and the rest
   * of the queue keep running. `reason` is why it will not run, when known.
   */
  private handBackQueuedMessage(
    requestId: string,
    text: string,
    reason?: string
  ): void {
    for (const notification of buildQueuedMessageHandBackNotices(
      requestId,
      text,
      reason
    )) {
      agentEventBus.emit(AgentEvent.ProjectNotification, { notification });
    }
  }

  /**
   * Hand an admitted request back, ending its admission with it: a request
   * that never gets a durable outcome would otherwise stay pending forever,
   * so every reload reports it as still running and every resend of its
   * stable id is dropped. Replays of a completed turn hand text back without
   * this, as they hold no admission.
   */
  private handBackAdmittedRequest(
    request: AcceptedAddUserMessageRequest,
    reason?: string
  ): void {
    this.stopPublishListeners(request.id);
    // No client queued an automation's event, so none is handed it back.
    if (request.admission?.kind !== 'session_event') {
      this.handBackQueuedMessage(request.id, request.params.text, reason);
    }
    this.releaseAdmittedTurn(request.params.messageId, request.admission);
  }

  private async resolveDeferredUserMessageParams(
    request: AcceptedAddUserMessageRequest,
    kind: DrainableQueuedItem['kind'] | undefined
  ): Promise<ResolvedUserMessage | null> {
    const { params, id: requestId } = request;
    if (!resolvesDeferredPrompts(params, kind)) {
      return { params };
    }

    const rawText = params.text.trim();
    const notices: DeferredPromptNotice[] = [];
    const controller = new AbortController();
    this.preTurnWait = controller;
    const signal = AbortSignal.any([
      controller.signal,
      this.workerLifecycle.ownerLossSignal,
    ]);
    let result:
      | Awaited<ReturnType<typeof resolveDeferredPromptFromRawText>>
      | undefined;
    try {
      result = await resolveDeferredPromptFromRawText(rawText, {
        signal,
        addEphemeralSystemMessage: (content, options) => {
          notices.push({
            content,
            visibility: options?.visibility ?? MessageVisibility.UserOnly,
          });
        },
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (this.preTurnWait === controller) this.preTurnWait = undefined;
    }
    if (!result || signal.aborted) {
      // A Stop latched for this prompt hands it back as typed before its turn
      // starts. A replaced session or a lost owner leaves no prompt to hand
      // back, so the stale resolution ends here.
      if (this.interruptReason === undefined) signal.throwIfAborted();
      return { params };
    }

    // Confirm the optimistic user row before publishing a state-only command's
    // notices. Inserting a notice before that row forces Ink to replay Static.
    if (
      result.status === 'resolved' &&
      result.result.shouldRunAgent === false
    ) {
      return {
        params: { ...params, skipAgentLoop: true },
        publishSystemMessages: () => persistNotices(notices),
      };
    }

    if (result.status !== 'resolved') {
      persistNotices(notices);
    }
    if (result.status === 'unresolved') {
      this.mirrorPromptAfterUserMessage(request);
      return { params };
    }

    if (result.status === 'failed') {
      this.refuseAdmittedRequest(request, result.message);
      return null;
    }

    if (notices.length > 0) {
      // The notices are written to the current session, so they follow the
      // prompt only while the session that published it is still current.
      this.afterUserMessagePublished(requestId, ({ sessionId }) => {
        if (sessionId === getSessionService().getCurrentSessionId()) {
          persistNotices(notices);
        }
      });
    }
    this.mirrorPromptAfterUserMessage(request);
    return {
      params: {
        ...params,
        ...withUserMessageText(params, result.result.messageText),
      },
    };
  }

  /**
   * Work that must follow the prompt into the transcript and live history,
   * such as resolution notices (e.g. "Skill activated"), which describe it.
   * Resolution runs before the agent loop stores the prompt, so the work
   * waits for its UserMessage: the loop publishes a prompt, submitted or
   * drained from the queue, only once the transcript holds it and it is in
   * live history, and a prompt whose append failed is never published.
   */
  private afterUserMessagePublished(
    requestId: string,
    run: (payload: { sessionId: string }) => void
  ): void {
    const listener = {
      onPublished: (payload: { sessionId: string; requestId?: string }) => {
        if (payload.requestId !== requestId) {
          return;
        }
        listener.stop();
        run(payload);
      },
      stop: () => {
        agentEventBus.off(AgentEvent.UserMessage, listener.onPublished);
        const stops = this.pendingPublishListeners.get(requestId);
        stops?.delete(listener.stop);
        if (stops?.size === 0) {
          this.pendingPublishListeners.delete(requestId);
        }
      },
    };
    let stops = this.pendingPublishListeners.get(requestId);
    if (!stops) {
      stops = new Set();
      this.pendingPublishListeners.set(requestId, stops);
    }
    stops.add(listener.stop);
    agentEventBus.on(AgentEvent.UserMessage, listener.onPublished);
  }

  /**
   * A handed-back request was never published, and a resend under its id is
   * resolved again and registers its own work, so the first attempt's work
   * would otherwise also run when the resend publishes.
   */
  private stopPublishListeners(requestId: string): void {
    for (const stopListening of [
      ...(this.pendingPublishListeners.get(requestId) ?? []),
    ]) {
      stopListening();
    }
  }

  /**
   * Surface sync mirrors a prompt as the person typed it, before skills and
   * commands expand it, and only once the transcript holds it.
   */
  private mirrorPromptAfterUserMessage(
    request: AcceptedAddUserMessageRequest
  ): void {
    const event = toRemoteDelegationUserMessageEvent(request.params);
    if (!event) {
      return;
    }
    this.afterUserMessagePublished(request.id, ({ sessionId }) =>
      mirrorStoredPrompt(sessionId, event)
    );
  }

  /**
   * A resolved message is published within the turn that processes it, so
   * any work still waiting once processing ends belongs to a message that
   * never reached the transcript.
   */
  private discardPendingNotices(): void {
    for (const requestId of [...this.pendingPublishListeners.keys()]) {
      this.stopPublishListeners(requestId);
    }
  }

  private readonly pendingPublishListeners = new Map<string, Set<() => void>>();

  private mcpStatusHandle: McpStatusListenerHandle | null = null;

  private mcpAuthEventCleanup: (() => void) | null = null;

  private mcpToolRefreshCleanup: (() => void) | null = null;

  private mcpToolsUnavailableCleanup: (() => void) | null = null;

  private mcpListenerService: ReturnType<typeof getMcpService> | null = null;

  /** Announces hook setting changes into the session transcript. */
  private readonly hookConfigWatch = new SessionHookConfigWatch(
    () =>
      this.sessionController.getSessionId()
        ? {
            settingsService: getSettingsService(),
            cwd: getAgentWorkingDirectory(),
          }
        : undefined,
    (notice) => {
      persistSystem(
        (action) => getConversationStateManager().updateAction(action),
        notice,
        MessageVisibility.UserOnly
      );
    }
  );

  private connectorToolRefreshCleanup: (() => void) | null = null;

  private oneShotAskUserCleanup: (() => void) | null = null;

  private associatedPermissionCleanup: (() => void) | null = null;

  /** Worker requests with a relay in flight; a widening or resubscription replay of one is not a new prompt. */
  private readonly relayingRequestIds = new Set<string>();

  /**
   * Each load's recovery of its session's background children, until it
   * ends: a child it finds is owed to the session only once it has run.
   */
  private readonly backgroundChildRecoveries = new Set<Promise<void>>();

  private availableModelsCleanup: (() => void) | null = null;

  private availableModelsSettingsService: ReturnType<
    typeof getSettingsService
  > | null = null;

  /** The model list clients were last sent, with the key it was sent under. */
  private sentAvailableModels: {
    models: AvailableModelConfig[];
    key: string;
  } | null = null;

  /**
   * Each session's reactions as its last reaction request that was not
   * refused read them under the transcript lock.
   */
  private readonly recordedMessageReactions = new Map<
    string | null,
    MessageReaction[]
  >();

  private availableModelsCheckSeq = 0;

  private idleOrgSettingsRefreshTimer: ReturnType<typeof setTimeout> | null =
    null;

  /** `performance.now()` when the session last went idle. */
  private idleSinceMs = 0;

  /** `performance.now()` of the last timer-started re-pull since going idle. */
  private lastIdleOrgSettingsRefreshAtMs: number | null = null;

  private orgSettingsRefresh: Promise<void> | null = null;

  private ideInitPromise: Promise<void> | null = null;

  readonly orgPolicyAdmission = new OrgPolicyAdmission(
    this.workerLifecycle.stoppingSignal
  );

  private ideState: IdeContextState = {
    activeFile: null,
    activeFileSelection: null,
    openFiles: [],
    connectionStatus: IdeConnectionStatus.Disconnected,
  };

  constructor(
    private readonly oneShotParams: OneShotJsonRpcExecParams | undefined,
    options: JsonRpcStreamingExecRunnerOptions
  ) {
    this.processHost = options.processHost ?? getAgentProcessHost();
    this.ownsProcess =
      this.processHost.kind === AgentProcessHostKind.OwnedProcess;

    // A process-owned exec starts with a fresh controller. An embedded host
    // shares the TUI process's controller and bootstrap services.
    if (this.ownsProcess) {
      resetSessionController();
    }
    this.sessionController = getSessionController();

    // Create protocol adapter
    this.wire = options.wire ?? new StdioWire();
    this.protocolAdapter = new JsonRpcProtocolAdapter(
      this.sessionController,
      this.wire,
      () => this.getTurnPhase()
    );
    this.protocolAdapter.setQueuedAskUserResponseHandler((response) =>
      this.enqueueQueuedAskUserRecord(response)
    );

    // Read/write subagent prompts are forwarded to their connected parent for
    // approval. Read-only subagents auto-reject every prompt, and subagents
    // under a no-approver root (e.g. ACP) auto-reject rather than forwarding.
    // One-shot mode is another case: there is no peer on stdin at all, so a
    // prompt could never be answered and the turn fails fast instead.
    this.permissionHandler = new PermissionRequestHandler(
      async (
        batch: ToolConfirmationBatch,
        context
      ): Promise<PermissionResponse> => {
        if (this.oneShotParams) {
          return this.failTurnWithoutApprover(
            MissingApproverSource.ToolPermission
          );
        }
        return (
          maybeAutoRejectDelegatedPermission(batch, {
            shouldAutoReject: shouldAutoRejectPermissionRequest,
          }) ?? this.protocolAdapter.requestPermission(batch, context)
        );
      }
    );

    // On a signal-driven exit (SIGINT/SIGTERM), the active turn would end
    // without an `agent_turn_completed` notification on the wire. Ensure one
    // is emitted before exit (AC-597); the coordinator drains stdout after the
    // hooks. Runs after `tool-processes` (priority 5) so the tool child is
    // already killed and the turn can settle, and so the exit's own stop has
    // the session's Script runs before the turn's stop here reaches them: a
    // run the exit stopped stays owed to the session's next host, and one the
    // turn's stop took would wait in this process for a notice instead.
    if (this.ownsProcess) {
      this.processHost.registerShutdownHook(
        'jsonrpc-turn-completion-flush',
        () => this.flushTurnCompletionBeforeExit(),
        {
          priority: SHUTDOWN_HOOK_PRIORITY.Default,
          timeoutMs: TURN_COMPLETION_FLUSH_HOOK_TIMEOUT_MS,
        }
      );
    }
  }

  /** Settles when the active turn does, or once it has had `timeoutMs`. */
  private waitForActiveTurnToSettle(timeoutMs: number): Promise<void> {
    return settleWithin(this.activeTurnSettledPromise, timeoutMs);
  }

  /**
   * Ends the turn an exit finds running: stops it, waits for it to settle,
   * and completes it if it has not. Stopped rather than only awaited: a turn
   * left running takes the result of the tool the exit killed into another
   * model request, and a model request reports its usage only as it ends.
   */
  private async flushTurnCompletionBeforeExit(): Promise<void> {
    const deadline = Date.now() + TURN_COMPLETION_SETTLE_TIMEOUT_MS;
    await this.interruptActiveRequestBefore(deadline);
    await this.waitForActiveTurnToSettle(Math.max(0, deadline - Date.now()));
    // A turn that outlives the settle wait (e.g. a tool that ignores its
    // stop) would otherwise exit without any completion on the wire. The
    // shutdown coordinator drains stdout before process.exit().
    await this.completeOpenTurnOnExit();
  }

  /**
   * Fallback for exit paths that may abandon a still-open turn: the innermost
   * live run's own completion owner completes it as a process exit, which
   * keeps what the turn recorded (the messages it refused get no outcome of
   * their own) and joins racing exit paths and the turn's own end onto one
   * emission.
   */
  private async completeOpenTurnOnExit(): Promise<void> {
    await this.liveRuns.at(-1)?.complete?.(AgentTurnStopReason.Exit);
  }

  /**
   * Every stop of a turn names the queue item it was received for, and does
   * nothing once another item runs: a stop received for one turn never lands
   * on the turn after it. A one-shot exec's main turn runs outside the queue,
   * so its stops name no item; they latch from the run's start, since a stop
   * signal can land before the turn's loop begins, until `getTurnCompletion`
   * records the turn's reason (one stopped in its prompt's admission emits its
   * outcome without it, and no turn runs after it), and the main turn's end
   * clears the latch as an item's end does. The stop latches the cause (a
   * later stop keeps the first cause), then takes the turn's handler and
   * calls it. A turn with no handler yet is stopped when it arms one. Nothing
   * else calls the handler, so a turn's handler gets the cause its completion
   * reads.
   */
  private stopTurn(
    item: QueuedItem | null,
    reason: InterruptReason
  ): Promise<void> | undefined {
    if (item !== this.activeQueueItem) return undefined;
    // A message stored without a turn has no agent loop to end its wait for
    // disk space.
    getSessionService().abortMessageWrites();
    if (
      item ||
      this.isAgentLoopInProgress ||
      (this.oneShotParams && this.lastTurnCompletionReason === undefined)
    ) {
      this.interruptReason ??= reason;
      if (reason === InterruptReason.Shutdown) this.noteProcessStopWait();
    }
    const interruptAgent = this.interruptAgent;
    // Taken before it is called: a handler that throws is not called again.
    this.interruptAgent = null;
    return interruptAgent?.(reason);
  }

  /** Ends the stop latched for the turn that just ended. */
  private endTurnStop(): void {
    this.interruptReason = undefined;
    this.daemonShutdownStoppedTurn = false;
    this.processStopWait = undefined;
  }

  /**
   * Arms a turn's interrupt handler. A stop latched before it was ready, or
   * the worker's exit, stops the turn now.
   */
  private registerInterruptHandler(
    interruptFn: (reason: InterruptReason) => Promise<void>
  ): void {
    this.interruptAgent = interruptFn;
    const reason =
      this.interruptReason ??
      (this.workerLifecycle.isShuttingDown
        ? InterruptReason.Shutdown
        : undefined);
    if (reason === undefined) return;
    void this.stopTurn(this.activeQueueItem, reason)?.catch((error) => {
      logException(error, '[Daemon] JSON-RPC stop on handler arming failed');
    });
  }

  /**
   * A turn starts unstopped, unless a stop latched for its item while the
   * item was being prepared: that stop is the turn's own, and stops it when
   * its handler arms. Kept at turn start, not item start: a delegated exit
   * deferred past items that run no turn still reads its turn's stop.
   */
  private markTurnStart(): void {
    if (this.interruptReason === undefined) {
      this.stopRequestedSinceTurnStart = false;
    }
  }

  private subscribeToAssociatedPermissionRequests(sessionId: string): void {
    this.associatedPermissionCleanup?.();
    const daemonAdapter = getTuiDaemonAdapter();
    this.associatedPermissionCleanup =
      daemonAdapter.subscribeToPermissionRequests(
        sessionId,
        bindAgentRuntimeScope(async (permission: PendingPermission) => {
          if (this.relayingRequestIds.has(permission.requestId)) return;
          this.relayingRequestIds.add(permission.requestId);
          try {
            if (!this.ownsProcess) {
              // Local children already reach the approver via the host daemon.
              // Remote children reach this agent's adapter and need the bridge.
              // Associated parent ownership is not the prompt's origin.
              const machineId =
                permission.machineId ??
                daemonAdapter
                  .getSessionStateManager()
                  .getSessionManager(permission.sessionId)
                  ?.getMachineId();
              if (!machineId || machineId === LOCAL_MACHINE_ID) {
                return;
              }
            }

            // One-shot has no peer on stdin, so relaying a subagent's prompt
            // would park it until shutdown cancelled it - stranding the
            // subagent's tool call after the parent already ended its turn.
            // Fail the turn exactly as the parent's own prompts do. Never
            // approve, even under skip: subagents that inherit skip never
            // prompt, so only a child kept gated on purpose gets here.
            if (this.oneShotParams) {
              const { outcome } = this.failTurnWithoutApprover(
                MissingApproverSource.SubagentToolPermission
              );
              await daemonAdapter.respondToPermission({
                permissionId: permission.requestId,
                sessionId: permission.sessionId,
                selectedOption: outcome,
              });
              return;
            }

            // The subagent's own surface can answer the daemon prompt while
            // this relay is outstanding. Withdraw the relayed copy then, or it
            // lingers in this adapter and a later parent load replays it as a
            // phantom prompt.
            const relayedRequestId = generateUUID();
            const withdrawRelay = new AbortController();
            const controllerEvents = daemonAdapter.getControllerEvents();
            const onPermissionResolved = (
              _machineId: string,
              resolvedRequestId: string
            ) => {
              if (resolvedRequestId === permission.requestId) {
                withdrawRelay.abort();
              }
            };
            controllerEvents.on(
              DroidEvent.PermissionResolved,
              onPermissionResolved
            );
            let response: PermissionResponse;
            try {
              response = await this.protocolAdapter.requestPermission(
                JsonRpcStreamingExecRunner.permissionToBatch(permission),
                {
                  requestId: relayedRequestId,
                  sessionId: permission.sessionId,
                  associatedSessionIds: permission.associatedSessionIds,
                  workerSessionId: permission.workerSessionId,
                  signal: withdrawRelay.signal,
                }
              );
            } catch (error) {
              if (withdrawRelay.signal.aborted) {
                return;
              }
              throw error;
            } finally {
              controllerEvents.off(
                DroidEvent.PermissionResolved,
                onPermissionResolved
              );
            }

            await daemonAdapter.respondToPermission({
              permissionId: permission.requestId,
              sessionId: permission.sessionId,
              selectedOption: response.outcome,
              ...(response.comment !== undefined && {
                comment: response.comment,
              }),
              ...(response.editedSpecContent !== undefined && {
                editedSpecContent: response.editedSpecContent,
              }),
            });
          } catch (error) {
            logWarn('[Daemon] JSON-RPC relayed permission handling failed', {
              requestId: permission.requestId,
              sessionId: permission.sessionId,
              cause: error,
            });
            await daemonAdapter
              .respondToPermission({
                permissionId: permission.requestId,
                sessionId: permission.sessionId,
                selectedOption: ToolConfirmationOutcome.Cancel,
              })
              .catch((cancelError) => {
                logWarn(
                  '[Daemon] JSON-RPC failed to cancel relayed permission',
                  {
                    requestId: permission.requestId,
                    sessionId: permission.sessionId,
                    cause: cancelError,
                  }
                );
              });
          } finally {
            this.relayingRequestIds.delete(permission.requestId);
          }
        })
      );
  }

  private static permissionToBatch(
    permission: PendingPermission
  ): ToolConfirmationBatch {
    return {
      toolUses: permission.toolUses.map((toolUse) => ({
        toolUseId: toolUse.toolUse.id,
        toolName: toolUse.toolUse.name,
        toolInput: toolUse.toolUse.input,
        confirmationType: toolUse.confirmationType,
        details: toolUse.details,
      })) satisfies ToolConfirmationBatch['toolUses'],
      options: permission.options,
    };
  }

  /**
   * Main entry point - starts processing stdin requests
   */
  async run(): Promise<void> {
    logInfo('[Daemon] JSON-RPC starting streaming mode');
    // A paired run is driven by a live client, so it counts as interactive.
    // One-shot takes its prompt from argv and answers to nobody, so it keeps
    // the NonInteractiveCLI mode the exec handler already set; overwriting it
    // would file every eval run under interactive usage.
    const droidMode = this.oneShotParams
      ? DroidMode.NonInteractiveCLI
      : DroidMode.InteractiveCLI;
    getDroidRuntimeService().setDroidMode(droidMode, DroidSubMode.JsonRpc);
    if (this.ownsProcess) {
      CliTelemetryClient.getInstance().setDroidMode(
        droidMode,
        DroidSubMode.JsonRpc
      );
    }

    this.refreshMcpListeners();

    // Refresh protocol tool allowlist after connector tool registration changes
    this.setupConnectorToolRefreshListener();

    // Initialize IDE connection (VSCode/JetBrains MCP)
    if (this.ownsProcess) {
      this.orgPolicyAdmission.whenAdmitted(() => {
        this.ideInitPromise = this.initializeIdeConnection();
      });
    }

    return new Promise<void>((resolve) => {
      this.resolveRun = resolve;
      if (this.oneShotParams) {
        // No wire handlers: there is no JSON-RPC peer whose requests to
        // route. Stdin is still read, by the protocol adapter's subscription.
        this.setupOneShotAskUserGuard();
        void this.runOneShotTurn(this.oneShotParams, resolve);
        return;
      }
      this.setupWireHandlers(resolve);
      Metrics.addToCounter(
        Metric.CLI_JSONRPC_CHILD_READY_LATENCY,
        this.processHost.uptimeMs(),
        getCliRuntimeMetricLabels()
      );
      logInfo('[Daemon] JSON-RPC waiting for requests on stdin...');
    });
  }

  /**
   * Drive one complete turn from CLI arguments instead of stdin, then exit.
   *
   * The synthetic requests go straight to `executeRequest` rather than
   * `routeRequest`: the message queue exists to serialize a live client's
   * traffic, and bypassing it lets this await the turn directly. They are
   * still ordinary protocol requests, so their responses land on stdout
   * exactly as a client-driven run's would.
   */
  private async runOneShotTurn(
    params: OneShotJsonRpcExecParams,
    resolve: () => void
  ): Promise<void> {
    const sessionId = params.sessionId ?? generateUUID();
    const turnId = generateUUID();
    const deliveredMessageIds = new Set<string>();
    // Created before the main turn, so a signal at any point of the run
    // settles what is owed as interrupted.
    const owedWork = createOwedWorkSettlement({
      sources: createOwedWorkSources({
        sessionId,
        deliveredMessageIds,
        isFusionContext: () => isFusionContextSession(getSessionService()),
      }),
      processHost: this.processHost,
    });
    let completionTurns:
      | ReturnType<JsonRpcStreamingExecRunner['hostOneShotCompletionTurns']>
      | undefined;
    // There is no peer to send interrupt_session, so a stop signal is the
    // run's stop: it stops the turn that is running, or the main turn as
    // soon as it can be stopped. The completions are refused first: the
    // queue could otherwise start the next one as the stopped turn ends.
    const stopListening = onStopSignal((reason) => {
      completionTurns?.teardown();
      void this.stopTurn(this.activeQueueItem, reason)?.catch((error) => {
        logException(error, '[Daemon] JSON-RPC stop on a signal failed');
      });
    });

    try {
      const { hostId } = await initializeCliHostIdentity();

      const initialized = await this.executeRequest(
        {
          ...this.oneShotEnvelope(),
          id: generateUUID(),
          method: DroidServerMethod.INITIALIZE_SESSION,
          params: {
            sessionId,
            machineId: hostId,
            cwd: params.cwd ?? getAgentWorkingDirectory(),
            ...(params.title !== undefined && { title: params.title }),
            ...(params.structuredOutputFormat !== undefined && {
              structuredOutputFormat: params.structuredOutputFormat,
            }),
            ...(params.modelId !== undefined && { modelId: params.modelId }),
            ...(params.reasoningEffort !== undefined && {
              reasoningEffort: params.reasoningEffort,
            }),
            ...(params.autonomyLevel !== undefined && {
              autonomyLevel: params.autonomyLevel,
            }),
            ...(params.interactionMode !== undefined && {
              interactionMode: params.interactionMode,
            }),
            ...(params.specModeModelId !== undefined && {
              specModeModelId: params.specModeModelId,
            }),
            ...(params.specModeReasoningEffort !== undefined && {
              specModeReasoningEffort: params.specModeReasoningEffort,
            }),
            ...(params.tags !== undefined && { tags: params.tags }),
            ...(params.additionalToolIds !== undefined && {
              additionalToolIds: params.additionalToolIds,
            }),
            ...(params.disabledToolIds !== undefined && {
              disabledToolIds: params.disabledToolIds,
            }),
            ...(params.restrictToolIds !== undefined && {
              restrictToolIds: params.restrictToolIds,
            }),
            ...(params.skipPermissionsUnsafe !== undefined && {
              skipPermissionsUnsafe: params.skipPermissionsUnsafe,
            }),
            ...(params.disableBuiltinSkills !== undefined && {
              disableBuiltinSkills: params.disableBuiltinSkills,
            }),
            ...(params.toolExecutionMode !== undefined && {
              toolExecutionMode: params.toolExecutionMode,
            }),
            ...(params.allowSubagentsInScripts !== undefined && {
              allowSubagentsInScripts: params.allowSubagentsInScripts,
            }),
            ...(params.fusion !== undefined && { fusion: params.fusion }),
          },
        },
        getClientRequestAttribution(),
        null
      );

      // A failed initialize_session already emitted its error response. Sending
      // the prompt anyway would only produce a second, more confusing error
      // against a session that was never created.
      if (!initialized) {
        this.lastTurnCompletionReason = AgentTurnCompletionReason.Error;
        logWarn(
          '[Daemon] JSON-RPC one-shot initialization failed; skipping prompt',
          {
            sessionId,
          }
        );
      } else {
        completionTurns = this.hostOneShotCompletionTurns(
          sessionId,
          deliveredMessageIds
        );
        try {
          await this.executeRequest(
            {
              ...this.oneShotEnvelope(),
              id: generateUUID(),
              method: DroidServerMethod.ADD_USER_MESSAGE,
              params: {
                messageId: turnId,
                text: params.prompt,
              },
            },
            getClientRequestAttribution(),
            sessionId
          );
        } finally {
          this.endTurnStop();
        }
      }
    } catch (error) {
      // executeRequest already emitted a JSON-RPC error response and a
      // terminal notification for the turn; this only guards the exit path.
      logException(error, '[Daemon] JSON-RPC one-shot turn failed');
      this.lastTurnCompletionReason ??= AgentTurnCompletionReason.Error;
    }

    // Read before the wait: the exit code reports the argv prompt's own
    // turn, and injected completion turns must not mask its failure.
    const mainTurnReason = this.lastTurnCompletionReason;
    let exitCode: number;
    // The host stays registered from teardown through shutdown so a producer
    // retrying a torn-down delivery is refused here instead of falling
    // through to the daemon client.
    try {
      if (completionTurns) {
        try {
          exitCode = await waitForOwedWorkAfterMainTurn({
            host: {
              sessionId,
              turns: completionTurns.turns,
              isAgentLoopInProgress: () => this.isAgentLoopInProgress,
            },
            mainTurnReason,
            settlement: owedWork,
          });
        } finally {
          completionTurns.teardown();
        }
      } else {
        // The session never started, so nothing can be owed.
        owedWork.dispose();
        exitCode =
          owedWork.interruptedExitCode ?? getMainTurnExitCode(mainTurnReason);
      }

      logInfo('[Daemon] JSON-RPC one-shot run complete', {
        sessionId,
        reason: this.lastTurnCompletionReason,
        exitCode,
      });

      // Publish the selected outcome before shutdown closes child transports.
      // On Windows, a drained Task process can report EPIPE while its pipe is
      // being retired; the exec entrypoint preserves an already-selected
      // success instead of promoting that late disconnect to a crash.
      this.processHost.publishExitCode(exitCode);
      await this.shutdown();
    } finally {
      completionTurns?.release();
      stopListening();
    }
    resolve();
    await this.processHost.exit(exitCode);
  }

  private oneShotEnvelope(): {
    type: 'request';
    jsonrpc: typeof JSONRPC_VERSION;
    factoryApiVersion: typeof LEGACY_FACTORY_API_VERSION;
    factoryProtocolVersion: typeof FACTORY_PROTOCOL_VERSION;
  } {
    return {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
    };
  }

  /**
   * Hold-open support for one-shot runs: background completions owed to this
   * session must run as turns in this process before it exits.
   *
   * Deliveries go through the same owner as in paired mode
   * (`admitBackgroundCompletionTurn`): a live main turn drains a queued
   * completion mid-loop, an idle queue runs it as its own turn, and each
   * delivery settles once its durable outcome is persisted, with no deadline.
   * This adapter adds only what an exiting process needs on top:
   *
   * - Queue kicks wait until the exec wait first looks at the queue, after
   *   the main turn completed: kicking while the main prompt is still between
   *   `initialize_session` and its `beginAgentLoop` would let
   *   `processRequestQueue` start a second concurrent agent loop.
   * - The exit drain reads each delivery's outcome under one bound measured
   *   from that read: no turn progress for the inactivity window. A turn
   *   that keeps working is not cut. When it fires, the owner abandons that
   *   delivery, refuses its retries, and reports the bound that gave up.
   * - Teardown refuses every delivery, and the registration outlives
   *   `shutdown()` (which unregisters the paired registration), so a
   *   producer's retry is refused here instead of reaching the daemon client,
   *   which would load a second host for the same session.
   */
  private hostOneShotCompletionTurns(
    sessionId: string,
    deliveredMessageIds: Set<string>
  ): {
    turns: OwedWorkTurnQueue;
    teardown: () => void;
    release: () => void;
  } {
    const pendingOutcomes: CompletionDelivery[] = [];
    const arrivals = createTurnArrivalSignal();
    let isServing = false;
    this.completionQueueKicksDeferred = true;

    // Progress is model output or tool activity while one of this session's
    // turns runs. Times are monotonic so a wall-clock correction cannot
    // stretch or cut either bound. A non-detached heartbeat counts only while
    // one of the turn's calls is in flight: nested Script commands heartbeat
    // under their own ids (`<uuid>-1`), which never appear as calls, and a
    // background Script run's commands keep heartbeating after its call
    // returned.
    let lastProgressAtMs = performance.now();
    const toolCallsInFlight = new Set<string>();
    const noteProgress = (event: { sessionId: string }): boolean => {
      if (event.sessionId !== sessionId || !this.isAgentLoopInProgress) {
        return false;
      }
      lastProgressAtMs = performance.now();
      return true;
    };
    const stopObservingProgress = subscribeToMultipleAgentEvents({
      [AgentEvent.AssistantTextDelta]: noteProgress,
      [AgentEvent.ThinkingTextDelta]: noteProgress,
      [AgentEvent.ToolCallProgress]: noteProgress,
      [AgentEvent.ToolStreamingUpdate]: noteProgress,
      [AgentEvent.ToolCallStart]: (event) => {
        if (noteProgress(event)) toolCallsInFlight.add(event.id);
      },
      [AgentEvent.ToolResult]: (event) => {
        toolCallsInFlight.delete(event.toolUseId);
        noteProgress(event);
      },
      [AgentEvent.ToolExecutionHeartbeat]: (event) => {
        if (!event.detached && toolCallsInFlight.size > 0) {
          noteProgress(event);
        }
      },
    });

    // The bound starts when the exit drain reads the outcome, so time a
    // completion spent coalesced into the main turn never counts. It stops a
    // turn that stalled, or a delivery whose turn never ran.
    const outcomeWithinBounds = (
      delivery: CompletionDelivery
    ): Promise<OwedWorkTurnResult> =>
      new Promise<OwedWorkTurnResult>((resolveOutcome) => {
        const readAtMs = performance.now();
        const inactivityMs = getOneShotCompletionOutcomeTimeoutMs();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const check = (): void => {
          const nowMs = performance.now();
          const idleSinceMs = Math.max(readAtMs, lastProgressAtMs);
          const idleRemainingMs = idleSinceMs + inactivityMs - nowMs;
          if (idleRemainingMs > 0) {
            // setTimeout fires at once past 2^31-1 ms; check() re-arms.
            timer = setTimeout(check, Math.min(idleRemainingMs, 2 ** 31 - 1));
            timer.unref?.();
            return;
          }
          const gaveUp = OwedCompletionDrainAbandonReason.CompletionTurnStalled;
          logWarn(
            '[Daemon] One-shot exec stopped waiting for a background completion turn',
            {
              sessionId,
              reason: gaveUp,
              durationMs: nowMs - readAtMs,
              isActive: this.isAgentLoopInProgress,
            }
          );
          this.abandonCompletionDelivery(
            delivery,
            new MetaError(
              'One-shot exec stopped waiting for its background completion turn'
            )
          );
          resolveOutcome({ persisted: false, gaveUp });
        };
        check();
        void delivery.promise
          .then(
            () => resolveOutcome({ persisted: true }),
            () => resolveOutcome({ persisted: false })
          )
          .finally(() => clearTimeout(timer));
      });

    const release = registerLocalSessionTurnHost(sessionId, {
      deliverTurn: bindAgentRuntimeScope((turn) => {
        const { promise, created } = this.admitBackgroundCompletionTurn(
          sessionId,
          turn
        );
        if (created) {
          void created.promise.then(
            () => deliveredMessageIds.add(created.messageId),
            () => undefined
          );
          pendingOutcomes.push(created);
          arrivals.notify();
        }
        return promise;
      }),
      cancelTurn: (messageId) => {
        const withdrawn = this.cancelBackgroundCompletionTurn(messageId);
        if (withdrawn) arrivals.notify();
        return withdrawn;
      },
    });

    const startServing = (): void => {
      if (isServing) return;
      isServing = true;
      this.completionQueueKicksDeferred = false;
      this.turnFailureSinceLastCheck = undefined;
      if (this.messageQueue.length > 0 && !this.isProcessing) {
        void this.processRequestQueue();
      }
    };

    return {
      turns: {
        hasPendingTurn: () => {
          startServing();
          return pendingOutcomes.length > 0;
        },
        waitForPendingTurn: (timeoutMs) =>
          pendingOutcomes.length > 0
            ? Promise.resolve()
            : arrivals.wait(timeoutMs),
        runNextPendingTurn: async () => {
          const next = pendingOutcomes.shift();
          const outcome = next
            ? await outcomeWithinBounds(next)
            : { persisted: true };
          // Turns run in delivery order and coalesced deliveries share one
          // turn, so a failure is attributed to the first outcome read after
          // it.
          const failureReason = this.turnFailureSinceLastCheck;
          this.turnFailureSinceLastCheck = undefined;
          return failureReason === undefined
            ? outcome
            : { ...outcome, failureReason };
        },
      },
      teardown: () => {
        this.refuseCompletionDeliveries(
          new MetaError(
            'One-shot exec tore down before its background completion turn ran'
          )
        );
        takeLateToolCatalogWake(sessionId);
        arrivals.notify();
      },
      release: () => {
        stopObservingProgress();
        release();
      },
    };
  }

  /**
   * Register this runner as the session's in-process turn host for
   * background Task completion delivery. Without a registered host,
   * `deliverSessionTurn` falls back to the daemon client, which loads a
   * second host for the same live session; that host's load-time
   * pending-tool resume can persist a durable outcome for a turn that is
   * still running here, and this process then skips the turn's
   * `agent_turn_completed` notification as an already-persisted duplicate.
   */
  private registerSessionTurnHost(sessionId: string): void {
    if (this.sessionTurnHostRegistration?.sessionId === sessionId) {
      return;
    }
    this.unregisterSessionTurnHost();
    this.sessionTurnHostRegistration = {
      sessionId,
      unregister: registerLocalSessionTurnHost(sessionId, {
        deliverTurn: (turn) =>
          this.admitBackgroundCompletionTurn(sessionId, turn).promise,
        cancelTurn: (messageId) =>
          this.cancelBackgroundCompletionTurn(messageId),
        hasQueuedSteering: () => this.hasQueuedSteering(sessionId),
      }),
    };
  }

  private unregisterSessionTurnHost(): void {
    const registration = this.sessionTurnHostRegistration;
    this.sessionTurnHostRegistration = null;
    registration?.unregister();
    this.workstreamWake?.gate.dispose();
    this.workstreamWake = undefined;
    // Without a host, a wake that settles now would be enqueued through the
    // daemon and dropped at its turn start in whichever worker loads next.
    if (registration) takeLateToolCatalogWake(registration.sessionId);
    // This process no longer hosts the session; reject so the injector's
    // retry lands on the daemon path and the next live host instead.
    this.rejectPendingCompletionDeliveries(new SessionTurnHostReleasedError());
  }

  /**
   * Settle one in-flight completion delivery and remove its queued synthetic
   * message. A settled delivery must never leave a runnable copy behind: it
   * would execute against whatever session is loaded next, or duplicate the
   * completion when the injector re-delivers. Only the id's current delivery
   * owns the queued copy, so settling a delivery that was already withdrawn
   * or settled never touches a redelivered replacement.
   */
  private settleCompletionDelivery(
    delivery: CompletionDelivery,
    error?: Error
  ): void {
    if (this.pendingCompletionDeliveries.get(delivery.messageId) === delivery) {
      this.pendingCompletionDeliveries.delete(delivery.messageId);
      const queued = this.takeQueuedItem(
        (item) =>
          item.kind === 'background_completion' && item.delivery === delivery
      );
      if (queued) this.settleTurnlessWorkingState();
    }
    delivery.settle(error);
  }

  private cancelBackgroundCompletionTurn(messageId: string): boolean {
    const queued = this.takeQueuedItem(
      (item) =>
        item.kind === 'background_completion' &&
        item.request.params.messageId === messageId
    );
    if (!queued) return false;
    this.settleTurnlessWorkingState();
    const delivery = this.pendingCompletionDeliveries.get(messageId);
    if (delivery) this.settleCompletionDelivery(delivery);
    return true;
  }

  /**
   * One duplicate check for both deliverers of a stable turn ID: a client's
   * add_user_message and this process's background completion injector.
   * Both recover the same owed completion after a reload under one ID.
   */
  private classifyStableTurn(
    sessionId: string | null,
    turnId: string
  ): StableTurnAdmission {
    if (
      sessionId !== null &&
      this.completedStableTurnIds.has(stableTurnKey(sessionId, turnId))
    ) {
      return StableTurnAdmission.Completed;
    }
    if (this.pendingCompletionDeliveries.has(turnId)) {
      return StableTurnAdmission.PendingLocal;
    }
    const admitted = this.admittedTurnRequests.get(turnId);
    if (admitted && holdsIdIn(admitted, sessionId)) {
      return StableTurnAdmission.Admitted;
    }
    return StableTurnAdmission.Unknown;
  }

  /** An owed background completion as a queued end-of-turn user message. */
  private buildBackgroundCompletionQueueItem(
    turn: SessionTurnMessage,
    delivery: CompletionDelivery
  ): BackgroundCompletionItem {
    return {
      kind: 'background_completion',
      delivery,
      requestAttribution: turn.requestAttribution,
      request: {
        ...this.oneShotEnvelope(),
        id: turn.messageId,
        method: DroidServerMethod.ADD_USER_MESSAGE,
        params: acceptedUserMessageParams({
          messageId: turn.messageId,
          text: turn.text,
          ...(turn.content?.length
            ? { content: turn.content }
            : turn.images?.length
              ? { images: convertAttachmentsToBase64Images(turn.images) }
              : {}),
          role: turn.role,
          visibility: turn.visibility,
          queuePlacement: QueuePlacement.EndOfTurn,
        }),
        ...(turn.lateToolCatalogWake
          ? { lateToolCatalogWake: turn.lateToolCatalogWake }
          : {}),
      },
    };
  }

  private rejectPendingCompletionDeliveries(error: Error): void {
    for (const delivery of [...this.pendingCompletionDeliveries.values()]) {
      this.settleCompletionDelivery(delivery, error);
    }
  }

  /**
   * Give up on one still-pending delivery while this process keeps hosting
   * the session, and refuse that id's retries: a retry would queue a second
   * copy of a notice that may already sit in a running turn.
   */
  private abandonCompletionDelivery(
    delivery: CompletionDelivery,
    error: Error
  ): void {
    if (this.pendingCompletionDeliveries.get(delivery.messageId) !== delivery) {
      return;
    }
    this.refusedCompletionDeliveries.set(delivery.messageId, error);
    this.settleCompletionDelivery(delivery, error);
  }

  /**
   * Stop running completion turns while this process still hosts the
   * session: reject every pending delivery and refuse later ones.
   */
  private refuseCompletionDeliveries(error: Error): void {
    this.completionDeliveryRefusal = error;
    this.rejectPendingCompletionDeliveries(error);
  }

  /**
   * Run one owed background completion as an ordinary queued message: a live
   * agent loop coalesces it into the running turn (its durable outcome rides
   * the turn's coalesced-id outcomes), while an idle queue runs it as its own
   * turn. The promise settles once the completion turn's outcome is
   * persisted. `created` is set only when this call started a new delivery,
   * so a one-shot exec can hold its exit for exactly the deliveries it
   * admitted.
   */
  private admitBackgroundCompletionTurn(
    sessionId: string,
    turn: SessionTurnMessage
  ): { promise: Promise<void>; created?: CompletionDelivery } {
    const admission = this.classifyStableTurn(sessionId, turn.messageId);
    if (admission === StableTurnAdmission.Completed) {
      return { promise: Promise.resolve() };
    }
    const refusal =
      this.completionDeliveryRefusal ??
      this.refusedCompletionDeliveries.get(turn.messageId);
    if (refusal) {
      return { promise: Promise.reject(refusal) };
    }
    const existing = this.pendingCompletionDeliveries.get(turn.messageId);
    if (existing) {
      return { promise: existing.promise };
    }
    const waiterOnly = admission === StableTurnAdmission.Admitted;

    let settle: (error?: Error) => void = () => undefined;
    const promise = new Promise<void>((resolve, reject) => {
      settle = (error) => (error ? reject(error) : resolve());
    });
    const delivery: CompletionDelivery = {
      messageId: turn.messageId,
      promise,
      settle,
      waiterOnly,
      // Only this process's producers deliver here, so the id they built
      // decides. The owner is the session current now, as for a forwarded
      // copy: after an in-place spec handoff the host still carries the name
      // of the session it was registered for.
      owedTo: isBackgroundCompletionTurnMessageId(turn.messageId)
        ? (this.sessionController.getSessionId() ?? sessionId)
        : undefined,
    };
    this.pendingCompletionDeliveries.set(turn.messageId, delivery);

    if (waiterOnly) {
      logInfo('[Daemon] JSON-RPC background completion already admitted', {
        sessionId,
        messageId: turn.messageId,
      });
    } else {
      // This host withdraws only copies still in its queue, so a withdrawal
      // marker left for this id names no copy an agent loop holds. Left in
      // place, it would make the loop drop this fresh copy, and the delivery
      // would wait forever for a turn that never runs.
      consumeCancelledSessionTurnDelivery({
        sessionId,
        messageId: turn.messageId,
      });
      this.messageQueue.push(
        this.buildBackgroundCompletionQueueItem(turn, delivery)
      );
      if (!this.isProcessing && !this.completionQueueKicksDeferred) {
        void this.processRequestQueue();
      } else {
        // A one-shot run defers the queue's start, which reconciles every
        // other admission.
        this.protocolAdapter.reconcile();
      }
    }

    void (async () => {
      // Settle at turn boundaries: a coalesced delivery's outcome is
      // persisted by emitAgentTurnCompletedNotification before
      // finishAgentLoop resolves the settled promise, so one durable check
      // per boundary suffices; the short sleep only bridges idle gaps
      // between queue push and turn start. No deadline: every teardown path
      // settles the delivery through settleCompletionDelivery instead. A read
      // that outlives this delivery's withdrawal settles only this delivery,
      // never the id's redelivered replacement.
      while (
        this.pendingCompletionDeliveries.get(turn.messageId) === delivery
      ) {
        try {
          if (
            await getSessionService().hasAgentTurnOutcome({
              sessionId,
              turnId: turn.messageId,
            })
          ) {
            this.settleCompletionDelivery(delivery);
            return;
          }
        } catch (error) {
          this.settleCompletionDelivery(
            delivery,
            error instanceof Error
              ? error
              : new MetaError('Background completion outcome check failed')
          );
          return;
        }
        const turnSettled = this.activeTurnSettledPromise;
        if (turnSettled) {
          await turnSettled;
        } else {
          await new Promise<void>((resolveSleep) => {
            const timer = setTimeout(
              resolveSleep,
              ONE_SHOT_COMPLETION_OUTCOME_POLL_INTERVAL_MS
            );
            timer.unref?.();
          });
        }
      }
    })();

    return { promise, created: delivery };
  }

  /**
   * Graceful cleanup
   */
  async stop(): Promise<void> {
    getMissionMachineRemovalEnforcer().dispose();
    this.hookConfigWatch.close();
    this.recordSessionClosePendingQueuedAskUserSets();
    if (this.ownsProcess) {
      abortActiveModelInit();
      getSessionService().closeResponsesWsSession();
    }

    this.cleanupMcpListeners();

    if (this.connectorToolRefreshCleanup) {
      this.connectorToolRefreshCleanup();
      this.connectorToolRefreshCleanup = null;
    }

    if (this.oneShotAskUserCleanup) {
      this.oneShotAskUserCleanup();
      this.oneShotAskUserCleanup = null;
    }

    if (this.associatedPermissionCleanup) {
      this.associatedPermissionCleanup();
      this.associatedPermissionCleanup = null;
    }

    this.availableModelsCleanup?.();
    this.availableModelsCleanup = null;
    this.availableModelsSettingsService = null;
    this.cancelIdleOrgSettingsRefresh();

    this.unregisterSessionTurnHost();

    // Idle prefixes are process-global, so an embedded host that outlives
    // this runner would otherwise keep their timers and prepared prefixes.
    const sessionId = this.sessionController.getSessionId();
    if (sessionId) {
      releaseIdlePromptCachePrefix(sessionId);
    }

    this.protocolAdapter.rejectAllPendingPermissions();
    this.protocolAdapter.rejectAllPendingAskUserRequests();
    this.protocolAdapter.rejectAllPendingPickOptionsRequests();
    this.protocolAdapter.dispose();
    this.wireLineUnsubscribe?.();
    this.wireLineUnsubscribe = undefined;
    this.wireCloseUnsubscribe?.();
    this.wireCloseUnsubscribe = undefined;
    this.wire.dispose();

    const parentSessionId = this.sessionController.getSessionId();
    // The snapshot store is process-wide, so an embedded host would otherwise
    // keep this session's system prompt, tools, and history alive in the
    // daemon until a later turn's TTL sweep. Close responds before stop()
    // runs, so a host reopened on this session id may already own the entry.
    if (parentSessionId) {
      clearChatPrefixSnapshotCapturedBy(parentSessionId, this.processHost);
    }
    if (this.oneShotParams && parentSessionId) {
      const daemonAdapter = getTuiDaemonAdapter();
      await Promise.all(
        getUnfinishedTaskInvocationsForParent(parentSessionId).map(
          async ({ childSessionId }) => {
            await daemonAdapter.closeSession(childSessionId).catch((error) => {
              logWarn(
                '[Daemon] JSON-RPC failed to close child session on one-shot shutdown',
                {
                  sessionId: childSessionId,
                  baseSessionId: parentSessionId,
                  cause: error,
                }
              );
            });
          }
        )
      );
    }

    if (this.ownsProcess) {
      // Kill all tracked Execute tool processes (vitest, pnpm, etc.)
      logInfo('[Daemon] JSON-RPC stop() called - killing tracked processes', {
        sessionId: this.sessionController.getSessionId() ?? undefined,
        type: getDecompSessionTypeFromTags(
          getSessionService().getCurrentSessionTags()
        ),
        count: processTracker.getTrackedToolCount(),
      });
      await processTracker.killForExit(ProcessCleanupTrigger.SessionClose);

      // Release terminal-service children too. processTracker only tracks the
      // Execute wrappers; foreground terminal subprocesses (detached process
      // groups owned by LocalTerminalService) are freed via releaseAll(),
      // matching the shutdownCoordinator's tool-processes teardown hook.
      await getTerminalService()
        .releaseAll()
        .catch((error) => {
          logWarn(
            '[Daemon] JSON-RPC failed to release terminal services on shutdown',
            {
              error: error instanceof Error ? error.message : String(error),
            }
          );
        });

      // Normal one-shot completion calls stop() directly rather than running
      // the ShutdownCoordinator, whose adapter hook normally owns teardown.
      await getTuiDaemonAdapter().close();

      // Wait for IDE init to settle before tearing down, so a late connect
      // doesn't outlive the cleanup call.
      if (this.ideInitPromise) {
        await this.ideInitPromise.catch(() => {});
      }
      await IdeContextManager.getInstance().cleanup();

      // Clean up MCP servers (closes Playwright browser, etc.)
      await getMcpService().cleanup();

      // Shut down sandbox service (stops SRT proxies)
      await getSandboxService().shutdown();
    }

    // RPC handlers can call stop() directly, without a wire-close event.
    // A delegated turn calls stop() from inside the active request. Defer run
    // settlement by one event-loop turn in that case so processRequestQueue's
    // finally block can clear its request and reconciliation state before an
    // embedded host disposes the runtime scope.
    const resolveRun = this.resolveRun;
    this.resolveRun = undefined;
    if (resolveRun) {
      if (
        this.isProcessing ||
        this.workerLifecycle.getActiveRequest() !== undefined
      ) {
        setImmediate(resolveRun);
      } else {
        resolveRun();
      }
    }
  }

  private setupMcpStatusListeners(): void {
    const mcpService = getMcpService();
    this.mcpStatusHandle = setupMcpStatusListeners((notification) => {
      agentEventBus.emit(AgentEvent.McpStatusChanged, { notification });
    }, mcpService);
  }

  private cleanupMcpListeners(): void {
    this.mcpStatusHandle?.cleanup();
    this.mcpStatusHandle = null;
    this.mcpAuthEventCleanup?.();
    this.mcpAuthEventCleanup = null;
    this.mcpToolRefreshCleanup?.();
    this.mcpToolRefreshCleanup = null;
    this.mcpToolsUnavailableCleanup?.();
    this.mcpToolsUnavailableCleanup = null;
    this.mcpListenerService = null;
  }

  private refreshMcpListeners(): void {
    const mcpService = getMcpService();
    if (this.mcpListenerService === mcpService) {
      return;
    }
    this.cleanupMcpListeners();
    this.mcpListenerService = mcpService;
    this.setupMcpStatusListeners();
    this.setupMcpAuthListeners();
    this.setupMcpToolRefreshListener();
    this.setupMcpToolsUnavailableListener();
  }

  /**
   * The model list reaches clients only in the init/load response, so a
   * custom model added, edited, or removed later (settings file edit, org
   * re-pull), or a policy mark that changed, would leave an open session's
   * picker stale until a reload.
   * Records what the client received and pushes a replacement on change.
   */
  private watchAvailableModels(sentModels?: AvailableModelConfig[]): void {
    if (sentModels) {
      this.sentAvailableModels = {
        models: sentModels,
        key: getAvailableModelsKey(sentModels),
      };
    }
    const settingsService = getSettingsService();
    if (this.availableModelsSettingsService !== settingsService) {
      this.availableModelsCleanup?.();
      this.availableModelsSettingsService = settingsService;
      this.availableModelsCleanup =
        settingsService.subscribeToEffectiveSettings(
          bindAgentRuntimeScope(() => {
            void this.pushAvailableModelsIfChanged();
          })
        );
    }
    // Settings can change between building the init/load response and this
    // call (the startup org load commits after serving the disk snapshot),
    // and a replacement service carries its scope's models without a change
    // event. This check also supersedes any check started before the
    // response, which would compare older models against the new key.
    void this.pushAvailableModelsIfChanged();
  }

  /**
   * A session otherwise re-pulls org settings only on demand (an unknown
   * custom model, a model-policy denial), so an admin's model or policy edit
   * would not reach an open session until then. The session re-pulls a stale
   * snapshot when it goes idle (session start, turn end), once more a cache
   * TTL later, and then every IDLE_ORG_SETTINGS_REFRESH_INTERVAL_MS, so the
   * change commits between turns (pushing a picker update) and the next turn
   * starts on it without a managed-settings round trip. Within the TTL, or
   * when another process's matching load confirms the snapshot, the re-pull
   * makes no request.
   *
   * One timer ticks every cache TTL for the session's life and only checks
   * whether a re-pull is due, so going idle needs no timer of its own.
   */
  private scheduleIdleOrgSettingsRefresh(): void {
    this.cancelIdleOrgSettingsRefresh();
    if (this.workerLifecycle.isShuttingDown) return;
    this.refreshOrgSettingsOnGoingIdle();
    const arm = (): void => {
      if (this.workerLifecycle.isShuttingDown) return;
      const timer = setTimeout(
        bindAgentRuntimeScope(() => {
          this.refreshOrgSettingsIfIdleRefreshDue();
          arm();
        }),
        ORG_SETTINGS_SHARED_CACHE_TTL_MS
      );
      timer.unref?.();
      this.idleOrgSettingsRefreshTimer = timer;
    };
    arm();
  }

  private refreshOrgSettingsOnGoingIdle(): void {
    if (!this.isIdleForOrgSettingsRefresh()) return;
    this.idleSinceMs = performance.now();
    this.lastIdleOrgSettingsRefreshAtMs = null;
    this.startOrgSettingsRefresh();
  }

  private refreshOrgSettingsIfIdleRefreshDue(): void {
    if (!this.isIdleForOrgSettingsRefresh()) return;
    const now = performance.now();
    const due =
      this.lastIdleOrgSettingsRefreshAtMs === null
        ? now - this.idleSinceMs >= ORG_SETTINGS_SHARED_CACHE_TTL_MS
        : now - this.lastIdleOrgSettingsRefreshAtMs >=
          IDLE_ORG_SETTINGS_REFRESH_INTERVAL_MS;
    if (!due) return;
    this.lastIdleOrgSettingsRefreshAtMs = now;
    this.startOrgSettingsRefresh();
  }

  /**
   * Starting a re-pull mid-turn could switch the model between two requests
   * of one tool loop, so a tick that lands during a turn is skipped and the
   * turn's end starts it instead.
   */
  private isIdleForOrgSettingsRefresh(): boolean {
    return (
      !this.workerLifecycle.isShuttingDown &&
      !this.isProcessing &&
      !this.isAgentLoopInProgress &&
      !this.activeCompaction
    );
  }

  private cancelIdleOrgSettingsRefresh(): void {
    if (this.idleOrgSettingsRefreshTimer === null) return;
    clearTimeout(this.idleOrgSettingsRefreshTimer);
    this.idleOrgSettingsRefreshTimer = null;
  }

  private startOrgSettingsRefresh(): void {
    if (this.orgSettingsRefresh) return;
    const refresh = getSettingsService()
      .getManager()
      .ensureFreshOrgSettings()
      .catch((error: unknown) => {
        logWarn('[Daemon] Idle org settings re-pull failed', { cause: error });
      })
      .finally(() => {
        if (this.orgSettingsRefresh === refresh) this.orgSettingsRefresh = null;
      });
    this.orgSettingsRefresh = refresh;
  }

  /**
   * An idle re-pull still in flight when a turn arrives finishes before the
   * org-policy join, which waits for a new commit to propagate and then
   * revalidates the session's model, so the change lands before the turn
   * rather than inside it. The turn waits only briefly and starts no re-pull
   * of its own; a slow endpoint leaves the turn on the current snapshot.
   */
  private async joinOrgPolicyBeforeTurn(
    turnId: string | undefined
  ): Promise<PreTurnStepOutcome> {
    const refresh = this.orgSettingsRefresh;
    if (refresh) {
      try {
        await withTimeout(refresh, TURN_ORG_SETTINGS_REFRESH_JOIN_WAIT_MS);
      } catch (error) {
        logWarn(
          '[Daemon] Idle org settings re-pull outlasted the pre-turn wait; starting on the current snapshot',
          { cause: error, timeout: TURN_ORG_SETTINGS_REFRESH_JOIN_WAIT_MS }
        );
      }
    }
    return getSessionService().joinOrgPolicyBeforeTurn(turnId);
  }

  private async pushAvailableModelsIfChanged(): Promise<void> {
    const settingsService = this.availableModelsSettingsService;
    if (!settingsService || this.sentAvailableModels === null) return;
    const seq = ++this.availableModelsCheckSeq;
    try {
      const models = await getAvailableModelsForResponse(
        settingsService.getCustomModels()
      );
      // A newer settings change, or an init/load response, superseded this one.
      if (seq !== this.availableModelsCheckSeq) return;
      const key = getAvailableModelsKey(models);
      if (key === this.sentAvailableModels?.key) return;
      this.sentAvailableModels = { models, key };
      this.protocolAdapter.emitAvailableModelsUpdated(models);
    } catch (error) {
      logWarn('[Daemon] Failed to push updated available models', {
        cause: error,
      });
    }
  }

  private setupMcpAuthListeners(): void {
    const mcpService = getMcpService();

    const handleAuthRequired = (info: McpAuthRequiredInfo) => {
      agentEventBus.emit(AgentEvent.McpAuthRequired, {
        notification: {
          type: SessionNotificationType.MCP_AUTH_REQUIRED,
          serverName: info.serverName,
          authUrl: info.authUrl,
          message: info.message,
          state: info.state,
        },
      });
    };

    const handleAuthCompleted = (info: McpAuthCompletedInfo) => {
      agentEventBus.emit(AgentEvent.McpAuthCompleted, {
        notification: {
          type: SessionNotificationType.MCP_AUTH_COMPLETED,
          serverName: info.serverName,
          outcome: info.outcome,
          message: info.message,
        },
      });
    };

    mcpService.on(McpServiceEventType.AUTH_REQUIRED, handleAuthRequired);
    mcpService.on(McpServiceEventType.AUTH_COMPLETED, handleAuthCompleted);

    this.mcpAuthEventCleanup = () => {
      mcpService.off(McpServiceEventType.AUTH_REQUIRED, handleAuthRequired);
      mcpService.off(McpServiceEventType.AUTH_COMPLETED, handleAuthCompleted);
    };
  }

  private setupMcpToolRefreshListener(): void {
    const mcpService = getMcpService();

    // Run inside a try/catch so an unexpected throw inside the
    // EventEmitter callback cannot crash the JSON-RPC process mid-session.
    const handleToolsUpdated = () => {
      // The captured prefix embeds the tool set, so a changed tool list leaves
      // any keep-warm refresh unreadable by the next request.
      releaseAllIdlePromptCachePrefixes();
      try {
        this.applyProtocolToolSelection();
      } catch (error) {
        logWarn(
          '[Daemon] JSON-RPC failed to refresh protocol tool selection after MCP tools updated',
          { cause: error }
        );
      }
    };

    mcpService.on(McpServiceEventType.TOOLS_UPDATED, handleToolsUpdated);

    this.mcpToolRefreshCleanup = () => {
      mcpService.off(McpServiceEventType.TOOLS_UPDATED, handleToolsUpdated);
    };
  }

  private persistToolsUnavailableNotice(
    serverName: string,
    rejection: McpToolListRejection | undefined
  ): void {
    this.noticedToolsUnavailableServers.add(serverName);
    persistSystem(
      (action) => getConversationStateManager().updateAction(action),
      rejection
        ? `MCP server "${serverName}" is connected but returned an invalid tools/list result; its tools are unavailable. Other servers are unaffected. Retry it with /mcp.`
        : `MCP server "${serverName}" is connected but its tools/list request failed; its tools are unavailable. Other servers are unaffected. Retry it with /mcp.`,
      MessageVisibility.UserOnly
    );
  }

  /**
   * Persist notices for servers already marked unavailable before this
   * session could observe the transition: joined exec startup settles MCP
   * before {@link run} subscribes, and a pre-session emission has no
   * transcript to durably land in (createSession keeps in-memory state but
   * the session log does not exist yet; loadSession replaces it). Invoked at
   * both session-establishment tails.
   */
  private replayToolsUnavailableNotices(): void {
    const mcpService = getMcpService();
    for (const serverName of mcpService.getToolsUnavailableServers()) {
      if (!this.noticedToolsUnavailableServers.has(serverName)) {
        this.persistToolsUnavailableNotice(
          serverName,
          mcpService.getToolsUnavailableRejection(serverName)
        );
      }
    }
  }

  private setupMcpToolsUnavailableListener(): void {
    const mcpService = getMcpService();

    // McpService emits only on a server's healthy→wedged transition, so each
    // event persists directly; transition dedup lives at the state owner.
    // Pre-session emissions are skipped, not persisted: without a session the
    // write is durably lost, and the session-establishment replay delivers
    // them instead.
    const handleToolsUnavailable = (info: McpServerToolsUnavailableInfo) => {
      if (!this.sessionController.getSessionId()) {
        return;
      }
      this.persistToolsUnavailableNotice(info.serverName, info.rejection);
    };

    mcpService.on(
      McpServiceEventType.SERVER_TOOLS_UNAVAILABLE,
      handleToolsUnavailable
    );

    this.mcpToolsUnavailableCleanup = () => {
      mcpService.off(
        McpServiceEventType.SERVER_TOOLS_UNAVAILABLE,
        handleToolsUnavailable
      );
    };
  }

  private setupConnectorToolRefreshListener(): void {
    // Connector tools are registered into the same TUI registry as MCP tools;
    // when that set changes (a session's connectors resolve, an app is
    // connected mid-session, or the gateway is turned off) re-resolve the
    // protocol tool selection so connector ids are added to / removed from the
    // exec allowlist, mirroring the MCP TOOLS_UPDATED refresh above.
    const handleConnectorToolsChanged = () => {
      releaseAllIdlePromptCachePrefixes();
      try {
        this.applyProtocolToolSelection();
      } catch (error) {
        logWarn(
          '[Daemon] JSON-RPC failed to refresh protocol tool selection after connector tools updated',
          { cause: error }
        );
      }
    };

    const scopedHandleConnectorToolsChanged = bindAgentRuntimeScope(
      handleConnectorToolsChanged
    );
    connectorToolRegistryEvents.on(
      CONNECTOR_TOOLS_CHANGED,
      scopedHandleConnectorToolsChanged
    );

    this.connectorToolRefreshCleanup = () => {
      connectorToolRegistryEvents.off(
        CONNECTOR_TOOLS_CHANGED,
        scopedHandleConnectorToolsChanged
      );
    };
  }

  private async initializeIdeConnection(): Promise<void> {
    try {
      const ideManager = IdeContextManager.getInstance();
      const client = await ideManager.initialize({
        onActiveFileChange: (file, selection) => {
          this.ideState = {
            ...this.ideState,
            activeFile: file,
            activeFileSelection: selection,
          };
        },
        onOpenFilesChange: (files) => {
          this.ideState = { ...this.ideState, openFiles: files };
        },
        onDisconnect: () => {
          this.ideState = {
            activeFile: null,
            activeFileSelection: null,
            openFiles: [],
            connectionStatus: IdeConnectionStatus.Disconnected,
          };
        },
      });

      if (client) {
        this.ideState = {
          ...this.ideState,
          connectionStatus: IdeConnectionStatus.Connected,
        };
        logInfo('[Daemon] JSON-RPC IDE connection established');
      }
    } catch (error) {
      logWarn('[Daemon] JSON-RPC failed to initialize IDE connection', {
        cause: error,
      });
    }
  }

  private async emitCurrentMcpStatus(): Promise<void> {
    await this.mcpStatusHandle?.emitCurrentStatus();
  }

  /**
   * Route request to appropriate handler
   * ADD_USER_MESSAGE is queued for sequential processing; other requests are handled immediately
   */
  private routeRequest(request: ClientRequest): void {
    if (this.workerLifecycle.isUnloading) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.CONFLICT,
        message: 'Session is being unloaded',
      });
      return;
    }
    if (request.method === DroidServerMethod.UNLOAD_SESSION) {
      // Decided here, in the step that read it: any request read before this
      // one is already open or queued, and this one is not open yet. An
      // agreed unload is a close, which its handler below opens and starts
      // in this same step; no other request is taken until it is answered.
      // A worker that cannot tell is not shown idle, so it declines too.
      let inFlight = true;
      let admissionFailure: unknown;
      try {
        inFlight = this.hasWorkInFlight();
      } catch (error) {
        admissionFailure = error;
      }
      if (inFlight) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.CONFLICT,
          message: 'Session has work in flight',
        });
        if (admissionFailure !== undefined) {
          logException(
            admissionFailure,
            '[Daemon] Could not tell whether the session has work in flight'
          );
        }
        return;
      }
    }
    // Resolved once, at arrival on this process's stdio; a queued item keeps it.
    const requestAttribution = resolveIngressAttribution(
      request._meta?.requestAttribution
    );
    if (request.method === DroidServerMethod.ADD_USER_MESSAGE) {
      this.enqueueRequest(request, requestAttribution);
      return;
    }
    if (request.method === DroidServerMethod.ADMIT_SESSION_EVENT) {
      this.admitSessionEvent(request, requestAttribution);
      return;
    }
    if (request.method === DroidServerMethod.WITHDRAW_SESSION_EVENT) {
      this.withdrawSessionEvent(request);
      return;
    }

    void this.executeRequest(request, requestAttribution, null);
  }

  /**
   * Takes an automation's event the daemon hands over, for the session the
   * request names, and acknowledges it in the step that reads it: once it
   * waits on the queue, or at once for an id this worker already holds or
   * finished, which it takes nothing more for. The acknowledgement is the
   * daemon's sign to stop handing the event over; the event's row in the
   * transcript is its receipt.
   */
  private admitSessionEvent(
    request: Extract<
      ClientRequest,
      { method: DroidServerMethod.ADMIT_SESSION_EVENT }
    >,
    requestAttribution: ClientRequestAttribution | undefined
  ): void {
    const { sessionId, messageId, text } = request.params;
    const refusal = isReservedClientMessageId(messageId)
      ? {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: 'messageId uses a prefix reserved for CLI-authored records',
        }
      : sessionId !== this.sessionController.getSessionId()
        ? {
            code: JsonRpcErrorCode.CONFLICT,
            message: 'This worker does not host the session',
          }
        : this.isClosing || this.workerLifecycle.isShuttingDown
          ? { code: JsonRpcErrorCode.CONFLICT, message: 'Session is closing' }
          : undefined;
    if (refusal) {
      this.emitError(request.id, refusal);
      return;
    }
    if (
      this.classifyStableTurn(sessionId, messageId) ===
      StableTurnAdmission.Unknown
    ) {
      if (this.holdsMaxWaitingSessionEvents()) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.CONFLICT,
          message: 'Session holds as many waiting events as it takes',
        });
        return;
      }
      releaseIdlePromptCachePrefix(sessionId);
      const queuedRequest: AcceptedAddUserMessageRequest = {
        ...request,
        method: DroidServerMethod.ADD_USER_MESSAGE,
        params: {
          messageId,
          text,
          userMessageSource: SessionOrigin.Automation,
        },
      };
      this.admitQueuedTurn({
        kind: 'session_event',
        request: queuedRequest,
        requestAttribution,
        sessionId,
      });
    }
    this.protocolAdapter.emitResponse(request.id, {});
    logInfo('[Daemon] JSON-RPC session event taken', {
      sessionId,
      messageId,
    });
  }

  /**
   * Reserves a stable turn ID, pushes the item onto `messageQueue`, and wakes
   * the queue processor when idle. Shared by both client messages and daemon
   * session events so stable-id admission stays identical on both ingress paths.
   *
   * An id classifyStableTurn let through while an admission holds it is held
   * by an event for a session the worker has left (see holdsIdIn). That
   * event runs nowhere now, so it is withdrawn here, as at a Stop: one
   * admission holds an id, and at most one item waits under it.
   */
  private admitQueuedTurn(item: TurnItem): void {
    const admission: TurnAdmission = item;
    const turnId = item.request.params.messageId;
    const displaced = this.admittedTurnRequests.get(turnId);
    if (displaced) {
      for (const event of this.drainQueuedMessagesMatching(
        (queued) => queued.request.admission === displaced
      )) {
        this.withdrawUnreadItem(event);
      }
    }
    this.admittedTurnRequests.set(turnId, admission);
    this.reconcileAdmittedTurnIds();
    this.messageQueue.push({
      ...item,
      request: { ...item.request, admission },
    });
    if (item.kind === 'message') {
      this.scheduleQueuedMessagesNotification();
    }
    if (!this.isProcessing && !this.activeCompaction) {
      void this.processRequestQueue();
    }
  }

  private holdsMaxWaitingSessionEvents(): boolean {
    let waiting = 0;
    for (const item of this.messageQueue) {
      if (
        item.kind === 'session_event' &&
        ++waiting >= MAX_WAITING_SESSION_EVENTS
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Takes an event the daemon handed over back off the queue, decided in the
   * step that reads the request: one still waiting is withdrawn as a Stop
   * withdraws it, with nothing recorded under its id, and one a turn has
   * taken, or that never arrived, is left to whatever holds it. At most one
   * event waits under an id (see admitQueuedTurn), so the id names it.
   */
  private withdrawSessionEvent(
    request: Extract<
      ClientRequest,
      { method: DroidServerMethod.WITHDRAW_SESSION_EVENT }
    >
  ): void {
    const { messageId } = request.params;
    const [event] = this.drainQueuedMessagesMatching(
      (item) =>
        item.kind === 'session_event' &&
        item.request.params.messageId === messageId
    );
    if (event) this.withdrawUnreadItem(event);
    this.protocolAdapter.emitResponse(request.id, {
      withdrawn: event !== undefined,
    });
  }

  /**
   * Enqueue user message request for sequential processing
   */
  private enqueueRequest(
    request: AddUserMessageRequest,
    requestAttribution: ClientRequestAttribution | undefined
  ): void {
    const clientMessageId = request.params.messageId;
    if (
      clientMessageId !== undefined &&
      isReservedClientMessageId(clientMessageId)
    ) {
      logWarn(
        '[Daemon] JSON-RPC user message refused for a reserved message id'
      );
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: 'messageId uses a prefix reserved for CLI-authored records',
      });
      return;
    }
    try {
      const sessionId = this.sessionController.getSessionId();
      // A message the wake gate may defer keeps the idle prefix warm and its
      // expiry known until the gate decides; a turn releases it before its
      // first request.
      if (
        sessionId &&
        !(
          isWorkstreamWakeCandidate(request.params) &&
          this.getWorkstreamWakeGate(sessionId)?.mode === AmbientMode.On
        )
      ) {
        releaseIdlePromptCachePrefix(sessionId);
      }
      let queuedRequest: AcceptedAddUserMessageRequest = {
        ...request,
        params: acceptedUserMessageParams({
          ...request.params,
          messageId: request.params.messageId ?? generateUUID(),
        }),
      };
      if (
        resolveQueuePlacement(request.params.queuePlacement) ===
          QueuePlacement.EndOfLoop &&
        !this.isProcessing &&
        !this.isAgentLoopInProgress
      ) {
        const { queuePlacement: _queuePlacement, ...params } =
          queuedRequest.params;
        queuedRequest = { ...queuedRequest, params };
      }

      const stableTurnId = queuedRequest.params.messageId;
      const admission = this.classifyStableTurn(sessionId, stableTurnId);
      if (admission !== StableTurnAdmission.Unknown) {
        // The check runs detached from the queue, so nothing else shows it.
        // Opened before the answer it outlives: an unload read from inside
        // that write has to find it.
        this.workerLifecycle.open(request);
        try {
          this.protocolAdapter.emitResponse(request.id, {});
        } catch (error) {
          this.workerLifecycle.settle(request);
          throw error;
        }
        void this.consumeCompletedUserMessage(queuedRequest)
          .catch((error: unknown) =>
            logWarn('[Daemon] JSON-RPC replay failed', { cause: error })
          )
          .finally(() => this.workerLifecycle.settle(request));
        logInfo('[Daemon] JSON-RPC stable user turn already admitted', {
          sessionId: this.sessionController.getSessionId() ?? undefined,
          messageId: stableTurnId,
          state: admission,
        });
        return;
      }
      // Accepted, the message would sit in a queue that hands out nothing
      // more, with its sender told it was delivered.
      if (this.isClosing) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.CONFLICT,
          message: 'Session is closing',
        });
        return;
      }
      this.admitQueuedTurn({
        kind: 'message',
        request: queuedRequest,
        requestAttribution,
        // A producer in another process forwards its completion as an
        // LLM-only turn under the id it built. A client can put that id on
        // any message, but one the user can see is their steering, which a
        // Stop hands back.
        owedTo:
          sessionId &&
          queuedRequest.params.visibility === MessageVisibility.LLMOnly &&
          isBackgroundCompletionTurnMessageId(stableTurnId)
            ? sessionId
            : undefined,
      });

      // Send immediate success response - message queued
      this.protocolAdapter.emitResponse(request.id, {});

      logInfo('[Daemon] JSON-RPC user message queued', {
        sessionId: this.sessionController.getSessionId() ?? undefined,
        requestId: request.id,
      });
    } catch (error) {
      logWarn('[Daemon] JSON-RPC error when queuing user message request', {
        cause: error,
      });

      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: 'Failed to queue user message',
        data: {
          cause: error,
        },
      });
    }
  }

  /**
   * Move a durable outcome from the pending set into a bounded recent cache.
   * The outcome was read for `admission`; a host switch during the read can
   * admit another session's turn under the same id, which stays.
   */
  private markStableTurnCompleted(
    sessionId: string,
    turnId: string,
    admission: TurnAdmission | undefined
  ): void {
    // Not releaseAdmittedTurn: a waiter on this turn settles from its outcome.
    if (admission && this.admittedTurnRequests.get(turnId) === admission) {
      this.admittedTurnRequests.delete(turnId);
    }
    const key = stableTurnKey(sessionId, turnId);
    this.completedStableTurnIds.delete(key);
    this.completedStableTurnIds.add(key);
    while (this.completedStableTurnIds.size > RECENT_STABLE_TURN_ID_LIMIT) {
      const oldest = this.completedStableTurnIds.values().next().value;
      if (oldest === undefined) break;
      this.completedStableTurnIds.delete(oldest);
    }
  }

  private reconcileAdmittedTurnIds(): void {
    if (this.admittedTurnReconciliation) {
      this.admittedTurnReconciliationRequested = true;
      return;
    }
    if (this.admittedTurnRequests.size === 0) {
      return;
    }
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) return;

    // An outcome under an id in this session says nothing of an event
    // another session was handed under the same id.
    const reconciliation = Promise.all(
      [...this.admittedTurnRequests]
        .filter(([, admission]) => holdsIdIn(admission, sessionId))
        .map(async ([turnId, admission]) => ({
          turnId,
          admission,
          completed: await getSessionService().hasAgentTurnOutcome({
            sessionId,
            turnId,
          }),
        }))
    )
      .then((outcomes) => {
        for (const { completed, turnId, admission } of outcomes) {
          if (!completed) continue;
          this.markStableTurnCompleted(sessionId, turnId, admission);
        }
      })
      .catch((error) => {
        logWarn(
          '[Daemon] JSON-RPC failed to reconcile admitted stable turn IDs',
          {
            cause: error,
          }
        );
      })
      .finally(() => {
        if (this.admittedTurnReconciliation === reconciliation) {
          this.admittedTurnReconciliation = null;
          if (this.admittedTurnReconciliationRequested) {
            this.admittedTurnReconciliationRequested = false;
            // An in-process worker's scope may be disposed by now; a throw
            // here would be an unhandled rejection that fails the host.
            try {
              this.reconcileAdmittedTurnIds();
            } catch (error) {
              logWarn(
                '[Daemon] JSON-RPC failed to start follow-up stable turn ID reconciliation',
                { cause: error }
              );
            }
          }
        }
      });
    this.admittedTurnReconciliation = reconciliation;
  }

  /**
   * Confirms a retry with the stored prompt row under `turnId`, or, when the
   * transcript holds no such row, discards the retry with `unheldText`. A
   * retry that runs its turn needs a prompt the model reads: a client can
   * store a UserOnly row under any id it picks, and learns hook records' ids.
   * Whether a row confirmed the retry.
   */
  private async replayHeldUserMessage({
    sessionId,
    turnId,
    requestId,
    unheldText,
    runsTurn,
  }: {
    sessionId: string;
    turnId: string;
    requestId: string;
    /** Null for an automation's event, which no client is handed back. */
    unheldText: string | null;
    runsTurn: boolean;
  }): Promise<boolean> {
    const stored = await getSessionService().getUserMessageEventById(
      sessionId,
      turnId
    );
    const event =
      runsTurn && stored?.message.visibility === MessageVisibility.UserOnly
        ? null
        : stored;
    if (event) {
      agentEventBus.emit(AgentEvent.MessageCreated, {
        message: convertMessageEventToFactoryDroidMessage(event),
        sessionId,
        requestId,
      });
    } else {
      this.retireAcknowledgedRequest(requestId, unheldText);
    }
    return event !== null;
  }

  /**
   * Hand an acknowledged request back, and report its rest unless another
   * turn or request will. A pending-tools resume is not one to wait for until
   * its loop opens: it can end before that, and then publishes nothing.
   */
  private retireAcknowledgedRequest(
    requestId: string,
    text: string | null
  ): void {
    if (text !== null) this.handBackQueuedMessage(requestId, text);
    const restingCommitOwed =
      this.isAgentLoopInProgress ||
      (this.workerLifecycle.getActiveRequest() !== undefined &&
        this.activeQueueItem?.kind !== 'resume_pending_tools');
    if (!restingCommitOwed) {
      this.reportPromptHandledWithoutTurn();
    }
  }

  /** A held turn's row confirms a retry; consumed when no run is still owed. */
  private async consumeCompletedUserMessage(
    request: AcceptedAddUserMessageRequest
  ): Promise<boolean> {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) return false;

    const turnId = request.params.messageId;
    const isEvent = request.admission?.kind === 'session_event';
    const heldText = isEvent ? null : request.params.text;
    try {
      // An event's stored row is its producer's receipt, with or without an
      // outcome: a worker that stored it and ended before its turn did has
      // delivered it, and a stale hand-over does not run it again.
      const completed =
        this.completedStableTurnIds.has(stableTurnKey(sessionId, turnId)) ||
        (await getSessionService().hasAgentTurnOutcome({
          sessionId,
          turnId,
        })) ||
        (isEvent && getSessionService().hasPersistedMessage(turnId));
      const held = completed || getSessionService().hasPersistedMessage(turnId);
      if (!held) return false;

      if (completed) {
        this.markStableTurnCompleted(sessionId, turnId, request.admission);
      }
      const replayed = await this.replayHeldUserMessage({
        sessionId,
        turnId,
        requestId: request.id,
        // An unfinished turn whose id names another row (an answer, a tool
        // result, a UI-only row) has no prompt to answer; it is refused, not
        // run. The stored row decides, never the role the request claims.
        unheldText: completed && heldText !== null ? '' : heldText,
        runsTurn: !completed && request.params.skipAgentLoop !== true,
      });
      if (completed && replayed) {
        // The stored row is this request's last frame: no turn follows it.
        this.protocolAdapter.emitUserMessageSettled({
          sessionId,
          requestId: request.id,
          turnId,
        });
      }
      if (!completed && !replayed) {
        logWarn('[Daemon] JSON-RPC refused a user turn under a stored id', {
          sessionId,
          messageId: turnId,
        });
        this.releaseAdmittedTurn(turnId, request.admission);
        return true;
      }
      return completed || request.params.skipAgentLoop === true;
    } catch (error) {
      logWarn('[Daemon] JSON-RPC failed to check completed user turn', {
        cause: error,
      });
      this.retireAcknowledgedRequest(request.id, heldText);
      this.releaseAdmittedTurn(turnId, request.admission);
    }
    return true;
  }

  /**
   * A local completion copy can be queued after its turn already ran: a host
   * release rejects the delivery of a completion a turn is running, and the
   * injector's retry can land, on a host this process registers again, before
   * that turn saves its outcome. Drop that copy and settle its delivery
   * instead of running it.
   */
  private async consumeRecordedCompletionTurn({
    request,
    delivery,
  }: BackgroundCompletionItem): Promise<boolean> {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) return false;

    const turnId = request.params.messageId;
    try {
      if (
        !(await getSessionService().hasAgentTurnOutcome({ sessionId, turnId }))
      )
        return false;
    } catch (error) {
      logWarn(
        '[Daemon] JSON-RPC failed to check background completion outcome',
        {
          cause: error,
          sessionId,
          messageId: turnId,
        }
      );
      return false;
    }
    logInfo(
      '[Daemon] JSON-RPC dropped background completion whose turn already ran',
      {
        sessionId,
        messageId: turnId,
      }
    );
    this.settleCompletionDelivery(delivery);
    return true;
  }

  /**
   * Process queued items without overlapping an active agent loop.
   *
   * The drain runs in the root trace context: whichever request or event
   * happens to wake the queue (a load_session that queued a pending-tools
   * resume, a turn's end) does not own the items behind it. A request item
   * still takes its explicit parent, an incoming traceparent or cli.exec, in
   * executeRequestInContext.
   */
  private processRequestQueue(): Promise<void> {
    return otelContext.with(ROOT_CONTEXT, () => this.drainRequestQueue());
  }

  private async drainRequestQueue(): Promise<void> {
    this.isProcessing = true;
    this.protocolAdapter.reconcile();
    const queueSettled = Promise.withResolvers<void>();
    this.requestQueueSettledPromise = queueSettled.promise;

    while (
      !this.workerLifecycle.isShuttingDown &&
      !this.isAgentLoopInProgress &&
      !this.activeCompaction
    ) {
      try {
        // A stop is for what it found running, and one sent again before it
        // answers joins it: a turn started now would have no stop of its own.
        // A stop the queue has outwaited is retired with the wait, so the
        // next one is for what runs then.
        const stop = this.activeInterruptPromise;
        if (stop) {
          await settleWithin(stop, UNANSWERED_STOP_HOLD_TIMEOUT_MS);
          if (this.activeInterruptPromise === stop) {
            this.activeInterruptPromise = null;
          }
          continue;
        }
        const item = this.takeNextQueuedItemForProcessing();
        if (!item) {
          // Queued items can be consumed without a turn, so the delegated
          // finish a turn left behind is taken here, once, for the session it
          // belongs to.
          const deferred = this.deferredDelegatedTurn;
          this.deferredDelegatedTurn = null;
          if (
            deferred &&
            !this.delegatedExitWithdrawn(deferred) &&
            this.shouldExitAfterDelegatedTurn()
          ) {
            // The finish belongs to the completed turn, not the queue host.
            await runWithAttribution(deferred.requestAttribution, () =>
              this.finishDelegatedTurn(
                deferred,
                deferred.turnError,
                deferred.handoffDecided
              )
            );
            continue;
          }
          break;
        }

        this.activeQueueItem = item;
        if (item.kind === 'resume_pending_tools') {
          const requestTask = runWithAttribution(item.requestAttribution, () =>
            this.processResumePendingTools()
          );
          this.workerLifecycle.setActiveRequest(requestTask);
          try {
            await requestTask;
          } catch (error) {
            logException(error, '[Daemon] JSON-RPC error in resume queue item');
          } finally {
            this.workerLifecycle.clearActiveRequest(requestTask);
          }
          continue;
        }

        if (item.kind === 'mission_handoff_nudge') {
          try {
            await runWithAttribution(item.requestAttribution, () =>
              this.processMissionHandoffNudge(item.turnSession)
            );
          } catch (error) {
            logException(
              error,
              '[Daemon] JSON-RPC error in handoff nudge queue item'
            );
          }
          continue;
        }

        if (
          item.kind === 'ask_user_record' &&
          !this.isAskUserRecordWritable(item)
        ) {
          continue;
        }
        // A turn's outcome belongs to the session it was taken in. load_session
        // runs outside this queue and can replace the current session during
        // any await below, starting with the outcome lookups; an outcome
        // recorded in the loaded session would complete its turn of the same id.
        const turnSessionId = this.sessionController.getSessionId();
        // A load makes its session current before it releases the host and
        // withdraws the copies owed to the session it replaces, so a turn
        // that ends in between reaches such a completion here. No load
        // withdraws an event: one for a session the worker has left is
        // withdrawn here, at a running turn's next step or by a Stop,
        // whichever comes first.
        if (isBoundElsewhere(item, turnSessionId)) {
          this.withdrawUnreadItem(item);
          continue;
        }
        if (
          isTurnItem(item) &&
          (await this.consumeCompletedUserMessage(item.request))
        ) {
          continue;
        }
        if (
          item.kind === 'background_completion' &&
          (await this.consumeRecordedCompletionTurn(item))
        ) {
          continue;
        }
        if (this.isClosing) break;

        if (isTurnItem(item)) {
          this.liveRuns = [{ requests: [item.request] }];
        }
        const requestTask = this.executeRequest(
          item.request,
          item.requestAttribution,
          turnSessionId
        ).then(() => {});
        this.workerLifecycle.setActiveRequest(requestTask);
        try {
          await requestTask;
        } catch (error) {
          logException(
            error,
            '[Daemon] JSON-RPC error in request queue processing'
          );
          // No outcome here: executeRequest records a failed turn's outcome in
          // its own catch, and only that catch's reply can reject after it, so
          // an outcome written here would be the turn's second.
          if (answersClient(item)) {
            this.emitError(item.request.id, {
              code: JsonRpcErrorCode.INTERNAL_ERROR,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        } finally {
          this.workerLifecycle.clearActiveRequest(requestTask);
        }
      } finally {
        // A stop latched for this pass's item ends with it: what the stop
        // left queued starts as its own turn.
        this.endTurnStop();
        this.activeQueueItem = null;
        this.liveRuns = [];
      }
    }

    this.isProcessing = false;
    queueSettled.resolve();
    this.reaskUnrecordedQueuedAskUserSets();
    this.retryReceiptedQueuedAskUserRecords();
    // Items that end without an agent loop (a replayed message, a recorded
    // completion, a nudge or resume that never starts) have no turn finally
    // to commit a state, so a prompt answered while one was admitted could
    // otherwise leave ExecutingTool behind.
    this.settleTurnlessWorkingState();
    this.refreshOrgSettingsOnGoingIdle();
  }

  /**
   * A compaction or handoff summary counts as admitted work: it owns the
   * working state until it releases, so a prompt settled meanwhile must not
   * rest the session under it. The phase announces nothing, so each write
   * that takes it out of None reconciles the adapter after it, and the
   * resting commit does when it returns.
   */
  private getTurnPhase(): TurnPhase {
    if (this.isAgentLoopInProgress) {
      return TurnPhase.Running;
    }
    return this.isProcessing ||
      this.messageQueue.length > 0 ||
      this.activeCompaction !== undefined
      ? TurnPhase.Admitted
      : TurnPhase.None;
  }

  /**
   * Whether the current session has a turn queued or in flight, as only this
   * runner knows: a load or an adopting create of that session must never
   * rewrite its live conversation from disk meanwhile (AC-597). Unlike
   * getTurnPhase, it counts a prompt in admission (`interruptAgent`) and not
   * a running compaction.
   */
  private hasActiveLiveTurn(): boolean {
    return (
      this.isAgentLoopInProgress ||
      this.isProcessing ||
      this.interruptAgent !== null ||
      this.messageQueue.length > 0
    );
  }

  /**
   * Admitted work defers the working state to the turn it will start. When
   * that work is removed without the queue processor (a delete, an interrupt
   * drain, a withdrawn background completion, or a summary that ends without
   * publishing a state), nothing else commits the resting state.
   */
  private settleTurnlessWorkingState(): void {
    if (this.getTurnPhase() === TurnPhase.None) {
      this.commitRestingWorkingState();
    }
  }

  private commitRestingWorkingState(): void {
    this.protocolAdapter.commitRestingWorkingState();
  }

  /**
   * Whether the running turn's next boundary drain takes a queued item by the
   * rules that need no command lookup. An end-of-loop message waits for its
   * loop, a prompt that starts a turn of its own waits for that turn, and a
   * stopped turn folds in no owed background completion.
   */
  private boundaryMayTake(item: DrainableQueuedItem): boolean {
    return (
      resolveQueuePlacement(item.request.params.queuePlacement) !==
        QueuePlacement.EndOfLoop &&
      !this.startsOwnTurn(item.request) &&
      !(this.stopRequestedSinceTurnStart && owedTo(item) !== undefined)
    );
  }

  /**
   * Whether `sessionId` has queued steering that the running turn's next
   * boundary drain takes, so a foreground Script wait returns early for it.
   * A message the drain leaves queued steers nothing; it would stay queued
   * and every wait would return at once. So a prompt that may wait to join startup Pull counts only once
   * its command is registered, the same registry the drain reads. The queue
   * belongs to the current session: a load makes its session current before
   * it releases the host of the session it replaces.
   */
  private hasQueuedSteering(sessionId: string): boolean {
    return (
      this.sessionController.getSessionId() === sessionId &&
      this.messageQueue.some(
        (item) =>
          item.kind === 'message' &&
          isUserSteering(item) &&
          this.boundaryMayTake(item) &&
          !(
            this.mayNeedConfigPullForCommand(item.request.params, item.kind) &&
            !isLeadingPromptCommandInRegistry(item.request.params.text)
          )
      )
    );
  }

  /**
   * Drain all queued ADD_USER_MESSAGE requests for mid-loop injection.
   * Returns null if no messages are queued.
   * Drained messages are removed from the queue so they won't be re-processed
   * by processRequestQueue.
   *
   * An interrupted turn folds in no owed background completion: it would be
   * persisted, and the turn's Cancelled outcome recorded under its id, with
   * no model step reading it, and that outcome reads as delivered to its
   * producer. It stays queued and runs as its own turn after the stop.
   * An automation's event handed over after the stop is folded in as the
   * person's messages are: its stored row is its producer's receipt, and a
   * later turn reads it as history.
   *
   * The run draining is the innermost live one. It folds in an event only
   * for its own session, while this worker takes events for it (see
   * takesEventsFor): what a run takes, it stores in whichever session is
   * current, and records its outcome in its own. An event whose session the
   * worker has left, by a load, a create or a spec handed off in place, is
   * withdrawn. Any other stays queued: for the request that is replacing
   * the session to decide, or for its own turn once a run of a session
   * since left has ended.
   */
  private async drainQueuedMessages(): Promise<
    QueuedUserMessageRunParams[] | null
  > {
    if (this.messageQueue.length === 0) return null;

    const held = await this.takeConfigPullHolds();
    if (!getSessionService().isSessionSwitchPending()) {
      const sessionId = this.sessionController.getSessionId();
      for (const event of this.drainQueuedMessagesMatching(
        (item) => item.kind === 'session_event' && item.sessionId !== sessionId
      )) {
        this.withdrawUnreadItem(event);
      }
    }
    const runSessionId = this.liveRuns.at(-1)?.sessionId;
    const drainedMessages = this.drainQueuedMessagesMatching(
      (item) =>
        this.boundaryMayTake(item) &&
        !held.has(item.request.id) &&
        (item.kind !== 'session_event' ||
          (item.sessionId === runSessionId &&
            this.takesEventsFor(item.sessionId)))
    );

    if (drainedMessages.length === 0) return null;

    const resolvedMessages = await Promise.all(
      drainedMessages.map(async (item) => {
        if (
          (item.kind === 'ask_user_record' &&
            !this.isAskUserRecordWritable(item)) ||
          (isTurnItem(item) &&
            (await this.consumeCompletedUserMessage(item.request))) ||
          (item.kind === 'background_completion' &&
            (await this.consumeRecordedCompletionTurn(item)))
        ) {
          return null;
        }
        if (isTurnItem(item)) {
          this.liveRuns.at(-1)?.requests.push(item.request);
        }
        const message = await this.toDrainedQueuedUserMessage(item);
        return message && { item, message };
      })
    );
    const validMessages = resolvedMessages.filter(
      (resolved) => resolved !== null
    );

    if (this.isClosing || validMessages.length === 0) return null;
    // A record answers a tool call; it changes no settings.
    for (const { item, message } of validMessages) {
      if (item.kind !== 'ask_user_record') {
        getChatSettingsCatalogService().adoptFromMessage(message);
      }
    }
    return validMessages.map(({ message }) => message);
  }

  /**
   * Drain one end-of-loop queued ADD_USER_MESSAGE request at the AgentLoop
   * Stop-hook boundary. Steering/resume items always take priority.
   */
  private async drainEndOfLoopQueuedMessage(): Promise<QueuedUserMessageRunParams | null> {
    if (this.isClosing) return null;
    if (this.messageQueue.some((item) => this.isProcessableQueuedItem(item))) {
      return null;
    }

    const held = await this.takeConfigPullHolds();
    let item: Extract<QueuedItem, { kind: 'message' }> | null;
    for (;;) {
      item = this.takeQueuedMessage(
        (queuedRequest) =>
          resolveQueuePlacement(queuedRequest.params.queuePlacement) ===
            QueuePlacement.EndOfLoop &&
          !this.startsOwnTurn(queuedRequest) &&
          !held.has(queuedRequest.id)
      );
      if (!item) {
        return null;
      }
      if (await this.consumeCompletedUserMessage(item.request)) return null;
      this.liveRuns.at(-1)?.requests.push(item.request);
      // Checked when the message would start its turn, so the decision reads
      // what Droid has just said; a held message gives way to the next one.
      const holdSession = await this.getAmbientHoldSession(item.request);
      if (!holdSession) break;
      await this.holdForAmbientMode(item.request, undefined, holdSession);
      if (
        this.messageQueue.some((queued) => this.isProcessableQueuedItem(queued))
      ) {
        return null;
      }
    }
    const message = await this.toDrainedQueuedUserMessage(item);
    if (this.isClosing) return null;
    if (message) {
      getChatSettingsCatalogService().adoptFromMessage(message);
    }
    // The message opens its own turn inside the run that is ending, whose
    // caller may be someone else. An unknown caller is left out, so that turn
    // keeps the ending run's caller rather than losing one.
    return message && item.requestAttribution
      ? { ...message, requestAttribution: item.requestAttribution }
      : message;
  }

  /** Drops the doc request. The agent is told nothing. */
  private processClearAttentionRequest(
    request: ClearAttentionRequestRequest
  ): void {
    const sessionId = this.sessionController.getSessionId();
    if (sessionId) clearAttentionRequest(sessionId, request.params.requestId);
    this.protocolAdapter.emitResponse(request.id, {});
  }

  private processResolveQueuedUserMessage(
    request: ResolveQueuedUserMessageRequest
  ): void {
    const resolver = request.params.author;
    const queuedItem = this.messageQueue.find(
      (item) =>
        item.kind === 'message' && item.request.id === request.params.requestId
    );
    // In a shared session each member changes only their own prompts.
    if (
      resolver &&
      queuedItem?.kind === 'message' &&
      queuedItem.request.params.author?.userId !== resolver.userId
    ) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        message: 'Only the person who queued a message can change it',
      });
      return;
    }
    const queued = this.takeQueuedMessage(
      (item) => item.id === request.params.requestId
    );
    if (!queued) {
      this.protocolAdapter.emitResponse(request.id, {});
      return;
    }
    const queuedRequest = queued.request;

    if (request.params.action === ResolveQueuedUserMessageAction.UpdateQueue) {
      const queuePlacement = resolveQueuePlacement(
        request.params.queuePlacement
      );
      this.messageQueue.unshift({
        ...queued,
        request: {
          ...queuedRequest,
          params: {
            ...queuedRequest.params,
            queuePlacement,
          },
        },
      });

      if (!this.isProcessing) {
        void this.processRequestQueue();
      }
    } else {
      this.releaseAdmittedTurn(
        queuedRequest.params.messageId,
        queuedRequest.admission
      );
      // The delete is this request's last frame, and the only one that tells
      // a client other than the deleter to drop the copy it would send again.
      const sessionId = this.sessionController.getSessionId();
      if (sessionId) {
        this.protocolAdapter.emitUserMessageSettled({
          sessionId,
          requestId: queuedRequest.id,
          turnId: queuedRequest.params.messageId,
        });
      }
    }
    this.settleTurnlessWorkingState();

    this.protocolAdapter.emitResponse(request.id, {});
  }

  /**
   * A message its turn refused was never taken, so nothing the turn stores
   * settles what this host holds for it: a client's request is handed back
   * unsent, ending its admission, and a background completion delivery under
   * its id is handed back for the injector to retry. Both end as the turn
   * refuses it, before the turn completes, so a resend under the same id that
   * follows the turn's end is a fresh submission. A prompt its hooks blocked
   * goes back with their reason. One a stop reached while they decided is
   * discarded as the Stop drain discards it still queued
   * ({@link drainQueueAndNotify}), its text listed when the stop hands it
   * back.
   */
  private releaseRefusedMessage(refusal: SubmittedMessageRefusedError): void {
    const admission = this.admittedTurnRequests.get(refusal.messageId);
    if (admission && admission.request.id === refusal.requestId) {
      const request = { ...admission.request, admission };
      if (!(refusal instanceof SubmittedPromptRefusedError)) {
        this.handBackAdmittedRequest(request, refusal.message);
      } else if (refusal.decision.kind === 'blocked') {
        this.handBackAdmittedRequest(request, refusal.decision.reason);
      } else {
        this.stopPublishListeners(request.id);
        agentEventBus.emit(AgentEvent.QueuedMessagesDiscarded, {
          drainedRequestIds: [request.id],
          messages:
            refusal.decision.disposition === StoppedPromptDisposition.HandBack
              ? [{ requestId: request.id, text: request.params.text.trim() }]
              : [],
        });
        this.releaseAdmittedTurn(refusal.messageId, admission);
      }
    }
    const delivery = this.pendingCompletionDeliveries.get(refusal.messageId);
    if (delivery) this.settleCompletionDelivery(delivery, refusal);
  }

  /**
   * The refusal of a prompt that the session it was taken in would refuse to
   * save for the active organization, worded as a turn would refuse it, in
   * the user's language. The refusal belongs to `turnSessionId`: when a load
   * replaces that session first or meanwhile, there is none, and the
   * prompt's save decides.
   */
  private async organizationRefusal({
    messageId,
    requestId,
    role,
    turnSessionId,
  }: {
    messageId: string;
    requestId: AcceptedAddUserMessageRequest['id'];
    role: MessageRole | undefined;
    turnSessionId: string | null;
  }): Promise<OrganizationRefusal | undefined> {
    const sessionService = getSessionService();
    if (
      turnSessionId === null ||
      this.sessionController.getSessionId() !== turnSessionId
    ) {
      return undefined;
    }
    const turnSession: TurnSession = {
      sessionId: turnSessionId,
      generation: sessionService.getCurrentSessionGeneration(),
      turnId: messageId,
    };
    if (
      !(await sessionService.refusesMessageForActiveOrganization({
        id: messageId,
        role: role ?? MessageRole.User,
      }))
    ) {
      return undefined;
    }
    const lng = await loadUserLocale(
      getSettingsService().getLanguagePreference()
    );
    if (
      this.workerLifecycle.isShuttingDown ||
      this.isTurnSessionGone(turnSession)
    ) {
      return undefined;
    }
    return {
      refusal: new SubmittedMessageNotSavedError(
        getI18n().t('errors:agent.submittedMessageNotSavedOtherOrganization', {
          lng,
        }),
        { refusal: undefined, messageId, requestId }
      ),
      turnSession,
    };
  }

  /**
   * Ends a request's admission when its turn settles without a durable
   * outcome: it is removed before it runs, handed back, refused, fails before
   * any session is loaded, or ends having stored neither its prompt nor its
   * outcome. Otherwise every later copy of the same stable ID is acked and
   * dropped, or waited on, forever, and a completion delivery that only waits
   * on this turn is settled as discarded. Only the request's own admission is
   * released: a host switch can admit another session's turn under the same
   * id while this copy's checks are still in flight.
   */
  private releaseAdmittedTurn(
    turnId: string,
    admission: TurnAdmission | undefined
  ): void {
    if (!admission || this.admittedTurnRequests.get(turnId) !== admission) {
      return;
    }
    this.admittedTurnRequests.delete(turnId);
    const delivery = this.pendingCompletionDeliveries.get(turnId);
    if (delivery?.waiterOnly) {
      this.settleCompletionDelivery(delivery, new MetaError('Turn discarded'));
    }
  }

  /**
   * Settles admitted requests from the outcome of the completion that answers
   * them, before that completion is published. A durable outcome completes a
   * request. A stored prompt keeps its admission, so a resend is confirmed
   * with that row instead of running the turn again. A request that stored
   * neither, as when a full disk refuses the turn and fails both writes, ends
   * here, and a resend runs the turn. Returns the requests completed.
   */
  private settleAdmissions(
    requests: readonly AcceptedAddUserMessageRequest[],
    { sessionId, storedTurnIds }: TurnOutcome
  ): AcceptedAddUserMessageRequest[] {
    return requests.filter(({ params: { messageId }, admission }) => {
      if (
        !admission ||
        this.admittedTurnRequests.get(messageId) !== admission
      ) {
        return false;
      }
      if (storedTurnIds.has(messageId)) {
        this.markStableTurnCompleted(sessionId, messageId, admission);
        return true;
      }
      if (!getSessionService().hasPersistedMessage(messageId, sessionId)) {
        this.releaseAdmittedTurn(messageId, admission);
      }
      return false;
    });
  }

  /**
   * A queued message's run adopts its pending entry; any other run enters
   * above the run it opened inside. The run stays live until its own
   * completion reports an outcome, which settles exactly what the run took,
   * or until it has completed without reporting one.
   */
  private readonly openRun = (
    complete: (stopReason: AgentTurnStopReason) => Promise<void>,
    sessionId: string
  ): OpenedTurn => {
    const pending = this.liveRuns.at(-1);
    const run: PhysicalRun =
      pending && !pending.complete ? pending : { requests: [] };
    if (run !== pending) this.liveRuns.push(run);
    run.complete = complete;
    run.sessionId = sessionId;
    // A run opens before its loop takes anything, so what it holds now is
    // the request whose turn it runs.
    const own = new Set(run.requests);
    let absorbed: AcceptedAddUserMessageRequest[] = [];
    const leave = (): void => {
      this.liveRuns = this.liveRuns.filter((live) => live !== run);
    };
    return {
      settle: (outcome) => {
        leave();
        absorbed = this.settleAdmissions(run.requests, outcome).filter(
          (request) => !own.has(request)
        );
      },
      close: () => {
        leave();
        // The completion names the run's own turn. A prompt the run took in
        // ended with it under another id, so its sender is told here, once
        // the completion that says how is on the wire.
        for (const request of absorbed.splice(0)) {
          this.protocolAdapter.emitUserMessageSettled({
            sessionId,
            requestId: request.id,
            turnId: request.params.messageId,
          });
        }
      },
    };
  };

  /**
   * Takes back an owed completion or an automation's event no model step
   * will read: its session is no longer the current one, or a stop came
   * before its turn. Nothing is recorded under its id, so its producer can
   * deliver it again: a local delivery is rejected, and a forwarded copy's
   * or an event's admission is released.
   */
  private withdrawUnreadItem(item: DrainableQueuedItem): void {
    if (item.kind === 'background_completion') {
      this.settleCompletionDelivery(
        item.delivery,
        new MetaError(
          'Background completion withdrawn before a model step read it'
        )
      );
    } else {
      this.releaseAdmittedTurn(
        item.request.params.messageId,
        item.request.admission
      );
    }
  }

  /**
   * A queued AskUser record is written only into the session that asked its
   * set, and only once: the set is resolved exactly when its record is in
   * that session's transcript.
   */
  private isAskUserRecordWritable({
    request,
    sessionId,
  }: AskUserRecordItem): boolean {
    return (
      sessionId === this.sessionController.getSessionId() &&
      !getSessionService().hasPersistedMessage(request.params.messageId)
    );
  }

  /** The queued item the queue processor is running as this turn. */
  private activeQueuedItem(messageId: string): DrainableQueuedItem | null {
    const item = this.activeQueueItem;
    return item &&
      isDrainableQueuedItem(item) &&
      item.request.params.messageId === messageId
      ? item
      : null;
  }

  /** The queued AskUser record the queue processor is running as this turn. */
  private activeAskUserRecord(messageId: string): AskUserRecordItem | null {
    const item = this.activeQueuedItem(messageId);
    return item?.kind === 'ask_user_record' ? item : null;
  }

  /**
   * Takes the user's answers to (or dismissal of) a queued AskUser set: queues
   * its record, the user message named after its AskUser call, and saves the
   * same text at once as the set's receipt. An answer reaches a running turn
   * at its next boundary or starts one; a dismissal is only recorded, so it
   * never wakes the agent. The set stays pending until its receipt or its
   * record is in the transcript.
   */
  private enqueueQueuedAskUserRecord({
    toolCallId,
    answers,
    respondedBy,
  }: QueuedAskUserResponse): void {
    const set = getPendingQueuedAskUserSet(toolCallId);
    if (!set) return;
    // The answering response, not the question's turn or a later queue host,
    // owns this record. Capture before the receipt's asynchronous write.
    const requestAttribution = getClientRequestAttribution();
    const messageId = getAskUserAnswerMessageId(toolCallId);
    if (getSessionService().hasPersistedMessage(messageId)) {
      this.protocolAdapter.resolveQueuedAskUserSet(messageId);
      return;
    }
    markQueuedAskUserSetSubmitted(toolCallId);
    if (!this.countedQueuedAskUserResolutions.has(toolCallId)) {
      this.countedQueuedAskUserResolutions.set(toolCallId, set.sessionId);
      recordQueuedAskUserResolved({
        sessionId: set.sessionId,
        outcome: answers
          ? QueuedAskUserMetricOutcome.Answered
          : QueuedAskUserMetricOutcome.Dismissed,
        askedAt: set.askedAt,
      });
    }
    const record: QueuedAskUserRecord = answers
      ? {
          toolCallId,
          resolution: QueuedAskUserResolution.Answered,
          answers: answers.map(({ question, answer }) => ({
            question,
            answer,
          })),
        }
      : {
          toolCallId,
          resolution: QueuedAskUserResolution.Dismissed,
          questions: set.questions.map(({ question }) => question),
        };
    const text = formatQueuedAskUserRecord(record);
    // Queued before the receipt's write starts: a blocking answer sent right
    // after this response must find the record ahead of its result.
    this.queueQueuedAskUserRecord(set.sessionId, toolCallId, text, {
      wakesAgent: answers !== undefined,
      requestAttribution,
      respondedBy,
    });
    void this.saveQueuedAskUserReceipt(
      set.sessionId,
      record,
      text,
      requestAttribution,
      respondedBy
    );
    if (!this.isProcessing && !this.activeCompaction) {
      void this.processRequestQueue();
    }
  }

  private queueQueuedAskUserRecord(
    sessionId: string,
    toolCallId: string,
    text: string,
    {
      wakesAgent,
      requestAttribution,
      respondedBy,
    }: {
      wakesAgent: boolean;
      requestAttribution: ClientRequestAttribution | undefined;
      respondedBy?: MessageAuthor;
    }
  ): void {
    const messageId = getAskUserAnswerMessageId(toolCallId);
    this.messageQueue.push({
      kind: 'ask_user_record',
      sessionId,
      requestAttribution,
      request: {
        ...this.oneShotEnvelope(),
        id: messageId,
        method: DroidServerMethod.ADD_USER_MESSAGE,
        params: {
          messageId,
          role: MessageRole.User,
          visibility: MessageVisibility.Both,
          text,
          // The record's author opens the turn it wakes, or joins the
          // running turn it is folded into as a contributor.
          ...(respondedBy && { author: respondedBy }),
          ...(wakesAgent
            ? { queuePlacement: QueuePlacement.EndOfTurn }
            : { skipAgentLoop: true }),
        },
      },
    });
  }

  private queuedAskUserRecordIds(): Set<string> {
    return new Set(
      this.messageQueue.flatMap((item) =>
        item.kind === 'ask_user_record' ? [item.request.params.messageId] : []
      )
    );
  }

  /**
   * Saves the user's answers to (or dismissal of) a queued set into its
   * session's transcript as they arrive, as a receipt the model never reads:
   * the record the model reads waits for the next boundary, and a worker exit
   * before then would lose it. The receipt resolves the set, and a load that
   * finds a receipt without its record writes the record, authored by whoever
   * the receipt names. A receipt that cannot be written leaves the set to its
   * record, as before receipts.
   */
  private async saveQueuedAskUserReceipt(
    sessionId: string,
    record: QueuedAskUserRecord,
    text: string,
    requestAttribution: ClientRequestAttribution | undefined,
    respondedBy: MessageAuthor | undefined
  ): Promise<void> {
    if (
      this.sessionController.getSessionId() !== sessionId ||
      isQueuedAskUserSetResolved(record.toolCallId)
    ) {
      return;
    }
    const sessionService = getSessionService();
    const now = Date.now();
    const content = [{ type: MessageContentBlockType.Text, text } as const];
    try {
      // A receipt resolves its set for good, so a record a turn may still
      // refuse as too large, which asks the set again, gets none.
      if (
        findPossibleTurnModelWindowOverflow({
          id: getAskUserAnswerMessageId(record.toolCallId),
          role: MessageRole.User,
          visibility: MessageVisibility.Both,
          content,
          createdAt: now,
          updatedAt: now,
        })
      ) {
        logInfo(
          '[Daemon] Queued AskUser receipt skipped for a record that may exceed the model window',
          { sessionId }
        );
        return;
      }
      await sessionService.appendMessage({
        id: getAskUserReceiptMessageId(record.toolCallId),
        role: MessageRole.System,
        ...systemNoticeMarker(MessageVisibility.UserOnly),
        visibility: MessageVisibility.UserOnly,
        content,
        ...(respondedBy && { author: respondedBy }),
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      logException(error, '[Daemon] Failed to write a queued AskUser receipt', {
        sessionId,
      });
      this.queuedAskUserReceiptFailures += 1;
      return;
    }
    if (this.sessionController.getSessionId() === sessionId) {
      this.receiptedQueuedAskUserRecords.set(record.toolCallId, {
        sessionId,
        record,
        requestAttribution,
        respondedBy,
        retried: false,
      });
    }
  }

  /**
   * Queues once more, persist-only, each record a receipt saved that is not
   * in the transcript once the queue settles (its write failed): the receipt
   * resolved the set, so it is never asked again. A record that fails again
   * waits for the session's next load.
   */
  private retryReceiptedQueuedAskUserRecords(): void {
    const sessionId = this.sessionController.getSessionId();
    if (
      !sessionId ||
      this.isAgentLoopInProgress ||
      this.receiptedQueuedAskUserRecords.size === 0
    ) {
      return;
    }
    const queued = this.queuedAskUserRecordIds();
    let retried = false;
    for (const [toolCallId, receipted] of this.receiptedQueuedAskUserRecords) {
      const messageId = getAskUserAnswerMessageId(toolCallId);
      if (
        receipted.sessionId !== sessionId ||
        getSessionService().hasPersistedMessage(messageId)
      ) {
        this.receiptedQueuedAskUserRecords.delete(toolCallId);
        continue;
      }
      if (queued.has(messageId) || receipted.retried) continue;
      this.receiptedQueuedAskUserRecords.set(toolCallId, {
        ...receipted,
        retried: true,
      });
      this.queueQueuedAskUserRecord(
        sessionId,
        toolCallId,
        formatQueuedAskUserRecord(receipted.record),
        {
          wakesAgent: false,
          requestAttribution: receipted.requestAttribution,
          respondedBy: receipted.respondedBy,
        }
      );
      retried = true;
      logInfo('[Daemon] Queued AskUser record queued again after its receipt', {
        sessionId,
      });
    }
    if (retried && !this.isProcessing && !this.activeCompaction) {
      void this.processRequestQueue();
    }
  }

  /**
   * Asks again, under a new request id, the queued sets the user resolved
   * whose record never reached the transcript: a failed append drops the
   * record with the turn that carried it. A set is accounted for while a
   * client can still answer it, its record is queued, or a turn that may
   * carry the record is running. A set whose request the daemon failed waits
   * for the session's next load instead.
   */
  private reaskUnrecordedQueuedAskUserSets(): void {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId || this.isAgentLoopInProgress) return;
    const asked = new Set(
      this.protocolAdapter
        .getPendingAskUserRequests()
        .map(({ requestId }) => requestId)
    );
    const queued = this.queuedAskUserRecordIds();
    for (const set of getPendingQueuedAskUserSets(sessionId)) {
      if (
        set.requestId === undefined ||
        asked.has(set.requestId) ||
        queued.has(getAskUserAnswerMessageId(set.toolCallId))
      ) {
        continue;
      }
      // Clients drop the old request; its set is asked again under a new one.
      this.protocolAdapter.notifyAskUserResolved([set.requestId]);
      emitQueuedAskUserRequest(sessionId, set);
      logInfo('[Daemon] Queued AskUser set asked again after a failed record', {
        sessionId,
      });
    }
  }

  /**
   * Whether this worker takes an automation's event for `sessionId`: the
   * session is the current one, and no request that replaces the current
   * session has been read and not yet answered. Such a request makes its
   * session current many awaits before it answers, or fails and leaves the
   * current one in place.
   */
  private takesEventsFor(sessionId: string): boolean {
    return (
      sessionId === this.sessionController.getSessionId() &&
      !getSessionService().isSessionSwitchPending()
    );
  }

  /**
   * Whether the turn of an item bound to one session can no longer start
   * there. A load may have completed while the turn was prepared, so the
   * session read for the turn and the one current now must both still be
   * its owner. A load still in flight stops an event too: the turn would
   * store its prompt in the session that load makes current.
   */
  private hasLeftOwnSession(
    item: DrainableQueuedItem,
    turnSessionId: string | null
  ): boolean {
    return (
      isBoundElsewhere(item, turnSessionId) ||
      isBoundElsewhere(item, this.sessionController.getSessionId()) ||
      (item.kind === 'session_event' && !this.takesEventsFor(item.sessionId))
    );
  }

  /**
   * Keeps session-owned queued state to the session being initialized or
   * loaded: another session's queued AskUser sets, requests and records, and
   * the forwarded copies of its owed completions, leave this process with it.
   * Such a copy leaves no outcome under its id, so its producer delivers it
   * again.
   */
  private retainQueuedSession(sessionId: string): void {
    if (this.queuedAskUserRestored?.sessionId !== sessionId) {
      this.queuedAskUserRestored = undefined;
    }
    retainQueuedAskUserSession(sessionId);
    this.protocolAdapter.dropQueuedAskUserRequestsOutsideSession(sessionId);
    this.messageQueue = this.messageQueue.filter(
      (item) => item.kind !== 'ask_user_record' || item.sessionId === sessionId
    );
    for (const copy of this.drainQueuedMessagesMatching(
      (item) => item.kind === 'message' && isBoundElsewhere(item, sessionId)
    )) {
      this.withdrawUnreadItem(copy);
    }
    for (const [toolCallId, receipted] of this.receiptedQueuedAskUserRecords) {
      if (receipted.sessionId !== sessionId) {
        this.receiptedQueuedAskUserRecords.delete(toolCallId);
      }
    }
    for (const [toolCallId, countedIn] of this
      .countedQueuedAskUserResolutions) {
      if (countedIn !== sessionId) {
        this.countedQueuedAskUserResolutions.delete(toolCallId);
      }
    }
  }

  /**
   * Asks the queued sets a loaded session leaves pending that no client can
   * answer here already (a restarted process, a session switch, or a request
   * the daemon failed), and writes the records whose receipts it holds
   * without them. The first load of the session in this process reads them
   * from its transcript; a reload reads them from what this process kept.
   */
  private async restoreQueuedAskUserSets(
    sessionId: string,
    loadedMessages: readonly FactoryDroidMessage[]
  ): Promise<void> {
    this.retainQueuedSession(sessionId);
    if (
      this.queuedAskUserRestored?.sessionId === sessionId &&
      this.queuedAskUserRestored.receiptFailures ===
        this.queuedAskUserReceiptFailures
    ) {
      this.askUnaskedQueuedAskUserSets(
        sessionId,
        getPendingQueuedAskUserSets(sessionId)
      );
      this.queueUndeliveredQueuedAskUserRecords(sessionId, [
        ...this.receiptedQueuedAskUserRecords.values(),
      ]);
      return;
    }
    // Whether the session offers queued sets now does not decide restoring:
    // one asked while it did is still owed to the agent after the flag turns
    // off or reads differently. The scan reads the whole transcript, so a
    // session that does not offer them scans only when its loaded history
    // shows a queued set.
    if (
      !isQueuedAskUserOffered(sessionId) &&
      !historyShowsQueuedAskUserSets(loadedMessages)
    ) {
      return;
    }
    const transcriptPath =
      getSessionService().getSessionTranscriptPath(sessionId);
    if (!transcriptPath) return;
    const receiptFailures = this.queuedAskUserReceiptFailures;
    let calls;
    try {
      calls = await readQueuedAskUserCalls(transcriptPath);
    } catch (error) {
      logException(
        error,
        '[Daemon] Failed to read pending queued AskUser sets',
        { sessionId }
      );
      return;
    }
    if (this.sessionController.getSessionId() !== sessionId) return;
    this.queuedAskUserRestored = { sessionId, receiptFailures };
    this.askUnaskedQueuedAskUserSets(sessionId, calls.pending);
    this.queueUndeliveredQueuedAskUserRecords(
      sessionId,
      calls.undelivered.map((record) => ({
        sessionId,
        record,
        // Receipts keep who answered but not the calling client, and a load's
        // caller did not answer the question, so a recovered record's caller
        // is unknown.
        requestAttribution: undefined,
        respondedBy: calls.receiptAuthors.get(record.toolCallId),
        retried: false,
      }))
    );
  }

  /** Asks each pending set no client can answer and no response resolved. */
  private askUnaskedQueuedAskUserSets(
    sessionId: string,
    sets: readonly QueuedAskUserSet[]
  ): void {
    // A transcript read may predate a receipt or record written while it read.
    for (const set of sets) {
      if (
        getPendingQueuedAskUserSet(set.toolCallId)?.requestId === undefined &&
        !isQueuedAskUserSetResolved(set.toolCallId)
      ) {
        emitQueuedAskUserRequest(sessionId, set);
      }
    }
  }

  /**
   * Queues persist-only the session's receipted records that never followed
   * (a worker exit, a session switch, or a failed write before the
   * boundary): the model reads each with its next request, and none starts a
   * turn on its own.
   */
  private queueUndeliveredQueuedAskUserRecords(
    sessionId: string,
    receipted: readonly ReceiptedQueuedAskUserRecord[]
  ): void {
    const queued = this.queuedAskUserRecordIds();
    let restored = 0;
    for (const found of receipted) {
      // What this process holds for a record knows which client answered; a
      // receipt read back from the transcript does not.
      const entry =
        this.receiptedQueuedAskUserRecords.get(found.record.toolCallId) ??
        found;
      const { record } = entry;
      const messageId = getAskUserAnswerMessageId(record.toolCallId);
      if (getSessionService().hasPersistedMessage(messageId)) continue;
      // A record already queued is held too: its write may still fail, and
      // the retry and later reloads write it from what is held.
      if (queued.has(messageId)) {
        this.receiptedQueuedAskUserRecords.set(record.toolCallId, entry);
        continue;
      }
      this.queueQueuedAskUserRecord(
        sessionId,
        record.toolCallId,
        formatQueuedAskUserRecord(record),
        {
          wakesAgent: false,
          requestAttribution: entry.requestAttribution,
          respondedBy: entry.respondedBy,
        }
      );
      this.receiptedQueuedAskUserRecords.set(record.toolCallId, {
        ...entry,
        retried: false,
      });
      restored++;
    }
    if (restored === 0) return;
    logInfo('[Daemon] Queued AskUser records restored from their receipts', {
      sessionId,
      count: restored,
    });
    if (!this.isProcessing && !this.activeCompaction) {
      void this.processRequestQueue();
    }
  }

  /**
   * Refuse the turns this process delivers to itself that are not owed work
   * (a tool-catalog wake, a still-running reminder, a Script notice) and
   * that `refused` takes: reject their deliveries and drop their copies.
   */
  private refuseSelfDeliveries(
    refused: (delivery: CompletionDelivery) => boolean
  ): void {
    const discarded = new MetaError(
      'Queued background completion discarded by interrupt'
    );
    for (const delivery of [...this.pendingCompletionDeliveries.values()]) {
      if (delivery.owedTo === undefined && refused(delivery)) {
        this.settleCompletionDelivery(delivery, discarded);
      }
    }
  }

  /**
   * Drain queued ADD_USER_MESSAGE requests on interrupt and emit a
   * QUEUED_MESSAGES_DISCARDED notification naming every drained request and
   * listing, in queue order, the ones {@link stoppedPromptDisposition} hands
   * back. A prompt it persists stays queued as a persist-only message
   * instead, and owed background completions stay queued for the turn that
   * follows the stop.
   */
  private drainQueueAndNotify(): void {
    // The other turns this process delivers to itself are neither owed work
    // nor the user's steering: refuse them all before the drain, so the
    // discarded-steering notice never carries them and no delivery waits
    // forever on a turn that will never run.
    this.refuseSelfDeliveries(() => true);
    if (this.messageQueue.length === 0) return;

    // A prompt the stop persists is no reason for Stop to start another
    // turn. It stays queued as a persist-only message, in its place and
    // without a placement, so the interrupted turn's successor records it
    // with its attribution the way daemon-owned notices already are.
    this.messageQueue = this.messageQueue.map((item) => {
      if (
        !isDrainableQueuedItem(item) ||
        item.request.params.skipAgentLoop ||
        stoppedPromptDisposition(item.request.params) !==
          StoppedPromptDisposition.Persist
      ) {
        return item;
      }
      const { queuePlacement: _queuePlacement, ...params } =
        item.request.params;
      return {
        ...item,
        request: {
          ...item.request,
          params: { ...params, skipAgentLoop: true },
        },
      };
    });

    // Persist-only messages are daemon-owned context such as launch and branch
    // notices, not user steering. Keep them queued so the interrupted turn's
    // successor records them instead of restoring their hidden text as a draft.
    const drained = this.drainInterruptibleQueuedMessages();
    for (const { request } of drained) {
      this.releaseAdmittedTurn(request.params.messageId, request.admission);
    }
    // No client queued an automation's event, so no notice names it.
    const drainedMessages = drained.flatMap((item) =>
      item.kind === 'session_event' ? [] : [item.request]
    );

    if (drainedMessages.length === 0) return;

    const steeringMessages = drainedMessages.filter(
      (drainedMessage) =>
        stoppedPromptDisposition(drainedMessage.params) ===
        StoppedPromptDisposition.HandBack
    );
    logInfo('[Daemon] JSON-RPC drained queued messages on interrupt', {
      count: drainedMessages.length,
      totalMessages: steeringMessages.length,
    });

    agentEventBus.emit(AgentEvent.QueuedMessagesDiscarded, {
      drainedRequestIds: drainedMessages.map(
        (drainedMessage) => drainedMessage.id
      ),
      messages: steeringMessages.map((drainedMessage) => ({
        requestId: drainedMessage.id,
        text: drainedMessage.params.text.trim(),
      })),
    });
  }

  /**
   * Execute a validated JSON-RPC request.
   *
   * Returns whether the handler completed without error. A client-driven run
   * ignores this and reads the emitted error response instead; the synthesized
   * one-shot sequence needs it, because a failed `initialize_session` must not
   * be followed by a prompt for a session that was never created.
   */
  private async executeRequest(
    request: ClientRequest,
    requestAttribution: ClientRequestAttribution | undefined,
    turnSessionId: string | null
  ): Promise<boolean> {
    return await runWithAttribution(requestAttribution, () =>
      this.executeRequestInContext(request, turnSessionId)
    );
  }

  /**
   * `turnSessionId` is the session an add_user_message turn's outcomes are
   * recorded in, chosen by the caller before anything it awaited could switch
   * sessions; null for every other method.
   */
  private async executeRequestInContext(
    request: ClientRequest,
    turnSessionId: string | null
  ): Promise<boolean> {
    // Extract parent context from incoming request for trace propagation
    const incomingParentContext = (request._meta as TraceContextMeta)
      ?.traceparent
      ? OtelTracing.extractContext(request._meta as TraceContextMeta)
      : undefined;
    const execParentContext = getCliExecTraceContext();
    const parentContext = incomingParentContext ?? execParentContext;

    let succeeded = true;

    // Run within parent context so CLI spans become children of daemon spans
    await OtelTracing.runInContext(parentContext, async () => {
      // Tracked from arrival until the response below is written, so a
      // delegated turn that ends meanwhile keeps the host alive to send it.
      const settleSessionSwitch =
        request.method === DroidServerMethod.INITIALIZE_SESSION ||
        request.method === DroidServerMethod.LOAD_SESSION ||
        request.method === DroidServerMethod.LOAD_SESSION_PAGE
          ? getSessionService().beginSessionSwitch(request.params.sessionId)
          : undefined;
      try {
        this.workerLifecycle.open(request);
        const sessionId = tryExtractSessionId(request.params);
        // Session ids name files under the Factory home, some of them sourced
        // as shell code. An empty id names none: initialize_session replaces
        // it with a generated one.
        if (sessionId && !validateSessionId(sessionId)) {
          succeeded = false;
          this.emitError(request.id, {
            code: JsonRpcErrorCode.INVALID_PARAMS,
            message: 'Invalid sessionId',
          });
          return;
        }
        // A replaced session's id reaches hooks as a session id, so it takes
        // the same rule; a session cannot replace itself.
        const startCause =
          request.method === DroidServerMethod.INITIALIZE_SESSION
            ? request.params.startCause
            : undefined;
        if (
          startCause?.source === 'clear' &&
          (!validateSessionId(startCause.previousSessionId) ||
            startCause.previousSessionId === sessionId)
        ) {
          succeeded = false;
          this.emitError(request.id, {
            code: JsonRpcErrorCode.INVALID_PARAMS,
            message: 'Invalid startCause.previousSessionId',
          });
          return;
        }

        await OtelTracing.trace(
          SpanName.CLI_RPC_REQUEST,
          async (_span, rpcContext) => {
            switch (request.method) {
              case DroidServerMethod.INITIALIZE_SESSION: {
                // An empty id names no session: this start generates its own.
                const givenId = request.params.sessionId || generateUUID();
                await this.orgPolicyAdmission.admit(() =>
                  this.enteringGivenSession(
                    givenId,
                    request.params.heldBySender,
                    () => this.handleInitializeSession(request, givenId)
                  )
                );
                break;
              }

              case DroidServerMethod.LOAD_SESSION:
              case DroidServerMethod.LOAD_SESSION_PAGE:
                await this.orgPolicyAdmission.admit(() =>
                  this.enteringGivenSession(
                    request.params.sessionId,
                    request.params.heldBySender,
                    () => this.handleLoadSession(request)
                  )
                );
                break;

              case DroidServerMethod.ADD_USER_MESSAGE:
                if (!request.params.messageId) {
                  throw new MetaError(
                    'Accepted user message is missing its turn ID'
                  );
                }
                await this.processUserMessage(
                  {
                    ...request,
                    params: {
                      ...request.params,
                      messageId: request.params.messageId,
                    },
                  },
                  turnSessionId,
                  // Remote RPCs own their turn. The synthesized one-shot exec
                  // request has no remote parent, so attach its turn directly
                  // to cli.exec rather than rooting a second Factory trace.
                  incomingParentContext
                    ? rpcContext
                    : (execParentContext ?? rpcContext)
                );
                break;

              case DroidServerMethod.APPEND_MESSAGES:
                await this.handleAppendMessages(request);
                break;

              case DroidServerMethod.RESOLVE_QUEUED_USER_MESSAGE:
                this.processResolveQueuedUserMessage(request);
                break;
              case DroidServerMethod.CLEAR_ATTENTION_REQUEST:
                this.processClearAttentionRequest(request);
                break;

              case DroidServerMethod.INTERRUPT_SESSION:
                await this.handleInterruptSession(request);
                break;

              case DroidServerMethod.CLOSE_SESSION:
                await this.handleCloseSession(request);
                break;

              // Routed here only once the worker has agreed to it.
              case DroidServerMethod.UNLOAD_SESSION:
                await this.closeSession(request);
                break;

              case DroidServerMethod.KILL_WORKER_SESSION:
                await this.handleKillWorkerSession(request);
                break;

              case DroidServerMethod.UPDATE_SESSION_SETTINGS:
                await this.handleUpdateSessionSettings(request);
                break;

              case DroidServerMethod.CHANGE_WORKING_DIRECTORY:
                await this.handleChangeWorkingDirectory(request);
                break;

              case DroidServerMethod.TOGGLE_MCP_SERVER:
                await this.handleToggleMcpServer(request);
                break;

              case DroidServerMethod.AUTHENTICATE_MCP_SERVER:
                await this.handleAuthenticateMcpServer(request);
                break;

              case DroidServerMethod.CLEAR_MCP_AUTH:
                await this.handleClearMcpAuth(request);
                break;

              case DroidServerMethod.ADD_MCP_SERVER:
                await this.handleAddMcpServer(request);
                break;

              case DroidServerMethod.REMOVE_MCP_SERVER:
                await this.handleRemoveMcpServer(request);
                break;

              case DroidServerMethod.LIST_MODELS:
                await this.handleListModels(request);
                break;

              case DroidServerMethod.LIST_MCP_REGISTRY:
                await this.handleListMcpRegistry(request);
                break;

              case DroidServerMethod.LIST_MCP_TOOLS:
                await this.handleListMcpTools(request);
                break;

              case DroidServerMethod.LIST_TOOLS:
                await this.handleListTools(request);
                break;
              case DroidServerMethod.REFRESH_CONNECTOR_TOOL_CATALOG: {
                await this.sessionController.refreshConnectorToolCatalog();
                this.protocolAdapter.emitResponse(request.id, {});
                break;
              }

              case DroidServerMethod.LIST_MCP_SERVERS:
                await this.handleListMcpServers(request);
                break;

              case DroidServerMethod.TOGGLE_MCP_TOOL:
                await this.handleToggleMcpTool(request);
                break;

              case DroidServerMethod.CANCEL_MCP_AUTH:
                await this.handleCancelMcpAuth(request);
                break;

              case DroidServerMethod.SUBMIT_MCP_AUTH_CODE:
                this.handleSubmitMcpAuthCode(request);
                break;

              case DroidServerMethod.SUBMIT_MCP_AUTH_ERROR:
                this.handleSubmitMcpAuthError(request);
                break;

              case DroidServerMethod.LIST_SKILLS:
                await this.handleListSkills(request);
                break;

              case DroidServerMethod.SET_SKILL_DISABLED:
                await this.handleSetSkillDisabled(request);
                break;

              case DroidServerMethod.LIST_COMMANDS:
                await this.handleListCommands(request);
                break;

              case DroidServerMethod.GET_CONTEXT_STATS:
                await this.handleGetContextStats(request);
                break;

              case DroidServerMethod.GET_CONTEXT_BREAKDOWN:
                await this.handleGetContextBreakdown(request);
                break;

              case DroidServerMethod.SUBMIT_BUG_REPORT:
                await this.handleSubmitBugReport(request);
                break;

              case DroidServerMethod.GET_REWIND_INFO:
                await this.handleGetRewindInfo(request);
                break;

              case DroidServerMethod.EXECUTE_REWIND:
                await this.handleExecuteRewind(request);
                break;

              case DroidServerMethod.COMPACT_SESSION:
                await this.handleCompactSession(request);
                break;

              case DroidServerMethod.GET_HANDOFF_SUMMARY:
                await this.handleGetHandoffSummary(request);
                break;

              case DroidServerMethod.SUMMARIZE_FOR_MEMBERS:
                await this.handleSummarizeForMembers(request);
                break;

              case DroidServerMethod.FORK_SESSION:
                await this.handleForkSession(request);
                break;

              case DroidServerMethod.RENAME_SESSION:
                await this.handleRenameSession(request);
                break;

              case DroidServerMethod.WARMUP_CACHE:
                await this.handleWarmupCache(request);
                break;

              case DroidServerMethod.KILL_BACKGROUND_PROCESS:
                await this.handleKillBackgroundProcess(request);
                break;

              case DroidServerMethod.ADD_MESSAGE_REACTION:
              case DroidServerMethod.REMOVE_MESSAGE_REACTION:
                this.handleMessageReaction(request);
                break;

              case DroidServerMethod.GET_BACKGROUND_WORK:
                this.protocolAdapter.emitResponse(request.id, {
                  backgroundWork: countOwedBackgroundWork(
                    request.params.sessionId
                  ),
                });
                break;

              default:
                // don't ever omit the request id here - the client
                // relies on it to correlate errors to requests
                this.emitError((request as ClientRequest).id, {
                  code: JsonRpcErrorCode.METHOD_NOT_FOUND,
                  message: `Unknown method: ${(request as ClientRequest).method}`,
                });
            }
          },
          {
            attributes: {
              [SpanAttribute.RPC_METHOD]: request.method,
              ...(sessionId != null
                ? { [SpanAttribute.SESSION_ID]: sessionId }
                : {}),
              // factory.session.origin is owned by the parent that
              // spawned this child; stamping here would double-count.
            },
            isExpectedError: (error) => error instanceof RequestRefusedError,
          }
        );
      } catch (error) {
        succeeded = false;
        const { ownerLossSignal } = this.workerLifecycle;
        if (ownerLossSignal.aborted && error === ownerLossSignal.reason) {
          logInfo(
            '[Daemon] JSON-RPC request abandoned after owner disconnect',
            {
              method: request.method,
            }
          );
        } else if (!(error instanceof RequestRefusedError)) {
          logException(error, '[Daemon] JSON-RPC error processing request');
        }
        let queued: DrainableQueuedItem | null = null;
        if (request.method === DroidServerMethod.ADD_USER_MESSAGE) {
          const turnId = request.params.messageId;
          queued = turnId ? this.activeQueuedItem(turnId) : null;
          // A queued AskUser record is no turn anyone waits on, so a failure
          // stamps no outcome for it: its set stays pending and is asked again.
          if (turnId && queued?.kind !== 'ask_user_record') {
            await this.notifyAcceptedMessageFailure(error, {
              sessionId: turnSessionId,
              turnId,
              requests: queued && isTurnItem(queued) ? [queued.request] : [],
              unstarted: true,
            });
            // Commit the resting state after the failed turn's completion,
            // as sharedAgentRunner does for a turn that ran.
            this.commitRestingWorkingState();
          }
        }
        if (answersClient(queued)) {
          this.workerLifecycle.answer(request);
          this.emitRequestError(request.id, error);
        }
      } finally {
        this.workerLifecycle.settle(request);
        settleSessionSwitch?.();
      }
    });

    return succeeded;
  }

  private async notifyAcceptedMessageFailure(
    error: unknown,
    {
      sessionId,
      turnId,
      requests,
      unstarted,
    }: {
      sessionId: string | null;
      turnId: string;
      requests: readonly AcceptedAddUserMessageRequest[];
      unstarted?: boolean;
    }
  ): Promise<void> {
    // A sessionless failure has nowhere to store an outcome or a prompt.
    if (!sessionId) {
      for (const { params, admission } of requests) {
        this.releaseAdmittedTurn(params.messageId, admission);
      }
      return;
    }
    // The error goes first, as it does on every other failing path: a client
    // reads an error into the turn that is running now, so it must arrive
    // before the completion that ends this turn and moves the session on.
    agentEventBus.emit(AgentEvent.AgentError, {
      error,
      sessionId,
      ...(unstarted && { turnId, unstarted: true }),
    });
    try {
      const reason = classifyAgentTurnCompletionReason(error);
      await emitAgentTurnCompletedNotification({
        sessionId,
        reason,
        usageLimit:
          reason === AgentTurnCompletionReason.ModelUsageExhausted
            ? classifyAgentTurnUsageLimit(error)
            : undefined,
        turnId,
        ...(unstarted && { unstarted: true }),
        callbacks: {
          onTurnOutcome: (outcome) => this.settleAdmissions(requests, outcome),
        },
      });
    } catch (notificationError) {
      logException(
        notificationError,
        '[Daemon] JSON-RPC failed to emit accepted-message terminal notification',
        { sessionId }
      );
    }
  }

  // ============================================================================
  // REQUEST HANDLERS
  // ============================================================================

  private buildResolvedToolSelection(params: {
    modelId?: string;
    autonomyMode?: AutonomyMode;
    interactionMode?: DroidInteractionMode;
    specModeModelId?: string | null;
    /**
     * Additional tool opt-ins from session state. Each ID feeds the
     * corresponding tool's `isToolEnabled({ enabledToolIds })` gate and never
     * acts as a restrictive allowlist.
     */
    additiveToolIds?: string[];
    /** Restrictive: tools to remove; `resolveToolSelection` applies it. */
    disabledToolIds?: string[];
    /** Restrictive allowlist; `resolveToolSelection` applies it. */
    restrictToolIds?: string[];
    depth?: number;
  }) {
    // Interaction mode in force (or previewed by list_tools), with legacy
    // autonomyMode fallback; autonomy level does not filter protocol tools.
    const resolvedSettings = resolveInteractionSettingsWithLegacyFallback(
      {
        autonomyMode: params.autonomyMode,
        interactionMode: params.interactionMode,
      },
      undefined
    );
    // Unlike the exec CLI's `--spec-model` flag, the session's
    // `specModeModelId` is a persistent model preference (eagerly copied from
    // global settings at session creation), not a spec-mode activation signal.
    // Only an active Spec interaction mode may expose spec-mode tooling.
    const isSpecModeActive =
      resolvedSettings.interactionMode === DroidInteractionMode.Spec;

    return resolveToolSelection(
      {
        outputFormat: OutputFormat.Text,
        listTools: false,
        model: params.modelId,
        useSpec: isSpecModeActive,
        specModel: isSpecModeActive
          ? (params.specModeModelId ?? undefined)
          : undefined,
        // Persisted selectors may name tools that are not registered right
        // now (e.g. disconnected MCP tools). The resolver skips them instead
        // of throwing and still expands `mcp:server[/tool]` selectors, so
        // the persisted lists are passed raw and honored once tools return.
        disabledTools: params.disabledToolIds,
        restrictTools: params.restrictToolIds,
        depth: params.depth,
      },
      {
        allowCombinedToolOverrides: true,
        // Protocol tool additions always use additiveToolIds.
        additiveToolIds: params.additiveToolIds,
        persistEnabledSpecialTools: false,
        ignoreUnknownToolOverrides: true,
        ignoreUnknownRestrictTools: true,
        allToolsAtAnyAutonomy: true,
      }
    );
  }

  /**
   * Applies the protocol-level tool selection onto the session runtime
   * config: one-shot exec policy options when present, otherwise the
   * persisted session enable/disable/restrict fields.
   *
   * Public as the testable seam between protocol options and the exec
   * config singleton, which is otherwise only reachable through a full run.
   */
  applyProtocolToolSelection(params?: {
    skipPermissionsUnsafe?: boolean;
  }): void {
    const skipPermissionsUnsafe =
      params?.skipPermissionsUnsafe ??
      getExecRuntimeConfig().getSkipAllConfirmations();
    getExecRuntimeConfig().setSkipAllConfirmations(skipPermissionsUnsafe);

    if (this.oneShotParams) {
      getExecRuntimeConfig().setAllowedToolIdsProvider(
        createExecAllowedToolIdsProvider(
          this.oneShotParams.execToolPolicyOptions
        )
      );
      return;
    }

    const sessionService = getSessionService();
    const enabledToolIds = sessionService.getEnabledToolIds();
    const disabledToolIds = sessionService.getDisabledToolIds();
    // A non-empty persisted restrict list must keep the restriction active
    // even if every entry is currently unregistered (e.g. disconnected MCP
    // tools). resolveToolSelection skips unknown entries via
    // `ignoreUnknownRestrictTools` and collapses the allowlist to empty rather
    // than falling through to "unrestricted".
    // Daemon (Hackbot ADR-0003): an airgapped session's allowlist is never
    // open; it is the caller's list cut to the tiers its role allows.
    const restrictToolIds = isHackbotAirgapSession(sessionService)
      ? resolveAirgapRestrictToolIds(
          sessionService.getRestrictToolIds(),
          getMissionV2SessionTagMetadata(
            sessionService.getCurrentSessionTags()
          )?.kind
        )
      : sessionService.getRestrictToolIds();

    // Session `enabledToolIds` is always additive opt-in — each gated tool
    // turns itself on via its own isToolEnabled check. Only `disabledToolIds`
    // (subtractive) and `restrictToolIds` (restrictive allowlist) produce a
    // restrictive allowlist at the protocol layer.
    if (disabledToolIds.length === 0 && restrictToolIds.length === 0) {
      getExecRuntimeConfig().setAllowedToolIds(null);
      return;
    }

    const settings = this.sessionController.getSettings();
    const selection = this.buildResolvedToolSelection({
      modelId: settings.modelId,
      // Spec tooling follows the interaction mode in force (a run override
      // included), not the saved one the settings snapshot carries.
      autonomyMode: sessionService.getCurrentAutonomyMode(),
      interactionMode: sessionService.getInteractionMode(),
      specModeModelId: settings.specModeModelId,
      additiveToolIds: enabledToolIds,
      disabledToolIds,
      restrictToolIds,
      depth: getExecRuntimeConfig().getDepth(),
    });

    getExecRuntimeConfig().setAllowedToolIds(Array.from(selection.allowed));
  }

  private applyStructuredOutputFormat(
    outputFormat: InitializeSessionRequest['params']['structuredOutputFormat']
  ): void {
    if (outputFormat === undefined) {
      return;
    }
    configureStructuredOutputTool(outputFormat);
  }

  /**
   * Runs the request that gives this runner `sessionId` as one entry into
   * the session, made before anything the request changes: a refusal leaves
   * this runner's folder and MCP callbacks as they were.
   */
  private enteringGivenSession(
    sessionId: string,
    heldBySender: true | undefined,
    run: () => Promise<void>
  ): Promise<void> {
    if (heldBySender) {
      noteSessionHeldBySender(sessionId);
    }
    return enterSession(sessionId, run);
  }

  private async handleInitializeSession(
    request: InitializeSessionRequest,
    normalizedSessionId: string
  ): Promise<void> {
    const initializeStart = performance.now();
    let initializeOutcome = 'success';
    logInfo('[Daemon] JSON-RPC handling initialize_session', {
      droidRequestId: request.id,
      sessionId: request.params.sessionId,
      machineId: request.params.machineId,
      cwd: request.params.cwd,
    });

    if (request.params.fusion === true) {
      await this.assertFusionInitializeParams(request.params);
    }

    if (
      requestsSpecMode(request.params) &&
      refusesSpecMode(request.params.tags)
    ) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: SPEC_MODE_REFUSED_MESSAGE,
      });
      return;
    }

    // Track init so same-session loads wait for local creation.
    const trackingSessionId = request.params.sessionId;
    let resolveInit: (() => void) | undefined;
    let rejectInit: ((err: unknown) => void) | undefined;
    if (trackingSessionId) {
      const initPromise = new Promise<void>((resolve, reject) => {
        resolveInit = resolve;
        rejectInit = reject;
      });
      this.initializingSessions.set(trackingSessionId, initPromise);
      // Avoid unhandled rejection if no load awaits this.
      void initPromise.catch(() => {});
    }

    try {
      const parsedPreloads = (request.params.preloadToolIds ?? []).map(
        (raw) => ({ raw, selector: parseMcpToolSelector(raw) })
      );
      const malformedPreloads = parsedPreloads.flatMap(({ raw, selector }) =>
        selector ? [] : [raw]
      );
      if (malformedPreloads.length > 0) {
        throw new PreloadToolIdsError({
          [PreloadToolIdsRefusal.Malformed]: malformedPreloads,
        });
      }
      const preloads = parsedPreloads.flatMap(({ raw, selector }) =>
        selector ? [{ raw, selector }] : []
      );

      const {
        sessionId: requestSessionId,
        cwd,
        workspaceId,
        machineId,
        autonomyMode,
        interactionMode,
        autonomyLevel,
        modelId,
        reasoningEffort,
        systemPrompt,
        systemPromptOverride,
        subagentsInheritSystemPrompt,
        specModeModelId,
        specModeReasoningEffort,
        missionSettings,
        compactionThresholdCheckEnabled,
        decompSessionType,
        sessionLocation,
        sessionSource,
        sessionOriginHint,
        tags,
        privacyLevel,
        title,
        decompMissionId,
        additionalToolIds,
        enabledToolIds,
        disabledToolIds,
        restrictToolIds,
        toolExecutionMode,
        allowSubagentsInScripts,
        skipPermissionsUnsafe,
        mcpOAuthCallbackUri,
        blockOnStartupLoad,
        autoRejectPermissionRequests,
        disableBuiltinSkills,
        allowedSkills,
        droidShieldEnabled,
        sandboxProfile,
        hbCapToken,
        hbSandbox,
        hbStopHook,
        hbPreCompactHook,
        workstreamProfile,
        orchestratorCompactionTokenLimit,
        structuredOutputFormat,
        callingMetadata: explicitCallingMetadata,
        importedHistory,
        startCause,
        fusion,
        clientCapabilities,
      } = request.params;

      const normalizedMissionId =
        decompSessionType === DecompSessionType.Orchestrator
          ? (decompMissionId ?? normalizedSessionId)
          : decompMissionId;
      const normalizedTags =
        decompSessionType !== undefined && normalizedMissionId !== undefined
          ? upsertMissionSessionTag(tags, {
              role: decompSessionType,
              missionId: normalizedMissionId,
            })
          : tags;
      const taggedCallingMetadata = getSubagentCallingMetadata(normalizedTags);
      const missionMetadata = getMissionSessionTagMetadata(normalizedTags);
      const missionV2Metadata = getMissionV2SessionTagMetadata(normalizedTags);
      // Mission members hang off their orchestrator like v1 workers did, so
      // the backend can list a mission's agents by parent without a tag query.
      const callingMetadata = {
        ...(explicitCallingMetadata ?? {
          callingSessionId:
            taggedCallingMetadata.callingSessionId ??
            (missionMetadata?.role === DecompSessionType.Worker
              ? missionMetadata.missionId
              : undefined),
          callingToolUseId: taggedCallingMetadata.callingToolUseId,
        }),
        ...(missionV2Metadata?.kind === MissionV2SessionKind.Agent
          ? { callingSessionId: missionV2Metadata.missionId }
          : {}),
      };

      // The create moves the open session into the requested folder before
      // it can refuse the id, and nothing moves it back, so whether the id can
      // start there is asked first, as the create will ask it from there.
      const currentSessionId = this.sessionController.getSessionId();
      let existingSessionPath: string | null | undefined;
      if (requestSessionId && currentSessionId) {
        let folder: string | undefined;
        try {
          folder = cwd
            ? resolveWorkingDirectoryPath(cwd)
            : getAgentWorkingDirectory();
        } catch {
          // The create reports a folder it cannot resolve.
        }
        if (folder !== undefined) {
          existingSessionPath = await getSessionService().findTranscriptToAdopt(
            {
              sessionId: requestSessionId,
              cwd: folder,
              searchFrom: folder,
              importsHistory: Boolean(importedHistory),
            }
          );
        }
      }

      // Only direct fresh SDK starts enforce strict model selection; internal
      // child spawns (subagents, mission workers), same-ID joins, imported
      // copies, and automations keep legacy fallback.
      const isSameSessionJoin = Boolean(
        requestSessionId && currentSessionId === requestSessionId
      );
      const isStrictSdkSessionStart =
        getAttributedClientType() === ClientType.SDK &&
        !isSameSessionJoin &&
        !existingSessionPath &&
        !callingMetadata.callingSessionId &&
        !missionMetadata &&
        !missionV2Metadata &&
        !importedHistory &&
        sessionSource?.platform !== SessionPlatform.Automation &&
        sessionOriginHint !== SessionOrigin.Automation;
      const strictModelSelection = isStrictSdkSessionStart
        ? await this.sessionController.preflightStrictModelSelection({
            sessionId: requestSessionId,
            cwd,
            importedHistory,
            skipAdoptCheck: existingSessionPath === null,
            initialSettings: {
              ...(modelId !== undefined && { modelId }),
              ...(specModeModelId !== undefined && { specModeModelId }),
            },
          })
        : undefined;

      this.noticedToolsUnavailableServers.clear();

      // Select relay callbacks for remote sessions and loopback for local ones.
      await getMcpService().setRemoteCallbackUri(mcpOAuthCallbackUri);

      const hasDecoupledAutonomyFields = hasDecoupledInteractionSettings({
        interactionMode,
        autonomyLevel,
      });

      const startRows: FactoryDroidMessage[] = [];
      // Set when the create replaced the previous session. Then what the
      // request does not send is empty; otherwise it stays as the running or
      // adopted session has it.
      const start = { fresh: false };
      if (this.sessionController.getSessionId() !== normalizedSessionId) {
        getMissionMachineRemovalEnforcer().reset();
      }
      const resolvedSystemPrompt =
        systemPrompt ??
        (systemPromptOverride !== undefined &&
        SystemPromptConfigSchema.safeParse(systemPromptOverride).success
          ? systemPromptOverride
          : undefined);
      const createSessionStart = performance.now();
      const sessionId = await this.hookConfigWatch.hold(() =>
        this.sessionController
          .createSession({
            sessionId: normalizedSessionId,
            cwd,
            workspaceId,
            machineId,
            // The initialize wire field is a free string for back-compat; values
            // are always SessionLocation members in practice.
            sessionLocation: sessionLocation as SessionLocation | undefined,
            sessionSource,
            sessionOriginHint,
            tags: normalizedTags,
            ...(privacyLevel ? { privacyLevel } : {}),
            ...callingMetadata,
            title,
            enabledToolIds: mergeAdditionalToolIds({
              additionalToolIds,
              enabledToolIds,
            }),
            disabledToolIds,
            restrictToolIds,
            ...(this.oneShotParams && {
              runAutonomy: this.oneShotParams.runAutonomy,
            }),
            skipPermissionsUnsafe,
            autoRejectPermissionRequests: autoRejectPermissionRequests ?? false,
            ...(disableBuiltinSkills !== undefined
              ? { disableBuiltinSkills }
              : {}),
            ...(allowedSkills !== undefined ? { allowedSkills } : {}),
            ...(droidShieldEnabled !== undefined ? { droidShieldEnabled } : {}),
            ...(sandboxProfile !== undefined && {
              sandboxProfile,
              ...(hbCapToken !== undefined && { hbCapToken }),
              ...(hbSandbox !== undefined && { hbSandbox }),
              ...(hbStopHook !== undefined && { hbStopHook }),
              ...(hbPreCompactHook !== undefined && { hbPreCompactHook }),
            }),
            ...(workstreamProfile !== undefined && { workstreamProfile }),
            ...(orchestratorCompactionTokenLimit !== undefined && {
              orchestratorCompactionTokenLimit,
            }),
            importedHistory,
            startCause,
            hasActiveLiveTurn: () => this.hasActiveLiveTurn(),
            orgPolicyAsk: strictModelSelection?.orgPolicyAsk,
            onStartRow: (row) => {
              startRows.push(row);
            },
            onFreshStart: () => {
              start.fresh = true;
            },
            initialSettings: {
              ...(!hasDecoupledAutonomyFields &&
                autonomyMode !== undefined && { autonomyMode }),
              ...(interactionMode !== undefined && { interactionMode }),
              ...(autonomyLevel !== undefined && { autonomyLevel }),
              ...(modelId !== undefined && { modelId }),
              ...(reasoningEffort !== undefined && { reasoningEffort }),
              ...(specModeModelId !== undefined && { specModeModelId }),
              ...strictModelSelection?.models,
              ...(specModeReasoningEffort !== undefined && {
                specModeReasoningEffort,
              }),
              ...(missionSettings !== undefined && { missionSettings }),
              ...(compactionThresholdCheckEnabled !== undefined && {
                compactionThresholdCheckEnabled,
              }),
              ...(toolExecutionMode != null && { toolExecutionMode }),
              ...(allowSubagentsInScripts !== undefined && {
                allowSubagentsInScripts,
              }),
              ...(resolvedSystemPrompt !== undefined && {
                systemPrompt: resolvedSystemPrompt,
              }),
              ...(subagentsInheritSystemPrompt !== undefined && {
                subagentsInheritSystemPrompt,
              }),
              ...(fusion === true && {
                modelId: FUSION_PRESET.lead.modelId,
                reasoningEffort:
                  reasoningEffort ?? FUSION_PRESET.lead.reasoningEffort,
                fusion: true,
              }),
            },
          })
          .then((createdSessionId) => {
            recordRuntimeLatency(
              Metric.CLI_JSONRPC_INIT_CREATE_SESSION_LATENCY,
              createSessionStart,
              { outcome: 'success' }
            );
            return createdSessionId;
          })
          .catch((error) => {
            recordRuntimeLatency(
              Metric.CLI_JSONRPC_INIT_CREATE_SESSION_LATENCY,
              createSessionStart,
              { outcome: 'error' }
            );
            throw error;
          })
          .finally(() => {
            void getMissionMachineRemovalEnforcer().reconcile();
          })
      );
      recordNonBlockingAskUserDeclaration(sessionId, clientCapabilities);
      this.retainQueuedSession(sessionId);
      this.startupLoadOverride =
        blockOnStartupLoad === undefined
          ? undefined
          : { sessionId, block: blockOnStartupLoad };

      // Custom models are read from settings when this call starts, and
      // createSession is what prepares settings for the session's cwd.
      const availableModelsStart = performance.now();
      const availableModelsPromise = getAvailableModelsForResponse()
        .then((models) => {
          recordRuntimeLatency(
            Metric.CLI_JSONRPC_INIT_AVAILABLE_MODELS_LATENCY,
            availableModelsStart,
            { outcome: 'success' }
          );
          return models;
        })
        .catch((err) => {
          recordRuntimeLatency(
            Metric.CLI_JSONRPC_INIT_AVAILABLE_MODELS_LATENCY,
            availableModelsStart,
            { outcome: 'error' }
          );
          logWarn(
            '[Daemon] JSON-RPC failed to fetch available models during session creation, using defaults',
            {
              cause: err,
            }
          );
          return [] as Awaited<
            ReturnType<typeof getAvailableModelsForResponse>
          >;
        });
      // Registration reads the identity SessionService stamped on the session,
      // which covers a bare tag that arrived without one.
      if (hasMissionV2SessionTag(normalizedTags)) {
        await getSessionService().registerMissionV2SessionMetadata();
      }
      this.refreshMcpListeners();
      this.initModelWithCredentialNotice(
        resolveActiveModel(getSessionService())
      );

      const toolSelectionStart = performance.now();
      let toolSelectionOutcome = 'success';
      try {
        // Hosted agents do not inherit the parent's hydrated dynamic tools.
        // Join this scope's catalog before freezing a protocol allowlist.
        await this.ensureToolsReadyUnlessOwnerLost();
        this.applyStructuredOutputFormat(
          structuredOutputFormat === undefined && start.fresh
            ? null
            : structuredOutputFormat
        );
        this.applyProtocolToolSelection();
      } catch (error) {
        toolSelectionOutcome = 'error';
        throw error;
      } finally {
        recordRuntimeLatency(
          Metric.CLI_JSONRPC_INIT_TOOL_SELECTION_LATENCY,
          toolSelectionStart,
          { outcome: toolSelectionOutcome }
        );
      }

      const snapshotStart = performance.now();
      let snapshotOutcome = 'success';
      try {
        const snapshotService = getFileSnapshotService();
        await snapshotService.initialize();
        await snapshotService.startSession(sessionId);
      } catch (error) {
        snapshotOutcome = 'error';
        throw error;
      } finally {
        recordRuntimeLatency(
          Metric.CLI_JSONRPC_INIT_SNAPSHOT_LATENCY,
          snapshotStart,
          { outcome: snapshotOutcome }
        );
      }

      // Register SDK-provided MCP servers (mirrors ACP adapter pattern). A
      // fresh start without any replaces an earlier session's with none.
      // Daemon (Hackbot ADR-0003): an airgapped session registers none.
      const mcpServers =
        sandboxProfile === HACKBOT_AIRGAP_PROFILE
          ? []
          : (request.params.mcpServers ?? []);
      const mcpService = getMcpService();
      if (
        mcpServers.length > 0 ||
        (start.fresh && mcpService.hasClientMcpConfigs())
      ) {
        await mcpService.start();
        await mcpService.setMergedMcpConfigs(
          mergeJsonRpcMcpConfigs(mcpServers, {})
        );
        await mcpService.stopWatching();
      }

      if (preloads.length > 0) {
        // Whether a tool exists is known only once its server has listed
        // its tools live, so the answer waits for the named servers alone,
        // but no longer than the client waits for it: that clock started
        // before this worker was spawned, so the answer comes within half of
        // it, refusals included.
        const ownerLoss = this.workerLifecycle.ownerLossSignal;
        const notAfter = initializeStart + SESSION_INIT_TIMEOUT / 2;
        // This host starts MCP without the member's user servers (cloud),
        // which the first turn joins before it reads the catalog. The join
        // never rejects and its load finishes on its own, so the create
        // stops waiting for it at notAfter or owner loss.
        const joined = new AbortController();
        await Promise.race([
          getSettingsService().waitForUserCloudMcpServers(),
          sleep(
            Math.max(0, notAfter - performance.now()),
            AbortSignal.any([ownerLoss, joined.signal])
          ),
        ]);
        joined.abort();
        const listed = await Promise.all(
          preloads.map(({ selector }) =>
            mcpService.liveToolsFor(selector, { notAfter, signal: ownerLoss })
          )
        );
        ownerLoss.throwIfAborted();
        const offered = new Set(
          await getToolsOfferedAtStart(
            sessionId,
            listed.flatMap((tools) => tools ?? [])
          )
        );
        ownerLoss.throwIfAborted();
        const refused: Partial<Record<PreloadToolIdsRefusal, string[]>> = {};
        const loads = preloads.flatMap(({ raw }, index) => {
          const tools = listed[index];
          const loadable = tools?.filter((tool) => offered.has(tool)) ?? [];
          const kind =
            tools === undefined
              ? PreloadToolIdsRefusal.Unlisted
              : tools.length === 0
                ? PreloadToolIdsRefusal.Unknown
                : loadable.length === 0
                  ? PreloadToolIdsRefusal.Removed
                  : undefined;
          if (kind) (refused[kind] ??= []).push(raw);
          return loadable.map(exactSelector);
        });
        if (Object.keys(refused).length > 0) {
          throw new PreloadToolIdsError(refused);
        }
        getSessionService().loadDeferredTools(sessionId, loads);
      }

      const availableModels = await availableModelsPromise;
      const settings = this.sessionController.getSettings();
      this.subscribeToAssociatedPermissionRequests(sessionId);
      // Without imported history the answer is the rows the start reported
      // so far, read below with nothing awaited before the response: a notice
      // written later is an event after it, and a later hook row has no
      // event of its own, so a client gets it with its next load.
      const messageWindow = importedHistory
        ? getClientSessionSnapshotWindow(
            getConversationStateManager().getAllMessages(),
            {},
            (messageId) => getSessionService().hasPersistedMessage(messageId)
          )
        : { messages: startRows, hasOlderMessages: false };
      this.watchAvailableModels(availableModels);
      this.scheduleIdleOrgSettingsRefresh();

      const responseEmitStart = performance.now();
      let responseEmitOutcome = 'success';
      try {
        this.protocolAdapter.emitResponse(request.id, {
          sessionId,
          hostId: this.sessionController.getSessionHostId(),
          session: {
            messages: messageWindow.messages.map(projectProgressUpdatesAsText),
            ...(title !== undefined && { title }),
          },
          ...(messageWindow.hasOlderMessages && { hasOlderMessages: true }),
          settings: this.toProtocolSessionSettings(settings),
          availableModels,
          ...(request.params.mcpServers && {
            mcpServers: request.params.mcpServers,
          }),
          enforcesQueueOwnership: true,
          ...callingMetadata,
        });
      } catch (error) {
        responseEmitOutcome = 'error';
        throw error;
      } finally {
        recordRuntimeLatency(
          Metric.CLI_JSONRPC_INIT_RESPONSE_EMIT_LATENCY,
          responseEmitStart,
          { outcome: responseEmitOutcome }
        );
      }

      logInfo('[Daemon] JSON-RPC session initialized', { sessionId });
      this.registerSessionTurnHost(sessionId);
      // Detached: the client is reading the response, so the first turn's
      // catalog and skills are built in that window instead of on its
      // critical path. A failure only costs the eager build; the turn then
      // builds read-through as before.
      if (!this.isUnattendedConfigSession())
        void prepareSessionTurnContext(sessionId).catch((error: unknown) => {
          logWarn(
            '[Daemon] JSON-RPC failed to prepare the session turn context',
            {
              sessionId,
              cause: error,
            }
          );
        });
      void this.emitCurrentMcpStatus();
      this.replayToolsUnavailableNotices();
      resolveInit?.();
    } catch (error) {
      initializeOutcome =
        error instanceof RequestRefusedError ? 'refused' : 'error';
      rejectInit?.(error);
      throw error;
    } finally {
      if (trackingSessionId) {
        // Clear only this init attempt.
        const currentPromise = this.initializingSessions.get(trackingSessionId);
        if (currentPromise && resolveInit) {
          this.initializingSessions.delete(trackingSessionId);
        }
      }
      recordRuntimeLatency(
        Metric.CLI_JSONRPC_INITIALIZE_SESSION_LATENCY,
        initializeStart,
        { outcome: initializeOutcome }
      );
    }
  }

  private async handleLoadSession(
    request: LoadSessionRequest | LoadSessionPageRequest
  ): Promise<void> {
    const loadStart = performance.now();
    let loadOutcome = 'error';
    try {
      if (await this.loadSession(request)) loadOutcome = 'success';
    } finally {
      recordRuntimeLatency(Metric.CLI_JSONRPC_LOAD_SESSION_LATENCY, loadStart, {
        outcome: loadOutcome,
      });
    }
  }

  /** Resolves false when it refused the load in place of answering it. */
  private async loadSession(
    request: LoadSessionRequest | LoadSessionPageRequest
  ): Promise<boolean> {
    // A start published before here went to that moment's listeners only.
    const hooksBefore = new Set(this.protocolAdapter.runningHooks.keys());
    if (request.params.sessionId !== this.sessionController.getSessionId()) {
      this.configPullWait?.abort();
      this.preTurnWait?.abort();
    }
    logInfo('[Daemon] JSON-RPC handling load_session', {
      droidRequestId: request.id,
      sessionId: request.params.sessionId,
    });
    const {
      sessionId,
      mcpOAuthCallbackUri,
      autoRejectPermissionRequests,
      disableBuiltinSkills,
      additionalToolIds,
      enabledToolIds,
      disabledToolIds,
      structuredOutputFormat,
    } = request.params;

    // MCP notice dedup state is per-session; clear it so a previously
    // initialized session's suppressed notice cannot leak into the loaded one.
    this.noticedToolsUnavailableServers.clear();

    // Serialize with any in-flight init for this session.
    const pendingInit = this.initializingSessions.get(sessionId);
    if (pendingInit) {
      try {
        await OtelTracing.traceSessionLoadPhase(
          SessionLoadPhase.InitializeWait,
          () => pendingInit
        );
      } catch (error) {
        logWarn(
          '[Daemon] JSON-RPC initialize_session failed before load_session; continuing',
          { sessionId, cause: error }
        );
      }
    }

    // Update callback ownership (may change on reconnect from another surface).
    await getMcpService().setRemoteCallbackUri(mcpOAuthCallbackUri);

    if (this.sessionController.getSessionId() !== sessionId) {
      getMissionMachineRemovalEnforcer().reset();
    }
    // Before the load, so the tool catalog it leads to is built for every
    // client that has opened the session, this one included.
    recordNonBlockingAskUserDeclaration(
      sessionId,
      request.params.clientCapabilities
    );
    // Load session via controller (sets up settings sync, changes directory, loads mission state)
    const loadedSession = await this.hookConfigWatch
      .hold(() =>
        this.sessionController.loadSession({
          sessionId,
          loadAllMessages: request.params.loadAllMessages,
          sessionOriginHint: request.params.sessionOriginHint,
          autoRejectPermissionRequests: autoRejectPermissionRequests ?? false,
          ...(disableBuiltinSkills !== undefined
            ? { disableBuiltinSkills }
            : {}),
          sessionSource: request.params.sessionSource,
          sessionLocation: request.params.sessionLocation,
          hasActiveLiveTurn: () => this.hasActiveLiveTurn(),
        })
      )
      .finally(() => {
        void getMissionMachineRemovalEnforcer().reconcile();
      });

    // Custom models are read from settings when this call starts, and
    // loadSession is what prepares settings for the session's cwd.
    const modelsSentBeforeRead = this.sentAvailableModels;
    const availableModelsPromise = getAvailableModelsForResponse().catch(
      (err) => {
        logWarn(
          '[Daemon] JSON-RPC failed to fetch available models during session load, using defaults',
          {
            cause: err,
          }
        );
        return [] as Awaited<ReturnType<typeof getAvailableModelsForResponse>>;
      }
    );
    this.refreshMcpListeners();
    this.initModelWithCredentialNotice(resolveActiveModel(getSessionService()));

    const mergedAdditionalToolIds = mergeAdditionalToolIds({
      additionalToolIds,
      enabledToolIds,
    });
    if (
      mergedAdditionalToolIds !== undefined ||
      disabledToolIds !== undefined
    ) {
      this.sessionController.setToolSelectionOverrides({
        enabledToolIds: mergedAdditionalToolIds,
        disabledToolIds,
      });
    }

    await OtelTracing.traceSessionLoadPhase(SessionLoadPhase.ToolsReady, () =>
      this.ensureToolsReadyUnlessOwnerLost()
    );
    this.applyStructuredOutputFormat(structuredOutputFormat);
    this.applyProtocolToolSelection();

    // Initialize file snapshot tracking for the loaded session so that
    // get_rewind_info / execute_rewind don't crash with
    // "FileSnapshotService not initialized" (FAC-20547).
    const snapshotService = getFileSnapshotService();
    await snapshotService.initialize();
    await snapshotService.startSession(sessionId);

    // Register SDK-provided MCP servers (mirrors ACP adapter pattern).
    // Daemon (Hackbot ADR-0003): an airgapped session registers none.
    if (
      request.params.mcpServers &&
      request.params.mcpServers.length > 0 &&
      !isHackbotAirgapSession()
    ) {
      const mcpService = getMcpService();
      await OtelTracing.traceSessionLoadPhase(
        SessionLoadPhase.ClientMcpServers,
        () => mcpService.start()
      );
      const clientConfigs = mergeJsonRpcMcpConfigs(
        request.params.mcpServers,
        {}
      );
      await OtelTracing.traceSessionLoadPhase(
        SessionLoadPhase.ClientMcpServers,
        () => mcpService.setMergedMcpConfigs(clientConfigs)
      );
      await mcpService.stopWatching();
    }

    const readModels = await OtelTracing.traceSessionLoadPhase(
      SessionLoadPhase.AvailableModels,
      () => availableModelsPromise
    );
    // A mission orchestrator's restore record lives in the mission directory;
    // read it so the loaded settings report hasPendingStandardRestore correctly.
    await hasPendingStandardRestore({
      sessionId,
      sessionService: getSessionService(),
    });
    this.subscribeToAssociatedPermissionRequests(sessionId);
    await OtelTracing.traceSessionLoadPhase(
      SessionLoadPhase.AskUserRestore,
      () => this.restoreQueuedAskUserSets(sessionId, loadedSession.messages)
    );
    this.scheduleIdleOrgSettingsRefresh();

    const turnId = request.params.agentTurnOutcomeTurnId;
    const agentTurnOutcome = turnId
      ? await OtelTracing.traceSessionLoadPhase(
          SessionLoadPhase.TurnOutcome,
          () => getSessionService().readAgentTurnOutcome({ sessionId, turnId })
        )
      : undefined;
    const reactionsRecordedBeforeRead =
      this.recordedMessageReactions.get(sessionId);
    const readReactions = await OtelTracing.traceSessionLoadPhase(
      SessionLoadPhase.MessageReactions,
      () => getSessionService().getMessageReactions()
    );

    const publishesPage =
      request.method === DroidServerMethod.LOAD_SESSION_PAGE;
    // A page's mission is the load's last await. A mission notification
    // published while the files were read may describe a write the read
    // missed, so the read repeats until none was. Every emitter writes its
    // file before it emits, so a notification published before a read began
    // describes what that read sees.
    let missionSnapshot = loadedSession.missionSnapshot;
    if (
      publishesPage &&
      loadedSession.decompSessionType === DecompSessionType.Orchestrator
    ) {
      const missionSessionId = loadedSession.decompMissionId ?? sessionId;
      let published: number;
      do {
        published = this.protocolAdapter.missionNotificationsPublished;
        const read = await OtelTracing.traceSessionLoadPhase(
          SessionLoadPhase.MissionState,
          () => loadMissionStateWithDetails(missionSessionId)
        );
        missionSnapshot = read.success ? read.data : null;
      } while (
        this.protocolAdapter.missionNotificationsPublished !== published
      );
    }

    // The cut. Nothing awaits from here until the result is written, so a
    // page holds the session as it is where the page enters the notification
    // stream.
    const latestAgentTurnOutcome =
      this.readIdleLatestAgentTurnOutcome(sessionId);
    // The worker owns only its current conversation, request queue and settings.
    // Do not mix a saved load result with the worker that replaced it.
    const current = readSessionForReply({ ...loadedSession, missionSnapshot });
    if (!current) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.REQUEST_CANCELLED,
        message:
          'Another session became current before this load could finish.',
      });
      return false;
    }
    // Any service or process may have written the mission's state since the
    // load read it, so the reply carries the state file as it is now. A
    // mission with no state file keeps the load's snapshot.
    const mission = current.missionSnapshot;
    const saved =
      mission &&
      getMissionFileService(
        current.decompMissionId ?? current.sessionId
      ).readStateSync();
    if (mission && saved) {
      current.missionSnapshot = { ...mission, state: saved.state };
    }
    // Persisted subagent tool-use summaries so the Task renderer can show real
    // counts after child sessions close or the parent session reloads, and a
    // Task child's own record so a client attaching to it settles its status
    // even when the child's completion was broadcast before the attach. Read
    // before the resume below is queued: a ledger that cannot be read fails
    // the load, and a resume queued by a failed load is never started.
    const invocations = getLoadSessionInvocationSummaries(sessionId);
    const queuesPendingToolResume =
      this.hasResumablePendingTools() && !this.isResumePendingToolsActive();
    if (queuesPendingToolResume) {
      // Push onto the same queue user messages use so replay goes through one
      // ordered state machine (avoids the prior fire-and-forget +
      // isAgentLoopInProgress race).
      this.messageQueue.push({
        kind: 'resume_pending_tools',
        requestAttribution: getClientRequestAttribution(),
      });
      // The snapshot reports this state, so the queue's resting commit is a
      // real transition however the replay ends, including when it never
      // starts. A live turn keeps its own state.
      if (this.sessionController.getWorkingState() === DroidWorkingState.Idle) {
        this.sessionController.setWorkingState(DroidWorkingState.ExecutingTool);
      }
    }

    // A list the watch pushed since this load read its own came from later
    // settings and is ahead of a page in the stream, so a page carries it. A
    // reply carries the list the load read. The watch records what the
    // result carries, routed pick included, so a change after it is pushed.
    const availableModels =
      publishesPage &&
      this.sentAvailableModels !== modelsSentBeforeRead &&
      this.sentAvailableModels !== null
        ? this.sentAvailableModels.models
        : readModels;
    this.watchAvailableModels(availableModels);
    // A reaction request recorded since this load began its read took the
    // session's whole list after it, and what it changed was announced ahead
    // of a page, so a page carries that list. A reply carries the list the
    // load read.
    const recorded = this.recordedMessageReactions.get(sessionId);
    const messageReactions =
      publishesPage &&
      recorded !== reactionsRecordedBeforeRead &&
      recorded !== undefined
        ? recorded
        : readReactions;
    const result = OtelTracing.traceSessionLoadPhase(
      SessionLoadPhase.Reply,
      () =>
        this.loadSessionReply(request, {
          loadedSession: current,
          availableModels,
          agentTurnOutcome,
          latestAgentTurnOutcome,
          messageReactions,
          ...invocations,
        })
    );
    if (publishesPage) {
      const conversation = getConversationStateManager();
      const streaming = conversation.getStreamingAssistantMessage();
      const mcpStatus = this.mcpStatusHandle?.lastEmitted();
      this.protocolAdapter.emitSessionPage(request.id, {
        ...result,
        ...(streaming && { streaming }),
        ...(mcpStatus && { mcpStatus }),
        hiddenThroughMessageId: conversation.getUiRenderCutoff(),
        runningHooks: [...this.protocolAdapter.runningHooks.values()].filter(
          ({ hookId }) => !hooksBefore.has(hookId)
        ),
      });
      this.protocolAdapter.emitResponse(request.id, { accepted: true });
    } else {
      this.protocolAdapter.emitResponse(request.id, result);
    }
    // The result tells only its caller the session's working state, while
    // the daemon lists what working-state reports told it.
    this.protocolAdapter.reconcile();

    logInfo('[Daemon] JSON-RPC session loaded', { sessionId });
    this.registerSessionTurnHost(sessionId);
    // Runs once the loaded session is current, so its children's activity is
    // published for it, the loaded Idle's re-tell included. This worker is
    // the only recoverer of its background children. Only a hosting daemon's
    // registry proves a recorded child exited: a top-level stream exec embeds
    // a daemon that restarts empty.
    const recovery =
      getBackgroundTaskCompletionInjector().recoverParentBackgroundChildren(
        sessionId,
        getParentDeliveryEligibleTaskInvocationIds,
        { reconcileStale: getTuiDaemonAdapter().reachesHostingDaemon() }
      );
    this.backgroundChildRecoveries.add(recovery);
    void recovery.finally(() => {
      this.backgroundChildRecoveries.delete(recovery);
    });
    deliverUpdateStopExecuteCompletions(sessionId);
    void this.emitCurrentMcpStatus();
    this.replayToolsUnavailableNotices();

    if (queuesPendingToolResume && !this.isProcessing) {
      void this.processRequestQueue();
    }
    return true;
  }

  /** Reads the worker's live fields in the synchronous step that sends its reply. */
  private loadSessionReply(
    request: LoadSessionRequest | LoadSessionPageRequest,
    awaited: Pick<
      LoadSessionResult,
      'availableModels' | 'agentTurnOutcome' | 'latestAgentTurnOutcome'
    > &
      ReturnType<typeof getLoadSessionInvocationSummaries> & {
        loadedSession: LoadedSessionResult;
        messageReactions: NonNullable<LoadSessionResult['messageReactions']>;
      }
  ): LoadSessionResult {
    const { sessionId } = request.params;
    const { availableModels, agentTurnOutcome, messageReactions } = awaited;
    const { latestAgentTurnOutcome } = awaited;
    const { loadedSession, subagentInvocations, taskInvocation } = awaited;
    const settings = this.sessionController.getSettings();
    const currentCwd = getAgentWorkingDirectory();
    const pendingPermissions = this.protocolAdapter.getPendingPermissions();
    const pendingAskUserRequests =
      this.protocolAdapter.getPendingAskUserRequests();
    const pendingPickOptionsRequests =
      this.protocolAdapter.getPendingPickOptionsRequests();
    const queuedMessages = this.messageQueue.flatMap((item) =>
      item.kind === 'message'
        ? [{ requestId: item.request.id, ...item.request.params }]
        : []
    );

    // The oracle's rows for the session's Scripts still streaming.
    const scriptOracles = getScriptOracle().snapshot(sessionId);
    if (isWorkstreamDocCollabM2Enabled()) loadAttentionRequests(sessionId);

    const hasResumablePendingTools = this.hasResumablePendingTools();
    const reportedWorkingState = this.sessionController.getWorkingState();
    // An automation run whose Task children keep it running reports
    // ExecutingTool to the daemon in place of its own Idle, on load as in its
    // working-state notifications.
    const loadWorkingState =
      reportedWorkingState === DroidWorkingState.Idle &&
      getSessionService().isDaemonIdleHeld(sessionId)
        ? DroidWorkingState.ExecutingTool
        : reportedWorkingState;
    const workingState =
      loadWorkingState === DroidWorkingState.Authenticating
        ? DroidWorkingState.Thinking
        : loadWorkingState;

    const messageWindow = getClientSessionSnapshotWindow(
      cloneLiveSessionMessages(getConversationStateManager().getAllMessages()),
      request.params,
      (messageId) => getSessionService().hasPersistedMessage(messageId)
    );

    // Build result object
    const result: LoadSessionResult = {
      session: {
        messages: messageWindow.messages.map(projectProgressUpdatesAsText),
        title: loadedSession.title,
      },
      ...(request.params.agentTurnOutcomeTurnId && {
        agentTurnOutcome: agentTurnOutcome ?? null,
      }),
      ...(workingState === DroidWorkingState.Idle &&
        !this.isAgentLoopInProgress &&
        !hasResumablePendingTools &&
        latestAgentTurnOutcome !== undefined && { latestAgentTurnOutcome }),
      hasOlderMessages: messageWindow.hasOlderMessages,
      hostId: loadedSession.hostId,
      ...(loadedSession.updatedAt !== undefined && {
        updatedAt: loadedSession.updatedAt,
      }),
      settings: this.toProtocolSessionSettings(settings),
      availableModels,
      ...(request.params.mcpServers && {
        mcpServers: request.params.mcpServers,
      }),
      ...(pendingPermissions.length > 0 && { pendingPermissions }),
      ...(pendingAskUserRequests.length > 0 && { pendingAskUserRequests }),
      ...(pendingPickOptionsRequests.length > 0 && {
        pendingPickOptionsRequests,
      }),
      ...(scriptOracles && { scriptOracles }),
      ...(queuedMessages.length > 0 && { queuedMessages }),
      queuedMessagesSnapshot: this.getQueuedMessagesSnapshot(),
      enforcesQueueOwnership: true,
      ...(messageReactions.length > 0 && { messageReactions }),
      pendingAttentionRequests: getAttentionRequests(sessionId),
      // A client's own requests only: no client sent an event's hand-over.
      pendingMessageRequestIds: [...this.admittedTurnRequests.values()].flatMap(
        (admission) =>
          admission.kind === 'message' ? [admission.request.id] : []
      ),
      // True while a turn owns the session: its agent loop runs, or a
      // pending-tool replay is queued or running. Clients that predate
      // pendingMessageRequestIds read it as "a missing queued message was
      // drained into that turn", so an out-of-turn prompt or a manual
      // compaction reports false. A resting Idle reports false too: the loop
      // flag clears only after the turn's Idle commit, and the daemon-sdk
      // controller reads this flag when the state is Idle.
      isAgentLoopInProgress:
        workingState !== DroidWorkingState.Idle &&
        (this.isAgentLoopInProgress || hasResumablePendingTools),
      workingState,
      activity: reportedActivity(sessionId, loadWorkingState),
      backgroundWork: countOwedBackgroundWork(sessionId),
      backgroundProcesses: sessionBackgroundProcesses(sessionId),
      cwd: currentCwd,
      ...(loadedSession.callingSessionId && {
        callingSessionId: loadedSession.callingSessionId,
      }),
      ...(loadedSession.callingToolUseId && {
        callingToolUseId: loadedSession.callingToolUseId,
      }),
      tokenUsage: loadedSession.tokenUsage,
      inclusiveTokenUsage: loadedSession.inclusiveTokenUsage,
      ...(loadedSession.lastCallTokenUsage && {
        lastCallTokenUsage: loadedSession.lastCallTokenUsage,
      }),
      ...(loadedSession.contextUsageRatio !== undefined && {
        contextUsageRatio: loadedSession.contextUsageRatio,
      }),
      ...(loadedSession.decompSessionType && {
        decompSessionType: loadedSession.decompSessionType,
      }),
      ...(loadedSession.missionSnapshot && {
        mission: loadedSession.missionSnapshot,
      }),
      ...(subagentInvocations.length > 0 && { subagentInvocations }),
      ...(taskInvocation && { taskInvocation }),
    };
    return result;
  }

  /**
   * One resume lifecycle may be queued or running at a time. load_session can
   * run concurrently, so dedupe against both the queue and the item the
   * processor has already dequeued.
   */
  private isResumePendingToolsActive(): boolean {
    return (
      this.activeQueueItem?.kind === 'resume_pending_tools' ||
      this.messageQueue.some((item) => item.kind === 'resume_pending_tools')
    );
  }

  /**
   * Run resumeAgentWithSession synchronously within processRequestQueue.
   * Mirrors processUserMessage's lifecycle (interrupt latch, working state,
   * isAgentLoopInProgress flag) so subsequent queued user messages cleanly
   * follow once the resume completes.
   */
  private async processResumePendingTools(): Promise<void> {
    if (
      this.workerLifecycle.isShuttingDown ||
      !this.hasResumablePendingTools()
    ) {
      return;
    }
    this.markTurnStart();
    // Resume can be the first agent turn of a fresh worker process, so it
    // takes the same pre-turn org-policy join as processUserMessage. A
    // resumed pending-tools turn is not a user message, so it has no message
    // id to attribute the join or the gate to. The resume runs under the
    // session current once the join ends (a load_session can land mid-join),
    // so the sample is keyed when the step ends, as in prepareUserTurn.
    await recordPreTurnStep({
      step: PreTurnStep.OrgPolicyJoin,
      run: () => this.joinOrgPolicyBeforeTurn(undefined),
      labelsOf: (outcome) => ({
        sessionId: this.sessionController.getSessionId() ?? undefined,
        turnId: undefined,
        outcome,
      }),
    });
    if (this.workerLifecycle.isShuttingDown) {
      return;
    }
    // The resumed turn runs as the turn its pending executions came from, so
    // the gate resolves the connector catalog under that same key and the
    // resumed loop's build joins it.
    const turnId = resolveResumedTurnId();
    let mcpStatusWarning: McpStatusWarning | undefined;
    if (this.needsConfigPullBeforeTurn()) {
      const readiness = await this.awaitFirstTurnReadiness(turnId);
      if (!readiness.admitted) return;
      ({ mcpStatusWarning } = readiness);
    } else {
      mcpStatusWarning =
        await this.awaitMcpReadinessBeforeAgentTurnIfEnabled(turnId);
    }
    if (!this.beginAgentLoop()) {
      return;
    }

    try {
      await resumeAgentWithSession(
        {
          permissionHandler: this.permissionHandler,
          resolveSystemPrompt: () => this.getSystemPromptOverride(),
          getIdeClient: () => getAgentIdeClient() ?? undefined,
          getIdeState: () => getAgentIdeState() ?? this.ideState,
          turnId,
          mcpStatusWarning,
        },
        {
          onInterruptReady: (interruptFn) =>
            this.registerInterruptHandler(interruptFn),
          drainAllQueuedUserMessages: () => this.drainQueuedMessages(),
          drainEndOfLoopQueuedUserMessage: () =>
            this.drainEndOfLoopQueuedMessage(),
          onSubmittedMessageRefused: (refusal) =>
            this.releaseRefusedMessage(refusal),
          onTurnOpened: this.openRun,
          getTurnCompletion: (defaultReason, turnExit) =>
            this.getTurnCompletion(defaultReason, turnExit),
          getProcessStop: () => this.getProcessStop(),
          handOffSpecToClient: (payload, planningSessionId) =>
            this.handOffSpecToClient(payload, planningSessionId),
          onSpecHandoffSessionLoaded: () => this.applyProtocolToolSelection(),
          commitRestingWorkingState: () =>
            this.protocolAdapter.commitRestingWorkingState(),
        }
      );
    } catch (err) {
      logWarn('[Daemon] JSON-RPC resume on load_session failed', {
        cause: err,
        sessionId: this.sessionController.getSessionId() ?? undefined,
      });
    } finally {
      this.finishAgentLoop();
    }
  }

  /**
   * Synchronous: from here the load answers and registers this worker as the
   * session's turn host without yielding. An owed turn's delivery that ran in
   * a yield would find no host and hand the turn to a daemon instead.
   */
  private readIdleLatestAgentTurnOutcome(
    sessionId: string
  ): LoadSessionResult['latestAgentTurnOutcome'] {
    const sessionService = getSessionService();
    if (
      this.isAgentLoopInProgress ||
      this.sessionController.getWorkingState() !== DroidWorkingState.Idle ||
      sessionService.isDaemonIdleHeld(sessionId) ||
      this.hasResumablePendingTools()
    ) {
      return undefined;
    }
    // Best effort: a load never fails because this optional read did.
    try {
      const sessionPath = sessionService.getSessionTranscriptPath(sessionId);
      if (!sessionPath) return undefined;
      const record = readLastTranscriptRecordSync({
        sessionPath,
        recordType: 'agent_turn_outcome',
      });
      if (record === null) return null;
      const outcome = AgentTurnOutcomeSchema.safeParse(JSON.parse(record));
      return outcome.success ? outcome.data : undefined;
    } catch (error) {
      logWarn('[Daemon] Failed to read the latest agent turn outcome', {
        sessionId,
        cause: error,
      });
      return undefined;
    }
  }

  private hasResumablePendingTools(): boolean {
    return (
      getResumablePendingToolItems(
        getConversationStateManager(),
        hasSubagentSessionTag(
          getSessionService().getCurrentSessionTags?.() ?? []
        )
      ).items.length > 0
    );
  }

  private async processUserMessage(
    request: AcceptedAddUserMessageRequest,
    turnSessionId: string | null,
    factoryTraceParentContext?: Context
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC processing user message');
    this.ensureSessionInitialized();

    try {
      // Slash prompts read skill/custom-command contents during resolution,
      // before prepareUserTurn. Join Pull before taking that snapshot. An
      // unattended session joins its startup Pull before any turn, an
      // automation's event's included; what an event skips is only the join
      // a prompt that opens with an unregistered command waits for, since it
      // resolves no command.
      const kind = this.activeQueuedItem(request.params.messageId)?.kind;
      const unattendedJoin =
        !request.params.skipAgentLoop && this.needsConfigPullBeforeTurn();
      const refreshCommands =
        !unattendedJoin &&
        (await this.needsConfigPullForCommand(request.params, kind));
      if (refreshCommands)
        logInfo(
          '[Daemon] Prompt opens with an unknown command; joining configuration Pull',
          { sessionId: this.sessionController.getSessionId() ?? undefined }
        );
      const firstTurnReadiness =
        unattendedJoin || refreshCommands
          ? await this.awaitFirstTurnReadiness(
              request.params.messageId,
              lateToolCatalogTurnId(
                request.params.messageId,
                request.lateToolCatalogWake
              ),
              [request],
              { refreshCommands }
            )
          : undefined;
      if (firstTurnReadiness?.admitted === false) return;
      const resolved = await this.resolveDeferredUserMessageParams(
        request,
        kind
      );
      if (this.workerLifecycle.isShuttingDown) {
        return;
      }
      if (!resolved) {
        // Resolution already handed the prompt back and ended its admission,
        // so a reload does not report it pending. The error outcome below ends
        // its turn: as after a hook veto, a resend under the same stable id is
        // answered as that finished turn and not run.
        if (turnSessionId) {
          await emitAgentTurnCompletedNotification({
            sessionId: turnSessionId,
            reason: AgentTurnCompletionReason.Error,
            turnId: request.params.messageId,
            unstarted: true,
            callbacks: {
              onTurnOutcome: (outcome) =>
                this.settleAdmissions([request], outcome),
            },
          });
        }
        return;
      }
      await this.runResolvedUserMessage(request, resolved, {
        turnSessionId,
        factoryTraceParentContext,
        firstTurnReadiness,
      });
    } finally {
      this.discardPendingNotices();
    }
  }

  /**
   * The pre-turn window: the org-policy join, the check that the session
   * would save the prompt for the active organization, a mission agent
   * taking up its mission's model settings, the prompt-submit hooks, and
   * attachment preparation, each step but the check recorded when it ends.
   * load_session is dispatched outside the user-message queue, so the
   * current session can move while these await: each record names the
   * session current when its step ended, and the files and the turn name
   * the session read after image preparation and before file processing. A
   * load landing during processFileAttachments therefore leaves the
   * attachments record naming the newer session while the files and the
   * turn keep the one read. The prompt-submit hooks see `request` as sent,
   * and a veto, or a stop that reaches the hooks before one blocks, ends the
   * turn in `turnSessionId`, the session it started in. A veto hands back
   * `request` as sent, so a command comes back as typed rather than as its
   * expansion in `params`, and a stop does with it what
   * {@link stoppedPromptDisposition} says. Returns undefined when the turn
   * must not start; the steps that ran by then are already recorded.
   */
  private async prepareUserTurn(
    request: AcceptedAddUserMessageRequest,
    params: AcceptedAddUserMessageRequest['params'],
    turnSessionId: string | null
  ): Promise<PreparedUserTurn | undefined> {
    const { messageId, text, content, images, imagePaths, files } = params;
    const keysNow = () => ({
      sessionId: this.sessionController.getSessionId() ?? undefined,
      turnId: messageId,
    });
    // Authority join (join-at-consumption): the turn must run under hydrated
    // org policy, not the bounded provisional startup resolution, and the
    // join must happen in this worker process — the client-side join only
    // fixes the picker's view. It precedes the prompt-submit hooks because
    // hook matching is itself policy surface: it reads the org-mergeable
    // hook config and receives the pre-clamp permission mode. Bounded like
    // the renderlessExecRunner join; skipAgentLoop persistence stays
    // join-free.
    await recordPreTurnStep({
      step: PreTurnStep.OrgPolicyJoin,
      run: () => this.joinOrgPolicyBeforeTurn(messageId),
      labelsOf: (outcome) => ({ ...keysNow(), outcome }),
    });
    if (this.workerLifecycle.isShuttingDown) {
      return undefined;
    }
    if (this.missionAgentPickRecord) await this.missionAgentPickRecord;
    // After the join: a model switch is checked against the org's policy.
    const missionIdentity = getMissionV2SessionTagMetadata(
      getSessionService().getCurrentSessionTags()
    );
    if (missionIdentity?.kind === MissionV2SessionKind.Agent) {
      await recordPreTurnStep({
        step: PreTurnStep.MissionAgentSettings,
        run: () => this.adoptMissionAgentModelSettings(missionIdentity),
        labelsOf: (outcome) => ({ ...keysNow(), outcome }),
      });
      if (this.workerLifecycle.isShuttingDown) {
        return undefined;
      }
    }
    // The joins awaited, and a load may have replaced the session meanwhile.
    // A bound item that lost its session is admitted nowhere: the hooks
    // would read its text, and spend the stop a SessionStart hook left
    // pending, in a session it was never meant for.
    const item = this.activeQueuedItem(messageId);
    if (item && this.hasLeftOwnSession(item, turnSessionId)) {
      this.withdrawUnreadItem(item);
      return undefined;
    }
    const hookSessionId = this.sessionController.getSessionId() ?? 'unknown';
    // A queued AskUser record answers a tool call, so nothing admits it: no
    // hook decides on it, and its own save decides its organization.
    // Admission follows the join: whether an additional organization may
    // write depends on Cloud Sync, which hydrated policy can turn off.
    const decision = this.activeAskUserRecord(messageId)
      ? undefined
      : await this.admitPrompt(
          {
            sessionId: hookSessionId,
            prompt: request.params.text,
            hasImages:
              (content?.some(
                (block) => block.type === MessageContentBlockType.Image
              ) ??
                false) ||
              (images?.length ?? 0) > 0 ||
              (imagePaths?.length ?? 0) > 0,
            messageId,
            role: params.role,
            visibility: params.visibility,
            userMessageSource: params.userMessageSource,
          },
          { requestId: request.id, turnSessionId }
        );
    if (decision?.kind === 'stopped' && item && boundTo(item) !== undefined) {
      this.withdrawUnreadItem(item);
      return undefined;
    }
    if (decision && decision.kind !== 'admitted') {
      // Streaming, a veto's error, then Idle only after the durable completion.
      this.sessionController.setWorkingState(
        DroidWorkingState.StreamingAssistantMessage,
        { synthetic: true }
      );
      // What the sender gets back, and how the turn completes: decided here,
      // applied in the one stretch below.
      let handBack: { reason?: string } | undefined;
      let completion: () => TurnCompletion;
      switch (decision.kind) {
        case 'blocked':
          agentEventBus.emit(AgentEvent.AgentError, {
            error: new HookStopError(decision.reason, decision.noticeAppended),
            sessionId: hookSessionId,
            turnId: messageId,
            unstarted: true,
          });
          handBack = { reason: decision.reason };
          completion = () => ({
            reason: AgentTurnCompletionReason.PromptRejected,
          });
          break;
        case 'stopped': {
          const disposition = stoppedPromptDisposition(request.params);
          if (
            disposition === StoppedPromptDisposition.Persist &&
            !this.workerLifecycle.isShuttingDown &&
            answersClient(this.activeQueuedItem(messageId))
          ) {
            await this.persistWithoutTurn(
              request,
              undefined,
              turnSessionId ?? undefined
            );
          }
          handBack =
            disposition === StoppedPromptDisposition.HandBack ? {} : undefined;
          completion = () =>
            this.resolveTurnCompletion(AgentTurnCompletionReason.Cancelled);
          break;
        }
        case 'refused':
          // Shown unstored, as a turn shows a refused save: the session may
          // not take the notice either.
          showUnstoredSystemNotice(
            (action) => getConversationStateManager().updateAction(action),
            decision.refusal.message
          );
          agentEventBus.emit(AgentEvent.AgentError, {
            error: decision.refusal,
            sessionId: decision.turnSession.sessionId,
            userMessage: decision.refusal.message,
            turnId: messageId,
            unstarted: true,
          });
          completion = () => ({
            reason: AgentTurnCompletionReason.PromptRejected,
          });
          break;
        default:
          return assertNever(decision);
      }
      // Nothing awaits between this lifecycle read and the hand-back and
      // completion it guards, so no shutdown lands between them.
      if (!this.workerLifecycle.isShuttingDown) {
        if (decision.kind === 'refused') {
          // Released as a turn releases a message whose save it refused,
          // a completion delivery under its id included.
          this.releaseRefusedMessage(decision.refusal);
        } else if (answersClient(this.activeQueuedItem(messageId))) {
          this.stopPublishListeners(request.id);
          if (handBack) {
            this.handBackQueuedMessage(
              request.id,
              request.params.text,
              handBack.reason
            );
          }
          this.releaseAdmittedTurn(messageId, request.admission);
        }
        if (turnSessionId) {
          await emitAgentTurnCompletedNotification({
            sessionId: turnSessionId,
            ...completion(),
            turnId: messageId,
            unstarted: true,
            // A refusal stores no outcome, so a resend runs once the
            // session can take it.
            ...(decision.kind === 'refused'
              ? { refusals: [decision.refusal] }
              : {}),
            callbacks: {
              onTurnOutcome: (outcome) =>
                this.settleAdmissions([request], outcome),
            },
          });
        }
      }
      // Same ordering as a turn's finally in sharedAgentRunner: Idle only
      // after the durable completion, so no reader pairs an idle child with
      // a rejection it has not seen yet.
      this.commitRestingWorkingState();
      if (decision.kind === 'refused') {
        // The prompt's turn, for the delegated finish: it reads the stops
        // since, and finishes as after a turn that failed.
        this.markTurnStart();
        await this.finishDelegatedTurnIfOwed(
          decision.turnSession,
          decision.refusal
        );
      }
      return undefined;
    }
    if (this.workerLifecycle.isShuttingDown) {
      return undefined;
    }
    return await recordPreTurnStep({
      step: PreTurnStep.Attachments,
      run: async () => {
        const compressedImages = content
          ? []
          : await this.getImagesForLLM({ images, imagePaths });
        // File processing writes extracted PDF bytes under the session
        // directory, so an owner lost during image preparation stops here.
        if (this.workerLifecycle.isShuttingDown) {
          return undefined;
        }
        const sessionId = this.sessionController.getSessionId()!;
        return {
          sessionId,
          generation: getSessionService().getCurrentSessionGeneration(),
          prompt: text,
          content,
          mentions: params.mentions,
          hookContext: decision?.hookContext,
          compressedImages,
          processedFiles: await this.sessionController.processFileAttachments(
            sessionId,
            files
          ),
        };
      },
      labelsOf: keysNow,
    }).catch((error: unknown) => {
      // The client has shown this prompt streaming since it sent it, but only
      // a change of working state goes out, and no turn has changed the state.
      // Reporting the turn started lets the failure path's resting commit,
      // after the turn's completion, end it. Only a client's own message
      // streams on the client, a worker shutting down starts no turn, and a
      // state change goes out under the current session, which a load may
      // have replaced.
      if (
        turnSessionId &&
        this.sessionController.getSessionId() === turnSessionId &&
        !this.workerLifecycle.isShuttingDown &&
        answersClient(this.activeQueuedItem(messageId))
      ) {
        this.sessionController.setWorkingState(
          DroidWorkingState.StreamingAssistantMessage,
          { synthetic: true }
        );
      }
      throw error;
    });
  }

  /**
   * Admits a prompt as the work a stop interrupts: first whether its
   * session's organization refuses it ({@link organizationRefusal}), then its
   * prompt-submit hooks. A stop that reaches the check outranks its refusal,
   * as one that reaches the hooks first stops them. A stop that finds no
   * handler only latches, and the latch is read once the loop starts, after
   * the hooks answer: a hook still deciding would outlive the stop and its
   * late verdict would apply. No loop follows a stopped admission, so the
   * stop interrupts Scripts as one at idle does, those of the prompt's own
   * session: a load while the hooks decide replaces the current session but
   * not the one that was stopped.
   */
  private async admitPrompt(
    options: Omit<
      Parameters<typeof runUserPromptSubmitHooks>[0],
      'abortSignal'
    >,
    owner: {
      requestId: AcceptedAddUserMessageRequest['id'];
      turnSessionId: string | null;
    }
  ): Promise<PromptAdmission> {
    const admission = new AbortController();
    const stop = async (): Promise<void> => admission.abort();
    // A stop latched earlier in preparation stops the prompt before its
    // check, and its hooks before they spawn.
    this.registerInterruptHandler(stop);
    try {
      const refused = admission.signal.aborted
        ? undefined
        : await this.organizationRefusal({
            messageId: options.messageId,
            role: options.role,
            ...owner,
          });
      if (refused && !admission.signal.aborted) {
        return { kind: 'refused', ...refused };
      }
      return await runUserPromptSubmitHooks({
        ...options,
        abortSignal: admission.signal,
      });
    } finally {
      if (this.interruptAgent === stop) this.interruptAgent = null;
      // A stop latches its cause before it calls this handler, a queue
      // item's and a one-shot exec's main turn's alike. The main turn's
      // lands before any Script of its session runs.
      if (admission.signal.aborted && this.interruptReason !== undefined) {
        await this.interruptIdleSessionScripts(
          options.sessionId,
          this.interruptReason
        );
      }
    }
  }

  /**
   * The session ambient mode holds a message in, when it holds one: a
   * message a person typed in a multiplayer app conversation that the
   * decision model judged is not for Droid, an agent's message an
   * orchestrator can read on its next turn, or a top-level session's agent's
   * turn-failure notice, whose watch note wakes it. Each is stored without a
   * turn.
   * Messages steered into a running turn never get here, and neither do ones
   * admission could refuse, since a held message skips it.
   */
  private async getAmbientHoldSession(
    request: AcceptedAddUserMessageRequest
  ): Promise<TurnSession | undefined> {
    if (this.activeAskUserRecord(request.params.messageId)) return undefined;
    if (mayRefusePrompt()) return undefined;
    const sessionService = getSessionService();
    const sessionTags = sessionService.getCurrentSessionTags();
    if (hasBtwForkSessionTag(sessionTags)) {
      return undefined;
    }
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) return undefined;
    // Captured before the decision call: load_session runs outside the queue
    // and can switch sessions while the hold awaits.
    const holdSession: TurnSession = {
      sessionId,
      generation: sessionService.getCurrentSessionGeneration(),
    };
    const identity = sessionService.getMissionV2Identity();
    if (isHeldTopLevelAgentNotice(request.params, identity?.kind)) {
      // Unwatched, nothing else wakes the top-level session for the failure.
      const watched =
        identity !== undefined &&
        (await isWatchedByTopLevelSession({
          topLevelSessionId: identity.missionId,
          sessionId: request.params.sender.sessionId,
        }));
      return watched && !this.workerLifecycle.isShuttingDown
        ? holdSession
        : undefined;
    }
    const config = readAppAmbientConfig();
    if (!config) return undefined;
    if (isWorkstreamWakeCandidate(request.params)) {
      const gate = this.getWorkstreamWakeGate(sessionId);
      const mode = gate?.mode ?? AmbientMode.Off;
      if (!gate || mode === AmbientMode.Off) return undefined;
      const verdict = gate.admit({
        messageId: request.params.messageId,
        senderSessionId: request.params.sender.sessionId,
        text: request.params.text,
        agentTurnFailed: isAgentTurnFailedNotice(request.params),
      });
      // A shadow decision is only recorded, so the message does not wait for it.
      if (mode === AmbientMode.Shadow) return undefined;
      return (await verdict) === AmbientVerdict.Silent &&
        !this.workerLifecycle.isShuttingDown
        ? holdSession
        : undefined;
    }
    const missionKind = sessionService.getMissionV2Identity()?.kind;
    const { hold } = await evaluateAppAmbientGate({
      message: request.params,
      history: getConversationStateManager().getAllMessages(),
      sessionId,
      sessionKind:
        missionKind === MissionV2SessionKind.Orchestrator
          ? AppAmbientSessionKind.Orchestrator
          : missionKind === MissionV2SessionKind.Agent
            ? AppAmbientSessionKind.Agent
            : AppAmbientSessionKind.Session,
      droidBusy: false,
      config,
      sessionTags,
      callModel: createAppAmbientModelCall(sessionId),
    });
    return hold && !this.workerLifecycle.isShuttingDown
      ? holdSession
      : undefined;
  }

  /**
   * The wake gate for the orchestrator session `sessionId`, when it is the
   * current one; undefined otherwise. Created whatever the config says, so
   * messages deferred before the config went off or missing still wake the
   * orchestrator.
   */
  private getWorkstreamWakeGate(
    sessionId: string
  ): WorkstreamWakeGate | undefined {
    const sessionService = getSessionService();
    const identity = sessionService.getMissionV2Identity();
    const isOrchestrator =
      identity?.kind === MissionV2SessionKind.Orchestrator &&
      this.sessionController.getSessionId() === sessionId;
    if (this.workstreamWake?.sessionId === sessionId && isOrchestrator) {
      return this.workstreamWake.gate;
    }
    this.workstreamWake?.gate.dispose();
    this.workstreamWake = undefined;
    if (!isOrchestrator || !identity) return undefined;
    const gate = createWorkstreamWakeGate({
      sessionId,
      identity,
      readHistory: () => getConversationStateManager().getAllMessages(),
      onDeadline: (oldestMessageId) =>
        this.wakeForDeferredAgentMessages(sessionId, oldestMessageId),
    });
    this.workstreamWake = { sessionId, gate };
    return gate;
  }

  /**
   * Starts the orchestrator's turn for agent messages deferred past their
   * deadline. A running turn or queue drain ends first; it may already have
   * read them, which the gate checks again then.
   */
  private wakeForDeferredAgentMessages(
    sessionId: string,
    oldestMessageId: string
  ): void {
    const current = this.workstreamWake;
    if (
      current?.sessionId !== sessionId ||
      this.sessionController.getSessionId() !== sessionId ||
      this.workerLifecycle.isShuttingDown
    ) {
      return;
    }
    const busy =
      this.activeTurnSettledPromise ??
      (this.isProcessing ? this.requestQueueSettledPromise : undefined);
    if (busy) {
      void busy.then(() => {
        if (this.workstreamWake === current) current.gate.checkDeadline();
      });
      return;
    }
    this.admitBackgroundCompletionTurn(sessionId, {
      requestAttribution: undefined,
      messageId: getWorkstreamWakeDeadlineMessageId(oldestMessageId),
      text: wrapInSystemReminder(WORKSTREAM_DEADLINE_REMINDER_TEXT),
      role: MessageRole.User,
      visibility: MessageVisibility.LLMOnly,
    }).promise.catch((error: unknown) => {
      logWarn('[Daemon] Workstream wake deadline turn failed', {
        sessionId,
        cause: error,
      });
    });
  }

  /** Whether a load has replaced, or is replacing, `session`. */
  private isTurnSessionGone({ sessionId, generation }: TurnSession): boolean {
    return getSessionService().isSessionGone({ sessionId, generation });
  }

  /**
   * Stores a message ambient mode held as its turn would have, images and
   * files included, so later turns (and Send's) read them, then its notice.
   * Held messages are never slash commands, so there is no prompt to resolve.
   */
  private async holdForAmbientMode(
    request: AcceptedAddUserMessageRequest,
    publishSystemMessages: ResolvedUserMessage['publishSystemMessages'],
    holdSession: TurnSession
  ): Promise<void> {
    // A held message starts no turn, so it misses the flags refresh before
    // one; without this, a session that only gets held messages would keep
    // the ambient config it had at its last turn.
    void fetchFeatureFlags().catch((error: unknown) => {
      logWarn('[Daemon] Failed to refresh feature flags for a held message', {
        cause: error,
      });
    });
    // A session loaded during the decision or the attachment step would take
    // the message and its notice, so it goes back to the client unsent.
    if (this.isTurnSessionGone(holdSession)) {
      this.handBackAdmittedRequest(request);
      return;
    }
    const { text, content, images, imagePaths, files } = request.params;
    let attachments: Awaited<ReturnType<typeof this.prepareQueuedAttachments>>;
    try {
      attachments = await this.prepareQueuedAttachments({
        images,
        imagePaths,
        files,
      });
    } catch (error) {
      // Only a person's or an agent's message is held: neither gate passes a
      // completion or an AskUser record.
      this.handBackUnpreparedMessage(request, error);
      return;
    }
    if (this.isTurnSessionGone(holdSession)) {
      this.handBackAdmittedRequest(request);
      return;
    }
    const storedContent =
      attachments.images.length > 0 || attachments.files?.length
        ? buildUserMessageContentWithAttachedImageReminder({
            text,
            content,
            images: attachments.images,
            files: attachments.files,
            sessionTags: getSessionService().getCurrentSessionTags(),
          })
        : undefined;
    const stored = await this.persistStateOnlyMessage(
      request,
      publishSystemMessages,
      storedContent
    );
    // A held prompt is never published as a UserMessage, so it mirrors once
    // stored instead.
    const event = stored && toRemoteDelegationUserMessageEvent(request.params);
    if (event) mirrorStoredPrompt(holdSession.sessionId, event);
    // A deferred agent message reads to the orchestrator like a steered one,
    // so only a person's held message gets the notice and the reminder.
    if (request.params.sender === undefined) {
      await this.persistAmbientHeldNotice(request.params.messageId);
    } else if (
      stored &&
      request.params.sender.kind !== WORK_UPDATE_SENDER_KIND &&
      this.workstreamWake?.sessionId === holdSession.sessionId
    ) {
      this.workstreamWake.gate.recordDeferred({
        messageId: request.params.messageId,
        senderSessionId: request.params.sender.sessionId,
        text: request.params.text,
      });
      // The armed deadline reads as awaiting background work.
      this.protocolAdapter.reconcile();
    }
  }

  /**
   * The marker clients read to mark a held message, and the reminder that
   * tells Droid the message was not for it, so a later turn does not answer
   * it unasked. The marker is left out only when the org's app surface turns
   * notices off, so no client of any version shows it then. The reminder
   * always is. A config that went missing since the hold reads as the
   * schema's defaults.
   */
  private async persistAmbientHeldNotice(messageId: string): Promise<void> {
    if (!getSessionService().hasPersistedMessage(messageId)) return;
    const config =
      readAppAmbientConfig() ??
      DYNAMIC_CONFIG_SCHEMAS[MULTIPLAYER_AMBIENT_MODE].parse({});
    if (config.surfaces[AmbientSurface.App].showNotices) {
      persistSystem(
        (action) => getConversationStateManager().updateAction(action),
        AMBIENT_HELD_NOTICE_TEXT,
        MessageVisibility.UserOnly,
        { messageId: getAmbientHeldNoticeId(messageId) }
      );
    }
    await persistLlmOnlyReminder(
      (action) => getConversationStateManager().updateAction(action),
      wrapInSystemReminder(AMBIENT_HELD_REMINDER_TEXT),
      {
        sessionId: this.sessionController.getSessionId() ?? undefined,
        harnessReminder: HarnessReminder.AmbientHeld,
      }
    );
  }

  /**
   * Persists a message without running the agent, into the transcript and the
   * in-memory history the next turn reads. Returns whether this call added it
   * to that history. It does not for a row its session already stores, which
   * a retry of a held prompt names: the row stays as stored and the history
   * gains no second copy. Nor does it for a queued AskUser record its session
   * cannot take, which is not written, or when a session switched in while
   * the append ran, which keeps its own history. The message carries the
   * request id, which is how a client learns its queued copy was consumed. A
   * Ledger orchestrator's progress reminder follows a message it owes one
   * for, as it would in a turn, so the next turn sees the two together.
   */
  private async persistWithoutTurn(
    {
      id: requestId,
      params: {
        messageId,
        text,
        content,
        role = MessageRole.User,
        visibility = MessageVisibility.Both,
        userMessageSource,
        sender,
        author,
        mentions,
        docCommentThread,
        replyTo,
      },
    }: AcceptedAddUserMessageRequest,
    /** Overrides the content built from `text`/`content`, e.g. with attachments. */
    storedContent?: ContentBlock[],
    /** The session the message was taken in, when a load may have replaced it since. */
    owner?: string
  ): Promise<boolean> {
    const askUserRecord = this.activeAskUserRecord(messageId);
    if (askUserRecord && !this.isAskUserRecordWritable(askUserRecord)) {
      return false;
    }
    const sessionId = owner ?? this.sessionController.getSessionId();
    if (
      getSessionService().hasPersistedMessage(messageId, sessionId ?? undefined)
    ) {
      return false;
    }
    const messageContent = storedContent ??
      content ?? [{ type: MessageContentBlockType.Text, text } as const];
    const message: FactoryDroidMessage = {
      id: messageId,
      role,
      content: messageContent,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      visibility,
      ...(userMessageSource ? { userMessageSource } : {}),
      ...(sender ? { sender } : {}),
      ...(author ? { author } : {}),
      ...(mentions ? { mentions } : {}),
      ...(docCommentThread ? { docCommentThread } : {}),
      ...(replyTo ? { replyTo } : {}),
    };
    if (askUserRecord && this.refuseOversizedQueuedAskUserRecord(message)) {
      return false;
    }
    if (owner === undefined) {
      await getSessionService().appendMessage(message, { requestId });
    } else {
      const sessionPath = getSessionService().getSessionTranscriptPath(owner);
      if (sessionPath === null) {
        logWarn('[Daemon] Dropped a message: its session has no transcript', {
          sessionId: owner,
        });
        return false;
      }
      await getSessionService().appendMessageToSession(message, {
        sessionId: owner,
        sessionPath,
        id: messageId,
        meta: { requestId },
      });
    }
    if (this.sessionController.getSessionId() !== sessionId) return false;
    getConversationStateManager().updateAction({
      type: 'ADD_USER_MESSAGE',
      content: messageContent,
      id: messageId,
      role,
      visibility,
      ...(sender ? { sender } : {}),
      ...(author ? { author } : {}),
      ...(mentions ? { mentions } : {}),
      ...(docCommentThread ? { docCommentThread } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(userMessageSource ? { userMessageSource } : {}),
    });
    for (const reminder of getMessageReminders(
      getSessionService().getCurrentSessionTags(),
      message,
      { workstreamTasks: () => getSessionService().getWorkstreamTasks() }
    )) {
      if (
        !(await persistLlmOnlyReminder(
          (action) => getConversationStateManager().updateAction(action),
          reminder.text,
          {
            sessionId: sessionId ?? undefined,
            harnessReminder: reminder.harnessReminder,
          }
        ))
      ) {
        break;
      }
    }
    return true;
  }

  /**
   * Stores a message that runs no turn. No turn outcome will settle its
   * admission, so storing it does: a reload stops reporting it pending, and a
   * resend of its stable id confirms the stored row instead of running a
   * state-only command again. A held row is not appended again. A message its
   * session did not take publishes nothing and only ends its admission.
   * Returns whether this call stored it.
   */
  private async persistStateOnlyMessage(
    request: AcceptedAddUserMessageRequest,
    publishSystemMessages: ResolvedUserMessage['publishSystemMessages'],
    storedContent?: ContentBlock[]
  ): Promise<boolean> {
    const sessionId = this.sessionController.getSessionId();
    const alreadyStored = getSessionService().hasPersistedMessage(
      request.params.messageId
    );
    const stored =
      !alreadyStored && (await this.persistWithoutTurn(request, storedContent));
    const persisted = alreadyStored || stored;
    if (persisted) publishSystemMessages?.();
    if (persisted && sessionId) {
      this.markStableTurnCompleted(
        sessionId,
        request.params.messageId,
        request.admission
      );
    } else {
      this.releaseAdmittedTurn(request.params.messageId, request.admission);
    }
    return stored;
  }

  /**
   * Refuses a queued AskUser record a turn may refuse as larger than the
   * model window, as a turn refuses a user message it would insert: a record
   * written here is not inserted by its turn, and one written without a turn
   * reaches the next turn's history unchecked. Nothing is written, the user
   * sees why, and the set is asked again once the queue settles. A record
   * whose receipt is saved is never refused: the receipt resolved its set.
   */
  private refuseOversizedQueuedAskUserRecord(
    message: FactoryDroidMessage
  ): boolean {
    const toolCallId = parseAskUserAnswerMessageId(message.id);
    if (
      toolCallId === undefined ||
      getSessionService().hasPersistedMessage(
        getAskUserReceiptMessageId(toolCallId)
      )
    ) {
      return false;
    }
    const oversized = findPossibleTurnModelWindowOverflow(message);
    if (!oversized) return false;
    logWarn(
      '[Daemon] Queued AskUser record refused as larger than the model window',
      {
        modelId: oversized.modelId,
        tokens: oversized.tokens,
        limit: oversized.limit,
      }
    );
    persistSystem(
      (action) => getConversationStateManager().updateAction(action),
      formatUserMessageTooLargeNotice(oversized),
      MessageVisibility.UserOnly
    );
    return true;
  }

  /**
   * The client only knew it sent a prompt, so it optimistically started
   * streaming; a prompt handled without a turn must report its resting state
   * or the client stays stuck.
   */
  private reportPromptHandledWithoutTurn(): void {
    this.sessionController.setWorkingState(
      DroidWorkingState.StreamingAssistantMessage,
      { synthetic: true }
    );
    this.commitRestingWorkingState();
  }

  /**
   * A delegation runs headless on its own computer, so no client is attached
   * to send it the catalog refresh that follows a connector settings change:
   * its worker would keep the catalog it listed at startup until it exits.
   * Each message a person sends to one therefore starts a refresh, which the
   * turn's readiness gate and agent loop already wait for, so a connector
   * linked mid-thread reaches the turn that follows. An LLM-only turn (a
   * background completion, a tool-catalog wake) continues work whose catalog
   * has already settled, and a Task child inherits the delegation tag but
   * listed its catalog when it was spawned.
   */
  private refreshConnectorCatalogForDelegationMessage(
    visibility: MessageVisibility | undefined
  ): void {
    const tags = getSessionService().getCurrentSessionTags();
    if (
      visibility === MessageVisibility.LLMOnly ||
      !hasRemoteDelegationsSessionTag(tags) ||
      hasSubagentSessionTag(tags)
    ) {
      return;
    }
    void this.sessionController.refreshConnectorToolCatalog();
  }

  private async runResolvedUserMessage(
    request: AcceptedAddUserMessageRequest,
    resolved: ResolvedUserMessage,
    {
      turnSessionId,
      factoryTraceParentContext,
      firstTurnReadiness,
    }: {
      turnSessionId: string | null;
      factoryTraceParentContext?: Context;
      /** Set when the turn's readiness wait already ran, ahead of resolution. */
      firstTurnReadiness?: Extract<FirstTurnReadiness, { admitted: true }>;
    }
  ): Promise<void> {
    const activeRequest = { ...request, params: resolved.params };
    const {
      messageId,
      outputFormat,
      skipAgentLoop,
      role,
      visibility,
      userMessageSource,
      sender,
      author,
      docCommentThread,
      activeFile,
      replyTo,
    } = activeRequest.params;
    const queuedItem = this.activeQueuedItem(messageId);
    // Nobody typed an automation's event, and it is stored only in the
    // session it was handed over for.
    const event = queuedItem?.kind === 'session_event' ? queuedItem : undefined;

    // A record answers a tool call; it changes no settings.
    if (!this.activeAskUserRecord(messageId)) {
      getChatSettingsCatalogService().adoptFromMessage(activeRequest.params);
    }

    const ambientHoldSession = skipAgentLoop
      ? undefined
      : await this.getAmbientHoldSession(request);

    // Note: the enqueueRequest() caller already sent a success response for
    // this request.id, so the early returns below emit no other one.

    // A held message is stored with its attachments, the held notice, and
    // Droid's reminder, but starts no turn.
    if (ambientHoldSession) {
      await this.holdForAmbientMode(
        activeRequest,
        resolved.publishSystemMessages,
        ambientHoldSession
      );
      this.reportPromptHandledWithoutTurn();
      return;
    }

    // When skipAgentLoop is set, persist the message without running the agent.
    // Used by bash mode and daemon-owned notices that should not start a turn.
    if (skipAgentLoop) {
      await this.persistStateOnlyMessage(
        activeRequest,
        resolved.publishSystemMessages
      );
      // A resolved slash command can set skipAgentLoop on a prompt the client
      // sent without it; that client also needs to hear the turn ended. Idle
      // is not a terminal frame, though: it is also published when an
      // unrelated turn ends, so a client that waits for its own turn to end
      // would wait forever. End the turn the client thinks it started.
      if (!request.params.skipAgentLoop) {
        this.sessionController.setWorkingState(
          DroidWorkingState.StreamingAssistantMessage
        );
        const sessionId = this.sessionController.getSessionId();
        if (sessionId) {
          await emitAgentTurnCompletedNotification({
            sessionId,
            reason: AgentTurnCompletionReason.Completed,
            turnId: messageId,
          });
        }
        this.commitRestingWorkingState();
      }
      return;
    }

    if (this.workerLifecycle.isShuttingDown) {
      return;
    }
    this.refreshConnectorCatalogForDelegationMessage(visibility);
    const prepared = await this.prepareUserTurn(
      request,
      activeRequest.params,
      turnSessionId
    );
    if (!prepared || this.workerLifecycle.isShuttingDown) {
      return;
    }
    const {
      sessionId,
      generation,
      prompt: finalPrompt,
      content,
      mentions: turnMentions,
      hookContext,
      compressedImages,
      processedFiles,
    } = prepared;

    this.markTurnStart();
    const mcpStatusWarning = firstTurnReadiness
      ? firstTurnReadiness.mcpStatusWarning
      : await this.awaitMcpReadinessBeforeAgentTurnIfEnabled(
          messageId,
          lateToolCatalogTurnId(messageId, request.lateToolCatalogWake)
        );
    // The pre-turn steps awaited, so the session or the record's disposition
    // may have changed since the queue took it.
    if (this.activeAskUserRecord(messageId)) {
      // A turn writes its own message best-effort and calls the model even
      // when that write fails, which would deliver an answer whose set is then
      // asked again. So the record is persisted first, and only a record
      // persisted into the session still current wakes the agent; the turn
      // finds it persisted and does not insert it again.
      if (
        !(await this.persistWithoutTurn(activeRequest)) ||
        !getSessionService().hasPersistedMessage(messageId)
      ) {
        return;
      }
      // A Stop while the record's turn was being prepared stops that turn
      // before it starts, as it does for a record still queued at the Stop.
      if (this.interruptReason !== undefined) {
        return;
      }
    }
    // Like a record, an owed completion or an event starts only in its own
    // session, which the hooks and the readiness wait may have outlasted.
    const startingItem = this.activeQueuedItem(messageId);
    if (startingItem && this.hasLeftOwnSession(startingItem, sessionId)) {
      this.withdrawUnreadItem(startingItem);
      return;
    }
    if (!this.beginAgentLoop()) {
      return;
    }

    const e2eCrashPromptMarker = getAgentEnvironmentVariable(
      E2E_CRASH_DELEGATED_WORKER_ON_PROMPT_ENV
    );
    const e2eDelegatedWorkerPidFile = getAgentEnvironmentVariable(
      E2E_DELEGATED_WORKER_PID_FILE_ENV
    );
    const isDelegatedRuntime = this.shouldExitAfterDelegatedTurn();
    if (
      e2eDelegatedWorkerPidFile &&
      (isDelegatedRuntime ||
        !this.ownsProcess ||
        getAgentEnvironmentVariable(E2E_RECORD_PRIMARY_RUNNER_PID_ENV) ===
          'true')
    ) {
      await fs.writeFile(
        path.resolve(
          getAgentWorkingDirectory(),
          e2eDelegatedWorkerPidFile.replaceAll('{sessionId}', sessionId)
        ),
        String(this.processHost.osPid)
      );
      const releaseFile = getAgentEnvironmentVariable(
        E2E_DELEGATED_WORKER_RELEASE_FILE_ENV
      );
      if (releaseFile && isDelegatedRuntime) {
        const deadline = performance.now() + 30_000;
        while (
          this.interruptReason === undefined &&
          !this.workerLifecycle.isShuttingDown
        ) {
          try {
            await fs.access(
              path.resolve(getAgentWorkingDirectory(), releaseFile)
            );
            break;
          } catch (error) {
            if (
              !(error instanceof Error) ||
              !('code' in error) ||
              error.code !== 'ENOENT'
            ) {
              throw error;
            }
          }
          if (performance.now() > deadline) {
            throw new MetaError('E2E delegated runtime barrier timed out');
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 25);
          });
        }
      }
    }
    if (
      e2eCrashPromptMarker &&
      this.shouldExitAfterDelegatedTurn() &&
      finalPrompt.includes(e2eCrashPromptMarker)
    ) {
      const requestedSignal = getAgentEnvironmentVariable(
        E2E_CRASH_DELEGATED_WORKER_SIGNAL_ENV
      );
      if (requestedSignal === 'UNCAUGHT') {
        setTimeout(() => {
          throw new MetaError('E2E delegated worker uncaught exception');
        }, 0);
        return;
      }
      // A fatal runtime abort is the observable process boundary produced by
      // an OOM, without allocating enough memory to destabilize the test host.
      this.processHost.crash(
        requestedSignal === 'OOM'
          ? AgentCrashSignal.Abort
          : requestedSignal === 'SIGTERM'
            ? AgentCrashSignal.SIGTERM
            : AgentCrashSignal.SIGKILL
      );
      return;
    }
    // Shutdown can begin while the turn is being prepared. A process-hosted
    // worker still runs it, stopped for the shutdown as its handler arms, so
    // its parent hears that the process exit ended it. An in-process worker's
    // owner has already recorded its exit, so starting the turn would
    // overwrite that outcome.
    if (
      this.workerLifecycle.isShuttingDown &&
      this.processHost.kind === AgentProcessHostKind.InProcess
    ) {
      this.finishAgentLoop();
      return;
    }

    let turnError: unknown;
    try {
      // Use shared agent runner
      // Resolve ideClient lazily via getter so it picks up the connection
      // even if the IDE connects after the user message starts processing
      const getIdeClient = () => getAgentIdeClient() ?? undefined;

      const result = await runAgentWithSession(
        {
          prompt: finalPrompt,
          ...(content?.length ? { content } : {}),
          images: compressedImages,
          files: processedFiles,
          permissionHandler: this.permissionHandler,
          resolveSystemPrompt: () => this.getSystemPromptOverride(),
          messageId,
          requestId: activeRequest.id,
          role,
          visibility,
          outputFormat,
          hookContext,
          mcpStatusWarning,
          userMessageSource,
          sender,
          author,
          mentions: turnMentions,
          docCommentThread,
          replyTo,
          lateToolCatalogWake: request.lateToolCatalogWake,
          activeFile,
          ...(event && { literalText: true, boundSessionId: event.sessionId }),
          factoryTraceParentContext,
          getIdeClient,
          getIdeState: () => getAgentIdeState() ?? this.ideState,
        },
        {
          onInterruptReady: (interruptFn) =>
            this.registerInterruptHandler(interruptFn),
          drainAllQueuedUserMessages: () => this.drainQueuedMessages(),
          drainEndOfLoopQueuedUserMessage: () =>
            this.drainEndOfLoopQueuedMessage(),
          onSubmittedMessageRefused: (refusal) =>
            this.releaseRefusedMessage(refusal),
          onTurnOpened: this.openRun,
          getTurnCompletion: (defaultReason, turnExit) =>
            this.getTurnCompletion(defaultReason, turnExit),
          getProcessStop: () => this.getProcessStop(),
          getMissingApproverSource: () => this.missingApproverSource,
          handOffSpecToClient: (payload, planningSessionId) =>
            this.handOffSpecToClient(payload, planningSessionId),
          onSpecHandoffSessionLoaded: () => this.applyProtocolToolSelection(),
          commitRestingWorkingState: () =>
            this.protocolAdapter.commitRestingWorkingState(),
        }
      );

      logInfo('[Daemon] JSON-RPC message processed', {
        sessionId,
        success: !result.isError,
      });

      // runAgentWithSession catches agent-loop errors into result.isError
      // instead of throwing, so a failed turn must still count as errored for
      // the delegated no-handoff guard below (nudging a turn that just hit a
      // fatal LLM error would burn a turn against the same wall).
      if (result.isError) {
        turnError = new Error('Agent turn completed with an error result');
      }
    } catch (error) {
      turnError = error;
      logWarn('[Daemon] JSON-RPC error during agent execution', {
        cause: error,
      });
      agentEventBus.emit(AgentEvent.AgentError, { error, sessionId });
    } finally {
      this.finishAgentLoop();
    }

    // Delegated sessions exit after a completed turn unless the exit was
    // withdrawn while it ran.
    await this.finishDelegatedTurnIfOwed(
      { sessionId, generation, turnId: messageId },
      turnError
    );
  }

  /** Finishes a delegated session's turn, unless its exit was withdrawn. */
  private async finishDelegatedTurnIfOwed(
    turnSession: TurnSession,
    turnError: unknown
  ): Promise<void> {
    if (
      !this.delegatedExitWithdrawn(turnSession) &&
      this.shouldExitAfterDelegatedTurn()
    ) {
      await this.finishDelegatedTurn(turnSession, turnError);
    }
  }

  /**
   * Terminal step of a delegated-session turn. Mission workers that finished
   * without submitting a handoff first get a bounded in-process nudge turn;
   * if the handoff is still missing afterwards, a structured WorkerFailed
   * entry is written so the orchestrator can tell "model never handed off"
   * apart from a real process crash (AC-902). Then the process self-exits,
   * unless queued work took precedence or a stop or a replaced session
   * withdrew the exit, at the turn's end or while the handoff guard was
   * awaiting the mission files. `turnSession` is the session the turn started
   * under, not the controller's current one. `handoffDecided` marks a replay
   * of a finish whose guard already ran: it commits the exit without asking
   * the guard again, so one turn writes one no-handoff record.
   */
  private async finishDelegatedTurn(
    turnSession: TurnSession,
    turnError?: unknown,
    handoffDecided = false
  ): Promise<void> {
    if (
      this.deferDelegatedTurnBehindQueuedWork(
        turnSession,
        turnError,
        handoffDecided
      )
    ) {
      return;
    }
    if (!handoffDecided) {
      if (
        await this.deferDelegatedExitForMissingHandoff(turnSession, turnError)
      ) {
        return;
      }
      // The guard's mission-file awaits are where late input is acknowledged
      // and where a stop or a session switch can land after the guard's own
      // recheck; the exit is committed only here, so both are checked again.
      // A deferred replay carries `handoffDecided`, so the record the guard
      // just wrote is never written a second time.
      if (
        this.deferDelegatedTurnBehindQueuedWork(turnSession, turnError, true)
      ) {
        return;
      }
    }
    if (this.delegatedExitWithdrawn(turnSession)) {
      logInfo('[Daemon] JSON-RPC delegated exit withdrawn before shutdown', {
        sessionId: turnSession.sessionId,
      });
      return;
    }

    logInfo(
      '[Daemon] JSON-RPC delegated session exiting after completing turn'
    );
    // The host keeps running for a while after stop() stops reading requests;
    // without this, a request sent in that window (a resume of this session)
    // would reach a host that never answers it.
    this.protocolAdapter.emitDisconnect();
    // The turn-completed notification may still sit in the stdout queue; the
    // process host's exit drains it before process.exit() (AC-597).
    await this.stop();
    await this.processHost.exit(0);
  }

  /**
   * Work still queued when a delegated turn is about to exit (such as
   * end-of-loop input a turn that failed early left untaken) goes first. The
   * queue processor this turn ran under takes it next and finishes the
   * deferred turn, with this turn's error, once the queue runs dry without
   * another turn having finished; a queued item that becomes a turn replaces
   * the record with that turn's result. `handoffDecided` travels with the
   * record so the replay does not run the mission handoff guard a second
   * time. Returns true when the finish was handed back that way.
   */
  private deferDelegatedTurnBehindQueuedWork(
    turnSession: TurnSession,
    turnError: unknown,
    handoffDecided: boolean
  ): boolean {
    this.deferredDelegatedTurn =
      this.messageQueue.length > 0
        ? {
            ...turnSession,
            turnError,
            handoffDecided,
            requestAttribution: getClientRequestAttribution(),
          }
        : null;
    return this.deferredDelegatedTurn !== null;
  }

  /**
   * Mission-worker handoff guard for the delegated self-exit path.
   *
   * Returns true when the process must stay alive: a nudge turn was queued,
   * or the exit was withdrawn while the progress log was read, in which case
   * neither a nudge nor a WorkerFailed entry follows. Returns false when the
   * session may proceed to exit; in the no-handoff terminal case this also
   * records a WorkerFailed entry with `failureReason: ExitedWithoutHandoff`
   * (best-effort) so the MissionRunner classifies the exit as an incomplete
   * handoff instead of a crash. The caller rechecks the withdrawal after
   * that append before committing to the exit.
   */
  private async deferDelegatedExitForMissingHandoff(
    turnSession: TurnSession,
    turnError?: unknown
  ): Promise<boolean> {
    const tags = getSessionService().getCurrentSessionTags() ?? [];
    if (!isMissionWorkerSession(tags)) {
      return false;
    }

    const { sessionId } = turnSession;
    const missionSessionId = getSessionService().getDecompMissionId();
    if (!missionSessionId) {
      return false;
    }

    const missionFileService = getMissionFileService(missionSessionId);
    let hasHandoff: boolean | undefined;
    try {
      const progressLog = await missionFileService.readProgressLog();
      hasHandoff = progressLog.some(
        (entry) =>
          entry.type === ProgressLogEntryType.WorkerCompleted &&
          entry.workerSessionId === sessionId
      );
    } catch (error) {
      logWarn(
        '[Daemon] JSON-RPC failed to read mission progress log before delegated exit',
        { sessionId, cause: error }
      );
    }

    if (this.delegatedExitWithdrawn(turnSession)) {
      logInfo(
        '[Daemon] JSON-RPC delegated exit withdrawn during the handoff check',
        { sessionId }
      );
      return true;
    }

    // Never block the exit path on a progress-log read failure; the
    // orchestrator-side classification will fall back to the crash branch.
    if (hasHandoff !== false) {
      return false;
    }

    // A turn that ended in an error (e.g. a repeated fatal LLM 400) will not
    // hand off on a retry either; skip the nudge and record the failure.
    if (
      turnError === undefined &&
      this.missionHandoffNudgeCount < MAX_MISSION_HANDOFF_NUDGES
    ) {
      this.missionHandoffNudgeCount += 1;
      logInfo(
        '[Daemon] JSON-RPC mission worker ended turn without handoff; queueing nudge turn',
        {
          sessionId,
          attempt: this.missionHandoffNudgeCount,
          maxAttempts: MAX_MISSION_HANDOFF_NUDGES,
        }
      );
      this.messageQueue.push({
        kind: 'mission_handoff_nudge',
        turnSession,
        requestAttribution: getClientRequestAttribution(),
      });
      if (!this.isProcessing) {
        void this.processRequestQueue();
      }
      return true;
    }

    const reason =
      turnError !== undefined
        ? `Worker turn ended with an error before a handoff was submitted (end_feature_run was never called): ${
            turnError instanceof Error ? turnError.message : String(turnError)
          }`
        : 'Worker ended its turn without calling end_feature_run, so no handoff was submitted.';

    try {
      await missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.WorkerFailed,
        workerSessionId: sessionId,
        spawnId: `worker_no_handoff_${sessionId}`,
        exitCode: 0,
        reason,
        failureReason: WorkerFailureReason.ExitedWithoutHandoff,
      });
      logInfo(
        '[Daemon] JSON-RPC recorded WorkerFailed (exited without handoff) before delegated exit',
        { sessionId, messageId: turnSession.turnId }
      );
    } catch (error) {
      logWarn(
        '[Daemon] JSON-RPC failed to record WorkerFailed before delegated exit',
        {
          sessionId,
          messageId: turnSession.turnId,
          cause: error,
        }
      );
    }

    return false;
  }

  /**
   * Run the bounded handoff nudge turn for a delegated mission worker.
   * Mirrors processResumePendingTools' lifecycle so queued items stay
   * serialized, then re-enters the delegated exit path (which records the
   * structured no-handoff failure if the model still did not hand off).
   * `turnSession` is the session the nudge was queued for; the nudge is
   * dropped if that session's delegated exit was withdrawn by the time its
   * turn would start.
   */
  private async processMissionHandoffNudge(
    turnSession: TurnSession
  ): Promise<void> {
    const turnId = generateUUID();

    this.markTurnStart();
    const mcpStatusWarning =
      await this.awaitMcpReadinessBeforeAgentTurnIfEnabled(turnId);
    // The guard that queued the nudge had already passed its own withdrawal
    // check; a load can activate another session between that check and
    // here, including during the readiness wait. A stop that lands in that
    // wait latches for this item and stops the turn when its handler arms.
    if (this.delegatedExitWithdrawn(turnSession)) {
      logInfo(
        '[Daemon] JSON-RPC handoff nudge dropped; delegated exit withdrawn before its turn',
        { sessionId: turnSession.sessionId }
      );
      return;
    }
    this.beginAgentLoop();

    let turnError: unknown;
    try {
      const result = await runAgentWithSession(
        {
          prompt: MISSION_HANDOFF_NUDGE_PROMPT,
          role: MessageRole.User,
          visibility: MessageVisibility.LLMOnly,
          permissionHandler: this.permissionHandler,
          resolveSystemPrompt: () => this.getSystemPromptOverride(),
          messageId: turnId,
          mcpStatusWarning,
          getIdeClient: () => getAgentIdeClient() ?? undefined,
          getIdeState: () => getAgentIdeState() ?? this.ideState,
        },
        {
          onInterruptReady: (interruptFn) =>
            this.registerInterruptHandler(interruptFn),
          drainAllQueuedUserMessages: () => this.drainQueuedMessages(),
          drainEndOfLoopQueuedUserMessage: () =>
            this.drainEndOfLoopQueuedMessage(),
          onSubmittedMessageRefused: (refusal) =>
            this.releaseRefusedMessage(refusal),
          onTurnOpened: this.openRun,
          getTurnCompletion: (defaultReason, turnExit) =>
            this.getTurnCompletion(defaultReason, turnExit),
          getProcessStop: () => this.getProcessStop(),
          onSpecHandoffSessionLoaded: () => this.applyProtocolToolSelection(),
          commitRestingWorkingState: () =>
            this.protocolAdapter.commitRestingWorkingState(),
          getMissingApproverSource: () => this.missingApproverSource,
        }
      );

      if (result.isError) {
        turnError = new Error(
          'Handoff nudge turn completed with an error result'
        );
      }
    } catch (error) {
      turnError = error;
      logWarn('[Daemon] JSON-RPC handoff nudge turn failed', {
        cause: error,
        sessionId: turnSession.sessionId,
      });
    } finally {
      this.finishAgentLoop();
    }

    await this.finishDelegatedTurnIfOwed(turnSession, turnError);
  }

  private shouldExitAfterDelegatedTurn(): boolean {
    const tags = getSessionService().getCurrentSessionTags() ?? [];
    return isDelegatedTurnExitSession(tags);
  }

  /**
   * A delegated turn's self-exit is withdrawn by a stop (the worker stays
   * alive for follow-up), by a load or initialize request for another session
   * that has not settled, or by a change of the active session since the turn
   * started. Comparing the SessionService generation rather than ids keeps the
   * exit withdrawn even if the same session is loaded back before the exit is
   * committed. The check runs after the turn, after the handoff guard's
   * awaits, and right before `stop()`, which disposes the wire before its
   * first await, so no request can arrive or be acknowledged after the last
   * check.
   */
  private delegatedExitWithdrawn(turnSession: TurnSession): boolean {
    const sessionService = getSessionService();
    return (
      this.stopRequestedSinceTurnStart ||
      sessionService.isSessionSwitchPending() ||
      sessionService.getCurrentSessionGeneration() !== turnSession.generation
    );
  }

  /**
   * The primary pause-on-interrupt lives in AgentLoop.stopAgent so every exec
   * mode pauses the mission when a turn is stopped. The runner-side calls
   * remain for two reasons: they guarantee the mission is already paused when
   * each interrupt RPC response resolves (stopAgent can settle after it),
   * and they cover paths where stopAgent never runs (no active execution, or
   * a stop latched for a turn that settles without the interrupt handler
   * becoming ready). pauseMissionRunner
   * is idempotent: it dedupes in-flight pauses and only transitions active
   * mission states.
   */
  private async pauseMissionAfterInterrupt(
    isDelegatedSession: boolean
  ): Promise<void> {
    if (isDelegatedSession || isSideChatSession()) {
      return;
    }
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId) {
      return;
    }
    const missionSessionId =
      getSessionService().getDecompMissionId() ?? sessionId;
    try {
      await pauseMissionRunner(missionSessionId);
    } catch (error) {
      logWarn('[Daemon] JSON-RPC failed to pause mission after interrupt', {
        sessionId,
        missionSessionId,
        cause: error,
      });
    }
  }

  private async handleAppendMessages(
    request: AppendMessagesRequest
  ): Promise<void> {
    if (
      request.params.messages.some(({ id }) => isReservedClientMessageId(id))
    ) {
      logWarn('[Daemon] JSON-RPC append refused for a reserved message id');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: 'A message id uses a prefix reserved for CLI-authored records',
      });
      return;
    }
    this.ensureSessionInitialized();
    const sessionService = getSessionService();
    await sessionService.appendMessages(request.params.messages, {
      requestId: request.id,
    });
    this.protocolAdapter.emitResponse(request.id, {});
  }

  /**
   * An idle agent can still own Scripts the model released as running. A
   * stop interrupts them like a stop mid-turn would, and the LLM-only notice
   * is persisted here because no agent turn will end to publish it.
   */
  private async interruptIdleSessionScripts(
    sessionId: string | null | undefined,
    reason: InterruptReason
  ): Promise<void> {
    const scriptRuns = getScriptRunsIfStarted();
    if (!sessionId || !scriptRuns) return;
    try {
      await scriptRuns.interruptSession(sessionId, reason);
      await scriptRuns.publishInterruptNotice(sessionId, (action) =>
        getConversationStateManager().updateAction(action)
      );
    } catch (error) {
      logWarn('[Daemon] JSON-RPC failed to interrupt idle session Scripts', {
        cause: error,
      });
    }
  }

  private async handleInterruptSession(
    request: InterruptSessionRequest
  ): Promise<void> {
    this.configPullWait?.abort();
    this.preTurnWait?.abort();
    const sessionId = this.sessionController.getSessionId();
    const reason = request.params.reason ?? InterruptReason.User;

    logInfo('[Daemon] JSON-RPC handling interrupt_session', {
      sessionId: sessionId ?? undefined,
      reason,
      isActive: this.isAgentLoopInProgress,
      isLoading: this.isProcessing,
      count: this.messageQueue.length,
      // eslint-disable-next-line factory/no-nested-log-metadata -- interrupt-handler state flags consumed as a unit
      value: {
        hasInterruptHandler: !!this.interruptAgent,
        latchedStop: this.interruptReason,
      },
    });

    // A user's stop cancels pending interactive requests immediately, as the
    // user's answer. A shutdown is no one's answer: the stop's abort settles
    // them, and their tool calls read as interrupted.
    if (reason === InterruptReason.User) {
      this.protocolAdapter.rejectAllPendingPermissions();
      this.protocolAdapter.rejectAllPendingAskUserRequests();
      this.protocolAdapter.rejectAllPendingPickOptionsRequests();
    }

    const tags = getSessionService().getCurrentSessionTags() ?? [];
    const isDelegatedSession = isDelegatedTurnExitSession(tags);

    // A stop withdraws the tool-catalog wake the last turn left armed before
    // the paths below diverge: processing a persist-only message counts as
    // active execution, yet no running loop consumes the arm.
    if (sessionId) takeLateToolCatalogWake(sessionId);

    // Compression and queued messages have no agent loop to stop Scripts.
    // Cancel them before choosing who owns the remaining interruption.
    this.activeCompaction?.controller.abort();
    this.drainQueueAndNotify();

    // Before any await: the stop binds the item running at its receipt, and
    // that item alone.
    const firstStop =
      this.interruptReason === undefined && this.processStopCause === undefined;
    const stopAgent = this.stopTurn(this.activeQueueItem, reason);
    if (firstStop && this.interruptReason === InterruptReason.Shutdown) {
      this.daemonShutdownStoppedTurn = true;
    }

    if (!stopAgent && !this.isAgentLoopInProgress && !this.isProcessing) {
      // ScriptRuns withholds the runs it stops from the owed count before its
      // first await, so starting the stop first keeps the resting Idle from
      // reporting them as background work the session still waits on.
      const scriptsInterrupted = this.interruptIdleSessionScripts(
        sessionId,
        reason
      );
      this.settleTurnlessWorkingState();
      // Delegated sessions stay alive after interrupt for follow-up messages.
      if (isDelegatedSession) {
        this.stopRequestedSinceTurnStart = true;
      }
      await scriptsInterrupted;
      await this.pauseMissionAfterInterrupt(isDelegatedSession);
      // No active execution - return success anyway (idempotent)
      this.protocolAdapter.emitResponse(request.id, {});
      logInfo('[Daemon] JSON-RPC no active execution to interrupt');

      return;
    }

    const stopInFlight = this.activeInterruptPromise;
    if (stopInFlight) {
      // The join is for what is running. The mission is the one this stop
      // arrived under, which a session loaded since may have changed.
      await this.pauseMissionAfterInterrupt(isDelegatedSession);
      await stopInFlight;
      this.protocolAdapter.emitResponse(request.id, {});
      logInfo(
        '[Daemon] JSON-RPC duplicate interrupt_session joined active interrupt'
      );
      return;
    }

    this.stopRequestedSinceTurnStart = true;

    const answered = Promise.withResolvers<void>();
    this.activeInterruptPromise = answered.promise;
    try {
      if (isDelegatedSession) {
        await stopAgent;
      } else {
        void stopAgent?.catch((error) => {
          logWarn('[Daemon] JSON-RPC interactive interrupt cleanup failed', {
            cause: error,
          });
        });
      }

      // Interactive clients need an immediate acknowledgement so Escape
      // never waits on durable tool cleanup. The turn continues cancelling
      // in the background and publishes its final structured tool result.
      // Delegated workers retain the stronger completion barrier because
      // their caller uses this response as a child-lifecycle boundary.
      if (isDelegatedSession) {
        await this.activeTurnSettledPromise;
      }

      // Await the pause before responding so the mission is already Paused
      // when the client's interrupt RPC resolves.
      await this.pauseMissionAfterInterrupt(isDelegatedSession);

      this.protocolAdapter.emitResponse(request.id, {});
      logInfo('[Daemon] JSON-RPC session interrupted successfully');
    } catch (error) {
      if (
        error instanceof ToolAbortError ||
        (error instanceof Error && error.name === 'ToolAbortError')
      ) {
        await this.pauseMissionAfterInterrupt(isDelegatedSession);
        this.protocolAdapter.emitResponse(request.id, {});
        logInfo(
          '[Daemon] JSON-RPC session interrupted successfully after abort'
        );
        return;
      }
      if (isDelegatedSession) {
        this.protocolAdapter.emitResponse(request.id, {});
        logWarn(
          '[Daemon] JSON-RPC delegated session interrupt completed with error',
          {
            cause: error,
          }
        );
        return;
      }
      await this.pauseMissionAfterInterrupt(isDelegatedSession);
      logException(error, '[Daemon] JSON-RPC error interrupting session');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (this.activeInterruptPromise === answered.promise) {
        this.activeInterruptPromise = null;
      }
      answered.resolve();
    }
  }

  private async buildMcpStatusNotificationForGate(
    mcpService: ReturnType<typeof getMcpService>
  ): Promise<
    Awaited<ReturnType<typeof buildMcpStatusNotification>> | undefined
  > {
    try {
      return await buildMcpStatusNotification(mcpService);
    } catch (error) {
      logWarn(
        '[Daemon] JSON-RPC failed to build MCP status notification during readiness gate',
        { cause: error }
      );
      return undefined;
    }
  }

  /**
   * `catalogTurnId` is the turn whose connector resolution this turn builds
   * its catalog under (the turn a wake continues, otherwise `turnId`).
   */
  private async awaitMcpReadinessBeforeAgentTurnIfEnabled(
    turnId: string | undefined,
    catalogTurnId?: string,
    startup?: { configuration: Promise<boolean>; signal: AbortSignal }
  ): Promise<McpStatusWarning | undefined> {
    this.refreshMcpListeners();
    if (!this.isBlockOnStartupLoadEnabled()) {
      return undefined;
    }
    const gate = await recordPreTurnStep({
      step: PreTurnStep.McpReadiness,
      run: () =>
        this.awaitMcpReadinessBeforeAgentTurn(
          turnId,
          catalogTurnId ?? turnId,
          startup
        ),
      labelsOf: ({ outcome }) => ({
        sessionId: this.sessionController.getSessionId() ?? undefined,
        turnId,
        outcome: mcpReadinessStepOutcome(outcome),
      }),
    });
    return gate.mcpStatusWarning;
  }

  /** The gate yields to an interrupt or shutdown as one, whichever leg holds. */
  private isReadinessGateReleased(sessionId?: string): boolean {
    return (
      this.interruptReason !== undefined ||
      this.workerLifecycle.isShuttingDown ||
      (sessionId !== undefined &&
        this.sessionController.getSessionId() !== sessionId)
    );
  }

  /**
   * One MCP deadline and sample: the turn waits for MCP readiness and
   * for its own connector catalog resolution, both run against the same
   * deadline, so an opted-in session's first request carries the full tool
   * catalog. An interrupt or shutdown releases the whole gate. The recorded
   * hold reason is the leg that released last among those that held the
   * turn: the connector leg counts only when it was still pending once the
   * MCP leg released, and the MCP leg runs again when a connector hold
   * outlasted its last read. The deadline is on the monotonic clock
   * (`performance.now()`), like the connector memo's bound and the MCP
   * service's settle deadlines, so a wall-clock correction can neither
   * stretch nor cut the hold. Resolves with the gate's outcome and, for the
   * turn to carry, what its status record found wrong; it never rejects,
   * since the turn proceeds whatever held it.
   */
  private async awaitMcpReadinessBeforeAgentTurn(
    turnId: string | undefined,
    catalogTurnId: string | undefined,
    startup?: { configuration: Promise<boolean>; signal: AbortSignal }
  ): Promise<{
    outcome: McpReadinessGateResult['outcome'];
    mcpStatusWarning: McpStatusWarning | undefined;
  }> {
    const timeoutMs = getMcpBlockingLoadTimeoutMs();
    const gateStartedAt = performance.now();
    const deadline = gateStartedAt + timeoutMs;
    const sessionId = this.sessionController.getSessionId() ?? undefined;
    const released = () =>
      this.isReadinessGateReleased(startup ? sessionId : undefined) ||
      startup?.signal.aborted === true;

    // Resolved under the turn's own key and bounded by this deadline, so the
    // turn's catalog build joins a memo that records the listing the gate
    // waited for instead of starting another resolution (which would blank
    // those tools) or waiting its cold-turn bound again after the gate. The
    // hold is for the catalog as it is now, so a recent snapshot does not
    // release it: the gate waits for the live catalog that snapshot ran ahead
    // of. Never rejects, and short-circuits when airgapped. Only a memo still
    // pending when the gate begins can hold it: one that had already settled
    // (a wake continuing a turn whose catalog published) is not this gate's
    // wait, whatever outcome it recorded.
    let connectorPending = false;
    let connectorResolution: ConnectorCatalogTurnResolution | undefined;
    let connectorLeg: Promise<void> = Promise.resolve();
    let abandonConnectorLeg = (): void => {};
    if (
      sessionId !== undefined &&
      catalogTurnId !== undefined &&
      execSelectionMayIncludeConnectorTools()
    ) {
      connectorLeg = prepareConnectorToolsForTurn({
        sessionId,
        turnId: catalogTurnId,
        waitMs: timeoutMs,
        blocking: true,
      }).then((resolution) => {
        connectorResolution = resolution;
        connectorPending = false;
      });
      const wait = connectorToolsTurnWait({ sessionId, turnId: catalogTurnId });
      connectorPending = wait.pending;
      abandonConnectorLeg = wait.abandon;
    }
    const connectorHeld = connectorPending;
    let mcpLeg = await this.awaitMcpReadiness({
      timeoutMs,
      deadline,
      sessionId,
      turnId,
      signal: startup?.signal,
    });
    let { outcome, lastHold } = mcpLeg;
    const connectorTimedOut = async (): Promise<void> => {
      outcome = 'timed_out';
      lastHold = McpReadinessHoldReason.ConnectorCatalog;
      logWarn(
        '[Daemon] JSON-RPC proceeding without the full connector catalog after the readiness timeout',
        { timeout: timeoutMs }
      );
      if (mcpLeg.outcome === 'start_failed' || released()) {
        return;
      }
      // The MCP leg's last read predates the whole connector wait, so MCP is
      // read once more with the deadline already spent: one status read, no
      // wait, and that read is the MCP leg's record. The connector timeout
      // stands as the gate's outcome and hold unless the read finds a server
      // connecting, which makes that server the hold and the published notice
      // the readiness-timeout one; a read that threw publishes nothing. A
      // failed start stays terminal, since another start() would retry it.
      mcpLeg = await this.awaitMcpReadiness({
        timeoutMs,
        deadline: performance.now(),
        sessionId,
        turnId,
        signal: startup?.signal,
      });
      if (mcpLeg.lastHold !== undefined) {
        outcome = mcpLeg.outcome;
        lastHold = mcpLeg.lastHold;
      }
    };
    // The connector leg holds the turn once the MCP leg has let go within
    // the deadline; when MCP ran the deadline out itself, its hold and
    // outcome stand. Why the leg let go is the memo's record, not a reading
    // of the clock: a listing that answered (with a catalog or with none to
    // expose) released the leg, while a bound that expired is this gate's
    // timeout even when MCP let go at the poll that landed on the deadline.
    if (connectorHeld && !released() && outcome !== 'timed_out') {
      const connectorHeldAfterMcp = connectorPending;
      if (connectorPending) {
        lastHold = McpReadinessHoldReason.ConnectorCatalog;
      }
      while (connectorPending && !released() && performance.now() < deadline) {
        await settleWithin(
          connectorLeg,
          Math.min(MCP_READINESS_POLL_INTERVAL_MS, deadline - performance.now())
        );
      }
      if (connectorPending) {
        // Still pending at the deadline: the memo's bound is this deadline,
        // so its own timeout lands in the same tick. An interrupt that ended
        // the wait instead is recorded below, with every other interrupted
        // connector wait.
        if (!released()) {
          await connectorTimedOut();
        }
      } else if (
        connectorResolution?.wait === ConnectorCatalogWaitOutcome.TimedOut
      ) {
        await connectorTimedOut();
      } else if (
        connectorHeldAfterMcp &&
        !released() &&
        outcome !== 'start_failed'
      ) {
        // A server toggled on while the connector leg held is a hold the MCP
        // leg's last read predates, so MCP is read once more against the
        // same deadline; a failed start stays terminal, since another
        // start() would retry it. That rerun is the MCP leg's record from
        // here on, read and outcome alike: a server that failed at the first
        // read and recovered under the connector hold is not announced as
        // unavailable, and a rerun whose read threw leaves the gate blind
        // (nothing to publish) rather than republishing the older read. Only
        // the hold stays with the connector leg when the rerun found none.
        mcpLeg = await this.awaitMcpReadiness({
          timeoutMs,
          deadline,
          sessionId,
          turnId,
          signal: startup?.signal,
        });
        outcome = mcpLeg.outcome;
        lastHold = mcpLeg.lastHold ?? lastHold;
      }
    }

    // An interrupt that lands while the connector leg still holds ends the
    // gate by interrupt, whatever the MCP leg last read: when MCP settles and
    // the interrupt lands inside one polling interval, the next status read
    // finds MCP ready and that leg reports `released`, but this turn never
    // got its catalog. The connector leg is the recorded hold only when the
    // MCP leg had let go; an MCP leg interrupted while holding keeps its own.
    // The loop an interrupted turn now runs stops at once; its catalog build
    // must not inherit a memo still waiting out this gate's deadline.
    if (connectorPending && released()) {
      if (outcome !== 'interrupted') {
        outcome = 'interrupted';
        lastHold = McpReadinessHoldReason.ConnectorCatalog;
      }
      abandonConnectorLeg();
    }

    let durationMs = performance.now() - gateStartedAt;
    if (startup) {
      // Pull can add servers after the first MCP read. Its own wait is
      // separately bounded and recorded; it never gives MCP a fresh deadline.
      const admitted = await startup.configuration;
      if (!admitted || released()) {
        outcome = 'interrupted';
      } else if (mcpLeg.outcome !== 'start_failed') {
        const recheckStartedAt = performance.now();
        mcpLeg = await this.awaitMcpReadiness({
          timeoutMs,
          deadline,
          sessionId,
          turnId,
          signal: startup.signal,
        });
        durationMs += performance.now() - recheckStartedAt;
        // A spent MCP budget stays timed out even if Pull's longer wait
        // let its servers finish in the meantime.
        if (outcome !== 'timed_out') outcome = mcpLeg.outcome;
        lastHold = mcpLeg.lastHold ?? lastHold;
      }
    }

    // The gate's status record is the read the MCP leg's latest run ended
    // on, published once however many times that leg ran.
    let mcpStatusWarning: McpStatusWarning | undefined;
    if ((!startup || !released()) && mcpLeg.notification !== undefined) {
      const { notification } = mcpLeg;
      // Through the listeners' handle, the one publisher of MCP status: what
      // it remembers is then what the stream last carried.
      if (notification.summary.total > 0 || notification.summary.configError) {
        this.mcpStatusHandle?.emit(notification);
      }
      mcpStatusWarning = buildMcpStatusWarning(notification, {
        sessionId,
        timedOut: mcpLeg.timedOut,
        timeoutMs,
      });
    }

    // Join keys ride the per-event leg only; `holdReason` is the cause that
    // last held the turn, so a gate that never held carries none.
    Metrics.recordHistogram(Metric.MCP_READINESS_GATE_HOLD_MS, durationMs, {
      outcome,
      ...(lastHold !== undefined && { holdReason: lastHold }),
      sessionId,
      turnId,
      timeout: timeoutMs,
    });
    logInfo('[Daemon] JSON-RPC MCP readiness gate released', {
      outcome,
      reason: lastHold,
      durationMs,
      timeout: timeoutMs,
      sessionId,
      messageId: turnId,
    });
    return { outcome, mcpStatusWarning };
  }

  private async awaitMcpReadiness({
    timeoutMs,
    deadline,
    sessionId,
    turnId,
    signal,
  }: {
    timeoutMs: number;
    deadline: number;
    sessionId: string | undefined;
    turnId: string | undefined;
    signal?: AbortSignal;
  }): Promise<McpReadinessGateResult> {
    const mcpService = getMcpService();
    let startSettled = false;
    let startError: unknown;

    const startPromise = mcpService
      .start()
      .catch((error) => {
        startError = error;
      })
      .finally(() => {
        startSettled = true;
      });

    /** Why the turn is still held, or undefined once it may proceed. */
    const holdReason = (
      status: Awaited<ReturnType<typeof buildMcpStatusNotification>> | undefined
    ): McpReadinessHoldReason | undefined => {
      // A status read that threw leaves the gate blind, so the turn proceeds
      // best-effort instead of holding on nothing.
      if (status === undefined) {
        return undefined;
      }
      // A server still connecting on a seeded catalog does not hold the turn:
      // its tools are already registered and calls join the connection.
      if (!isMcpStatusSettled(status, mcpService.getSeededServers())) {
        return McpReadinessHoldReason.ConnectingServer;
      }
      // A failed start is a degraded-but-terminal fallback.
      return startError !== undefined
        ? undefined
        : mcpService.getStartupHoldReason();
    };

    let notification:
      | Awaited<ReturnType<typeof buildMcpStatusNotification>>
      | undefined;
    let currentHold: McpReadinessHoldReason | undefined;
    let lastHold: McpReadinessHoldReason | undefined;
    let gateLogged = false;
    while (true) {
      // Subscribed before the status read so a transition that lands during
      // the read wakes a re-read instead of being lost.
      let wake!: () => void;
      const woke = new Promise<void>((resolve) => {
        wake = resolve;
      });
      mcpService.on(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED, wake);
      try {
        notification = await this.buildMcpStatusNotificationForGate(mcpService);
        currentHold = holdReason(notification);
        lastHold = currentHold ?? lastHold;
        if (!gateLogged) {
          gateLogged = true;
          // The shared log schema has no turnId field, so the turn id rides
          // the generic `messageId` field and `reason` carries the hold cause.
          logInfo('[Daemon] JSON-RPC gating agent turn on MCP readiness', {
            timeout: timeoutMs,
            sessionId,
            messageId: turnId,
            reason: currentHold,
          });
        }
        const remainingMs = deadline - performance.now();
        if (
          currentHold === undefined ||
          this.isReadinessGateReleased(signal ? sessionId : undefined) ||
          signal?.aborted ||
          remainingMs <= 0
        ) {
          break;
        }
        // The settlement event wakes the re-read at once; the one timer bounds
        // the wait by the deadline and by the poll interval, the latter so an
        // interrupt or shutdown releases the gate within a tick.
        const wakeTimer = setTimeout(
          wake,
          Math.min(MCP_READINESS_POLL_INTERVAL_MS, remainingMs)
        );
        try {
          await (startSettled ? woke : Promise.race([woke, startPromise]));
        } finally {
          clearTimeout(wakeTimer);
        }
      } finally {
        mcpService.off(McpServiceEventType.STARTUP_SETTLEMENT_CHANGED, wake);
      }
    }

    const interrupted =
      currentHold !== undefined &&
      (this.isReadinessGateReleased(signal ? sessionId : undefined) ||
        signal?.aborted === true);
    const timedOut = currentHold !== undefined && !interrupted;
    const outcome: McpReadinessGateResult['outcome'] =
      notification === undefined
        ? 'status_unavailable'
        : startError !== undefined
          ? 'start_failed'
          : interrupted
            ? 'interrupted'
            : timedOut
              ? 'timed_out'
              : 'released';
    if (startError) {
      logWarn(
        '[Daemon] JSON-RPC proceeding without full MCP toolset after MCP startup failed',
        { cause: startError }
      );
    } else if (timedOut) {
      logWarn(
        '[Daemon] JSON-RPC proceeding without full MCP toolset after MCP readiness timeout',
        { timeout: timeoutMs }
      );
    }

    return { outcome, lastHold, notification, timedOut };
  }

  private beginAgentLoop(): boolean {
    if (this.workerLifecycle.isShuttingDown) {
      return false;
    }
    this.isAgentLoopInProgress = true;
    this.workstreamWake?.gate.turnStarted();
    this.protocolAdapter.reconcile();
    this.activeTurnSettledPromise = new Promise<void>((resolve) => {
      this.activeTurnSettledResolve = resolve;
    });
    return true;
  }

  private finishAgentLoop(): void {
    this.discardPendingNotices();
    this.isAgentLoopInProgress = false;
    this.interruptAgent = null;

    const resolve = this.activeTurnSettledResolve;
    this.activeTurnSettledPromise = null;
    this.activeTurnSettledResolve = null;
    resolve?.();
    // A one-shot run's turn bypasses the queue, whose end settles every
    // other turn.
    this.settleTurnlessWorkingState();
  }

  /**
   * A turn running when machines are removed announces the edit at its next
   * request, but a final response makes none. Once the turn settles with no
   * machines notice persisted since the edit and no turn to follow, the
   * orchestrator is woken as an idle one is. Removals the turn hasn't
   * announced share one wake: the first wake's notice carries them all.
   */
  private async wakeForMachineRemovalAfterTurn(
    before: MissionV2SessionTagMetadata,
    after: MissionV2SessionTagMetadata,
    editor: MentionableMember | undefined,
    turnSettled: Promise<void>
  ): Promise<void> {
    const announcedAtEdit = findLatestMissionMachinesNoticeKey(
      getConversationStateManager().getAllMessages()
    );
    // An edit that removes nothing, such as an add, takes no credit for the
    // removals the wake announces.
    const editors = isMachineRemovalEdit({ before, after }) ? [editor] : [];
    const owed = this.machineRemovalWakeAfterTurn;
    if (owed?.turnSettled === turnSettled) {
      if (owed.announcedAtEdit !== announcedAtEdit) {
        owed.before = before;
        owed.editors = [];
        owed.announcedAtEdit = announcedAtEdit;
      }
      owed.after = after;
      owed.editors.push(...editors);
      return;
    }
    const wake = {
      turnSettled,
      before,
      after,
      editors,
      announcedAtEdit,
    };
    this.machineRemovalWakeAfterTurn = wake;
    await turnSettled;
    if (this.machineRemovalWakeAfterTurn === wake) {
      this.machineRemovalWakeAfterTurn = undefined;
    }
    if (
      this.hasActiveLiveTurn() ||
      findLatestMissionMachinesNoticeKey(
        getConversationStateManager().getAllMessages()
      ) !== wake.announcedAtEdit
    ) {
      return;
    }
    await wakeOrchestratorForMachineRemoval({
      before: wake.before,
      after: wake.after,
      editors: wake.editors,
    });
  }

  private async handleCloseSession(
    request: CloseSessionRequest
  ): Promise<void> {
    await this.closeSession(request, request.params.reason);
  }

  /**
   * Stops this worker being its session, then answers the request and stops
   * the worker. Everything up to `isClosing` happens in the step that calls
   * this, so no turn can start here once it has been called.
   */
  private async closeSession(
    request: ClientRequest,
    reason?: CloseSessionRequest['params']['reason']
  ): Promise<void> {
    const { id: requestId, method } = request;
    this.configPullWait?.abort();
    this.preTurnWait?.abort();
    logInfo('[Daemon] JSON-RPC handling close_session', {
      sessionId: this.sessionController.getSessionId() ?? undefined,
      method,
      reason,
    });
    this.hookConfigWatch.close();
    const sessionId = this.sessionController.getSessionId();
    if (sessionId) {
      releaseIdlePromptCachePrefix(sessionId);
    }
    this.recordSessionClosePendingQueuedAskUserSets();
    this.unregisterSessionTurnHost();
    this.isClosing = true;
    this.protocolAdapter.rejectAllPendingPermissions();
    this.protocolAdapter.rejectAllPendingAskUserRequests();
    this.protocolAdapter.rejectAllPendingPickOptionsRequests();

    // The daemon's drain sends no close_session: it names its shutdown in
    // interrupt_session, then closes the transport. A close this worker
    // dispatches once its own exit has begun names that exit, not a user.
    const stopCause = this.workerLifecycle.isShuttingDown
      ? InterruptReason.Shutdown
      : InterruptReason.User;
    const compaction = this.activeCompaction;
    compaction?.controller.abort();
    if (this.isProcessing || this.isAgentLoopInProgress) {
      this.stopRequestedSinceTurnStart = true;
    }
    void this.stopTurn(this.activeQueueItem, stopCause)?.catch((error) => {
      logWarn(
        '[Daemon] JSON-RPC failed to interrupt active turn while closing',
        {
          cause: error,
        }
      );
    });
    // No turn starts once the session is closing, so nothing it still
    // writes waits for disk space.
    getSessionService().endDiskWaits();

    try {
      try {
        const activeTurn =
          this.workerLifecycle.getActiveRequest() ??
          this.activeTurnSettledPromise;
        if (activeTurn) {
          await activeTurn.catch((error) => {
            logWarn(
              '[Daemon] JSON-RPC active turn failed while closing session',
              {
                cause: error,
              }
            );
          });
        }
        await Promise.all([
          compaction?.settled,
          this.requestQueueSettledPromise,
        ]);
        await getSessionService().releaseBackgroundChildStatus();
        await getSessionService().executeSessionEndHooks({
          reason: reason ?? 'other',
          owner: 'agent',
        });
      } finally {
        // Its client may end this worker as soon as the close is answered,
        // whichever way it is answered, and the turn stopped above reported
        // its usage only as it unwound.
        if (sessionId) await flushCustomModelUsage(sessionId);
      }
      this.workerLifecycle.answer(request);
      this.protocolAdapter.emitResponse(requestId, {});
      void Promise.resolve().then(() => this.stop());
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC error closing session');
      this.workerLifecycle.answer(request);
      if (method === DroidServerMethod.UNLOAD_SESSION) {
        // It agreed, so it is gone to its caller: it answers as agreed and stops.
        this.protocolAdapter.emitResponse(requestId, {});
        void Promise.resolve().then(() => this.stop());
        return;
      }
      this.emitError(requestId, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * A pending prompt lives only in this runner; a handoff moves the client to
   * a new session, where it could no longer see or answer the prompt. A
   * background tool can raise one while a handoff is being prepared, so each
   * handoff asks again where it commits.
   */
  private pendingPromptHandoffRefusal(): string | undefined {
    return this.protocolAdapter.hasPendingPrompts()
      ? 'Answer the pending prompts before handing off to a new session.'
      : undefined;
  }

  /**
   * A client that opted in starts the handoff session itself: create it without
   * switching to it and tell the client its ID and opening prompt. A creation
   * failure, or a prompt pending in this runner, rejects so the turn fails,
   * instead of running in place, because the client is not following an
   * in-place session switch. Once the user stops the turn, nothing is created
   * and the client hears nothing, so it never starts the implementation; this
   * still resolves true so the caller does not run the handoff in place. Both
   * are checked where the session would be written, after which nothing
   * awaits before the client hears of it.
   */
  private async handOffSpecToClient(
    payload: ApprovedSpecNewSessionPayload,
    planningSessionId: string
  ): Promise<boolean> {
    const clientSpecHandoff = this.protocolAdapter.consumeClientSpecHandoff();
    if (!clientSpecHandoff) {
      return false;
    }
    const sessionId = getSessionService().getCurrentSessionId();
    if (!sessionId) {
      return false;
    }
    const stopped = new MetaError('The turn was stopped.', { sessionId });
    let created: Awaited<ReturnType<typeof createDetachedSpecHandoffSession>>;
    try {
      created = await createDetachedSpecHandoffSession(
        payload,
        getSessionService().getToolRestrictions(planningSessionId),
        () => {
          if (this.stopRequestedSinceTurnStart) throw stopped;
          const refusal = this.pendingPromptHandoffRefusal();
          if (refusal) throw new MetaError(refusal, { sessionId });
        }
      );
    } catch (error) {
      if (!this.stopRequestedSinceTurnStart) throw error;
      if (error === stopped) {
        logInfo(
          '[Daemon] JSON-RPC spec handoff session not created after interrupt',
          { sessionId }
        );
      } else {
        logException(
          error,
          '[Daemon] JSON-RPC spec handoff session creation failed after interrupt',
          { sessionId }
        );
      }
      return true;
    }
    const { newSessionId, handoff } = created;
    this.protocolAdapter.emitSpecHandoffSessionCreated({
      sessionId,
      newSessionId,
      initialPrompt: handoff.userMessage,
      specHandoffId: clientSpecHandoff.specHandoffId,
    });
    logInfo('[Daemon] JSON-RPC spec handoff session created for the client', {
      sessionId,
      newSessionId,
    });
    return true;
  }

  private getTurnCompletion(
    defaultReason: AgentTurnCompletionReason,
    turnExit?: AgentTurnExit
  ): TurnCompletion {
    const completion = this.resolveTurnCompletion(defaultReason, turnExit);
    this.lastTurnCompletionReason = completion.reason;
    if (
      this.oneShotParams &&
      !isSuccessfulTurnCompletionReason(completion.reason)
    ) {
      this.turnFailureSinceLastCheck ??= completion.reason;
    }
    return completion;
  }

  /**
   * Why this runner's process stopped its turn. A worker names the first stop
   * it was sent. An embedded runner's wire closes only after its host process
   * starts to exit, so the host's exit names the cause.
   */
  private getProcessStop(): ProcessStop {
    const ownCause = this.daemonShutdownStoppedTurn
      ? InterruptReason.Shutdown
      : this.processStopCause;
    const exitCause = getShutdownCoordinator().exitCause;
    return {
      cause: this.ownsProcess
        ? (ownCause ?? exitCause)
        : (exitCause ?? ownCause),
      timedOut: this.shutdownTimedOut,
      waitKind: this.processStopWait?.kind,
    };
  }

  /**
   * Keeps the user wait, or its absence, the turn's first process stop finds
   * in the innermost live run's session.
   */
  private noteProcessStopWait(): void {
    const sessionId = this.liveRuns.at(-1)?.sessionId;
    this.processStopWait ??= {
      kind: sessionId ? getOpenAgentWaitKind(sessionId) : undefined,
    };
  }

  private resolveTurnCompletion(
    defaultReason: AgentTurnCompletionReason,
    turnExit?: AgentTurnExit
  ): TurnCompletion {
    // Checked before the stop latch: failing without an approver interrupts
    // the loop to unwind it, which would otherwise read as a stop.
    if (this.missingApproverSource !== undefined) {
      return { reason: AgentTurnCompletionReason.NoApproverAvailable };
    }
    // A shutdown's stop and an exit signal say the same thing: the turn's own
    // process is exiting.
    const processExit: TurnCompletion = {
      reason: AgentTurnCompletionReason.ProcessExit,
      stopReason: AgentTurnStopReason.Exit,
    };
    const cause = this.interruptReason;
    switch (cause) {
      case InterruptReason.User:
        return { reason: AgentTurnCompletionReason.Cancelled };
      case InterruptReason.Shutdown:
        return processExit;
      case undefined:
        return this.didReceiveProcessExitSignal &&
          !this.finishedAfterInputClosed(defaultReason, turnExit)
          ? processExit
          : { reason: defaultReason };
      default:
        return assertNever(cause);
    }
  }

  /**
   * Closing the input lets the active turn run on. A turn that finishes on
   * its own with its reply saved counts as completed. Only an input close
   * or a signal sets the process-exit mark. A signal, owner loss or the
   * shutdown deadline sets the exit cause before it stops the turn.
   */
  private finishedAfterInputClosed(
    defaultReason: AgentTurnCompletionReason,
    turnExit?: AgentTurnExit
  ): boolean {
    return (
      defaultReason === AgentTurnCompletionReason.Completed &&
      turnExit?.ending === AgentTurnEnding.Finished &&
      getShutdownCoordinator().exitCause === undefined &&
      !getSessionService().isTranscriptFrozen()
    );
  }

  /**
   * Fail the active turn because something asked for an answer that one-shot
   * mode can never deliver. Latches the reason, then interrupts the loop so
   * the agent unwinds instead of blocking on a promise nobody will resolve.
   *
   * Returns a Cancel response so the in-flight tool call resolves promptly;
   * the turn still terminates via the interrupt.
   */
  private failTurnWithoutApprover(
    source: MissingApproverSource
  ): PermissionResponse {
    if (this.missingApproverSource === undefined) {
      this.missingApproverSource = source;
      const sessionService = getSessionService();
      logWarn(
        '[Daemon] JSON-RPC one-shot run cannot answer a client request; failing the turn',
        {
          sessionId: this.sessionController.getSessionId() ?? undefined,
          source,
          // The autonomy in force (a run override included, not the saved
          // settings) is what decided the request had to be asked at all, so
          // it is the first thing to check when a run fails here.
          autonomyLevel: sessionService.getAutonomyLevel(),
          interactionMode: sessionService.getInteractionMode(),
        }
      );
    }
    // No approver is no shutdown: the asked-for answer reads as declined.
    void this.stopTurn(this.activeQueueItem, InterruptReason.User)?.catch(
      (error) => {
        logException(
          error,
          '[Daemon] JSON-RPC failed to interrupt turn after missing approver'
        );
      }
    );
    return {
      outcome: ToolConfirmationOutcome.Cancel,
      approvedToolIds: [],
    };
  }

  /**
   * In one-shot mode the adapter still writes the `askUser` request to stdout
   * (the stream should record that the agent asked), but nothing can answer
   * it, so cancel it immediately and fail the turn.
   */
  private setupOneShotAskUserGuard(): void {
    this.oneShotAskUserCleanup = subscribeToMultipleAgentEvents({
      [AgentEvent.AskUserRequest]: (params) => {
        // A queued question set does not block the turn; it just stays
        // unanswered.
        if (params.blocking === false) return;
        agentEventBus.emit(AgentEvent.AskUserResponse, {
          requestId: params.requestId,
          result: { cancelled: true, answers: [] },
          sessionId: params.sessionId,
        });
        this.failTurnWithoutApprover(MissingApproverSource.AskUser);
      },
      [AgentEvent.PickOptionsRequest]: (params) => {
        agentEventBus.emit(AgentEvent.PickOptionsResponse, {
          requestId: params.requestId,
          result: { cancelled: true, selectedIds: [] },
          sessionId: params.sessionId,
        });
        this.failTurnWithoutApprover(MissingApproverSource.PickOptions);
      },
    });
  }

  /**
   * Handle kill_worker_session RPC - kills a worker session and updates mission state.
   * This runs on the ORCHESTRATOR session (not the worker), so it:
   * - Logs WorkerFailed in the mission progress log
   * - Requeues the feature to Pending
   * - Emits notifications on the orchestrator session (so frontend receives them)
   * - Interrupts both the worker session and the orchestrator's current execution
   */
  private async handleKillWorkerSession(
    request: KillWorkerSessionRequest
  ): Promise<void> {
    const { workerSessionId } = request.params;

    logInfo('[Daemon] JSON-RPC handling kill_worker_session', {
      workerSessionId,
    });

    // Need an active execution to interrupt. A turn is one until it unwinds,
    // even after another stop has taken its handler.
    if (!this.isAgentLoopInProgress && !this.activeCompaction) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: 'No active execution to interrupt',
      });
      return;
    }

    try {
      // Read at receipt: the callback runs once the worker's kill settles,
      // when the turn or compaction running may be one that started since.
      const item = this.activeQueueItem;
      const compaction = this.activeCompaction;
      const interruptCallback = async () => {
        compaction?.controller.abort();
        await this.stopTurn(item, InterruptReason.User);
      };

      // Kill worker session and interrupt orchestrator via SessionController
      await this.sessionController.killWorkerSession(
        workerSessionId,
        interruptCallback
      );

      this.protocolAdapter.emitResponse(request.id, {});
      logInfo('[Daemon] JSON-RPC worker session killed successfully', {
        workerSessionId,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC error killing worker session');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Why the org's model policy refuses `requestedModelId` in the slot, or
   * undefined when it allows it; resolved the way the slot's setter resolves
   * the id.
   */
  private async getModelPolicyRejection({
    requestedModelId,
    slotLabel,
    rejectionMessage,
  }: {
    requestedModelId: string;
    slotLabel: string;
    rejectionMessage: string;
  }): Promise<string | undefined> {
    const resolveOptions = {
      slotLabel,
      sessionId: this.sessionController.getSessionId() ?? undefined,
    };
    const effectiveModelId = resolveIfFactoryRouterOrFallback(
      requestedModelId,
      resolveOptions
    );
    let validation =
      await getSettingsService().validateModelAccessWithOrgRefresh(
        effectiveModelId
      );
    if (!validation.allowed) {
      // The refresh can allow a Router whose pre-refresh fallback is still
      // blocked; resolve again against the refreshed policy.
      const refreshedModelId = resolveIfFactoryRouterOrFallback(
        requestedModelId,
        resolveOptions
      );
      if (refreshedModelId !== effectiveModelId) {
        validation = getSettingsService().validateModelAccess(refreshedModelId);
      }
    }
    if (validation.allowed) return undefined;
    return validation.reason
      ? `${rejectionMessage}: ${validation.reason}`
      : rejectionMessage;
  }

  /**
   * A mission agent takes up its mission's agent model and effort when they
   * changed since it last did, as a switch in its own model picker would, so
   * a change in Mission settings reaches it at its next turn and nothing
   * wakes it sooner. Default names no model or effort and moves no agent.
   * What the mission names is recorded as taken up even when this machine
   * can't run it, so the agent keeps its model without retrying every turn.
   */
  private async adoptMissionAgentModelSettings(
    identity: Extract<
      MissionV2SessionTagMetadata,
      { kind: MissionV2SessionKind.Agent }
    >
  ): Promise<PreTurnStepOutcome> {
    // load_session runs outside the message queue, so another session can be
    // current by the time a read or check settles; its settings stay as they are.
    const sessionId = this.sessionController.getSessionId();
    const isCurrent = () => this.sessionController.getSessionId() === sessionId;
    let mission: MissionV2AgentModelSettings | undefined;
    try {
      mission = await readMissionAgentModelSettings(identity);
    } catch (error) {
      logWarn("[Daemon] Couldn't read the mission's agent settings", {
        missionId: identity.missionId,
        cause: error,
      });
      return isTimeoutError(error)
        ? PreTurnStepOutcome.TimedOut
        : PreTurnStepOutcome.Degraded;
    }
    if (!mission) return PreTurnStepOutcome.Degraded;
    const { agentModel, agentReasoningEffort } = mission;
    if (
      !isCurrent() ||
      (agentModel === identity.agentModel &&
        agentReasoningEffort === identity.agentReasoningEffort)
    ) {
      return PreTurnStepOutcome.Released;
    }
    const refusal = await this.applyAgentModelSettings(mission, isCurrent);
    if (refusal) {
      logWarn('[Daemon] A mission agent kept its model settings', {
        missionId: identity.missionId,
        reason: refusal,
      });
    }
    if (isCurrent()) this.recordMissionAgentSettingsTakenUp(mission);
    return PreTurnStepOutcome.Released;
  }

  private recordMissionAgentSettingsTakenUp(
    mission: MissionV2AgentModelSettings
  ): void {
    const patch = missionV2AgentModelSettingsPatch(
      getSessionService().getCurrentSessionTags(),
      mission
    );
    if (patch) this.sessionController.patchTags(patch);
  }

  /**
   * A model or effort picked in a mission agent's own chat outranks a change
   * to the mission's agent settings that the agent hasn't taken up yet, so
   * the mission's current settings count as taken up and its next turn keeps
   * the pick.
   */
  private async recordMissionSettingsForAgentPick(): Promise<void> {
    const identity = getMissionV2SessionTagMetadata(
      getSessionService().getCurrentSessionTags()
    );
    if (identity?.kind !== MissionV2SessionKind.Agent) return;
    const sessionId = this.sessionController.getSessionId();
    let mission: MissionV2AgentModelSettings | undefined;
    try {
      // A reused read could predate a mission change the pick came after.
      mission = await readMissionAgentModelSettings(identity, { fresh: true });
    } catch (error) {
      logWarn("[Daemon] Couldn't record a mission agent's model pick", {
        missionId: identity.missionId,
        cause: error,
      });
      return;
    }
    if (mission && this.sessionController.getSessionId() === sessionId) {
      this.recordMissionAgentSettingsTakenUp(mission);
    }
  }

  /**
   * Why the model was refused, or undefined once the settings apply or the
   * session stopped being current.
   */
  private async applyAgentModelSettings(
    { agentModel, agentReasoningEffort }: MissionV2AgentModelSettings,
    isCurrent: () => boolean
  ): Promise<string | undefined> {
    const currentModelId = this.sessionController.getSettings().modelId;
    if (agentModel !== undefined && agentModel !== currentModelId) {
      const modelId = await resolveRequestedModelId(agentModel);
      if (!modelId) return `Unknown model: ${agentModel}`;
      const rejection = await this.getModelPolicyRejection({
        requestedModelId: modelId,
        slotLabel: 'model',
        rejectionMessage: getModelPolicyRejectionMessage('model'),
      });
      if (rejection) return rejection;
      if (!isCurrent()) return undefined;
      if (modelId !== currentModelId) {
        // Like the Droid Core swap, taking up a Droid Core agent model
        // remembers the Standard model it replaces, so the agent returns to
        // it once its workstream lifts the Core model and Standard usage is
        // available.
        const sessionService = getSessionService();
        const standardToRestore =
          isDroidCoreModel(modelId) && isStandardPoolModel(currentModelId)
            ? {
                model: sessionService.getDisplayModel(),
                reasoningEffort: sessionService.getSavedReasoningEffort(),
              }
            : undefined;
        const result = await this.sessionController.switchModel(
          modelId,
          agentReasoningEffort
        );
        if (!result.success) return result.error || 'Failed to switch model';
        // The switch can wait on a compaction, during which a load_session
        // may make another session current.
        if (standardToRestore && isCurrent()) {
          recordStandardModelsToRestore(sessionService, standardToRestore);
        }
        this.initModelWithCredentialNotice(
          resolveActiveModel(getSessionService())
        );
        return undefined;
      }
    }
    if (
      agentReasoningEffort !== undefined &&
      agentReasoningEffort !== getSessionService().getSavedReasoningEffort()
    ) {
      this.sessionController.setReasoningEffort(agentReasoningEffort);
    }
    return undefined;
  }

  private async handleUpdateSessionSettings(
    request: UpdateSessionSettingsRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling update_session_settings');
    this.ensureSessionInitialized();

    const sessionService = getSessionService();
    if (request.params.missionMachines !== undefined) {
      // Read first: the edit refuses another session's tags, so a session
      // loaded during the awaits below can't take it.
      const sessionId = this.sessionController.getSessionId() ?? undefined;
      await sessionService.captureLegacyMissionMachinesPromptBaseline();
      // Set by the write, which runs inside the edit.
      const written: {
        before?: MissionV2SessionTagMetadata;
        after?: MissionV2SessionTagMetadata;
      } = {};
      // The daemon names only a member it verified; the account's own edits,
      // and every edit through an older daemon, carry no author.
      const { author } = request.params;
      const editor = author && buildAgentMentionRoster([author]).members[0];
      try {
        await editMissionMachines({
          sessionId,
          edit: request.params.missionMachines,
          editor,
          readTags: () => sessionService.getCurrentSessionTags(),
          writeTags: (editedTags) => {
            written.before = getMissionV2SessionTagMetadata(
              sessionService.getCurrentSessionTags()
            );
            sessionService.setTags(editedTags, { missionMachineEdit: true });
            void getMissionMachineRemovalEnforcer().reconcile();
            written.after = getMissionV2SessionTagMetadata(editedTags);
          },
          isOneMachine: (tags) =>
            sessionId !== undefined &&
            getSpaceSyncService().isOneMachineOrchestrator(sessionId, tags),
        });
      } catch (error) {
        if (!(error instanceof MissionMachineEditError)) throw error;
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: error.userMessage,
          ...(error.data && { data: error.data }),
        });
        return;
      }
      this.protocolAdapter.emitSettingsUpdatedAck(request.id);
      this.protocolAdapter.emitResponse(request.id, {});
      const { before, after } = written;
      if (before && after) {
        // Per edit: a remove and an add-back between two machines notices
        // leave a state the next notice can't tell from before the removal.
        getMissionMachineRemovalEnforcer().noteMachinesAddedBack({
          before,
          after,
        });
        if (!this.hasActiveLiveTurn()) {
          void wakeOrchestratorForMachineRemoval({
            before,
            after,
            editors: [editor],
          });
        } else if (this.activeTurnSettledPromise) {
          void this.wakeForMachineRemovalAfterTurn(
            before,
            after,
            editor,
            this.activeTurnSettledPromise
          );
        }
      }
      return;
    }

    const {
      modelId: rawModelId,
      reasoningEffort,
      autonomyMode,
      interactionMode,
      autonomyLevel,
      specModeModelId: rawSpecModeModelId,
      specModeReasoningEffort,
      missionSettings,
      tags,
      tagPatch,
      compactionTokenLimit,
      compactionThresholdCheckEnabled,
      toolExecutionMode,
      additionalToolIds,
      enabledToolIds,
      disabledToolIds,
      restrictToolIds,
      author,
      fusion,
    } = request.params;

    if (tags !== undefined && tagPatch !== undefined) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: 'Send either tags or tagPatch, not both',
      });
      return;
    }

    if (
      requestsSpecMode(request.params) &&
      refusesSpecMode(tags ?? sessionService.getCurrentSessionTags())
    ) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: SPEC_MODE_REFUSED_MESSAGE,
      });
      return;
    }

    // Pin moving aliases (tier aliases, version wildcards) and reject unknown
    // ids before anything validates or stores them, so the session runs a
    // concrete model, never moves on its own after this request, and is left
    // untouched by a request naming a model that does not exist. Re-sending
    // the current model skips the lookup so a settings update that echoes it
    // back cannot fail on a model this droid can no longer list.
    const modelId =
      rawModelId === undefined ||
      rawModelId === this.sessionController.getSettings().modelId
        ? rawModelId
        : await resolveRequestedModelId(rawModelId);
    const specModeModelId =
      rawSpecModeModelId == null ||
      rawSpecModeModelId === sessionService.getSpecModeModel()
        ? rawSpecModeModelId
        : await resolveRequestedModelId(rawSpecModeModelId);
    for (const [requested, resolved] of [
      [rawModelId, modelId],
      [rawSpecModeModelId, specModeModelId],
    ] as const) {
      if (requested && resolved === undefined) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: `Unknown model: ${requested}`,
        });
        return;
      }
    }

    if (fusion === true) {
      // applyFusionSelection checks again; this early check gives a blocked
      // lead the Fusion INVALID_PARAMS error instead of the model switch's
      // generic policy INTERNAL_ERROR.
      assertFusionSessionEligible(sessionService);
      assertFusionLeadModel(modelId, 'modelId');
    }

    const shouldCheckModelNotices =
      interactionMode !== undefined ||
      modelId !== undefined ||
      specModeModelId !== undefined;
    const previousInteractionMode =
      interactionMode !== undefined
        ? sessionService.getInteractionMode()
        : undefined;
    const previousActiveModel = shouldCheckModelNotices
      ? resolveActiveModel(sessionService)
      : undefined;

    // Model changes below validate synchronously against the org policy
    // cached at startup, so a model an admin allowlisted after this droid
    // launched would still be rejected (AC-847). Re-pull the policy
    // (rate-limited, single-flight) when a requested model is currently
    // rejected, and fail closed here when it stays rejected: switchModel
    // performs provider-switch compaction (persisting a summary) before its
    // own policy check, so a still-blocked model must not reach it. Each id is resolved the same way the downstream setter
    // resolves it, so this check accepts and rejects exactly what the
    // setter's own validation would.
    for (const { requestedModelId, slotLabel, rejectionMessage } of [
      {
        requestedModelId: modelId,
        slotLabel: 'model',
        rejectionMessage: getModelPolicyRejectionMessage('model'),
      },
      {
        requestedModelId: specModeModelId,
        slotLabel: 'specModeModel',
        rejectionMessage: getModelPolicyRejectionMessage('specModeModel'),
      },
    ]) {
      if (!requestedModelId) continue;
      const rejection = await this.getModelPolicyRejection({
        requestedModelId,
        slotLabel,
        rejectionMessage,
      });
      if (rejection) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: rejection,
        });
        return;
      }
    }

    const previousModelSettings = this.sessionController.getSettings();
    const previousSavedReasoningEffort =
      sessionService.getSavedReasoningEffort();
    // Picking another model leaves Fusion; re-sending the current one (as
    // clients echo settings back) or changing the effort does not.
    const leavesFusion =
      fusion === false ||
      (fusion === undefined &&
        sessionService.getFusion() &&
        modelId !== undefined &&
        modelId !== previousModelSettings.modelId);

    // Handle model switch with compaction via SessionController
    if (fusion === true) {
      const result =
        await this.sessionController.applyFusionSelection(reasoningEffort);
      if (!result.success) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: result.error || 'Failed to switch to the Fusion model',
        });
        return;
      }
    } else if (modelId !== undefined) {
      if (modelId !== previousModelSettings.modelId) {
        // The daemon sets the author only for a person it verified on someone
        // else's session, so a switch on your own session writes no notice.
        const result = await this.sessionController.switchModel(
          modelId,
          reasoningEffort,
          author ? { changeNotice: { changedBy: author.name } } : {}
        );
        if (!result.success) {
          this.emitError(request.id, {
            code: JsonRpcErrorCode.INTERNAL_ERROR,
            message: result.error || 'Failed to switch model',
          });
          return;
        }
      } else if (reasoningEffort !== undefined) {
        // Same model, just update reasoning effort
        this.sessionController.setReasoningEffort(reasoningEffort);
      }
    } else if (reasoningEffort !== undefined) {
      this.sessionController.setReasoningEffort(reasoningEffort);
    }
    if (leavesFusion) {
      this.sessionController.leaveFusion();
    }

    // The daemon sets the author only for a person it verified on someone
    // else's session, so a change on your own session writes no notice. The
    // worker's i18n starts in English and the transcript stores rendered
    // text, so the notice renders in the saved locale.
    const autonomyNoticeLocale =
      author && autonomyLevel !== undefined
        ? await loadUserLocale(getSettingsService().getLanguagePreference())
        : undefined;

    // Apply other settings
    const hasDecoupledAutonomyFields = hasDecoupledInteractionSettings({
      interactionMode,
      autonomyLevel,
    });
    const appliesLegacyAutonomyMode =
      autonomyLevel === undefined &&
      !hasDecoupledAutonomyFields &&
      autonomyMode !== undefined;
    // The mode and the spec slot pick the active model without a switch, and
    // the legacy autonomyMode carries the mode too.
    const activeModelBeforeModeChange =
      shouldCheckModelNotices || appliesLegacyAutonomyMode
        ? sessionService.getDisplayActiveModel()
        : undefined;

    if (interactionMode !== undefined) {
      this.sessionController.setInteractionMode(interactionMode);
    }

    if (autonomyLevel !== undefined) {
      this.sessionController.setAutonomyLevel(
        autonomyLevel,
        autonomyNoticeLocale !== undefined
          ? {
              changeNotice: {
                changedBy: author?.name,
                lng: autonomyNoticeLocale,
              },
            }
          : {}
      );
    } else if (appliesLegacyAutonomyMode) {
      this.sessionController.setAutonomyMode(autonomyMode);
    }

    if (specModeModelId !== undefined) {
      if (specModeModelId === null) {
        this.sessionController.clearSpecModeModel();
      } else {
        this.sessionController.setSpecModeModel(
          specModeModelId,
          specModeReasoningEffort ?? undefined
        );
      }
    } else if (specModeReasoningEffort !== undefined) {
      if (specModeReasoningEffort !== null) {
        sessionService.setSpecModeReasoningEffort(specModeReasoningEffort);
      }
    }

    // Nothing above serializes the history for the new active model, so the
    // lock follows it, once every change has landed, only within one wire
    // format.
    if (activeModelBeforeModeChange !== undefined) {
      sessionService.syncLockedModelProvider({
        fromModelId: activeModelBeforeModeChange,
        toModelId: sessionService.getDisplayActiveModel(),
        historySerialized: false,
      });
    }

    if (shouldCheckModelNotices) {
      const activeModel = resolveActiveModel(sessionService);
      this.initModelWithCredentialNotice(activeModel);
      if (
        activeModel !== previousActiveModel ||
        (interactionMode !== undefined &&
          interactionMode !== previousInteractionMode)
      ) {
        const notices = [
          getDeprecatedModelNotice(activeModel),
          getExpensiveModelNotice(activeModel),
        ].filter((notice): notice is { message: string } => notice !== null);
        if (notices.length > 0) {
          for (const notice of notices) {
            this.persistUserOnlyNoticeIfNotLast(notice.message);
          }
        }
      }
    }

    // Update tags if provided (needed for tool filtering)
    if (tags !== undefined) {
      this.sessionController.setTags(tags);
    } else if (tagPatch !== undefined) {
      this.sessionController.patchTags(tagPatch);
    } else {
      logInfo('[Daemon] JSON-RPC no tags provided in updateSessionSettings', {
        sessionId: this.sessionController.getSessionId() ?? undefined,
      });
    }

    const mergedAdditionalToolIds = mergeAdditionalToolIds({
      additionalToolIds,
      enabledToolIds,
    });
    if (
      mergedAdditionalToolIds !== undefined ||
      disabledToolIds !== undefined ||
      restrictToolIds !== undefined
    ) {
      this.sessionController.setToolSelectionOverrides({
        enabledToolIds: mergedAdditionalToolIds,
        disabledToolIds,
        restrictToolIds,
      });
    }

    if (compactionTokenLimit !== undefined) {
      if (!Number.isFinite(compactionTokenLimit) || compactionTokenLimit <= 0) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: 'compactionTokenLimit must be a positive number',
        });
        return;
      }
      getSettingsService().setDefaultCompactionTokenLimit(compactionTokenLimit);
    }

    if (compactionThresholdCheckEnabled !== undefined) {
      sessionService.setCompactionThresholdCheckEnabled(
        compactionThresholdCheckEnabled
      );
    }

    if (toolExecutionMode !== undefined) {
      sessionService.setToolExecutionModeOverride(
        toolExecutionMode ?? undefined
      );
    }

    if (missionSettings !== undefined) {
      await this.sessionController.updateMissionSettings(missionSettings);
    }

    // After the tags above, so a tags update in this request can't drop the
    // record. A request that echoes the current model picks nothing.
    const modelSettings = this.sessionController.getSettings();
    if (
      modelSettings.modelId !== previousModelSettings.modelId ||
      sessionService.getSavedReasoningEffort() !== previousSavedReasoningEffort
    ) {
      const record = this.recordMissionSettingsForAgentPick();
      this.missionAgentPickRecord = record;
      await record;
      if (this.missionAgentPickRecord === record) {
        this.missionAgentPickRecord = undefined;
      }
    }

    this.applyProtocolToolSelection({
      skipPermissionsUnsafe: getExecRuntimeConfig().getSkipAllConfirmations(),
    });

    this.protocolAdapter.emitSettingsUpdatedAck(request.id);
    this.protocolAdapter.emitResponse(request.id, {});
    logInfo('[Daemon] JSON-RPC settings updated');
  }

  private async handleChangeWorkingDirectory(
    request: ChangeWorkingDirectoryRequest
  ): Promise<void> {
    this.ensureSessionInitialized();
    if (this.isProcessing || this.isAgentLoopInProgress) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        message:
          'Cannot change the working directory while the agent is working',
      });
      return;
    }
    const trimmedPath = request.params.workingDirectory.trim();
    if (!trimmedPath) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: 'Working directory is required',
      });
      return;
    }
    // Folder trust gate (CLI-897): switching cwd loads the target folder's
    // project hooks/MCP servers/settings/plugins. This runner has no prompt
    // surface, so fail closed on untrusted targets instead of loading their
    // config (mirrors the /cwd command's trust gate).
    const resolvedTarget = resolveWorkingDirectoryPath(trimmedPath);
    if (getFolderTrustService().needsTrustDecisionForPath(resolvedTarget)) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        message: `Folder is not trusted: ${resolvedTarget}. Open it in the Droid CLI and accept the trust prompt, then try again.`,
      });
      return;
    }
    let resolvedPath: string | null;
    try {
      resolvedPath = await this.hookConfigWatch.hold(() =>
        changeSessionWorkingDirectory(trimmedPath)
      );
    } catch (error) {
      if (!(error instanceof CheckoutRemovalInProgressError)) throw error;
      this.emitError(request.id, {
        code: JsonRpcErrorCode.CONFLICT,
        message: `${error.message}: ${resolvedTarget}`,
      });
      return;
    }
    this.refreshMcpListeners();
    this.watchAvailableModels();
    if (!resolvedPath) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: 'Working directory is required',
      });
      return;
    }
    this.protocolAdapter.emitResponse(request.id, { resolvedPath });
  }

  private async handleToggleMcpServer(
    request: ToggleMcpServerRequest
  ): Promise<void> {
    const { serverName, enabled, settingsLevel } = request.params;
    const result = await this.sessionController.toggleMcpServer(
      serverName,
      enabled,
      settingsLevel
    );

    if (result.success) {
      this.protocolAdapter.emitResponse(request.id, { success: true });
    } else {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: result.error || 'Failed to toggle server',
      });
    }
  }

  private async handleAuthenticateMcpServer(
    request: AuthenticateMcpServerRequest
  ): Promise<void> {
    const result = await this.sessionController.authenticateMcpServer(
      request.params.serverName
    );

    if (result.success) {
      this.protocolAdapter.emitResponse(request.id, { success: true });
    } else {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: result.error || 'Failed to authenticate',
      });
    }
  }

  private async handleClearMcpAuth(
    request: ClearMcpAuthRequest
  ): Promise<void> {
    const result = await this.sessionController.clearMcpAuth(
      request.params.serverName
    );

    if (result.success) {
      this.protocolAdapter.emitResponse(request.id, { success: true });
    } else {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message: result.error || 'Failed to clear auth',
      });
    }
  }

  /**
   * Handle droid.add_mcp_server request
   *
   * Adds a new MCP server to the user's configuration.
   */
  private async handleAddMcpServer(
    request: AddMcpServerRequest
  ): Promise<void> {
    const { name, type, url, headers, command, args, env, oauth } =
      request.params;

    logInfo('[Daemon] JSON-RPC handling add_mcp_server', {
      name,
      type,
    });

    const mcpService = getMcpService();

    try {
      // Build server config based on type
      let serverConfig;
      if (type !== 'stdio') {
        if (!url) {
          this.emitError(request.id, {
            code: JsonRpcErrorCode.INVALID_PARAMS,
            message: getI18n().t('common:execRunner.urlRequired'),
          });
          return;
        }
        serverConfig = {
          type,
          url,
          headers,
          oauth: normalizeProtocolMcpOAuthConfig(oauth),
          disabled: false,
        };
      } else {
        if (!command) {
          this.emitError(request.id, {
            code: JsonRpcErrorCode.INVALID_PARAMS,
            message: getI18n().t('common:execRunner.commandRequired'),
          });
          return;
        }
        serverConfig = {
          type: 'stdio' as const,
          command,
          args: args || [],
          env,
          disabled: false,
        };
      }

      // Save config first (fast), then respond. The server connection
      // proceeds in the background — the TUI receives McpStatusChanged
      // events when the connection status changes.
      await mcpService.saveServerConfig(name, serverConfig);
      this.protocolAdapter.emitResponse(request.id, { success: true });

      void mcpService.startAddedServer(name).catch((error) => {
        logException(error, '[Daemon] JSON-RPC failed to start MCP server', {
          name,
          type,
        });
      });

      logInfo('[Daemon] JSON-RPC MCP server added', { name, type });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to add MCP server');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to add MCP server',
      });
    }
  }

  /**
   * Handle droid.remove_mcp_server request
   *
   * Removes an MCP server from the user's configuration.
   */
  private async handleRemoveMcpServer(
    request: RemoveMcpServerRequest
  ): Promise<void> {
    const { serverName, settingsLevel } = request.params;

    logInfo('[Daemon] JSON-RPC handling remove_mcp_server', {
      name: serverName,
    });

    try {
      const mcpService = getMcpService();
      await mcpService.removeServer(serverName, settingsLevel);

      // Emit success response
      this.protocolAdapter.emitResponse(request.id, { success: true });

      // Emit updated MCP status
      void this.emitCurrentMcpStatus();

      logInfo('[Daemon] JSON-RPC MCP server removed', {
        name: serverName,
        state: settingsLevel,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to remove MCP server');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to remove MCP server',
      });
    }
  }

  /**
   * Handle droid.list_mcp_registry request
   *
   * Returns the MCP servers Prem's catalog lists, or the bundled registry
   * when Prem has none for this organization.
   */
  private async handleListMcpRegistry(
    request: ListMcpRegistryRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_mcp_registry');

    try {
      const registryServers = await loadRegistryServers();
      // Only a Prem catalog (gate on) lists blocked servers as blocked; the
      // bundled list goes out as before, with no `blockedByPolicy`.
      const shownServers = isRegistryServedByPrem()
        ? markRegistryServersByPolicy(
            registryServers,
            await getAgentMcpSettingsManager().getMcpPolicy()
          )
        : registryServers;

      // Transform to the schema format
      const servers = shownServers.map((server) => ({
        name: server.name,
        displayName: server.displayName,
        description: server.description,
        type: server.type as 'stdio' | 'http' | 'sse',
        url:
          server.type === 'http' || server.type === 'sse'
            ? server.url
            : undefined,
        command: server.type === 'stdio' ? server.command : undefined,
        args: server.type === 'stdio' ? server.args : undefined,
        note: server.note,
        ...(server.blockedByPolicy && { blockedByPolicy: true }),
      }));

      // Emit success response
      this.protocolAdapter.emitResponse(request.id, { servers });

      logInfo('[Daemon] JSON-RPC MCP registry listed', {
        count: servers.length,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to list MCP registry');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to list MCP registry',
      });
    }
  }

  /**
   * Handle droid.list_mcp_tools request
   *
   * Returns all MCP tools across all servers with their enabled/disabled state.
   *
   * Does NOT await the MCP start: the navigator renders this in
   * parallel with list_mcp_servers, so blocking it would defeat the
   * early-render behavior of list_mcp_servers. We kick the host's start off
   * in the background, once the worker is admitted and not before, and
   * return whatever tools are already known (empty during the very first
   * load). The UI refreshes on each MCP_STATUS_CHANGED notification, so
   * tools populate incrementally as servers come online.
   */
  private async handleListMcpTools(
    request: ListMcpToolsRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_mcp_tools');

    try {
      this.orgPolicyAdmission.whenAdmitted(startJsonRpcHostMcpInitialization);
      const mcpService = getMcpService();

      // Snapshot current tools without awaiting the initial bulk reload.
      // `getAllTools` would otherwise block here until every MCP server
      // finishes connecting (or hits its ~15s timeout); the UI refreshes
      // via MCP_STATUS_CHANGED notifications as servers come online.
      const tools = await buildMcpToolList(mcpService);

      // Emit success response
      this.protocolAdapter.emitResponse(request.id, { tools });

      logInfo('[Daemon] JSON-RPC MCP tools listed', {
        count: tools.length,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to list MCP tools');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to list MCP tools',
      });
    }
  }

  private async handleListModels(request: ListModelsRequest): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_models');

    try {
      // Each model's own tool surface, so a client can offer an explicit
      // Script/direct choice against the right default.
      const models = (await listAvailableModels(request.params)).map(
        (model) => ({
          ...model,
          defaultToolExecutionMode: resolveToolExecutionMode({
            modelId: model.id,
          }),
        })
      );
      this.protocolAdapter.emitResponse(request.id, { models });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to list models');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to list models',
      });
    }
  }

  private async handleListTools(request: ListToolsRequest): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_tools');

    try {
      const currentSettings = this.sessionController.getSettings();
      const sessionService = getSessionService();
      const selection = this.buildResolvedToolSelection({
        modelId: request.params.modelId ?? currentSettings.modelId,
        autonomyMode:
          request.params.autonomyMode ??
          sessionService.getCurrentAutonomyMode(),
        interactionMode:
          request.params.interactionMode ?? sessionService.getInteractionMode(),
        specModeModelId:
          request.params.specModeModelId ?? currentSettings.specModeModelId,
        additiveToolIds:
          mergeAdditionalToolIds(request.params) ??
          sessionService.getEnabledToolIds(),
        disabledToolIds:
          request.params.disabledToolIds ?? sessionService.getDisabledToolIds(),
        restrictToolIds:
          request.params.restrictToolIds ?? sessionService.getRestrictToolIds(),
        depth: request.params.depth,
      });

      // Settings in the request can be previewed, but the session's role and
      // side-chat boundary are fixed, so a tool either refuses is never
      // reported as allowed.
      const roleAdmits = sessionToolPredicate();
      const admittedIds = new Set(
        selection.tools
          .filter(
            (tool) =>
              roleAdmits(tool) &&
              !isToolNameRefusedInSideChat(tool.llmId, undefined)
          )
          .map((tool) => tool.id)
      );
      this.protocolAdapter.emitResponse(request.id, {
        tools: buildToolCatalogResponse(
          {
            ...selection,
            allowed: new Set(
              [...selection.allowed].filter((id) => admittedIds.has(id))
            ),
          },
          {
            includeSchemas: request.params.includeSchemas,
            toolIds: request.params.toolIds,
          }
        ),
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to list tools');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to list tools',
      });
    }
  }

  /**
   * Handle droid.list_mcp_servers request
   *
   * Returns current MCP server statuses (same shape as MCP_STATUS_CHANGED notification).
   * This enables pull-based status recovery after page refresh.
   *
   * Does NOT await the MCP start: the initial bulk reload can take
   * up to ~15s when a remote server is unresponsive, and blocking the list
   * response makes the MCP navigator appear frozen. Instead we kick the
   * host's start off in the background, once the worker is admitted and not
   * before, and return the current best-effort state (configured servers
   * are shown as Connecting until they come online).
   * The UI keeps up via MCP_STATUS_CHANGED notifications fired from
   * SERVERS_RELOADING / SERVERS_RELOADED.
   */
  private async handleListMcpServers(
    request: ListMcpServersRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_mcp_servers');

    try {
      this.orgPolicyAdmission.whenAdmitted(startJsonRpcHostMcpInitialization);
      const mcpService = getMcpService();
      const notification = await buildMcpStatusNotification(mcpService);

      this.protocolAdapter.emitResponse(request.id, {
        servers: notification.servers,
        summary: notification.summary,
      });

      logInfo('[Daemon] JSON-RPC MCP servers listed', {
        count: notification.servers.length,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to list MCP servers');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to list MCP servers',
      });
    }
  }

  /**
   * Handle droid.toggle_mcp_tool request
   *
   * Enables or disables a specific MCP tool.
   */
  private async handleToggleMcpTool(
    request: ToggleMcpToolRequest
  ): Promise<void> {
    const { serverName, toolName, enabled } = request.params;

    logInfo('[Daemon] JSON-RPC handling toggle_mcp_tool', {
      name: serverName,
      toolName,
      isEnabled: enabled,
    });

    try {
      const mcpService = getMcpService();
      await mcpService.toggleTool(serverName, toolName, enabled);

      // Emit success response
      this.protocolAdapter.emitResponse(request.id, { success: true });

      logInfo('[Daemon] JSON-RPC MCP tool toggled', {
        name: serverName,
        toolName,
        isEnabled: enabled,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to toggle MCP tool');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to toggle MCP tool',
      });
    }
  }

  /**
   * Handle droid.cancel_mcp_auth request
   *
   * Cancels an in-progress MCP OAuth authentication flow.
   */
  private async handleCancelMcpAuth(
    request: CancelMcpAuthRequest
  ): Promise<void> {
    const { serverName } = request.params;

    logInfo('[Daemon] JSON-RPC handling cancel_mcp_auth', {
      name: serverName,
    });

    try {
      const result = await this.sessionController.cancelMcpAuth(serverName);

      if (result.success) {
        this.protocolAdapter.emitResponse(request.id, { success: true });
        void this.emitCurrentMcpStatus();
      } else {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: result.error || 'Failed to cancel auth',
        });
      }
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to cancel MCP auth');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to cancel MCP auth',
      });
    }
  }

  /**
   * Handle droid.submit_mcp_auth_code request
   *
   * Submits an OAuth authorization code for a remote session.
   * The frontend relays the code from the user's browser callback
   * through the daemon to this handler.
   */
  private handleSubmitMcpAuthCode(request: SubmitMcpAuthCodeRequest): void {
    logInfo('[Daemon] JSON-RPC handling submit_mcp_auth_code', {
      name: request.params.serverName,
      hasState: Boolean(request.params.state),
    });

    try {
      const mcpService = getMcpService();
      const resolved = mcpService.submitAuthCode(request.params);

      this.protocolAdapter.emitResponse(request.id, { success: resolved });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to submit MCP auth code');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to submit MCP auth code',
      });
    }
  }

  private handleSubmitMcpAuthError(request: SubmitMcpAuthErrorRequest): void {
    try {
      const mcpService = getMcpService();
      const resolved = mcpService.submitAuthError(request.params);

      this.protocolAdapter.emitResponse(request.id, { success: resolved });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to submit MCP auth error');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to submit MCP auth error',
      });
    }
  }

  /**
   * Handle droid.list_skills request
   *
   * Returns all available skills (builtin + filesystem).
   */
  private async handleListSkills(request: ListSkillsRequest): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_skills');

    try {
      const { getEffectiveSkillsResolution } = await import('@/skills/builtin');
      const resolution = await getEffectiveSkillsResolution();
      const recordsByFilePath = new Map(
        resolution.records.map((record) => [record.skill.filePath, record])
      );

      const { skillName } = request.params;
      const includeContent = request.params.includeContent !== false;
      const listedSkills =
        skillName === undefined
          ? resolution.effectiveSkills
          : resolution.effectiveSkills.filter(
              (skill) => skill.metadata.name === skillName
            );
      const skills = await Promise.all(
        listedSkills.map(async (skill) => {
          const record = recordsByFilePath.get(skill.filePath);

          return {
            name: skill.metadata.name,
            description: skill.metadata.description,
            location: skill.location,
            filePath: skill.filePath,
            enabled: skill.metadata.enabled,
            userInvocable: skill.metadata.userInvocable,
            version: skill.metadata.version,
            ...(includeContent && {
              content: skill.systemPrompt,
              resources: await getSkillResources(skill.filePath),
            }),
            disabledBy: record?.disabledBy,
            frontmatterIssues: skill.validationResult.frontmatterIssues,
            pluginId: skill.pluginId,
            pluginScope: skill.pluginScope,
          };
        })
      );

      const projectAvailable =
        getSettingsService().getManager().getProjectPath() !== null;
      this.protocolAdapter.emitResponse(request.id, {
        skills,
        projectAvailable,
      });
      logInfo('[Daemon] JSON-RPC skills listed', { count: skills.length });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to list skills');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to list skills',
      });
    }
  }

  private async handleSetSkillDisabled(
    request: SetSkillDisabledRequest
  ): Promise<void> {
    const {
      skillName,
      disabled,
      settingsLevel = SettingsLevel.User,
    } = request.params;

    try {
      await getSkillsManagerService().setSkillDisabled(
        settingsLevel,
        skillName,
        disabled
      );
      this.protocolAdapter.emitResponse(request.id, { success: true });
    } catch (error) {
      logException(
        error,
        '[Daemon] JSON-RPC failed to set skill disabled state'
      );
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to set skill disabled state',
      });
    }
  }

  /**
   * Handle droid.list_commands request
   *
   * Returns all custom slash commands (user + project scope). Resolution of a
   * selected command happens on the normal add_user_message path, which turns
   * `/name args` into the command's resolved prompt.
   */
  private async handleListCommands(
    request: ListCommandsRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling list_commands');

    try {
      const { customCommandsLoader } =
        await import('@/commands/custom/CustomCommandsLoader');
      const customCommands = await customCommandsLoader.getCommands();

      const commands = customCommands.map((command) => ({
        name: command.name,
        description: command.description,
        argumentHint: command.argumentHint,
        isExecutable: command.isExecutable,
      }));

      this.protocolAdapter.emitResponse(request.id, { commands });
      logInfo('[Daemon] JSON-RPC commands listed', { count: commands.length });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to list commands');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to list commands',
      });
    }
  }

  private async handleGetContextStats(
    request: GetContextStatsRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling get_context_stats');
    this.ensureSessionInitialized();

    try {
      const contextStats = await getContextStats(
        this.getSystemPromptOverride()
      );
      this.protocolAdapter.emitResponse(request.id, contextStats);
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to get context stats');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to get context stats',
      });
    }
  }

  private async handleGetContextBreakdown(
    request: GetContextBreakdownRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling get_context_breakdown');
    this.ensureSessionInitialized();

    try {
      const { buildContextBreakdown } =
        await import('@/services/contextBreakdown');
      const breakdown = await buildContextBreakdown(
        this.getSystemPromptOverride()
      );
      this.protocolAdapter.emitResponse(request.id, breakdown);
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to get context breakdown');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to get context breakdown',
      });
    }
  }

  /**
   * Handle droid.submit_bug_report request
   *
   * Creates and uploads a bug report with session data and logs.
   */
  private async handleSubmitBugReport(
    request: SubmitBugReportRequest
  ): Promise<void> {
    const { userComment, clientLogs, source, tuiLogs } = request.params;

    logInfo('[Daemon] JSON-RPC handling submit_bug_report');

    try {
      const { submitBugReport } =
        await import('@/commands/bug/submitBugReport');
      const result = await submitBugReport(userComment, {
        clientLogs,
        source,
        tuiLogs,
      });

      this.protocolAdapter.emitResponse(request.id, {
        bugReportId: result.bugReportId,
      });
      logInfo('[Daemon] JSON-RPC bug report submitted', {
        bugReportId: result.bugReportId,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to submit bug report');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof AuthenticationError
            ? getAuthErrorMessage()
            : error instanceof Error
              ? error.message
              : 'Failed to submit bug report',
      });
    }
  }

  private async handleGetRewindInfo(
    request: GetRewindInfoRequest
  ): Promise<void> {
    const { messageId } = request.params;
    logInfo('[Daemon] JSON-RPC handling get_rewind_info', { messageId });
    this.ensureSessionInitialized();
    // execute_rewind refuses this cut, so it is refused before the user
    // confirms it.
    if (isImportedMessageId(messageId)) {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: 'Cannot rewind to a message imported from another tool',
      });
      return;
    }

    try {
      const snapshotService = getFileSnapshotService();
      const sessionId = this.sessionController.getSessionId()!;
      const snapshotInfo = await snapshotService.getSnapshotsAfterBoundary(
        sessionId,
        messageId
      );

      // Each action is named by the entry it acts on, the key execute_rewind
      // selects the recorded action by: one path can name several entries.
      this.protocolAdapter.emitResponse(request.id, {
        availableFiles: snapshotInfo.availableFiles.map((f) => ({
          filePath: recordedEntry(f),
          contentHash: f.contentHash,
          size: f.size,
        })),
        createdFiles: snapshotInfo.createdFiles.map((f) => ({
          filePath: recordedEntry(f),
        })),
        evictedFiles: snapshotInfo.evictedFiles.map((f) => ({
          filePath: f.filePath,
          reason: f.reason,
        })),
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to get rewind info');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to get rewind info',
      });
    }
  }

  private async handleExecuteRewind(
    request: ExecuteRewindRequest
  ): Promise<void> {
    const { messageId, forkTitle } = request.params;
    logInfo('[Daemon] JSON-RPC handling execute_rewind', { messageId });
    this.ensureSessionInitialized();

    try {
      const sessionService = getSessionService();
      const currentSessionId = sessionService.getCurrentSessionId()!;
      // A failed fork must leave the user's files as they were.
      const newSessionId = await sessionService.forkSession(
        currentSessionId,
        { kind: 'beforeMessage', messageId },
        forkTitle,
        currentSessionId,
        'rewind',
        {
          preserveCurrentSession: true,
          keepPromptCacheKey: true,
          extraTags: [
            {
              name: SESSION_TAG_REWIND,
              metadata: {
                [SESSION_TAG_REWIND_SOURCE_METADATA_KEY]: currentSessionId,
              },
            },
          ],
        }
      );

      const result = await getFileSnapshotService().rewindFiles(
        currentSessionId,
        request.params
      );
      this.protocolAdapter.emitResponse(request.id, {
        newSessionId,
        ...result,
      });

      logInfo('[Daemon] JSON-RPC rewind executed', {
        newSessionId,
        count: result.restoredCount,
        deletedCount: result.deletedCount,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to execute rewind');
      this.emitRequestError(request.id, error);
    }
  }

  /**
   * Whether new compaction work is refused before it reserves: a queued turn
   * runs first, and close aborts only the reservation it snapshots, so work
   * reserved after close begins would outlive the session.
   */
  private isCompactionAdmissionClosed(): boolean {
    return this.isClosing || this.messageQueue.length > 0;
  }

  /**
   * Whether the session is closing, or a turn, a queued item, or a compaction
   * or summary is running or admitted. A summary would see the session change
   * under it, and an unload would cut that work off. A close counts for good:
   * a prompt the queue processor took while the close began is dropped
   * without ending, and nothing here runs it again.
   */
  private isSessionBusy(): boolean {
    return this.isClosing || this.getTurnPhase() !== TurnPhase.None;
  }

  /**
   * Whether anything the worker would cut off by unloading is in flight: a
   * request it has read and not finished, the session is busy, a request of
   * its own waits for its response, the answer to a child's relayed
   * permission is still on its way to the child, a load's recovery of
   * background children is running, a hook batch is executing for the
   * session, or it owes background work.
   */
  private hasWorkInFlight(): boolean {
    if (
      this.workerLifecycle.hasOpenRequests ||
      this.isSessionBusy() ||
      this.protocolAdapter.hasOutstandingRequests() ||
      this.relayingRequestIds.size > 0 ||
      this.backgroundChildRecoveries.size > 0
    ) {
      return true;
    }
    const sessionId = this.sessionController.getSessionId();
    return (
      sessionId !== null &&
      (getHookService().isExecutingFor(sessionId) ||
        countOwedBackgroundWork(sessionId) > 0)
    );
  }

  private async handleCompactSession(
    request: CompactSessionRequest
  ): Promise<void> {
    const { customInstructions, mode } = request.params;
    logInfo('[Daemon] JSON-RPC handling compact_session', {
      hasState: !!customInstructions,
    });
    this.ensureSessionInitialized();

    const sessionId = this.sessionController.getSessionId()!;
    let ownsCompaction = false;
    let refusal: string | undefined;
    // Only the request that published Compacting may clear it. A turn that
    // starts compacting during the unwind wait owns the state instead, and its
    // Stop affordance must survive this request's busy rejection.
    let publishedCompaction = false;
    const compactionSettled = Promise.withResolvers<void>();
    const reservation = {
      controller: new AbortController(),
      settled: compactionSettled.promise,
    };
    // Owner loss aborts directly: shutdown's one interrupt may land mid-wait.
    const signal = AbortSignal.any([
      reservation.controller.signal,
      this.workerLifecycle.ownerLossSignal,
    ]);
    // Runs before the reply: a client that sends its next turn on the reply
    // must not see this compaction's Idle arrive after that turn starts.
    const releaseCompaction = (): void => {
      if (this.activeCompaction !== reservation) return;
      this.activeCompaction = undefined;
      this.workerLifecycle.clearActiveRequest(reservation.settled);
      compactionSettled.resolve();
      // Published Compacting is this request's to clear, even with a follow-up
      // queued behind it. Unpublished, it owns no state (a turn compacting
      // through the unwind wait may), so only a session left with no work
      // rests: the queue that released the wait settled under this
      // reservation and could not.
      if (publishedCompaction) {
        this.commitRestingWorkingState();
      } else {
        this.settleTurnlessWorkingState();
      }
    };
    try {
      const sessionService = getSessionService();
      if (
        this.activeCompaction ||
        this.sessionController.getWorkingState() ===
          DroidWorkingState.CompactingConversation
      ) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.CONFLICT,
          message: 'Session compaction is already in progress.',
        });
        return;
      }
      const rejectBusy = (): void =>
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: 'Wait for the current turn to finish before compacting.',
        });
      if (this.isCompactionAdmissionClosed()) {
        rejectBusy();
        return;
      }
      // Checked before the summary is written and again where the successor
      // would be persisted, after which nothing awaits before the response.
      const refuseHandoff = () => {
        refusal =
          mode === 'handoff' ? this.pendingPromptHandoffRefusal() : undefined;
        if (refusal) throw new MetaError(refusal, { sessionId });
      };
      refuseHandoff();

      // Reserved before the unwind wait: the queue drain stops at an active
      // compaction, so a follow-up sent while a stopped turn unwinds queues
      // behind this compaction instead of running first.
      this.activeCompaction = reservation;
      this.protocolAdapter.reconcile();
      ownsCompaction = true;
      if (this.stopRequestedSinceTurnStart) {
        await settleWithin(
          this.requestQueueSettledPromise,
          INTERRUPTED_TURN_RELEASE_TIMEOUT_MS
        );
      }
      signal.throwIfAborted();
      // Messages queued during the wait sit behind this reservation, so only
      // a turn still running or starting refuses it here.
      if (this.isProcessing || this.isAgentLoopInProgress) {
        releaseCompaction();
        rejectBusy();
        return;
      }

      this.workerLifecycle.setActiveRequest(reservation.settled);
      // Published before the slow read so Stop shows once it can cancel.
      publishedCompaction = true;
      // No turn can run from here until the release, so this compaction is
      // the only holder of the session's compress bracket: a stopped turn
      // that unwound its own compaction during the wait has already ended
      // its bracket. A handoff summarizes into a new session and leaves this
      // one as it was.
      if (mode !== 'handoff') beginSessionCompression(sessionId);
      this.sessionController.setWorkingState(
        DroidWorkingState.CompactingConversation
      );
      // A read of the current transcript, not a load: a load enters the
      // session again, replacing its live settings and attribution.
      const messages = await sessionService.readSessionMessages(sessionId);
      signal.throwIfAborted();
      if (messages.length === 0) {
        const emptyMessage = 'Nothing to compact — the conversation is empty.';
        agentEventBus.emit(AgentEvent.AgentError, {
          error: new MetaError(emptyMessage, { sessionId }),
          sessionId,
        });
        releaseCompaction();
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: emptyMessage,
        });
        return;
      }

      const [
        { compactCurrentSession, compactToNewSession },
        { createSummarizer },
        { getSystemInfo: getCompactionSystemInfo },
      ] = await Promise.all([
        import('@/hooks/compaction/flows'),
        import('@/hooks/compaction/Summarizer'),
        import('@/utils/systemInfo'),
      ]);

      const summarize = createSummarizer();
      const systemInfo = await getCompactionSystemInfo().catch(() => undefined);

      signal.throwIfAborted();
      const compactionResult = await (
        mode === 'handoff' ? compactToNewSession : compactCurrentSession
      )({
        sessionId,
        messages,
        summarize,
        systemInfo,
        signal,
        customInstructions,
        beforePersist: refuseHandoff,
      });
      if (compactionResult === 'refused') {
        signal.throwIfAborted();
        refusal = 'A PreCompact hook blocked this compaction.';
        throw new MetaError(refusal, { sessionId });
      }

      if (mode !== 'handoff') {
        agentEventBus.emit(AgentEvent.SessionCompacted, {
          sessionId,
          summaryId: compactionResult.compactionSummaryId,
          removedCount: compactionResult.removedCount,
          hiddenThroughMessageId: compactionResult.hiddenThroughMessageId,
        });
      }
      releaseCompaction();
      this.protocolAdapter.emitResponse(request.id, {
        newSessionId: compactionResult.newSessionId,
        removedCount: compactionResult.removedCount,
      });

      logInfo('[Daemon] JSON-RPC session compacted', {
        oldSessionId: sessionId,
        newSessionId: compactionResult.newSessionId,
        count: compactionResult.removedCount,
      });
    } catch (error) {
      if (publishedCompaction && !signal.aborted) {
        agentEventBus.emit(AgentEvent.AgentError, {
          error: refusal ? new MetaError(refusal, { sessionId }) : error,
          sessionId,
        });
      }
      releaseCompaction();
      if (refusal) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: refusal,
        });
        return;
      }
      if (signal.aborted) {
        logInfo('[Daemon] JSON-RPC compact_session cancelled');
        this.emitError(request.id, {
          code: JsonRpcErrorCode.REQUEST_CANCELLED,
          message: 'Session compaction was cancelled.',
        });
        return;
      }
      logException(error, '[Daemon] JSON-RPC failed to compact session');
      this.emitRequestError(request.id, error);
    } finally {
      if (publishedCompaction && mode !== 'handoff') {
        endSessionCompression(sessionId);
      }
      if (
        ownsCompaction &&
        this.messageQueue.length > 0 &&
        !this.isProcessing
      ) {
        void this.processRequestQueue();
      }
    }
  }

  /**
   * Summarizes the session exactly as `/handoff` does, for a shared copy
   * that carries the summary instead of the transcript, and writes nothing.
   * Refused with `CONFLICT` while a turn is running or queued.
   */
  private async handleGetHandoffSummary(
    request: GetHandoffSummaryRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling get_handoff_summary');
    this.ensureSessionInitialized();

    let ownsCompaction = false;
    const summarySettled = Promise.withResolvers<void>();
    // Holds the compaction slot so turns queue behind the summary, and so
    // Stop, close and owner loss cancel it as they cancel a compaction.
    const reservation = {
      controller: new AbortController(),
      settled: summarySettled.promise,
    };
    const signal = AbortSignal.any([
      reservation.controller.signal,
      this.workerLifecycle.ownerLossSignal,
    ]);
    try {
      const sessionService = getSessionService();
      const sessionId = this.sessionController.getSessionId()!;
      if (this.isSessionBusy()) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.CONFLICT,
          message: 'Wait for the current turn to finish before summarizing.',
        });
        return;
      }

      this.activeCompaction = reservation;
      this.protocolAdapter.reconcile();
      ownsCompaction = true;
      const messages = await sessionService.readSessionMessages(sessionId);
      signal.throwIfAborted();
      if (messages.length === 0) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: 'Nothing to summarize — the conversation is empty.',
        });
        return;
      }

      const [
        { summarizeForSharedCopy },
        { createSummarizer },
        { getSystemInfo: getCompactionSystemInfo },
      ] = await Promise.all([
        import('@/hooks/compaction/flows'),
        import('@/hooks/compaction/Summarizer'),
        import('@/utils/systemInfo'),
      ]);
      const compactionState = await summarizeForSharedCopy({
        sessionId,
        messages,
        summarize: createSummarizer(),
        systemInfo: await getCompactionSystemInfo().catch(() => undefined),
        signal,
      });
      if (!compactionState) {
        this.emitError(request.id, {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: 'Failed to generate a handoff summary.',
        });
        return;
      }
      this.protocolAdapter.emitResponse(request.id, { compactionState });
    } catch (error) {
      if (signal.aborted) {
        logInfo('[Daemon] JSON-RPC get_handoff_summary cancelled');
        this.emitError(request.id, {
          code: JsonRpcErrorCode.REQUEST_CANCELLED,
          message: 'Summarizing was cancelled.',
        });
        return;
      }
      logException(error, '[Daemon] JSON-RPC failed to summarize session');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to summarize session',
      });
    } finally {
      if (ownsCompaction) {
        this.activeCompaction = undefined;
        summarySettled.resolve();
        this.settleTurnlessWorkingState();
        if (this.messageQueue.length > 0 && !this.isProcessing) {
          void this.processRequestQueue();
        }
      }
    }
  }

  /** Writes the short summary people joining a shared copy read first. */
  private async handleSummarizeForMembers(
    request: SummarizeForMembersRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling summarize_for_members');
    this.ensureSessionInitialized();
    try {
      const { summarizeForMembers } =
        await import('@/hooks/compaction/membersSummary');
      const text = await summarizeForMembers({
        handoffSummary: request.params.handoffSummary,
        sessionId: this.sessionController.getSessionId()!,
      });
      this.protocolAdapter.emitResponse(request.id, { text });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to summarize for members');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to summarize for members',
      });
    }
  }

  private async handleForkSession(request: ForkSessionRequest): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling fork_session');
    this.ensureSessionInitialized();

    try {
      const sessionService = getSessionService();
      const currentSessionId = sessionService.getCurrentSessionId()!;

      const requestTitle = request.params?.title;
      const requestTags = request.params?.tags;

      const forkTitle = resolveForkSessionTitle({
        requestTitle,
        currentTitle: sessionService.getSessionTitle(currentSessionId),
      });

      const hasTags = requestTags && requestTags.length > 0;
      const isBtwFork =
        hasTags && requestTags.some((t) => t.name === SESSION_TAG_BTW_FORK);
      const forkOptions: ForkSessionOptions = {
        preserveCurrentSession: true,
        keepPromptCacheKey: true,
        ...(hasTags ? { extraTags: requestTags } : {}),
        ...(hasExplicitForkTitle(requestTitle)
          ? { isTitleManuallySet: true }
          : {}),
        ...(isBtwFork ? BTW_FORK_SESSION_OPTIONS : {}),
      };
      const newSessionId = await sessionService.forkSession(
        currentSessionId,
        isBtwFork ? BTW_FORK_COPY_BOUNDARY : { kind: 'wholeTranscript' },
        forkTitle,
        currentSessionId,
        isBtwFork ? 'btw' : 'fork',
        forkOptions
      );

      this.protocolAdapter.emitResponse(request.id, {
        newSessionId,
      });

      logInfo('[Daemon] JSON-RPC session forked', {
        oldSessionId: currentSessionId,
        newSessionId,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to fork session');
      this.emitRequestError(request.id, error);
    }
  }

  private async handleRenameSession(
    request: RenameSessionRequest
  ): Promise<void> {
    logInfo('[Daemon] JSON-RPC handling rename_session');
    this.ensureSessionInitialized();

    if (sanitizeManualSessionTitle(request.params.title) === undefined) {
      logWarn('[Daemon] JSON-RPC rename refused for a blank title');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: 'Session title is blank',
      });
      return;
    }

    try {
      const sessionService = getSessionService();
      const sessionId = sessionService.getCurrentSessionId()!;

      await sessionService.updateSessionTitle(sessionId, request.params.title, {
        manual: true,
      });

      const persistedTitle = sessionService.getSessionTitle(sessionId);
      if (persistedTitle == null) {
        throw new MetaError('Session title update did not persist');
      }

      agentEventBus.emit(AgentEvent.SessionTitleUpdated, {
        sessionId,
        title: persistedTitle,
        updateType: SessionTitleUpdateType.ManualRename,
        requestId: request.id,
      });

      this.protocolAdapter.emitResponse(request.id, {
        success: true,
      });

      logInfo('[Daemon] JSON-RPC session renamed', {
        sessionId,
        length: persistedTitle.length,
      });
    } catch (error) {
      logException(error, '[Daemon] JSON-RPC failed to rename session');
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error ? error.message : 'Failed to rename session',
      });
    }
  }

  private async handleWarmupCache(request: WarmupCacheRequest): Promise<void> {
    logInfo('[Daemon] JSON-RPC ignoring deprecated warmup_cache');
    this.ensureSessionInitialized();

    this.protocolAdapter.emitResponse(request.id, {});
  }

  /**
   * Stops the one background Script run a client named by its row, as a
   * stop of the idle agent stops them all, and resolves whether it cancelled
   * the run. A running turn publishes the run's notice as it ends, and the
   * stop can land after that step, so the notice is also published once the
   * turn has settled: at once when there is none.
   *
   * The notifications the run had queued here are refused as the stop takes
   * the run, as a stop of the agent refuses every such turn, so the model
   * reads none of them ahead of the notice and WaitForScript still returns
   * them. A turn that goes on keeps a copy it has already taken: refused
   * too, it would be read there and again from a retry or a wait.
   */
  private async stopBackgroundScript(
    sessionId: string,
    toolUseId: string
  ): Promise<boolean> {
    const scriptRuns = getScriptRunsIfStarted();
    if (!scriptRuns) return false;
    const stopped = await scriptRuns.interruptSession(
      sessionId,
      InterruptReason.User,
      {
        only: toolUseId,
        held: (run) =>
          this.refuseSelfDeliveries(
            (delivery) =>
              isScriptNotificationOf(run, delivery.messageId) &&
              this.messageQueue.some(
                (item) =>
                  item.kind === 'background_completion' &&
                  item.delivery === delivery
              )
          ),
      }
    );
    if (stopped.length === 0) return false;
    void Promise.resolve(this.activeTurnSettledPromise)
      .then(() =>
        scriptRuns.publishInterruptNotice(sessionId, (action) =>
          getConversationStateManager().updateAction(action)
        )
      )
      .catch((error: unknown) => {
        logWarn('[Daemon] JSON-RPC failed to publish a stopped Script notice', {
          cause: error,
        });
      });
    return true;
  }

  private async handleKillBackgroundProcess(
    request: KillBackgroundProcessRequest
  ): Promise<void> {
    this.ensureSessionInitialized();
    const sessionId = getSessionService().getCurrentSessionId();
    try {
      const { processId } = request.params;
      const killed = sessionId
        ? (await backgroundProcessTracker.killSessionProcess(
            sessionId,
            processId
          )) || (await this.stopBackgroundScript(sessionId, processId))
        : false;
      logInfo('[Daemon] JSON-RPC handled kill_background_process', {
        succeeded: killed,
      });
      this.protocolAdapter.emitResponse(request.id, { killed });
    } catch (error) {
      logException(
        error,
        '[Daemon] JSON-RPC failed to kill background process'
      );
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INTERNAL_ERROR,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to kill background process',
      });
    }
  }

  private handleMessageReaction(
    request: AddMessageReactionRequest | RemoveMessageReactionRequest
  ): void {
    this.ensureSessionInitialized();
    const { messageId, emoji, author } = request.params;
    const outcome = getSessionService().appendMessageReaction({
      action:
        request.method === DroidServerMethod.ADD_MESSAGE_REACTION
          ? MessageReactionAction.Add
          : MessageReactionAction.Remove,
      messageId,
      emoji,
      userId: author.userId,
      ...(author.name !== undefined && { name: author.name }),
    });
    if (outcome.kind === 'not_reactable') {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        message: 'This message cannot take reactions',
      });
      return;
    }
    if (outcome.kind === 'emoji_limit') {
      this.emitError(request.id, {
        code: JsonRpcErrorCode.INVALID_REQUEST,
        message: `A message can carry at most ${MAX_MESSAGE_REACTION_EMOJI} different emoji`,
      });
      return;
    }
    this.recordedMessageReactions.set(
      this.sessionController.getSessionId(),
      outcome.reactions
    );
    if (outcome.kind === 'changed') {
      agentEventBus.emit(AgentEvent.ProjectNotification, {
        notification: {
          type: SessionNotificationType.MESSAGE_REACTIONS_CHANGED,
          messageId,
          reactions: outcome.reactions.filter(
            (reaction) => reaction.messageId === messageId
          ),
        },
      });
    }
    this.protocolAdapter.emitResponse(request.id, {});
  }

  // ============================================================================
  // HELPERS
  // ============================================================================

  private getSystemPromptOverride(): string | undefined {
    return resolveTurnSystemPrompt(this.sessionController.getSessionId());
  }

  private ensureSessionInitialized(): void {
    if (!this.sessionController.getSessionId()) {
      throw new MetaError(getI18n().t('common:execRunner.noActiveSession'));
    }
  }

  private toProtocolSessionSettings(
    settings: Readonly<SessionSettings>
  ): InitializeSessionResult['settings'] {
    return {
      modelId: settings.modelId,
      reasoningEffort: settings.reasoningEffort,
      // Clients clear the routed pick when these are absent, so a loaded or
      // initialized Auto Model session must carry them like settings updates.
      ...(settings.routedModelId !== undefined && {
        routedModelId: settings.routedModelId,
      }),
      ...(settings.routedReasoningEffort !== undefined && {
        routedReasoningEffort: settings.routedReasoningEffort,
      }),
      autonomyMode: settings.autonomyMode,
      ...(settings.interactionMode !== undefined && {
        interactionMode: settings.interactionMode,
      }),
      ...(settings.autonomyLevel !== undefined && {
        autonomyLevel: settings.autonomyLevel,
      }),
      availableAutonomyLevels: getAllowedAutonomyLevels(
        getSettingsService().getMaxAutonomyLevel()
      ),
      specModeModelId: settings.specModeModelId ?? undefined,
      specModeReasoningEffort: settings.specModeReasoningEffort ?? undefined,
      ...(settings.missionSettings !== undefined && {
        missionSettings: settings.missionSettings,
      }),
      ...(settings.tags !== undefined && { tags: settings.tags }),
      compactionThresholdCheckEnabled: settings.compactionThresholdCheckEnabled,
      ...(settings.systemPrompt !== undefined && {
        systemPrompt: settings.systemPrompt,
      }),
      ...(settings.subagentsInheritSystemPrompt !== undefined && {
        subagentsInheritSystemPrompt: settings.subagentsInheritSystemPrompt,
      }),
      additionalToolIds: settings.enabledToolIds,
      enabledToolIds: settings.enabledToolIds,
      disabledToolIds: settings.disabledToolIds,
      restrictToolIds: settings.restrictToolIds,
      toolExecutionMode: settings.toolExecutionMode,
      allowSubagentsInScripts: settings.allowSubagentsInScripts,
      ...(settings.artifacts !== undefined && {
        artifacts: settings.artifacts,
      }),
      migrationActive: settings.migrationActive,
      hasPendingStandardRestore: settings.hasPendingStandardRestore,
      migrationDirectory: settings.migrationDirectory,
      ...(settings.fusion !== undefined && { fusion: settings.fusion }),
      ...this.getSandboxStatus(),
    };
  }

  /**
   * Rejects an initialize request that asks for Fusion when the new session
   * could not use it, or names a model other than the preset lead.
   */
  private async assertFusionInitializeParams(
    params: InitializeSessionRequest['params']
  ): Promise<void> {
    try {
      // Eligibility reads flags; a cold process must not reject on defaults.
      await fetchFeatureFlags();
    } catch (error) {
      logWarn('[Daemon] Feature flag fetch failed before Fusion check', {
        cause: error,
      });
    }
    assertFusionContextEligible({
      callingSessionId:
        params.callingMetadata?.callingSessionId ??
        getSubagentCallingMetadata(params.tags).callingSessionId,
      tags: params.tags,
      decompSessionType: params.decompSessionType,
      isMissionMode: params.interactionMode === DroidInteractionMode.Mission,
    });
    assertFusionLeadModel(params.modelId, 'modelId');
  }

  private getSandboxStatus(): { sandbox?: SandboxStatus } {
    const status = getSandboxService().getStatus();
    if (!status.enabled) return {};
    return { sandbox: status };
  }

  private emitRequestError(requestId: string | null, error: unknown): void {
    if (error instanceof SessionInUseError) {
      // The caller reads which process hosts the session from the data.
      this.emitError(requestId, {
        code: JsonRpcErrorCode.CONFLICT,
        message: error.message,
        data: error.refusal,
      });
      return;
    }
    if (error instanceof RequestRefusedError) {
      this.emitError(requestId, {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        message: error.userMessage,
        ...(error.data !== undefined && { data: error.data }),
      });
      return;
    }
    this.emitError(requestId, {
      code:
        error instanceof SessionNotFoundError
          ? JsonRpcErrorCode.ENTITY_NOT_FOUND
          : error instanceof CheckoutRemovalInProgressError
            ? JsonRpcErrorCode.CONFLICT
            : error instanceof OrgPolicyUnconfirmedError &&
                error.credentialRejected
              ? JsonRpcErrorCode.AUTHENTICATION_ERROR
              : error instanceof FusionSelectionError
                ? JsonRpcErrorCode.INVALID_PARAMS
                : JsonRpcErrorCode.INTERNAL_ERROR,
      message:
        error instanceof Error
          ? LLMError.getLocalDiagnosticMessage(error)
          : String(error),
      // The daemon classifies these causes from data, never free text.
      data: getInternalErrorData(error),
    });
  }

  private emitError(requestId: string | null, error: JsonRpcError): void {
    this.wire.write(failureResponse(requestId, error));
  }

  // ============================================================================
  // LIFECYCLE
  // ============================================================================

  private setupWireHandlers(resolve: () => void): void {
    this.wireLineUnsubscribe = this.wire.onMessage((message) => {
      this.processJsonRpcMessage(message);
    });
    this.wireCloseUnsubscribe = this.wire.onClose((event) => {
      void this.handleWireClose(event, resolve);
    });
  }

  private async handleWireClose(
    event: JsonRpcWireCloseEvent,
    resolve: () => void
  ): Promise<void> {
    // Sampled before anything awaits: the daemon kills a worker a few seconds
    // after closing its transport.
    this.recordSessionClosePendingQueuedAskUserSets();
    this.processStopCause ??= event.signal ?? event.reason;
    this.noteProcessStopWait();
    switch (event.reason) {
      case JsonRpcWireCloseReason.OutputClosed:
        logWarn('[Daemon] JSON-RPC output failed, shutting down', {
          cause: event.error,
        });
        this.requestOwnerLossShutdown(resolve);
        return;
      case JsonRpcWireCloseReason.ParentDisconnected:
      case JsonRpcWireCloseReason.PeerClosed:
        logWarn('[Daemon] JSON-RPC parent disconnected, shutting down');
        this.requestOwnerLossShutdown(resolve);
        return;
      case JsonRpcWireCloseReason.InputClosed:
        break;
      case JsonRpcWireCloseReason.Signal:
        logInfo('[Daemon] JSON-RPC shutdown signal received', {
          signal: event.signal,
        });
        break;
      default: {
        const exhaustiveCheck: never = event.reason;
        logWarn('[Daemon] JSON-RPC unknown wire close reason', {
          value: exhaustiveCheck,
        });
        return;
      }
    }

    if (!this.didReceiveProcessExitSignal) {
      this.didReceiveProcessExitSignal = true;
      // The process is going away, so this Idle goes out whatever the
      // session's Task children still do.
      getSessionService().closeBackgroundChildStatus();
      agentEventBus.emit(AgentEvent.WorkingStateChanged, {
        state: DroidWorkingState.Idle,
        sessionId: this.sessionController.getSessionId() ?? '',
      });
    }
    // A daemon restart closes the worker's stdin. Pending user prompts must
    // remain unfinished so load_session can rerun and rebind them.
    if (
      this.protocolAdapter
        .getPendingAskUserRequests()
        .some((request) => request.blocking !== false) ||
      this.protocolAdapter.getPendingPermissions().length > 0
    ) {
      getSessionService().freezeTranscript();
    }

    this.wire.closeInput();
    await this.shutdown();
    resolve();
  }

  private requestOwnerLossShutdown(resolve: () => void): void {
    // In the wire event's run, before the stop record below yields: an open
    // whose policy answer lands later must not start on a worker nobody owns.
    this.workerLifecycle.beginStopping();
    this.wireCloseUnsubscribe?.();
    this.wireCloseUnsubscribe = undefined;
    // No one is left to report a hook or tool to, and a graceful kill's grace
    // period would let it keep writing to the workspace after its owner is
    // gone. An embedded host shares the tracker with every other agent.
    if (this.ownsProcess) {
      // The worker's exit starts here: its owner may take it down at any
      // moment (on Windows a child dies with its parent), so the turn
      // records its stop now rather than after its tools finish dying.
      getShutdownCoordinator().markExitTriggered(ShutdownTrigger.OwnerLoss);
      getShutdownCoordinator().deferExit(
        processTracker.handOffLiveProcesses().catch((error: unknown) => {
          logException(error, '[Daemon] Could not hand off live processes');
        })
      );
      // A POSIX terminal's release ends what left its command's process
      // group only if it begins while the command runs, and the courier ends
      // the command on its own schedule. So the release begins in this turn,
      // and the hand-off above keeps a terminal from the courier until a
      // read has linked its family to it; shutdown joins the release. A
      // Windows release sweeps the family of a wrapper that has exited.
      if (process.platform !== 'win32') {
        void this.releaseTerminals();
      }
    }
    this.wire.closeInput();
    void this.recordOwnerRequestedStop()
      .then(() => {
        // Closing a process host can still run its graceful cleanup before
        // exit. Freeze first so pending tools remain resumable rather than
        // recording a teardown cancellation, just as for an in-process host.
        getSessionService().freezeTranscript();
        return this.shutdown(WorkerShutdownMode.OwnerLoss);
      })
      .then(resolve, (error) => {
        logException(error, '[Daemon] JSON-RPC owner-loss shutdown failed');
        resolve();
      });
  }

  /**
   * Begins the release of every terminal in the calling turn. A failure,
   * thrown or rejected, is logged here, so nothing after the call is skipped.
   */
  private async releaseTerminals(): Promise<void> {
    try {
      await getTerminalService().releaseAll();
    } catch (error) {
      logException(error, '[Daemon] Could not release terminals');
    }
  }

  /**
   * An owner that asks for a stop of the turn as it exits (a TUI does) gets
   * the turn's record of that stop before the transcript freezes, so resume
   * finds the turn stopped rather than in flight. The process holds its exit
   * for the record. A worker runs no exit schedule, so the wait carries its
   * own bound.
   */
  private recordOwnerRequestedStop(): Promise<void> {
    if (!this.stopRequestedSinceTurnStart || !this.activeTurnSettledPromise) {
      return Promise.resolve();
    }
    const recorded = this.waitForActiveTurnToSettle(
      OWNER_REQUESTED_STOP_SETTLE_TIMEOUT_MS
    );
    getShutdownCoordinator().deferExit(recorded);
    return recorded;
  }

  private processJsonRpcMessage(parsed: JsonRpcMessage): void {
    if (parsed.type === 'response') {
      const responseResult = JsonRpcBaseResponseSchema.safeParse(parsed);
      if (!responseResult.success) return;

      const response = responseResult.data;
      // Responses bypass executeRequest. Establish the answering caller before
      // the adapter synchronously queues a non-blocking AskUser record: on
      // origin stdio the only possible answerer is the origin; on worker
      // stdio the daemon forwarded the answering client's caller, if any.
      void runWithAttribution(
        resolveIngressAttribution(response._meta?.requestAttribution),
        async () => this.protocolAdapter.tryHandleToolingResponse(response)
      ).catch((error: unknown) => {
        logException(
          error,
          '[Daemon] JSON-RPC error handling tooling response'
        );
      });
      return;
    }

    if (parsed.type === 'request') {
      const requestResult = ClientRequestSchema.safeParse(parsed);
      if (!requestResult.success) {
        // The envelope parse above guarantees a string id, so answer with
        // it: an id-less error can't be correlated to the pending request,
        // leaving the caller waiting forever.
        this.emitRequestValidationError(
          parsed.id,
          parsed.method,
          requestResult.error
        );
        return;
      }
      this.routeRequest(requestResult.data);
    }
  }

  private emitRequestValidationError(
    requestId: string,
    method: string,
    error: ZodError
  ): void {
    const isUnknownMethod = error.issues.some(
      (issue) =>
        issue.code === 'invalid_union_discriminator' &&
        issue.path.length === 1 &&
        issue.path[0] === 'method'
    );
    if (isUnknownMethod) {
      this.emitError(requestId, {
        code: JsonRpcErrorCode.METHOD_NOT_FOUND,
        message: `Unknown method: ${method}`,
      });
      return;
    }
    const detail = error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    this.emitError(requestId, {
      code: JsonRpcErrorCode.INVALID_PARAMS,
      message: `Invalid request for ${method}: ${detail}`,
    });
  }

  /**
   * Samples the session's queued sets still waiting on the user once, as the
   * worker lets go of the session: on close_session, or when an idle reap,
   * daemon shutdown, owner loss or signal only closes its transport.
   */
  private recordSessionClosePendingQueuedAskUserSets(): void {
    const sessionId = this.sessionController.getSessionId();
    if (!sessionId || this.sessionClosePendingSampledFor === sessionId) return;
    this.sessionClosePendingSampledFor = sessionId;
    recordPendingQueuedAskUserSets(
      sessionId,
      QueuedAskUserPendingPhase.SessionClose
    );
  }

  private shutdown(
    mode: WorkerShutdownMode = WorkerShutdownMode.Graceful
  ): Promise<void> {
    this.configPullWait?.abort();
    // A graceful shutdown stops no turn, and whoever asked for it gives the
    // worker less time than a wait for disk space can take.
    getSessionService().endDiskWaits();
    this.preTurnWait?.abort();
    return this.workerLifecycle.requestShutdown(mode, () =>
      this.performShutdown()
    );
  }

  private async performShutdown(): Promise<void> {
    this.recordSessionClosePendingQueuedAskUserSets();
    // Release the turn-host slot before consuming the queue: a queued
    // background completion never ran, so stamping a failure outcome for it
    // below would read as "delivered" to the injector's durable-completion
    // check. Rejecting keeps the completion owed and hands it to the
    // injector's retry on the next live host.
    this.unregisterSessionTurnHost();
    // A queued AskUser record is not a turn anyone waits on, so it is dropped
    // here. The session's next load writes it from its receipt, or asks its
    // set again when no receipt was saved.
    const queuedMessages = this.messageQueue.flatMap((item) =>
      item.kind === 'message' ? [item] : []
    );
    this.messageQueue = [];
    // Read once: a load landing while an outcome is written must not take
    // the outcomes of the turns after it.
    const sessionId = this.sessionController.getSessionId();
    for (const item of queuedMessages) {
      const error = new MetaError(
        'Child process shut down before starting the queued turn'
      );
      // A client's forwarded copy of such a completion is owed the same way,
      // so it gets the client-facing error without the outcome stamp.
      if (item.owedTo === undefined) {
        await this.notifyAcceptedMessageFailure(error, {
          sessionId,
          turnId: item.request.params.messageId,
          requests: [item.request],
          unstarted: true,
        });
      } else if (sessionId) {
        agentEventBus.emit(AgentEvent.AgentError, {
          error,
          sessionId,
          turnId: item.request.params.messageId,
          unstarted: true,
        });
      }
    }
    logInfo('[Daemon] JSON-RPC shutting down', {
      length: this.messageQueue.length,
      isLoading: this.isProcessing,
    });

    // A SessionStart command can outlive the session's startup wait budget.
    // Abort and join it before waiting for active requests: the scope's
    // disposal would otherwise wait behind this runner's shutdown.
    await getSessionService().endSessionStartHooks();

    const SHUTDOWN_TIMEOUT_MS = 30000;
    const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
    let didRequestInterrupt = false;

    while (this.hasPendingShutdownWork() && Date.now() < deadline) {
      if (
        this.workerLifecycle.mustInterruptActiveRequest &&
        !didRequestInterrupt
      ) {
        didRequestInterrupt = true;
        await this.interruptActiveRequestBefore(deadline);
      }

      const activeRequest = this.workerLifecycle.getActiveRequest();
      const pollDelay = new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now())));
      });
      await (activeRequest
        ? Promise.race([activeRequest.catch(() => {}), pollDelay])
        : pollDelay);
    }

    if (this.hasPendingShutdownWork()) {
      logWarn('[Daemon] JSON-RPC shutdown timeout - forcing exit', {
        length: this.messageQueue.length,
        isLoading: this.isProcessing,
      });
      this.shutdownTimedOut = true;
      if (didRequestInterrupt) {
        await this.completeOpenTurnOnExit();
      } else {
        // A graceful shutdown stopped nothing, so a turn still running here
        // would keep working after its exit completion. This shutdown ends in
        // the worker's exit, so it marks the process exit first, as owner
        // loss does, and a tool that ignores the stop is recorded cancelled
        // without its settle grace. An embedded runner shares its host's
        // shutdown coordinator, where the mark would start the host's own
        // exit.
        if (this.ownsProcess) {
          getShutdownCoordinator().markExitTriggered(ShutdownTrigger.Other);
        }
        await this.flushTurnCompletionBeforeExit();
      }
    }

    await this.stop();
  }

  /**
   * Tool hydration can wait on slow MCP servers, and owner-loss shutdown
   * drains pending requests. An in-process host has no child to kill, so
   * without this an owner exit (TUI /quit) stalls until the drain deadline.
   */
  private async ensureToolsReadyUnlessOwnerLost(): Promise<void> {
    const signal = this.workerLifecycle.ownerLossSignal;
    signal.throwIfAborted();
    const { ensureTuiToolsReady } = await import('@/tools/tui');
    const ownerLost = Promise.withResolvers<never>();
    const onAbort = (): void => ownerLost.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([ensureTuiToolsReady(), ownerLost.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private hasPendingShutdownWork(): boolean {
    return (
      this.messageQueue.length > 0 ||
      this.isProcessing ||
      this.workerLifecycle.hasOpenRequests ||
      this.activeCompaction !== undefined ||
      this.workerLifecycle.getActiveRequest() !== undefined
    );
  }

  private async interruptActiveRequestBefore(deadline: number): Promise<void> {
    // A compaction or a summary runs no agent loop for the turn's stop to
    // reach, and its model request, too, reports its usage only as it ends.
    const compaction = this.activeCompaction;
    compaction?.controller.abort();
    const stopAgent = this.stopTurn(
      this.activeQueueItem,
      InterruptReason.Shutdown
    );
    if (!stopAgent && !compaction) {
      return;
    }

    try {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.all([stopAgent, compaction?.settled]),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, Math.max(0, deadline - Date.now()));
          }),
        ]);
      } finally {
        if (timeout) {
          clearTimeout(timeout);
        }
      }
    } catch (error) {
      logWarn(
        '[Daemon] JSON-RPC failed to interrupt active turn during shutdown',
        {
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
  }
}
